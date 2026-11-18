import type pg from 'pg';
import { HttpError } from '../../http.ts';

// ---------------------------------------------------------------------------
// 1. REPLENISHMENT — isi ulang bin picking dari stok cadangan
// ---------------------------------------------------------------------------
export type ReplenishSuggestion = {
  item_id: string;
  sku: string;
  pick_qty: number;
  min_qty: number;
  max_qty: number;
  needed: number;
  source: { location_id: string; code: string; lot_id: string | null; lot_no: string | null; available: number }[];
  target: { location_id: string; code: string } | null;
  taskable_qty: number;
};

/**
 * Hitung kebutuhan isi ulang TANPA menulis apa pun.
 * Stok picking = total qty GOOD di zona tujuan (default zona PICKING).
 * Sumber = stok GOOD di zona lain yang belum direservasi, urut FEFO lalu rute terdekat.
 */
export async function replenishSuggestions(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
): Promise<ReplenishSuggestion[]> {
  const policies = await c.query<{
    item_id: string; sku: string; tracking_mode: string; min_qty: number; max_qty: number;
    source_zone_id: string | null; target_zone_id: string | null;
  }>(
    `select p.item_id::text, i.sku, i.tracking_mode::text, p.min_qty::float8, p.max_qty::float8,
            p.source_zone_id::text, p.target_zone_id::text
       from replenishment_policy p
       join item i on i.id = p.item_id
      where p.tenant_id = $1 and p.site_id = $2 and p.is_active
      order by i.sku`,
    [tenantId, siteId],
  );

  const out: ReplenishSuggestion[] = [];

  for (const p of policies.rows) {
    const targetZone =
      p.target_zone_id ??
      (
        await c.query<{ id: string }>(
          `select id::text from zone where site_id = $1 and purpose = 'PICKING' order by code limit 1`,
          [siteId],
        )
      ).rows[0]?.id;

    if (!targetZone) continue;

    const pick = await c.query<{ qty: number }>(
      `select coalesce(sum(b.qty), 0)::float8 as qty
         from inventory_balance b
         join location l on l.id = b.location_id
        where b.site_id = $1 and b.item_id = $2 and b.quality = 'GOOD' and l.zone_id = $3`,
      [siteId, p.item_id, targetZone],
    );
    const pickQty = Number(pick.rows[0]?.qty ?? 0);
    if (pickQty >= Number(p.min_qty)) continue;

    const needed = Number(p.max_qty) - pickQty;

    const sources = await c.query<{
      location_id: string; code: string; lot_id: string | null; lot_no: string | null; available: number;
    }>(
      `select b.location_id::text, l.code, b.lot_id::text, lo.lot_no,
              (b.qty - b.qty_reserved)::float8 as available
         from inventory_balance b
         join location loc on loc.id = b.location_id
         join location l on l.id = b.location_id
         left join lot lo on lo.id = b.lot_id
        where b.site_id = $1 and b.item_id = $2 and b.quality = 'GOOD'
          and (b.qty - b.qty_reserved) > 0
          and loc.zone_id <> $3
          and ($4::uuid is null or loc.zone_id = $4::uuid)
        order by lo.expiry_date asc nulls last, loc.pick_order asc
        limit 10`,
      [siteId, p.item_id, targetZone, p.source_zone_id],
    );

    const target = await c.query<{ location_id: string; code: string }>(
      `select b.location_id::text, l.code
         from inventory_balance b join location l on l.id = b.location_id
        where b.site_id = $1 and b.item_id = $2 and l.zone_id = $3
        order by b.qty asc, l.pick_order asc
        limit 1`,
      [siteId, p.item_id, targetZone],
    );

    const targetBin =
      target.rows[0] ??
      (
        await c.query<{ location_id: string; code: string }>(
          `select l.id::text as location_id, l.code from location l
            where l.zone_id = $1 and l.is_active order by l.pick_order asc limit 1`,
          [targetZone],
        )
      ).rows[0] ??
      null;

    const taskable = Math.min(
      needed,
      sources.rows.reduce((s, r) => s + Number(r.available), 0),
    );

    out.push({
      item_id: p.item_id,
      sku: p.sku,
      pick_qty: pickQty,
      min_qty: Number(p.min_qty),
      max_qty: Number(p.max_qty),
      needed,
      source: sources.rows,
      target: targetBin ? { location_id: targetBin.location_id, code: targetBin.code } : null,
      taskable_qty: taskable,
    });
  }

  return out;
}

