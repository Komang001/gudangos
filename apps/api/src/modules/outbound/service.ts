import type pg from 'pg';
import { nextDocNumber } from '../../db.ts';
import { HttpError } from '../../http.ts';
import { postMovement } from '../inventory/service.ts';

export type AllocLine = {
  order_line_id: string;
  item_id: string;
  sku: string;
  tracking_mode: string;
  qty_ordered: number;
  qty_allocated: number;
};

export type AllocSummary = {
  order_id: string;
  status: string;
  /** strategi pengambilan yang benar-benar dipakai (dari allocation_policy) */
  strategy: string;
  /** apakah lot kedaluwarsa ikut dipertimbangkan */
  allow_expired: boolean;
  lines: {
    sku: string;
    ordered: number;
    allocated_now: number;
    total_allocated: number;
    shortfall: number;
    picks: { location: string; qty: number; identity: string | null }[];
  }[];
};

export type StrategiAlokasi = 'FEFO' | 'FIFO' | 'LIFO' | 'NEAREST_LOCATION' | 'CONSOLIDATE';

/**
 * Urutan pengambilan per strategi.
 *
 * Nilainya tetap (bukan dari input pengguna), jadi aman disisipkan ke SQL. Setiap urutan
 * selalu diakhiri `loc.pick_order` supaya rute jalan operator tetap menentukan saat dua
 * slot setara — hasilnya bisa diprediksi, bukan acak.
 */
export const URUTAN_STRATEGI: Record<StrategiAlokasi, string> = {
  // FEFO: yang paling dekat kedaluwarsa lebih dulu, lalu yang lebih lama tersimpan
  FEFO: 'l.expiry_date asc nulls last, b.received_at asc, loc.pick_order asc, b.qty desc',
  // FIFO: yang paling awal masuk lebih dulu
  FIFO: 'b.received_at asc, l.expiry_date asc nulls last, loc.pick_order asc',
  // LIFO: yang paling akhir masuk lebih dulu
  LIFO: 'b.received_at desc, l.expiry_date asc nulls last, loc.pick_order asc',
  // NEAREST_LOCATION: ikut rute picking saja
  NEAREST_LOCATION: 'loc.pick_order asc, l.expiry_date asc nulls last, b.received_at asc',
  // CONSOLIDATE: ambil dari sesedikit mungkin bin
  CONSOLIDATE: 'b.qty desc, loc.pick_order asc, l.expiry_date asc nulls last',
};

export type PolicyAlokasi = {
  strategy: StrategiAlokasi;
  /** true = lot yang sudah lewat tanggal kedaluwarsa masih boleh dialokasikan */
  allow_expired: boolean;
};

/** Policy aktif sebuah gudang; jatuh ke FEFO + tolak kedaluwarsa kalau belum diatur. */
export async function policyAlokasi(c: pg.PoolClient, siteId: string): Promise<PolicyAlokasi> {
  const res = await c.query<{ strategy: StrategiAlokasi; allow_expired: boolean | null }>(
    `select strategy::text as strategy,
            coalesce((conditions->>'allow_expired')::boolean, false) as allow_expired
       from allocation_policy
      where site_id = $1 and is_active
      order by priority asc, name asc
      limit 1`,
    [siteId],
  );
  const row = res.rows[0];
  const strategi = row?.strategy;
  return {
    strategy: strategi && strategi in URUTAN_STRATEGI ? strategi : 'FEFO',
    // default AMAN: lot kedaluwarsa tidak boleh dikirim. Harus dinyalakan sadar oleh supervisor.
    allow_expired: row?.allow_expired === true,
  };
}

/** Strategi aktif untuk sebuah gudang; jatuh ke FEFO kalau belum diatur. */
export async function strategiAlokasi(c: pg.PoolClient, siteId: string): Promise<StrategiAlokasi> {
  return (await policyAlokasi(c, siteId)).strategy;
}

/**
 * Mesin alokasi stok.
 *
 * Urutan pengambilan **dibaca dari `allocation_policy`** (default FEFO). Sebelumnya urutan
 * FEFO ditulis langsung di query, sehingga mengubah tabel policy tidak berpengaruh apa pun —
 * sekarang strategi benar-benar data, bukan komentar.
 *
 * Stok yang dialokasikan menaikkan qty_reserved sehingga tidak bisa dipakai order lain.
 */
