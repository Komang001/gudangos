import { q, q1 } from '../../db.ts';
import { notifyOps } from '../../notify.ts';

/**
 * Pemindai notifikasi operasional.
 *
 * Tiga kejadian yang tidak boleh "menunggu dibuka dulu":
 *   1. penyesuaian stok menunggu persetujuan (pekerjaan orang lain tertahan)
 *   2. penyesuaian menunggu lebih dari 24 jam (approval menumpuk)
 *   3. stok barang turun ke/di bawah titik pesan ulang
 *
 * Aturan yang dijaga:
 *   - idempoten: tiap kejadian punya `dedupe_key`, scan berulang tidak menumpuk
 *   - stok rendah maksimal sekali per hari per barang/gudang (tidak jadi spam)
 *   - pengiriman keluar berupa SATU ringkasan per putaran, bukan satu pesan per baris
 *   - tanpa token Telegram, notifikasi tetap tercatat & terlihat di dashboard
 */

export type ScanSummary = {
  created: number;
  skipped: number;
  sent: number;
  kinds: Record<string, number>;
};

type NewNotification = {
  tenantId: string;
  siteId: string | null;
  kind: 'APPROVAL_PENDING' | 'APPROVAL_AGING' | 'LOW_STOCK';
  severity: 'INFO' | 'WARN' | 'CRITICAL';
  title: string;
  body?: string;
  refType?: string;
  refId?: string;
  dedupeKey: string;
};

function dayKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

/** Simpan notifikasi bila belum ada. Mengembalikan true kalau benar-benar baru. */
export async function createNotification(n: NewNotification): Promise<boolean> {
  const res = await q<{ id: string }>(
    `insert into notification (tenant_id, site_id, kind, severity, title, body, ref_type, ref_id, dedupe_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     on conflict (tenant_id, dedupe_key) do nothing
     returning id::text`,
    [
      n.tenantId,
      n.siteId,
      n.kind,
      n.severity,
      n.title,
      n.body ?? null,
      n.refType ?? null,
      n.refId ?? null,
      n.dedupeKey,
    ],
  );
  return res.length > 0;
}

/** Penyesuaian menunggu persetujuan (termasuk yang sudah lewat 24 jam). */
async function scanApprovals(summary: ScanSummary): Promise<void> {
  const rows = await q<{
    id: string; adj_no: string; tenant_id: string; site_id: string;
    reason_code: string; created_at: string; hours: number; requester: string | null; lines: number;
  }>(
    `select a.id::text, a.adj_no, a.tenant_id, a.site_id, a.reason_code,
            a.created_at::text,
            extract(epoch from (now() - a.created_at)) / 3600 as hours,
            u.full_name as requester,
            (select count(*) from inventory_adjustment_line l where l.adjustment_id = a.id) as lines
       from inventory_adjustment a
       left join app_user u on u.id = a.requested_by
      where a.status = 'PENDING'
      order by a.created_at`,
  );

  for (const row of rows) {
    const hours = Math.round(Number(row.hours));
    const base = {
      tenantId: row.tenant_id,
      siteId: row.site_id,
      refType: 'ADJUSTMENT',
      refId: row.id,
    };

    const created = await createNotification({
      ...base,
      kind: 'APPROVAL_PENDING',
      severity: 'WARN',
      title: `Penyesuaian ${row.adj_no} menunggu persetujuan`,
      body: `${row.lines} baris · alasan ${row.reason_code} · diajukan ${row.requester ?? 'operator'} · ${hours} jam lalu`,
      dedupeKey: `APPROVAL_PENDING:${row.id}`,
    });
    track(summary, created, 'APPROVAL_PENDING');

    // Eskalasi: satu notifikasi per penyesuaian, hanya sekali.
    if (hours >= 24) {
      const aged = await createNotification({
        ...base,
        kind: 'APPROVAL_AGING',
        severity: 'CRITICAL',
        title: `Penyesuaian ${row.adj_no} menunggu >24 jam`,
        body: `Sudah ${hours} jam menunggu. Stok tidak akan menyesuaikan sampai ada yang menyetujui.`,
        dedupeKey: `APPROVAL_AGING:${row.id}`,
      });
      track(summary, aged, 'APPROVAL_AGING');
    }
  }
}