export type ReplenishCreated = {
  task_id: string;
  sku: string;
  qty: number;
  from: string;
  to: string;
};

/** Buat task REPLENISH dari saran di atas. Tidak memindahkan stok sampai task diselesaikan. */
export async function createReplenishTasks(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
  userId: string,
  suggestions: ReplenishSuggestion[],
): Promise<ReplenishCreated[]> {
  const created: ReplenishCreated[] = [];

  for (const s of suggestions) {
    if (!s.target || s.taskable_qty <= 0) continue;
    let remaining = s.taskable_qty;

    for (const src of s.source) {
      if (remaining <= 0) break;
      const qty = Math.min(remaining, Number(src.available));
      if (qty <= 0) continue;

      const item = await c.query<{ base_uom: string }>(`select base_uom from item where id = $1`, [s.item_id]);
      const uom = item.rows[0]?.base_uom ?? 'PCS';

      const task = await c.query<{ id: string }>(
        `insert into task (tenant_id, site_id, task_type, status, priority, ref_type,
                           from_location_id, to_location_id, item_id, lot_id, qty, uom_code, seq)
         values ($1,$2,'REPLENISH','OPEN',60,'REPLENISHMENT',$3,$4,$5,$6,$7,$8,
                 coalesce((select max(seq) from task where site_id=$2 and status='OPEN'),0)+1)
         returning id::text`,
        [tenantId, siteId, src.location_id, s.target.location_id, s.item_id, src.lot_id, qty, uom],
      );

      created.push({
        task_id: task.rows[0]!.id,
        sku: s.sku,
        qty,
        from: src.code,
        to: s.target.code,
      });
      remaining -= qty;
    }
  }

  if (created.length > 0) {
    await c.query(
      `insert into audit_log (tenant_id, actor_user_id, action, entity_type, entity_id, after_data)
       values ($1,$2,'replenishment.run','task',$3,$4::jsonb)`,
      [tenantId, userId, created[0]!.task_id, JSON.stringify({ tasks: created.length })],
    );
  }

  return created;
}

// ---------------------------------------------------------------------------
// 2. TASK INTERLEAVING — pilih tugas berikutnya berdasarkan jarak + prioritas
// ---------------------------------------------------------------------------
export type NextTask = {
  task_id: string;
  task_type: string;
  sku: string | null;
  from_location: string | null;
  to_location: string | null;
  qty: number;
  priority: number;
  score: number;
  reason: string;
};

/**
 * Skor = prioritas + jarak berjalan (pick_order) dari posisi operator sekarang.
 * Tujuan: meminimalkan langkah kosong antar tugas, bukan sekadar FIFO.
 */
