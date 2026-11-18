import type { FastifyReply, FastifyRequest } from 'fastify';
import { q } from './db.ts';
import { verifyToken, type TokenPayload } from './auth.ts';

export type AuthCtx = TokenPayload & {
  permissions: Set<string>;
  siteIds: string[];
};

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, message: string, code = 'error', details?: unknown) {
    super(message);
    this.status = status;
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
  const { permissions, siteIds } = await permissionsFor(payload.sub);
  return { ...payload, permissions, siteIds };
}

export function requirePerm(ctx: AuthCtx, permission: string): void {
  if (!ctx.permissions.has(permission)) {
    throw new HttpError(403, `Butuh izin ${permission}`, 'forbidden');
  }
}

export function sendError(reply: FastifyReply, err: unknown) {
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
