import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { nextDocNumber, q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { postMovement } from '../inventory/service.ts';

// ---------------------------------------------------------------------------
// Skema input
// ---------------------------------------------------------------------------
const createCountSchema = z.object({
  site_id: z.string().uuid(),
  type: z.enum(['FULL', 'ZONE', 'BIN', 'ABC', 'SPOT']),
  zone_id: z.string().uuid().optional(),
  location_ids: z.array(z.string().uuid()).optional(),
  item_id: z.string().uuid().optional(),
  scheduled_date: z.string().optional(),
  notes: z.string().optional(),
});

const countLineSchema = z.object({
  line_id: z.string().uuid(),
  counted_qty: z.number().min(0),
});

const addLineSchema = z.object({
  item_id: z.string().uuid(),
  location_id: z.string().uuid(),
  lot_id: z.string().uuid().optional(),
  serial_id: z.string().uuid().optional(),
  counted_qty: z.number().min(0),
});

const adjustmentSchema = z.object({
  site_id: z.string().uuid(),
  reason_code: z.string().min(2),
  note: z.string().optional(),
  lines: z
    .array(
      z.object({
        location_id: z.string().uuid(),
        item_id: z.string().uuid(),
        lot_id: z.string().uuid().optional(),
        serial_id: z.string().uuid().optional(),
        quality: z.enum(['GOOD', 'HOLD', 'QUARANTINE', 'DAMAGED', 'SCRAP']).optional(),
        qty_delta: z.number().refine((v) => v !== 0, 'qty_delta tidak boleh 0'),
        note: z.string().optional(),
      }),
    )
    .min(1),
});

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------
type Ctx = { tid: string; sub: string };

async function bumpCountStatus(c: pg.PoolClient, countId: string) {
  const st = await c.query<{ pending: string; counted: string }>(
    `select count(*) filter (where status = 'PENDING')::text as pending,
            count(*) filter (where status = 'COUNTED')::text as counted
       from cycle_count_line where count_id = $1`,
    [countId],
  );
  const pending = Number(st.rows[0]?.pending ?? 0);
  const counted = Number(st.rows[0]?.counted ?? 0);
  if (pending === 0) return;
  const next = counted > 0 ? 'IN_PROGRESS' : 'OPEN';
  await c.query(`update cycle_count set status = $1 where id = $2 and status = 'OPEN'`, [next, countId]);
}

async function loadCountForUpdate(c: pg.PoolClient, id: string, tenantId: string) {
  const res = await c.query<{
    id: string; site_id: string; status: string; count_no: string; type: string; zone_id: string | null;
  }>(
    `select id::text, site_id, status::text, count_no, type::text, zone_id::text
       from cycle_count where id = $1 and tenant_id = $2 for update`,
    [id, tenantId],
  );
  const row = res.rows[0];
  if (!row) throw new HttpError(404, 'Dokumen hitung tidak ditemukan', 'not_found');
  return row;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export async function countingRoutes(app: FastifyInstance) {
  // ---------------- CYCLE COUNT ----------------
  app.get('/api/v1/cycle-counts', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'count.execute');
      const query = req.query as { status?: string };
      const paging = bacaPaging(req, 50, 200);
      const rows = await q(
        `select c.id::text, c.count_no, c.type::text, c.status::text, c.scheduled_date,
                c.started_at, c.closed_at, z.code as zone,
                (select count(*) from cycle_count_line l where l.count_id = c.id) as line_count,
                (select count(*) from cycle_count_line l where l.count_id = c.id and l.status <> 'PENDING') as counted_lines,
                (select count(*) from cycle_count_line l where l.count_id = c.id and l.variance <> 0) as variance_lines
           from cycle_count c left join zone z on z.id = c.zone_id
          where c.tenant_id = $1 and ($2::text is null or c.status::text = $2)
            and ($3::text is null or c.count_no ilike $3 or coalesce(z.code, '') ilike $3)
          order by c.created_at desc
          limit $4 offset $5`,
        [ctx.tid, query.status ?? null, paging.pola, paging.limit, paging.offset],
      );
      const totalCount = await q1<{ n: string }>(
        `select count(*)::text as n
           from cycle_count c left join zone z on z.id = c.zone_id
          where c.tenant_id = $1 and ($2::text is null or c.status::text = $2)
            and ($3::text is null or c.count_no ilike $3 or coalesce(z.code, '') ilike $3)`,
        [ctx.tid, query.status ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(totalCount?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Buat dokumen hitung + snapshot stok sistem saat ini.
   * Snapshot diambil di awal supaya variance dihitung terhadap kondisi saat mulai,
   * bukan terhadap kondisi yang mungkin sudah berubah selama penghitungan.
   */
  app.post('/api/v1/cycle-counts', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'count.execute');
      const body = createCountSchema.parse(req.body);

      const result = await tx(async (c) => {
        const countNo = await nextDocNumber(c, ctx.tid, 'CYCLE_COUNT');
        const head = await c.query<{ id: string }>(
          `insert into cycle_count (tenant_id, site_id, count_no, type, status, scheduled_date,
                                    created_by, zone_id, item_id, notes)
           values ($1,$2,$3,$4,'OPEN',$5::date,$6,$7,$8,$9) returning id::text`,
          [
            ctx.tid, body.site_id, countNo, body.type, body.scheduled_date ?? null,
            ctx.sub, body.zone_id ?? null, body.item_id ?? null, body.notes ?? null,
          ],
        );
        const countId = head.rows[0]!.id;

        const rows = await c.query<{
          location_id: string; item_id: string; lot_id: string | null; serial_id: string | null; qty: number;
        }>(
          `select b.location_id::text, b.item_id::text, b.lot_id::text, b.serial_id::text, b.qty::float8 as qty
             from inventory_balance b
             join location l on l.id = b.location_id
            where b.tenant_id = $1 and b.site_id = $2 and b.qty > 0
              and ($3::uuid is null or l.zone_id = $3::uuid)
              and ($4::uuid[] is null or b.location_id = any($4::uuid[]))
              and ($5::uuid is null or b.item_id = $5::uuid)
            order by l.code, b.item_id`,
          [ctx.tid, body.site_id, body.zone_id ?? null, body.location_ids ?? null, body.item_id ?? null],
        );

        for (const row of rows.rows) {
          await c.query(
            `insert into cycle_count_line
               (count_id, location_id, item_id, lot_id, serial_id, system_qty, status)
             values ($1,$2,$3,$4,$5,$6,'PENDING')`,
            [countId, row.location_id, row.item_id, row.lot_id, row.serial_id, row.qty],
          );
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'cycle_count.create','cycle_count',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, countId, JSON.stringify({ type: body.type, lines: rows.rows.length })],
        );

        return { id: countId, count_no: countNo, line_count: rows.rows.length, type: body.type };
      });

      if (result.line_count === 0) {
        return reply.status(201).send({
          ...result,
          warning: 'Tidak ada baris snapshot pada cakupan ini. Tambahkan baris manual bila menemukan barang.',
        });
      }
      return reply.status(201).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Detail dokumen hitung.
   * Blind count: operator tanpa izin `count.approve` TIDAK melihat system_qty maupun variance.
   */
  app.get('/api/v1/cycle-counts/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'count.execute');
      const { id } = req.params as { id: string };
      const canSeeSystem = ctx.permissions.has('count.approve');

      const head = await q1(
        `select c.id::text, c.count_no, c.type::text, c.status::text, c.scheduled_date,
                c.started_at, c.closed_at, c.notes, z.code as zone
           from cycle_count c left join zone z on z.id = c.zone_id
          where c.id = $1 and c.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Dokumen hitung tidak ditemukan', 'not_found');

      const lines = await q(
        `select l.id::text, l.location_id::text, loc.code as location, i.sku, i.name,
                l.lot_id::text, lo.lot_no, l.serial_id::text, s.serial_no,
                l.counted_qty::float8 as counted_qty,
                l.status, l.counted_at,
                ${canSeeSystem ? 'l.system_qty::float8 as system_qty, l.variance::float8 as variance' : 'null::float8 as system_qty, null::float8 as variance'}
           from cycle_count_line l
           join item i on i.id = l.item_id
           join location loc on loc.id = l.location_id
           left join lot lo on lo.id = l.lot_id
           left join serial s on s.id = l.serial_id
          where l.count_id = $1
          order by loc.code, i.sku`,
        [id],
      );

      return reply.send({ ...head, blind: !canSeeSystem, lines });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Catat hasil hitung satu baris. */
  app.post('/api/v1/cycle-counts/:id/count', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'count.execute');
      const { id } = req.params as { id: string };
      const body = countLineSchema.parse(req.body);

      const out = await tx(async (c) => {
        const count = await loadCountForUpdate(c, id, ctx.tid);
        if (!['OPEN', 'IN_PROGRESS'].includes(count.status)) {
          throw new HttpError(409, `Dokumen hitung berstatus ${count.status}`, 'invalid_state');
        }
        const line = await c.query<{ id: string; status: string }>(
          `update cycle_count_line
              set counted_qty = $1, counted_by = $2, counted_at = now(), status = 'COUNTED'
            where id = $3 and count_id = $4
            returning id::text, status`,
          [body.counted_qty, ctx.sub, body.line_id, id],
        );
        if (!line.rows[0]) throw new HttpError(404, 'Baris hitung tidak ditemukan', 'not_found');
        await bumpCountStatus(c, id);
        return { line_id: line.rows[0].id, counted_qty: body.counted_qty, status: 'COUNTED' };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Tambah baris temuan: barang ada secara fisik tapi tidak ada di sistem.
   * system_qty = 0, sehingga seluruh counted_qty menjadi selisih positif.
   */
  app.post('/api/v1/cycle-counts/:id/lines', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'count.execute');
      const { id } = req.params as { id: string };
      const body = addLineSchema.parse(req.body);

      const out = await tx(async (c) => {
        const count = await loadCountForUpdate(c, id, ctx.tid);
        if (!['OPEN', 'IN_PROGRESS'].includes(count.status)) {
          throw new HttpError(409, `Dokumen hitung berstatus ${count.status}`, 'invalid_state');
        }
        const loc = await c.query(`select id from location where id = $1 and site_id = $2`, [
          body.location_id, count.site_id,
        ]);
        if (!loc.rows[0]) throw new HttpError(404, 'Lokasi tidak ada pada site ini', 'not_found');

        const inserted = await c.query<{ id: string }>(
          `insert into cycle_count_line
             (count_id, location_id, item_id, lot_id, serial_id, system_qty, counted_qty,
              counted_by, counted_at, status)
           values ($1,$2,$3,$4,$5,0,$6,$7,now(),'COUNTED') returning id::text`,
          [
            id, body.location_id, body.item_id, body.lot_id ?? null, body.serial_id ?? null,
            body.counted_qty, ctx.sub,
          ],
        );
        await bumpCountStatus(c, id);
        return { line_id: inserted.rows[0]!.id, counted_qty: body.counted_qty, status: 'COUNTED' };
      });

      return reply.status(201).send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Tutup dokumen hitung. Setiap selisih menjadi dokumen penyesuaian berstatus PENDING
   * yang WAJIB disetujui orang lain sebelum stok berubah.
   */
  app.post('/api/v1/cycle-counts/:id/close', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'count.approve');
      const { id } = req.params as { id: string };

      const summary = await tx(async (c) => {
        const count = await loadCountForUpdate(c, id, ctx.tid);
        if (!['OPEN', 'IN_PROGRESS'].includes(count.status)) {
          throw new HttpError(409, `Dokumen hitung berstatus ${count.status}`, 'invalid_state');
        }

        const pending = await c.query<{ n: string }>(
          `select count(*)::text as n from cycle_count_line where count_id = $1 and status = 'PENDING'`,
          [id],
        );
        if (Number(pending.rows[0]?.n ?? 0) > 0) {
          throw new HttpError(
            409,
            `Masih ada ${pending.rows[0]!.n} baris belum dihitung`,
            'count_incomplete',
          );
        }

        const variances = await c.query<{
          id: string; location_id: string; item_id: string; lot_id: string | null;
          serial_id: string | null; variance: number; quality: string;
        }>(
          `select l.id::text, l.location_id::text, l.item_id::text, l.lot_id::text, l.serial_id::text,
                  l.variance::float8 as variance, coalesce(b.quality::text,'GOOD') as quality
             from cycle_count_line l
             left join inventory_balance b
               on b.site_id = (select site_id from cycle_count where id = $1)
              and b.location_id = l.location_id and b.item_id = l.item_id
              and coalesce(b.lot_id,'00000000-0000-0000-0000-000000000000'::uuid) = coalesce(l.lot_id,'00000000-0000-0000-0000-000000000000'::uuid)
              and coalesce(b.serial_id,'00000000-0000-0000-0000-000000000000'::uuid) = coalesce(l.serial_id,'00000000-0000-0000-0000-000000000000'::uuid)
            where l.count_id = $1 and l.variance <> 0`,
          [id],
        );

        let adjustmentId: string | null = null;
        let adjustmentNo: string | null = null;

        if (variances.rows.length > 0) {
          adjustmentNo = await nextDocNumber(c, ctx.tid, 'ADJUSTMENT');
          const adj = await c.query<{ id: string }>(
            `insert into inventory_adjustment
               (tenant_id, site_id, adj_no, reason_code, note, status, requested_by, source_type, source_id)
             values ($1,$2,$3,'CYCLE_COUNT',$4,'PENDING',$5,'CYCLE_COUNT',$6) returning id::text`,
            [
              ctx.tid, count.site_id, adjustmentNo,
              `Selisih dari ${count.count_no}`, ctx.sub, id,
            ],
          );
          adjustmentId = adj.rows[0]!.id;
          for (const v of variances.rows) {
            await c.query(
              `insert into inventory_adjustment_line
                 (adjustment_id, location_id, item_id, lot_id, serial_id, quality, qty_delta, uom_code, cycle_count_line_id)
               select $1,$2,$3,$4,$5,$6,$7, i.base_uom, $8 from item i where i.id = $3`,
              [
                adjustmentId, v.location_id, v.item_id, v.lot_id, v.serial_id,
                v.quality, v.variance, v.id,
              ],
            );
          }
        }

        await c.query(
          `update cycle_count_line set status = 'APPROVED' where count_id = $1 and variance = 0`,
          [id],
        );
        await c.query(
          `update cycle_count set status = 'CLOSED', closed_at = now(), started_at = coalesce(started_at, now())
            where id = $1`,
          [id],
        );
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'cycle_count.close','cycle_count',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ variance_lines: variances.rows.length, adjustment: adjustmentNo })],
        );

        return {
          count_id: id,
          count_no: count.count_no,
          status: 'CLOSED',
          variance_lines: variances.rows.length,
          adjustment_id: adjustmentId,
          adjustment_no: adjustmentNo,
          total_qty_delta: variances.rows.reduce((s, r) => s + Number(r.variance), 0),
        };
      });

      return reply.send(summary);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------------- ADJUSTMENT ----------------
  app.get('/api/v1/adjustments', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { status?: string };
      const paging = bacaPaging(req, 50, 200);
      const rows = await q(
        `select a.id::text, a.adj_no, a.reason_code, a.status, a.source_type, a.created_at,
                req.full_name as requested_by, app.full_name as approved_by, a.approved_at,
                (select count(*) from inventory_adjustment_line l where l.adjustment_id = a.id) as line_count,
                (select coalesce(sum(l.qty_delta),0)::float8 from inventory_adjustment_line l where l.adjustment_id = a.id) as total_delta
           from inventory_adjustment a
           left join app_user req on req.id = a.requested_by
           left join app_user app on app.id = a.approved_by
          where a.tenant_id = $1 and ($2::text is null or a.status = $2)
            and ($3::text is null or a.adj_no ilike $3 or a.reason_code ilike $3
                 or coalesce(req.full_name, '') ilike $3)
          order by a.created_at desc
          limit $4 offset $5`,
        [ctx.tid, query.status ?? null, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from inventory_adjustment a
           left join app_user req on req.id = a.requested_by
          where a.tenant_id = $1
            and ($2::text is null or a.status = $2)
            and ($3::text is null or a.adj_no ilike $3 or a.reason_code ilike $3
                 or coalesce(req.full_name, '') ilike $3)`,
        [ctx.tid, query.status ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/adjustments/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const { id } = req.params as { id: string };
      const head = await q1(
        `select a.id::text, a.adj_no, a.reason_code, a.note, a.status, a.source_type, a.source_id::text,
                a.created_at, a.approved_at, req.full_name as requested_by, app.full_name as approved_by
           from inventory_adjustment a
           left join app_user req on req.id = a.requested_by
           left join app_user app on app.id = a.approved_by
          where a.id = $1 and a.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Penyesuaian tidak ditemukan', 'not_found');
      const lines = await q(
        `select l.id::text, loc.code as location, i.sku, i.name, lo.lot_no, s.serial_no,
                l.quality, l.qty_delta::float8, l.uom_code, l.note
           from inventory_adjustment_line l
           join location loc on loc.id = l.location_id
           join item i on i.id = l.item_id
           left join lot lo on lo.id = l.lot_id
           left join serial s on s.id = l.serial_id
          where l.adjustment_id = $1 order by i.sku`,
        [id],
      );
      return reply.send({ ...head, lines });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Pengajuan penyesuaian manual (di luar cycle count). */
  app.post('/api/v1/adjustments', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.adjust.request');
      const body = adjustmentSchema.parse(req.body);

      const created = await tx(async (c) => {
        const adjNo = await nextDocNumber(c, ctx.tid, 'ADJUSTMENT');
        const head = await c.query<{ id: string }>(
          `insert into inventory_adjustment
             (tenant_id, site_id, adj_no, reason_code, note, status, requested_by, source_type)
           values ($1,$2,$3,$4,$5,'PENDING',$6,'MANUAL') returning id::text`,
          [ctx.tid, body.site_id, adjNo, body.reason_code, body.note ?? null, ctx.sub],
        );
        const adjId = head.rows[0]!.id;
        for (const line of body.lines) {
          await c.query(
            `insert into inventory_adjustment_line
               (adjustment_id, location_id, item_id, lot_id, serial_id, quality, qty_delta, uom_code, note)
             select $1,$2,$3,$4,$5,$6,$7, i.base_uom, $8 from item i where i.id = $3`,
            [
              adjId, line.location_id, line.item_id, line.lot_id ?? null, line.serial_id ?? null,
              line.quality ?? 'GOOD', line.qty_delta, line.note ?? null,
            ],
          );
        }
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'adjustment.request','inventory_adjustment',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, adjId, JSON.stringify({ reason: body.reason_code, lines: body.lines.length })],
        );
        return { id: adjId, adj_no: adjNo, status: 'PENDING' };
      });

      return reply.status(201).send(created);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Setujui & posting penyesuaian.
   * Aturan wajib: penyetuju HARUS berbeda dari pengaju (segregation of duties).
   * Baris yang bertabrakan dengan reservasi order aktif ditolak, bukan dipaksa.
   */
  app.post('/api/v1/adjustments/:id/approve', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.adjust.approve');
      const { id } = req.params as { id: string };

      const result = await tx(async (c) => {
        const head = await c.query<{
          id: string; site_id: string; status: string; requested_by: string | null; adj_no: string;
        }>(
          `select id::text, site_id, status, requested_by::text, adj_no
             from inventory_adjustment where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const adj = head.rows[0];
        if (!adj) throw new HttpError(404, 'Penyesuaian tidak ditemukan', 'not_found');
        if (adj.status !== 'PENDING') {
          throw new HttpError(409, `Penyesuaian berstatus ${adj.status}`, 'invalid_state');
        }
        if (adj.requested_by === ctx.sub) {
          throw new HttpError(
            403,
            'Pengaju dan penyetuju tidak boleh orang yang sama (segregation of duties)',
            'same_user_approval',
          );
        }

        const lines = await c.query<{
          id: string; location_id: string; item_id: string; lot_id: string | null; serial_id: string | null;
          quality: string; qty_delta: number; uom_code: string; cycle_count_line_id: string | null;
        }>(
          `select id::text, location_id::text, item_id::text, lot_id::text, serial_id::text,
                  quality::text, qty_delta::float8, uom_code, cycle_count_line_id::text
             from inventory_adjustment_line where adjustment_id = $1 order by id`,
          [id],
        );
        if (lines.rows.length === 0) throw new HttpError(409, 'Penyesuaian tanpa baris', 'empty_adjustment');

        // Cek bentrok reservasi sebelum menulis apa pun.
        const blocked: { sku: string; reason: string }[] = [];
        for (const line of lines.rows) {
          if (line.qty_delta >= 0) continue;
          const bal = await c.query<{ qty: number; qty_reserved: number; sku: string }>(
            `select b.qty::float8, b.qty_reserved::float8, i.sku
               from inventory_balance b join item i on i.id = b.item_id
              where b.site_id = $1 and b.location_id = $2 and b.item_id = $3
                and coalesce(b.lot_id,'00000000-0000-0000-0000-000000000000'::uuid) = coalesce($4::uuid,'00000000-0000-0000-0000-000000000000'::uuid)
                and coalesce(b.serial_id,'00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid,'00000000-0000-0000-0000-000000000000'::uuid)`,
            [adj.site_id, line.location_id, line.item_id, line.lot_id, line.serial_id],
          );
          const row = bal.rows[0];
          if (!row) continue;
          const afterQty = row.qty + line.qty_delta;
          if (afterQty < row.qty_reserved) {
            blocked.push({ sku: row.sku, reason: `stok setelah koreksi (${afterQty}) < reservasi (${row.qty_reserved})` });
          }
        }
        if (blocked.length > 0) {
          throw new HttpError(409, 'Ada baris yang bertabrakan dengan reservasi order aktif', 'reserved_conflict', blocked);
        }

        for (const line of lines.rows) {
          await postMovement(c, {
            tenantId: ctx.tid,
            siteId: adj.site_id,
            itemId: line.item_id,
            locationId: line.location_id,
            lotId: line.lot_id,
            serialId: line.serial_id,
            quality: line.quality,
            movementType: 'ADJUST',
            qtyDelta: line.qty_delta,
            uomCode: line.uom_code,
            refType: 'ADJUSTMENT',
            refId: id,
            userId: ctx.sub,
            note: `Penyesuaian ${adj.adj_no}`,
          });

          if (line.serial_id) {
            if (line.qty_delta < 0) {
              await c.query(`update serial set status = 'LOST', current_location_id = null where id = $1`, [
                line.serial_id,
              ]);
            } else {
              await c.query(`update serial set status = 'IN_STOCK', current_location_id = $1 where id = $2`, [
                line.location_id, line.serial_id,
              ]);
            }
          }
          if (line.cycle_count_line_id) {
            await c.query(`update cycle_count_line set status = 'APPROVED' where id = $1`, [
              line.cycle_count_line_id,
            ]);
          }
        }

        await c.query(
          `update inventory_adjustment
              set status = 'POSTED', approved_by = $2, approved_at = now()
            where id = $1`,
          [id, ctx.sub],
        );
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'adjustment.post','inventory_adjustment',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ lines: lines.rows.length, adj_no: adj.adj_no })],
        );
        await c.query(
          `insert into outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
           values ($1,'adjustment.posted','inventory_adjustment',$2,$3::jsonb)`,
          [ctx.tid, id, JSON.stringify({ adj_no: adj.adj_no, lines: lines.rows.length })],
        );

        return { id, adj_no: adj.adj_no, status: 'POSTED', posted_lines: lines.rows.length };
      });

      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/adjustments/:id/reject', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.adjust.approve');
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { reason?: string };

      const out = await tx(async (c) => {
        const res = await c.query<{ status: string; adj_no: string }>(
          `update inventory_adjustment
              set status = 'REJECTED', rejected_by = $2, rejected_at = now(), reject_reason = $3
            where id = $1 and tenant_id = $4 and status = 'PENDING'
            returning status, adj_no`,
          [id, ctx.sub, body.reason ?? null, ctx.tid],
        );
        if (!res.rows[0]) {
          const cur = await c.query<{ status: string }>(
            `select status from inventory_adjustment where id = $1 and tenant_id = $2`,
            [id, ctx.tid],
          );
          if (!cur.rows[0]) throw new HttpError(404, 'Penyesuaian tidak ditemukan', 'not_found');
          throw new HttpError(409, `Penyesuaian berstatus ${cur.rows[0].status}`, 'invalid_state');
        }
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'adjustment.reject','inventory_adjustment',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ reason: body.reason ?? null })],
        );
        return { id, adj_no: res.rows[0].adj_no, status: 'REJECTED' };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