/** Stok di bawah titik pesan ulang — sekali per hari per barang per gudang. */
async function scanLowStock(summary: ScanSummary): Promise<void> {
  const rows = await q<{
    tenant_id: string; site_id: string; site_code: string; item_id: string; sku: string; name: string;
    qty: number; threshold: number; uom: string;
  }>(
    `select s.tenant_id, b.site_id, s.code as site_code, i.id as item_id, i.sku, i.name,
            coalesce(sum(b.qty), 0)::float8 as qty,
            coalesce(i.reorder_point, i.min_stock, 0)::float8 as threshold,
            i.base_uom as uom
       from inventory_balance b
       join item i on i.id = b.item_id
       join site s on s.id = b.site_id
      where i.is_active
        and coalesce(i.reorder_point, i.min_stock, 0) > 0
      group by s.tenant_id, b.site_id, s.code, i.id, i.sku, i.name, i.base_uom,
               i.reorder_point, i.min_stock
     having coalesce(sum(b.qty), 0) <= coalesce(i.reorder_point, i.min_stock, 0)`,
  );

  const today = dayKey();
  for (const row of rows) {
    const created = await createNotification({
      tenantId: row.tenant_id,
      siteId: row.site_id,
      kind: 'LOW_STOCK',
      severity: Number(row.qty) === 0 ? 'CRITICAL' : 'WARN',
      title: `Stok ${row.sku} di bawah batas (${Number(row.qty)} ${row.uom})`,
      body: `${row.name} · batas pesan ulang ${Number(row.threshold)} ${row.uom} · gudang ${row.site_code}`,
      refType: 'ITEM',
      refId: row.item_id,
      dedupeKey: `LOW_STOCK:${row.site_id}:${row.item_id}:${today}`,
    });
    track(summary, created, 'LOW_STOCK');
  }
}

function track(summary: ScanSummary, created: boolean, kind: string): void {
  if (created) {
    summary.created += 1;
    summary.kinds[kind] = (summary.kinds[kind] ?? 0) + 1;
  } else {
    summary.skipped += 1;
  }
}

/** Kirim SATU ringkasan untuk notifikasi yang belum terkirim (kalau Telegram aktif). */
async function sendDigest(tenantIds: string[]): Promise<number> {
  if (tenantIds.length === 0) return 0;
  const pending = await q<{ id: string; kind: string; title: string }>(
    `select id::text, kind, title from notification
      where tenant_id = any($1::uuid[]) and sent_at is null
      order by created_at limit 20`,
    [tenantIds],
  );
  if (pending.length === 0) return 0;

  const lines = pending.slice(0, 5).map((p) => `• ${p.title}`);
  const extra = pending.length > 5 ? `\n… dan ${pending.length - 5} lagi di dashboard.` : '';
  await notifyOps(`Notifikasi baru (${pending.length}):\n${lines.join('\n')}${extra}`);

  await q(`update notification set sent_at = now() where id = any($1::uuid[])`, [
    pending.map((p) => p.id),
  ]);
  return pending.length;
}

/** Satu putaran pemindaian. Dipakai penjadwal dan endpoint manual (uji/dashboard). */
export async function runNotificationScan(): Promise<ScanSummary> {
  const summary: ScanSummary = { created: 0, skipped: 0, sent: 0, kinds: {} };

  await scanApprovals(summary);
  await scanLowStock(summary);

  if (summary.created > 0) {
    const tenants = await q<{ tenant_id: string }>(
      `select distinct tenant_id::text from notification where sent_at is null`,
    );
    summary.sent = await sendDigest(tenants.map((t) => t.tenant_id));
  }
  return summary;
}

/**
 * Penjadwal di dalam proses API. Interval dan saklar bisa diatur lewat env:
 *   NOTIFY_ENABLED=false        -> matikan pemindaian (mis. saat uji)
 *   NOTIFY_INTERVAL_MINUTES=15  -> jarak antar pemindaian
 */
export function startNotificationScheduler(): void {
  if (process.env.NOTIFY_ENABLED === 'false') {
    console.log('[notify] pemindaian dimatikan lewat NOTIFY_ENABLED=false');
    return;
  }
  const minutes = Math.max(Number(process.env.NOTIFY_INTERVAL_MINUTES ?? 15), 1);
  const tick = async () => {
    try {
      const res = await runNotificationScan();
      if (res.created > 0) {
        console.log(`[notify] ${res.created} notifikasi baru (${JSON.stringify(res.kinds)}), terkirim: ${res.sent}`);
      }
    } catch (err) {
      console.error('[notify] pemindaian gagal:', (err as Error).message);
    }
  };
  setInterval(() => void tick(), minutes * 60 * 1000);
  setTimeout(() => void tick(), 45_000);
  console.log(`[notify] pemindaian aktif tiap ${minutes} menit`);
}

/** Ringkasan belum dibaca — dipakai badge dashboard. */
export async function unreadSummary(
  tenantId: string,
  siteIds: string[] | null,
): Promise<{ unread: number; by_kind: Record<string, number> }> {
  const rows = await q<{ kind: string; n: string }>(
    `select kind, count(*)::text as n
       from notification
      where tenant_id = $1 and read_at is null
        and ($2::uuid[] is null or site_id is null or site_id = any($2::uuid[]))
      group by kind`,
    [tenantId, siteIds],
  );
  const by_kind: Record<string, number> = {};
  let unread = 0;
  for (const r of rows) {
    by_kind[r.kind] = Number(r.n);
    unread += Number(r.n);
  }
  return { unread, by_kind };
}

/** Pastikan tabel tersedia (dipanggil sekali saat uji) — tidak ada di jalur produksi. */
export async function notificationsTableExists(): Promise<boolean> {
  const row = await q1<{ ok: boolean }>(
    `select to_regclass('public.notification') is not null as ok`,
  );
  return Boolean(row?.ok);
}
