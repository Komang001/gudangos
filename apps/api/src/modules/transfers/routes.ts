import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { nextDocNumber, q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError, assertSiteAccess } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { postMovement } from '../inventory/service.ts';

/**
 * Transfer antar gudang dengan dua langkah:
 *   DRAFT -> (send) stok pindah ke lokasi transit gudang tujuan -> IN_PROGRESS
 *   IN_PROGRESS -> (receive) stok masuk bin tujuan -> CLOSED
 * Stok tidak pernah "hilang": selama perjalanan ia berada di bin TRANSIT-01 gudang tujuan.
 */

const lineSchema = z.object({
  item_id: z.string().uuid(),
  from_location_id: z.string().uuid(),
  lot_id: z.string().uuid().nullable().optional(),
  qty: z.number().positive(),
});

const createSchema = z.object({
  from_site_id: z.string().uuid(),
  to_site_id: z.string().uuid(),
  note: z.string().max(200).optional(),
  lines: z.array(lineSchema).min(1),
});

const receiveSchema = z.object({ to_location_id: z.string().uuid() });

async function transitLocation(c: pg.PoolClient, siteId: string): Promise<string> {
  const row = await c.query<{ id: string }>(
    `select id::text from location where site_id = $1 and code = 'TRANSIT-01' limit 1`,
    [siteId],
  );
  if (!row.rows[0]) throw new HttpError(409, 'Lokasi transit gudang tujuan belum ada', 'no_transit_location');
  return row.rows[0].id;
}