export async function pickNextTask(
  c: pg.PoolClient,
  tenantId: string,
  userId: string,
  fromLocationCode?: string,
): Promise<NextTask | null> {
  let currentPickOrder: number | null = null;
  if (fromLocationCode) {
    const loc = await c.query<{ pick_order: number }>(
      `select l.pick_order from location l join site s on s.id = l.site_id
        where s.tenant_id = $1 and upper(l.code) = upper($2) limit 1`,
      [tenantId, fromLocationCode],
    );
    currentPickOrder = loc.rows[0]?.pick_order ?? null;
  }

  const rows = await c.query<{
    id: string; task_type: string; sku: string | null; from_code: string | null; to_code: string | null;
    qty: number; priority: number; assignee_id: string | null; from_pick_order: number | null;
  }>(
    `select t.id::text, t.task_type::text, i.sku, lf.code as from_code, lt.code as to_code,
            coalesce(t.qty, 0)::float8 as qty, t.priority, t.assignee_id::text,
            lf.pick_order as from_pick_order
       from task t
       left join item i on i.id = t.item_id
       left join location lf on lf.id = t.from_location_id
       left join location lt on lt.id = t.to_location_id
      where t.tenant_id = $1
        and t.status in ('OPEN','ASSIGNED')
        and (t.assignee_id is null or t.assignee_id = $2)
      order by t.created_at
      limit 200`,
    [tenantId, userId],
  );

  if (rows.rows.length === 0) return null;

  let best: { row: (typeof rows.rows)[number]; score: number; reason: string } | null = null;

  for (const row of rows.rows) {
    const mine = row.assignee_id === userId;
    const distance =
      currentPickOrder !== null && row.from_pick_order !== null
        ? Math.abs(Number(row.from_pick_order) - currentPickOrder)
        : 0;

    // Tugas yang sudah dipegang sendiri selalu didahulukan (hindari pekerjaan menggantung).
    const score = (mine ? -1000 : 0) + Number(row.priority) + distance;

    const reason = mine
      ? 'sudah Anda ambil'
      : distance > 0
        ? `terdekat dari posisi Anda (${distance} langkah rute)`
        : 'prioritas tertinggi';

    if (!best || score < best.score) best = { row, score, reason };
  }

  if (!best) return null;
  return {
    task_id: best.row.id,
    task_type: best.row.task_type,
    sku: best.row.sku,
    from_location: best.row.from_code,
    to_location: best.row.to_code,
    qty: Number(best.row.qty),
    priority: Number(best.row.priority),
    score: best.score,
    reason: best.reason,
  };
}

// ---------------------------------------------------------------------------
// 3. PERINGATAN KEDALUWARSA (FEFO risk)
// ---------------------------------------------------------------------------
export type ExpiringLot = {
  sku: string;
  name: string;
  lot_no: string;
  expiry_date: string;
  days_left: number;
  qty: number;
  bins: string;
};

export async function expiringLots(
  c: pg.PoolClient,
  tenantId: string,
  days: number,
  siteId?: string,
): Promise<ExpiringLot[]> {
  const res = await c.query<ExpiringLot>(
    `select i.sku, i.name, lo.lot_no, to_char(lo.expiry_date, 'YYYY-MM-DD') as expiry_date,
            (lo.expiry_date - current_date) as days_left,
            sum(b.qty)::float8 as qty,
            string_agg(distinct l.code, ',' order by l.code) as bins
       from lot lo
       join item i on i.id = lo.item_id
       join inventory_balance b on b.lot_id = lo.id and b.qty > 0
       join location l on l.id = b.location_id
      where lo.tenant_id = $1
        and lo.expiry_date is not null
        and lo.expiry_date <= current_date + ($2::int)
        and ($3::uuid is null or b.site_id = $3::uuid)
      group by i.sku, i.name, lo.lot_no, lo.expiry_date
      order by lo.expiry_date asc, i.sku`,
    [tenantId, days, siteId ?? null],
  );
  return res.rows.map((r) => ({ ...r, qty: Number(r.qty), days_left: Number(r.days_left) }));
}

// ---------------------------------------------------------------------------
// 4. SLOTTING ABC — barang cepat harus dekat pintu
// ---------------------------------------------------------------------------
export type SlottingAnalysis = {
  window_days: number;
  items: {
    sku: string;
    picks: number;
    qty: number;
    share: number;
    cumulative: number;
    abc: 'A' | 'B' | 'C';
    current_pick_order: number | null;
    bins: string;
    recommendation: string | null;
  }[];
  moved_to_a: number;
};

/**
 * Kelas A = 80% volume picking, B = 80–95%, C = sisanya.
 * Rekomendasi diberikan bila barang kelas A berada di rute jauh (pick_order di atas median).
 */
