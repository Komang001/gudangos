/**
 * Membaca `DATABASE_URL` dari environment, atau dari `apps/api/.env` bila environment kosong.
 *
 * Kenapa: menyalin connection string Supabase (panjang, ada sandi dan tanda `?`) ke terminal
 * mudah salah — placeholder ikut tersalin, tanda kutip hilang, atau karakter `$` dianggap
 * variabel. Lebih aman menyimpannya sekali di `apps/api/.env` (yang memang tempatnya),
 * lalu skrip membaca dari situ.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.resolve(HERE, '..', 'apps', 'api', '.env');
export const LOKAL_BAWAAN = 'postgres://postgres@127.0.0.1:55432/gudangos';

/** Ambil nilai DATABASE_URL: environment menang, lalu .env, lalu bawaan lokal. */
export function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;

  try {
    const isi = fs.readFileSync(ENV_FILE, 'utf8');
    for (const baris of isi.split(/\r?\n/)) {
      const bersih = baris.trim();
      if (!bersih || bersih.startsWith('#')) continue;
      if (!bersih.startsWith('DATABASE_URL=')) continue;
      const nilai = bersih.slice('DATABASE_URL='.length).trim().replace(/^["']|["']$/g, '');
      if (nilai) return nilai;
    }
  } catch {
    // .env belum ada — pakai bawaan
  }

  return LOKAL_BAWAAN;
}

/** Apakah database yang dipakai bukan yang lokal (berguna untuk log). */
export function keDatabaseLuar(url) {
  return !/127\.0\.0\.1|localhost/.test(url);
}
