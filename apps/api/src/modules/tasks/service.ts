import type pg from 'pg';
import { HttpError } from '../../http.ts';
import { postMovement } from '../inventory/service.ts';

export type CompleteTaskBody = {
  to_location_id?: string;
  note?: string;
  client_txn_id?: string;
  /** Hasil scan fisik operator — diverifikasi di server, bukan hanya di layar. */
  scanned_location?: string;
  scanned_item?: string;
  scanned_serial?: string;
  /**
   * Jumlah yang benar-benar diambil (short pick).
   * Kosong = sesuai tugas. Lebih kecil = sisa dilepas jadi alokasi baru yang masih
   * menahan stok, sehingga order bisa dikirim sebagian dan sisanya dipicking nanti.
   */
  qty_picked?: number;
  /** Alasan bila kurang: BIN_KOSONG / RUSAK / TIDAK_DITEMUKAN / LAIN. */
  short_reason?: string;
  /** Putaway/isi-ulang: bin tujuan yang benar-benar dipindai. */
  scanned_to_location?: string;
  /** Seri yang dipindai saat menaruh (opsional, tetapi bila dikirim harus cocok). */
  scanned_serials?: string[];
};

const norm = (v: string | null | undefined) => (v ?? '').trim().toUpperCase();

export type CompleteTaskActor = {
  tenantId: string;
  userId: string;
  ip?: string;
};

/**
 * Penyelesaian tugas (PUTAWAY / PICK) dalam satu transaksi.
 *
 * Dipakai bersama oleh endpoint HTTP biasa dan endpoint sync offline, supaya
 * perangkat lapangan yang mengirim ulang batch tidak menghasilkan perilaku berbeda
 * dari operator yang menekan tombol di layar.
 */
