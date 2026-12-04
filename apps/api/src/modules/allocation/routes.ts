import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, q1 } from '../../db.ts';
import { authenticate, HttpError, requirePerm, sendError } from '../../http.ts';
import { URUTAN_STRATEGI, type StrategiAlokasi } from '../outbound/service.ts';

/**
 * Strategi pengambilan stok (FEFO / FIFO / LIFO / NEAREST / CONSOLIDATE).
 *
 * Kenapa ada endpoint sendiri:
 *  - **policy**: strategi adalah data per gudang, bisa diubah tanpa deploy. Default FEFO.
 *  - **compare**: supervisor dan operator bisa melihat *perbandingan* urutan ketiga strategi
 *    untuk barang yang sama — jadi keputusan "pakai FIFO atau FEFO" diambil dengan melihat
 *    akibatnya, bukan dari teori.
 *
 * Perbandingan dihitung dari data yang sama yang dipakai mesin alokasi (expiry, received_at,
 * pick_order), sehingga tidak mungkin berbeda dari hasil picking sebenarnya.
 */

type Slot = {
  location_id: string;
  location_code: string;
  zone_code: string;
  qty: string;
  expiry_date: string | null;
  received_at: string;
  lot_no: string | null;
  serial_no: string | null;
  pick_order: number | null;
};

const policySchema = z.object({
  site_id: z.string().uuid(),
  strategy: z.enum(['FEFO', 'FIFO', 'LIFO', 'NEAREST_LOCATION', 'CONSOLIDATE']),
  name: z.string().min(3).max(80).optional(),
});

const waktu = (v: string | null): number => (v ? Date.parse(v) : Number.POSITIVE_INFINITY);
const rute = (v: number | null): number => v ?? 9999;

/** Urutan sama dengan `URUTAN_STRATEGI` di mesin alokasi, diterapkan di sini untuk perbandingan. */
function urutkan(slots: Slot[], strategi: StrategiAlokasi): Slot[] {
  const salinan = [...slots];

  switch (strategi) {
    case 'FIFO':
      return salinan.sort((a, b) => waktu(a.received_at) - waktu(b.received_at) || rute(a.pick_order) - rute(b.pick_order));
    case 'LIFO':
      return salinan.sort((a, b) => waktu(b.received_at) - waktu(a.received_at) || rute(a.pick_order) - rute(b.pick_order));
    case 'NEAREST_LOCATION':
      return salinan.sort((a, b) => rute(a.pick_order) - rute(b.pick_order) || waktu(a.received_at) - waktu(b.received_at));
    case 'CONSOLIDATE':
      return salinan.sort((a, b) => Number(b.qty) - Number(a.qty) || rute(a.pick_order) - rute(b.pick_order));
    case 'FEFO':
    default:
      return salinan.sort(
        (a, b) =>
          waktu(a.expiry_date) - waktu(b.expiry_date) ||
          waktu(a.received_at) - waktu(b.received_at) ||
          rute(a.pick_order) - rute(b.pick_order),
      );
  }
}

/** Strategi yang sedang berlaku di gudang; FEFO kalau belum ada policy aktif. */
async function strategiAktif(siteId: string): Promise<StrategiAlokasi> {
  const baris = await q1<{ strategy: string }>(
    `select strategy::text as strategy
       from allocation_policy
      where site_id = $1 and is_active
      order by priority asc, name asc
      limit 1`,
    [siteId],
  );
  const s = baris?.strategy as StrategiAlokasi | undefined;
  return s && s in URUTAN_STRATEGI ? s : 'FEFO';
}

