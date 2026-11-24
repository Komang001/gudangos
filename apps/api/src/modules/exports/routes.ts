import { type FastifyInstance } from 'fastify';
import { q } from '../../db.ts';
import { authenticate, requirePerm, sendError } from '../../http.ts';

/**
 * Ekspor CSV untuk pekerjaan di luar aplikasi (Excel, laporan kantor, arsip).
 *
 * Pemisah memakai titik koma + BOM UTF-8 supaya langsung rapi saat dibuka di
 * Excel dengan pengaturan Indonesia (koma desimal). Ini kesepakatan kecil yang
 * menghindari "semua kolom menumpuk di kolom A".
 */
const SEP = ';';

function csv(header: string[], rows: (string | number | null | undefined)[][]): string {
  const esc = (v: string | number | null | undefined) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /["\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.map(esc).join(SEP), ...rows.map((r) => r.map(esc).join(SEP))];
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function sendCsv(reply: { header: (k: string, v: string) => void; send: (b: string) => void }, name: string, body: string) {
  reply.header('content-type', 'text/csv; charset=utf-8');
  reply.header('content-disposition', `attachment; filename="${name}"`);
  reply.send(body);
}

export async function exportRoutes(app: FastifyInstance) {
  app.get('/api/v1/reports/export', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const query = req.query as { type?: string; site_id?: string; days?: string };
      const type = query.type ?? 'stock';
      const days = Math.min(Math.max(Number(query.days ?? 30), 1), 366);
      const stamp = new Date().toISOString().slice(0, 10);

      if (type === 'audit') {
        requirePerm(ctx, 'audit.read');
        const rows = await q<Record<string, string>>(
          `select a.created_at, coalesce(u.full_name, 'sistem') as actor, a.action,
                  a.entity_type, a.entity_id::text, a.ip_address::text
             from audit_log a left join app_user u on u.id = a.actor_user_id
            where a.tenant_id = $1 and a.created_at > now() - ($2::int || ' days')::interval
            order by a.created_at desc limit 5000`,
          [ctx.tid, days],
        );
        const body = csv(
          ['waktu', 'aktor', 'aksi', 'entitas', 'entitas_id', 'ip'],
          rows.map((r) => [r.created_at, r.actor, r.action, r.entity_type, r.entity_id, r.ip_address]),
        );
        return sendCsv(reply, `jejak-audit-${stamp}.csv`, body);
      }

      requirePerm(ctx, 'report.read');

      if (type === 'valuation') {
        const rows = await q<Record<string, string>>(
          `select i.sku, i.name, i.category, ic.qty_on_hand::float8 as qty,
                  ic.avg_cost::float8 as avg_cost, ic.total_value::float8 as nilai
             from item_cost ic
             join item i on i.id = ic.item_id
             join site s on s.id = ic.site_id
            where s.tenant_id = $1 and ($2::uuid is null or ic.site_id = $2::uuid)
            order by ic.total_value desc, i.sku`,
          [ctx.tid, query.site_id ?? null],
        );
        const body = csv(
          ['sku', 'nama', 'kategori', 'qty', 'rata_rata', 'nilai'],
          rows.map((r) => [r.sku, r.name, r.category, r.qty, r.avg_cost, r.nilai]),
        );
        return sendCsv(reply, `nilai-persediaan-${stamp}.csv`, body);
      }

      if (type === 'ledger') {
        const rows = await q<Record<string, string>>(
          `select sl.occurred_at, sl.movement_type, i.sku, l.code as bin, sl.qty_delta::float8 as qty,
                  sl.unit_cost::float8 as harga, sl.value_delta::float8 as nilai,
                  coalesce(lo.lot_no, se.serial_no) as identitas, sl.ref_type
             from stock_ledger sl
             join item i on i.id = sl.item_id
             join location l on l.id = sl.location_id
             left join lot lo on lo.id = sl.lot_id
             left join serial se on se.id = sl.serial_id
            where sl.tenant_id = $1
              and sl.occurred_at > now() - ($3::int || ' days')::interval
              and ($2::uuid is null or sl.site_id = $2::uuid)
            order by sl.occurred_at desc limit 5000`,
          [ctx.tid, query.site_id ?? null, days],
        );
        const body = csv(
          ['waktu', 'jenis', 'sku', 'bin', 'qty', 'harga', 'nilai', 'identitas', 'referensi'],
          rows.map((r) => [r.occurred_at, r.movement_type, r.sku, r.bin, r.qty, r.harga, r.nilai, r.identitas, r.ref_type]),
        );
        return sendCsv(reply, `ledger-${stamp}.csv`, body);
      }

      if (type === 'orders') {
        const rows = await q<Record<string, string>>(
          `select o.order_no, o.status::text, coalesce(c.name, '-') as pelanggan,
                  sum(ol.qty_ordered)::float8 as dipesan,
                  sum(ol.qty_shipped)::float8 as dikirim,
                  sum(ol.qty_ordered - ol.qty_shipped)::float8 as sisa,
                  o.created_at
             from sales_order o
             join order_line ol on ol.order_id = o.id
             left join customer c on c.id = o.customer_id
            where o.tenant_id = $1 and ($2::uuid is null or o.site_id = $2::uuid)
            group by o.id, o.order_no, o.status, c.name, o.created_at
            order by o.created_at desc limit 2000`,
          [ctx.tid, query.site_id ?? null],
        );
        const body = csv(
          ['nomor', 'status', 'pelanggan', 'dipesan', 'dikirim', 'sisa', 'dibuat'],
          rows.map((r) => [r.order_no, r.status, r.pelanggan, r.dipesan, r.dikirim, r.sisa, r.created_at]),
        );
        return sendCsv(reply, `pesanan-${stamp}.csv`, body);
      }

      // default: stok per bin
      const rows = await q<Record<string, string>>(
        `select i.sku, i.name, l.code as bin, s.code as gudang, b.quality,
                b.qty::float8 as qty, b.qty_reserved::float8 as reserved,
                (b.qty - b.qty_reserved)::float8 as tersedia,
                coalesce(lo.lot_no, se.serial_no) as identitas
           from inventory_balance b
           join item i on i.id = b.item_id
           join location l on l.id = b.location_id
           join site s on s.id = b.site_id
           left join lot lo on lo.id = b.lot_id
           left join serial se on se.id = b.serial_id
          where b.tenant_id = $1 and ($2::uuid is null or b.site_id = $2::uuid) and b.qty > 0
          order by s.code, i.sku, l.code limit 10000`,
        [ctx.tid, query.site_id ?? null],
      );
      const body = csv(
        ['sku', 'nama', 'bin', 'gudang', 'kualitas', 'qty', 'dipesan', 'tersedia', 'identitas'],
        rows.map((r) => [r.sku, r.name, r.bin, r.gudang, r.quality, r.qty, r.reserved, r.tersedia, r.identitas]),
      );
      return sendCsv(reply, `stok-${stamp}.csv`, body);
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
