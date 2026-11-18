import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q1, q } from '../../db.ts';
import { signToken, verifyPassword } from '../../auth.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function identityRoutes(app: FastifyInstance) {
  app.post('/api/v1/auth/login', async (req, reply) => {
    try {
      const body = loginSchema.parse(req.body);
      const user = await q1<{
        id: string; tenant_id: string; email: string; full_name: string;
        password_hash: string | null; status: string; must_change_password: boolean;
      }>(
        `select id::text, tenant_id::text, email, full_name, password_hash, status::text, must_change_password
           from app_user where lower(email) = lower($1) limit 1`,
        [body.email],
      );
      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new HttpError(401, 'Email atau password salah', 'invalid_credentials');
      }
      if (user.status !== 'ACTIVE') throw new HttpError(403, 'Akun tidak aktif', 'account_inactive');

      const secret = process.env.JWT_SECRET ?? 'dev-secret-jangan-dipakai-di-produksi';
      const token = signToken(
        { sub: user.id, tid: user.tenant_id, email: user.email, name: user.full_name },
        secret,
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
        expires_in: 8 * 3600,
        must_change_password: user.must_change_password,
        user: { id: user.id, tenant_id: user.tenant_id, email: user.email, name: user.full_name },
      });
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
