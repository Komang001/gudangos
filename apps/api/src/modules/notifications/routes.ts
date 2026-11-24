import type { FastifyInstance } from 'fastify';
import { q, q1 } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { runNotificationScan, unreadSummary } from './service.ts';

/** Array kosong berarti peran global; untuk query, itu harus menjadi NULL. */
const scopeOf = (ctx: { siteIds: string[] }): string[] | null =>
  ctx.siteIds.length > 0 ? ctx.siteIds : null;

/**
 * Notifikasi operasional.
 *
 * Semua endpoint memakai lingkup gudang pengguna: supervisor WH-JKT tidak melihat
 * notifikasi WH2, kecuali notifikasi tingkat tenant (site_id null, mis. backup).
 */
export async function notificationRoutes(app: FastifyInstance) {
  app.get('/api/v1/notifications', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'notification.read');
      const query = req.query as { unread?: string; limit?: string; kind?: string };
      const limit = Math.min(Number(query.limit ?? 50), 200);

      const rows = await q(
        `select n.id::text, n.kind, n.severity, n.title, n.body, n.ref_type, n.ref_id::text,
                n.created_at, n.read_at, n.sent_at, s.code as site_code
           from notification n
           left join site s on s.id = n.site_id
          where n.tenant_id = $1
            and ($2::uuid[] is null or n.site_id is null or n.site_id = any($2::uuid[]))
            and ($3::boolean is not true or n.read_at is null)
            and ($4::text is null or n.kind = $4)
          order by n.read_at nulls first, n.created_at desc
          limit $5`,
        [ctx.tid, scopeOf(ctx), query.unread === 'true', query.kind ?? null, limit],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/notifications/summary', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'notification.read');
      const summary = await unreadSummary(ctx.tid, scopeOf(ctx));
      return reply.send(summary);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/notifications/scan', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const summary = await runNotificationScan();
      return reply.send(summary);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/notifications/:id/read', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'notification.read');
      const { id } = req.params as { id: string };
      const row = await q1<{ id: string }>(
        `update notification
            set read_at = coalesce(read_at, now()), read_by = coalesce(read_by, $2)
          where id = $1 and tenant_id = $3
            and ($4::uuid[] is null or site_id is null or site_id = any($4::uuid[]))
          returning id::text`,
        [id, ctx.sub, ctx.tid, scopeOf(ctx)],
      );
      if (!row) throw new HttpError(404, 'Notifikasi tidak ditemukan', 'not_found');
      return reply.send({ id: row.id, read: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/notifications/read-all', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'notification.read');
      const body = (req.body ?? {}) as { kind?: string };
      const rows = await q<{ id: string }>(
        `update notification
            set read_at = now(), read_by = $2
          where tenant_id = $1 and read_at is null
            and ($3::uuid[] is null or site_id is null or site_id = any($3::uuid[]))
            and ($4::text is null or kind = $4)
          returning id::text`,
        [ctx.tid, ctx.sub, scopeOf(ctx), body.kind ?? null],
      );
      return reply.send({ read: rows.length });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
