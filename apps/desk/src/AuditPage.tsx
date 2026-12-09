import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, ApiError, fmtDate, fmtNum } from './api';
import { Pager, SearchBox, type InfoHalaman } from './Pager';

type AuditRow = {
  id: string;
  created_at: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  before_data: unknown;
  after_data: unknown;
  ip_address: string | null;
  actor_name: string;
  actor_email: string | null;
};

type OpsStatus = {
  uptime_detik: number;
  database: { size: string; tables: string; version: string };
  backup: {
    terakhir_sukses: string | null;
    ukuran_byte: number | null;
    jam_sejak_backup: number | null;
    status: 'AMAN' | 'TERLAMBAT' | 'BELUM_PERNAH';
    percobaan_terakhir: { started_at: string; ok: boolean; detail: string | null } | null;
  };
  counts: Record<string, string>;
};

const jam = (detik: number) => {
  const h = Math.floor(detik / 3600);
  const m = Math.floor((detik % 3600) / 60);
  return h > 0 ? `${h}j ${m}m` : `${m}m`;
};

export function AuditPage({ notify }: { notify: (kind: 'ok' | 'err', text: string) => void }) {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<InfoHalaman | null>(null);
  const [status, setStatus] = useState<OpsStatus | null>(null);
  const [actions, setActions] = useState<{ action: string; n: string }[]>([]);
  const [entities, setEntities] = useState<{ entity_type: string; n: string }[]>([]);
  const [q, setQ] = useState('');
  const [action, setAction] = useState('');
  const [entity, setEntity] = useState('');
  const [days, setDays] = useState('30');
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ days, limit: '25', offset: String(offset) });
      if (q.trim()) params.set('q', q.trim());
      if (action) params.set('action', action);
      if (entity) params.set('entity_type', entity);
      const [a, s, f] = await Promise.all([
        api<{ data: AuditRow[]; total: number; page?: InfoHalaman }>(`/api/v1/audit?${params}`),
        api<OpsStatus>('/api/v1/admin/status').catch(() => null),
        api<{ actions: { action: string; n: string }[]; entities: { entity_type: string; n: string }[] }>(
          '/api/v1/audit/facets',
        ).catch(() => ({ actions: [], entities: [] })),
      ]);
      setRows(a.data);
      setTotal(a.total);
      setPage(a.page ?? null);
      setStatus(s);
      setActions(f.actions);
      setEntities(f.entities);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat jejak audit');
    }
  }, [q, action, entity, days, offset]);

  useEffect(() => {
    void load();
  }, [load]);

  async function backupSekarang() {
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; size_bytes: number; tables: number; ms: number; error?: string }>(
        '/api/v1/admin/backups',
        { method: 'POST', body: JSON.stringify({}) },
      );
      notify('ok', `Backup selesai: ${fmtNum(res.size_bytes / 1024, 0)} KB, ${res.tables} tabel, ${res.ms} ms`);
      await load();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Backup gagal');
    } finally {
      setBusy(false);
    }
  }

  async function ekspor() {
    try {
      const token = localStorage.getItem('gudangos.desk.token');
      const res = await fetch(`/api/v1/reports/export?type=audit&days=${days}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `jejak-audit-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      notify('ok', 'Ekspor CSV diunduh');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Ekspor gagal');
    }
  }

  if (error) return <div className="error">{error}</div>;

  const backupStatus = status?.backup.status ?? 'BELUM_PERNAH';
  const badge = backupStatus === 'AMAN' ? 'closed' : backupStatus === 'TERLAMBAT' ? 'cancelled' : 'partial';

  return (
    <div className="stack">
      <div className="grid grid--3">
        <div className={`kpi ${backupStatus === 'AMAN' ? 'kpi--ok' : 'kpi--warn'}`}>
          <div className="kpi__label">Backup terakhir</div>
          <div className="kpi__value" style={{ fontSize: 17 }}>
            <span className={`status status--${badge}`}>{backupStatus}</span>
          </div>
          <div className="kpi__hint">
            {status?.backup.terakhir_sukses
              ? `${fmtDate(status.backup.terakhir_sukses)} · ${status.backup.jam_sejak_backup} jam lalu`
              : 'belum pernah backup'}
          </div>
        </div>
        <div className="kpi">
          <div className="kpi__label">API berjalan</div>
          <div className="kpi__value" style={{ fontSize: 24 }}>{status ? jam(status.uptime_detik) : '—'}</div>
          <div className="kpi__hint">database {status?.database.size ?? '—'} · PostgreSQL {status?.database.version ?? '—'}</div>
        </div>
        <div className="kpi">
          <div className="kpi__label">Baris audit (30 hari)</div>
          <div className="kpi__value" style={{ fontSize: 24 }}>{fmtNum(total, 0)}</div>
          <div className="kpi__hint">ledger {status?.counts.ledger ?? '—'} · pesanan terbuka {status?.counts.order_open ?? '—'}</div>
        </div>
      </div>

      {status && backupStatus !== 'AMAN' && (
        <div className="card" style={{ borderColor: '#f59e0b' }}>
          <strong>Perhatian:</strong>{' '}
          {backupStatus === 'BELUM_PERNAH'
            ? 'Belum ada backup yang berhasil. Jalankan sekarang sebelum melanjutkan.'
            : `Backup terakhir ${status.backup.jam_sejak_backup} jam lalu (target harian).`}{' '}
          <button className="btn btn--primary btn--sm" type="button" disabled={busy} onClick={() => void backupSekarang()}>
            {busy ? 'Menjalankan…' : 'Backup sekarang'}
          </button>
        </div>
      )}

      <div className="card">
        <div className="card__head">
          <h2>Jejak audit</h2>
          <div className="card__actions">
            <button className="btn btn--ghost btn--sm" type="button" onClick={() => void ekspor()}>
              Ekspor CSV
            </button>
            <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={() => void backupSekarang()}>
              {busy ? 'Backup…' : 'Backup sekarang'}
            </button>
          </div>
        </div>

        <div className="row">
          <div className="field field--tight" style={{ flex: 2 }}>
            <span>Cari (aksi / entitas / nama / id)</span>
            <SearchBox
              nilai={q}
              onCari={(teks) => {
                setQ(teks);
                setOffset(0);
              }}
              placeholder="mis. adjust, stock, Budi"
            />
          </div>
          <label className="field field--tight">
            <span>Aksi</span>
            <select value={action} onChange={(e) => setAction(e.target.value)}>
              <option value="">semua</option>
              {actions.map((a) => (
                <option key={a.action} value={a.action}>
                  {a.action} ({a.n})
                </option>
              ))}
            </select>
          </label>
          <label className="field field--tight">
            <span>Entitas</span>
            <select value={entity} onChange={(e) => setEntity(e.target.value)}>
              <option value="">semua</option>
              {entities.map((e2) => (
                <option key={e2.entity_type} value={e2.entity_type}>
                  {e2.entity_type} ({e2.n})
                </option>
              ))}
            </select>
          </label>
          <label className="field field--tight">
            <span>Rentang</span>
            <select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="1">24 jam</option>
              <option value="7">7 hari</option>
              <option value="30">30 hari</option>
              <option value="90">90 hari</option>
            </select>
          </label>
        </div>

        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>Waktu</th>
              <th>Aktor</th>
              <th>Aksi</th>
              <th>Entitas</th>
              <th className="num">Detail</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.id}>
                <tr className={openId === r.id ? 'row--on' : ''}>
                  <td className="small nowrap">{fmtDate(r.created_at)}</td>
                  <td className="small">
                    {r.actor_name}
                    <div className="muted small">{r.actor_email ?? ''}</div>
                  </td>
                  <td className="mono small">{r.action}</td>
                  <td className="small">
                    {r.entity_type}
                    <div className="muted small mono">{(r.entity_id ?? '').slice(0, 8)}</div>
                  </td>
                  <td className="num">
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      onClick={() => setOpenId(openId === r.id ? null : r.id)}
                    >
                      {openId === r.id ? 'Tutup' : 'Lihat'}
                    </button>
                  </td>
                </tr>
                {openId === r.id && (
                  <tr>
                    <td colSpan={5}>
                      <div className="small muted">IP: {r.ip_address ?? '—'}</div>
                      <pre style={{ margin: 0, maxHeight: 260, overflow: 'auto', fontSize: 11 }}>
                        {JSON.stringify({ sebelum: r.before_data, sesudah: r.after_data }, null, 2)}
                      </pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  Tidak ada jejak pada filter ini.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={page} onPage={setOffset} satuan="jejak" />
      </div>
    </div>
  );
}
