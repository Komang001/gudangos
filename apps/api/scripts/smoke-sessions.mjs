#!/usr/bin/env node
/**
 * Smoke test sesi & perangkat:
 *   - setiap login membuat sesi yang bisa dilihat & dicabut
 *   - token yang dicabut langsung mati (401), tanpa menunggu kedaluwarsa
 *   - satu perangkat hanya punya satu sesi aktif
 *   - admin bisa mencabut semua sesi seorang pengguna (kasus HP hilang)
 *   - logout mencabut sesi yang dipakai
 *
 *   node apps/api/scripts/smoke-sessions.mjs
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';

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
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* kosong */
  }
  return { status: res.status, json };
}

async function login(email, password, device, platform = 'DESKTOP') {
  return req('POST', '/api/v1/auth/login', null, { email, password, device_code: device, platform });
}

const pool = new pg.Pool({ connectionString: DB });

console.log('\n1. Login membuat sesi yang tercatat');
const adminA = await login('admin@gudangos.local', 'Admin#12345', 'TEST-DESK-A');
check('login perangkat A -> 200', adminA.status === 200, JSON.stringify(adminA.json).slice(0, 160));
check('respons memuat id sesi', Boolean(adminA.json?.session?.id));
const tokenA = adminA.json.token;

const adminB = await login('admin@gudangos.local', 'Admin#12345', 'TEST-DESK-B');
const tokenB = adminB.json.token;

const mine = await req('GET', '/api/v1/me/sessions', tokenA);
const sessions = mine.json?.data ?? [];
check('daftar sesi memuat 2 sesi aktif', sessions.filter((s) => s.active).length >= 2, String(sessions.length));
check('sesi saat ini ditandai current', sessions.filter((s) => s.current).length === 1);
check('perangkat tercatat', sessions.some((s) => s.device_code === 'TEST-DESK-A') && sessions.some((s) => s.device_code === 'TEST-DESK-B'));

console.log('\n2. Satu perangkat = satu sesi');
const adminA2 = await login('admin@gudangos.local', 'Admin#12345', 'TEST-DESK-A');
check('login ulang perangkat sama -> 200', adminA2.status === 200);
const afterRelogin = await req('GET', '/api/v1/me/sessions', adminA2.json.token);
const activeA = (afterRelogin.json?.data ?? []).filter((s) => s.active && s.device_code === 'TEST-DESK-A');
check('hanya 1 sesi aktif untuk perangkat A', activeA.length === 1, String(activeA.length));
check('token lama perangkat A mati -> 401', (await req('GET', '/api/v1/me', tokenA)).status === 401);
const tokenA2 = adminA2.json.token;

console.log('\n3. Cabut sesi lain');
const revokeB = await req('POST', '/api/v1/me/sessions/revoke', tokenA2, { session_id: adminB.json.session.id });
check('cabut sesi B -> 200', revokeB.status === 200, JSON.stringify(revokeB.json));
const bAfter = await req('GET', '/api/v1/me', tokenB);
check('token B langsung mati -> 401', bAfter.status === 401, String(bAfter.status));
check('kode error session_revoked', bAfter.json?.error?.code === 'session_revoked', JSON.stringify(bAfter.json));
check('token A masih hidup -> 200', (await req('GET', '/api/v1/me', tokenA2)).status === 200);

console.log('\n4. Cabut semua sesi lain (revoke-others)');
await login('admin@gudangos.local', 'Admin#12345', 'TEST-DESK-C');
const others = await req('POST', '/api/v1/me/sessions/revoke-others', tokenA2, {});
check('revoke-others -> 200', others.status === 200, JSON.stringify(others.json));
const left = await req('GET', '/api/v1/me/sessions', tokenA2);
check('sisanya hanya sesi ini', (left.json?.data ?? []).filter((s) => s.active).length === 1);

console.log('\n5. Admin mencabut sesi pengguna lain (HP hilang)');
const pickerLogin = await login('picker@gudangos.local', 'Picker#12345', 'PWA-HILANG', 'PWA');
check('picker login -> 200', pickerLogin.status === 200);
const pickerId = pickerLogin.json.user.id;
check('picker bisa akses -> 200', (await req('GET', '/api/v1/me', pickerLogin.json.token)).status === 200);

const pickerSessions = await req('GET', `/api/v1/users/${pickerId}/sessions`, tokenA2);
check('admin melihat sesi picker', pickerSessions.status === 200 && (pickerSessions.json?.data ?? []).length >= 1);

const killAll = await req('POST', `/api/v1/users/${pickerId}/sessions/revoke`, tokenA2, { reason: 'HP operator hilang' });
check('admin cabut semua sesi picker -> 200', killAll.status === 200 && killAll.json.revoked >= 1, JSON.stringify(killAll.json));
check('token picker langsung mati -> 401', (await req('GET', '/api/v1/me', pickerLogin.json.token)).status === 401);

console.log('\n6. Logout');
const adminC = await login('admin@gudangos.local', 'Admin#12345', 'TEST-DESK-LOGOUT');
const logout = await req('POST', '/api/v1/auth/logout', adminC.json.token);
check('logout -> 200', logout.status === 200, JSON.stringify(logout.json));
check('token setelah logout -> 401', (await req('GET', '/api/v1/me', adminC.json.token)).status === 401);

console.log('\n7. Audit & data tersimpan di database');
const audit = await pool.query(
  `select action, count(*)::int as n from audit_log
    where action in ('auth.login','auth.logout','session.revoke','session.revoke_others','session.revoke_user')
      and created_at > now() - interval '10 minutes'
    group by action`,
);
const byAction = Object.fromEntries(audit.rows.map((r) => [r.action, r.n]));
check('audit auth.login', (byAction['auth.login'] ?? 0) >= 3, JSON.stringify(byAction));
check('audit session.revoke', (byAction['session.revoke'] ?? 0) >= 1);
check('audit session.revoke_user', (byAction['session.revoke_user'] ?? 0) >= 1);

const dbRows = await pool.query(
  `select count(*)::int as total, count(*) filter (where revoked_at is not null)::int as revoked
     from user_session where device_code like 'TEST-DESK-%' or device_code = 'PWA-HILANG'`,
);
check('sesi uji tercatat di tabel user_session', dbRows.rows[0].total >= 5, JSON.stringify(dbRows.rows[0]));
check('sebagian sesi tercatat dicabut', dbRows.rows[0].revoked >= 2, JSON.stringify(dbRows.rows[0]));

// bersihkan sesi uji
await pool.query(`delete from user_session where device_code like 'TEST-%' or device_code = 'PWA-HILANG'`);
console.log('  bersih: sesi uji dihapus (baris audit tetap disimpan)');
await pool.end();

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
