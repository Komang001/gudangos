import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { completeTaskInTx } from './service.ts';

const completeSchema = z.object({
  to_location_id: z.string().uuid().optional(),
  note: z.string().optional(),
  client_txn_id: z.string().optional(),
  scanned_location: z.string().max(64).optional(),
  scanned_item: z.string().max(64).optional(),
  scanned_serial: z.string().max(64).optional(),
  /** short pick: jumlah yang benar-benar diambil, plus alasannya bila kurang */
  qty_picked: z.number().min(0).optional(),
  short_reason: z.string().max(120).optional(),
  /** putaway/isi-ulang: bukti scan bin tujuan dan (opsional) nomor seri */
  scanned_to_location: z.string().max(64).optional(),
  scanned_serials: z.array(z.string().min(1)).optional(),
});

export async function taskRoutes(app: FastifyInstance) {
  /** Antrean kerja: beranda operator ("Tugas saya"). */
  app.get('/api/v1/tasks', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const query = req.query as { status?: string; mine?: string; type?: string };
      const paging = bacaPaging(req, 25, 200);
      const rows = await q(
        `select t.id::text, t.task_type, t.status, t.priority, t.seq, t.qty, t.uom_code,
                lf.code as from_location, lt.code as to_location,
                i.sku, i.name, i.tracking_mode,
                coalesce(lo.lot_no, s.serial_no) as identity,
                t.created_at, t.assigned_at, t.minutes_actual
           from task t
           left join location lf on lf.id = t.from_location_id
           left join location lt on lt.id = t.to_location_id
           left join item i on i.id = t.item_id
           left join lot lo on lo.id = t.lot_id
           left join serial s on s.id = t.serial_id
          where t.tenant_id = $1
            and ($2::text is null or t.status::text = $2::text)
            and ($3::boolean is not true or t.assignee_id = $4::uuid)
            and ($5::text is null or t.task_type::text = $5::text)
            and ($6::text is null or i.sku ilike $6 or coalesce(i.name, '') ilike $6
                 or coalesce(lf.code, '') ilike $6 or coalesce(lt.code, '') ilike $6)
          order by t.priority asc, t.seq asc nulls last, t.created_at asc
          limit $7 offset $8`,
        [
          ctx.tid, query.status ?? null, query.mine === 'true', ctx.sub, query.type ?? null,
          paging.pola, paging.limit, paging.offset,
        ],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from task t
           left join location lf on lf.id = t.from_location_id
           left join location lt on lt.id = t.to_location_id
           left join item i on i.id = t.item_id
          where t.tenant_id = $1
            and ($2::text is null or t.status::text = $2::text)
            and ($3::boolean is not true or t.assignee_id = $4::uuid)
            and ($5::text is null or t.task_type::text = $5::text)
            and ($6::text is null or i.sku ilike $6 or coalesce(i.name, '') ilike $6
                 or coalesce(lf.code, '') ilike $6 or coalesce(lt.code, '') ilike $6)`,
        [ctx.tid, query.status ?? null, query.mine === 'true', ctx.sub, query.type ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Detail satu tugas untuk layar operator.
   * Menyertakan kode lokasi dan barcode utama supaya aplikasi bisa menolak scan
   * yang salah tempat/barang sebelum transaksi ditulis.
   */
  app.get('/api/v1/tasks/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const { id } = req.params as { id: string };
      const row = await q1(
        `select t.id::text, t.task_type, t.status, t.qty::float8 as qty, t.uom_code, t.seq, t.priority,
                t.note, t.created_at, t.assigned_at,
                lf.id::text as from_location_id, lf.code as from_location,
                lt.id::text as to_location_id, lt.code as to_location,
                i.id::text as item_id, i.sku, i.name, i.tracking_mode,
                b.barcode,
                lo.lot_no, to_char(lo.expiry_date,'YYYY-MM-DD') as expiry_date,
                s.serial_no,
                u.full_name as assignee
           from task t
           left join location lf on lf.id = t.from_location_id
           left join location lt on lt.id = t.to_location_id
           left join item i on i.id = t.item_id
           left join item_barcode b on b.item_id = i.id and b.is_primary
           left join lot lo on lo.id = t.lot_id
           left join serial s on s.id = t.serial_id
           left join app_user u on u.id = t.assignee_id
          where t.id = $1 and t.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!row) throw new HttpError(404, 'Tugas tidak ditemukan', 'not_found');
      return reply.send(row);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Ambil tugas untuk diri sendiri (mencegah dua operator mengerjakan hal sama). */
  app.post('/api/v1/tasks/:id/claim', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const { id } = req.params as { id: string };
      const updated = await q<{ id: string; status: string; assignee_id: string }>(
        `update task
            set status = 'ASSIGNED', assignee_id = $2, assigned_at = now(), started_at = now()
          where id = $1 and tenant_id = $3 and status = 'OPEN'
            and (coalesce(array_length($4::uuid[], 1), 0) = 0 or site_id = any($4::uuid[]))
          returning id::text, status::text, assignee_id::text`,
        [id, ctx.sub, ctx.tid, ctx.siteIds],
      );
      if (!updated[0]) {
        const current = await q<{ status: string; assignee_id: string | null }>(
          `select status::text, assignee_id::text from task where id = $1 and tenant_id = $2`,
          [id, ctx.tid],
        );
        if (!current[0]) throw new HttpError(404, 'Tugas tidak ditemukan', 'not_found');
        throw new HttpError(
          409,
          `Tugas sudah diambil orang lain atau berstatus ${current[0].status}`,
          'already_claimed',
        );
      }
      return reply.send(updated[0]);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Selesaikan tugas. Logika dipakai bersama dengan endpoint sync offline. */
  app.post('/api/v1/tasks/:id/complete', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const { id } = req.params as { id: string };
      const body = completeSchema.parse(req.body ?? {});
      const result = await tx((c) =>
        completeTaskInTx(c, { tenantId: ctx.tid, userId: ctx.sub, ip: req.ip }, id, body),
      );
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
