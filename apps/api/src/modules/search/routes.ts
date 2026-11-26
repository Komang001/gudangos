import type { FastifyInstance } from 'fastify';
import { q } from '../../db.ts';
import { authenticate, sendError } from '../../http.ts';

/**
 * Pencarian cepat untuk command palette (Ctrl+K).
 *
 * Supervisor hafal kode: SKU, kode bin, nomor pesanan, nomor penerimaan. Yang tidak dia
 * hafal adalah di menu mana kode itu berada. Endpoint ini menjawab satu hal saja:
 * "kode ini milik halaman mana?" — maksimal 5 hasil per jenis, supaya daftar tetap bisa
 * dipindai mata tanpa menggulir.
 *
 * Izin dihormati per jenis hasil: pengguna tanpa `order.read` tidak akan pernah melihat
 * nomor pesanan muncul di pencarian (bukan disembunyikan di UI saja).
 */

type Hit = {
  type: 'item' | 'location' | 'order' | 'receipt';
  id: string;
  code: string;
  label: string;
  hint: string;
};

const LIMIT = 5;

function like(qs: string) {
  // ILIKE dengan escape karakter wildcard agar pencarian "50%" tidak jadi pencarian semua
  return `%${qs.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

export async function searchRoutes(app: FastifyInstance) {
  app.get('/api/v1/search', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const query = req.query as { q?: string; site_id?: string };
      const teks = (query.q ?? '').trim();
      if (teks.length === 0) {
        return reply.send({ query: '', groups: [], note: 'ketik minimal 1 karakter' });
      }
      if (teks.length > 60) {
        return reply.status(400).send({
          error: { code: 'query_too_long', message: 'Kata kunci maksimal 60 karakter' },
        });
      }
      const siteId = query.site_id ?? null;
      const pola = like(teks);
      const groups: { type: string; label: string; items: Hit[] }[] = [];

      // ---------------------------------------------------------- barang -----
      if (ctx.permissions.has('item.read')) {
        const rows = await q<{ id: string; sku: string; name: string; uom: string; on_hand: string }>(
          `select i.id, i.sku, i.name, i.base_uom as uom,
                  coalesce(sum(b.qty), 0)::text as on_hand
             from item i
             left join inventory_balance b
               on b.tenant_id = i.tenant_id and b.item_id = i.id
              and ($2::uuid is null or b.site_id = $2)
            where i.tenant_id = $1
              and i.is_active
              and (i.sku ilike $3 or i.name ilike $3)
            group by i.id, i.sku, i.name, i.base_uom
            order by (i.sku ilike $4) desc, i.sku
            limit ${LIMIT}`,
          [ctx.tid, siteId, pola, `${teks}%`],
        );
        if (rows.length) {
          groups.push({
            type: 'item',
            label: 'Barang',
            items: rows.map((r) => ({
              type: 'item' as const,
              id: r.id,
              code: r.sku,
              label: r.name,
              hint: `${Number(r.on_hand).toLocaleString('id-ID')} ${r.uom} tersedia di gudang ini`,
            })),
          });
        }
      }

      // ---------------------------------------------------------- bin --------
      if (ctx.permissions.has('inventory.read')) {
        const rows = await q<{ id: string; code: string; zone: string; kind: string }>(
          `select l.id, l.code, z.code as zone, l.type::text as kind
             from location l
             join zone z on z.id = l.zone_id
            where l.site_id in (select id from site where tenant_id = $1)
              and ($2::uuid is null or l.site_id = $2)
              and l.code ilike $3
            order by l.code
            limit ${LIMIT}`,
          [ctx.tid, siteId, pola],
        );
        if (rows.length) {
          groups.push({
            type: 'location',
            label: 'Lokasi / bin',
            items: rows.map((r) => ({
              type: 'location' as const,
              id: r.id,
              code: r.code,
              label: `Zona ${r.zone}`,
              hint: r.kind,
            })),
          });
        }
      }

      // ------------------------------------------------------- pesanan ------
      if (ctx.permissions.has('order.read')) {
        const rows = await q<{ id: string; order_no: string; status: string; customer: string | null }>(
          `select o.id, o.order_no, o.status::text as status, c.name as customer
             from sales_order o
             left join customer c on c.id = o.customer_id
            where o.tenant_id = $1
              and ($2::uuid is null or o.site_id = $2)
              and (o.order_no ilike $3 or coalesce(c.name, '') ilike $3)
            -- nomor yang diketik persis harus muncul lebih dulu, bukan tertimbun 5 hasil lain
            order by (upper(o.order_no) = upper($4)) desc, (o.order_no ilike $5) desc, o.order_no
            limit ${LIMIT}`,
          [ctx.tid, siteId, pola, teks, `${teks}%`],
        );
        if (rows.length) {
          groups.push({
            type: 'order',
            label: 'Pesanan',
            items: rows.map((r) => ({
              type: 'order' as const,
              id: r.id,
              code: r.order_no,
              label: r.customer ?? 'tanpa nama pelanggan',
              hint: r.status,
            })),
          });
        }
      }

      // ----------------------------------------------------- penerimaan -----
      if (ctx.permissions.has('receipt.read')) {
        const rows = await q<{ id: string; receipt_no: string; status: string; supplier: string | null }>(
          `select r.id, r.receipt_no, r.status::text as status, s.name as supplier
             from receipt r
             left join supplier s on s.id = r.supplier_id
            where r.tenant_id = $1
              and ($2::uuid is null or r.site_id = $2)
              and (r.receipt_no ilike $3 or coalesce(s.name, '') ilike $3)
            order by (upper(r.receipt_no) = upper($4)) desc, r.created_at desc
            limit ${LIMIT}`,
          [ctx.tid, siteId, pola, teks],
        );
        if (rows.length) {
          groups.push({
            type: 'receipt',
            label: 'Penerimaan',
            items: rows.map((r) => ({
              type: 'receipt' as const,
              id: r.id,
              code: r.receipt_no,
              label: r.supplier ?? 'tanpa pemasok',
              hint: r.status,
            })),
          });
        }
      }

      return reply.send({
        query: teks,
        groups,
        total: groups.reduce((s, g) => s + g.items.length, 0),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
