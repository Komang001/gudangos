import type { FastifyInstance } from 'fastify';
import { q } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';

/**
 * Data grafik untuk halaman Ringkasan.
 *
 * Dua pertanyaan yang dijawab:
 *  1. "Seberapa sibuk gudang 14 hari terakhir, dan arahnya masuk atau keluar?"
 *  2. "Berapa lama penyesuaian stok menggantung sebelum diputuskan?"
 *
 * Keduanya dihitung di database (satu query, tanpa tarik seluruh ledger ke Node),
 * memakai zona waktu gudang supaya "hari" berarti hari kerja di gudang itu.
 */

type SiteRow = { id: string; code: string; timezone: string };

async function siteOf(siteId: string): Promise<SiteRow | null> {
  const rows = await q<SiteRow>(
    'select id, code, timezone from site where id = $1',
    [siteId],
  );
  return rows[0] ?? null;
}

export async function insightRoutes(app: FastifyInstance) {
  // ------------------------------------------------ throughput 14 hari ------
  app.get('/api/v1/reports/throughput', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const query = req.query as { site_id?: string; days?: string };
      if (!query.site_id) throw new HttpError(400, 'site_id wajib diisi', 'missing_site');
      const days = Math.min(Math.max(Number(query.days ?? 14), 7), 90);
      const site = await siteOf(query.site_id);
      if (!site) throw new HttpError(404, 'Gudang tidak ditemukan', 'site_not_found');

      // Deret hari dibuat di SQL agar hari tanpa pergerakan tetap muncul (bernilai 0).
      const harian = await q<{ d: string; in_qty: string; out_qty: string; movements: string }>(
        `with hari as (
           select generate_series(
             ((now() at time zone $4)::date - ($3::int - 1)),
             (now() at time zone $4)::date,
             interval '1 day'
           )::date as d
         )
         select hari.d::text as d,
                coalesce(sum(case when sl.qty_delta > 0 then sl.qty_delta end), 0)::text as in_qty,
                coalesce(sum(case when sl.qty_delta < 0 then -sl.qty_delta end), 0)::text as out_qty,
                count(sl.id)::text as movements
           from hari
           left join stock_ledger sl
             on sl.tenant_id = $1
            and sl.site_id = $2
            and (sl.occurred_at at time zone $4)::date = hari.d
          group by hari.d
          order by hari.d`,
        [ctx.tid, query.site_id, days, site.timezone],
      );

      const perJenis = await q<{ movement_type: string; movements: string; qty: string }>(
        `select movement_type::text as movement_type,
                count(*)::text as movements,
                coalesce(sum(abs(qty_delta)), 0)::text as qty
           from stock_ledger
          where tenant_id = $1
            and site_id = $2
            and occurred_at >= now() - ($3::int || ' days')::interval
          group by movement_type
          order by count(*) desc`,
        [ctx.tid, query.site_id, days],
      );

      const total = harian.reduce(
        (a, r) => ({
          in_qty: a.in_qty + Number(r.in_qty),
          out_qty: a.out_qty + Number(r.out_qty),
          movements: a.movements + Number(r.movements),
        }),
        { in_qty: 0, out_qty: 0, movements: 0 },
      );

      return reply.send({
        site: { id: site.id, code: site.code, timezone: site.timezone },
        days: harian.map((r) => ({
          date: r.d,
          in_qty: Number(r.in_qty),
          out_qty: Number(r.out_qty),
          movements: Number(r.movements),
        })),
        totals: total,
        by_type: perJenis.map((r) => ({
          movement_type: r.movement_type,
          movements: Number(r.movements),
          qty: Number(r.qty),
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // -------------------------------------------- umur persetujuan stok ------
  app.get('/api/v1/reports/approval-aging', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const query = req.query as { site_id?: string };
      if (!query.site_id) throw new HttpError(400, 'site_id wajib diisi', 'missing_site');

      const buckets = await q<{ bucket: string; jumlah: string; tertua_jam: string | null }>(
        `with p as (
           select created_at,
                  extract(epoch from (now() - created_at)) / 3600 as jam
             from inventory_adjustment
            where tenant_id = $1 and site_id = $2 and status = 'PENDING'
         )
         select b.bucket,
                count(p.jam)::text as jumlah,
                max(p.jam)::text as tertua_jam
           from (values ('lt2', 0, 2), ('h2_8', 2, 8), ('h8_24', 8, 24), ('gt24', 24, null))
                as b(bucket, bawah, atas)
           left join p
             on p.jam >= b.bawah
            and (b.atas is null or p.jam < b.atas)
          group by b.bucket, b.bawah
          order by b.bawah`,
        [ctx.tid, query.site_id],
      );

      const label: Record<string, string> = {
        lt2: 'kurang dari 2 jam',
        h2_8: '2–8 jam',
        h8_24: '8–24 jam',
        gt24: 'lebih dari 24 jam',
      };
      const data = buckets.map((b) => ({
        bucket: b.bucket,
        label: label[b.bucket] ?? b.bucket,
        count: Number(b.jumlah),
        oldest_hours: b.tertua_jam === null ? null : Number(b.tertua_jam),
      }));
      const total = data.reduce((s, b) => s + b.count, 0);

      return reply.send({
        buckets: data,
        pending_total: total,
        oldest_hours: data.reduce<number | null>(
          (m, b) => (b.oldest_hours === null ? m : Math.max(m ?? 0, b.oldest_hours)),
          null,
        ),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
