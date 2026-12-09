import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1 } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { angka, bacaPaging, infoHalaman } from '../../paging.ts';

/**
 * Sesi & perangkat.
 *
 * Setiap login membuat satu baris user_session. Token membawa `jti` yang menunjuk
 * ke baris itu, sehingga sesi bisa dicabut kapan saja — walau tokennya belum
 * kedaluwarsa. Ini yang dipakai ketika HP operator hilang.
 */

const revokeSchema = z.object({ session_id: z.string().uuid() });
const revokeAllSchema = z.object({ reason: z.string().max(120).optional() });

type SessionRow = {
  id: string;
  jti: string;
  device_code: string | null;
  platform: string | null;
  user_agent: string | null;
  ip_address: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
};

function shape(rows: SessionRow[], currentJti: string) {
  return rows.map((r) => ({
    id: r.id,
    device_code: r.device_code,
    platform: r.platform,
    user_agent: r.user_agent,
    ip_address: r.ip_address,
    created_at: r.created_at,
    last_seen_at: r.last_seen_at,
    expires_at: r.expires_at,
    revoked_at: r.revoked_at,
    revoked_reason: r.revoked_reason,
    current: r.jti === currentJti,
    active: !r.revoked_at && new Date(r.expires_at).getTime() > Date.now(),
  }));
}

export async function sessionRoutes(app: FastifyInstance) {
  /** Sesi milik pengguna yang sedang login. */
  app.get('/api/v1/me/sessions', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const paging = bacaPaging(req, 25, 200);
      const rows = await q<SessionRow>(
        `select id::text, jti::text, device_code, platform, user_agent, ip_address::text,
                created_at, last_seen_at, expires_at, revoked_at, revoked_reason
           from user_session
          where tenant_id = $1 and user_id = $2
            and ($3::text is null or coalesce(device_code, '') ilike $3
                 or coalesce(platform, '') ilike $3 or coalesce(user_agent, '') ilike $3
                 or coalesce(ip_address::text, '') ilike $3)
          order by (revoked_at is null) desc, last_seen_at desc
          limit $4 offset $5`,
        [ctx.tid, ctx.sub, paging.pola, paging.limit, paging.offset],
      );
      const total = await q1<{ n: string }>(
        `select count(*)::text as n from user_session
          where tenant_id = $1 and user_id = $2
            and ($3::text is null or coalesce(device_code, '') ilike $3
                 or coalesce(platform, '') ilike $3 or coalesce(user_agent, '') ilike $3
                 or coalesce(ip_address::text, '') ilike $3)`,
        [ctx.tid, ctx.sub, paging.pola],
      );
      return reply.send({
        data: shape(rows, ctx.jti),
        page: infoHalaman(paging.limit, paging.offset, angka(total?.n)),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Cabut satu sesi milik sendiri (mis. HP lama yang tertinggal). */
  app.post('/api/v1/me/sessions/revoke', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const body = revokeSchema.parse(req.body ?? {});
      const target = await q1<{ id: string; jti: string }>(
        `select id::text, jti::text from user_session
          where id = $1 and user_id = $2 and tenant_id = $3 and revoked_at is null for update`,
        [body.session_id, ctx.sub, ctx.tid],
      );
      if (!target) throw new HttpError(404, 'Sesi tidak ditemukan atau sudah dicabut', 'not_found');

      await q(
        `update user_session set revoked_at = now(), revoked_by = $2, revoked_reason = 'dicabut sendiri oleh pengguna'
          where id = $1`,
        [body.session_id, ctx.sub],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'session.revoke','user_session',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, body.session_id, JSON.stringify({ self: true, current: target.jti === ctx.jti }), req.ip],
      );

      return reply.send({ revoked: body.session_id, was_current: target.jti === ctx.jti });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Cabut semua sesi lain (tetap login di perangkat ini). */
  app.post('/api/v1/me/sessions/revoke-others', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const res = await q<{ id: string }>(
        `update user_session
            set revoked_at = now(), revoked_by = $1, revoked_reason = 'dicabut pengguna (keluar dari perangkat lain)'
          where tenant_id = $2 and user_id = $1 and jti <> $3 and revoked_at is null
          returning id::text`,
        [ctx.sub, ctx.tid, ctx.jti],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'session.revoke_others','app_user',$2::text,$3::jsonb,$4::inet)`,
        [ctx.tid, ctx.sub, JSON.stringify({ revoked: res.length }), req.ip],
      ).catch(() => undefined);
      return reply.send({ revoked: res.length });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Admin: lihat sesi seorang pengguna. */
  app.get('/api/v1/users/:id/sessions', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };
      const user = await q1<{ email: string }>(
        `select email from app_user where id = $1 and tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!user) throw new HttpError(404, 'Pengguna tidak ditemukan', 'not_found');
      const rows = await q<SessionRow>(
        `select id::text, jti::text, device_code, platform, user_agent, ip_address::text,
                created_at, last_seen_at, expires_at, revoked_at, revoked_reason
           from user_session
          where tenant_id = $1 and user_id = $2
          order by (revoked_at is null) desc, last_seen_at desc
          limit 50`,
        [ctx.tid, id],
      );
      return reply.send({ user: { id, email: user.email }, data: shape(rows, '') });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Admin: cabut semua sesi aktif seorang pengguna (mis. HP hilang). */
  app.post('/api/v1/users/:id/sessions/revoke', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'user.manage');
      const { id } = req.params as { id: string };
      const body = revokeAllSchema.parse(req.body ?? {});
      const user = await q1<{ email: string }>(
        `select email from app_user where id = $1 and tenant_id = $2`,
        [id, ctx.tid],
      );
      if (!user) throw new HttpError(404, 'Pengguna tidak ditemukan', 'not_found');

      const res = await q<{ id: string }>(
        `update user_session
            set revoked_at = now(), revoked_by = $1, revoked_reason = $2
          where tenant_id = $3 and user_id = $4 and revoked_at is null
          returning id::text`,
        [ctx.sub, body.reason ?? 'dicabut admin', ctx.tid, id],
      );
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'session.revoke_user','app_user',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, id, JSON.stringify({ email: user.email, revoked: res.length, reason: body.reason ?? null }), req.ip],
      );

      return reply.send({ user_id: id, revoked: res.length });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
