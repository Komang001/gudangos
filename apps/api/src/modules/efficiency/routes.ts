import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, tx } from '../../db.ts';
import { authenticate, requirePerm, sendError } from '../../http.ts';
import { bacaPaging, infoHalaman } from '../../paging.ts';
import {
  analyzeSlotting,
  createReplenishTasks,
  efficiencyKpi,
  expiringLots,
  pickNextTask,
  replenishSuggestions,
  requireSite,
} from './service.ts';

const siteSchema = z.object({ site_id: z.string().uuid() });
const nextTaskSchema = z.object({
  from_location: z.string().optional(),
  claim: z.boolean().optional(),
});
const slottingSchema = z.object({
  site_id: z.string().uuid(),
  window_days: z.number().int().positive().max(365).optional(),
  apply: z.boolean().optional(),
});
const policySchema = z.object({
  min_qty: z.number().min(0),
  max_qty: z.number().positive(),
});

export async function efficiencyRoutes(app: FastifyInstance) {
  // ---------------- REPLENISHMENT ----------------
  app.get('/api/v1/replenishment/suggestions', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string };
      const siteId = requireSite(query.site_id);
      const data = await tx((c) => replenishSuggestions(c, ctx.tid, siteId));
      return reply.send({ data, total: data.length });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/v1/replenishment/run', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.assign');
      const body = siteSchema.parse(req.body ?? {});
      const created = await tx(async (c) => {
        const suggestions = await replenishSuggestions(c, ctx.tid, body.site_id);
        return createReplenishTasks(c, ctx.tid, body.site_id, ctx.sub, suggestions);
      });
      return reply.status(201).send({ created: created.length, tasks: created });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/replenishment/policies', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string };
      const siteId = requireSite(query.site_id);
      const rows = await q(
        `select p.item_id::text, i.sku, i.name, p.min_qty::float8, p.max_qty::float8, p.is_active
           from replenishment_policy p join item i on i.id = p.item_id
          where p.tenant_id = $1 and p.site_id = $2
          order by i.sku`,
        [ctx.tid, siteId],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put('/api/v1/replenishment/policies/:itemId', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const { itemId } = req.params as { itemId: string };
      const body = policySchema.parse(req.body ?? {});
      const query = req.query as { site_id?: string };
      const siteId = requireSite(query.site_id);

      const row = await q(
        `insert into replenishment_policy (tenant_id, site_id, item_id, min_qty, max_qty)
         values ($1,$2,$3,$4,$5)
         on conflict (tenant_id, site_id, item_id)
         do update set min_qty = excluded.min_qty, max_qty = excluded.max_qty, is_active = true
         returning item_id::text, min_qty::float8, max_qty::float8`,
        [ctx.tid, siteId, itemId, body.min_qty, body.max_qty],
      );
      return reply.send(row[0]);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------------- TASK INTERLEAVING ----------------
  app.post('/api/v1/tasks/next', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const body = nextTaskSchema.parse(req.body ?? {});

      const result = await tx(async (c) => {
        const next = await pickNextTask(c, ctx.tid, ctx.sub, body.from_location);
        if (!next) return { task: null, note: 'Tidak ada tugas terbuka.' };
        if (!body.claim) return { task: next, claimed: false };

        const claimed = await c.query<{ id: string }>(
          `update task set status = 'ASSIGNED', assignee_id = $2, assigned_at = now(), started_at = now()
            where id = $1 and tenant_id = $3 and status = 'OPEN' returning id::text`,
          [next.task_id, ctx.sub, ctx.tid],
        );
        if (!claimed.rows[0]) {
          return { task: next, claimed: false, note: 'Tugas sudah diambil orang lain, silakan minta lagi.' };
        }
        return { task: next, claimed: true };
      });

      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------------- KEDALUWARSA ----------------
  app.get('/api/v1/inventory/expiring', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { days?: string; site_id?: string };
      const days = Math.min(Math.max(Number(query.days ?? 30), 0), 365);
      const paging = bacaPaging(req, 200, 500);
      const semua = await tx((c) => expiringLots(c, ctx.tid, days, query.site_id));
      const cocok = paging.pola
        ? semua.filter((d) => {
            const teks = `${d.sku} ${d.name} ${d.lot_no} ${d.bins}`.toLowerCase();
            return teks.includes(paging.cari!.toLowerCase());
          })
        : semua;
      return reply.send({
        days,
        expired: cocok.filter((d) => d.days_left < 0).length,
        soon: cocok.filter((d) => d.days_left >= 0).length,
        sku: new Set(cocok.map((d) => d.sku)).size,
        data: cocok.slice(paging.offset, paging.offset + paging.limit),
        page: infoHalaman(paging.limit, paging.offset, cocok.length),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------------- SLOTTING ABC ----------------
  app.post('/api/v1/reports/slotting/analyze', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const body = slottingSchema.parse(req.body ?? {});
      const result = await tx((c) =>
        analyzeSlotting(c, ctx.tid, body.site_id, body.window_days ?? 30, body.apply ?? false),
      );
      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---------------- KPI EFISIENSI ----------------
  app.get('/api/v1/reports/efficiency', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'report.read');
      const query = req.query as { site_id?: string; days?: string };
      const siteId = requireSite(query.site_id);
      const days = Math.min(Math.max(Number(query.days ?? 30), 1), 365);
      const kpi = await tx((c) => efficiencyKpi(c, ctx.tid, siteId, days));
      return reply.send({ site_id: siteId, window_days: days, ...kpi });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