export async function transferRoutes(app: FastifyInstance) {
  app.get('/api/v1/transfers', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string; status?: string };
      assertSiteAccess(ctx, query.site_id);
      const paging = bacaPaging(req, 50, 200);
      const rows = await q(
        `select t.id::text, t.transfer_no, t.status::text, t.note, t.created_at, t.sent_at, t.received_at,
                fs.code as from_site, ts.code as to_site,
                (select count(*) from stock_transfer_line l where l.transfer_id = t.id) as line_count,
                (select coalesce(sum(l.qty),0) from stock_transfer_line l where l.transfer_id = t.id) as qty_total
           from stock_transfer t
           join site fs on fs.id = t.from_site_id
           join site ts on ts.id = t.to_site_id
          where t.tenant_id = $1
            and ($2::uuid is null or t.from_site_id = $2::uuid or t.to_site_id = $2::uuid)
            and ($3::text is null or t.status::text = $3)
            and ($4::text is null or t.transfer_no ilike $4 or coalesce(t.note, '') ilike $4)
          order by t.created_at desc
          limit $5 offset $6`,
        [ctx.tid, query.site_id ?? null, query.status ?? null, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from stock_transfer t
          where t.tenant_id = $1
            and ($2::uuid is null or t.from_site_id = $2::uuid or t.to_site_id = $2::uuid)
            and ($3::text is null or t.status::text = $3)
            and ($4::text is null or t.transfer_no ilike $4 or coalesce(t.note, '') ilike $4)`,
        [ctx.tid, query.site_id ?? null, query.status ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/transfers/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const { id } = req.params as { id: string };
      const head = await q1(
        `select t.id::text, t.transfer_no, t.status::text, t.note, t.created_at, t.sent_at, t.received_at,
                t.from_site_id::text, t.to_site_id::text, fs.code as from_site, ts.code as to_site
           from stock_transfer t
           join site fs on fs.id = t.from_site_id
           join site ts on ts.id = t.to_site_id
          where t.id = $1 and t.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Transfer tidak ditemukan', 'not_found');
      const lines = await q(
        `select l.id::text, l.line_no, l.qty::float8, l.uom_code, i.sku, i.name,
                l.lot_id::text, lo.lot_no,
                fl.code as from_location, tl.code as to_location
           from stock_transfer_line l
           join item i on i.id = l.item_id
           left join lot lo on lo.id = l.lot_id
           join location fl on fl.id = l.from_location_id
           left join location tl on tl.id = l.to_location_id
          where l.transfer_id = $1
          order by l.line_no`,
        [id],
      );
      return reply.send({ ...head, lines });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/transfers', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'transfer.execute');
      const body = createSchema.parse(req.body ?? {});
      if (body.from_site_id === body.to_site_id) {
        throw new HttpError(400, 'Gudang asal dan tujuan harus berbeda', 'same_site');
      }
      assertSiteAccess(ctx, body.from_site_id);
      assertSiteAccess(ctx, body.to_site_id);

      const out = await tx(async (c) => {
        const sites = await c.query<{ id: string; code: string }>(
          `select id::text, code from site where tenant_id = $1 and id = any($2::uuid[])`,
          [ctx.tid, [body.from_site_id, body.to_site_id]],
        );
        if (sites.rows.length !== 2) throw new HttpError(404, 'Gudang tidak ditemukan', 'not_found');

        const transferNo = await nextDocNumber(c, ctx.tid, 'TRANSFER');
        const head = await c.query<{ id: string }>(
          `insert into stock_transfer (tenant_id, transfer_no, from_site_id, to_site_id, note, created_by)
           values ($1,$2,$3,$4,$5,$6) returning id::text`,
          [ctx.tid, transferNo, body.from_site_id, body.to_site_id, body.note ?? null, ctx.sub],
        );
        const transferId = head.rows[0]!.id;

        let lineNo = 0;
        for (const line of body.lines) {
          lineNo += 1;
          const item = await c.query<{ id: string; base_uom: string; is_active: boolean }>(
            `select id::text, base_uom, is_active from item where id = $1 and tenant_id = $2`,
            [line.item_id, ctx.tid],
          );
          const it = item.rows[0];
          if (!it || !it.is_active) throw new HttpError(400, `Barang ${line.item_id} tidak valid`, 'unknown_item');

          const loc = await c.query(
            `select 1 from location l join site s on s.id = l.site_id
              where l.id = $1 and s.tenant_id = $2 and l.site_id = $3`,
            [line.from_location_id, ctx.tid, body.from_site_id],
          );
          if (!loc.rows[0]) throw new HttpError(400, 'Bin asal bukan milik gudang asal', 'bad_from_location');

          await c.query(
            `insert into stock_transfer_line (transfer_id, line_no, item_id, lot_id, qty, uom_code, from_location_id)
             values ($1,$2,$3,$4,$5,$6,$7)`,
            [transferId, lineNo, line.item_id, line.lot_id ?? null, line.qty, it.base_uom, line.from_location_id],
          );
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'transfer.create','stock_transfer',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, transferId, JSON.stringify({ transfer_no: transferNo, lines: body.lines.length }), req.ip],
        );

        return { id: transferId, transfer_no: transferNo, status: 'DRAFT', lines: lineNo };
      });

      return reply.status(201).send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/transfers/:id/send', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'transfer.execute');
      const { id } = req.params as { id: string };

      const out = await tx(async (c) => {
        const head = await c.query<{ status: string; from_site_id: string; to_site_id: string; transfer_no: string }>(
          `select status::text, from_site_id::text, to_site_id::text, transfer_no
             from stock_transfer where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const h = head.rows[0];
        if (!h) throw new HttpError(404, 'Transfer tidak ditemukan', 'not_found');
        if (h.status !== 'DRAFT') throw new HttpError(409, `Transfer berstatus ${h.status}`, 'invalid_state');
        assertSiteAccess(ctx, h.from_site_id);

        const transit = await transitLocation(c, h.to_site_id);
        const lines = await c.query<{ item_id: string; lot_id: string | null; qty: string; uom_code: string; from_location_id: string }>(
          `select item_id::text, lot_id::text, qty::text, uom_code, from_location_id::text
             from stock_transfer_line where transfer_id = $1 order by line_no`,
          [id],
        );

        for (const line of lines.rows) {
          // Nilai ikut berpindah: keluar sebesar rata-rata gudang asal,
          // masuk ke gudang tujuan dengan harga yang sama (nilai tidak menguap).
          const srcCost = await c.query<{ avg_cost: string }>(
            `select avg_cost from item_cost where site_id = $1 and item_id = $2`,
            [h.from_site_id, line.item_id],
          );
          const transferCost = Number(srcCost.rows[0]?.avg_cost ?? 0);

          await postMovement(c, {
            tenantId: ctx.tid,
            siteId: h.from_site_id,
            locationId: line.from_location_id,
            itemId: line.item_id,
            lotId: line.lot_id,
            qtyDelta: -Number(line.qty),
            uomCode: line.uom_code,
            movementType: 'TRANSFER',
            refType: 'STOCK_TRANSFER',
            refId: id,
            userId: ctx.sub,
            note: `Kirim ${h.transfer_no} ke gudang tujuan`,
          });
          await postMovement(c, {
            tenantId: ctx.tid,
            siteId: h.to_site_id,
            locationId: transit,
            unitCost: transferCost,
            itemId: line.item_id,
            lotId: line.lot_id,
            qtyDelta: Number(line.qty),
            uomCode: line.uom_code,
            movementType: 'TRANSFER',
            refType: 'STOCK_TRANSFER',
            refId: id,
            userId: ctx.sub,
            note: `Di perjalanan (${h.transfer_no})`,
          });
        }

        await c.query(`update stock_transfer set status = 'IN_PROGRESS', sent_at = now() where id = $1`, [id]);
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'transfer.send','stock_transfer',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ transfer_no: h.transfer_no, lines: lines.rows.length }), req.ip],
        );
        return { id, status: 'IN_PROGRESS', moved_lines: lines.rows.length };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/transfers/:id/receive', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'transfer.execute');
      const { id } = req.params as { id: string };
      const body = receiveSchema.parse(req.body ?? {});

      const out = await tx(async (c) => {
        const head = await c.query<{ status: string; from_site_id: string; to_site_id: string; transfer_no: string }>(
          `select status::text, from_site_id::text, to_site_id::text, transfer_no
             from stock_transfer where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const h = head.rows[0];
        if (!h) throw new HttpError(404, 'Transfer tidak ditemukan', 'not_found');
        if (h.status !== 'IN_PROGRESS') throw new HttpError(409, `Transfer berstatus ${h.status}`, 'invalid_state');
        assertSiteAccess(ctx, h.to_site_id);

        const loc = await c.query(
          `select 1 from location l join site s on s.id = l.site_id
            where l.id = $1 and s.tenant_id = $2 and l.site_id = $3`,
          [body.to_location_id, ctx.tid, h.to_site_id],
        );
        if (!loc.rows[0]) throw new HttpError(400, 'Bin tujuan bukan milik gudang tujuan', 'bad_to_location');

        const transit = await transitLocation(c, h.to_site_id);
        const lines = await c.query<{ id: string; item_id: string; lot_id: string | null; qty: string; uom_code: string }>(
          `select id::text, item_id::text, lot_id::text, qty::text, uom_code
             from stock_transfer_line where transfer_id = $1 order by line_no`,
          [id],
        );

        for (const line of lines.rows) {
          await postMovement(c, {
            tenantId: ctx.tid,
            siteId: h.to_site_id,
            locationId: transit,
            itemId: line.item_id,
            lotId: line.lot_id,
            qtyDelta: -Number(line.qty),
            uomCode: line.uom_code,
            movementType: 'TRANSFER',
            refType: 'STOCK_TRANSFER',
            refId: id,
            userId: ctx.sub,
            note: `Terima ${h.transfer_no}`,
          });
          await postMovement(c, {
            tenantId: ctx.tid,
            siteId: h.to_site_id,
            locationId: body.to_location_id,
            itemId: line.item_id,
            lotId: line.lot_id,
            qtyDelta: Number(line.qty),
            uomCode: line.uom_code,
            movementType: 'TRANSFER',
            refType: 'STOCK_TRANSFER',
            refId: id,
            userId: ctx.sub,
            note: `Diterima dari gudang asal (${h.transfer_no})`,
          });
          await c.query(`update stock_transfer_line set to_location_id = $2 where id = $1`, [line.id, body.to_location_id]);
        }

        await c.query(`update stock_transfer set status = 'CLOSED', received_at = now() where id = $1`, [id]);
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'transfer.receive','stock_transfer',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ transfer_no: h.transfer_no, lines: lines.rows.length, to_location: body.to_location_id }), req.ip],
        );
        return { id, status: 'CLOSED', received_lines: lines.rows.length };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/transfers/:id/cancel', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'transfer.execute');
      const { id } = req.params as { id: string };

      const updated = await q1<{ id: string }>(
        `update stock_transfer set status = 'CANCELLED'
          where id = $1 and tenant_id = $2 and status = 'DRAFT' returning id::text`,
        [id, ctx.tid],
      );
      if (!updated) throw new HttpError(409, 'Hanya transfer berstatus DRAFT yang bisa dibatalkan', 'invalid_state');
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, ip_address)
         values ($1,$2,'transfer.cancel','stock_transfer',$3,$4::inet)`,
        [ctx.tid, ctx.sub, id, req.ip],
      );
      return reply.send({ id, status: 'CANCELLED' });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
