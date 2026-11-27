import crypto from 'node:crypto';
import { promisify } from 'node:util';

const SCRYPT_KEYLEN = 64;
const scryptAsync = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
) => Promise<Buffer>;

/**
 * Hash password: scrypt$<salt-hex>$<hash-hex>
 *
 * Sengaja **asinkron** (scrypt di thread pool, bukan `scryptSync`). Versi sinkron memblokir
 * event loop selama ±135 ms per login, sehingga saat shift mulai dan 30 operator login
 * bersamaan, seluruh API ikut berhenti — termasuk scan yang tidak ada hubungannya dengan login.
 * Format hash tidak berubah, jadi pengguna lama tetap bisa masuk.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scryptAsync(password.normalize('NFKC'), salt, SCRYPT_KEYLEN);
  return `scrypt$${salt}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = await scryptAsync(password.normalize('NFKC'), salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export type TokenPayload = {
  sub: string;
  tid: string;
  email: string;
  name: string;
  /** ID sesi (uuid). Dipakai untuk mencabut token kapan saja. */
  jti: string;
  iat: number;
  exp: number;
};

/** JWT HS256 tanpa dependensi eksternal. */
export function signToken(
  payload: { sub: string; tid: string; email: string; name: string; jti: string },
  secret: string,
  ttlSeconds = 60 * 60 * 8,
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest();
  return `${header}.${body}.${b64url(sig)}`;
}

export function verifyToken(token: string, secret: string): TokenPayload {
  const parts = token.split('.');
  if (parts.length !== 3) throw Object.assign(new Error('token tidak valid'), { status: 401 });
  const [header, body, sig] = parts as [string, string, string];
  const expected = b64url(crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw Object.assign(new Error('tanda tangan token tidak cocok'), { status: 401 });
  }
  const payload = JSON.parse(Buffer.from(body, 'base64').toString('utf8')) as TokenPayload;
  if (payload.exp * 1000 < Date.now()) throw Object.assign(new Error('token kedaluwarsa'), { status: 401 });
  return payload;
}