export async function completeTaskInTx(
  c: pg.PoolClient,
  actor: CompleteTaskActor,
  taskId: string,
  body: CompleteTaskBody,
): Promise<{ id: string; status: string; minutes_actual: string | null }> {
  const cur = await c.query<{
    id: string; task_type: string; status: string; site_id: string; item_id: string | null;
    from_location_id: string | null; to_location_id: string | null; qty: string | null;
    uom_code: string | null; lot_id: string | null; serial_id: string | null; assignee_id: string | null;
    ref_type: string | null; ref_id: string | null;
  }>(
    `select id::text, task_type::text, status::text, site_id, item_id, from_location_id, to_location_id,
            qty, uom_code, lot_id, serial_id, assignee_id::text, ref_type, ref_id::text
       from task where id = $1 and tenant_id = $2 for update`,
    [taskId, actor.tenantId],
  );
  const task = cur.rows[0];
  if (!task) throw new HttpError(404, 'Tugas tidak ditemukan', 'not_found');
  if (task.status === 'COMPLETED' || task.status === 'CANCELLED') {
    throw new HttpError(409, `Tugas sudah ${task.status}`, 'invalid_state');
  }
  if (task.assignee_id && task.assignee_id !== actor.userId) {
    throw new HttpError(403, 'Tugas ini dipegang operator lain', 'not_owner');
  }

  const toLocation = body.to_location_id ?? task.to_location_id;
  const tenantId = actor.tenantId;
  const userId = actor.userId;
  let putawayEvidence: Record<string, unknown> | null = null;

  if (task.task_type === 'PUTAWAY' || task.task_type === 'REPLENISH') {
    if (!task.from_location_id || !toLocation || !task.item_id || !task.qty || !task.uom_code) {
      throw new HttpError(409, 'Data tugas putaway tidak lengkap', 'invalid_task');
    }
    // REPLENISH memindahkan stok antar bin di dalam gudang; ledger mencatat tipe aslinya
    // supaya laporan bisa membedakan pekerjaan penerimaan dari isi-ulang.
    const mv: 'PUTAWAY' | 'REPLENISH' = task.task_type === 'REPLENISH' ? 'REPLENISH' : 'PUTAWAY';
    const qty = Number(task.qty);

    // ---- Verifikasi scan fisik: barang apa yang ditaruh, di bin mana -------
    // Kebijakan per gudang (site.require_scan_putaway), bukan hardcode.
    const policy = await c.query<{ require_scan_putaway: boolean }>(
      `select require_scan_putaway from site where id = $1`,
      [task.site_id],
    );
    const mustScanPutaway = policy.rows[0]?.require_scan_putaway ?? true;

    if (mustScanPutaway) {
      const trust = await c.query<{ sku: string; to_code: string | null; barcodes: string[] | null }>(
        `select i.sku, tl.code as to_code,
                (select array_agg(b.barcode) from item_barcode b where b.item_id = i.id) as barcodes
           from item i left join location tl on tl.id = $2
          where i.id = $1`,
        [task.item_id, toLocation],
      );
      const expected = trust.rows[0];
      if (!expected) throw new HttpError(409, 'Data barang untuk verifikasi tidak ditemukan', 'invalid_task');

      if (!body.scanned_item) {
        throw new HttpError(400, 'Scan barcode barang wajib sebelum menaruh', 'scan_required', {
          expected: expected.sku,
        });
      }
      const allowed = new Set([norm(expected.sku), ...(expected.barcodes ?? []).map((b) => norm(b))]);
      if (!allowed.has(norm(body.scanned_item))) {
        throw new HttpError(
          409,
          `Barang tidak cocok. Anda scan ${body.scanned_item}, seharusnya ${expected.sku}`,
          'wrong_item',
          { expected: expected.sku, scanned: body.scanned_item },
        );
      }

      if (!body.scanned_to_location) {
        throw new HttpError(400, 'Scan bin tujuan wajib sebelum menaruh', 'scan_required', {
          expected: expected.to_code,
        });
      }
      if (norm(body.scanned_to_location) !== norm(expected.to_code)) {
        throw new HttpError(
          409,
          `Bin tujuan tidak cocok. Anda scan ${body.scanned_to_location}, seharusnya ${expected.to_code}`,
          'wrong_destination',
          { expected: expected.to_code, scanned: body.scanned_to_location },
        );
      }

      putawayEvidence = {
        scanned_item: body.scanned_item,
        scanned_to_location: body.scanned_to_location,
        ...(body.scanned_serials?.length ? { scanned_serials: body.scanned_serials } : {}),
      };
    }
    const tracking = await c.query<{ tracking_mode: string }>(
      `select tracking_mode from item where id = $1`,
      [task.item_id],
    );
    const mode = tracking.rows[0]?.tracking_mode;
    const serialMode = mode === 'SERIAL' || mode === 'LOT_SERIAL';

    if (serialMode) {
      // Barang serial: satu unit satu baris saldo, jadi perpindahan dilakukan per nomor serial.
      const units = await c.query<{ id: string; serial_no: string }>(
        `select s.id::text, s.serial_no
           from serial s
           join inventory_balance b on b.serial_id = s.id
          where s.tenant_id = $1 and s.item_id = $2 and b.location_id = $3
            and b.qty > 0 and s.status = 'IN_STOCK'
          order by s.serial_no
          limit $4`,
        [tenantId, task.item_id, task.from_location_id, Math.round(qty)],
      );
      if (units.rows.length !== Math.round(qty)) {
        throw new HttpError(
          409,
          `Jumlah unit serial di lokasi transit tidak sesuai (${units.rows.length}/${Math.round(qty)})`,
          'serial_mismatch',
        );
      }
      // Bila operator memindai nomor seri, nomor itu harus benar-benar unit yang dipindah.
      if (body.scanned_serials?.length) {
        const scanned = body.scanned_serials.map(norm).sort();
        const actual = units.rows.map((u) => norm(u.serial_no)).sort();
        if (scanned.join('|') !== actual.join('|')) {
          throw new HttpError(
            409,
            `Nomor seri tidak cocok dengan unit yang dipindah (${actual.join(', ')})`,
            'wrong_serial',
            { expected: actual, scanned },
          );
        }
        if (putawayEvidence) putawayEvidence.scanned_serials = body.scanned_serials;
      }
      for (const unit of units.rows) {
        await postMovement(c, {
          tenantId, siteId: task.site_id, itemId: task.item_id, locationId: task.from_location_id,
          lotId: task.lot_id, serialId: unit.id, movementType: mv, qtyDelta: -1,
          uomCode: task.uom_code, refType: 'TASK', refId: taskId, userId,
          clientTxnId: body.client_txn_id ? `${body.client_txn_id}:out:${unit.serial_no}` : null,
          note: 'Keluar dari lokasi transit',
        });
        await postMovement(c, {
          tenantId, siteId: task.site_id, itemId: task.item_id, locationId: toLocation,
          lotId: task.lot_id, serialId: unit.id, movementType: mv, qtyDelta: 1,
          uomCode: task.uom_code, refType: 'TASK', refId: taskId, userId,
          clientTxnId: body.client_txn_id ? `${body.client_txn_id}:in:${unit.serial_no}` : null,
          note: 'Masuk bin tujuan',
        });
        await c.query(`update serial set current_location_id = $1 where id = $2`, [toLocation, unit.id]);
      }
    } else {
      await postMovement(c, {
        tenantId, siteId: task.site_id, itemId: task.item_id, locationId: task.from_location_id,
        lotId: task.lot_id, serialId: task.serial_id, movementType: mv, qtyDelta: -qty,
        uomCode: task.uom_code, refType: 'TASK', refId: taskId, userId,
        clientTxnId: body.client_txn_id ? `${body.client_txn_id}:out` : null,
        note: 'Keluar dari lokasi transit',
      });
      await postMovement(c, {
        tenantId, siteId: task.site_id, itemId: task.item_id, locationId: toLocation,
        lotId: task.lot_id, serialId: task.serial_id, movementType: mv, qtyDelta: qty,
        uomCode: task.uom_code, refType: 'TASK', refId: taskId, userId,
        clientTxnId: body.client_txn_id ? `${body.client_txn_id}:in` : null,
        note: 'Masuk bin tujuan',
      });
    }
  }

  if (task.task_type === 'PICK') {
    if (!task.from_location_id || !toLocation || !task.item_id || !task.qty || !task.uom_code) {
      throw new HttpError(409, 'Data tugas picking tidak lengkap', 'invalid_task');
    }
    const planned = Number(task.qty);
    // Operator boleh melaporkan jumlah yang benar-benar ada di bin (short pick).
    const qty = body.qty_picked === undefined || body.qty_picked === null ? planned : Number(body.qty_picked);
    if (!Number.isFinite(qty) || qty < 0 || qty > planned) {
      throw new HttpError(
        400,
        `Jumlah diambil tidak wajar (${body.qty_picked}). Tugas meminta ${planned}.`,
        'invalid_qty',
      );
    }
    if (task.serial_id && qty !== planned) {
      throw new HttpError(409, 'Satu unit serial tidak bisa diambil sebagian', 'serial_partial');
    }
    const shortQty = planned - qty;
    const shortReason = (body.short_reason ?? '').trim() || null;
    if (shortQty > 0 && !shortReason) {
      throw new HttpError(400, 'Alasan wajib diisi bila jumlah kurang dari tugas', 'short_reason_required');
    }

    // --- Verifikasi scan fisik -------------------------------------------------
    // Tiga kode harus cocok dengan tugas; kalau tidak, barang salah bisa terkirim.
    const trust = await c.query<{
      sku: string; from_code: string | null; serial_no: string | null; barcodes: string[] | null;
    }>(
      `select i.sku,
              fl.code as from_code,
              se.serial_no,
              (select array_agg(b.barcode) from item_barcode b where b.item_id = i.id) as barcodes
         from task t
         join item i on i.id = t.item_id
         left join location fl on fl.id = t.from_location_id
         left join serial se on se.id = t.serial_id
        where t.id = $1`,
      [taskId],
    );
    const expected = trust.rows[0];
    if (!expected) throw new HttpError(409, 'Data barang untuk verifikasi tidak ditemukan', 'invalid_task');

    if (!body.scanned_location) {
      throw new HttpError(400, 'Scan bin asal wajib sebelum menyelesaikan picking', 'scan_required');
    }
    if (norm(body.scanned_location) !== norm(expected.from_code)) {
      throw new HttpError(
        409,
        `Bin tidak cocok. Anda scan ${body.scanned_location}, seharusnya ${expected.from_code}`,
        'wrong_location',
        { expected: expected.from_code, scanned: body.scanned_location },
      );
    }

    if (!body.scanned_item) {
      throw new HttpError(400, 'Scan barcode barang wajib sebelum menyelesaikan picking', 'scan_required');
    }
    const itemCodes = new Set([norm(expected.sku), ...(expected.barcodes ?? []).map((b) => norm(b))]);
    if (!itemCodes.has(norm(body.scanned_item))) {
      throw new HttpError(
        409,
        `Barang tidak cocok. Anda scan ${body.scanned_item}, seharusnya ${expected.sku}`,
        'wrong_item',
        { expected: expected.sku, scanned: body.scanned_item },
      );
    }

    if (expected.serial_no) {
      if (!body.scanned_serial) {
        throw new HttpError(400, 'Barang berseri: scan nomor seri wajib dilakukan', 'scan_required');
      }
      if (norm(body.scanned_serial) !== norm(expected.serial_no)) {
        throw new HttpError(
          409,
          `Nomor seri tidak cocok. Anda scan ${body.scanned_serial}, seharusnya ${expected.serial_no}`,
          'wrong_serial',
          { expected: expected.serial_no, scanned: body.scanned_serial },
        );
      }
    }
    // --------------------------------------------------------------------------

    // Reservasi dilepas hanya sebesar yang benar-benar keluar dari bin; sisa short pick
    // tetap menahan stok supaya tidak direbut order lain.
    if (qty > 0) {
      await c.query(
        `update inventory_balance set qty_reserved = greatest(0, qty_reserved - $1)
          where site_id = $2 and location_id = $3 and item_id = $4
            and coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
            and coalesce(serial_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($6::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
        [qty, task.site_id, task.from_location_id, task.item_id, task.lot_id, task.serial_id],
      );
      await postMovement(c, {
        tenantId, siteId: task.site_id, itemId: task.item_id, locationId: task.from_location_id,
        lotId: task.lot_id, serialId: task.serial_id, movementType: 'PICK', qtyDelta: -qty,
        uomCode: task.uom_code, refType: 'TASK', refId: taskId, userId,
        clientTxnId: body.client_txn_id ? `${body.client_txn_id}:out` : null,
        note: shortQty > 0 ? `Diambil dari bin (kurang ${shortQty}: ${shortReason})` : 'Diambil dari bin',
      });
      await postMovement(c, {
        tenantId, siteId: task.site_id, itemId: task.item_id, locationId: toLocation,
        lotId: task.lot_id, serialId: task.serial_id, movementType: 'PICK', qtyDelta: qty,
        uomCode: task.uom_code, refType: 'TASK', refId: taskId, userId,
        clientTxnId: body.client_txn_id ? `${body.client_txn_id}:in` : null,
        note: 'Tiba di area packing',
      });

      if (task.serial_id) {
        await c.query(`update serial set status = 'PICKED', current_location_id = $1 where id = $2`, [
          toLocation, task.serial_id,
        ]);
      }
    }

    if (task.ref_type === 'ALLOCATION' && task.ref_id) {
      if (shortQty === 0) {
        const alloc = await c.query<{ order_line_id: string }>(
          `update allocation set status = 'PICKED' where id = $1 and status = 'ALLOCATED'
           returning order_line_id::text`,
          [task.ref_id],
        );
        if (!alloc.rows[0]) {
          throw new HttpError(409, 'Alokasi sudah dipicking atau dibatalkan', 'invalid_state');
        }
        await c.query(`update order_line set qty_picked = qty_picked + $1 where id = $2`, [
          qty, alloc.rows[0].order_line_id,
        ]);
      } else {
        // Short pick: baris alokasi dipecah. Bagian yang diambil jadi PICKED,
        // sisanya menjadi alokasi ALLOCATED baru (stok tetap ditahan untuk order ini).
        const al = await c.query<{
          order_line_id: string; inventory_balance_id: string; item_id: string;
          location_id: string; lot_id: string | null; qty: number;
        }>(
          `select order_line_id::text, inventory_balance_id::text, item_id::text,
                  location_id::text, lot_id::text, qty::float8
             from allocation where id = $1 and status = 'ALLOCATED' for update`,
          [task.ref_id],
        );
        const alloc = al.rows[0];
        if (!alloc) {
          throw new HttpError(409, 'Alokasi sudah dipicking atau dibatalkan', 'invalid_state');
        }
        if (qty > 0) {
          await c.query(`update allocation set qty = $1, status = 'PICKED' where id = $2`, [qty, task.ref_id]);
        } else {
          await c.query(`update allocation set status = 'CANCELLED' where id = $1`, [task.ref_id]);
        }
        await c.query(
          `insert into allocation (order_line_id, inventory_balance_id, item_id, location_id, lot_id, serial_id, qty, status)
           values ($1,$2,$3,$4,$5,null,$6,'ALLOCATED')`,
          [alloc.order_line_id, alloc.inventory_balance_id, alloc.item_id, alloc.location_id, alloc.lot_id, shortQty],
        );
        await c.query(`update order_line set qty_picked = qty_picked + $1 where id = $2`, [
          qty, alloc.order_line_id,
        ]);
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'task.short_pick','task',$3,$4::jsonb)`,
          [
            tenantId, userId, taskId,
            JSON.stringify({ planned, picked: qty, short: shortQty, reason: shortReason, order_line_id: alloc.order_line_id }),
          ],
        );
      }
    }
  }

  const upd = await c.query<{ id: string; status: string; minutes_actual: string | null }>(
    `update task
        set status = 'COMPLETED',
            completed_at = now(),
            started_at = coalesce(started_at, now()),
            assignee_id = coalesce(assignee_id, $2),
            note = coalesce($3, note)
      where id = $1
      returning id::text, status::text, minutes_actual::text`,
    [taskId, userId, body.note ?? null],
  );

  if (typeof putawayEvidence !== 'undefined' && putawayEvidence) {
    await c.query(`update task set scan_evidence = $2::jsonb where id = $1`, [
      taskId,
      JSON.stringify(putawayEvidence),
    ]);
  }

  await c.query(
    `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
     values ($1,$2,'task.complete','task',$3,$4::jsonb,$5::inet)`,
    [tenantId, userId, taskId, JSON.stringify({ task_type: task.task_type, to_location: toLocation }), actor.ip ?? null],
  );

  return upd.rows[0]!;
}

