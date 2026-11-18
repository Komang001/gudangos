import type { FastifyInstance } from 'fastify';
import { q } from '../../db.ts';
import { authenticate, sendError } from '../../http.ts';

export async function siteRoutes(app: FastifyInstance) {
  app.get('/api/v1/sites', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const rows = await q(
        `select s.id::text, s.code, s.name, s.timezone, s.is_active,
                (select count(*) from zone z where z.site_id = s.id) as zone_count,
                (select count(*) from location l where l.site_id = s.id) as location_count
           from site s where s.tenant_id = $1 order by s.code collate "C"`,
        [ctx.tid],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/locations', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      const query = req.query as { site_id?: string };
      const rows = await q(
        `select l.id::text, l.code, l.type, l.pick_order, z.code as zone, z.purpose,
                coalesce(sum(b.qty),0)::numeric(18,4) as qty_on_hand
           from location l
           join zone z on z.id = l.zone_id
           join site s on s.id = l.site_id
           left join inventory_balance b on b.location_id = l.id
          where s.tenant_id = $1 and ($2::uuid is null or l.site_id = $2::uuid)
          group by l.id, l.code, l.type, l.pick_order, z.code, z.purpose
          order by z.code, l.pick_order, l.code`,
        [ctx.tid, query.site_id ?? null],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
