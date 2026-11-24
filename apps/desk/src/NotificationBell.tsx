import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, fmtDate } from './api';

type Summary = { unread: number; by_kind: Record<string, number> };
type Notif = {
  id: string;
  kind: string;
  severity: 'INFO' | 'WARN' | 'CRITICAL';
  title: string;
  body: string | null;
  site_code: string | null;
  created_at: string;
  read_at: string | null;
};

const KIND_LABEL: Record<string, string> = {
  APPROVAL_PENDING: 'Persetujuan',
  APPROVAL_AGING: 'Persetujuan terlambat',
  LOW_STOCK: 'Stok menipis',
};

/**
 * Lonceng notifikasi di bilah atas.
 *
 * Kenapa ada: approval menunggu dan stok menipis sebelumnya hanya terlihat kalau
 * seseorang membuka menu yang tepat. Sekarang jumlahnya tampil di semua halaman,
 * dan daftarnya bisa ditandai dibaca tanpa berpindah menu.
 */
export function NotificationBell({ notify }: { notify: (kind: 'ok' | 'err', text: string) => void }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Notif[] | null>(null);
  const [busy, setBusy] = useState(false);

  const loadSummary = useCallback(async () => {
    try {
      setSummary(await api<Summary>('/api/v1/notifications/summary'));
    } catch {
      /* badge tidak boleh mengganggu halaman */
    }
  }, []);

  const loadRows = useCallback(async () => {
    try {
      const res = await api<{ data: Notif[] }>('/api/v1/notifications?limit=30');
      setRows(res.data);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal memuat notifikasi');
      setRows([]);
    }
  }, [notify]);

  useEffect(() => {
    void loadSummary();
    const t = setInterval(() => void loadSummary(), 60_000);
    return () => clearInterval(t);
  }, [loadSummary]);

  useEffect(() => {
    if (open) void loadRows();
  }, [open, loadRows]);

  async function markRead(id: string) {
    try {
      await api(`/api/v1/notifications/${id}/read`, { method: 'POST', body: JSON.stringify({}) });
      await Promise.all([loadRows(), loadSummary()]);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menandai');
    }
  }

  async function markAll() {
    setBusy(true);
    try {
      const res = await api<{ read: number }>('/api/v1/notifications/read-all', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      notify('ok', `${res.read} notifikasi ditandai dibaca`);
      await Promise.all([loadRows(), loadSummary()]);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menandai');
    } finally {
      setBusy(false);
    }
  }

  const unread = summary?.unread ?? 0;

  return (
    <div className="bell">
      <button
        className={`bell__button ${unread > 0 ? 'bell__button--active' : ''}`}
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={unread > 0 ? `${unread} notifikasi belum dibaca` : 'Tidak ada notifikasi baru'}
        aria-label={`Notifikasi (${unread} belum dibaca)`}
      >
        <span aria-hidden>🔔</span>
        {unread > 0 && <span className="bell__badge">{unread > 99 ? '99+' : unread}</span>}
      </button>

      {open && (
        <div className="bell__panel">
          <div className="bell__head">
            <strong>Notifikasi</strong>
            <div className="row">
              {unread > 0 && (
                <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={() => void markAll()}>
                  Tandai semua
                </button>
              )}
              <button className="btn btn--ghost btn--sm" type="button" onClick={() => setOpen(false)}>
                Tutup
              </button>
            </div>
          </div>

          {!rows && <div className="muted small" style={{ padding: 12 }}>Memuat…</div>}
          {rows && rows.length === 0 && (
            <div className="muted small" style={{ padding: 12 }}>Tidak ada notifikasi.</div>
          )}

          {(rows ?? []).map((n) => (
            <div key={n.id} className={`bell__item ${n.read_at ? 'bell__item--read' : ''}`}>
              <div className="bell__item-top">
                <span className={`status status--${n.severity === 'CRITICAL' ? 'cancelled' : n.severity === 'WARN' ? 'partial' : 'open'}`}>
                  {KIND_LABEL[n.kind] ?? n.kind}
                </span>
                <span className="muted small">{fmtDate(n.created_at)}</span>
              </div>
              <div className="bell__title">{n.title}</div>
              {n.body && <div className="muted small">{n.body}</div>}
              {!n.read_at && (
                <button className="btn btn--ghost btn--sm" type="button" onClick={() => void markRead(n.id)}>
                  Tandai dibaca
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
