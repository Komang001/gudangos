import { type FastifyInstance } from 'fastify';
import { q, q1 } from '../../db.ts';
import { authenticate, requirePerm, sendError } from '../../http.ts';
import { runBackup } from '../../maintenance/backup.ts';

/** Status operasional & backup untuk dashboard: "kapan terakhir aman?" */
export async function adminRoutes(app: FastifyInstance) {
  app.get('/api/v1/admin/status', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const db = await q1<{ size: string; tables: string; version: string }>(
        `select pg_size_pretty(pg_database_size(current_database())) as size,
                (select count(*)::text from information_schema.tables where table_schema = 'public') as tables,
                current_setting('server_version') as version`,
      );
      const lastOk = await q1<{ started_at: string | null; size_bytes: string | null; detail: string | null }>(
        `select started_at::text, size_bytes::text, detail from backup_run where ok order by started_at desc limit 1`,
      );
      const lastAny = await q1<{ started_at: string; ok: boolean; detail: string | null }>(
        `select started_at::text, ok, detail from backup_run order by started_at desc limit 1`,
      );
      const counts = await q1<Record<string, string>>(
        `select (select count(*)::text from stock_ledger) as ledger,
                (select count(*)::text from audit_log) as audit,
                (select count(*)::text from item) as item,
                (select count(*)::text from sales_order where status in ('OPEN','IN_PROGRESS','PARTIAL')) as order_open,
                (select count(*)::text from task where status in ('OPEN','ASSIGNED','IN_PROGRESS')) as task_open`,
      );
      const jamSejakBackup = lastOk?.started_at
        ? (Date.now() - new Date(lastOk.started_at).getTime()) / 3_600_000
        : null;

      return reply.send({
        uptime_detik: Math.round(process.uptime()),
        database: db,
        backup: {
          terakhir_sukses: lastOk?.started_at ?? null,
          ukuran_byte: lastOk?.size_bytes ? Number(lastOk.size_bytes) : null,
          jam_sejak_backup: jamSejakBackup === null ? null : Number(jamSejakBackup.toFixed(1)),
          status: jamSejakBackup === null ? 'BELUM_PERNAH' : jamSejakBackup > 26 ? 'TERLAMBAT' : 'AMAN',
          percobaan_terakhir: lastAny ?? null,
        },
        counts,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/v1/admin/backups', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const query = req.query as { limit?: string };
      const limit = Math.min(Number(query.limit ?? 30), 100);
      const rows = await q(
        `select b.id::text, b.started_at, b.finished_at, b.ok, b.trigger_by,
                b.size_bytes::text, b.file_path, b.detail, u.full_name as actor
           from backup_run b left join app_user u on u.id = b.actor_user_id
          order by b.started_at desc limit $1`,
        [limit],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Jalankan backup sekarang (mis. sebelum import besar atau migrasi). */
  app.post('/api/v1/admin/backups', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const result = await runBackup({ triggerBy: 'MANUAL', userId: ctx.sub });
      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'backup.run','database',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, result.id, JSON.stringify(result), req.ip],
      ).catch(() => undefined);
      return reply.status(result.ok ? 201 : 500).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
