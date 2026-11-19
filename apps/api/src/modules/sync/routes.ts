import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1, tx } from '../../db.ts';
import { authenticate, requirePerm, sendError } from '../../http.ts';
import { completeTaskInTx, recordCountInTx } from '../tasks/service.ts';

/**
 * Sinkronisasi offline dari perangkat lapangan.
 *
 * Kontrak penting:
 *  - Satu batch diproses dalam SATU transaksi DB: sukses semua, atau tidak sama sekali.
 *  - `batch_uuid` unik per tenant: kirim ulang batch yang sama tidak menggandakan stok.
 *  - Setiap operasi membawa `client_txn_id` yang juga dipakai sebagai kunci idempotensi ledger,
 *    jadi operasi yang terulang di batch berbeda tetap tidak menulis stok dua kali.
 */
const opSchema = z.object({
  client_txn_id: z.string().min(4),
  type: z.enum(['TASK_COMPLETE', 'COUNT_RECORD']),
  payload: z.record(z.unknown()),
});

const syncSchema = z.object({
  batch_uuid: z.string().min(8),
  device_code: z.string().optional(),
  operations: z.array(opSchema).min(1).max(100),
});

export async function syncRoutes(app: FastifyInstance) {
  app.post('/api/v1/sync/batch', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const body = syncSchema.parse(req.body);

      // Batch yang sudah pernah diterima: kembalikan hasil lama, jangan diproses ulang.
      const prior = await q1<{ status: string; applied_at: string | null; error_detail: unknown }>(
        `select status, applied_at, error_detail from sync_batch where tenant_id = $1 and batch_uuid = $2`,
        [ctx.tid, body.batch_uuid],
      );
      if (prior) {
        return reply.send({
          batch_uuid: body.batch_uuid,
          duplicate: true,
          status: prior.status,
          applied_at: prior.applied_at,
          note: 'Batch ini sudah pernah diproses. Tidak ada perubahan stok baru.',
        });
      }

      const results = await tx(async (c) => {
        const batch = await c.query<{ id: string }>(
          `insert into sync_batch (tenant_id, batch_uuid, item_count, status)
           values ($1,$2,$3,'RECEIVED') returning id::text`,
          [ctx.tid, body.batch_uuid, body.operations.length],
        );
        const batchId = batch.rows[0]!.id;
        const actor = { tenantId: ctx.tid, userId: ctx.sub, ip: req.ip };
        const applied: { client_txn_id: string; type: string; result: unknown }[] = [];

        try {
          for (const op of body.operations) {
            if (op.type === 'TASK_COMPLETE') {
              const payload = op.payload as {
                task_id?: string; to_location_id?: string; note?: string;
                scanned_location?: string; scanned_item?: string; scanned_serial?: string;
                qty_picked?: number; short_reason?: string;
                scanned_to_location?: string; scanned_serials?: string[];
              };
              if (!payload.task_id) throw new Error('task_id wajib untuk TASK_COMPLETE');
              const out = await completeTaskInTx(c, actor, payload.task_id, {
                to_location_id: payload.to_location_id,
                note: payload.note,
                client_txn_id: op.client_txn_id,
                scanned_location: payload.scanned_location,
                scanned_item: payload.scanned_item,
                scanned_serial: payload.scanned_serial,
                qty_picked: payload.qty_picked,
                short_reason: payload.short_reason,
                scanned_to_location: payload.scanned_to_location,
                scanned_serials: payload.scanned_serials,
              });
              applied.push({ client_txn_id: op.client_txn_id, type: op.type, result: out });
            } else {
              const payload = op.payload as { count_id?: string; line_id?: string; counted_qty?: number };
              if (!payload.count_id || !payload.line_id || typeof payload.counted_qty !== 'number') {
                throw new Error('count_id, line_id, counted_qty wajib untuk COUNT_RECORD');
              }
              const out = await recordCountInTx(c, actor, payload.count_id, payload.line_id, payload.counted_qty);
              applied.push({ client_txn_id: op.client_txn_id, type: op.type, result: out });
            }
          }
        } catch (err) {
          const message = (err as Error).message;
          await c.query(
            `update sync_batch set status = 'REJECTED', error_detail = $2::jsonb where id = $1`,
            [batchId, JSON.stringify({ message, applied_before_error: applied.length })],
          );
          throw err; // rollback seluruh batch
        }

        await c.query(
          `update sync_batch set status = 'APPLIED', applied_at = now(), item_count = $2 where id = $1`,
          [batchId, applied.length],
        );
        return applied;
      });

      return reply.send({
        batch_uuid: body.batch_uuid,
        duplicate: false,
        status: 'APPLIED',
        applied: results.length,
        results,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Status batch terakhir perangkat — dipakai layar "sinkronisasi" untuk audit. */
  app.get('/api/v1/sync/batches', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const rows = await q(
        `select batch_uuid, status, item_count, received_at, applied_at, error_detail
           from sync_batch where tenant_id = $1 order by received_at desc limit 50`,
        [ctx.tid],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
