#!/usr/bin/env node
/**
 * Smoke test manajemen pengguna:
 * buat akun, atur peran & lingkup gudang, nonaktifkan, reset password, ganti password sendiri.
 *
 *   node apps/api/scripts/smoke-users.mjs
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';
const PREFIX = 'uji.';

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
    /* kosongkan */
  }
  return { status: res.status, json };
}

async function login(email, password) {
  const r = await req('POST', '/api/v1/auth/login', null, { email, password });
  return r;
}

const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const supervisor = (await login('supervisor@gudangos.local', 'Super#12345')).json.token;

// Sisa akun uji dari percobaan sebelumnya dibersihkan supaya hasil tes deterministik.
const cleanupPool = new pg.Pool({ connectionString: DB });
await cleanupPool.query(`delete from user_role where user_id in (select id from app_user where email like $1)`, [`${PREFIX}%`]);
await cleanupPool.query(`delete from app_user where email like $1`, [`${PREFIX}%`]);
await cleanupPool.end();

const roles = (await req('GET', '/api/v1/rbac/roles', admin)).json.data;
const roleByCode = Object.fromEntries(roles.map((r) => [r.code, r]));
const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const siteBdg = sites.find((s) => s.code === 'WH2');
const siteJkt = sites.find((s) => s.code === 'WH-JKT');

const email = `${PREFIX}operator@gudangos.local`;
const pass1 = 'Gudang#2026';

console.log('\n1. Membuat pengguna baru');
const created = await req('POST', '/api/v1/users', admin, {
  email,
  full_name: 'Operator Uji',
  password: pass1,
  must_change_password: true,
  assignments: [{ role_id: roleByCode.PICKER.id, site_id: siteBdg.id }],
});
check('buat pengguna -> 201', created.status === 201, `${created.status} ${JSON.stringify(created.json)}`);
const userId = created.json?.id;

check(
  'email duplikat (huruf besar/kecil) -> 409',
  (await req('POST', '/api/v1/users', admin, { email: email.toUpperCase(), full_name: 'Duplikat', password: pass1 })).status === 409,
);
check(
  'password terlalu pendek -> 400',
  (await req('POST', '/api/v1/users', admin, { email: `${PREFIX}lemah@gudangos.local`, full_name: 'Lemah', password: 'pendek' })).status === 400,
);
const emailPart = await req('POST', '/api/v1/users', admin, {
  email: `${PREFIX}bocor@gudangos.local`,
  full_name: 'Bocor',
  password: 'bocor123456',
});
check('password memuat bagian email -> 400', emailPart.status === 400, `${emailPart.status} ${JSON.stringify(emailPart.json)}`);
check(
  'role tidak dikenal -> 400',
  (await req('POST', '/api/v1/users', admin, {
    email: `${PREFIX}norole@gudangos.local`, full_name: 'Tanpa Role', password: pass1,
    assignments: [{ role_id: '99999999-9999-9999-9999-999999999999' }],
  })).status === 400,
);
check('supervisor tidak boleh membuat pengguna -> 403', (await req('POST', '/api/v1/users', supervisor, {
  email: `${PREFIX}nakal@gudangos.local`, full_name: 'Nakal', password: pass1,
})).status === 403);

console.log('\n2. Pengguna baru langsung bisa login dan punya izin sesuai perannya');
const firstLogin = await login(email, pass1);
check('login pengguna baru -> 200', firstLogin.status === 200, JSON.stringify(firstLogin.json));
check('ditandai wajib ganti password', firstLogin.json?.must_change_password === true);
const opToken = firstLogin.json?.token;
const me = await req('GET', '/api/v1/rbac/me', opToken);
check('punya izin task.execute', me.json?.permissions?.includes('task.execute'));
check('tidak punya inventory.adjust.approve', !me.json?.permissions?.includes('inventory.adjust.approve'));
check('lingkup hanya WH2', me.json?.global_scope === false && me.json?.sites?.length === 1, JSON.stringify(me.json?.sites));
check(
  'akses ke gudang lain ditolak -> 403',
  (await req('GET', `/api/v1/inventory/available?site_id=${siteJkt.id}`, opToken)).status === 403,
);
check('picker tidak boleh melihat daftar pengguna -> 403', (await req('GET', '/api/v1/users', opToken)).status === 403);

