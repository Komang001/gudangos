import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, tx } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { postMovement } from '../inventory/service.ts';

const completeSchema = z.object({
  to_location_id: z.string().uuid().optional(),
  note: z.string().optional(),
  client_txn_id: z.string().optional(),
});

export async function taskRoutes(app: FastifyInstance) {
  /** Antrean kerja: beranda operator ("Tugas saya"). */
  app.get('/api/v1/tasks', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const query = req.query as { status?: string; mine?: string; type?: string; limit?: string };
      const limit = Math.min(Number(query.limit ?? 50), 200);
      const rows = await q(
        `select t.id::text, t.task_type, t.status, t.priority, t.seq, t.qty, t.uom_code,
                lf.code as from_location, lt.code as to_location,
                i.sku, i.name,
                coalesce(lo.lot_no, s.serial_no) as identity,
                t.created_at, t.assigned_at, t.minutes_actual
           from task t
           left join location lf on lf.id = t.from_location_id
           left join location lt on lt.id = t.to_location_id
           left join item i on i.id = t.item_id
           left join lot lo on lo.id = t.lot_id
           left join serial s on s.id = t.serial_id
          where t.tenant_id = $1
            and ($2::text is null or t.status::text = $2::text)
            and ($3::boolean is not true or t.assignee_id = $4::uuid)
            and ($5::text is null or t.task_type::text = $5::text)
          order by t.priority asc, t.seq asc nulls last, t.created_at asc
          limit $6`,
        [ctx.tid, query.status ?? null, query.mine === 'true', ctx.sub, query.type ?? null, limit],
      );
      return reply.send({ data: rows });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /** Ambil tugas untuk diri sendiri (mencegah dua operator mengerjakan hal sama). */
  app.post('/api/v1/tasks/:id/claim', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const { id } = req.params as { id: string };
      const updated = await q<{ id: string; status: string; assignee_id: string }>(
        `update task
            set status = 'ASSIGNED', assignee_id = $2, assigned_at = now(), started_at = now()
          where id = $1 and tenant_id = $3 and status = 'OPEN'
          returning id::text, status::text, assignee_id::text`,
        [id, ctx.sub, ctx.tid],
      );
      if (!updated[0]) {
        const current = await q<{ status: string; assignee_id: string | null }>(
          `select status::text, assignee_id::text from task where id = $1 and tenant_id = $2`,
          [id, ctx.tid],
        );
        if (!current[0]) throw new HttpError(404, 'Tugas tidak ditemukan', 'not_found');
        throw new HttpError(409, `Tugas sudah diambil orang lain atau berstatus ${current[0].status}`, 'already_claimed');
      }
      return reply.send(updated[0]);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  /**
   * Selesaikan tugas. Untuk PUTAWAY: pindahkan stok dari lokasi transit ke bin tujuan,
   * tulis dua baris ledger, update posisi serial, lalu tutup task.
   */
  app.post('/api/v1/tasks/:id/complete', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'task.execute');
      const { id } = req.params as { id: string };
      const body = completeSchema.parse(req.body ?? {});

      const result = await tx(async (c) => {
        const cur = await c.query<{
          id: string; task_type: string; status: string; site_id: string; item_id: string | null;
          from_location_id: string | null; to_location_id: string | null; qty: string | null;
          uom_code: string | null; lot_id: string | null; serial_id: string | null; assignee_id: string | null;
          ref_type: string | null; ref_id: string | null;
        }>(
          `select id::text, task_type::text, status::text, site_id, item_id, from_location_id, to_location_id,
                  qty, uom_code, lot_id, serial_id, assignee_id::text, ref_type, ref_id::text
             from task where id = $1 and tenant_id = $2 for update`,
          [id, ctx.tid],
        );
        const task = cur.rows[0];
        if (!task) throw new HttpError(404, 'Tugas tidak ditemukan', 'not_found');
        if (task.status === 'COMPLETED' || task.status === 'CANCELLED') {
          throw new HttpError(409, `Tugas sudah ${task.status}`, 'invalid_state');
        }
        if (task.assignee_id && task.assignee_id !== ctx.sub) {
          throw new HttpError(403, 'Tugas ini dipegang operator lain', 'not_owner');
        }

        const toLocation = body.to_location_id ?? task.to_location_id;
        if (task.task_type === 'PUTAWAY') {
          if (!task.from_location_id || !toLocation || !task.item_id || !task.qty || !task.uom_code) {
            throw new HttpError(409, 'Data tugas putaway tidak lengkap', 'invalid_task');
          }
          const qty = Number(task.qty);
          const tracking = await c.query<{ tracking_mode: string }>(
            `select tracking_mode from item where id = $1`,
            [task.item_id],
          );
          const mode = tracking.rows[0]?.tracking_mode;
          const serialMode = mode === 'SERIAL' || mode === 'LOT_SERIAL';

          if (serialMode) {
            // Barang serial: satu unit satu baris saldo, jadi perpindahan dilakukan per nomor serial.
            const units = await c.query<{ id: string; serial_no: string }>(
              `select s.id::text, s.serial_no
                 from serial s
                 join inventory_balance b on b.serial_id = s.id
                where s.tenant_id = $1 and s.item_id = $2 and b.location_id = $3
                  and b.qty > 0 and s.status = 'IN_STOCK'
                order by s.serial_no
                limit $4`,
              [ctx.tid, task.item_id, task.from_location_id, Math.round(qty)],
            );
            if (units.rows.length !== Math.round(qty)) {
              throw new HttpError(
                409,
                `Jumlah unit serial di ${task.from_location_id} tidak sesuai (${units.rows.length}/${Math.round(qty)})`,
                'serial_mismatch',
              );
            }
            for (const unit of units.rows) {
              await postMovement(c, {
                tenantId: ctx.tid, siteId: task.site_id, itemId: task.item_id, locationId: task.from_location_id,
                lotId: task.lot_id, serialId: unit.id, movementType: 'PUTAWAY', qtyDelta: -1,
                uomCode: task.uom_code, refType: 'TASK', refId: id, userId: ctx.sub,
                clientTxnId: body.client_txn_id ? `${body.client_txn_id}:out:${unit.serial_no}` : null,
                note: 'Keluar dari lokasi transit',
              });
              await postMovement(c, {
                tenantId: ctx.tid, siteId: task.site_id, itemId: task.item_id, locationId: toLocation,
                lotId: task.lot_id, serialId: unit.id, movementType: 'PUTAWAY', qtyDelta: 1,
                uomCode: task.uom_code, refType: 'TASK', refId: id, userId: ctx.sub,
                clientTxnId: body.client_txn_id ? `${body.client_txn_id}:in:${unit.serial_no}` : null,
                note: 'Masuk bin tujuan',
              });
              await c.query(`update serial set current_location_id = $1 where id = $2`, [toLocation, unit.id]);
            }
          } else {
            await postMovement(c, {
              tenantId: ctx.tid, siteId: task.site_id, itemId: task.item_id, locationId: task.from_location_id,
              lotId: task.lot_id, serialId: task.serial_id, movementType: 'PUTAWAY', qtyDelta: -qty,
              uomCode: task.uom_code, refType: 'TASK', refId: id, userId: ctx.sub,
              clientTxnId: body.client_txn_id ? `${body.client_txn_id}:out` : null,
              note: 'Keluar dari lokasi transit',
            });
            await postMovement(c, {
              tenantId: ctx.tid, siteId: task.site_id, itemId: task.item_id, locationId: toLocation,
              lotId: task.lot_id, serialId: task.serial_id, movementType: 'PUTAWAY', qtyDelta: qty,
              uomCode: task.uom_code, refType: 'TASK', refId: id, userId: ctx.sub,
              clientTxnId: body.client_txn_id ? `${body.client_txn_id}:in` : null,
              note: 'Masuk bin tujuan',
            });
          }
        }

        if (task.task_type === 'PICK') {
          if (!task.from_location_id || !toLocation || !task.item_id || !task.qty || !task.uom_code) {
            throw new HttpError(409, 'Data tugas picking tidak lengkap', 'invalid_task');
          }
          const qty = Number(task.qty);

          // Reservasi dilepas bersamaan dengan barang keluar dari bin, agar qty_reserved tidak menggantung.
          await c.query(
            `update inventory_balance set qty_reserved = greatest(0, qty_reserved - $1)
              where site_id = $2 and location_id = $3 and item_id = $4
                and coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
                and coalesce(serial_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($6::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
            [qty, task.site_id, task.from_location_id, task.item_id, task.lot_id, task.serial_id],
          );
          await postMovement(c, {
            tenantId: ctx.tid, siteId: task.site_id, itemId: task.item_id, locationId: task.from_location_id,
            lotId: task.lot_id, serialId: task.serial_id, movementType: 'PICK', qtyDelta: -qty,
            uomCode: task.uom_code, refType: 'TASK', refId: id, userId: ctx.sub,
            clientTxnId: body.client_txn_id ? `${body.client_txn_id}:out` : null,
            note: 'Diambil dari bin',
          });
          await postMovement(c, {
            tenantId: ctx.tid, siteId: task.site_id, itemId: task.item_id, locationId: toLocation,
            lotId: task.lot_id, serialId: task.serial_id, movementType: 'PICK', qtyDelta: qty,
            uomCode: task.uom_code, refType: 'TASK', refId: id, userId: ctx.sub,
            clientTxnId: body.client_txn_id ? `${body.client_txn_id}:in` : null,
            note: 'Tiba di area packing',
          });

          if (task.serial_id) {
            await c.query(`update serial set status = 'PICKED', current_location_id = $1 where id = $2`, [
              toLocation, task.serial_id,
            ]);
          }
          if (task.ref_type === 'ALLOCATION' && task.ref_id) {
            const alloc = await c.query<{ order_line_id: string }>(
              `update allocation set status = 'PICKED' where id = $1 and status = 'ALLOCATED'
               returning order_line_id::text`,
              [task.ref_id],
            );
            if (!alloc.rows[0]) {
              throw new HttpError(409, 'Alokasi sudah dipicking atau dibatalkan', 'invalid_state');
            }
            await c.query(`update order_line set qty_picked = qty_picked + $1 where id = $2`, [
              qty, alloc.rows[0].order_line_id,
            ]);
          }
        }

        const upd = await c.query<{ id: string; status: string; minutes_actual: string | null }>(
          `update task
              set status = 'COMPLETED',
                  completed_at = now(),
                  started_at = coalesce(started_at, now()),
                  assignee_id = coalesce(assignee_id, $2),
                  note = coalesce($3, note)
            where id = $1
            returning id::text, status::text, minutes_actual::text`,
          [id, ctx.sub, body.note ?? null],
        );

        await c.query(
          `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
           values ($1,$2,'task.complete','task',$3,$4::jsonb,$5::inet)`,
          [ctx.tid, ctx.sub, id, JSON.stringify({ task_type: task.task_type, to_location: toLocation }), req.ip],
        );

        return upd.rows[0]!;
      });

      return reply.send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  return app;
}
