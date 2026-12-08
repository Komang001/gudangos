#!/usr/bin/env node
/**
 * Memeriksa bentuk DATABASE_URL tanpa menampilkan sandi.
 *
 * Dipakai saat koneksi gagal: hampir semua kegagalan Supabase berasal dari bentuk string,
 * bukan dari aplikasinya — user tidak memakai kode project, port salah, atau `sslmode` hilang.
 *
 *   node scripts/db-info.mjs
 */
import { databaseUrl } from './env.mjs';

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
