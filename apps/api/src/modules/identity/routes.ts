import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q1, q } from '../../db.ts';
import { signToken, verifyPassword } from '../../auth.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { assertLoginAllowed, recordLoginAttempt } from '../../throttle.ts';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  /** Identitas perangkat: satu perangkat = satu sesi aktif. */
  device_code: z.string().max(64).optional(),
  platform: z.enum(['PWA', 'DESKTOP', 'ANDROID', 'IOS', 'RF_GUN']).optional(),
});

export async function identityRoutes(app: FastifyInstance) {
  app.post('/api/v1/auth/login', async (req, reply) => {
    try {
      const body = loginSchema.parse(req.body);
      // Batasi percobaan sebelum memeriksa apa pun, supaya tidak ada beda waktu
      // antara "email tidak ada" dan "password salah" yang bisa diintip.
      await assertLoginAllowed(body.email, req.ip ?? null);
      const user = await q1<{
        id: string; tenant_id: string; email: string; full_name: string;
        password_hash: string | null; status: string; must_change_password: boolean;
      }>(
        `select id::text, tenant_id::text, email, full_name, password_hash, status::text, must_change_password
           from app_user where lower(email) = lower($1) limit 1`,
        [body.email],
      );
      if (!user || !(await verifyPassword(body.password, user.password_hash))) {
        await recordLoginAttempt(body.email, req.ip ?? null, false, 'invalid_credentials');
        throw new HttpError(401, 'Email atau password salah', 'invalid_credentials');
      }
      if (user.status !== 'ACTIVE') {
        await recordLoginAttempt(body.email, req.ip ?? null, false, 'account_inactive');
        throw new HttpError(403, 'Akun tidak aktif', 'account_inactive');
      }
      await recordLoginAttempt(body.email, req.ip ?? null, true, null);

      const secret = process.env.JWT_SECRET ?? 'dev-secret-jangan-dipakai-di-produksi';
      const jti = crypto.randomUUID();
      const ttlSeconds = 8 * 3600;
      const deviceCode = body.device_code ?? null;

      // Satu perangkat hanya punya satu sesi aktif: login ulang di HP yang sama
      // otomatis mematikan sesi lama di perangkat itu (bukan di semua perangkat).
      if (deviceCode) {
        await q(
          `update user_session
              set revoked_at = now(), revoked_by = $2, revoked_reason = 'digantikan login baru di perangkat yang sama'
            where tenant_id = $1 and user_id = $2 and device_code = $3 and revoked_at is null`,
          [user.tenant_id, user.id, deviceCode],
        ).catch(() => undefined);
      }

      const session = await q1<{ id: string; expires_at: string }>(
        `insert into user_session (tenant_id, user_id, jti, device_code, platform, user_agent, ip_address, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7::inet, now() + ($8 || ' seconds')::interval)
         returning id::text, expires_at`,
        [
          user.tenant_id, user.id, jti, deviceCode, body.platform ?? null,
          req.headers['user-agent'] ?? null, req.ip, String(ttlSeconds),
        ],
      );

      const token = signToken(
        { sub: user.id, tid: user.tenant_id, email: user.email, name: user.full_name, jti },
        secret,
        ttlSeconds,
      );
      await q(`update app_user set last_login_at = now() where id = $1`, [user.id]);
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, ip_address)
         values ($1, $2::uuid, 'auth.login', 'app_user', $2::text, $3::inet)`,
        [user.tenant_id, user.id, req.ip],
      ).catch(() => undefined);

      return reply.send({
        token,
        token_type: 'Bearer',
        expires_in: ttlSeconds,
        must_change_password: user.must_change_password,
        session: {
          id: session?.id ?? null,
          device_code: deviceCode,
          expires_at: session?.expires_at ?? null,
        },
        user: { id: user.id, tenant_id: user.tenant_id, email: user.email, name: user.full_name },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      await q(
        `update user_session
            set revoked_at = now(), revoked_by = $1, revoked_reason = 'logout'
          where jti = $2 and revoked_at is null`,
        [ctx.sub, ctx.jti],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, ip_address)
         values ($1, $2::uuid, 'auth.logout', 'app_user', $2::text, $3::inet)`,
        [ctx.tid, ctx.sub, req.ip],
      ).catch(() => undefined);
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/me', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      return reply.send({
        id: ctx.sub,
        tenant_id: ctx.tid,
        email: ctx.email,
        name: ctx.name,
        permissions: [...ctx.permissions].sort(),
        site_ids: ctx.siteIds,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
