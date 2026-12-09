import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { nextDocNumber, q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError, assertSiteAccess } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { pickPutawayTarget, postMovement } from '../inventory/service.ts';

const lineSchema = z.object({
  item_id: z.string().uuid(),
  qty: z.number().positive(),
  uom_code: z.string().min(1),
  lot_no: z.string().optional(),
  expiry_date: z.string().optional(),
  serials: z.array(z.string().min(1)).optional(),
  /** harga satuan dari PO; kosong = pakai harga standar barang */
  unit_cost: z.number().nonnegative().optional(),
});

const normCode = (v: string | null | undefined) => (v ?? '').trim().toUpperCase();

const confirmSchema = z
  .object({
    /** kode bin/dock tempat barang benar-benar diturunkan */
    scanned_location: z.string().max(64).optional(),
    note: z.string().max(500).optional(),
    /** bukti per baris: barang apa yang dipindai, seri apa yang dibaca */
    lines: z
      .array(
        z.object({
          line_id: z.string().uuid(),
          scanned_item: z.string().max(64).optional(),
          scanned_serials: z.array(z.string().min(1)).optional(),
        }),
      )
      .optional(),
  })
  .optional();

const createSchema = z.object({
  site_id: z.string().uuid(),
  supplier_id: z.string().uuid().optional(),
  po_no: z.string().optional(),
  dock_location_id: z.string().uuid().optional(),
  lines: z.array(lineSchema).min(1),
});

