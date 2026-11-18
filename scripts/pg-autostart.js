#!/usr/bin/env node
/**
 * Launcher autostart PostgreSQL portable GudangOS.
 *
 * Dipanggil saat logon (registry HKCU\...\Run) atau manual kapan pun.
 * - Idempoten: kalau port sudah melayani koneksi, langsung keluar.
 * - Men-spawn postgres.exe dengan detached + windowsHide, jadi tidak ada jendela
 *   dan proses tetap hidup setelah launcher ini selesai.
 * - Log ditulis oleh PostgreSQL sendiri (logging_collector) ke .local/pgdata/log/.
 *
 * Pakai: node scripts/pg-autostart.js [--force]
 */
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PGBIN = path.join(root, '.local', 'pgsql', 'bin', 'postgres.exe');
const PGDATA = path.join(root, '.local', 'pgdata');
const PORT = 55432;
const LOGDIR = path.join(root, '.local', 'logs');

function portOpen(timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: PORT });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

const ok = (msg) => console.log(`[pg-autostart] ${msg}`);

fs.mkdirSync(LOGDIR, { recursive: true });

if (!fs.existsSync(PGBIN)) {
  console.error(`[pg-autostart] postgres.exe tidak ditemukan: ${PGBIN}`);
  process.exit(1);
}
if (!fs.existsSync(path.join(PGDATA, 'PG_VERSION'))) {
  console.error(`[pg-autostart] data directory tidak valid: ${PGDATA}`);
  process.exit(1);
}

if (!process.argv.includes('--force') && (await portOpen())) {
  ok(`sudah jalan di 127.0.0.1:${PORT} — tidak ada aksi`);
  process.exit(0);
}

// Start lewat PowerShell: Start-Process -WindowStyle Hidden memberi postmaster console
// TERSEMBUNYI. Kalau postgres di-spawn tanpa console, setiap backend (tiap koneksi
// DBeaver/API) mengalokasikan console window sendiri -> jendela hitam bermunculan.
const res = spawnSync(
  'powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'pg-start.ps1')],
  { encoding: 'utf8', windowsHide: true },
);

const out = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
if (out) {
  ok(out.split(/\r?\n/).filter(Boolean).join(' | '));
}
process.exit(res.status ?? 0);
