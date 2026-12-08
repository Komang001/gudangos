#!/usr/bin/env node
/**
 * Memeriksa bentuk DATABASE_URL tanpa menampilkan sandi.
 *
 * Dipakai saat koneksi gagal: hampir semua kegagalan Supabase berasal dari bentuk string,
 * bukan dari aplikasinya — user tidak memakai kode project, port salah, atau `sslmode` hilang.
 *
 *   node scripts/db-info.mjs
 */
import { createRequire } from 'node:module';
import { databaseUrl, koneksiPg } from './env.mjs';

// `pg` ada di dependensi apps/api — dibaca dari sana supaya skrip ini tidak butuh install baru.
const require = createRequire(new URL('../apps/api/package.json', import.meta.url));
const pg = require('pg');

const url = databaseUrl();

let u;
try {
  u = new URL(url);
} catch {
  console.log('BENTUK: tidak bisa dibaca sebagai URL');
  console.log('  Pastikan diawali postgresql:// dan tidak ada spasi/kutip di dalamnya.');
  process.exit(1);
}

const user = decodeURIComponent(u.username);
const host = u.hostname;
const port = u.port || '5432';
const db = u.pathname.replace(/^\//, '') || '(kosong)';
const sandi = decodeURIComponent(u.password);
const sslmode = u.searchParams.get('sslmode') ?? '(tidak ada)';

const pooler = host.endsWith('.pooler.supabase.com');
const refDiUser = /^postgres\.[a-z0-9]+$/i.test(user);

// Placeholder yang paling sering ikut tersalin dari dialog Supabase.
const placeholder = /yours?[-_]?(database[-_]?)?password|password/i.test(sandi) || /[[\]<>]/.test(sandi);

console.log('BENTUK STRING');
console.log(`  host      : ${host}`);
console.log(`  port      : ${port}`);
console.log(`  database  : ${db}`);
console.log(`  user      : ${user}`);
console.log(`  sslmode   : ${sslmode}`);
console.log(`  sandi     : ${sandi ? `${sandi.length} karakter` : 'KOSONG'}`);
if (sandi) {
  const simbol = sandi.replace(/[A-Za-z0-9]/g, '');
  console.log(`  simbol    : ${simbol ? `ada (${[...new Set(simbol)].join(' ')})` : 'tidak ada (aman)'}`);
}

console.log('\nPEMERIKSAAN');
const masalah = [];

if (pooler && !refDiUser) {
  masalah.push(
    `Pooler dipakai tetapi user "${user}" — seharusnya "postgres.<kode-project>"`,
  );
}
if (!pooler && host.startsWith('db.')) {
  masalah.push('Direct connection (db.<ref>.supabase.co) biasanya hanya IPv6 — pilih Session pooler');
}
if (pooler && port !== '5432') {
  masalah.push(`Port ${port} — Session pooler memakai 5432 (6543 untuk transaction pooler)`);
}
if (sslmode === '(tidak ada)') {
  masalah.push('sslmode tidak ada — Supabase menolak koneksi tanpa SSL, tambahkan ?sslmode=require');
}
if (placeholder) {
  masalah.push('sandi masih berupa placeholder / mengandung tanda kurung — ganti dengan sandi asli database');
}
if (/[A-Za-z]/.test(u.password) === false && u.password !== '') {
  // tidak masalah, hanya informasi
}

if (masalah.length === 0) {
  console.log('  ok  bentuk string sesuai untuk Supabase session pooler');
} else {
  for (const m of masalah) console.log(`  !   ${m}`);
}

// Petunjuk perbaikan yang paling sering menyelesaikan
if (masalah.length > 0) {
  console.log('\nYANG BENAR (contoh bentuk):');
  console.log(
    '  postgresql://postgres.<KODE-PROJECT>:<SANDI>@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require',
  );
  console.log('\nKode project ada di Supabase → Project Settings → General → Reference ID.');
}

// ---------------------------------------------------------------- uji koneksi --
// `--test` mencoba benar-benar menyambung. Tanpa ini, bentuk string bisa "terlihat benar"
// tetapi sandinya tetap salah — dan itu baru ketahuan saat migrasi gagal.
if (process.argv.includes('--test')) {
  console.log('\nUJI KONEKSI');
  const client = new pg.Client({ ...koneksiPg(url), connectionTimeoutMillis: 10000 });
  try {
    await client.connect();
    const r = await client.query('select current_database() as db, version() as v');
    console.log(`  ok  tersambung ke "${r.rows[0].db}"`);
    console.log(`      ${String(r.rows[0].v).split(',')[0]}`);
    const t = await client.query(
      "select count(*)::int as n from information_schema.tables where table_schema='public'",
    );
    console.log(`      tabel di skema public: ${t.rows[0].n}`);
  } catch (err) {
    const kode = err?.code ?? '-';
    console.log(`  GAGAL  kode ${kode}`);
    console.log(`         ${err?.message ?? err}`);
    if (kode === '28P01') {
      console.log('         → sandi tidak cocok. Reset di Supabase → Settings → Database,');
      console.log('           salin sandi BARU saat itu juga, ganti di apps/api/.env, lalu ulangi.');
    } else if (kode === 'ENOTFOUND' || kode === 'ETIMEDOUT') {
      console.log('         → host tidak terjangkau. Pastikan memakai Session pooler.');
    }
  } finally {
    await client.end().catch(() => {});
  }
}