export async function receiptRoutes(app: FastifyInstance) {
  app.get('/api/v1/receipts', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'receipt.read');
      const paging = bacaPaging(req, 100, 500);
      const rows = await q(
        `select r.id::text, r.receipt_no, r.status, r.received_at, r.created_at,
                s.name as supplier, (select count(*) from receipt_line rl where rl.receipt_id = r.id) as line_count
           from receipt r left join supplier s on s.id = r.supplier_id
          where r.tenant_id = $1
            and ($2::text is null or r.receipt_no ilike $2 or coalesce(s.name, '') ilike $2)
          order by r.created_at desc
          limit $3 offset $4`,
        [ctx.tid, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from receipt r left join supplier s on s.id = r.supplier_id
          where r.tenant_id = $1
            and ($2::text is null or r.receipt_no ilike $2 or coalesce(s.name, '') ilike $2)`,
        [ctx.tid, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/receipts/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'receipt.read');
      const { id } = req.params as { id: string };
      const header = await q1(
        `select r.id::text, r.receipt_no, r.status, r.received_at, r.scanned_at,
                r.scan_evidence,
                r.dock_location_id::text,
                coalesce(
                  dl.code,
                  (select l.code from location l join zone z on z.id = l.zone_id
                    where z.site_id = r.site_id and z.purpose in ('RECEIVING','STAGING')
                    order by l.code limit 1)
                ) as dock_code,
                s.code as site_code, s.name as site_name,
                s.require_scan_receipt, s.require_scan_putaway
           from receipt r
           join site s on s.id = r.site_id
           left join location dl on dl.id = r.dock_location_id
          where r.id = $1 and r.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!header) throw new HttpError(404, 'Penerimaan tidak ditemukan', 'not_found');
      const lines = await q(
        `select rl.id::text, rl.line_no, i.sku, i.name, i.tracking_mode, rl.qty_received,
                rl.qty_rejected, rl.uom_code, lo.lot_no,
                (select array_agg(s.serial_no order by s.serial_no)
                   from receipt_serial rs join serial s on s.id = rs.serial_id
                  where rs.receipt_line_id = rl.id) as serials,
                (select array_agg(b.barcode) from item_barcode b where b.item_id = i.id) as barcodes
           from receipt_line rl
           join item i on i.id = rl.item_id
           left join lot lo on lo.id = rl.lot_id
          where rl.receipt_id = $1 order by rl.line_no`,
        [id],
      );
      return reply.send({ ...header, lines });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Buat dokumen penerimaan (belum mengubah stok). */
  app.post('/api/v1/receipts', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'receipt.execute');
      const body = createSchema.parse(req.body);

      const result = await tx(async (c) => {
        const receiptNo = await nextDocNumber(c, ctx.tid, 'RECEIPT');
        const head = await c.query<{ id: string }>(
          `insert into receipt (tenant_id, site_id, receipt_no, supplier_id, dock_location_id, status)
           values ($1,$2,$3,$4,$5,'OPEN') returning id::text`,
          [ctx.tid, body.site_id, receiptNo, body.supplier_id ?? null, body.dock_location_id ?? null],
        );
        const receiptId = head.rows[0]!.id;
        let lineNo = 0;
        for (const line of body.lines) {
          lineNo += 1;
          const item = await c.query<{ tracking_mode: string }>(
            `select tracking_mode from item where id = $1 and tenant_id = $2`,
            [line.item_id, ctx.tid],
          );
          const mode = item.rows[0]?.tracking_mode;
          if (!mode) throw new HttpError(404, `Barang ${line.item_id} tidak ada`, 'item_not_found');

          const serialMode = mode === 'SERIAL' || mode === 'LOT_SERIAL';
          const serials = line.serials ?? [];
          if (serialMode) {
            if (serials.length === 0) {
              throw new HttpError(400, `Barang mode ${mode} wajib discan per unit (serial)`, 'serials_required');
            }
            if (serials.length !== Math.round(line.qty)) {
              throw new HttpError(400, 'Jumlah serial tidak sama dengan qty', 'serial_count_mismatch');
            }
            if (new Set(serials).size !== serials.length) {
              throw new HttpError(400, 'Ada nomor serial duplikat dalam satu baris', 'duplicate_serial_in_line');
            }
          }
          if ((mode === 'LOT' || mode === 'LOT_SERIAL') && !line.lot_no) {
            throw new HttpError(400, `Barang mode ${mode} wajib punya nomor lot`, 'lot_required');
          }

          let lotId: string | null = null;
          if (line.lot_no) {
            const lot = await c.query<{ id: string }>(
              `insert into lot (tenant_id, item_id, lot_no, expiry_date, supplier_id)
               values ($1,$2,$3,$4::date,$5)
               on conflict (tenant_id, item_id, lot_no)
               do update set expiry_date = coalesce(excluded.expiry_date, lot.expiry_date)
               returning id::text`,
              [ctx.tid, line.item_id, line.lot_no, line.expiry_date ?? null, body.supplier_id ?? null],
            );
            lotId = lot.rows[0]!.id;
          }

          const rl = await c.query<{ id: string }>(
            `insert into receipt_line (receipt_id, line_no, item_id, qty_received, uom_code, lot_id, unit_cost)
             values ($1,$2,$3,$4,$5,$6,
                     coalesce($7::numeric, (select standard_cost from item where id = $3)))
             returning id::text`,
            [receiptId, lineNo, line.item_id, line.qty, line.uom_code, lotId, line.unit_cost ?? null],
          );
          for (const sn of serials) {
            const s = await c.query<{ id: string }>(
              `insert into serial (tenant_id, item_id, serial_no, status)
               values ($1,$2,$3,'IN_STOCK') returning id::text`,
              [ctx.tid, line.item_id, sn.trim()],
            );
            await c.query(`insert into receipt_serial (receipt_line_id, serial_id) values ($1,$2)`, [
              rl.rows[0]!.id,
              s.rows[0]!.id,
            ]);
          }
        }
        return { receiptId, receiptNo };
      });

      return reply.status(201).send({
        id: result.receiptId,
        receipt_no: result.receiptNo,
        status: 'OPEN',
        note: 'Penerimaan belum mengubah stok. Konfirmasi setelah barang dihitung/discan.',
      });
    } catch (err) {
      const e = err as { code?: string; detail?: string };
      if (e.code === '23505') {
        return sendError(
          reply,
          new HttpError(409, 'Nomor serial/lot sudah pernah diterima sebelumnya', 'duplicate_serial', e.detail),
        );
      }
      return sendError(reply, err);
    }
  });

  /**
   * Konfirmasi penerimaan:
   *  - buat lot/serial sesuai tracking_mode
   *  - tulis stok ke lokasi transit (staging/dock) + ledger RECEIPT
   *  - buat task PUTAWAY otomatis ke bin hasil putaway_policy
   * Semua dalam satu transaksi: gagal satu baris = batal semua.
   */
  app.post('/api/v1/receipts/:id/confirm', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'receipt.confirm');
      const { id } = req.params as { id: string };
      const body = confirmSchema.parse(req.body ?? {});

      const summary = await tx(async (c) => {
        const head = await c.query<{
          id: string; site_id: string; status: string; dock_location_id: string | null; supplier_id: string | null;
        }>(
          `select id::text, site_id, status, dock_location_id, supplier_id
             from receipt where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const receipt = head.rows[0];
        if (!receipt) throw new HttpError(404, 'Penerimaan tidak ditemukan', 'not_found');
        if (!['OPEN', 'PARTIAL'].includes(receipt.status)) {
          throw new HttpError(409, `Penerimaan berstatus ${receipt.status}`, 'invalid_state');
        }

        let stagingId = receipt.dock_location_id;
        if (!stagingId) {
          const st = await c.query<{ id: string }>(
            `select l.id::text from location l join zone z on z.id = l.zone_id
              where z.site_id = $1 and z.purpose in ('RECEIVING','STAGING')
              order by l.code limit 1`,
            [receipt.site_id],
          );
          stagingId = st.rows[0]?.id ?? null;
        }
        if (!stagingId) throw new HttpError(409, 'Lokasi transit belum ada', 'no_staging');

        const lines = await c.query<{
          id: string; item_id: string; qty_received: string; uom_code: string;
          tracking_mode: string; sku: string; lot_id: string | null; barcodes: string[] | null;
          unit_cost: string | null;
        }>(
          `select rl.id::text, rl.item_id, rl.qty_received, rl.uom_code, i.tracking_mode, i.sku,
                  rl.lot_id::text as lot_id, rl.unit_cost,
                  (select array_agg(b.barcode) from item_barcode b where b.item_id = i.id) as barcodes
             from receipt_line rl join item i on i.id = rl.item_id
            where rl.receipt_id = $1 order by rl.line_no`,
          [id],
        );

        // ---- Verifikasi scan fisik penerimaan (kebijakan per gudang) ----------
        // Tanpa ini, barang bisa masuk sistem tanpa pernah dicocokkan dengan fisik.
        const policy = await c.query<{ require_scan_receipt: boolean }>(
          `select require_scan_receipt from site where id = $1`,
          [receipt.site_id],
        );
        const mustScan = policy.rows[0]?.require_scan_receipt ?? true;
        const evidence: {
          scanned_location?: string;
          dock_code?: string | null;
          lines: { line_id: string; sku: string; scanned_item?: string; scanned_serials?: string[] }[];
        } = { lines: [] };

        if (mustScan) {
          const dock = await c.query<{ code: string }>(`select code from location where id = $1`, [stagingId]);
          const dockCode = dock.rows[0]?.code ?? null;
          evidence.dock_code = dockCode;

          if (!body?.scanned_location) {
            throw new HttpError(400, 'Scan bin/dock penerimaan wajib dilakukan', 'scan_required', {
              expected: dockCode,
            });
          }
          if (normCode(body.scanned_location) !== normCode(dockCode)) {
            throw new HttpError(
              409,
              `Dock tidak cocok. Anda scan ${body.scanned_location}, seharusnya ${dockCode}`,
              'wrong_location',
              { expected: dockCode, scanned: body.scanned_location },
            );
          }
          evidence.scanned_location = body.scanned_location;

          const scannedByLine = new Map((body?.lines ?? []).map((l) => [l.line_id, l]));
          for (const line of lines.rows) {
            if (Number(line.qty_received) <= 0) continue;
            const scan = scannedByLine.get(line.id);
            if (!scan?.scanned_item) {
              throw new HttpError(
                400,
                `Barang ${line.sku} belum discan. Scan barcode barang sebelum konfirmasi.`,
                'scan_required',
                { line_id: line.id, sku: line.sku },
              );
            }
            const allowed = new Set([normCode(line.sku), ...(line.barcodes ?? []).map((b) => normCode(b))]);
            if (!allowed.has(normCode(scan.scanned_item))) {
              throw new HttpError(
                409,
                `Barang tidak cocok. Anda scan ${scan.scanned_item}, seharusnya ${line.sku}`,
                'wrong_item',
                { expected: line.sku, scanned: scan.scanned_item, line_id: line.id },
              );
            }

            const declared = await c.query<{ serial_no: string }>(
              `select s.serial_no from receipt_serial rs join serial s on s.id = rs.serial_id
                where rs.receipt_line_id = $1 order by s.serial_no`,
              [line.id],
            );
            let scannedSerials: string[] = [];
            if (declared.rows.length > 0) {
              const want = declared.rows.map((r) => normCode(r.serial_no)).sort();
              scannedSerials = (scan.scanned_serials ?? []).map((s) => s.trim()).filter(Boolean);
              const got = scannedSerials.map((s) => normCode(s)).sort();
              if (got.length !== want.length || got.join('|') !== want.join('|')) {
                throw new HttpError(
                  409,
                  `Nomor seri tidak cocok untuk ${line.sku}. Harus ${want.length} unit: ${want.join(', ')}`,
                  'wrong_serial',
                  { expected: want, scanned: got, line_id: line.id },
                );
              }
            }
            evidence.lines.push({
              line_id: line.id,
              sku: line.sku,
              scanned_item: scan.scanned_item,
              ...(scannedSerials.length ? { scanned_serials: scannedSerials } : {}),
            });
          }
        }
        // ----------------------------------------------------------------------

        const tasks: { task_id: string; sku: string; qty: number; to_location: string; policy: string }[] = [];

        for (const line of lines.rows) {
          const qty = Number(line.qty_received);
          if (qty <= 0) continue;
          const target = await pickPutawayTarget(c, ctx.tid, receipt.site_id, line.item_id);

          const serialRows = await c.query<{ id: string; serial_no: string }>(
            `select s.id::text, s.serial_no
               from receipt_serial rs join serial s on s.id = rs.serial_id
              where rs.receipt_line_id = $1 order by s.serial_no`,
            [line.id],
          );

          if (serialRows.rows.length > 0) {
            // Satu unit = satu baris saldo, karena itu dicatat per serial (qty selalu 1).
            for (const s of serialRows.rows) {
              await postMovement(c, {
                tenantId: ctx.tid, siteId: receipt.site_id, itemId: line.item_id, locationId: stagingId,
                lotId: line.lot_id, serialId: s.id, movementType: 'RECEIPT', qtyDelta: 1,
                uomCode: line.uom_code, refType: 'RECEIPT', refId: id, userId: ctx.sub,
                unitCost: line.unit_cost === null ? null : Number(line.unit_cost),
                note: `Penerimaan ${line.sku} / ${s.serial_no}`,
              });
              await c.query(
                `update serial set current_location_id = $1, lot_id = coalesce($2::uuid, lot_id) where id = $3`,
                [stagingId, line.lot_id, s.id],
              );
            }
          } else {
            await postMovement(c, {
              tenantId: ctx.tid, siteId: receipt.site_id, itemId: line.item_id, locationId: stagingId,
              lotId: line.lot_id, movementType: 'RECEIPT', qtyDelta: qty, uomCode: line.uom_code,
              refType: 'RECEIPT', refId: id, userId: ctx.sub, note: `Penerimaan ${line.sku}`,
              unitCost: line.unit_cost === null ? null : Number(line.unit_cost),
            });
          }

          const task = await c.query<{ id: string }>(
            `insert into task (tenant_id, site_id, task_type, status, priority, ref_type, ref_id,
                               from_location_id, to_location_id, item_id, qty, uom_code, lot_id, seq)
             values ($1,$2,'PUTAWAY','OPEN',50,'RECEIPT',$3,$4,$5,$6,$7,$8,$9,
                     coalesce((select max(seq) from task where site_id=$2 and status='OPEN'),0)+1)
             returning id::text`,
            [ctx.tid, receipt.site_id, id, stagingId, target.locationId, line.item_id, qty, line.uom_code, line.lot_id],
          );

          const locCode = await c.query<{ code: string }>(`select code from location where id = $1`, [target.locationId]);
          tasks.push({
            task_id: task.rows[0]!.id, sku: line.sku, qty,
            to_location: locCode.rows[0]?.code ?? '-', policy: target.policy,
          });
        }

        await c.query(
          `update receipt set status = 'CLOSED', received_at = now(), received_by = $2 where id = $1`,
          [id, ctx.sub],
        );
        if (mustScan) {
          await c.query(`update receipt set scanned_at = now(), scan_evidence = $2::jsonb where id = $1`, [
            id,
            JSON.stringify(evidence),
          ]);
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'receipt.confirm','receipt',$3,$4::jsonb,$5::inet)`,
          [
            ctx.tid,
            ctx.sub,
            id,
            JSON.stringify({
              tasks: tasks.length,
              scan_required: mustScan,
              scanned_lines: evidence.lines.length,
            }),
            req.ip,
          ],
        );
        await c.query(
          `insert into outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
           values ($1,'receipt.confirmed','receipt',$2,$3::jsonb)`,
          [ctx.tid, id, JSON.stringify({ receipt_id: id, tasks_created: tasks.length })],
        );

        return { receipt_id: id, status: 'CLOSED', staging_location: stagingId, putaway_tasks: tasks };
      });

      return reply.send(summary);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
