import type { FastifyInstance } from 'fastify';
import { q, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import {
  KOLOM_WAJIB,
  periksaItems,
  periksaLokasi,
  ringkas,
  simpanItems,
  simpanLokasi,
  TEMPLATE,
  toRecords,
} from './service.ts';

/**
 * Impor master data — alur dua langkah.
 *
 *   1. POST /api/v1/import/items?dry_run=true     → periksa, tidak menulis
 *   2. POST /api/v1/import/items                  → simpan baris yang lolos
 *
 * Tanpa langkah pertama, orang yang mengisi 300 SKU baru tahu ada yang salah setelah
 * data setengah masuk. Kontrak lama (`POST /api/v1/import/items` tanpa dry_run) tetap
 * berjalan, hanya kini jawabannya memuat rincian per baris.
 */
export async function importerRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------- template ---
  app.get('/api/v1/import/template', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.read');
      const query = req.query as { type?: string };
      const jenis = (query.type ?? 'items').toLowerCase();
      const t = TEMPLATE[jenis];
      if (!t) throw new HttpError(400, 'type harus items atau locations', 'invalid_type');
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${t.nama}"`)
        .send(t.csv);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // --------------------------------------------------------------- barang ---
  app.post('/api/v1/import/items', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.write');
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!raw.trim()) throw new HttpError(400, 'Kirim CSV sebagai text/csv', 'empty_body');
      const kering = (req.query as { dry_run?: string }).dry_run === 'true';

      const { header, records } = toRecords(raw);
      for (const wajib of KOLOM_WAJIB.items!) {
        if (!header.includes(wajib)) {
          throw new HttpError(
            400,
            `Kolom wajib tidak ada: ${wajib}. Header yang diterima: ${header.join(', ')}`,
            'missing_column',
            { kolom_wajib: KOLOM_WAJIB.items, template: '/api/v1/import/template?type=items' },
          );
        }
      }

      const periksa = await tx((c) => periksaItems(c, ctx.tid, records));
      const ringkasan = ringkas(periksa.map((r) => ({ line: r.line, kunci: r.sku, status: r.status, message: r.message })));

      if (kering) {
        return reply.send({
          mode: 'periksa',
          ditulis: false,
          ringkasan,
          rows: periksa.map((r) => ({
            line: r.line,
            sku: r.sku,
            name: r.name,
            status: r.status,
            message: r.message ?? null,
          })),
        });
      }

      const hasil = await simpanItems(ctx.tid, ctx.sub, periksa);
      // baris yang ditolak saat menyimpan digabung ke laporan
      const rows = periksa
        .filter((r) => r.status !== 'galat')
        .map((r) => {
          const gagal = hasil.gagal.find((g) => g.line === r.line);
          return {
            line: r.line,
            sku: r.sku,
            name: r.name,
            status: gagal ? 'galat' : r.status,
            message: gagal ? gagal.message : null,
          };
        })
        .concat(
          periksa
            .filter((r) => r.status === 'galat')
            .map((r) => ({ line: r.line, sku: r.sku, name: r.name, status: 'galat', message: r.message ?? null })),
        )
        .sort((a, b) => a.line - b.line);

      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, after_data, ip_address)
         values ($1,$2,'import.items','item',$3::jsonb,$4::inet)`,
        [
          ctx.tid, ctx.sub,
          JSON.stringify({ total: records.length, dibuat: hasil.dibuat, diperbarui: hasil.diperbarui, gagal: hasil.gagal.length }),
          req.ip,
        ],
      );

      const failedSemua = rows
        .filter((r) => r.status === 'galat')
        .map((r) => ({ line: r.line, sku: r.sku, message: r.message ?? 'galat' }));

      const ringkasanSimpan = {
        total: records.length,
        baru: rows.filter((r) => r.status === 'baru').length,
        perbarui: rows.filter((r) => r.status === 'perbarui').length,
        galat: rows.filter((r) => r.status === 'galat').length,
      };

      return reply.send({
        mode: 'simpan',
        ditulis: true,
        total: records.length,
        created: hasil.dibuat,
        updated: hasil.diperbarui,
        failed: failedSemua,
        ringkasan: ringkasanSimpan,
        rows,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ------------------------------------------------------- zona & bin -------
  app.post('/api/v1/import/locations', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.write');
      const query = req.query as { site_id?: string; dry_run?: string };
      if (!query.site_id) throw new HttpError(400, 'site_id wajib diisi', 'missing_site');
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!raw.trim()) throw new HttpError(400, 'Kirim CSV sebagai text/csv', 'empty_body');
      const kering = query.dry_run === 'true';

      const { header, records } = toRecords(raw);
      for (const wajib of KOLOM_WAJIB.locations!) {
        if (!header.includes(wajib)) {
          throw new HttpError(
            400,
            `Kolom wajib tidak ada: ${wajib}. Header yang diterima: ${header.join(', ')}`,
            'missing_column',
            { kolom_wajib: KOLOM_WAJIB.locations, template: '/api/v1/import/template?type=locations' },
          );
        }
      }

      const periksa = await tx((c) => periksaLokasi(c, query.site_id!, records));
      const ringkasan = ringkas(
        periksa.map((r) => ({ line: r.line, kunci: r.binCode, status: r.status, message: r.message })),
      );

      if (kering) {
        return reply.send({
          mode: 'periksa',
          ditulis: false,
          ringkasan,
          rows: periksa.map((r) => ({
            line: r.line,
            kunci: r.binCode,
            zone: r.zoneCode,
            status: r.status,
            message: r.message ?? null,
          })),
        });
      }

      const hasil = await simpanLokasi(query.site_id, ctx.tid, periksa);
      const rowsLokasi = periksa
        .map((r) => {
          const gagal = hasil.gagal.find((g) => g.line === r.line);
          return {
            line: r.line,
            kunci: r.binCode,
            zone: r.zoneCode,
            status: gagal ? 'galat' : r.status,
            message: gagal ? gagal.message : (r.message ?? null),
          };
        })
        .sort((a, b) => a.line - b.line);
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, after_data, ip_address)
         values ($1,$2,'import.locations','location',$3::jsonb,$4::inet)`,
        [
          ctx.tid, ctx.sub,
          JSON.stringify({
            site_id: query.site_id, total: records.length,
            dibuat: hasil.dibuat, diperbarui: hasil.diperbarui, zona_dibuat: hasil.zonaDibuat, gagal: hasil.gagal.length,
          }),
          req.ip,
        ],
      );

      return reply.send({
        mode: 'simpan',
        ditulis: true,
        total: records.length,
        created: hasil.dibuat,
        updated: hasil.diperbarui,
        zones_created: hasil.zonaDibuat,
        failed: rowsLokasi
          .filter((r) => r.status === 'galat')
          .map((r) => ({ line: r.line, sku: r.kunci, message: r.message ?? 'galat' })),
        ringkasan: {
          total: records.length,
          baru: rowsLokasi.filter((r) => r.status === 'baru').length,
          perbarui: rowsLokasi.filter((r) => r.status === 'perbarui').length,
          galat: rowsLokasi.filter((r) => r.status === 'galat').length,
        },
        rows: rowsLokasi,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
