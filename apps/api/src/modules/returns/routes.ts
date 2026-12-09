import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { nextDocNumber, q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError, assertSiteAccess } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { postMovement } from '../inventory/service.ts';

/**
 * Retur pelanggan (RMA).
 * Barang kembali dicatat dengan KONDISI, karena itulah inti retur:
 *   GOOD       -> masuk stok normal (available)
 *   HOLD/QUARANTINE/DAMAGED -> masuk bin karantina, tidak bisa dialokasikan
 *   SCRAP      -> tidak menambah stok sama sekali (barang dimusnahkan)
 * Barang berserial wajib menyebut nomor seri dan dikembalikan ke status IN_STOCK/DAMAGED.
 */

const lineSchema = z.object({
  item_id: z.string().uuid(),
  qty: z.number().positive(),
  condition: z.enum(['GOOD', 'HOLD', 'QUARANTINE', 'DAMAGED', 'SCRAP']).default('GOOD'),
  location_id: z.string().uuid().nullable().optional(),
  lot_no: z.string().max(64).nullable().optional(),
  serial_no: z.string().max(64).nullable().optional(),
});

const createSchema = z.object({
  site_id: z.string().uuid(),
  customer_id: z.string().uuid().nullable().optional(),
  order_id: z.string().uuid().nullable().optional(),
  reason: z.string().max(200).optional(),
  lines: z.array(lineSchema).min(1),
});

const receiveSchema = z.object({
  default_location_id: z.string().uuid().nullable().optional(),
});

async function resolveLot(
  c: pg.PoolClient,
  tenantId: string,
  itemId: string,
  lotNo: string | null | undefined,
): Promise<string | null> {
  if (!lotNo) return null;
  const lot = await c.query<{ id: string }>(
    `insert into lot (tenant_id, item_id, lot_no) values ($1,$2,$3)
     on conflict (tenant_id, item_id, lot_no) do update set lot_no = excluded.lot_no
     returning id::text`,
    [tenantId, itemId, lotNo],
  );
  return lot.rows[0]!.id;
}