export async function allocateOrder(
  c: pg.PoolClient,
  tenantId: string,
  orderId: string,
  userId: string,
): Promise<AllocSummary> {
  const orderRes = await c.query<{
    id: string; site_id: string; status: string; carrier_id: string | null;
  }>(
    `select id::text, site_id, status, carrier_id
       from sales_order where id = $1 and tenant_id = $2 for update`,
    [orderId, tenantId],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'Order tidak ditemukan', 'not_found');
  if (!['OPEN', 'PARTIAL', 'IN_PROGRESS'].includes(order.status)) {
    throw new HttpError(409, `Order berstatus ${order.status}, tidak bisa dialokasi`, 'invalid_state');
  }

  const lines = await c.query<AllocLine>(
    `select ol.id::text as order_line_id, ol.item_id::text, i.sku, i.tracking_mode::text,
            ol.qty_ordered::float8 as qty_ordered, ol.qty_allocated::float8 as qty_allocated
       from order_line ol join item i on i.id = ol.item_id
      where ol.order_id = $1 order by ol.line_no`,
    [orderId],
  );

  const policy = await policyAlokasi(c, order.site_id);
  const strategi = policy.strategy;
  const urutan = URUTAN_STRATEGI[strategi];

  const result: AllocSummary = {
    order_id: orderId,
    status: order.status,
    strategy: strategi,
    allow_expired: policy.allow_expired,
    lines: [],
  };
  let allFulfilled = true;

  for (const line of lines.rows) {
    const need = line.qty_ordered - line.qty_allocated;
    const picks: { location: string; qty: number; identity: string | null }[] = [];
    let allocatedNow = 0;

    if (need > 0) {
      // Kandidat stok: hanya GOOD, hanya serial berstatus IN_STOCK, urut sesuai strategi gudang.
      const candidates = await c.query<{
        balance_id: string; location_id: string; location_code: string; lot_id: string | null;
        serial_id: string | null; serial_no: string | null; expiry_date: string | null; avail: number;
      }>(
        `select b.id::text as balance_id, b.location_id::text, loc.code as location_code,
                b.lot_id::text, b.serial_id::text, s.serial_no,
                to_char(l.expiry_date, 'YYYY-MM-DD') as expiry_date,
                (b.qty - b.qty_reserved)::float8 as avail
           from inventory_balance b
           join location loc on loc.id = b.location_id
           left join lot l on l.id = b.lot_id
           left join serial s on s.id = b.serial_id
          where b.site_id = $1 and b.item_id = $2 and b.quality = 'GOOD'
            and (b.qty - b.qty_reserved) > 0
            and (b.serial_id is null or s.status = 'IN_STOCK')
            -- lot kedaluwarsa tidak boleh dikirim kecuali supervisor menyalakan allow_expired
            and (${policy.allow_expired ? 'true' : "(l.expiry_date is null or l.expiry_date >= current_date)"})
          order by ${urutan}
          for update of b`,
        [order.site_id, line.item_id],
      );

      let remaining = need;
      for (const cand of candidates.rows) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, Number(cand.avail));
        if (take <= 0) continue;

        await c.query(
          `insert into allocation (order_line_id, inventory_balance_id, item_id, location_id, lot_id, serial_id, qty)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [line.order_line_id, cand.balance_id, line.item_id, cand.location_id, cand.lot_id, cand.serial_id, take],
        );
        await c.query(`update inventory_balance set qty_reserved = qty_reserved + $1 where id = $2`, [
          take,
          cand.balance_id,
        ]);
        if (cand.serial_id) {
          await c.query(`update serial set status = 'ALLOCATED' where id = $1`, [cand.serial_id]);
        }

        allocatedNow += take;
        remaining -= take;
        picks.push({
          location: cand.location_code,
          qty: take,
          identity: cand.serial_no ?? (cand.expiry_date ? `exp ${cand.expiry_date}` : null),
        });
      }
    }

    const totalAllocated = line.qty_allocated + allocatedNow;
    if (totalAllocated > 0) {
      await c.query(`update order_line set qty_allocated = $1 where id = $2`, [totalAllocated, line.order_line_id]);
    }
    if (totalAllocated < line.qty_ordered) allFulfilled = false;

    result.lines.push({
      sku: line.sku,
      ordered: line.qty_ordered,
      allocated_now: allocatedNow,
      total_allocated: totalAllocated,
      shortfall: line.qty_ordered - totalAllocated,
      picks,
    });
  }

  const newStatus = allFulfilled ? 'IN_PROGRESS' : 'PARTIAL';
  await c.query(
    `update sales_order set status = $1 where id = $2`,
    [newStatus, orderId],
  );
  result.status = newStatus;
  return result;
}

export async function getStagingLocation(
  c: pg.PoolClient,
  siteId: string,
): Promise<{ id: string; code: string }> {
  const staging = await c.query<{ id: string; code: string }>(
    `select l.id::text, l.code from location l join zone z on z.id = l.zone_id
      where z.site_id = $1 and z.purpose in ('STAGING','DISPATCH')
      order by l.code limit 1`,
    [siteId],
  );
  const row = staging.rows[0];
  if (!row) throw new HttpError(409, 'Lokasi staging belum ada', 'no_staging');
  return row;
}

/**
 * Buat wave picking dari order yang sudah teralokasi.
 * Satu task PICK per baris alokasi, dengan `seq` mengikuti rute (pick_order bin).
 */
export async function createWave(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
  userId: string,
  opts: { order_ids?: string[]; strategy?: string; carrier_id?: string | null },
): Promise<{ wave_id: string; wave_no: string; order_count: number; task_count: number }> {
  const orderFilter = opts.order_ids?.length ? opts.order_ids : null;

  const pending = await c.query<{ order_id: string }>(
    `select distinct o.id::text as order_id
       from sales_order o
       join order_line ol on ol.order_id = o.id
       join allocation a on a.order_line_id = ol.id and a.status = 'ALLOCATED'
      where o.tenant_id = $1 and o.site_id = $2
        and o.status in ('IN_PROGRESS','PARTIAL')
        and ($3::uuid[] is null or o.id = any($3::uuid[]))
      order by 1`,
    [tenantId, siteId, orderFilter],
  );
  if (pending.rows.length === 0) {
    throw new HttpError(409, 'Tidak ada order teralokasi yang menunggu picking', 'nothing_to_pick');
  }
  const orderIds = pending.rows.map((r) => r.order_id);

  const stagingId = (await getStagingLocation(c, siteId)).id;

  const waveNo = await nextDocNumber(c, tenantId, 'WAVE');
  const wave = await c.query<{ id: string }>(
    `insert into wave (tenant_id, site_id, wave_no, status, strategy, order_count, created_by, released_at)
     values ($1,$2,$3,'IN_PROGRESS',$4,$5,$6, now()) returning id::text`,
    [tenantId, siteId, waveNo, opts.strategy ?? 'ZONE', orderIds.length, userId],
  );
  const waveId = wave.rows[0]!.id;

  const allocs = await c.query<{
    allocation_id: string; order_id: string; order_line_id: string; item_id: string; lot_id: string | null;
    serial_id: string | null; location_id: string; qty: number; pick_order: number; uom_code: string;
    order_priority: number; carrier_id: string | null;
  }>(
    `select a.id::text as allocation_id, o.id::text as order_id, ol.id::text as order_line_id,
            a.item_id::text, a.lot_id::text, a.serial_id::text, a.location_id::text,
            a.qty::float8 as qty, loc.pick_order, ol.uom_code,
            o.priority as order_priority, o.carrier_id::text
       from allocation a
       join order_line ol on ol.id = a.order_line_id
       join sales_order o on o.id = ol.order_id
       join location loc on loc.id = a.location_id
      where a.status = 'ALLOCATED' and o.id = any($1::uuid[])
        and ($2::uuid is null or o.carrier_id = $2::uuid)
      order by loc.pick_order, o.priority, o.created_at
      for update of a`,
    [orderIds, opts.carrier_id ?? null],
  );
  if (allocs.rows.length === 0) {
    throw new HttpError(409, 'Tidak ada alokasi yang cocok dengan filter wave', 'nothing_to_pick');
  }

  let seq = 0;
  for (const a of allocs.rows) {
    seq += 1;
    await c.query(
      `insert into task (tenant_id, site_id, task_type, status, priority, ref_type, ref_id,
                         from_location_id, to_location_id, item_id, lot_id, serial_id, qty, uom_code, seq, wave_id)
       values ($1,$2,'PICK','OPEN',$3,'ALLOCATION',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        tenantId, siteId, a.order_priority, a.allocation_id, a.location_id, stagingId,
        a.item_id, a.lot_id, a.serial_id, a.qty, a.uom_code, seq, waveId,
      ],
    );
  }

  await c.query(
    `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
     values ($1,$2,'wave.create','wave',$3,$4::jsonb)`,
    [tenantId, userId, waveId, JSON.stringify({ orders: orderIds.length, tasks: allocs.rows.length })],
  );

  return { wave_id: waveId, wave_no: waveNo, order_count: orderIds.length, task_count: allocs.rows.length };
}

