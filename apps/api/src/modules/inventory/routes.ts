import type { FastifyInstance } from 'fastify';
import { q, q1 } from '../../db.ts';
import { authenticate, requirePerm, sendError, assertSiteAccess } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';

export async function inventoryRoutes(app: FastifyInstance) {
  /** Stok tersedia (sudah dikurangi reservasi), dikelompokkan per item. */
  app.get('/api/v1/inventory/available', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { item_id?: string; site_id?: string };
      assertSiteAccess(ctx, query.site_id);
      const paging = bacaPaging(req, 200, 500);
      const rows = await q(
        `select i.id::text as item_id, i.sku, i.name, i.tracking_mode, i.base_uom,
                coalesce((select sum(b.qty - b.qty_reserved) from inventory_balance b
                           where b.item_id = i.id and b.quality = 'GOOD'
                             and ($2::uuid is null or b.site_id = $2::uuid)), 0)::numeric(18,4) as qty_available,
                coalesce((select sum(b.qty) from inventory_balance b
                           where b.item_id = i.id
                             and ($2::uuid is null or b.site_id = $2::uuid)), 0)::numeric(18,4) as qty_on_hand,
                coalesce((select sum(b.qty_reserved) from inventory_balance b
                           where b.item_id = i.id
                             and ($2::uuid is null or b.site_id = $2::uuid)), 0)::numeric(18,4) as qty_reserved,
                coalesce((select count(distinct b.location_id) from inventory_balance b
                           where b.item_id = i.id and b.qty > 0
                             and ($2::uuid is null or b.site_id = $2::uuid)), 0) as bin_count,
                coalesce((select string_agg(distinct l.code, ', ' order by l.code)
                            from inventory_balance b join location l on l.id = b.location_id
                           where b.item_id = i.id and b.qty > 0
                             and ($2::uuid is null or b.site_id = $2::uuid)), '') as bin_codes
           from item i
          where i.tenant_id = $1
            and ($3::uuid is null or i.id = $3::uuid)
            and ($4::text is null or i.sku ilike $4 or i.name ilike $4)
          order by i.sku
          limit $5 offset $6`,
        [ctx.tid, query.site_id ?? null, query.item_id ?? null, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n from item i
          where i.tenant_id = $1 and ($2::text is null or i.sku ilike $2 or i.name ilike $2)`,
        [ctx.tid, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Detail per slot/bin — dipakai layar "di mana barang ini". */
  app.get('/api/v1/inventory/slots', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { item_id?: string; site_id?: string; limit?: string };
      const limit = Math.min(Number(query.limit ?? 100), 500);
      assertSiteAccess(ctx, query.site_id);
      const rows = await q(
        `select v.item_id::text, v.location_id::text as location_id, v.lot_id::text as lot_id,
                v.qty, v.qty_reserved, v.qty_available, v.quality,
                l.code as location_code, z.code as zone_code, lo.lot_no, lo.expiry_date,
                s.serial_no, i.sku, i.name
           from v_inventory_available v
           join location l on l.id = v.location_id
           join zone z on z.id = l.zone_id
           join item i on i.id = v.item_id
           left join lot lo on lo.id = v.lot_id
           left join serial s on s.id = v.serial_id
          where v.tenant_id = $1
            and ($2::uuid is null or v.item_id = $2::uuid)
            and ($3::uuid is null or v.site_id = $3::uuid)
          order by i.sku, lo.expiry_date nulls last, s.serial_no nulls last
          limit $4`,
        [ctx.tid, query.item_id ?? null, query.site_id ?? null, limit],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Ledger mutasi — bukti audit per item. */
  app.get('/api/v1/inventory/ledger', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { item_id?: string };
      const paging = bacaPaging(req, 200, 500);
      const rows = await q(
        `select sl.id::text, sl.movement_type, sl.qty_delta, sl.qty_after, sl.occurred_at,
                sl.unit_cost::float8, sl.value_delta::float8, sl.value_after::float8,
                sl.ref_type, sl.ref_id::text, l.code as location_code, i.sku,
                coalesce(lo.lot_no, s.serial_no) as identity, u.full_name as actor
           from stock_ledger sl
           join location l on l.id = sl.location_id
           join item i on i.id = sl.item_id
           left join lot lo on lo.id = sl.lot_id
           left join serial s on s.id = sl.serial_id
           left join app_user u on u.id = sl.user_id
          where sl.tenant_id = $1
            and ($2::uuid is null or sl.item_id = $2::uuid)
            and ($3::text is null or i.sku ilike $3 or coalesce(lo.lot_no, s.serial_no, '') ilike $3
                 or sl.ref_type ilike $3)
          order by sl.id desc
          limit $4 offset $5`,
        [ctx.tid, query.item_id ?? null, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from stock_ledger sl
           join item i on i.id = sl.item_id
           left join lot lo on lo.id = sl.lot_id
           left join serial s on s.id = sl.serial_id
          where sl.tenant_id = $1
            and ($2::uuid is null or sl.item_id = $2::uuid)
            and ($3::text is null or i.sku ilike $3 or coalesce(lo.lot_no, s.serial_no, '') ilike $3
                 or sl.ref_type ilike $3)`,
        [ctx.tid, query.item_id ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Ringkasan akurasi & nilai operasional untuk dashboard supervisor. */
  app.get('/api/v1/inventory/kpi', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const stock = await q1<{ sku_count: string; total_qty: string }>(
        `select count(distinct item_id)::text as sku_count, coalesce(sum(qty),0)::text as total_qty
           from inventory_balance where tenant_id = $1`,
        [ctx.tid],
      );
      const tasks = await q<{ task_type: string; open: string; done_today: string; avg_min: string | null }>(
        `select task_type,
                count(*) filter (where status in ('OPEN','ASSIGNED','IN_PROGRESS'))::text as open,
                count(*) filter (where status = 'COMPLETED' and completed_at::date = current_date)::text as done_today,
                round(avg(minutes_actual) filter (where completed_at::date = current_date), 2)::text as avg_min
           from task
          where tenant_id = $1
          group by task_type
          order by task_type`,
        [ctx.tid],
      );
      return reply.send({ stock, tasks });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
