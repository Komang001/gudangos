#!/usr/bin/env node
/**
 * Menambahkan koneksi "gudangos (local)" ke DBeaver tanpa menyentuh koneksi lain.
 *
 * - Membuat backup data-sources.json sebelum mengubah
 * - Idempoten: tidak menambah dua kali bila koneksi sudah ada
 * - Menolak jalan bila DBeaver sedang terbuka (DBeaver menimpa file saat exit)
 *
 * Pakai: node tools/dbeaver/install-dbeaver-connection.mjs [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';

const dryRun = process.argv.includes('--dry-run');

function findConfig() {
  const candidates = [
    path.join(process.env.APPDATA ?? '', 'DBeaverData', 'workspace6', 'General', '.dbeaver', 'data-sources.json'),
    path.join(process.env.LOCALAPPDATA ?? '', 'DBeaverData', 'workspace6', 'General', '.dbeaver', 'data-sources.json'),
    path.join(os.homedir(), '.local', 'share', 'DBeaverData', 'workspace6', 'General', '.dbeaver', 'data-sources.json'),
    path.join(os.homedir(), 'Library', 'DBeaverData', 'workspace6', 'General', '.dbeaver', 'data-sources.json'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) ?? null;
}

function dbeaverRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq dbeaver.exe" /FO CSV', { encoding: 'utf8' });
    return out.toLowerCase().includes('dbeaver.exe');
  } catch {
    return false;
  }
}

const configPath = findConfig();
if (!configPath) {
  console.error('Tidak menemukan data-sources.json DBeaver. Jalankan DBeaver sekali dulu, lalu ulangi.');
  process.exit(1);
}
console.log('config :', configPath);

if (!dryRun && dbeaverRunning()) {
  console.error('DBeaver sedang terbuka. Tutup DBeaver dulu (DBeaver menimpa file ini saat keluar), lalu ulangi.');
  process.exit(1);
}

const raw = fs.readFileSync(configPath, 'utf8');
let data;
try {
  data = JSON.parse(raw);
} catch (err) {
  console.error('data-sources.json tidak bisa dibaca sebagai JSON, dibatalkan:', err.message);
  process.exit(1);
}
data.connections ??= {};

const already = Object.entries(data.connections).find(
  ([, c]) => c?.configuration?.database === 'gudangos' && String(c?.configuration?.port) === '55432',
);
if (already) {
  console.log(`Koneksi gudangos sudah ada (id: ${already[0]}). Tidak ada perubahan.`);
  process.exit(0);
}

const spec = JSON.parse(
  fs.readFileSync(new URL('./gudangos-connection.json', import.meta.url), 'utf8'),
).connection;

const id = `postgres-jdbc-${Date.now().toString(16)}-${crypto.randomBytes(8).toString('hex')}`;
const entry = { ...spec, id };

if (dryRun) {
  console.log('DRY RUN — entri yang akan ditambahkan:');
  console.log(JSON.stringify({ [id]: entry }, null, 2));
  process.exit(0);
}

const backup = `${configPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
fs.copyFileSync(configPath, backup);
console.log('backup :', backup);

data.connections[id] = entry;
fs.writeFileSync(configPath, `${JSON.stringify(data, null, '\t')}\n`, 'utf8');

// Verifikasi tulis: file harus valid JSON dan entri benar-benar ada.
const check = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const ok = Boolean(check.connections[id]);
const others = Object.keys(check.connections).length;
console.log(`entri  : ${id}`);
console.log(`status : ${ok ? 'TERPASANG' : 'GAGAL'}; total koneksi sekarang ${others} (${others - 1} lama + 1 baru)`);
if (!ok) process.exit(1);

console.log(`
Langkah berikutnya:
  1. Buka DBeaver -> panel Database Navigator -> akan ada "gudangos (local)".
  2. Klik dua kali untuk connect. Bila diminta kredensial: user "postgres", password kosong (mode dev).
  3. Pastikan PostgreSQL lokal jalan lebih dulu:  bash scripts/db-up.sh

Membatalkan perubahan: salin kembali file backup di atas ke data-sources.json (DBeaver harus tertutup).
`);
