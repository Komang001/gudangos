import crypto from 'node:crypto';

const SCRYPT_KEYLEN = 64;

/** Hash password: scrypt$<salt-hex>$<hash-hex> */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password.normalize('NFKC'), salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = crypto.scryptSync(password.normalize('NFKC'), salt, SCRYPT_KEYLEN);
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
