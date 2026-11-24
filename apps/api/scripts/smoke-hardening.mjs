#!/usr/bin/env node
/**
 * Smoke test pengerasan operasional:
 *   1. Login dibatasi: 5 kegagalan per email, percobaan ke-6 ditolak 429
 *   2. Jejak audit bisa dibaca (dan hanya oleh yang berizin)
 *   3. Ekspor CSV berisi data nyata, bukan header kosong
 *   4. Backup lewat API benar-benar menghasilkan berkas yang bisa dibaca ulang
 *   5. Status operasional menjawab "kapan terakhir aman?"
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-hardening.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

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

async function req(method, path, token, body, raw = false) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) {
    const text = await res.text();
    return { status: res.status, text, type: res.headers.get('content-type') ?? '' };
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });
const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const picker = (await login('picker@gudangos.local', 'Picker#12345')).json.token;
const pool = new pg.Pool({ connectionString: DB });
const stamp = Date.now().toString(36).toLowerCase();

// ===========================================================================
console.log('1. Pembatasan percobaan login');
const victim = `uji-throttle-${stamp}@example.com`;
let lastStatus = 0;
let lastCode = '';
for (let i = 1; i <= 5; i += 1) {
  const r = await login(victim, 'password-salah');
  lastStatus = r.status;
  lastCode = r.json?.error?.code ?? '';
}
check('5 percobaan gagal dijawab 401 (bukan 429)', lastStatus === 401 && lastCode === 'invalid_credentials', { lastStatus, lastCode });

const sixth = await login(victim, 'password-salah');
check('percobaan ke-6 ditolak 429 too_many_attempts', sixth.status === 429 && sixth.json?.error?.code === 'too_many_attempts', sixth.json);

const blocked = await pool.query(
  `select count(*)::int as n from login_attempt where lower(email) = lower($1) and reason = 'throttled'`,
  [victim],
);
check('percobaan yang diblokir tercatat di database', blocked.rows[0].n >= 1, blocked.rows[0]);

const masihBisa = await login('admin@gudangos.local', 'Admin#12345');
check('akun lain tidak ikut terkunci', masihBisa.status === 200, masihBisa.json);

// ===========================================================================
console.log('\n2. Jejak audit bisa dibaca');
const audit = await req('GET', '/api/v1/audit?days=30&limit=10', admin);
check('admin melihat jejak audit', audit.status === 200 && (audit.json.data ?? []).length > 0, audit.status);
check('total baris dilaporkan', Number(audit.json.total) > 0, audit.json.total);

const filtered = await req('GET', '/api/v1/audit?days=30&action=auth.login&limit=5', admin);
check('filter aksi bekerja', filtered.status === 200 && (filtered.json.data ?? []).every((r) => r.action === 'auth.login'), filtered.json.data?.[0]);

const facets = await req('GET', '/api/v1/audit/facets', admin);
check('facet aksi & entitas tersedia', (facets.json.actions ?? []).length > 0 && (facets.json.entities ?? []).length > 0, facets.json);

const pickerAudit = await req('GET', '/api/v1/audit?limit=1', picker);
check('picker ditolak 403 (audit.read bukan untuk operator)', pickerAudit.status === 403, pickerAudit.json);

// ===========================================================================
console.log('\n3. Ekspor CSV berisi data');
for (const [type, minRows] of [
  ['stock', 1],
  ['valuation', 1],
  ['ledger', 1],
  ['orders', 1],
]) {
  const res = await req('GET', `/api/v1/reports/export?type=${type}`, admin, null, true);
  const lines = res.text.split('\r\n').filter(Boolean);
  check(
    `ekspor ${type}: CSV dengan ${lines.length - 1} baris data`,
    res.status === 200 && res.type.includes('text/csv') && lines.length > minRows,
    { status: res.status, tipe: res.type, baris: lines.length },
  );
  if (type === 'stock') {
    check('header CSV benar (pakai titik koma)', lines[0].includes('sku;nama;bin;gudang'), lines[0]?.slice(0, 80));
  }
}

const auditCsv = await req('GET', '/api/v1/reports/export?type=audit&days=7', admin, null, true);
check('ekspor jejak audit tersedia', auditCsv.status === 200 && auditCsv.text.split('\r\n').length > 1, auditCsv.status);
const pickerCsv = await req('GET', '/api/v1/reports/export?type=audit', picker, null, true);
check('ekspor audit ditolak untuk picker (403)', pickerCsv.status === 403, pickerCsv.status);

// ===========================================================================
console.log('\n4. Backup lewat API');
const backup = await req('POST', '/api/v1/admin/backups', admin, {});
check('backup berhasil dibuat', backup.status === 201 && backup.json?.ok === true, backup.json);
check('berkas backup benar-benar ada di disk', Boolean(backup.json?.file && fs.existsSync(backup.json.file)), backup.json?.file);
if (backup.json?.file) {
  const size = fs.statSync(backup.json.file).size;
  check('ukuran berkas > 50 KB', size > 50_000, size);
  check('nama berkas berpola gudangos-YYYYMMDD-HHmm.dump', /gudangos-\d{8}-\d{4}\.dump$/.test(path.basename(backup.json.file)), path.basename(backup.json.file));
}
check('isi dump diverifikasi (tabel berisi data >= 10)', backup.json?.tables >= 10, backup.json?.tables);

const row = await pool.query(`select ok, size_bytes, detail from backup_run where id = $1`, [backup.json.id]);
check('catatan backup tersimpan di database', row.rows[0]?.ok === true && Number(row.rows[0].size_bytes) > 0, row.rows[0]);

const list = await req('GET', '/api/v1/admin/backups?limit=5', admin);
check('daftar backup bisa dilihat', (list.json.data ?? []).length > 0, list.json);

// ===========================================================================
console.log('\n5. Status operasional');
const status = await req('GET', '/api/v1/admin/status', admin);
check('status menjawab kapan terakhir backup', status.status === 200 && Boolean(status.json.backup?.terakhir_sukses), status.json?.backup);
check('status backup AMAN setelah backup baru', status.json.backup.status === 'AMAN', status.json.backup.status);
check('uptime & ukuran database dilaporkan', status.json.uptime_detik > 0 && Boolean(status.json.database.size), status.json.database);

const pickerStatus = await req('GET', '/api/v1/admin/status', picker);
check('status operasional hanya untuk admin (403)', pickerStatus.status === 403, pickerStatus.status);

// pembersihan: baris percobaan login uji tidak perlu disimpan
await pool.query(`delete from login_attempt where lower(email) = lower($1)`, [victim]);
await pool.end();

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
