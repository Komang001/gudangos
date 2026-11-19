import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError, assertSiteAccess } from '../../http.ts';
import { postMovement } from '../inventory/service.ts';

/**
 * Master data + onboarding: barang, zona, bin/lokasi, pemasok, pelanggan,
 * serta import CSV (master barang dan stok awal).
 */

const itemUpdateSchema = z.object({
  name: z.string().min(2).optional(),
  category: z.string().nullable().optional(),
  tracking_mode: z.enum(['NONE', 'LOT', 'SERIAL', 'LOT_SERIAL']).optional(),
  base_uom: z.string().min(1).optional(),
  min_stock: z.number().nonnegative().optional(),
  max_stock: z.number().nonnegative().nullable().optional(),
  reorder_point: z.number().nonnegative().nullable().optional(),
  weight: z.number().nonnegative().nullable().optional(),
  volume: z.number().nonnegative().nullable().optional(),
  serial_prefix: z.string().nullable().optional(),
  standard_cost: z.number().nonnegative().optional(),
  is_active: z.boolean().optional(),
});

const zoneSchema = z.object({
  site_id: z.string().uuid(),
  code: z.string().min(1).max(16),
  name: z.string().min(2),
  purpose: z.enum(['RECEIVING', 'STORAGE', 'PICKING', 'STAGING', 'QUARANTINE', 'DISPATCH', 'RETURN']).default('STORAGE'),
  is_temp_controlled: z.boolean().default(false),
});

const locationSchema = z.object({
  site_id: z.string().uuid(),
  zone_id: z.string().uuid(),
  code: z.string().min(1).max(32),
  type: z.enum(['BIN', 'SHELF', 'FLOOR', 'DOCK', 'STAGING']).default('BIN'),
  aisle: z.string().max(8).nullable().optional(),
  rack: z.string().max(8).nullable().optional(),
  level: z.string().max(8).nullable().optional(),
  bin: z.string().max(8).nullable().optional(),
  pick_order: z.number().int().nonnegative().default(0),
  max_qty: z.number().nonnegative().nullable().optional(),
});

const partnerSchema = z.object({
  code: z.string().min(1).max(32),
  name: z.string().min(2),
  contact: z.record(z.unknown()).default({}),
});

