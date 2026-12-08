#!/usr/bin/env node
/**
 * Menerapkan migrasi SQL di `db/migrations/` ke database yang ditunjuk `DATABASE_URL`.
 *
 * Kenapa perlu skrip: sebelumnya migrasi dijalankan manual dengan `psql -f` dan tidak ada
 * catatan file mana yang sudah masuk. Di server (Docker/PaaS) itu berbahaya — deploy ulang
 * akan menjalankan `create table` yang sama dan gagal, atau lebih buruk, sebagian migrasi
 * terlewat tanpa ada yang tahu. Skrip ini mencatat setiap berkas di tabel `schema_migration`,
 * jadi bisa dijalankan berkali-kali dengan hasil sama (idempoten).
 *
 *   DATABASE_URL=postgres://... node scripts/migrate.mjs
 *   DATABASE_URL=postgres://... node scripts/migrate.mjs --list     # hanya lihat status
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// `pg` tinggal di dependensi apps/api (aplikasi tidak punya package.json di root).
// Resolusi lewat package.json API supaya skrip ini jalan baik di laptop maupun di container.
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const pg = require('pg');
const { databaseUrl, keDatabaseLuar, koneksiPg } = await import('./env.mjs');

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const DIR = path.join(ROOT, 'db', 'migrations');

// Dibaca dari environment ATAU apps/api/.env — supaya tidak perlu menyalin string panjang
// (dan rawan salah) ke terminal.
const url = databaseUrl();
console.log(`[migrasi] target: ${keDatabaseLuar(url) ? 'database luar (.env)' : 'database lokal'}`);

const hanyaLihat = process.argv.includes('--list');
const files = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();

// opsiSsl: Supabase memakai CA yang tidak ada di daftar Node (lihat env.mjs).
const client = new pg.Client(koneksiPg(url));
await client.connect();

await client.query(`
  create table if not exists schema_migration (
    filename   text primary key,
    applied_at timestamptz not null default now()
  )
`);

const sudah = new Set((await client.query('select filename from schema_migration')).rows.map((r) => r.filename));

// Database yang sudah dipakai sebelum skrip ini ada: tabelnya lengkap tetapi tidak punya
// catatan migrasi. Kalau langsung menjalankan semua berkas, `create table` lama akan gagal
// dan migrasi berikutnya tidak pernah jalan. Jadi: kalau `site` sudah ada dan catatan masih
// kosong, anggap semua berkas saat ini sudah diterapkan (baseline), lalu lanjut.
if (sudah.size === 0 && !hanyaLihat) {
  const adaSite = await client.query(`select to_regclass('public.site') as t`);
  if (adaSite.rows[0]?.t) {
    console.log('[migrasi] database sudah berisi skema tanpa catatan — mencatat baseline');
    for (const f of files) {
      await client.query('insert into schema_migration (filename) values ($1) on conflict do nothing', [f]);
      sudah.add(f);
    }
  }
}

let diterapkan = 0;
for (const f of files) {
  if (sudah.has(f)) {
    if (hanyaLihat) console.log(`  sudah   ${f}`);
    continue;
  }
  if (hanyaLihat) {
    console.log(`  belum   ${f}`);
    continue;
  }

  const sql = fs.readFileSync(path.join(DIR, f), 'utf8');
  const mulai = Date.now();
  try {
    await client.query('begin');
    await client.query(sql);
    await client.query('insert into schema_migration (filename) values ($1)', [f]);
    await client.query('commit');
    diterapkan += 1;
    console.log(`  ok      ${f}  (${Date.now() - mulai} ms)`);
  } catch (err) {
    await client.query('rollback').catch(() => {});
    console.error(`  GAGAL   ${f}`);
    console.error(`          ${err instanceof Error ? err.message : String(err)}`);
    await client.end();
    process.exit(1);
  }
}

const total = (await client.query('select count(*)::int as n from schema_migration')).rows[0].n;
console.log(
  hanyaLihat
    ? `\n${total} migrasi tercatat dari ${files.length} berkas.`
    : `\nSelesai: ${diterapkan} baru diterapkan, total ${total} tercatat.`,
);

await client.end();