/**
 * Pengiriman barang yang sudah dipicking.
 *
 * Dua mode:
 *   - lengkap  (partial tidak diisi): semua baris wajib terpenuhi, kalau kurang -> 409
 *   - sebagian (partial: true)      : yang sudah dipicking dikirim, sisanya menjadi
 *                                     backorder pada order yang sama (status PARTIAL)
 *
 * Alokasi yang belum dipicking tetap berstatus ALLOCATED dan tetap menahan stok,
 * sehingga sisa order tidak direbut order lain dan bisa dipicking pada wave berikutnya.
 */
export type ShipmentResult = {
  shipment_id: string;
  shipment_no: string;
  kind: 'FULL' | 'PARTIAL';
  lines: number;
  orders_closed: string[];
  orders_partial: string[];
  backorder: { order_no: string; sku: string; qty_backorder: number }[];
};

export async function createShipment(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
  userId: string,
  opts: { order_ids: string[]; carrier_id?: string | null; tracking_no?: string | null; partial?: boolean },
): Promise<ShipmentResult> {
  if (!opts.order_ids?.length) throw new HttpError(400, 'order_ids wajib diisi', 'validation');

  const orders = await c.query<{ id: string; status: string; order_no: string }>(
    `select id::text, status::text, order_no from sales_order
      where tenant_id = $1 and site_id = $2 and id = any($3::uuid[])
      order by order_no
      for update`,
    [tenantId, siteId, opts.order_ids],
  );
  if (orders.rows.length !== opts.order_ids.length) {
    throw new HttpError(404, 'Ada order yang tidak ditemukan pada site ini', 'not_found');
  }

  // --- Periksa kelayakan setiap order sebelum satu baris pun bergerak ---------
  for (const o of orders.rows) {
    if (!['IN_PROGRESS', 'PARTIAL'].includes(o.status)) {
      throw new HttpError(409, `Order ${o.order_no} berstatus ${o.status}, tidak bisa dikirim`, 'invalid_state');
    }
    const sums = await c.query<{ ordered: number; picked: number; shipped: number }>(
      `select coalesce(sum(qty_ordered),0)::float8 as ordered,
              coalesce(sum(qty_picked),0)::float8  as picked,
              coalesce(sum(qty_shipped),0)::float8 as shipped
         from order_line where order_id = $1`,
      [o.id],
    );
    const { ordered, picked, shipped } = sums.rows[0]!;
    const siapKirim = picked - shipped;
    const sisa = ordered - shipped;
    if (siapKirim <= 0) {
      throw new HttpError(409, `Order ${o.order_no} belum ada barang yang dipicking`, 'not_picked');
    }
    if (siapKirim < sisa && !opts.partial) {
      throw new HttpError(
        409,
        `Order ${o.order_no} belum lengkap: siap kirim ${siapKirim}, sisa ${sisa}. ` +
          'Kirim sebagian dengan partial=true, atau lengkapi picking lebih dulu.',
        'incomplete_pick',
        { siap_kirim: siapKirim, sisa, partial_diizinkan: false },
      );
    }
  }

  const shipmentNo = await nextDocNumber(c, tenantId, 'SHIPMENT');
  const stagingId = (await getStagingLocation(c, siteId)).id;
  const shipment = await c.query<{ id: string }>(
    `insert into shipment (tenant_id, site_id, shipment_no, carrier_id, status, tracking_no, packed_at)
     values ($1,$2,$3,$4,'OPEN',$5, now()) returning id::text`,
    [tenantId, siteId, shipmentNo, opts.carrier_id ?? null, opts.tracking_no ?? null],
  );
  const shipmentId = shipment.rows[0]!.id;

  let lineCount = 0;
  const closed: string[] = [];
  const partialOrders: string[] = [];
  const backorder: ShipmentResult['backorder'] = [];

  for (const orderId of opts.order_ids) {
    const orderNo = orders.rows.find((o) => o.id === orderId)?.order_no ?? orderId;
    const pickedAllocs = await c.query<{
      id: string; order_line_id: string; item_id: string; lot_id: string | null; serial_id: string | null;
      location_id: string; qty: number; uom_code: string;
    }>(
      `select a.id::text, a.order_line_id::text, a.item_id::text, a.lot_id::text, a.serial_id::text,
              a.location_id::text, a.qty::float8, ol.uom_code
         from allocation a
         join order_line ol on ol.id = a.order_line_id
        where ol.order_id = $1 and a.status = 'PICKED'
        order by ol.line_no
        for update of a`,
      [orderId],
    );

    for (const a of pickedAllocs.rows) {
      // Barang keluar dari staging menuju pelanggan.
      await c.query(
        `update inventory_balance set qty_reserved = greatest(0, qty_reserved - $1)
          where site_id = $2 and location_id = $3 and item_id = $4
            and coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
            and coalesce(serial_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($6::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
        [a.qty, siteId, stagingId, a.item_id, a.lot_id, a.serial_id],
      );
      await postMovement(c, {
        tenantId, siteId, itemId: a.item_id, locationId: stagingId, lotId: a.lot_id,
        serialId: a.serial_id, movementType: 'SHIP', qtyDelta: -a.qty, uomCode: a.uom_code,
        refType: 'SHIPMENT', refId: shipmentId, userId,
        note: opts.partial ? 'Barang keluar gudang (sebagian)' : 'Barang keluar gudang',
      });
      await c.query(
        `insert into shipment_line (shipment_id, order_line_id, item_id, lot_id, serial_id, qty, uom_code)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [shipmentId, a.order_line_id, a.item_id, a.lot_id, a.serial_id, a.qty, a.uom_code],
      );
      await c.query(`update allocation set status = 'SHIPPED' where id = $1`, [a.id]);
      if (a.serial_id) {
        await c.query(`update serial set status = 'SHIPPED', current_location_id = null where id = $1`, [a.serial_id]);
      }
      await c.query(`update order_line set qty_shipped = qty_shipped + $1 where id = $2`, [a.qty, a.order_line_id]);
      lineCount += 1;
    }

    // Status order ditentukan dari angka, bukan dari niat pemanggil.
    const after = await c.query<{ ordered: number; shipped: number }>(
      `select coalesce(sum(qty_ordered),0)::float8 as ordered,
              coalesce(sum(qty_shipped),0)::float8 as shipped
         from order_line where order_id = $1`,
      [orderId],
    );
    const sisa = after.rows[0]!.ordered - after.rows[0]!.shipped;
    const orderKind: 'FULL' | 'PARTIAL' = sisa > 0 ? 'PARTIAL' : 'FULL';
    await c.query(`update sales_order set status = $1 where id = $2`, [
      orderKind === 'FULL' ? 'CLOSED' : 'PARTIAL',
      orderId,
    ]);
    await c.query(`insert into shipment_order (shipment_id, order_id, kind) values ($1,$2,$3)`, [
      shipmentId, orderId, orderKind,
    ]);

    if (orderKind === 'FULL') {
      closed.push(orderId);
    } else {
      partialOrders.push(orderId);
      const rest = await c.query<{ sku: string; qty_backorder: number }>(
        `select i.sku, (ol.qty_ordered - ol.qty_shipped)::float8 as qty_backorder
           from order_line ol join item i on i.id = ol.item_id
          where ol.order_id = $1 and ol.qty_ordered > ol.qty_shipped
          order by ol.line_no`,
        [orderId],
      );
      for (const r of rest.rows) {
        backorder.push({ order_no: orderNo, sku: r.sku, qty_backorder: r.qty_backorder });
      }
    }
  }

  if (lineCount === 0) {
    throw new HttpError(409, 'Tidak ada barang siap kirim pada order tersebut', 'nothing_to_ship');
  }

  const kind: 'FULL' | 'PARTIAL' = partialOrders.length > 0 ? 'PARTIAL' : 'FULL';
  await c.query(
    `update shipment set status = 'CLOSED', shipped_at = now(), kind = $2,
            backorder = $3::jsonb, manifest = $4::jsonb where id = $1`,
    [
      shipmentId,
      kind,
      JSON.stringify(backorder),
      JSON.stringify({
        kind,
        orders: [...closed, ...partialOrders],
        orders_closed: closed,
        orders_partial: partialOrders,
        lines: lineCount,
      }),
    ],
  );
  await c.query(
    `insert into outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
     values ($1,'shipment.confirmed','shipment',$2,$3::jsonb)`,
    [
      tenantId,
      shipmentId,
      JSON.stringify({ shipment_id: shipmentId, kind, orders: [...closed, ...partialOrders], backorder }),
    ],
  );
  if (kind === 'PARTIAL') {
    await c.query(
      `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
       values ($1,$2,'shipment.partial','shipment',$3,$4::jsonb)`,
      [tenantId, userId, shipmentId, JSON.stringify({ orders_partial: partialOrders, backorder })],
    );
  }

  return {
    shipment_id: shipmentId,
    shipment_no: shipmentNo,
    kind,
    lines: lineCount,
    orders_closed: closed,
    orders_partial: partialOrders,
    backorder,
  };
}