export async function allocationRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------- policy -----
  app.get('/api/v1/allocation/policy', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string };
      if (!query.site_id) throw new HttpError(400, 'site_id wajib diisi', 'missing_site');

      const aktif = await q<{ name: string; strategy: string; priority: number; is_active: boolean }>(
        `select name, strategy::text as strategy, priority, is_active
           from allocation_policy
          where site_id = $1
          order by is_active desc, priority asc, name asc`,
        [query.site_id],
      );
      return reply.send({
        site_id: query.site_id,
        strategy: await strategiAktif(query.site_id),
        policies: aktif,
        pilihan: Object.keys(URUTAN_STRATEGI),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put('/api/v1/allocation/policy', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'settings.policy');
      const body = policySchema.parse(req.body ?? {});
      const nama = body.name ?? `Strategi ${body.strategy}`;

      const hasil = await q<{ id: string; strategy: string }>(
        `insert into allocation_policy (tenant_id, site_id, name, priority, strategy, is_active)
         values ($1,$2,$3,100,$4::allocation_strategy,true)
         on conflict (site_id, name) do update set strategy = excluded.strategy, is_active = true
         returning id::text, strategy::text as strategy`,
        [ctx.tid, body.site_id, nama, body.strategy],
      );

      // hanya satu policy aktif per gudang: yang lain dimatikan supaya urutannya pasti
      await q(
        `update allocation_policy set is_active = false
          where site_id = $1 and id <> $2`,
        [body.site_id, hasil[0]!.id],
      );

      await q(
        `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data, ip_address)
         values ($1,$2,'allocation.policy','allocation_policy',$3,$4::jsonb,$5::inet)`,
        [ctx.tid, ctx.sub, hasil[0]!.id, JSON.stringify({ strategy: body.strategy, name: nama }), req.ip],
      );

      return reply.send({ id: hasil[0]!.id, strategy: hasil[0]!.strategy, name: nama });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ------------------------------------------------------------ compare -----
  app.get('/api/v1/allocation/compare', async (req, reply) => {
    try {
      const ctx = await authenticate(req);
      requirePerm(ctx, 'inventory.read');
      const query = req.query as { site_id?: string; item_id?: string; qty?: string };
      if (!query.site_id || !query.item_id) {
        throw new HttpError(400, 'site_id dan item_id wajib diisi', 'missing_parameter');
      }

      const slots = await q<Slot>(
        `select b.location_id::text, loc.code as location_code, z.code as zone_code,
                (b.qty - b.qty_reserved)::text as qty,
                to_char(l.expiry_date, 'YYYY-MM-DD') as expiry_date,
                b.received_at::text as received_at,
                l.lot_no, s.serial_no, loc.pick_order
           from inventory_balance b
           join location loc on loc.id = b.location_id
           join zone z on z.id = loc.zone_id
           left join lot l on l.id = b.lot_id
           left join serial s on s.id = b.serial_id
          where b.site_id = $1 and b.item_id = $2
            and b.quality = 'GOOD'
            and (b.qty - b.qty_reserved) > 0
            and (b.serial_id is null or s.status = 'IN_STOCK')`,
        [query.site_id, query.item_id],
      );

      const item = await q<{ sku: string; name: string; tracking_mode: string }>(
        `select sku, name, tracking_mode::text as tracking_mode from item where id = $1 and tenant_id = $2`,
        [query.item_id, ctx.tid],
      );
      if (!item[0]) throw new HttpError(404, 'Barang tidak ditemukan', 'item_not_found');

      const aktif = await strategiAktif(query.site_id);

      const butuh = query.qty ? Number(query.qty) : null;
      const daftar = (strategi: StrategiAlokasi) => {
        const urut = urutkan(slots, strategi);
        let sisa = butuh;
        return urut.map((s, i) => {
          const ambil = sisa === null ? Number(s.qty) : Math.max(0, Math.min(Number(s.qty), sisa ?? 0));
          if (sisa !== null) sisa = Math.max(0, sisa - ambil);
          return {
            urutan: i + 1,
            bin: s.location_code,
            zona: s.zone_code,
            tersedia: Number(s.qty),
            akan_diambil: ambil,
            kedaluwarsa: s.expiry_date,
            masuk: s.received_at,
            lot: s.lot_no,
            seri: s.serial_no,
          };
        });
      };

      return reply.send({
        item: item[0],
        strategy: aktif,
        qty_diminta: butuh,
        jumlah_slot: slots.length,
        urutan: {
          FEFO: daftar('FEFO'),
          FIFO: daftar('FIFO'),
          LIFO: daftar('LIFO'),
        },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
