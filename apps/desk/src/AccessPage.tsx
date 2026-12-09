import { useMemo, useState } from 'react';
import { api, ApiError, fmtDate } from './api';
import { Pager, SearchBox, type InfoHalaman } from './Pager';

type Role = { id: string; code: string; name: string; description: string | null; is_system: boolean; permission_count: number; user_count: number; permissions: string[] };
type Permission = { code: string; module: string };
type Assignment = { role_id: string; role_code: string; site_id: string | null; site_code: string | null };
type UserRow = {
  id: string;
  email: string;
  full_name: string;
  status: string;
  last_login_at: string | null;
  must_change_password: boolean;
  roles: Assignment[];
};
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
  const [form, setForm] = useState({ email: '', full_name: '', password: '', site_id: '', role_ids: [] as string[], must_change: true });
  const [cariUser, setCariUser] = useState('');
  const [offsetUser, setOffsetUser] = useState(0);
  const batasUser = 10;
  const [showForm, setShowForm] = useState(false);
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [resetPw, setResetPw] = useState('');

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

  async function createUser() {
    setCreating(true);
    try {
      await api('/api/v1/users', {
        method: 'POST',
        body: JSON.stringify({
          email: form.email.trim(),
          full_name: form.full_name.trim(),
          password: form.password,
          must_change_password: form.must_change,
          assignments: form.role_ids.map((role_id) => ({ role_id, site_id: form.site_id || null })),
        }),
      });
      notify('ok', `Pengguna ${form.email.trim()} dibuat`);
      setForm({ email: '', full_name: '', password: '', site_id: '', role_ids: [], must_change: true });
      setShowForm(false);
      await onChanged();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat pengguna');
    } finally {
      setCreating(false);
    }
  }

  async function toggleStatus(u: UserRow) {
    const next = u.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
    setBusyKey(`status:${u.id}`);
    try {
      await api(`/api/v1/users/${u.id}`, { method: 'PUT', body: JSON.stringify({ status: next }) });
      notify('ok', `${u.full_name} ${next === 'ACTIVE' ? 'diaktifkan' : 'dinonaktifkan'}`);
      await onChanged();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal mengubah status');
    } finally {
      setBusyKey(null);
    }
  }

  async function resetPassword(userId: string) {
    setBusyKey(`reset:${userId}`);
    try {
      await api(`/api/v1/users/${userId}/password`, { method: 'POST', body: JSON.stringify({ password: resetPw }) });
      notify('ok', 'Password direset — pengguna wajib menggantinya saat login');
      setResetFor(null);
      setResetPw('');
      await onChanged();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal reset password');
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

  const userTersaring = users.filter((u) => {
    const kata = cariUser.trim().toLowerCase();
    if (!kata) return true;
    return (
      u.full_name.toLowerCase().includes(kata) ||
      u.email.toLowerCase().includes(kata) ||
      (u.status ?? '').toLowerCase().includes(kata)
    );
  });
  const userHalaman = userTersaring.slice(offsetUser, offsetUser + batasUser);
  const infoUser: InfoHalaman = {
    limit: batasUser,
    offset: offsetUser,
    total: userTersaring.length,
    halaman: Math.floor(offsetUser / batasUser) + 1,
    total_halaman: Math.max(1, Math.ceil(userTersaring.length / batasUser)),
  };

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
          <div className="tablewrap">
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
      </div>

      <div className="grid grid--2">
        <div className="card card--wide">
          <div className="card__head">
            <h2>Pengguna</h2>
            <div className="card__actions">
              <SearchBox
                nilai={cariUser}
                onCari={(t) => {
                  setCariUser(t);
                  setOffsetUser(0);
                }}
                placeholder="Cari nama / email…"
                label="Cari"
              />
              <span className="muted small">{userTersaring.length} akun</span>
              <button className="btn btn--primary btn--sm" type="button" disabled={!canManage} onClick={() => setShowForm((v) => !v)}>
                {showForm ? 'Tutup' : '+ Tambah pengguna'}
              </button>
            </div>
          </div>

          {showForm && (
            <div className="editor editor--top">
              <div className="editor__title">Pengguna baru</div>
              <div className="formgrid">
                <label className="field field--tight">
                  <span>Email</span>
                  <input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="nama@gudangos.local" />
                </label>
                <label className="field field--tight">
                  <span>Nama lengkap</span>
                  <input value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} placeholder="Nama operator" />
                </label>
                <label className="field field--tight">
                  <span>Password awal</span>
                  <input
                    type="password"
                    value={form.password}
                    onChange={(e) => setForm({ ...form, password: e.target.value })}
                    placeholder="min. 10 karakter, huruf + angka"
                  />
                </label>
                <label className="field field--tight">
                  <span>Lingkup gudang</span>
                  <select value={form.site_id} onChange={(e) => setForm({ ...form, site_id: e.target.value })}>
                    <option value="">Semua gudang</option>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.code} — {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="field field--tight">
                <span>Peran</span>
                <div className="chips chips--wrap">
                  {roles.map((r) => (
                    <label key={r.id} className="toggle">
                      <input
                        type="checkbox"
                        checked={form.role_ids.includes(r.id)}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            role_ids: e.target.checked ? [...form.role_ids, r.id] : form.role_ids.filter((x) => x !== r.id),
                          })
                        }
                      />
                      <span>{r.code}</span>
                    </label>
                  ))}
                </div>
              </div>

              <label className="toggle toggle--wide">
                <input type="checkbox" checked={form.must_change} onChange={(e) => setForm({ ...form, must_change: e.target.checked })} />
                <span>Wajib ganti password saat login pertama</span>
              </label>

              <div className="row">
                <button
                  className="btn btn--primary btn--sm"
                  type="button"
                  disabled={creating || form.email.length < 5 || form.full_name.length < 2 || form.password.length < 10 || form.role_ids.length === 0}
                  onClick={() => void createUser()}
                >
                  {creating ? 'Menyimpan…' : 'Simpan pengguna'}
                </button>
                <span className="muted small">Minimal satu peran. Password 10 karakter, huruf + angka, tidak memuat email.</span>
              </div>
            </div>
          )}

          <div className="tablewrap">
            <table className="table table--compact">
            <thead>
              <tr>
                <th>Nama / email</th>
                <th>Peran</th>
                <th>Lingkup</th>
                <th>Status</th>
                <th>Login terakhir</th>
                <th className="num">Aksi</th>
              </tr>
            </thead>
            <tbody>
              {userHalaman.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div>{u.full_name}</div>
                    <div className="muted small">{u.email}</div>
                  </td>
                  <td>
                    {u.roles.length === 0 && <span className="muted small">tanpa peran</span>}
                    <div className="chips">
                      {u.roles.map((a, i) => (
                        <span key={`${a.role_id}-${i}`} className="chip">
                          {a.role_code}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="small">
                    {u.roles.length === 0
                      ? '—'
                      : u.roles.some((a) => !a.site_id)
                        ? 'semua gudang'
                        : [...new Set(u.roles.map((a) => a.site_code))].join(', ')}
                  </td>
                  <td>
                    <span className={`status status--${u.status === 'ACTIVE' ? 'closed' : 'cancelled'}`}>{u.status}</span>
                    {u.must_change_password && <span className="tag" style={{ marginLeft: 6 }}>ganti pw</span>}
                  </td>
                  <td className="small muted">{u.last_login_at ? fmtDate(u.last_login_at) : 'belum pernah'}</td>
                  <td className="num">
                    <div className="row row--end">
                      <button
                        className="btn btn--ghost btn--sm"
                        type="button"
                        disabled={!canManage}
                        onClick={() => {
                          setOpenUser(u.id);
                          setDraftRoles(u.roles.map((a) => a.role_id));
                          setDraftSite(u.roles.find((a) => a.site_id)?.site_id ?? '');
                        }}
                      >
                        Peran
                      </button>
                      <button
                        className="btn btn--ghost btn--sm"
                        type="button"
                        disabled={!canManage || busyKey === `status:${u.id}`}
                        onClick={() => void toggleStatus(u)}
                      >
                        {u.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
                      </button>
                      <button
                        className="btn btn--ghost btn--sm"
                        type="button"
                        disabled={!canManage}
                        onClick={() => {
                          setResetFor(u.id);
                          setResetPw('');
                        }}
                      >
                        Reset pw
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
            </div>
          <Pager page={infoUser} onPage={setOffsetUser} satuan="akun" />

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

          {resetFor && (
            <div className="editor">
              <div className="editor__title">Reset password — {users.find((u) => u.id === resetFor)?.full_name}</div>
              <div className="row">
                <input
                  className="input input--sm"
                  type="password"
                  placeholder="Password baru (min. 10, huruf + angka)"
                  value={resetPw}
                  onChange={(e) => setResetPw(e.target.value)}
                />
                <button
                  className="btn btn--primary btn--sm"
                  type="button"
                  disabled={resetPw.length < 10 || busyKey === `reset:${resetFor}`}
                  onClick={() => void resetPassword(resetFor)}
                >
                  Simpan
                </button>
                <button className="btn btn--ghost btn--sm" type="button" onClick={() => setResetFor(null)}>
                  Batal
                </button>
              </div>
              <p className="muted small">Setelah direset, pengguna wajib mengganti password saat login berikutnya.</p>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card__head">
            <h2>Role</h2>
            <span className="muted small">{roles.length} role</span>
          </div>
          <div className="tablewrap">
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
            </div>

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
