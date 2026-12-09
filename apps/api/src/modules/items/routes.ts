import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1 } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { infoHalaman } from '../../paging.ts';

const createItemSchema = z.object({
  sku: z.string().min(2),
  name: z.string().min(2),
  category: z.string().optional(),
  tracking_mode: z.enum(['NONE', 'LOT', 'SERIAL', 'LOT_SERIAL']).default('NONE'),
  base_uom: z.string().min(1),
  barcode: z.string().optional(),
  standard_cost: z.number().nonnegative().optional(),
  min_stock: z.number().nonnegative().optional(),
  reorder_point: z.number().nonnegative().optional(),
  serial_prefix: z.string().optional(),
  attrs: z.record(z.unknown()).optional(),
});

export async function itemRoutes(app: FastifyInstance) {
  app.get('/api/v1/items', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.read');
      const query = req.query as { q?: string; limit?: string; offset?: string; active?: string };
      const limit = Math.min(Number(query.limit ?? 50), 200);
      const offset = Number(query.offset ?? 0);
      const search = query.q ? `%${query.q}%` : null;
      const activeOnly = query.active === 'true' ? true : query.active === 'false' ? false : null;
      const rows = await q(
        `select i.id::text, i.sku, i.name, i.category, i.tracking_mode, i.base_uom,
                i.min_stock, i.reorder_point, i.is_active, i.standard_cost::float8,
                (select count(*) from item_barcode b where b.item_id = i.id) as barcode_count
           from item i
          where i.tenant_id = $1
            and ($2::text is null or i.sku ilike $2 or i.name ilike $2)
            and ($5::boolean is null or i.is_active = $5::boolean)
          order by i.sku
          limit $3 offset $4`,
        [ctx.tid, search, limit, offset, activeOnly],
      );
      const total = await q1<{ count: string }>(
        `select count(*)::text from item
          where tenant_id = $1
            and ($2::text is null or sku ilike $2 or name ilike $2)
            and ($3::boolean is null or is_active = $3::boolean)`,
        [ctx.tid, search, activeOnly],
      );
      return reply.send({
        data: rows,
        total: Number(total?.count ?? 0),
        limit,
        offset,
        page: infoHalaman(limit, offset, Number(total?.count ?? 0)),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/items', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.write');
      const body = createItemSchema.parse(req.body);
      const created = await q1<{ id: string }>(
        `insert into item (tenant_id, sku, name, category, tracking_mode, base_uom,
                           min_stock, reorder_point, serial_prefix, attrs, standard_cost)
         values ($1,$2,$3,$4,$5,$6,coalesce($7,0),$8,$9,coalesce($10::jsonb,'{}'::jsonb),coalesce($11,0))
         returning id::text`,
        [
          ctx.tid, body.sku, body.name, body.category ?? null, body.tracking_mode, body.base_uom,
          body.min_stock ?? null, body.reorder_point ?? null, body.serial_prefix ?? null,
          body.attrs ? JSON.stringify(body.attrs) : null, body.standard_cost ?? null,
        ],
      );
      if (!created) throw new HttpError(500, 'Gagal membuat item');
      await q(
        `insert into item_uom (item_id, uom_code, factor, is_base) values ($1,$2,1,true)
         on conflict (item_id, uom_code) do nothing`,
        [created.id, body.base_uom],
      );
      await q(
        `insert into item_barcode (item_id, barcode, uom_code, is_primary) values ($1,$2,$3,true)
         on conflict (item_id, barcode) do nothing`,
        [created.id, body.barcode ?? body.sku, body.base_uom],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'item.create','item',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, created.id, JSON.stringify(body), req.ip],
      );
      return reply.status(201).send({ id: created.id, ...body });
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'SKU atau barcode sudah dipakai', 'duplicate'));
      return sendError(reply, err);
    }
  });

  return app;
}
