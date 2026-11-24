import { q, q1 } from './db.ts';
import { HttpError } from './http.ts';

/**
 * Pembatasan percobaan login.
 *
 * Tanpa ini, password 10 karakter pun bisa ditebak ribuan kali per menit lewat
 * endpoint yang sama. Batasnya sengaja sederhana dan transparan:
 *   - 5 kegagalan per email dalam 15 menit
 *   - 20 kegagalan per alamat IP dalam 15 menit
 * Hitungan direset oleh login yang berhasil, dan percobaan yang diblokir TIDAK
 * ikut dihitung (supaya penyerang tidak bisa mengunci akun selamanya).
 */
const WINDOW = '15 minutes';
const MAX_PER_EMAIL = 5;
const MAX_PER_IP = 20;

async function failuresForEmail(email: string): Promise<number> {
  const row = await q1<{ n: string }>(
    `select count(*)::text as n
       from login_attempt
      where lower(email) = lower($1)
        and success = false
        and coalesce(reason, '') <> 'throttled'
        and created_at > now() - interval '${WINDOW}'
        and created_at > coalesce(
              (select max(created_at) from login_attempt
                where lower(email) = lower($1) and success),
              '-infinity'::timestamptz)`,
    [email],
  );
  return Number(row?.n ?? 0);
}

async function failuresForIp(ip: string | null): Promise<number> {
  if (!ip) return 0;
  const row = await q1<{ n: string }>(
    `select count(*)::text as n
       from login_attempt
      where ip_address = $1::inet
        and success = false
        and coalesce(reason, '') <> 'throttled'
        and created_at > now() - interval '${WINDOW}'`,
    [ip],
  );
  return Number(row?.n ?? 0);
}

/** Lempar 429 bila batas terlampaui. Dipanggil SEBELUM memeriksa password. */
export async function assertLoginAllowed(email: string, ip: string | null): Promise<void> {
  const [perEmail, perIp] = await Promise.all([failuresForEmail(email), failuresForIp(ip)]);
  if (perEmail >= MAX_PER_EMAIL || perIp >= MAX_PER_IP) {
    await recordLoginAttempt(email, ip, false, 'throttled');
    throw new HttpError(
      429,
      `Terlalu banyak percobaan login. Coba lagi dalam 15 menit, atau minta admin mereset password.`,
      'too_many_attempts',
      { batas_email: MAX_PER_EMAIL, batas_ip: MAX_PER_IP, tunggu_menit: 15 },
    );
  }
}

export async function recordLoginAttempt(
  email: string,
  ip: string | null,
  success: boolean,
  reason: string | null,
): Promise<void> {
  await q(
    `insert into login_attempt (email, ip_address, success, reason) values (lower($1), $2::inet, $3, $4)`,
    [email, ip, success, reason],
  ).catch(() => undefined);
}
