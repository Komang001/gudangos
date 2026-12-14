import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { q, q1 } from '../db.ts';
import { notifyOps } from '../notify.ts';

const run = promisify(execFile);

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..', '..', '..');
const BACKUP_DIR = path.join(ROOT, '.local', 'backup');
const PG_BIN = path.join(ROOT, '.local', 'pgsql', 'bin');

/** Baris terakhir yang dipertahankan (harian) + cadangan mingguan. */
const KEEP_DAILY = 14;
const KEEP_WEEKLY_DAYS = 60;

function pgTool(name: string): string {
  const exe = path.join(PG_BIN, process.platform === 'win32' ? `${name}.exe` : name);
  return fs.existsSync(exe) ? exe : name;
}

function dbConn() {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos');
  return {
    host: url.hostname || '127.0.0.1',
    port: url.port || '5432',
    user: decodeURIComponent(url.username || 'postgres'),
    pass: decodeURIComponent(url.password || ''),
    database: decodeURIComponent(url.pathname.replace(/^\//, '') || 'gudangos'),
  };
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Hapus dump lama: sisakan 14 terakhir, plus salinan tiap Senin selama 60 hari. */
function prune(): string[] {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  const files = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => f.startsWith('gudangos-') && f.endsWith('.dump'))
    .map((f) => ({ f, t: fs.statSync(path.join(BACKUP_DIR, f)).mtime }))
    .sort((a, b) => b.t.getTime() - a.t.getTime());

  const now = Date.now();
  const removed: string[] = [];
  files.forEach((entry, idx) => {
    const isWeekly = entry.t.getDay() === 1; // Senin
    const weeklyFresh = isWeekly && (now - entry.t.getTime()) / 86_400_000 <= KEEP_WEEKLY_DAYS;
    if (idx < KEEP_DAILY || weeklyFresh) return;
    try {
      fs.unlinkSync(path.join(BACKUP_DIR, entry.f));
      removed.push(entry.f);
    } catch {
      /* file terkunci: biarkan, coba lagi besok */
    }
  });
  return removed;
}

export type BackupResult = {
  ok: boolean;
  id: string;
  file: string | null;
  size_bytes: number;
  tables: number;
  ms: number;
  error?: string;
  removed: string[];
};

/**
 * Backup penuh database (pg_dump format custom) + verifikasi bahwa hasilnya bisa
 * dibaca ulang. Backup yang tidak diverifikasi bukan backup — karena itu setelah
 * dump, daftar isinya dibaca lagi dan jumlah tabel yang berisi data dihitung.
 */
export async function runBackup(opts: {
  triggerBy: 'JADWAL' | 'MANUAL';
  userId?: string | null;
}): Promise<BackupResult> {
  const started = Date.now();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const row = await q1<{ id: string }>(
    `insert into backup_run (trigger_by, actor_user_id) values ($1, $2) returning id::text`,
    [opts.triggerBy, opts.userId ?? null],
  );
  const id = row!.id;
  const conn = dbConn();
  const file = path.join(BACKUP_DIR, `gudangos-${stamp()}.dump`);

  try {
    await run(
      pgTool('pg_dump'),
      ['-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', conn.database, '-Fc', '-f', file],
      {
        env: {
          ...process.env,
          PGPASSWORD: conn.pass,
          // Samakan dengan koneksi aplikasi: database terenkripsi, CA tidak diverifikasi.
          ...(/(sslmode=(require|prefer|verify-ca|no-verify))/.test(process.env.DATABASE_URL ?? '')
            ? { PGSSLMODE: 'require' }
            : {}),
        },
        windowsHide: true,
        timeout: 10 * 60 * 1000,
      },
    );

    const size = fs.statSync(file).size;
    const list = await run(pgTool('pg_restore'), ['--list', file], {
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    const tables = list.stdout.split('\n').filter((l) => l.includes('TABLE DATA')).length;
    if (tables < 10) throw new Error(`Hasil dump tidak wajar: hanya ${tables} tabel berisi data`);

    const removed = prune();
    const ms = Date.now() - started;
    await q(
      `update backup_run
          set finished_at = now(), file_path = $2, size_bytes = $3, ok = true,
              detail = $4
        where id = $1`,
      [id, file, size, `${tables} tabel berisi data; ${removed.length} berkas lama dihapus`],
    );
    return { ok: true, id, file, size_bytes: size, tables, ms, removed };
  } catch (err) {
    const message = (err as Error).message?.slice(0, 500) ?? 'gagal';
    await q(
      `update backup_run set finished_at = now(), ok = false, file_path = $2, detail = $3 where id = $1`,
      [id, file, message],
    ).catch(() => undefined);
    if (fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* biarkan */
      }
    }
    await notifyOps(`BACKUP GAGAL: ${message}`);
    return { ok: false, id, file: null, size_bytes: 0, tables: 0, ms: Date.now() - started, error: message, removed: [] };
  }
}

/** Bersih-bersih ringan: catatan percobaan login dan sesi kedaluwarsa yang lama. */
async function housekeeping(): Promise<void> {
  await q(`delete from login_attempt where created_at < now() - interval '2 days'`).catch(() => undefined);
  await q(`delete from user_session where expires_at < now() - interval '30 days'`).catch(() => undefined);
}

/**
 * Penjadwal di dalam proses API: begitu API hidup (dan sekarang ia autostart),
 * backup harian berjalan sendiri tanpa perlu Task Scheduler yang diblokir mesin ini.
 */
export function startMaintenance(): void {
  // Backup dinilai dari USIA backup terakhir, bukan jam dinding. Laptop ini sering mati/tidur
  // pada jam tetap (mis. 02:00), jadi penjadwal berbasis "jam == 2" tidak pernah kena.
  // Dengan ambang usia, begitu API hidup lagi ia langsung mengejar backup yang terlewat.
  // 0 diizinkan khusus untuk pengujian (backup pada tick berikutnya); produksi memakai 20.
  const umurJam = Math.max(0, Number(process.env.BACKUP_UMUR_JAM ?? 20));
  const umurPeringatan = umurJam + 10;
  let terakhirIngat = 0; // throttle notifikasi agar tidak spam tiap 30 menit

  const tick = async () => {
    try {
      const last = await q1<{ started_at: string | null }>(
        `select max(started_at)::text as started_at from backup_run where ok`,
      );
      const lastMs = last?.started_at ? new Date(last.started_at).getTime() : 0;
      const ageHours = (Date.now() - lastMs) / 3_600_000;

      if (ageHours >= umurJam) {
        const res = await runBackup({ triggerBy: 'JADWAL' });
        console.log(`[backup] ${res.ok ? 'sukses' : 'GAGAL'} ${res.file ?? res.error ?? ''} (${res.ms} ms)`);
        if (res.ok) await housekeeping();
      }

      if (ageHours >= umurPeringatan && Date.now() - terakhirIngat > 12 * 3_600_000) {
        terakhirIngat = Date.now();
        console.warn(`[backup] peringatan: backup terakhir ${ageHours.toFixed(1)} jam lalu`);
        await notifyOps(`Backup terakhir ${ageHours.toFixed(1)} jam lalu — periksa penjadwal.`);
      }
    } catch (err) {
      console.error('[backup] penjadwal error:', (err as Error).message);
    }
  };
  // cek tiap 30 menit; aman dijalankan berkali-kali karena berbasis "usia backup terakhir"
  setInterval(() => void tick(), 30 * 60 * 1000);
  setTimeout(() => void tick(), 60_000);
  console.log(`[backup] penjadwal aktif — backup dijalankan bila usia terakhir >= ${umurJam} jam`);
}