/** Parser CSV sederhana: mendukung tanda kutip ganda dan koma di dalamnya. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',' || ch === ';') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function toRecords(csv: string): { header: string[]; records: { line: number; data: Record<string, string> }[] } {
  const rows = parseCsv(csv);
  if (rows.length < 2) throw new HttpError(400, 'CSV harus punya baris header dan minimal satu baris data', 'empty_csv');
  const header = rows[0]!.map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  const records = rows.slice(1).map((cells, index) => {
    const data: Record<string, string> = {};
    header.forEach((key, i) => {
      data[key] = cells[i] ?? '';
    });
    return { line: index + 2, data }; // baris 1 = header
  });
  return { header, records };
}

function num(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const n = Number(value.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export async function masterDataRoutes(app: FastifyInstance) {
  // ---------- referensi ----------
  app.get('/api/v1/uoms', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.read');
      return reply.send({ data: await q(`select code, name from uom order by code`) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------- barang ----------
  app.get('/api/v1/items/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.read');
      const { id } = req.params as { id: string };
      const item = await q1(
        `select i.id::text, i.sku, i.name, i.description, i.category, i.tracking_mode::text,
                i.base_uom, i.shelf_life_days, i.min_stock, i.max_stock, i.reorder_point,
                i.weight, i.volume, i.serial_prefix, i.is_active, i.attrs, i.created_at, i.updated_at
           from item i where i.id = $1 and i.tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!item) throw new HttpError(404, 'Barang tidak ditemukan', 'not_found');
      const barcodes = await q(`select barcode, uom_code, is_primary from item_barcode where item_id = $1`, [id]);
      const uoms = await q(`select uom_code, factor, is_base from item_uom where item_id = $1 order by is_base desc, uom_code`, [id]);
      return reply.send({ ...item, barcodes, uoms });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put('/api/v1/items/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.write');
      const { id } = req.params as { id: string };
      const body = itemUpdateSchema.parse(req.body ?? {});
      if (Object.keys(body).length === 0) throw new HttpError(400, 'Tidak ada perubahan', 'empty_update');

      const out = await tx(async (c) => {
        const before = await c.query(
          `select sku, name, category, tracking_mode::text, base_uom, min_stock, is_active
             from item where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        if (!before.rows[0]) throw new HttpError(404, 'Barang tidak ditemukan', 'not_found');

        if (body.base_uom) {
          const uom = await c.query(`select 1 from uom where code = $1`, [body.base_uom]);
          if (!uom.rows[0]) throw new HttpError(400, `Satuan ${body.base_uom} tidak dikenal`, 'unknown_uom');
        }

        await c.query(
          `update item set
             name = coalesce($3, name),
             category = coalesce($4, category),
             tracking_mode = coalesce($5::tracking_mode, tracking_mode),
             base_uom = coalesce($6, base_uom),
             min_stock = coalesce($7, min_stock),
             max_stock = coalesce($8, max_stock),
             reorder_point = coalesce($9, reorder_point),
             weight = coalesce($10, weight),
             volume = coalesce($11, volume),
             serial_prefix = coalesce($12, serial_prefix),
             is_active = coalesce($13, is_active),
             standard_cost = coalesce($14, standard_cost),
             updated_at = now()
           where id = $1 and tenant_id = $2`,
          [
            id, ctx.tid, body.name ?? null, body.category ?? null, body.tracking_mode ?? null,
            body.base_uom ?? null, body.min_stock ?? null, body.max_stock ?? null,
            body.reorder_point ?? null, body.weight ?? null, body.volume ?? null,
            body.serial_prefix ?? null, body.is_active ?? null, body.standard_cost ?? null,
          ],
        );

        // Pastikan konversi satuan dasar selalu ada.
        if (body.base_uom) {
          await c.query(
            `insert into item_uom (item_id, uom_code, factor, is_base) values ($1,$2,1,true)
             on conflict (item_id, uom_code) do update set is_base = true`,
            [id, body.base_uom],
          );
          await c.query(`update item_uom set is_base = (uom_code = $2) where item_id = $1`, [id, body.base_uom]);
        }

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, before_data, after_data, ip_address)
           values ($1,$2,'item.update','item',$3,$4::jsonb,$5::jsonb,$6::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify(before.rows[0]), JSON.stringify(body), req.ip],
        );
        return { id, ...body };
      });

      return reply.send(out);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'Data bentrok dengan barang lain', 'duplicate'));
      return sendError(reply, err);
    }
  });

  // ---------- zona ----------
  app.get('/api/v1/zones', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string };
      assertSiteAccess(ctx, query.site_id);
      const rows = await q(
        `select z.id::text, z.code, z.name, z.purpose::text, z.is_temp_controlled,
                s.code as site_code, s.id::text as site_id,
                (select count(*) from location l where l.zone_id = z.id) as location_count
           from zone z join site s on s.id = z.site_id
          where s.tenant_id = $1 and ($2::uuid is null or z.site_id = $2::uuid)
          order by s.code, z.code`,
        [ctx.tid, query.site_id ?? null],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/zones', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const body = zoneSchema.parse(req.body ?? {});
      assertSiteAccess(ctx, body.site_id);
      const site = await q1(`select id from site where id = $1 and tenant_id = $2`, [body.site_id, ctx.tid]);
      if (!site) throw new HttpError(404, 'Gudang tidak ditemukan', 'not_found');

      const created = await q1<{ id: string }>(
        `insert into zone (site_id, code, name, purpose, is_temp_controlled)
         values ($1,$2,$3,$4::zone_purpose,$5) returning id::text`,
        [body.site_id, body.code, body.name, body.purpose, body.is_temp_controlled],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'zone.create','zone',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, created!.id, JSON.stringify(body), req.ip],
      );
      return reply.status(201).send({ id: created!.id, ...body });
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'Kode zona sudah dipakai di gudang ini', 'duplicate_zone'));
      return sendError(reply, err);
    }
  });

  // ---------- bin / lokasi ----------
  app.post('/api/v1/locations', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const body = locationSchema.parse(req.body ?? {});
      assertSiteAccess(ctx, body.site_id);
      const zone = await q1<{ site_id: string }>(
        `select z.site_id::text from zone z join site s on s.id = z.site_id
          where z.id = $1 and s.tenant_id = $2`,
        [body.zone_id, ctx.tid],
      );
      if (!zone) throw new HttpError(404, 'Zona tidak ditemukan', 'not_found');
      if (zone.site_id !== body.site_id) throw new HttpError(400, 'Zona bukan milik gudang tersebut', 'zone_site_mismatch');

      const created = await q1<{ id: string }>(
        `insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order, max_qty)
         values ($1,$2,$3,$4::location_type,$5,$6,$7,$8,$9,$10) returning id::text`,
        [
          body.site_id, body.zone_id, body.code, body.type,
          body.aisle ?? null, body.rack ?? null, body.level ?? null, body.bin ?? null,
          body.pick_order, body.max_qty ?? null,
        ],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'location.create','location',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, created!.id, JSON.stringify(body), req.ip],
      );
      return reply.status(201).send({ id: created!.id, ...body });
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'Kode bin sudah dipakai di gudang ini', 'duplicate_location'));
      return sendError(reply, err);
    }
  });

  app.put('/api/v1/locations/:id', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const { id } = req.params as { id: string };
      const body = locationSchema.partial().omit({ site_id: true }).parse(req.body ?? {});

      const out = await tx(async (c) => {
        const before = await c.query(
          `select l.code, l.pick_order, l.type::text, l.max_qty, l.is_active
             from location l join site s on s.id = l.site_id
            where l.id = $1 and s.tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        if (!before.rows[0]) throw new HttpError(404, 'Bin tidak ditemukan', 'not_found');

        await c.query(
          `update location set
             code = coalesce($2, code),
             type = coalesce($3::location_type, type),
             aisle = coalesce($4, aisle),
             rack = coalesce($5, rack),
             level = coalesce($6, level),
             bin = coalesce($7, bin),
             pick_order = coalesce($8, pick_order),
             max_qty = coalesce($9, max_qty)
           where id = $1`,
          [
            id, body.code ?? null, body.type ?? null, body.aisle ?? null, body.rack ?? null,
            body.level ?? null, body.bin ?? null, body.pick_order ?? null, body.max_qty ?? null,
          ],
        );

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, before_data, after_data, ip_address)
           values ($1,$2,'location.update','location',$3,$4::jsonb,$5::jsonb,$6::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify(before.rows[0]), JSON.stringify(body), req.ip],
        );
        return { id, ...body };
      });

      return reply.send(out);
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') return sendError(reply, new HttpError(409, 'Kode bin sudah dipakai', 'duplicate_location'));
      return sendError(reply, err);
    }
  });

  // ---------- pemasok & pelanggan ----------
  for (const kind of ['suppliers', 'customers'] as const) {
    const table = kind === 'suppliers' ? 'supplier' : 'customer';

    app.get(`/api/v1/${kind}`, async (req, reply) => {
      try {
        const ctx = await authenticate(req);
        requirePerm(ctx, 'item.read');
        const rows = await q(
          `select id::text, code, name, contact from ${table} where tenant_id = $1 order by code`,
          [ctx.tid],
        );
        return reply.send({ data: rows });
      } catch (err) {
        return sendError(reply, err);
      }
    });

    app.post(`/api/v1/${kind}`, async (req, reply) => {
      try {
        const ctx = await authenticate(req);
        requirePerm(ctx, 'item.write');
        const body = partnerSchema.parse(req.body ?? {});
        const created = await q1<{ id: string }>(
          `insert into ${table} (tenant_id, code, name, contact)
           values ($1,$2,$3,$4::jsonb) returning id::text`,
          [ctx.tid, body.code, body.name, JSON.stringify(body.contact)],
        );
        await q(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'${table}.create','${table}',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, created!.id, JSON.stringify(body), req.ip],
        );
        return reply.status(201).send({ id: created!.id, ...body });
      } catch (err) {
        const e = err as { code?: string };
        if (e.code === '23505') return sendError(reply, new HttpError(409, 'Kode sudah dipakai', 'duplicate'));
        return sendError(reply, err);
      }
    });
  }

  // ---------- import master barang ----------
  app.post('/api/v1/import/items', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.write');
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!raw.trim()) throw new HttpError(400, 'Kirim CSV sebagai text/csv', 'empty_body');

      const { header, records } = toRecords(raw);
      for (const required of ['sku', 'name', 'base_uom']) {
        if (!header.includes(required)) {
          throw new HttpError(400, `Kolom wajib tidak ada: ${required} (header: ${header.join(', ')})`, 'missing_column');
        }
      }

      const uoms = new Set((await q<{ code: string }>(`select code from uom`)).map((u) => u.code));
      const failed: { line: number; sku: string; message: string }[] = [];
      let created = 0;
      let updated = 0;

      for (const { line, data } of records) {
        const sku = (data.sku ?? '').trim();
        const name = (data.name ?? '').trim();
        const uom = (data.base_uom ?? '').trim().toUpperCase();
        const tracking = (data.tracking_mode ?? 'NONE').trim().toUpperCase() || 'NONE';

        if (!sku) {
          failed.push({ line, sku, message: 'SKU kosong' });
          continue;
        }
        if (name.length < 2) {
          failed.push({ line, sku, message: 'Nama minimal 2 karakter' });
          continue;
        }
        if (!uoms.has(uom)) {
          failed.push({ line, sku, message: `Satuan "${uom}" tidak dikenal` });
          continue;
        }
        if (!['NONE', 'LOT', 'SERIAL', 'LOT_SERIAL'].includes(tracking)) {
          failed.push({ line, sku, message: `tracking_mode "${tracking}" tidak valid` });
          continue;
        }

        try {
          const out = await tx(async (c) => {
            const res = await c.query<{ id: string; inserted: boolean }>(
              `insert into item (tenant_id, sku, name, category, tracking_mode, base_uom, min_stock, reorder_point, serial_prefix)
               values ($1,$2,$3,$4,$5::tracking_mode,$6,coalesce($7,0),coalesce($8,0),$9)
               on conflict (tenant_id, sku) do update set
                 name = excluded.name,
                 category = coalesce(excluded.category, item.category),
                 tracking_mode = excluded.tracking_mode,
                 base_uom = excluded.base_uom,
                 min_stock = excluded.min_stock,
                 reorder_point = excluded.reorder_point,
                 serial_prefix = coalesce(excluded.serial_prefix, item.serial_prefix),
                 is_active = true,
                 updated_at = now()
               returning id::text, (xmax = 0) as inserted`,
              [
                ctx.tid, sku, name, data.category || null, tracking, uom,
                num(data.min_stock), num(data.reorder_point), data.serial_prefix || null,
              ],
            );
            const row = res.rows[0]!;
            await c.query(
              `insert into item_uom (item_id, uom_code, factor, is_base) values ($1,$2,1,true)
               on conflict (item_id, uom_code) do nothing`,
              [row.id, uom],
            );
            await c.query(
              `insert into item_barcode (item_id, barcode, uom_code, is_primary) values ($1,$2,$3,true)
               on conflict (item_id, barcode) do nothing`,
              [row.id, data.barcode || sku, uom],
            );
            return row;
          });
          if (out.inserted) created += 1;
          else updated += 1;
        } catch (err) {
          failed.push({ line, sku, message: (err as Error).message });
        }
      }

      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, after_data, ip_address)
         values ($1,$2,'import.items','item',$3::jsonb,$4::inet)`,
        [ctx.tid, ctx.sub, JSON.stringify({ created, updated, failed: failed.length }), req.ip],
      );

      return reply.send({ total: records.length, created, updated, failed });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------- import stok awal ----------
  app.post('/api/v1/import/opening-stock', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.adjust.approve');
      const query = req.query as { site_id?: string };
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!raw.trim()) throw new HttpError(400, 'Kirim CSV sebagai text/csv', 'empty_body');

      const siteId = query.site_id;
      if (!siteId) throw new HttpError(400, 'Parameter site_id wajib', 'missing_site');
      assertSiteAccess(ctx, siteId);
      const site = await q1<{ id: string; code: string }>(
        `select id::text, code from site where id = $1 and tenant_id = $2`,
        [siteId, ctx.tid],
      );
      if (!site) throw new HttpError(404, 'Gudang tidak ditemukan', 'not_found');

      const { header, records } = toRecords(raw);
      for (const required of ['sku', 'location_code', 'qty']) {
        if (!header.includes(required)) {
          throw new HttpError(400, `Kolom wajib tidak ada: ${required}`, 'missing_column');
        }
      }

      const failed: { line: number; sku: string; message: string }[] = [];
      let applied = 0;
      let qtyTotal = 0;

      for (const { line, data } of records) {
        const sku = (data.sku ?? '').trim();
        const locationCode = (data.location_code ?? '').trim();
        const qty = num(data.qty);

        if (!sku || !locationCode) {
          failed.push({ line, sku, message: 'sku dan location_code wajib diisi' });
          continue;
        }
        if (qty === null || qty <= 0) {
          failed.push({ line, sku, message: 'qty harus angka lebih dari 0' });
          continue;
        }

        try {
          const item = await q1<{ id: string; tracking_mode: string; base_uom: string; sku: string }>(
            `select id::text, tracking_mode::text, base_uom, sku from item where tenant_id = $1 and sku = $2`,
            [ctx.tid, sku],
          );
          if (!item) throw new Error(`Barang ${sku} belum ada (import master barang lebih dulu)`);
          if (item.tracking_mode === 'SERIAL' || item.tracking_mode === 'LOT_SERIAL') {
            throw new Error('Barang berserial harus masuk lewat penerimaan (Receiving) agar nomor seri tercatat');
          }

          const location = await q1<{ id: string }>(
            `select l.id::text from location l join site s on s.id = l.site_id
              where s.tenant_id = $1 and l.site_id = $2 and l.code = $3`,
            [ctx.tid, siteId, locationCode],
          );
          if (!location) throw new Error(`Bin ${locationCode} tidak ada di ${site.code}`);

          await tx(async (c) => {
            let lotId: string | null = null;
            if (item.tracking_mode === 'LOT' || item.tracking_mode === 'LOT_SERIAL') {
              const lotNo = (data.lot_no ?? '').trim();
              if (!lotNo) throw new Error('Barang berbatch wajib mengisi lot_no');
              const expiry = (data.expiry_date ?? '').trim() || null;
              const lot = await c.query<{ id: string }>(
                `insert into lot (tenant_id, item_id, lot_no, expiry_date)
                 values ($1,$2,$3,$4::date)
                 on conflict (tenant_id, item_id, lot_no) do update set expiry_date = coalesce(excluded.expiry_date, lot.expiry_date)
                 returning id::text`,
                [ctx.tid, item.id, lotNo, expiry],
              );
              lotId = lot.rows[0]!.id;
            }

            await postMovement(c, {
              tenantId: ctx.tid,
              siteId,
              locationId: location.id,
              itemId: item.id,
              lotId,
              qtyDelta: qty,
              uomCode: item.base_uom,
              movementType: 'ADJUST',
              refType: 'OPENING_IMPORT',
              userId: ctx.sub,
              note: 'Stok awal (import CSV)',
            });
          });

          applied += 1;
          qtyTotal += qty;
        } catch (err) {
          failed.push({ line, sku, message: (err as Error).message });
        }
      }

      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, after_data, ip_address)
         values ($1,$2,'import.opening_stock','inventory_balance',$3::jsonb,$4::inet)`,
        [ctx.tid, ctx.sub, JSON.stringify({ site: site.code, applied, qty_total: qtyTotal, failed: failed.length }), req.ip],
      );

      return reply.send({ total: records.length, applied, qty_total: qtyTotal, failed });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
