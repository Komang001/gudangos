import { type FastifyInstance } from 'fastify';
import { q, q1 } from '../../db.ts';
import { authenticate, requirePerm, sendError } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';

/**
 * Laporan nilai persediaan (moving average).
 *
 * Angka diambil dari `item_cost` yang dipelihara `postMovement` — satu sumber,
 * sehingga dashboard, ledger, dan laporan tidak bisa saling bertentangan.
 */
export async function valuationRoutes(app: FastifyInstance) {
  /** Nilai persediaan per barang pada satu gudang + totalnya. */
  app.get('/api/v1/reports/valuation', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const query = req.query as { site_id?: string; category?: string; only_stock?: string };
      const paging = bacaPaging(req, 500, 500);

      const rows = await q<{
        item_id: string; sku: string; name: string; category: string | null;
        qty_on_hand: number; avg_cost: number; total_value: number;
      }>(
        `select ic.item_id::text, i.sku, i.name, i.category,
                ic.qty_on_hand::float8, ic.avg_cost::float8, ic.total_value::float8
           from item_cost ic
           join item i on i.id = ic.item_id
           join site s on s.id = ic.site_id
          where s.tenant_id = $1
            and ($2::uuid is null or ic.site_id = $2::uuid)
            and ($3::text is null or i.category = $3)
            and ($4::boolean is not true or ic.qty_on_hand <> 0)
            and ($5::text is null or i.sku ilike $5 or i.name ilike $5 or coalesce(i.category, '') ilike $5)
          order by ic.total_value desc, i.sku
          limit $6 offset $7`,
        [
          ctx.tid, query.site_id ?? null, query.category ?? null, query.only_stock === 'true',
          paging.pola, paging.limit, paging.offset,
        ],
      );

      // Ringkasan selalu dihitung dari SELURUH baris yang cocok filter, bukan hanya halaman ini.
      const ringkas = await q1<{ n: string; qty: string; nilai: string; tanpa_harga: string }>(
        `select count(*)::text as n,
                coalesce(sum(ic.qty_on_hand), 0)::text as qty,
                coalesce(sum(ic.total_value), 0)::text as nilai,
                count(*) filter (where ic.qty_on_hand <> 0 and ic.avg_cost = 0)::text as tanpa_harga
           from item_cost ic
           join item i on i.id = ic.item_id
           join site s on s.id = ic.site_id
          where s.tenant_id = $1
            and ($2::uuid is null or ic.site_id = $2::uuid)
            and ($3::text is null or i.category = $3)
            and ($4::boolean is not true or ic.qty_on_hand <> 0)
            and ($5::text is null or i.sku ilike $5 or i.name ilike $5 or coalesce(i.category, '') ilike $5)`,
        [ctx.tid, query.site_id ?? null, query.category ?? null, query.only_stock === 'true', paging.pola],
      );

      return reply.send({
        data: rows,
        page: infoHalaman(paging.limit, paging.offset, angka(ringkas?.n)),
        summary: {
          sku: angka(ringkas?.n),
          total_qty: Number(Number(ringkas?.qty ?? 0).toFixed(4)),
          total_value: Number(Number(ringkas?.nilai ?? 0).toFixed(2)),
          sku_tanpa_harga: angka(ringkas?.tanpa_harga),
        },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Kartu stok: riwayat movement dengan nilai per baris (audit + penelusuran). */
  app.get('/api/v1/reports/stock-card', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const query = req.query as { site_id?: string; item_id?: string; limit?: string };
      const limit = Math.min(Number(query.limit ?? 100), 500);

      const rows = await q(
        `select sl.id::text, sl.occurred_at, sl.movement_type, l.code as location_code,
                sl.qty_delta::float8, sl.qty_after::float8,
                sl.unit_cost::float8, sl.value_delta::float8, sl.value_after::float8,
                sl.ref_type, sl.ref_id::text, i.sku, i.name,
                coalesce(lo.lot_no, se.serial_no) as identity, u.full_name as actor
           from stock_ledger sl
           join item i on i.id = sl.item_id
           join location l on l.id = sl.location_id
           left join lot lo on lo.id = sl.lot_id
           left join serial se on se.id = sl.serial_id
           left join app_user u on u.id = sl.user_id
          where sl.tenant_id = $1
            and ($2::uuid is null or sl.site_id = $2::uuid)
            and ($3::uuid is null or sl.item_id = $3::uuid)
          order by sl.occurred_at desc, sl.id desc
          limit $4`,
        [ctx.tid, query.site_id ?? null, query.item_id ?? null, limit],
      );

      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Shrinkage (susut) dalam rupiah: nilai stok yang hilang karena penyesuaian negatif,
   * pemusnahan barang rusak, dan selisih hitung — bukan karena penjualan.
   */
  app.get('/api/v1/reports/shrinkage', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const query = req.query as { site_id?: string; days?: string };
      const days = Math.min(Math.max(Number(query.days ?? 30), 1), 366);

      const rows = await q<{
        bucket: string; movements: number; qty: number; value: number;
      }>(
        `select coalesce(sl.ref_type, 'PENYESUAIAN') as bucket,
                count(*)::int as movements,
                sum(sl.qty_delta)::float8 as qty,
                sum(-sl.value_delta)::float8 as value   -- kerugian disajikan positif
           from stock_ledger sl
           join site s on s.id = sl.site_id
          where s.tenant_id = $1
            and ($2::uuid is null or sl.site_id = $2::uuid)
            and sl.occurred_at >= now() - ($3::int || ' days')::interval
            and sl.value_delta < 0
            and sl.movement_type = 'ADJUST'
          group by 1
          order by 4 desc`,
        [ctx.tid, query.site_id ?? null, days],
      );

      const total = rows.reduce((s, r) => s + Number(r.value), 0);
      return reply.send({
        data: rows,
        summary: { hari: days, total_kerugian: Number(total.toFixed(2)) },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