console.log('\n3. Menonaktifkan & mengaktifkan akun');
check('nonaktifkan -> 200', (await req('PUT', `/api/v1/users/${userId}`, admin, { status: 'SUSPENDED' })).status === 200);
const blocked = await login(email, pass1);
check('akun nonaktif tidak bisa login -> 403', blocked.status === 403, `${blocked.status} ${JSON.stringify(blocked.json)}`);
check('aktifkan lagi -> 200', (await req('PUT', `/api/v1/users/${userId}`, admin, { status: 'ACTIVE' })).status === 200);
check('bisa login lagi', (await login(email, pass1)).status === 200);
check(
  'admin terakhir tidak bisa dinonaktifkan -> 409',
  (await req('PUT', `/api/v1/users/${(await req('GET', '/api/v1/rbac/me', admin)).json.user_id}`, admin, { status: 'DISABLED' })).status === 409,
);

console.log('\n4. Reset password oleh admin');
const reset1 = await req('POST', `/api/v1/users/${userId}/password`, admin, { password: 'Baru#2026ku' });
check('reset password -> 200', reset1.status === 200, `${reset1.status} ${JSON.stringify(reset1.json)}`);
check('password lama ditolak -> 401', (await login(email, pass1)).status === 401);
const afterReset = await login(email, 'Baru#2026ku');
check('password baru diterima', afterReset.status === 200);
check('wajib ganti password setelah reset', afterReset.json?.must_change_password === true);
const weakReset = await req('POST', `/api/v1/users/${userId}/password`, admin, { password: 'abc' });
check('reset dengan password lemah -> 400', weakReset.status === 400, `${weakReset.status} ${JSON.stringify(weakReset.json)}`);

console.log('\n5. Ganti password sendiri');
const token2 = afterReset.json.token;
check(
  'password lama salah -> 403',
  (await req('POST', '/api/v1/me/password', token2, { current_password: 'salah#1234', new_password: 'Sendiri#2026' })).status === 403,
);
check(
  'ganti password sendiri -> 200',
  (await req('POST', '/api/v1/me/password', token2, { current_password: 'Baru#2026ku', new_password: 'Sendiri#2026' })).status === 200,
);
const finalLogin = await login(email, 'Sendiri#2026');
check('login dengan password baru', finalLogin.status === 200);
check('tanda wajib ganti password hilang', finalLogin.json?.must_change_password === false);

console.log('\n6. Semua perubahan tercatat di audit_log');
const pool = new pg.Pool({ connectionString: DB });
const audit = await pool.query(
  `select action from audit_log where entity_id = $1::text order by created_at`,
  [userId],
);
const actions = audit.rows.map((r) => r.action);
console.log(`  (${actions.length} baris audit untuk akun ini: ${actions.join(', ') || '-'})`);
check('tercatat user.create', actions.includes('user.create'), actions.join(','));
check('tercatat user.update', actions.includes('user.update'));
check('tercatat user.password_reset', actions.includes('user.password_reset'));
check('tercatat user.password_change', actions.includes('user.password_change'));
check('tercatat auth.login', actions.includes('auth.login'));

// bersihkan data uji (akun uji tidak ditinggal di database).
// audit_log TIDAK dihapus: tabelnya append-only dan itu memang perilaku yang diinginkan.
await pool.query(`delete from user_role where user_id in (select id from app_user where email like $1)`, [`${PREFIX}%`]);
const removed = await pool.query(`delete from app_user where email like $1`, [`${PREFIX}%`]);
console.log(`  bersih: ${removed.rowCount} akun uji dihapus (jejak audit tetap disimpan)`);
await pool.end();

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
