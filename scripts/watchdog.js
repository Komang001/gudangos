#!/usr/bin/env node
/**
 * Watchdog API GudangOS.
 *
 * Kenapa ada: 19 November API mati dan tidak ada yang tahu selama lima hari.
 * Dashboard tidak bisa dibuka, dan tidak ada satu pun pemberitahuan.
 *
 * Tugasnya cuma tiga:
 *   1. tanya /health tiap 5 menit
 *   2. kalau mati: nyalakan ulang lewat launcher, lalu cek sekali lagi
 *   3. kabari pemilik lewat Telegram (maksimal sekali per 30 menit)
 *
 * Pakai:
 *   node scripts/watchdog.js           -> jalan terus (dipakai autostart)
 *   node scripts/watchdog.js --once    -> satu kali periksa, untuk diuji manual
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateFile = path.join(root, '.local', 'watchdog-state.json');
const lockFile = path.join(root, '.local', 'watchdog.lock');
const logFile = path.join(root, '.local', 'logs', 'watchdog.log');
const launcher = path.join(root, 'scripts', 'api-autostart.js');

const ONCE = process.argv.includes('--once');
const INTERVAL_MS = Number(process.env.WATCHDOG_INTERVAL_SECONDS ?? 300) * 1000;
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

/** .env aplikasi: PORT, token alarm. Dibaca manual agar tidak butuh dependensi. */
function loadEnv() {
  const file = path.join(root, 'apps', 'api', '.env');
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const env = { ...loadEnv(), ...process.env };
const PORT = Number(env.PORT ?? 8080);
const BASE = `http://127.0.0.1:${PORT}`;

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, line + '\n');
  } catch {
    /* log tidak boleh membuat watchdog mati */
  }
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { lastAlertAt: 0, lastStatus: 'UNKNOWN' };
  }
}

function writeState(s) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
  } catch {
    /* abaikan */
  }
}

async function health() {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(`${BASE}/health`, { signal: ctl.signal });
    clearTimeout(t);
    const body = await res.json();
    return { ok: res.ok && body.status === 'ok', db: body.db ?? 'unknown', latency: body.latency_ms };
  } catch (err) {
    return { ok: false, db: 'unreachable', error: String(err).slice(0, 120) };
  }
}

async function alert(text) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.ALERT_CHAT_ID;
  const state = readState();
  if (!token || !chatId) {
    log('ALARM (telegram tidak dikonfigurasi): ' + text);
    return;
  }
  if (Date.now() - (state.lastAlertAt ?? 0) < ALERT_COOLDOWN_MS) {
    log('ALARM ditahan (cooldown 30 menit): ' + text);
    return;
  }
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `[GudangOS] ${text}`, disable_web_page_preview: true }),
    });
    writeState({ ...state, lastAlertAt: Date.now() });
    log('ALARM terkirim: ' + text);
  } catch (err) {
    log('ALARM gagal dikirim: ' + String(err).slice(0, 120));
  }
}

function restartApi() {
  try {
    const out = execFileSync(process.execPath, [launcher], {
      cwd: root,
      timeout: 60_000,
      windowsHide: true,
      encoding: 'utf8',
    });
    log('launcher: ' + out.trim().split('\n').slice(-1)[0]);
    return true;
  } catch (err) {
    log('launcher gagal: ' + String(err).slice(0, 200));
    return false;
  }
}

async function checkOnce() {
  const state = readState();
  let h = await health();

  if (!h.ok) {
    log(`API TIDAK SEHAT (db=${h.db}${h.error ? ', ' + h.error : ''}) — mencoba menyalakan ulang`);
    restartApi();
    await new Promise((r) => setTimeout(r, 8000));
    h = await health();
    if (h.ok) {
      log(`API pulih setelah restart (latensi ${h.latency} ms)`);
      await alert(`API sempat mati dan sudah dinyalakan ulang otomatis. Cek log: .local/logs/api.log`);
      writeState({ ...state, lastStatus: 'UP' });
      return true;
    }
    log('API masih mati setelah restart');
    await alert(`API MATI dan gagal dinyalakan ulang. Jalankan manual: node scripts/api-autostart.js`);
    writeState({ ...state, lastStatus: 'DOWN' });
    return false;
  }

  if (state.lastStatus === 'DOWN') {
    log('API kembali sehat');
    await alert('API kembali sehat.');
  } else {
    log(`sehat (db=${h.db}, ${h.latency} ms)`);
  }
  writeState({ ...state, lastStatus: 'UP' });
  return true;
}

function acquireLock() {
  try {
    if (fs.existsSync(lockFile)) {
      const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (pid) {
        try {
          process.kill(pid, 0);
          return false; // proses lain masih hidup
        } catch {
          /* pid sudah mati, lanjut ambil lock */
        }
      }
    }
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, String(process.pid));
    return true;
  } catch {
    return true;
  }
}

if (ONCE) {
  const ok = await checkOnce();
  process.exit(ok ? 0 : 1);
}

if (!acquireLock()) {
  console.log('watchdog sudah berjalan (lock file aktif) — keluar');
  process.exit(0);
}

log(`watchdog mulai — memeriksa ${BASE} tiap ${INTERVAL_MS / 1000} detik`);
await checkOnce();
setInterval(() => void checkOnce(), INTERVAL_MS);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      /* abaikan */
    }
    process.exit(0);
  });
}
