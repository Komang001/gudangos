#!/usr/bin/env node
/**
 * Smoke test akun reviewer (read-only):
 *   1. bisa login dan membaca data (barang, stok, valuasi, audit)
 *   2. perannya AUDITOR dan tidak punya izin tulis apa pun
 *   3. semua percobaan menulis ditolak 403 oleh **server** (bukan hanya disembunyikan UI)
 *
 * Akun dibuat sendiri oleh skrip ini kalau belum ada, supaya bisa jalan di database kosong
 * (CI) tanpa bergantung pada seed-demo.
 *
 *   API_BASE=http://127.0.0.1:8090 DATABASE_URL=postgres://... node apps/api/scripts/smoke-reviewer.mjs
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
    console.log(`  FAIL ${label} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
  }
}

async function req(method, path, token, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const teks = await res.text();
  let json = {};
  try {
    json = teks ? JSON.parse(teks) : {};
  } catch {
    json = { raw: teks };
  }
  return { status: res.status, json };
}

const pool = new pg.Pool({ connectionString: DB });
const admin = (await req('POST', '/api/v1/auth/login', null, {
  email: 'admin@gudangos.local',
  password: 'Admin#12345',
})).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data ?? [];
const site = sites.find((s) => s.code === 'WH-JKT') ?? sites[0];
check('ada gudang untuk diuji', Boolean(site), sites.map((s) => s.code));

// ---------------------------------------------- pastikan akun reviewer ada ----
const REVIEWER = { email: 'reviewer@gudangos.local', password: 'Lihat#2026Gudang', full_name: 'Reviewer (hanya lihat)' };
const roleAuditor = (await pool.query(
  `select id from role where tenant_id = (select tenant_id from site where id = $1) and code = 'AUDITOR'`,
  [site.id],
)).rows[0];
check('peran AUDITOR ada di database', Boolean(roleAuditor), roleAuditor);

if (roleAuditor) {
  const ada = (await pool.query(`select 1 from app_user where lower(email) = lower($1)`, [REVIEWER.email])).rows[0];
  if (!ada) {
    const buat = await req('POST', '/api/v1/users', admin, {
      email: REVIEWER.email,
      full_name: REVIEWER.full_name,
      password: REVIEWER.password,
      assignments: [{ role_id: roleAuditor.id }],
    });
    check('akun reviewer dibuat bila belum ada', buat.status === 201, buat.json);
  } else {
    console.log('  (akun reviewer sudah ada)');
  }
}

// ------------------------------------------------------------- login --------
const login = await req('POST', '/api/v1/auth/login', null, {
  email: REVIEWER.email,
  password: REVIEWER.password,
});
check('reviewer bisa login', login.status === 200 && Boolean(login.json.token), login.json);
const token = login.json.token;

// -------------------------------------------------------- profil & izin -----
const me = await req('GET', '/api/v1/me', token);
// /me tidak mengembalikan daftar peran; peran dibaca dari database (sumber kebenaran RBAC)
const peran = (await pool.query(
  `select r.code from user_role ur join role r on r.id = ur.role_id
    join app_user u on u.id = ur.user_id
   where lower(u.email) = lower($1)`,
  [REVIEWER.email],
)).rows.map((r) => r.code);
check('peran reviewer = AUDITOR', peran.includes('AUDITOR'), peran);

const izin = new Set(me.json.permissions ?? []);
const izinTulis = ['item.write', 'user.manage', 'inventory.adjust.approve', 'order.write', 'task.execute', 'receipt.confirm'];
const bocor = izinTulis.filter((p) => izin.has(p));
check('tidak punya izin menulis apa pun', bocor.length === 0, bocor);
check('punya izin membaca (inventory.read)', izin.has('inventory.read'), [...izin]);

// --------------------------------------------------------------- membaca ----
const items = await req('GET', '/api/v1/items?limit=5', token);
check('bisa membaca master barang', items.status === 200 && (items.json.data ?? []).length > 0, items.status);

const stok = await req('GET', `/api/v1/inventory/available?site_id=${site.id}`, token);
check('bisa membaca stok', stok.status === 200, stok.status);

const nilai = await req('GET', `/api/v1/reports/valuation?site_id=${site.id}`, token);
check('bisa membaca laporan nilai persediaan', nilai.status === 200, nilai.status);

const audit = await req('GET', '/api/v1/audit?limit=5', token);
check('bisa membaca jejak audit', audit.status === 200, audit.status);

// --------------------------------------------------------- menulis (403) ----
const tulisZona = await req('POST', '/api/v1/zones', token, {
  site_id: site.id, code: 'HACK-1', name: 'tidak boleh', purpose: 'STORAGE',
});
check('membuat zona ditolak 403', tulisZona.status === 403, tulisZona.status);

const imporBarang = await req('POST', '/api/v1/import/items?dry_run=true', token, 'sku,name,base_uom\nX,Y,PCS', {
  'content-type': 'text/csv',
});
check('impor barang ditolak 403', imporBarang.status === 403, imporBarang.status);

const sesuaikan = await req('POST', '/api/v1/adjustments', token, {
  site_id: site.id, reason_code: 'SELISIH_HITUNG', lines: [],
});
check('mengajukan penyesuaian ditolak 403', sesuaikan.status === 403, sesuaikan.status);

const buatUser = await req('POST', '/api/v1/users', token, {
  email: `x${Date.now()}@contoh.id`, full_name: 'x', password: 'Rahasia#12345', assignments: [],
});
check('membuat pengguna ditolak 403', buatUser.status === 403, buatUser.status);

const kirim = await req('POST', '/api/v1/shipments', token, { site_id: site.id, order_ids: [] });
check('membuat pengiriman ditolak 403', kirim.status === 403, kirim.status);

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
