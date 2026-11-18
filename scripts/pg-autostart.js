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
import { spawn } from 'node:child_process';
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

const child = spawn(
  PGBIN,
  [
    '-D', PGDATA,
    '-p', String(PORT),
    '-c', 'listen_addresses=127.0.0.1',
    '-c', 'logging_collector=on',
    '-c', 'log_directory=log',
    '-c', 'log_filename=postgres-%Y-%m-%d.log',
  ],
  {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    cwd: root,
  },
);

child.unref();

// Tunggu sampai port benar-benar siap, maksimal 30 detik.
for (let i = 0; i < 60; i += 1) {
  await new Promise((r) => setTimeout(r, 500));
  if (await portOpen()) {
    ok(`PostgreSQL siap di 127.0.0.1:${PORT} (pid ${child.pid})`);
    process.exit(0);
  }
}

console.error('[pg-autostart] gagal start dalam 30 detik. Cek log di .local/pgdata/log/');
process.exit(1);
