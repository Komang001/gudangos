#!/usr/bin/env node
/**
 * Smoke test RBAC end-to-end: memastikan hak akses benar-benar dibaca dari database,
 * ditegakkan di API, dan tidak bisa dilewati.
 *
 *   node apps/api/scripts/smoke-rbac.mjs
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${label} ${extra}`);
  }
}

async function req(method, path, token, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* biarkan null */
  }
  return { status: res.status, json };
}

async function login(email, password) {
  const r = await req('POST', '/api/v1/auth/login', null, { email, password });
  if (r.status !== 200) throw new Error(`login ${email} gagal: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.token;
}

const admin = await login('admin@gudangos.local', 'Admin#12345');
const supervisor = await login('supervisor@gudangos.local', 'Super#12345');
const picker = await login('picker@gudangos.local', 'Picker#12345');

console.log('\n1. Izin efektif dibaca dari database');
const adminMe = await req('GET', '/api/v1/rbac/me', admin);
check('admin punya user.manage', adminMe.json?.permissions?.includes('user.manage'));
check('admin punya rbac.read', adminMe.json?.permissions?.includes('rbac.read'));
check('admin scope global', adminMe.json?.global_scope === true);
const pickerMe = await req('GET', '/api/v1/rbac/me', picker);
check('picker tanpa user.manage', !pickerMe.json?.permissions?.includes('user.manage'));
check('picker punya task.execute', pickerMe.json?.permissions?.includes('task.execute'));
check('picker peran tercatat', (pickerMe.json?.roles ?? []).some((r) => r.role_code === 'PICKER'));

console.log('\n2. Endpoint manajemen dilindungi');
check('picker GET /rbac/roles -> 403', (await req('GET', '/api/v1/rbac/roles', picker)).status === 403);
check('picker GET /rbac/permissions -> 403', (await req('GET', '/api/v1/rbac/permissions', picker)).status === 403);
check('picker POST /items -> 403', (await req('POST', '/api/v1/items', picker, { sku: 'X' })).status === 403);
check('supervisor GET /rbac/roles -> 200', (await req('GET', '/api/v1/rbac/roles', supervisor)).status === 200);
check('supervisor POST /rbac/roles -> 403', (await req('POST', '/api/v1/rbac/roles', supervisor, { code: 'X', name: 'X' })).status === 403);
check('tanpa token -> 401', (await req('GET', '/api/v1/rbac/roles', null)).status === 401);

console.log('\n3. Isi matriks berasal dari tabel');
const roles = await req('GET', '/api/v1/rbac/roles', admin);
const roleList = roles.json?.data ?? [];
const roleByCode = Object.fromEntries(roleList.map((r) => [r.code, r]));
check('5 role sistem ada', ['ADMIN', 'SUPERVISOR', 'RECEIVER', 'PICKER', 'AUDITOR'].every((c) => roleByCode[c]));
const permList = await req('GET', '/api/v1/rbac/permissions', admin);
const totalPerms = permList.json?.total ?? 0;
check(
  `ADMIN memegang semua izin (${totalPerms})`,
  roleByCode.ADMIN?.permission_count === totalPerms,
  `${roleByCode.ADMIN?.permission_count} vs ${totalPerms}`,
);
const matrix = await req('GET', '/api/v1/rbac/matrix', admin);
check('matriks berisi role x permission', (matrix.json?.granted?.length ?? 0) > 40);
check('matriks menyebut rbac.read milik AUDITOR', (matrix.json?.granted ?? []).some((g) => g.permission_code === 'rbac.read' && g.role_id === roleByCode.AUDITOR?.id));

console.log('\n4. Role baru: buat, ubah izin, hapus');
const created = await req('POST', '/api/v1/rbac/roles', admin, {
  code: 'QA_TEST',
  name: 'QA Sementara',
  description: 'Dibuat oleh smoke test',
  permissions: ['inventory.read', 'count.execute'],
});
check('buat role QA_TEST -> 201', created.status === 201);
const qaId = created.json?.id;
check('duplikat kode -> 409', (await req('POST', '/api/v1/rbac/roles', admin, { code: 'QA_TEST', name: 'Duplikat' })).status === 409);
const badPerm = await req('POST', '/api/v1/rbac/roles', admin, { code: 'QA_BAD', name: 'Izin Salah', permissions: ['tidak.ada'] });
check('permission tidak dikenal -> 400', badPerm.status === 400, `${badPerm.status} ${JSON.stringify(badPerm.json)}`);
check('body tidak valid -> 400 (bukan 500)', (await req('POST', '/api/v1/rbac/roles', admin, { code: 'x', name: 'X' })).status === 400);

const patched = await req('PUT', `/api/v1/rbac/roles/${qaId}`, admin, { permissions: ['inventory.read'] });
check('ganti izin role -> 1 izin', patched.json?.permissions === 1, JSON.stringify(patched.json));
check('role ADMIN dilindungi -> 409', (await req('PUT', `/api/v1/rbac/roles/${roleByCode.ADMIN.id}`, admin, { permissions: [] })).status === 409);

console.log('\n5. Penugasan role mengubah hak akses nyata');
const users = await req('GET', '/api/v1/rbac/users', admin);
const pickerUser = (users.json?.data ?? []).find((u) => u.email === 'picker@gudangos.local');
check('picker terdaftar', Boolean(pickerUser));
const originalAssignments = pickerUser.assignments.map((a) => ({ role_id: a.role_id, site_id: a.site_id }));

const onlyQa = await req('PUT', `/api/v1/rbac/users/${pickerUser.id}/roles`, admin, {
  assignments: [{ role_id: qaId }],
});
check('ganti role picker -> QA_TEST', onlyQa.status === 200, JSON.stringify(onlyQa.json));
check('hapus role yang masih dipakai -> 409', (await req('DELETE', `/api/v1/rbac/roles/${qaId}`, admin)).status === 409);
const afterSwitch = await req('GET', '/api/v1/rbac/me', picker);
check('picker sekarang hanya inventory.read', (afterSwitch.json?.permissions ?? []).join(',') === 'inventory.read');
check('picker tetap bisa baca stok -> 200', (await req('GET', '/api/v1/inventory/available', picker)).status === 200);
const taskList = await req('GET', '/api/v1/tasks?status=OPEN&limit=1', admin);
const anyTask = taskList.json?.data?.[0];
if (anyTask) {
  const claim = await req('POST', `/api/v1/tasks/${anyTask.id}/claim`, picker);
  check('picker kehilangan task.execute -> 403', claim.status === 403, String(claim.status));
} else {
  check('tidak ada task untuk uji claim (dilewati)', true);
}

console.log('\n6. Batas per gudang (site scoping)');
const sites = await req('GET', '/api/v1/sites', admin);
const siteJkt = (sites.json?.data ?? []).find((s) => s.code === 'WH-JKT');
const siteBdg = (sites.json?.data ?? []).find((s) => s.code === 'WH2');
check('dua gudang tersedia', Boolean(siteJkt) && Boolean(siteBdg));

await req('PUT', `/api/v1/rbac/users/${pickerUser.id}/roles`, admin, {
  assignments: [
    { role_id: roleByCode.PICKER.id, site_id: siteBdg.id },
    { role_id: roleByCode.RECEIVER.id, site_id: siteBdg.id },
  ],
});
const meScoped = await req('GET', '/api/v1/rbac/me', picker);
check('scope picker hanya WH2', meScoped.json?.global_scope === false && meScoped.json?.sites?.length === 1);
const crossJkt = await req('GET', `/api/v1/inventory/available?site_id=${siteJkt.id}`, picker);
check('lintas gudang ditolak -> 403', crossJkt.status === 403, `${crossJkt.status} ${JSON.stringify(crossJkt.json)}`);
check('kode error site_forbidden', crossJkt.json?.error?.code === 'site_forbidden' || crossJkt.json?.code === 'site_forbidden', JSON.stringify(crossJkt.json));
const ownBdg = await req('GET', `/api/v1/inventory/available?site_id=${siteBdg.id}`, picker);
check('gudang sendiri -> 200', ownBdg.status === 200, String(ownBdg.status));
const crossOrder = await req('POST', '/api/v1/orders', picker, { site_id: siteJkt.id, lines: [] });
check('buat order di gudang lain -> 403', crossOrder.status === 403, `${crossOrder.status} ${JSON.stringify(crossOrder.json)}`);

console.log('\n7. Pengamanan diri & kebersihan');
check(
  'admin tidak bisa mencabut user.manage dirinya -> 409',
  (await req('PUT', `/api/v1/rbac/users/${adminMe.json.user_id}/roles`, admin, { assignments: [{ role_id: qaId }] })).status === 409,
);

// kembalikan penugasan asli picker, lalu bersihkan role uji
await req('PUT', `/api/v1/rbac/users/${pickerUser.id}/roles`, admin, { assignments: originalAssignments });
const restored = await req('GET', '/api/v1/rbac/me', picker);
check('picker kembali ke peran semula', (restored.json?.roles ?? []).some((r) => r.role_code === 'PICKER') && restored.json?.global_scope === true);
check('hapus role uji -> 200', (await req('DELETE', `/api/v1/rbac/roles/${qaId}`, admin)).status === 200);
check('hapus ulang -> 404', (await req('DELETE', `/api/v1/rbac/roles/${qaId}`, admin)).status === 404);
check('role sistem tidak bisa dihapus -> 409', (await req('DELETE', `/api/v1/rbac/roles/${roleByCode.PICKER.id}`, admin)).status === 409);

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
