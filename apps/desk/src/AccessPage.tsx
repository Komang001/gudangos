import { useMemo, useState } from 'react';
import { api, ApiError } from './api';

type Role = { id: string; code: string; name: string; description: string | null; is_system: boolean; permission_count: number; user_count: number; permissions: string[] };
type Permission = { code: string; module: string };
type Assignment = { role_id: string; role_code: string; site_id: string | null; site_code: string | null };
type UserRow = { id: string; email: string; full_name: string; status: string; assignments: Assignment[] };
type Site = { id: string; code: string; name: string };

const MODULE_LABEL: Record<string, string> = {
  MASTER: 'Master data',
  INVENTORY: 'Persediaan',
  INBOUND: 'Barang masuk',
  OUTBOUND: 'Barang keluar',
  TASKING: 'Tugas operator',
  COUNTING: 'Hitung fisik',
  REPORT: 'Laporan',
  SETTINGS: 'Pengaturan',
  ADMIN: 'Administrasi',
  UMUM: 'Umum',
};

/**
 * Halaman "Akses & peran".
 * Semua data dibaca dari tabel permission/role/role_permission/user_role lewat API;
 * centang di sini langsung menulis ke role_permission, bukan menyimpan di memori aplikasi.
 */
export function AccessPage({
  matrix,
  roles,
  users,
  sites,
  canManage,
  onChanged,
  notify,
}: {
  matrix: { roles: { id: string; code: string; name: string; is_system: boolean }[]; permissions: Permission[]; granted: { role_id: string; permission_code: string }[] } | null;
  roles: Role[];
  users: UserRow[];
  sites: Site[];
  canManage: boolean;
  onChanged: () => Promise<void>;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openUser, setOpenUser] = useState<string | null>(null);
  const [draftRoles, setDraftRoles] = useState<string[]>([]);
  const [draftSite, setDraftSite] = useState<string>('');
  const [newRole, setNewRole] = useState({ code: '', name: '', description: '' });
  const [creating, setCreating] = useState(false);

  const grantedSet = useMemo(
    () => new Set((matrix?.granted ?? []).map((g) => `${g.role_id}:${g.permission_code}`)),
    [matrix],
  );

  const rolesById = useMemo(() => Object.fromEntries((matrix?.roles ?? []).map((r) => [r.id, r])), [matrix]);
  const roleMeta = useMemo(() => Object.fromEntries(roles.map((r) => [r.id, r])), [roles]);

  const permissionsByModule = useMemo(() => {
    const map: Record<string, Permission[]> = {};
    for (const p of matrix?.permissions ?? []) (map[p.module] ??= []).push(p);
    for (const k of Object.keys(map)) map[k]!.sort((a, b) => a.code.localeCompare(b.code));
    return map;
  }, [matrix]);

  async function toggle(roleId: string, code: string) {
    const role = rolesById[roleId];
    if (!canManage) return;
    if (role?.code === 'ADMIN') {
      notify('err', 'Role ADMIN dilindungi dan tidak bisa diubah dari sini');
      return;
    }
    const key = `${roleId}:${code}`;
    const next = new Set(
      (roles.find((r) => r.id === roleId)?.permissions ?? []).slice(),
    );
    if (next.has(code)) next.delete(code);
    else next.add(code);

    setBusyKey(key);
    try {
      await api(`/api/v1/rbac/roles/${roleId}`, {
        method: 'PUT',
        body: JSON.stringify({ permissions: [...next] }),
      });
      notify('ok', `${role?.name ?? 'Role'}: ${next.has(code) ? 'izin ditambahkan' : 'izin dicabut'} (${code})`);
      await onChanged();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menyimpan izin');
    } finally {
      setBusyKey(null);
    }
  }

  async function saveUserRoles(userId: string) {
    setBusyKey(`user:${userId}`);
    try {
      await api(`/api/v1/rbac/users/${userId}/roles`, {
        method: 'PUT',
        body: JSON.stringify({
          assignments: draftRoles.map((role_id) => ({ role_id, site_id: draftSite || null })),
        }),
      });
      notify('ok', 'Penugasan peran disimpan');
      setOpenUser(null);
      await onChanged();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menyimpan peran pengguna');
    } finally {
      setBusyKey(null);
    }
  }

  async function createRole() {
    setCreating(true);
    try {
      await api('/api/v1/rbac/roles', {
        method: 'POST',
        body: JSON.stringify({ code: newRole.code.toUpperCase(), name: newRole.name, description: newRole.description || undefined, permissions: [] }),
      });
      notify('ok', `Role ${newRole.code.toUpperCase()} dibuat`);
      setNewRole({ code: '', name: '', description: '' });
      await onChanged();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat role');
    } finally {
      setCreating(false);
    }
  }

  const roleColumns = matrix?.roles ?? [];

  return (
    <div className="stack">
      <div className="card">
        <div className="card__head">
          <h2>Matriks izin (tersimpan di tabel role_permission)</h2>
          <div className="card__actions">
            <span className="muted small">
              {roleColumns.length} role · {matrix?.permissions.length ?? 0} izin ·{' '}
              {matrix?.granted.length ?? 0} pemberian
            </span>
          </div>
        </div>

        {!canManage && (
          <div className="note">Anda hanya bisa melihat. Mengubah izin butuh permission <code>user.manage</code>.</div>
        )}

        <div className="matrix-wrap">
          <table className="table table--matrix">
            <thead>
              <tr>
                <th className="matrix__perm">Izin</th>
                {roleColumns.map((r) => (
                  <th key={r.id} className="matrix__role">
                    <div>{r.code}</div>
                    <div className="muted small">{roleMeta[r.id]?.user_count ?? 0} pengguna</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(permissionsByModule).map(([module, perms]) => (
                <>
                  <tr key={`h-${module}`} className="matrix__group">
                    <td colSpan={roleColumns.length + 1}>{MODULE_LABEL[module] ?? module}</td>
                  </tr>
                  {perms.map((p) => (
                    <tr key={p.code}>
                      <td className="matrix__perm">
                        <code>{p.code}</code>
                      </td>
                      {roleColumns.map((r) => {
                        const key = `${r.id}:${p.code}`;
                        const on = grantedSet.has(key);
                        const protectedRole = r.code === 'ADMIN';
                        return (
                          <td key={r.id} className="matrix__cell">
                            <input
                              type="checkbox"
                              checked={on}
                              disabled={!canManage || protectedRole || busyKey === key}
                              onChange={() => void toggle(r.id, p.code)}
                              title={protectedRole ? 'Role ADMIN dilindungi' : `${r.code} · ${p.code}`}
                            />
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid grid--2">
        <div className="card">
          <div className="card__head">
            <h2>Pengguna & peran</h2>
            <span className="muted small">{users.length} pengguna</span>
          </div>
          <table className="table table--compact">
            <thead>
              <tr>
                <th>Nama</th>
                <th>Peran</th>
                <th>Lingkup</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div>{u.full_name}</div>
                    <div className="muted small">{u.email}</div>
                  </td>
                  <td>
                    {u.assignments.length === 0 && <span className="muted small">tanpa peran</span>}
                    <div className="chips">
                      {u.assignments.map((a, i) => (
                        <span key={`${a.role_id}-${i}`} className="chip">
                          {a.role_code}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="small">
                    {u.assignments.some((a) => !a.site_id) ? 'semua gudang' : u.assignments.map((a) => a.site_code ?? '—').join(', ')}
                  </td>
                  <td className="num">
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      disabled={!canManage}
                      onClick={() => {
                        setOpenUser(u.id);
                        setDraftRoles(u.assignments.map((a) => a.role_id));
                        setDraftSite(u.assignments.find((a) => a.site_id)?.site_id ?? '');
                      }}
                    >
                      Ubah
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {openUser && (
            <div className="editor">
              <div className="editor__title">
                Atur peran — {users.find((u) => u.id === openUser)?.full_name}
              </div>
              <div className="chips chips--wrap">
                {roles.map((r) => (
                  <label key={r.id} className="toggle">
                    <input
                      type="checkbox"
                      checked={draftRoles.includes(r.id)}
                      onChange={(e) =>
                        setDraftRoles((prev) => (e.target.checked ? [...prev, r.id] : prev.filter((x) => x !== r.id)))
                      }
                    />
                    <span>{r.code}</span>
                  </label>
                ))}
              </div>
              <label className="field field--tight">
                <span>Lingkup gudang</span>
                <select value={draftSite} onChange={(e) => setDraftSite(e.target.value)}>
                  <option value="">Semua gudang</option>
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="row">
                <button className="btn btn--primary btn--sm" type="button" disabled={busyKey === `user:${openUser}`} onClick={() => void saveUserRoles(openUser)}>
                  Simpan
                </button>
                <button className="btn btn--ghost btn--sm" type="button" onClick={() => setOpenUser(null)}>
                  Batal
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card__head">
            <h2>Role</h2>
            <span className="muted small">{roles.length} role</span>
          </div>
          <table className="table table--compact">
            <thead>
              <tr>
                <th>Kode</th>
                <th>Nama</th>
                <th className="num">Izin</th>
                <th className="num">Pengguna</th>
              </tr>
            </thead>
            <tbody>
              {roles.map((r) => (
                <tr key={r.id}>
                  <td className="mono">
                    {r.code} {r.is_system && <span className="tag">sistem</span>}
                  </td>
                  <td>{r.name}</td>
                  <td className="num">{r.permission_count}</td>
                  <td className="num">{r.user_count}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="editor">
            <div className="editor__title">Buat role baru</div>
            <div className="row">
              <input className="input input--sm" placeholder="KODE" value={newRole.code} onChange={(e) => setNewRole({ ...newRole, code: e.target.value })} />
              <input className="input input--sm" placeholder="Nama role" value={newRole.name} onChange={(e) => setNewRole({ ...newRole, name: e.target.value })} />
              <button
                className="btn btn--primary btn--sm"
                type="button"
                disabled={!canManage || creating || newRole.code.length < 2 || newRole.name.length < 2}
                onClick={() => void createRole()}
              >
                {creating ? 'Membuat…' : 'Buat'}
              </button>
            </div>
            <p className="muted small">Role baru mulai tanpa izin; centang pada matriks di atas untuk memberinya hak.</p>
          </div>
        </div>
      </div>
    </div>
  );
}
