import { type FastifyInstance } from 'fastify';
import { q, q1 } from '../../db.ts';
import { authenticate, requirePerm, sendError } from '../../http.ts';
import { infoHalaman } from '../../paging.ts';

/**
 * Jejak audit untuk manusia, bukan untuk DBA.
 *
 * Tabel `audit_log` sudah append-only sejak awal; yang kurang hanya cara membacanya.
 * Filter dibuat sederhana supaya bisa dipakai supervisor saat menjawab pertanyaan
 * "siapa yang mengubah stok ini?" tanpa menulis SQL.
 */
export async function auditRoutes(app: FastifyInstance) {
  app.get('/api/v1/audit', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'audit.read');
      const query = req.query as {
        q?: string;
        action?: string;
        entity_type?: string;
        actor?: string;
        days?: string;
        limit?: string;
        offset?: string;
      };
      const limit = Math.min(Number(query.limit ?? 100), 500);
      const offset = Math.max(Number(query.offset ?? 0), 0);
      const days = Math.min(Math.max(Number(query.days ?? 30), 1), 366);
      const search = query.q?.trim() ? `%${query.q.trim()}%` : null;

      const rows = await q(
        `select a.id::text, a.created_at, a.action, a.entity_type, a.entity_id::text,
                a.before_data, a.after_data, a.ip_address::text,
                coalesce(u.full_name, 'sistem') as actor_name, u.email as actor_email
           from audit_log a
           left join app_user u on u.id = a.actor_user_id
          where a.tenant_id = $1
            and a.created_at > now() - ($2::int || ' days')::interval
            and ($3::text is null or a.action = $3)
            and ($4::text is null or a.entity_type = $4)
            and ($5::uuid is null or a.actor_user_id = $5::uuid)
            and ($6::text is null
                 or a.action ilike $6
                 or a.entity_type ilike $6
                 or coalesce(u.full_name, '') ilike $6
                 or coalesce(u.email, '') ilike $6
                 or a.entity_id::text ilike $6)
          order by a.created_at desc, a.id desc
          limit $7 offset $8`,
        [
          ctx.tid, days, query.action ?? null, query.entity_type ?? null,
          query.actor ?? null, search, limit, offset,
        ],
      );

      const total = await q1<{ n: string }>(
        `select count(*)::text as n
           from audit_log a left join app_user u on u.id = a.actor_user_id
          where a.tenant_id = $1
            and a.created_at > now() - ($2::int || ' days')::interval
            and ($3::text is null or a.action = $3)
            and ($4::text is null or a.entity_type = $4)
            and ($5::uuid is null or a.actor_user_id = $5::uuid)
            and ($6::text is null
                 or a.action ilike $6
                 or a.entity_type ilike $6
                 or coalesce(u.full_name, '') ilike $6
                 or coalesce(u.email, '') ilike $6
                 or a.entity_id::text ilike $6)`,
        [
          ctx.tid, days, query.action ?? null, query.entity_type ?? null,
          query.actor ?? null, search,
        ],
      );

      return reply.send({
        data: rows,
        total: Number(total?.n ?? 0),
        limit,
        offset,
        page: infoHalaman(limit, offset, Number(total?.n ?? 0)),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Daftar nilai unik untuk mengisi filter di dashboard. */
  app.get('/api/v1/audit/facets', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'audit.read');
      const actions = await q<{ action: string; n: string }>(
        `select action, count(*)::text as n from audit_log
          where tenant_id = $1 and created_at > now() - interval '30 days'
          group by action order by count(*) desc limit 60`,
        [ctx.tid],
      );
      const entities = await q<{ entity_type: string; n: string }>(
        `select entity_type, count(*)::text as n from audit_log
          where tenant_id = $1 and created_at > now() - interval '30 days'
          group by entity_type order by count(*) desc limit 30`,
        [ctx.tid],
      );
      return reply.send({ actions, entities });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
