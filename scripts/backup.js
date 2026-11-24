#!/usr/bin/env node
/**
 * Backup database GudangOS + uji restore.
 *
 * Kenapa ada: data gudang (stok + nilai + jejak audit) hanya hidup di satu laptop.
 * Tanpa backup, satu disk rusak = semuanya hilang. Tanpa UJI restore, "backup"
 * hanyalah file yang belum terbukti bisa dipakai.
 *
 * Pakai:
 *   node scripts/backup.js                 -> dump + verifikasi isi + retensi
 *   node scripts/backup.js --verify        -> tambah uji restore ke database sementara
 *   node scripts/backup.js --keep-days 30  -> ubah retensi harian
 *
 * Keluaran: .local/backup/gudangos-YYYYMMDD-HHmm.dump (+ baris ringkas di .local/logs/backup.log)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, '.local', 'pgsql', 'bin');
const backupDir = path.join(root, '.local', 'backup');
const logFile = path.join(root, '.local', 'logs', 'backup.log');

const DB_URL = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';
const url = new URL(DB_URL);
const HOST = url.hostname;
const PORT = url.port || '5432';
const DB = url.pathname.replace(/^\//, '');
const USER = decodeURIComponent(url.username || 'postgres');
const PASSWORD = decodeURIComponent(url.password || 'postgres');

const args = process.argv.slice(2);
const wantVerify = args.includes('--verify');
const keepDaysIdx = args.indexOf('--keep-days');
const keepDays = keepDaysIdx >= 0 ? Number(args[keepDaysIdx + 1]) : 14;
const heartbeatFile = path.join(root, '.local', 'backup', 'last-success.json');

const env = { ...process.env, PGPASSWORD: PASSWORD };
const exe = (name) => path.join(bin, `${name}.exe`);

function run(name, argv, opts = {}) {
  return execFileSync(exe(name), argv, { env, encoding: 'utf8', stdio: opts.stdio ?? 'pipe' });
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function log(line) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
}

function fail(message) {
  log(`GAGAL ${message}`);
  console.error(`[backup] GAGAL: ${message}`);
  process.exit(1);
}

/** Retensi: simpan semua dari N hari terakhir + satu per minggu selama 8 minggu. */
function prune() {
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.startsWith('gudangos-') && f.endsWith('.dump'))
    .map((f) => ({ f, t: fs.statSync(path.join(backupDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);

  const cutoff = Date.now() - keepDays * 86_400_000;
  const weekKeep = new Map();
  const drop = [];

  for (const file of files) {
    if (file.t >= cutoff) continue; // masih dalam masa harian
    const week = Math.floor((Date.now() - file.t) / (7 * 86_400_000));
    if (week < 8 && !weekKeep.has(week)) {
      weekKeep.set(week, file.f);
      continue;
    }
    drop.push(file.f);
  }

  for (const f of drop) fs.unlinkSync(path.join(backupDir, f));
  return { kept: files.length - drop.length, deleted: drop.length };
}

// ---------------------------------------------------------------------------
fs.mkdirSync(backupDir, { recursive: true });
const started = Date.now();
const file = path.join(backupDir, `gudangos-${stamp()}.dump`);

// 1. dump
try {
  run('pg_dump', ['-h', HOST, '-p', PORT, '-U', USER, '-d', DB, '-Fc', '-f', file]);
} catch (err) {
  fail(`pg_dump: ${(err.stderr || err.message || '').toString().slice(0, 300)}`);
}

const sizeBytes = fs.statSync(file).size;
if (sizeBytes < 20_000) fail(`berkas terlalu kecil (${sizeBytes} byte) — dump dicurigai tidak lengkap`);

// 2. verifikasi isi dump (tanpa restore): jumlah tabel berisi data
let tableData = 0;
try {
  const list = run('pg_restore', ['--list', file]);
  tableData = (list.match(/TABLE DATA/g) ?? []).length;
} catch (err) {
  fail(`pg_restore --list: ${(err.stderr || err.message || '').slice(0, 300)}`);
}
if (tableData < 20) fail(`hanya ${tableData} tabel berisi data — dump tidak wajar`);

// 3. sanity: jumlah baris ledger di produksi (pembanding saat restore)
const prodLedger = Number(
  run('psql', ['-h', HOST, '-p', PORT, '-U', USER, '-d', DB, '-t', '-A', '-c', 'select count(*) from stock_ledger']).trim(),
);

// 4. uji restore (opsional tetapi wajib sebulan sekali)
let verify = null;
if (wantVerify) {
  const tmpDb = 'gudangos_verify';
  try {
    try {
      run('dropdb', ['-h', HOST, '-p', PORT, '-U', USER, '--if-exists', tmpDb]);
    } catch {
      /* biarkan */
    }
    run('createdb', ['-h', HOST, '-p', PORT, '-U', USER, tmpDb]);
    run('pg_restore', ['-h', HOST, '-p', PORT, '-U', USER, '-d', tmpDb, '--no-owner', file]);
    const restored = Number(
      run('psql', ['-h', HOST, '-p', PORT, '-U', USER, '-d', tmpDb, '-t', '-A', '-c', 'select count(*) from stock_ledger']).trim(),
    );
    if (restored !== prodLedger) {
      throw new Error(`jumlah ledger hasil restore (${restored}) != produksi (${prodLedger})`);
    }
    verify = { db: tmpDb, ledger: restored, cocok: true };
  } catch (err) {
    log(`GAGAL verify: ${(err.message || '').slice(0, 300)}`);
    console.error(`[backup] GAGAL uji restore: ${(err.message || '').slice(0, 300)}`);
    process.exit(1);
  } finally {
    try {
      run('dropdb', ['-h', HOST, '-p', PORT, '-U', USER, '--if-exists', tmpDb]);
    } catch {
      /* biarkan */
    }
  }
}

// 5. retensi
const pruned = prune();

const summary = {
  waktu: new Date().toISOString(),
  berkas: path.basename(file),
  ukuran_kb: Math.round(sizeBytes / 1024),
  tabel_berisi_data: tableData,
  baris_ledger: prodLedger,
  durasi_ms: Date.now() - started,
  verify,
  retensi: pruned,
};

fs.writeFileSync(heartbeatFile, JSON.stringify(summary, null, 2));
log(`OK ${summary.berkas} ${summary.ukuran_kb}KB tabel=${tableData} ledger=${prodLedger} verify=${verify ? 'ya' : 'tidak'} hapus=${pruned.deleted}`);
console.log(`[backup] OK ${summary.berkas} — ${summary.ukuran_kb} KB, ${tableData} tabel, ledger ${prodLedger}, ${summary.durasi_ms} ms${verify ? `, restore terverifikasi (${verify.ledger} baris)` : ''}`);