export async function analyzeSlotting(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
  windowDays = 30,
  apply = false,
): Promise<SlottingAnalysis> {
  const picks = await c.query<{
    item_id: string; sku: string; picks: string; qty: number; bins: string | null; min_pick_order: number | null;
  }>(
    `select i.id::text as item_id, i.sku,
            count(*)::text as picks,
            sum(abs(sl.qty_delta))::float8 as qty,
            string_agg(distinct l.code, ',') as bins,
            min(l.pick_order) as min_pick_order
       from stock_ledger sl
       join item i on i.id = sl.item_id
       left join location l on l.id = sl.location_id
       left join zone z on z.id = l.zone_id
      where sl.tenant_id = $1 and sl.site_id = $2
        and sl.movement_type = 'PICK'
        and sl.occurred_at > now() - ($3::int || ' days')::interval
        -- hanya bin penyimpanan/picking: lokasi staging & dock ber-pick_order 0
        -- dan kalau ikut dihitung, semua barang terlihat "dekat pintu".
        and (z.purpose in ('STORAGE', 'PICKING') or z.id is null)
      group by i.id, i.sku
      order by sum(abs(sl.qty_delta)) desc`,
    [tenantId, siteId, windowDays],
  );

  const total = picks.rows.reduce((s, r) => s + Number(r.qty), 0);
  const orders = picks.rows
    .map((r) => Number(r.min_pick_order))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  const median =
    orders.length === 0
      ? 0
      : orders.length % 2 === 1
        ? orders[Math.floor(orders.length / 2)]!
        : (orders[orders.length / 2 - 1]! + orders[orders.length / 2]!) / 2;

  let cumulative = 0;
  let movedToA = 0;
  const items: SlottingAnalysis['items'] = [];

  for (const r of picks.rows) {
    const qty = Number(r.qty);
    const share = total > 0 ? qty / total : 0;
    // Kelas ditentukan oleh posisi SEBELUM item ini: satu barang yang mendominasi
    // 95% volume adalah kelas A, bukan C.
    const before = cumulative;
    cumulative += share;
    const abc: 'A' | 'B' | 'C' = before < 0.8 ? 'A' : before < 0.95 ? 'B' : 'C';
    const pickOrder = r.min_pick_order === null ? null : Number(r.min_pick_order);

    let recommendation: string | null = null;
    if (abc === 'A' && pickOrder !== null && pickOrder > median) {
      recommendation = `Barang cepat (kelas A) berada di rute ${pickOrder} — pindahkan ke bin dengan pick_order ≤ ${median}.`;
    } else if (abc === 'C' && pickOrder !== null && pickOrder <= median) {
      recommendation = `Barang lambat (kelas C) menempati rute dekat pintu — pindahkan ke area belakang.`;
    }

    items.push({
      sku: r.sku,
      picks: Number(r.picks),
      qty,
      share: Number(share.toFixed(4)),
      cumulative: Number(cumulative.toFixed(4)),
      abc,
      current_pick_order: pickOrder,
      bins: r.bins ?? '',
      recommendation,
    });

    if (apply) {
      await c.query(
        `update location set abc_class = $1
          where id in (
            select distinct b.location_id from inventory_balance b
             where b.tenant_id = $2 and b.site_id = $3 and b.item_id = $4 and b.qty > 0
          )`,
        [abc, tenantId, siteId, r.item_id],
      );
      if (abc === 'A') movedToA += 1;
    }
  }

  if (apply) {
    await c.query(
      `insert into slotting_run (tenant_id, site_id, window_days, items_rated, detail)
       values ($1,$2,$3,$4,$5::jsonb)`,
      [tenantId, siteId, windowDays, items.length, JSON.stringify({ a: movedToA, median_pick_order: median })],
    );
  }

  return { window_days: windowDays, items, moved_to_a: movedToA };
}

// ---------------------------------------------------------------------------
// 5. KPI EFISIENSI
// ---------------------------------------------------------------------------
export type EfficiencyKpi = {
  dock_to_stock: { receipts: number; avg_minutes: number | null; worst_minutes: number | null };
  picking: { tasks_done: number; lines_per_hour: number | null; avg_minutes: number | null; vs_standard_pct: number | null };
  backlog: { task_type: string; open: number; in_progress: number }[];
  accuracy: { count_lines: number; variance_lines: number; variance_pct: number | null };
  adjustments: { posted: number; qty_total: number };
};