/** Rekam hasil hitung satu baris (dipakai juga oleh sync offline). */
export async function recordCountInTx(
  c: pg.PoolClient,
  actor: CompleteTaskActor,
  countId: string,
  lineId: string,
  countedQty: number,
): Promise<{ line_id: string; counted_qty: number; status: string }> {
  const count = await c.query<{ status: string }>(
    `select status::text from cycle_count where id = $1 and tenant_id = $2 for update`,
    [countId, actor.tenantId],
  );
  const row = count.rows[0];
  if (!row) throw new HttpError(404, 'Dokumen hitung tidak ditemukan', 'not_found');
  if (!['OPEN', 'IN_PROGRESS'].includes(row.status)) {
    throw new HttpError(409, `Dokumen hitung berstatus ${row.status}`, 'invalid_state');
  }

  const upd = await c.query<{ id: string }>(
    `update cycle_count_line
        set counted_qty = $1, counted_by = $2, counted_at = now(), status = 'COUNTED'
      where id = $3 and count_id = $4
      returning id::text`,
    [countedQty, actor.userId, lineId, countId],
  );
  if (!upd.rows[0]) throw new HttpError(404, 'Baris hitung tidak ditemukan', 'not_found');

  await c.query(
    `update cycle_count set status = 'IN_PROGRESS'
      where id = $1 and status = 'OPEN'`,
    [countId],
  );

  return { line_id: upd.rows[0].id, counted_qty: countedQty, status: 'COUNTED' };
}
