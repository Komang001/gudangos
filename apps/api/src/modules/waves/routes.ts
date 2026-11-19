import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { createWave, createShipment } from '../outbound/service.ts';

const waveSchema = z.object({
  site_id: z.string().uuid(),
  order_ids: z.array(z.string().uuid()).optional(),
  carrier_id: z.string().uuid().optional(),
  strategy: z.enum(['ZONE', 'CARRIER', 'ORDER']).optional(),
});

const shipmentSchema = z.object({
  site_id: z.string().uuid(),
  order_ids: z.array(z.string().uuid()).min(1),
  carrier_id: z.string().uuid().optional(),
  tracking_no: z.string().optional(),
  /** true = kirim yang sudah dipicking, sisanya jadi backorder (status PARTIAL). */
  partial: z.boolean().optional(),
});

export async function waveRoutes(app: FastifyInstance) {
  app.get('/api/v1/waves', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.read');
      const rows = await q(
        `select w.id::text, w.wave_no, w.status::text, w.strategy, w.order_count,
                w.created_at, w.released_at,
                (select count(*) from task t where t.wave_id = w.id) as task_count,
                (select count(*) from task t where t.wave_id = w.id and t.status = 'COMPLETED') as task_done
           from wave w where w.tenant_id = $1 order by w.created_at desc limit 50`,
        [ctx.tid],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/waves/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.read');
      const { id } = req.params as { id: string };
      const head = await q1(
        `select id::text, wave_no, status::text, strategy, order_count, created_at
           from wave where id = $1 and tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Wave tidak ditemukan', 'not_found');
      const tasks = await q(
        `select t.id::text, t.seq, t.status::text, t.qty::float8,
                lf.code as from_location, lt.code as to_location,
                i.sku, coalesce(lo.lot_no, s.serial_no) as identity,
                o.order_no, a.status as allocation_status
           from task t
           join location lf on lf.id = t.from_location_id
           join location lt on lt.id = t.to_location_id
           join item i on i.id = t.item_id
           left join lot lo on lo.id = t.lot_id
           left join serial s on s.id = t.serial_id
           left join allocation a on a.id = t.ref_id and t.ref_type = 'ALLOCATION'
           left join order_line ol on ol.id = a.order_line_id
           left join sales_order o on o.id = ol.order_id
          where t.wave_id = $1 order by t.seq`,
        [id],
      );
      return reply.send({ ...head, tasks });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/waves', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.assign');
      const body = waveSchema.parse(req.body);
      const result = await tx((c) =>
        createWave(c, ctx.tid, body.site_id, ctx.sub, {
          order_ids: body.order_ids,
          carrier_id: body.carrier_id ?? null,
          strategy: body.strategy,
        }),
      );
      return reply.status(201).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}

export async function shipmentRoutes(app: FastifyInstance) {
  app.get('/api/v1/shipments', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.read');
      const rows = await q(
        `select s.id::text, s.shipment_no, s.status::text, s.tracking_no, s.shipped_at,
                ca.name as carrier,
                (select count(*) from shipment_line sl where sl.shipment_id = s.id) as line_count,
                (select coalesce(sum(sl.qty),0)::float8 from shipment_line sl where sl.shipment_id = s.id) as total_qty
           from shipment s left join carrier ca on ca.id = s.carrier_id
          where s.tenant_id = $1 order by s.shipped_at desc nulls last limit 50`,
        [ctx.tid],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/shipments/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.read');
      const { id } = req.params as { id: string };
      const head = await q1(
        `select id::text, shipment_no, status::text, tracking_no, packed_at, shipped_at
           from shipment where id = $1 and tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Pengiriman tidak ditemukan', 'not_found');
      const lines = await q(
        `select sl.id::text, i.sku, i.name, sl.qty::float8, sl.uom_code,
                coalesce(lo.lot_no, s.serial_no) as identity, o.order_no
           from shipment_line sl
           join item i on i.id = sl.item_id
           left join lot lo on lo.id = sl.lot_id
           left join serial s on s.id = sl.serial_id
           left join order_line ol on ol.id = sl.order_line_id
           left join sales_order o on o.id = ol.order_id
          where sl.shipment_id = $1 order by i.sku`,
        [id],
      );
      return reply.send({ ...head, lines });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/shipments', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'order.write');
      const body = shipmentSchema.parse(req.body);
      const result = await tx((c) =>
        createShipment(c, ctx.tid, body.site_id, ctx.sub, {
          order_ids: body.order_ids,
          carrier_id: body.carrier_id ?? null,
          tracking_no: body.tracking_no ?? null,
          partial: body.partial ?? false,
        }),
      );
      return reply.status(201).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
