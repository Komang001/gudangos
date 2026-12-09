import { useMemo, useState } from 'react';
import { api, ApiError, clearSession, fmtDate, fmtNum } from './api';
import { Pager, SearchBox, usePaging, type InfoHalaman } from './Pager';

type Session = {
  id: string;
  device_code: string | null;
  platform: string | null;
  user_agent: string | null;
  ip_address: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
  current: boolean;
  active: boolean;
};

type UserRow = { id: string; email: string; full_name: string; status: string };

const PLATFORM_LABEL: Record<string, string> = {
  PWA: 'PWA operator',
  DESKTOP: 'Dashboard',
  ANDROID: 'Android',
  IOS: 'iPhone/iPad',
  RF_GUN: 'RF gun',
};

export function SessionsPage({
  canManage,
  notify,
}: {
  canManage: boolean;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [version, setVersion] = useState(0);
  const [rows, setRows] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const pg = usePaging(50);
  const [page, setPage] = useState<InfoHalaman | null>(null);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [targetUser, setTargetUser] = useState('');
  const [targetSessions, setTargetSessions] = useState<Session[] | null>(null);

  useMemo(() => {
    let alive = true;
    (async () => {
      try {
        const res = await api<{ data: Session[]; page?: InfoHalaman }>(
          `/api/v1/me/sessions?q=${encodeURIComponent(pg.cari)}&limit=${pg.limit}&offset=${pg.offset}`,
        );
        if (!alive) return;
        setRows(res.data);
        setPage(res.page ?? null);
        setError(null);
        if (canManage) {
          const u = await api<{ data: UserRow[] }>('/api/v1/users');
          if (alive) setUsers(u.data);
        }
      } catch (err) {
        if (alive) setError(err instanceof ApiError ? err.message : 'Gagal memuat sesi');
      }
    })();
    return () => {
      alive = false;
    };
  }, [version, canManage, pg.cari, pg.offset, pg.limit]);

  async function revoke(s: Session) {
    setBusy(s.id);
    try {
      const res = await api<{ was_current: boolean }>('/api/v1/me/sessions/revoke', {
        method: 'POST',
        body: JSON.stringify({ session_id: s.id }),
      });
      notify('ok', 'Sesi dicabut');
      if (res.was_current) {
        clearSession();
        window.location.reload();
        return;
      }
      setVersion((v) => v + 1);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal mencabut sesi');
    } finally {
      setBusy(null);
    }
  }

  async function revokeOthers() {
    setBusy('others');
    try {
      const res = await api<{ revoked: number }>('/api/v1/me/sessions/revoke-others', { method: 'POST', body: JSON.stringify({}) });
      notify('ok', `${res.revoked} sesi lain dicabut`);
      setVersion((v) => v + 1);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal mencabut sesi');
    } finally {
      setBusy(null);
    }
  }

  async function loadTarget(userId: string) {
    setTargetUser(userId);
    setTargetSessions(null);
    if (!userId) return;
    try {
      const res = await api<{ data: Session[] }>(`/api/v1/users/${userId}/sessions`);
      setTargetSessions(res.data);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal memuat sesi pengguna');
    }
  }

  async function revokeAllFor(userId: string) {
    setBusy(`user:${userId}`);
    try {
      const res = await api<{ revoked: number }>(`/api/v1/users/${userId}/sessions/revoke`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'dicabut admin dari dashboard' }),
      });
      notify('ok', `${res.revoked} sesi pengguna dicabut`);
      await loadTarget(userId);
      setVersion((v) => v + 1);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal mencabut sesi pengguna');
    } finally {
      setBusy(null);
    }
  }

  if (error) return <div className="error">{error}</div>;
  if (!rows) return <div className="empty">Memuat sesi…</div>;

  const active = rows.filter((s) => s.active);
  const target = users.find((u) => u.id === targetUser);

  return (
    <div className="stack">
      <div className="grid grid--3">
        <div className="kpi">
          <div className="kpi__label">Sesi aktif</div>
          <div className="kpi__value">{fmtNum(active.length)}</div>
          <div className="kpi__hint">perangkat yang sedang login sebagai Anda</div>
        </div>
        <div className="kpi">
          <div className="kpi__label">Perangkat dikenal</div>
          <div className="kpi__value">{fmtNum(new Set(rows.map((s) => s.device_code ?? '—')).size)}</div>
          <div className="kpi__hint">termasuk yang sudah keluar</div>
        </div>
        <div className="kpi kpi--ok">
          <div className="kpi__label">Sesi ini</div>
          <div className="kpi__value" style={{ fontSize: 16 }}>
            {rows.find((s) => s.current)?.device_code ?? '—'}
          </div>
          <div className="kpi__hint">{rows.find((s) => s.current)?.ip_address ?? ''}</div>
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <h2>Sesi saya</h2>
          <div className="row">
            <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari perangkat / IP…" label="Cari" />
            <button className="btn btn--ghost btn--sm" type="button" disabled={busy !== null || active.length <= 1} onClick={() => void revokeOthers()}>
              Cabut semua sesi lain
            </button>
          </div>
        </div>

        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>Perangkat</th>
              <th>Platform</th>
              <th>IP</th>
              <th>Aktivitas terakhir</th>
              <th>Berlaku sampai</th>
              <th>Status</th>
              <th className="num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} className={s.current ? 'row--on' : ''}>
                <td className="mono">
                  {s.device_code ?? 'tanpa kode'}
                  {s.current && <span className="tag" style={{ marginLeft: 6 }}>ini</span>}
                </td>
                <td className="small">{PLATFORM_LABEL[s.platform ?? ''] ?? s.platform ?? '—'}</td>
                <td className="mono small">{s.ip_address ?? '—'}</td>
                <td className="small">{fmtDate(s.last_seen_at)}</td>
                <td className="small">{fmtDate(s.expires_at)}</td>
                <td>
                  <span className={`status status--${s.active ? 'closed' : 'cancelled'}`}>{s.active ? 'AKTIF' : 'DICABUT'}</span>
                  {s.revoked_reason && <div className="muted small">{s.revoked_reason}</div>}
                </td>
                <td className="num">
                  <button className="btn btn--ghost btn--sm" type="button" disabled={!s.active || busy === s.id} onClick={() => void revoke(s)}>
                    Cabut
                  </button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Belum ada sesi.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={page} onPage={pg.setOffset} satuan="sesi" />
        <p className="muted small">
          Mencabut sesi langsung mematikan token perangkat itu — tidak perlu menunggu 8 jam.
        </p>
      </div>

      {canManage && (
        <div className="card">
          <div className="card__head">
            <h2>Sesi pengguna lain</h2>
            <span className="muted small">dipakai saat perangkat operator hilang</span>
          </div>
          <div className="row">
            <label className="field field--tight field--inline">
              <span>Pengguna</span>
              <select value={targetUser} onChange={(e) => void loadTarget(e.target.value)}>
                <option value="">pilih pengguna…</option>
                {users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name} — {u.email}
                  </option>
                ))}
              </select>
            </label>
            {target && targetSessions && targetSessions.some((s) => s.active) && (
              <button className="btn btn--danger btn--sm" type="button" disabled={busy === `user:${target.id}`} onClick={() => void revokeAllFor(target.id)}>
                {busy === `user:${target.id}` ? 'Mencabut…' : 'Cabut semua sesi pengguna ini'}
              </button>
            )}
          </div>

          {targetSessions && (
            <div className="tablewrap">
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Perangkat</th>
                  <th>Platform</th>
                  <th>IP</th>
                  <th>Aktivitas terakhir</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {targetSessions.map((s) => (
                  <tr key={s.id}>
                    <td className="mono">{s.device_code ?? '—'}</td>
                    <td className="small">{PLATFORM_LABEL[s.platform ?? ''] ?? s.platform ?? '—'}</td>
                    <td className="mono small">{s.ip_address ?? '—'}</td>
                    <td className="small">{fmtDate(s.last_seen_at)}</td>
                    <td>
                      <span className={`status status--${s.active ? 'closed' : 'cancelled'}`}>{s.active ? 'AKTIF' : 'DICABUT'}</span>
                    </td>
                  </tr>
                ))}
                {targetSessions.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      Pengguna ini tidak punya sesi.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
