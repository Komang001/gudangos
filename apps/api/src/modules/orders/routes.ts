import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { nextDocNumber, q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { allocateOrder } from '../outbound/service.ts';

const createSchema = z.object({
  site_id: z.string().uuid(),
  order_no: z.string().optional(),
  customer_id: z.string().uuid().optional(),
  channel: z.string().optional(),
  priority: z.number().int().optional(),
  carrier_id: z.string().uuid().optional(),
  requested_ship_date: z.string().optional(),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        qty: z.number().positive(),
        uom_code: z.string().min(1),
      }),
    )
    .min(1),
});

export async function orderRoutes(app: FastifyInstance) {
  app.get('/api/v1/orders', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.read');
      const query = req.query as { status?: string };
      const paging = bacaPaging(req, 50, 200);
      const rows = await q(
        `select o.id::text, o.order_no, o.status::text, o.priority, o.channel,
                o.requested_ship_date, o.created_at, c.name as customer,
                (select count(*) from order_line ol where ol.order_id = o.id) as line_count,
                (select coalesce(sum(qty_ordered),0)::float8 from order_line ol where ol.order_id = o.id) as qty_ordered,
                (select coalesce(sum(qty_allocated),0)::float8 from order_line ol where ol.order_id = o.id) as qty_allocated,
                (select coalesce(sum(qty_picked),0)::float8 from order_line ol where ol.order_id = o.id) as qty_picked,
                (select coalesce(sum(qty_shipped),0)::float8 from order_line ol where ol.order_id = o.id) as qty_shipped,
                (select coalesce(sum(qty_ordered - qty_shipped),0)::float8 from order_line ol where ol.order_id = o.id) as qty_backorder
           from sales_order o left join customer c on c.id = o.customer_id
          where o.tenant_id = $1 and ($2::text is null or o.status::text = $2)
            and ($3::text is null or o.order_no ilike $3 or coalesce(c.name, '') ilike $3
                 or coalesce(o.channel, '') ilike $3)
          order by o.created_at desc
          limit $4 offset $5`,
        [ctx.tid, query.status ?? null, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from sales_order o left join customer c on c.id = o.customer_id
          where o.tenant_id = $1
            and ($2::text is null or o.status::text = $2)
            and ($3::text is null or o.order_no ilike $3 or coalesce(c.name, '') ilike $3
                 or coalesce(o.channel, '') ilike $3)`,
        [ctx.tid, query.status ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/orders/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.read');
      const { id } = req.params as { id: string };
      const head = await q1(
        `select o.id::text, o.order_no, o.status::text, o.channel, o.priority, o.requested_ship_date,
                c.name as customer, ca.name as carrier
           from sales_order o
           left join customer c on c.id = o.customer_id
           left join carrier ca on ca.id = o.carrier_id
          where o.id = $1 and o.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Order tidak ditemukan', 'not_found');
      const lines = await q(
        `select ol.id::text, ol.line_no, i.sku, i.name, i.tracking_mode,
                ol.qty_ordered::float8, ol.qty_allocated::float8, ol.qty_picked::float8, ol.qty_shipped::float8,
                (ol.qty_ordered - ol.qty_shipped)::float8 as qty_backorder,
                ol.uom_code
           from order_line ol join item i on i.id = ol.item_id
          where ol.order_id = $1 order by ol.line_no`,
        [id],
      );
      const allocations = await q(
        `select a.id::text, a.status, a.qty::float8, l.code as location, lo.lot_no, s.serial_no,
                ol.line_no,
                (select t.status::text from task t where t.ref_type='ALLOCATION' and t.ref_id = a.id order by t.created_at desc limit 1) as task_status
           from allocation a
           join order_line ol on ol.id = a.order_line_id
           join location l on l.id = a.location_id
           left join lot lo on lo.id = a.lot_id
           left join serial s on s.id = a.serial_id
          where ol.order_id = $1 order by ol.line_no, a.allocated_at`,
        [id],
      );
      return reply.send({ ...head, lines, allocations });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/orders', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.write');
      const body = createSchema.parse(req.body);

      const created = await tx(async (c) => {
        const orderNo = body.order_no ?? (await nextDocNumber(c, ctx.tid, 'ORDER'));
        const head = await c.query<{ id: string }>(
          `insert into sales_order (tenant_id, site_id, order_no, customer_id, channel, priority,
                                    carrier_id, requested_ship_date, status)
           values ($1,$2,$3,$4,$5,coalesce($6,100),$7,$8::date,'OPEN') returning id::text`,
          [
            ctx.tid, body.site_id, orderNo, body.customer_id ?? null, body.channel ?? null,
            body.priority ?? null, body.carrier_id ?? null, body.requested_ship_date ?? null,
          ],
        );
        const orderId = head.rows[0]!.id;
        let lineNo = 0;
        for (const line of body.lines) {
          lineNo += 1;
          const item = await c.query(`select id from item where id = $1 and tenant_id = $2`, [line.item_id, ctx.tid]);
          if (!item.rows[0]) throw new HttpError(404, `Barang ${line.item_id} tidak ada`, 'item_not_found');
          await c.query(
            `insert into order_line (order_id, line_no, item_id, qty_ordered, uom_code)
             values ($1,$2,$3,$4,$5)`,
            [orderId, lineNo, line.item_id, line.qty, line.uom_code],
          );
        }
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'order.create','sales_order',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, orderId, JSON.stringify(body)],
        );
        return { id: orderId, order_no: orderNo };
      });

      return reply.status(201).send({ ...created, status: 'OPEN' });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/orders/:id/allocate', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.allocate');
      const { id } = req.params as { id: string };
      const summary = await tx((c) => allocateOrder(c, ctx.tid, id, ctx.sub));
      return reply.send(summary);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Batalkan order: lepas seluruh reservasi yang belum dipicking. */
  app.post('/api/v1/orders/:id/cancel', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.write');
      const { id } = req.params as { id: string };

      const released = await tx(async (c) => {
        const order = await c.query<{ status: string }>(
          `select status::text from sales_order where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        if (!order.rows[0]) throw new HttpError(404, 'Order tidak ditemukan', 'not_found');
        if (order.rows[0].status === 'CLOSED') {
          throw new HttpError(409, 'Order sudah dikirim, tidak bisa dibatalkan', 'invalid_state');
        }

        const allocs = await c.query<{
          id: string; inventory_balance_id: string; qty: number; serial_id: string | null;
        }>(
          `select a.id::text, a.inventory_balance_id::text, a.qty::float8, a.serial_id::text
             from allocation a join order_line ol on ol.id = a.order_line_id
            where ol.order_id = $1 and a.status = 'ALLOCATED' for update of a`,
          [id],
        );
        for (const a of allocs.rows) {
          await c.query(`update inventory_balance set qty_reserved = greatest(0, qty_reserved - $1) where id = $2`, [
            a.qty, a.inventory_balance_id,
          ]);
          await c.query(`update allocation set status = 'CANCELLED' where id = $1`, [a.id]);
          if (a.serial_id) await c.query(`update serial set status = 'IN_STOCK' where id = $1`, [a.serial_id]);
        }
        await c.query(`update order_line set qty_allocated = 0 where order_id = $1 and qty_picked = 0`, [id]);
        await c.query(`update sales_order set status = 'CANCELLED' where id = $1`, [id]);
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
           values ($1,$2,'order.cancel','sales_order',$3,$4::jsonb)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ released: allocs.rows.length })],
        );
        return { released: allocs.rows.length };
      });

      return reply.send({ id, status: 'CANCELLED', ...released });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