export async function efficiencyKpi(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
  windowDays = 30,
): Promise<EfficiencyKpi> {
  const d2s = await c.query<{ receipts: string; avg_minutes: number | null; worst: number | null }>(
    `select count(*)::text as receipts,
            round(avg(extract(epoch from (received_at - created_at)) / 60.0)::numeric, 1)::float8 as avg_minutes,
            round(max(extract(epoch from (received_at - created_at)) / 60.0)::numeric, 1)::float8 as worst
       from receipt
      where tenant_id = $1 and site_id = $2 and received_at is not null
        and created_at > now() - ($3::int || ' days')::interval`,
    [tenantId, siteId, windowDays],
  );

  const pick = await c.query<{ tasks_done: string; total_minutes: number | null; avg_minutes: number | null }>(
    `select count(*)::text as tasks_done,
            sum(coalesce(minutes_actual, 0))::float8 as total_minutes,
            round(avg(coalesce(minutes_actual, 0))::numeric, 1)::float8 as avg_minutes
       from task
      where tenant_id = $1 and site_id = $2 and task_type = 'PICK'
        and status = 'COMPLETED' and completed_at > now() - ($3::int || ' days')::interval`,
    [tenantId, siteId, windowDays],
  );

  const standard = await c.query<{ seconds_per_unit: number }>(
    `select seconds_per_unit::float8 from labor_standard where tenant_id = $1 and task_type = 'PICK'`,
    [tenantId],
  );
  const pickTasks = Number(pick.rows[0]?.tasks_done ?? 0);
  const pickMinutes = Number(pick.rows[0]?.total_minutes ?? 0);
  const stdSeconds = Number(standard.rows[0]?.seconds_per_unit ?? 0);
  const stdMinutes = (pickTasks * stdSeconds) / 60;
  const vsStandard =
    stdMinutes > 0 && pickMinutes > 0 ? Number(((stdMinutes / pickMinutes) * 100).toFixed(0)) : null;

  const backlog = await c.query<{ task_type: string; open: string; in_progress: string }>(
    `select task_type::text,
            count(*) filter (where status = 'OPEN')::text as open,
            count(*) filter (where status in ('ASSIGNED','IN_PROGRESS'))::text as in_progress
       from task where tenant_id = $1 and site_id = $2
      group by task_type order by task_type`,
    [tenantId, siteId],
  );

  const acc = await c.query<{ total: string; variance: string }>(
    `select count(*)::text as total,
            count(*) filter (where variance <> 0)::text as variance
       from cycle_count_line l
       join cycle_count c on c.id = l.count_id
      where c.tenant_id = $1 and c.site_id = $2 and l.counted_qty is not null
        and c.created_at > now() - ($3::int || ' days')::interval`,
    [tenantId, siteId, windowDays],
  );

  const adj = await c.query<{ posted: string; qty_total: number | null }>(
    `select count(*)::text as posted, coalesce(sum(abs(l.qty_delta)), 0)::float8 as qty_total
       from inventory_adjustment a
       join inventory_adjustment_line l on l.adjustment_id = a.id
      where a.tenant_id = $1 and a.site_id = $2 and a.status = 'POSTED'
        and a.created_at > now() - ($3::int || ' days')::interval`,
    [tenantId, siteId, windowDays],
  );

  const totalLines = Number(acc.rows[0]?.total ?? 0);
  const varianceLines = Number(acc.rows[0]?.variance ?? 0);

  return {
    dock_to_stock: {
      receipts: Number(d2s.rows[0]?.receipts ?? 0),
      avg_minutes: d2s.rows[0]?.avg_minutes ?? null,
      worst_minutes: d2s.rows[0]?.worst ?? null,
    },
    picking: {
      tasks_done: pickTasks,
      lines_per_hour: pickMinutes > 0 ? Number(((pickTasks / pickMinutes) * 60).toFixed(0)) : null,
      avg_minutes: pick.rows[0]?.avg_minutes ?? null,
      vs_standard_pct: vsStandard,
    },
    backlog: backlog.rows.map((r) => ({
      task_type: r.task_type,
      open: Number(r.open),
      in_progress: Number(r.in_progress),
    })),
    accuracy: {
      count_lines: totalLines,
      variance_lines: varianceLines,
      variance_pct: totalLines > 0 ? Number(((varianceLines / totalLines) * 100).toFixed(1)) : null,
    },
    adjustments: {
      posted: Number(adj.rows[0]?.posted ?? 0),
      qty_total: Number(adj.rows[0]?.qty_total ?? 0),
    },
  };
}

export function requireSite(siteId: string | undefined): string {
  if (!siteId) throw new HttpError(400, 'site_id wajib diisi', 'validation');
  return siteId;
}
