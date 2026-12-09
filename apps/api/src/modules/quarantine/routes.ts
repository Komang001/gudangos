import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError, assertSiteAccess } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';
import { postMovement } from '../inventory/service.ts';

/**
 * Karantina & pelepasan QC.
 *
 * Stok dengan quality selain GOOD (HOLD / QUARANTINE / DAMAGED) memang tidak bisa
 * dialokasikan (alokasi hanya membaca quality = 'GOOD'). Halaman ini yang mengeluarkan
 * barang dari karantina: dilepas ke stok normal atau dimusnahkan — keduanya butuh izin
 * inventory.adjust.approve, sehingga operator lapangan tidak bisa melakukannya sendiri.
 */

const releaseSchema = z.object({
  site_id: z.string().uuid(),
  item_id: z.string().uuid(),
  location_id: z.string().uuid(),
  quality: z.enum(['HOLD', 'QUARANTINE', 'DAMAGED']),
  lot_id: z.string().uuid().nullable().optional(),
  serial_id: z.string().uuid().nullable().optional(),
  qty: z.number().positive(),
  action: z.enum(['RELEASE', 'SCRAP']),
  to_location_id: z.string().uuid().nullable().optional(),
  note: z.string().max(200).optional(),
});

export async function quarantineRoutes(app: FastifyInstance) {
  /** Daftar stok yang sedang ditahan (tidak bisa dijual). */
  app.get('/api/v1/quarantine', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string; quality?: string };
      assertSiteAccess(ctx, query.site_id);
      const paging = bacaPaging(req, 500, 500);

      const rows = await q(
        `select b.item_id::text, b.location_id::text, b.lot_id::text, b.serial_id::text,
                b.quality::text, b.qty::float8, b.qty_reserved::float8,
                i.sku, i.name, i.tracking_mode::text, i.base_uom,
                l.code as location_code, z.code as zone_code,
                lo.lot_no, lo.expiry_date, se.serial_no,
                (select max(sl.occurred_at) from stock_ledger sl
                  where sl.site_id = b.site_id and sl.location_id = b.location_id and sl.item_id = b.item_id
                    and sl.quality = b.quality and sl.qty_delta > 0) as held_since
           from inventory_balance b
           join item i on i.id = b.item_id
           join location l on l.id = b.location_id
           join zone z on z.id = l.zone_id
           join site s on s.id = b.site_id
           left join lot lo on lo.id = b.lot_id
           left join serial se on se.id = b.serial_id
          where s.tenant_id = $1
            and b.qty > 0
            and b.quality <> 'GOOD'
            and ($2::uuid is null or b.site_id = $2::uuid)
            and ($3::text is null or b.quality::text = $3)
            and ($4::text is null or i.sku ilike $4 or i.name ilike $4
                 or coalesce(lo.lot_no, se.serial_no, '') ilike $4 or l.code ilike $4)
          order by i.sku, b.quality, l.code
          limit $5 offset $6`,
        [ctx.tid, query.site_id ?? null, query.quality ?? null, paging.pola, paging.limit, paging.offset],
      );

      // Ringkasan dihitung dari SELURUH hasil filter, bukan hanya baris di halaman ini.
      const perQuality = await q<{ quality: string; qty: string; n: string }>(
        `select b.quality::text, coalesce(sum(b.qty), 0)::text as qty, count(*)::text as n
           from inventory_balance b
           join item i on i.id = b.item_id
           join location l on l.id = b.location_id
           join site s on s.id = b.site_id
           left join lot lo on lo.id = b.lot_id
           left join serial se on se.id = b.serial_id
          where s.tenant_id = $1
            and b.qty > 0
            and b.quality <> 'GOOD'
            and ($2::uuid is null or b.site_id = $2::uuid)
            and ($3::text is null or b.quality::text = $3)
            and ($4::text is null or i.sku ilike $4 or i.name ilike $4
                 or coalesce(lo.lot_no, se.serial_no, '') ilike $4 or l.code ilike $4)
          group by b.quality`,
        [ctx.tid, query.site_id ?? null, query.quality ?? null, paging.pola],
      );
      const summary: Record<string, number> = {};
      for (const r of perQuality) summary[r.quality] = Number(r.qty);
      const total = perQuality.reduce((n, r) => n + angka(r.n), 0);

      return reply.send({
        data: rows,
        total_qty_by_quality: summary,
        page: infoHalaman(paging.limit, paging.offset, total),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Lepas ke stok normal (quality GOOD) atau musnahkan. */
  app.post('/api/v1/quarantine/release', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.adjust.approve');
      const body = releaseSchema.parse(req.body ?? {});
      assertSiteAccess(ctx, body.site_id);

      const out = await tx(async (c) => {
        // Kunci hanya baris saldo (LEFT JOIN + FOR UPDATE tidak diizinkan PostgreSQL).
        const slot = await c.query<{ id: string; qty: string; quality: string }>(
          `select b.id::text, b.qty::text, b.quality::text
             from inventory_balance b
            where b.site_id = $1 and b.location_id = $2 and b.item_id = $3
              and b.quality = $4::quality_status
              and coalesce(b.lot_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
              and coalesce(b.serial_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($6::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
            for update`,
          [
            body.site_id, body.location_id, body.item_id, body.quality,
            body.lot_id ?? null, body.serial_id ?? null,
          ],
        );
        const row = slot.rows[0];
        if (!row) throw new HttpError(404, 'Stok karantina tidak ditemukan pada bin/kondisi tersebut', 'not_found');
        if (Number(row.qty) < body.qty) {
          throw new HttpError(409, `Qty karantina hanya ${row.qty}`, 'insufficient_qty', { available: Number(row.qty) });
        }

        const meta = await c.query<{ item_tracking: string; serial_no: string | null }>(
          `select i.tracking_mode::text as item_tracking,
                  (select serial_no from serial where id = $2::uuid) as serial_no
             from item i where i.id = $1`,
          [body.item_id, body.serial_id ?? null],
        );
        const metaRow = meta.rows[0];
        const tracking = metaRow?.item_tracking ?? 'NONE';
        const serialNo = metaRow?.serial_no ?? null;

        if (tracking === 'SERIAL' || tracking === 'LOT_SERIAL') {
          if (!body.serial_id) throw new HttpError(400, 'Barang berseri wajib menyebut serial_id', 'serial_required');
          if (body.qty !== 1) throw new HttpError(400, 'Satu baris berseri hanya boleh qty 1', 'serial_qty');
        }

        const itemRes = await c.query<{ base_uom: string }>(`select base_uom from item where id = $1`, [body.item_id]);
        const item = itemRes.rows[0];
        if (!item) throw new HttpError(404, 'Barang tidak ditemukan', 'unknown_item');

        if (body.action === 'RELEASE') {
          if (!body.to_location_id) throw new HttpError(400, 'Bin tujuan wajib untuk pelepasan', 'location_required');
          const target = await c.query(
            `select 1 from location l join site s on s.id = l.site_id
              where l.id = $1 and s.tenant_id = $2 and l.site_id = $3`,
            [body.to_location_id, ctx.tid, body.site_id],
          );
          if (!target.rows[0]) throw new HttpError(400, 'Bin tujuan bukan milik gudang ini', 'bad_location');

          await postMovement(c, {
            tenantId: ctx.tid, siteId: body.site_id, locationId: body.location_id, itemId: body.item_id,
            lotId: body.lot_id ?? null, serialId: body.serial_id ?? null, quality: body.quality as never,
            qtyDelta: -body.qty, uomCode: item.base_uom, movementType: 'TRANSFER',
            refType: 'QC_RELEASE', refId: slot.rows[0]!.id, userId: ctx.sub,
            note: body.note ?? `Lepas karantina (${body.quality})`,
          });
          await postMovement(c, {
            tenantId: ctx.tid, siteId: body.site_id, locationId: body.to_location_id, itemId: body.item_id,
            lotId: body.lot_id ?? null, serialId: body.serial_id ?? null, quality: 'GOOD',
            qtyDelta: body.qty, uomCode: item.base_uom, movementType: 'TRANSFER',
            refType: 'QC_RELEASE', refId: slot.rows[0]!.id, userId: ctx.sub,
            note: 'Lolos QC — masuk stok normal',
          });

          if (body.serial_id) {
            await c.query(
              `update serial set status = 'IN_STOCK', current_location_id = $2 where id = $1`,
              [body.serial_id, body.to_location_id],
            );
          }
        } else {
          await postMovement(c, {
            tenantId: ctx.tid, siteId: body.site_id, locationId: body.location_id, itemId: body.item_id,
            lotId: body.lot_id ?? null, serialId: body.serial_id ?? null, quality: body.quality as never,
            qtyDelta: -body.qty, uomCode: item.base_uom, movementType: 'ADJUST',
            refType: 'QC_SCRAP', refId: slot.rows[0]!.id, userId: ctx.sub,
            note: body.note ?? `Musnahkan dari karantina (${body.quality})`,
          });
          if (body.serial_id) {
            await c.query(`update serial set status = 'SCRAPPED', current_location_id = null where id = $1`, [body.serial_id]);
          }
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,$3,'inventory_balance',$4,$5::jsonb,$6::inet)`,
          [
            ctx.tid, ctx.sub,
            body.action === 'RELEASE' ? 'quarantine.release' : 'quarantine.scrap',
            slot.rows[0]!.id,
            JSON.stringify({
              item_id: body.item_id, location_id: body.location_id, quality: body.quality,
              qty: body.qty, to_location_id: body.to_location_id ?? null, serial_id: body.serial_id ?? null,
            }),
            req.ip,
          ],
        );

        return {
          action: body.action,
          qty: body.qty,
          quality: body.quality,
          serial_no: serialNo,
          to_location_id: body.to_location_id ?? null,
        };
      });

      return reply.send(out);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
