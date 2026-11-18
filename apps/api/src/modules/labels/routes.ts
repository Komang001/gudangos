import type { FastifyInstance } from 'fastify';
import bwipjs from 'bwip-js';
import { q } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';

/**
 * Label cetak (barcode Code128) untuk bin dan barang.
 * Dibuka dari dashboard lewat blob URL, jadi token tetap dikirim sebagai header.
 * Halaman HTML ini siap dicetak A4 atau printer label thermal (3 kolom).
 */

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

function barcodeSvg(text: string): string {
  try {
    return bwipjs.toSVG({
      bcid: 'code128',
      text,
      height: 9,
      scale: 2,
      includetext: false,
      paddingwidth: 0,
      paddingheight: 0,
      backgroundcolor: 'FFFFFF',
    });
  } catch {
    return `<div class="barcode-error">barcode tidak bisa dibuat: ${esc(text)}</div>`;
  }
}

type BinLabel = { id: string; code: string; type: string; pick_order: number; zone_code: string; purpose: string; site_code: string };
type ItemLabel = { id: string; sku: string; name: string; base_uom: string; barcode: string };

export async function labelRoutes(app: FastifyInstance) {
  app.get('/api/v1/labels/print', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'item.read');
      const query = req.query as { kind?: string; site_id?: string; ids?: string; copies?: string };
      const kind = query.kind === 'item' ? 'item' : 'bin';
      const copies = Math.min(Math.max(Number(query.copies ?? 1), 1), 10);
      const ids = query.ids ? query.ids.split(',').map((s) => s.trim()).filter(Boolean) : null;
      if (ids && ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) {
        throw new HttpError(400, 'Parameter ids tidak valid', 'invalid_ids');
      }

      let labels: { code: string; title: string; subtitle: string; footer: string }[] = [];
      let heading = '';

      if (kind === 'bin') {
        const rows = await q<BinLabel>(
          `select l.id::text, l.code, l.type::text, l.pick_order, z.code as zone_code,
                  z.purpose::text, s.code as site_code
             from location l
             join zone z on z.id = l.zone_id
             join site s on s.id = l.site_id
            where s.tenant_id = $1
              and ($2::uuid is null or l.site_id = $2::uuid)
              and ($3::uuid[] is null or l.id = any($3::uuid[]))
            order by z.code, l.pick_order, l.code
            limit 2000`,
          [ctx.tid, query.site_id ?? null, ids],
        );
        heading = 'Label bin';
        labels = rows.map((r) => ({
          code: r.code,
          title: r.code,
          subtitle: `${r.zone_code} · ${r.purpose}`,
          footer: `${r.site_code} · rute ${r.pick_order}`,
        }));
      } else {
        const rows = await q<ItemLabel>(
          `select i.id::text, i.sku, i.name, i.base_uom,
                  coalesce((select b.barcode from item_barcode b where b.item_id = i.id and b.is_primary limit 1), i.sku) as barcode
             from item i
            where i.tenant_id = $1 and i.is_active
              and ($2::uuid[] is null or i.id = any($2::uuid[]))
            order by i.sku
            limit 2000`,
          [ctx.tid, ids],
        );
        heading = 'Label barang';
        labels = rows.map((r) => ({
          code: r.barcode,
          title: r.sku,
          subtitle: r.name.length > 46 ? `${r.name.slice(0, 46)}…` : r.name,
          footer: `satuan ${r.base_uom}`,
        }));
      }

      const cells = labels
        .flatMap((l) => Array.from({ length: copies }, () => l))
        .map(
          (l) => `
        <div class="label">
          <div class="label__title">${esc(l.title)}</div>
          <div class="label__barcode">${barcodeSvg(l.code)}</div>
          <div class="label__sub">${esc(l.subtitle)}</div>
          <div class="label__foot">${esc(l.footer)}</div>
        </div>`,
        )
        .join('');

      const html = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>${esc(heading)} — GudangOS</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: 'Segoe UI', system-ui, sans-serif; background: #f1f5f9; color: #0f172a; }
  .bar { display: flex; align-items: center; gap: 12px; padding: 12px 16px; background: #0f172a; color: #e2e8f0; }
  .bar h1 { font-size: 15px; margin: 0; flex: 1; }
  .bar button { border: 0; border-radius: 8px; padding: 8px 14px; font: inherit; font-weight: 700; background: #0f766e; color: #fff; cursor: pointer; }
  .bar .hint { font-size: 12px; color: #94a3b8; }
  .sheet { padding: 10px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .label {
    background: #fff; border: 1px dashed #94a3b8; border-radius: 4px;
    padding: 6px 8px; height: 30mm; display: flex; flex-direction: column; justify-content: space-between;
    page-break-inside: avoid; break-inside: avoid;
  }
  .label__title { font-size: 13px; font-weight: 800; letter-spacing: 0.02em; }
  .label__barcode svg { width: 100%; height: 12mm; display: block; }
  .label__sub { font-size: 10px; color: #334155; line-height: 1.15; }
  .label__foot { font-size: 9px; color: #64748b; }
  .barcode-error { font-size: 9px; color: #b91c1c; }
  .empty { padding: 40px; text-align: center; color: #64748b; }
  @page { size: A4; margin: 8mm; }
  @media print {
    body { background: #fff; }
    .bar { display: none; }
    .sheet { padding: 0; gap: 3px; }
    .label { border: 1px dashed #cbd5e1; }
  }
</style></head>
<body>
  <div class="bar">
    <h1>${esc(heading)} · ${labels.length} item · ${copies} salinan</h1>
    <span class="hint">Ctrl+P untuk mencetak. Ukuran A4, 3 kolom.</span>
    <button onclick="window.print()">Cetak</button>
  </div>
  ${labels.length ? `<div class="sheet">${cells}</div>` : '<div class="empty">Tidak ada data untuk dicetak.</div>'}
</body></html>`;

      return reply.type('text/html; charset=utf-8').send(html);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
