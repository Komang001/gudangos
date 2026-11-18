import type { FastifyReply, FastifyRequest } from 'fastify';
import { q, q1 } from './db.ts';
import { verifyToken, type TokenPayload } from './auth.ts';

export type AuthCtx = TokenPayload & {
  permissions: Set<string>;
  siteIds: string[];
};

export class HttpError extends Error {
  status: number;
  statusCode: number;
  code: string;
  details?: unknown;
  constructor(status: number, message: string, code = 'error', details?: unknown) {
    super(message);
    this.status = status;
    this.statusCode = status; // dipakai error handler global Fastify
    this.code = code;
    this.details = details;
  }
}

export async function permissionsFor(userId: string) {
  const perms = await q<{ permission_code: string }>(
    `select distinct rp.permission_code
       from user_role ur
       join role_permission rp on rp.role_id = ur.role_id
      where ur.user_id = $1`,
    [userId],
  );
  const sites = await q<{ site_id: string }>(
    `select distinct site_id from user_role where user_id = $1 and site_id is not null`,
    [userId],
  );
  return {
    permissions: new Set(perms.map((p) => p.permission_code)),
    siteIds: sites.map((s) => s.site_id),
  };
}

export async function authenticate(req: FastifyRequest): Promise<AuthCtx> {
  // Hook global sudah menyelesaikan autentikasi untuk request ini; jangan query ulang.
  const cached = (req as FastifyRequest & { authCtx?: AuthCtx }).authCtx;
  if (cached) return cached;

  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'Token tidak ada', 'unauthorized');
  const secret = process.env.JWT_SECRET ?? 'dev-secret-jangan-dipakai-di-produksi';
  let payload: TokenPayload;
  try {
    payload = verifyToken(token, secret);
  } catch (err) {
    throw new HttpError(401, (err as Error).message, 'unauthorized');
  }
  // Sesi harus masih hidup: token yang dicabut langsung mati walau belum kedaluwarsa.
  if (!payload.jti) {
    throw new HttpError(401, 'Token lama tanpa sesi — silakan login ulang', 'session_required');
  }
  const session = await q1<{ id: string; expires_at: Date; revoked_at: Date | null; last_seen_at: Date }>(
    `select id::text, expires_at, revoked_at, last_seen_at from user_session where jti = $1`,
    [payload.jti],
  );
  if (!session) throw new HttpError(401, 'Sesi tidak ditemukan — silakan login ulang', 'session_not_found');
  if (session.revoked_at) throw new HttpError(401, 'Sesi sudah dicabut', 'session_revoked');
  if (new Date(session.expires_at).getTime() < Date.now()) {
    throw new HttpError(401, 'Sesi kedaluwarsa', 'session_expired');
  }
  if (Date.now() - new Date(session.last_seen_at).getTime() > 60_000) {
    await q(`update user_session set last_seen_at = now() where jti = $1`, [payload.jti]).catch(() => undefined);
  }

  const { permissions, siteIds } = await permissionsFor(payload.sub);
  const ctx: AuthCtx = { ...payload, permissions, siteIds };
  (req as FastifyRequest & { authCtx?: AuthCtx }).authCtx = ctx;
  return ctx;
}

export function requirePerm(ctx: AuthCtx, permission: string): void {
  if (!ctx.permissions.has(permission)) {
    throw new HttpError(403, `Butuh izin ${permission}`, 'forbidden');
  }
}

/**
 * Cakupan per gudang.
 * Pengguna dengan role global (user_role.site_id = null) boleh semua site;
 * pengguna yang di-scope hanya boleh site yang tercantum di user_role.
 */
export function assertSiteAccess(ctx: AuthCtx, siteId: string | null | undefined): void {
  if (!siteId) return;
  if (ctx.siteIds.length === 0) return; // peran global
  if (!ctx.siteIds.includes(siteId)) {
    throw new HttpError(403, 'Tidak punya akses ke gudang ini', 'site_forbidden', {
      allowed_sites: ctx.siteIds,
    });
  }
}

export function sendError(reply: FastifyReply, err: unknown) {
  // Kesalahan validasi input bukan kesalahan server: jangan pernah jadi 500.
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'ZodError') {
    const issues = (err as { issues?: { path: (string | number)[]; message: string }[] }).issues ?? [];
    return reply.status(400).send({
      error: {
        code: 'invalid_body',
        message: issues.length
          ? issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')
          : 'Data tidak valid',
        details: issues,
      },
    });
  }

  const e = err as { status?: number; code?: string; message?: string; details?: unknown };
  const status = e.status ?? 500;
  if (status >= 500) reply.request.log.error(err);
  return reply.status(status).send({
    error: {
      code: e.code ?? 'internal_error',
      message: status >= 500 && !e.status ? 'Terjadi kesalahan internal' : (e.message ?? 'error'),
      details: e.details,
    },
  });
}