export async function returnRoutes(app: FastifyInstance) {
  app.get('/api/v1/returns', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'return.execute');
      const query = req.query as { site_id?: string; status?: string };
      assertSiteAccess(ctx, query.site_id);
      const paging = bacaPaging(req, 50, 200);
      const rows = await q(
        `select r.id::text, r.return_no, r.status::text, r.reason, r.created_at, r.received_at,
                s.code as site_code, c.name as customer_name,
                (select count(*) from customer_return_line l where l.return_id = r.id) as line_count,
                (select coalesce(sum(l.qty),0) from customer_return_line l where l.return_id = r.id) as qty_total
           from customer_return r
           join site s on s.id = r.site_id
           left join customer c on c.id = r.customer_id
          where r.tenant_id = $1
            and ($2::uuid is null or r.site_id = $2::uuid)
            and ($3::text is null or r.status::text = $3)
            and ($4::text is null or r.return_no ilike $4 or coalesce(c.name, '') ilike $4
                 or coalesce(r.reason, '') ilike $4)
          order by r.created_at desc
          limit $5 offset $6`,
        [ctx.tid, query.site_id ?? null, query.status ?? null, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from customer_return r
           left join customer c on c.id = r.customer_id
          where r.tenant_id = $1
            and ($2::uuid is null or r.site_id = $2::uuid)
            and ($3::text is null or r.status::text = $3)
            and ($4::text is null or r.return_no ilike $4 or coalesce(c.name, '') ilike $4
                 or coalesce(r.reason, '') ilike $4)`,
        [ctx.tid, query.site_id ?? null, query.status ?? null, paging.pola],
      );
      return reply.send({ data: rows, page: infoHalaman(paging.limit, paging.offset, angka(total?.n)) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/returns/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'return.execute');
      const { id } = req.params as { id: string };
      const head = await q1(
        `select r.id::text, r.return_no, r.status::text, r.reason, r.created_at, r.received_at,
                r.site_id::text, s.code as site_code, c.name as customer_name
           from customer_return r
           join site s on s.id = r.site_id
           left join customer c on c.id = r.customer_id
          where r.id = $1 and r.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!head) throw new HttpError(404, 'Retur tidak ditemukan', 'not_found');
      const lines = await q(
        `select l.id::text, l.line_no, l.qty::float8, l.uom_code, l.condition::text,
                i.sku, i.name, i.tracking_mode::text,
                lo.lot_no, se.serial_no, loc.code as location
           from customer_return_line l
           join item i on i.id = l.item_id
           left join lot lo on lo.id = l.lot_id
           left join serial se on se.id = l.serial_id
           left join location loc on loc.id = l.location_id
          where l.return_id = $1
          order by l.line_no`,
        [id],
      );
      return reply.send({ ...head, lines });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/returns', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'return.execute');
      const body = createSchema.parse(req.body ?? {});
      assertSiteAccess(ctx, body.site_id);

      const out = await tx(async (c) => {
        const site = await c.query(`select 1 from site where id = $1 and tenant_id = $2`, [body.site_id, ctx.tid]);
        if (!site.rows[0]) throw new HttpError(404, 'Gudang tidak ditemukan', 'not_found');

        const returnNo = await nextDocNumber(c, ctx.tid, 'RETURN');
        const head = await c.query<{ id: string }>(
          `insert into customer_return (tenant_id, site_id, return_no, customer_id, order_id, reason, created_by)
           values ($1,$2,$3,$4,$5,$6,$7) returning id::text`,
          [ctx.tid, body.site_id, returnNo, body.customer_id ?? null, body.order_id ?? null, body.reason ?? null, ctx.sub],
        );
        const returnId = head.rows[0]!.id;

        let lineNo = 0;
        for (const line of body.lines) {
          lineNo += 1;
          const item = await c.query<{ id: string; base_uom: string; tracking_mode: string }>(
            `select id::text, base_uom, tracking_mode::text from item where id = $1 and tenant_id = $2 and is_active`,
            [line.item_id, ctx.tid],
          );
          const it = item.rows[0];
          if (!it) throw new HttpError(400, `Barang ${line.item_id} tidak aktif/ tidak ditemukan`, 'unknown_item');

          const needsSerial = it.tracking_mode === 'SERIAL' || it.tracking_mode === 'LOT_SERIAL';
          if (needsSerial && !line.serial_no) {
            throw new HttpError(400, `Barang ${line.item_id} wajib menyebutkan nomor seri`, 'serial_required');
          }
          if (needsSerial && line.qty !== 1) {
            throw new HttpError(400, 'Satu baris retur berserial harus qty 1', 'serial_qty');
          }
          if (line.condition !== 'SCRAP' && !line.location_id) {
            throw new HttpError(400, 'Bin tujuan wajib untuk barang yang kembali ke stok', 'location_required');
          }
          if (line.location_id) {
            const loc = await c.query(
              `select 1 from location l join site s on s.id = l.site_id
                where l.id = $1 and s.tenant_id = $2 and l.site_id = $3`,
              [line.location_id, ctx.tid, body.site_id],
            );
            if (!loc.rows[0]) throw new HttpError(400, 'Bin tujuan bukan milik gudang ini', 'bad_location');
          }

          const lotId = await resolveLot(c, ctx.tid, line.item_id, line.lot_no);
          let serialId: string | null = null;
          if (needsSerial) {
            const serial = await c.query<{ id: string }>(
              `select id::text from serial where tenant_id = $1 and item_id = $2 and serial_no = $3`,
              [ctx.tid, line.item_id, line.serial_no],
            );
            if (!serial.rows[0]) {
              throw new HttpError(404, `Nomor seri ${line.serial_no} tidak terdaftar di sistem`, 'unknown_serial');
            }
            serialId = serial.rows[0].id;
          }

          await c.query(
            `insert into customer_return_line
               (return_id, line_no, item_id, lot_id, serial_id, qty, uom_code, condition, location_id)
             values ($1,$2,$3,$4,$5,$6,$7,$8::quality_status,$9)`,
            [returnId, lineNo, line.item_id, lotId, serialId, line.qty, it.base_uom, line.condition, line.location_id ?? null],
          );
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'return.create','customer_return',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, returnId, JSON.stringify({ return_no: returnNo, lines: lineNo }), req.ip],
        );

        return { id: returnId, return_no: returnNo, status: 'DRAFT', lines: lineNo };
      });

      return reply.status(201).send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/returns/:id/receive', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'return.execute');
      const { id } = req.params as { id: string };
      const body = receiveSchema.parse(req.body ?? {});

      const out = await tx(async (c) => {
        const head = await c.query<{ status: string; site_id: string; return_no: string }>(
          `select status::text, site_id::text, return_no from customer_return
            where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const h = head.rows[0];
        if (!h) throw new HttpError(404, 'Retur tidak ditemukan', 'not_found');
        if (h.status !== 'DRAFT') throw new HttpError(409, `Retur berstatus ${h.status}`, 'invalid_state');
        assertSiteAccess(ctx, h.site_id);

        const lines = await c.query<{
          id: string; item_id: string; lot_id: string | null; serial_id: string | null;
          qty: string; uom_code: string; condition: string; location_id: string | null;
        }>(
          `select id::text, item_id::text, lot_id::text, serial_id::text, qty::text, uom_code,
                  condition::text, location_id::text
             from customer_return_line where return_id = $1 order by line_no`,
          [id],
        );

        let stocked = 0;
        let scrapped = 0;

        for (const line of lines.rows) {
          if (line.condition === 'SCRAP') {
            scrapped += 1;
            if (line.serial_id) {
              await c.query(`update serial set status = 'SCRAPPED' where id = $1`, [line.serial_id]);
            }
            continue;
          }

          const target = line.location_id ?? body.default_location_id ?? null;
          if (!target) throw new HttpError(400, 'Bin tujuan tidak ada untuk salah satu baris', 'location_required');

          await postMovement(c, {
            tenantId: ctx.tid,
            siteId: h.site_id,
            locationId: target,
            itemId: line.item_id,
            lotId: line.lot_id,
            serialId: line.serial_id,
            quality: line.condition,
            qtyDelta: Number(line.qty),
            uomCode: line.uom_code,
            movementType: 'RETURN',
            refType: 'CUSTOMER_RETURN',
            refId: id,
            userId: ctx.sub,
            note: `Retur pelanggan ${h.return_no} (kondisi ${line.condition})`,
          });

          if (line.serial_id) {
            const serialStatus = line.condition === 'GOOD' ? 'IN_STOCK' : line.condition === 'DAMAGED' ? 'DAMAGED' : 'RETURNED';
            await c.query(
              `update serial set status = $2::serial_status, current_location_id = $3 where id = $1`,
              [line.serial_id, serialStatus, target],
            );
          }
          await c.query(`update customer_return_line set location_id = $2 where id = $1`, [line.id, target]);
          stocked += 1;
        }

        await c.query(`update customer_return set status = 'CLOSED', received_at = now() where id = $1`, [id]);
        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'return.receive','customer_return',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ return_no: h.return_no, stocked, scrapped }), req.ip],
        );

        return { id, status: 'CLOSED', stocked_lines: stocked, scrapped_lines: scrapped };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
