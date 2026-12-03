#!/usr/bin/env node
/**
 * Launcher API GudangOS — detached, tanpa jendela, log ke file.
 *
 * Kenapa ada: menjalankan `node src/server.ts` dari sesi terminal membuat console
 * window menumpuk setiap restart. Skrip ini men-spawn proses API yang berdiri sendiri
 * (tidak terikat sesi mana pun) dan menulis log ke .local/logs/api.log.
 *
 * Pakai:
 *   node scripts/api-autostart.js            -> start kalau belum jalan
 *   node scripts/api-autostart.js --restart  -> matikan lalu start
 *   node scripts/api-autostart.js --stop     -> matikan
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(root, 'apps', 'api');
const logFile = path.join(root, '.local', 'logs', 'api.log');
const PORT = Number(process.env.PORT ?? 8080);

const args = process.argv.slice(2);
const ok = (m) => console.log(`[api] ${m}`);

/**
 * Biner node yang dipakai untuk API.
 *
 * Bisa diarahkan lewat `API_NODE` di apps/api/.env. Perlu karena Windows Firewall
 * mengizinkan/memblokir **per berkas program**: kalau aturan "izinkan masuk" hanya ada
 * untuk biner node tertentu (mis. milik aplikasi lain), menjalankan API dengan biner itu
 * membuat HP di jaringan yang sama bisa menyambung tanpa hak admin.
 */
function nodeBinary() {
  if (process.env.API_NODE) return process.env.API_NODE;
  try {
    const envFile = fs.readFileSync(path.join(apiDir, '.env'), 'utf8');
    const baris = envFile.split(/\r?\n/).find((l) => l.startsWith('API_NODE='));
    if (baris) {
      const nilai = baris.slice('API_NODE='.length).trim().replace(/^["']|["']$/g, '');
      if (nilai && fs.existsSync(nilai)) return nilai;
      if (nilai) console.warn(`[api] API_NODE menunjuk berkas yang tidak ada: ${nilai} — memakai node bawaan`);
    }
  } catch {
    // .env belum ada: pakai node yang menjalankan skrip ini
  }
  return process.execPath;
}

function portOpen(timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: PORT });
    const done = (v) => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function pidOnPort() {
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8' });
    const line = out
      .split(/\r?\n/)
      .find((l) => l.includes(`127.0.0.1:${PORT}`) && l.includes('LISTENING'));
    return line ? Number(line.trim().split(/\s+/).pop()) : null;
  } catch {
    return null;
  }
}

async function stop() {
  const pid = pidOnPort();
  if (!pid) {
    ok(`tidak ada proses di port ${PORT}`);
    return;
  }
  try {
    execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
    ok(`proses ${pid} dihentikan`);
  } catch {
    ok(`gagal menghentikan ${pid}`);
  }
}

fs.mkdirSync(path.dirname(logFile), { recursive: true });

if (args.includes('--stop')) {
  await stop();
  process.exit(0);
}

if (args.includes('--restart')) {
  await stop();
  await new Promise((r) => setTimeout(r, 1200));
}

if (await portOpen()) {
  ok(`sudah jalan di http://127.0.0.1:${PORT}`);
  process.exit(0);
}

const out = fs.openSync(logFile, 'a');
const binNode = nodeBinary();
if (binNode !== process.execPath) ok(`memakai biner node: ${binNode}`);
const child = spawn(binNode, ['--env-file=.env', 'src/server.ts'], {
  cwd: apiDir,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', out, out],
  env: {
    ...process.env,
    // scrypt berjalan di thread pool (libuv). Bawaan 4 thread membuat login
    // saat shift mulai saling mengantre; 8 cukup untuk 30 operator.
    UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? '8',
  },
});
child.unref();

for (let i = 0; i < 40; i += 1) {
  await new Promise((r) => setTimeout(r, 500));
  if (await portOpen()) {
    ok(`API siap di http://127.0.0.1:${PORT} (pid ${child.pid})`);
    ok(`log: ${logFile}`);
    process.exit(0);
  }
}

console.error(`[api] gagal start dalam 20 detik. Cek ${logFile}`);
process.exit(1);
