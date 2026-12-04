import type pg from 'pg';

export type MovementInput = {
  tenantId: string;
  siteId: string;
  itemId: string;
  locationId: string;
  lotId?: string | null;
  serialId?: string | null;
  quality?: string;
  movementType:
    | 'RECEIPT' | 'PUTAWAY' | 'TRANSFER' | 'PICK' | 'SHIP' | 'ADJUST' | 'CYCLE_COUNT' | 'RETURN' | 'REPLENISH';
  qtyDelta: number;
  uomCode: string;
  refType?: string | null;
  refId?: string | null;
  userId?: string | null;
  deviceId?: string | null;
  clientTxnId?: string | null;
  note?: string | null;
  /** Harga satuan saat barang MASUK (harga PO). Kosong = moving average / harga standar. */
  unitCost?: number | null;
};

export type MovementResult = {
  balanceId: string;
  qtyAfter: number;
  /** nilai persediaan gudang untuk barang ini setelah movement */
  valueAfter?: number;
  avgCost?: number;
};

/**
 * Satu-satunya pintu penulisan stok.
 * Menjaga invariant: balance dan ledger berubah bersamaan, qty tidak pernah negatif,
 * dan client_txn_id membuat pengulangan dari perangkat offline menjadi no-op.
 */
export async function postMovement(
  c: pg.PoolClient,
  input: MovementInput,
): Promise<MovementResult> {
  const quality = input.quality ?? 'GOOD';

  // Idempotensi: transaksi offline yang dikirim ulang tidak boleh dobel.
  if (input.clientTxnId) {
    const dup = await c.query<{ id: string; qty_after: string }>(
      `select id::text, qty_after from stock_ledger where client_txn_id = $1 limit 1`,
      [input.clientTxnId],
    );
    if (dup.rows[0]) {
      return { balanceId: '', qtyAfter: Number(dup.rows[0].qty_after) };
    }
  }

  const slot = await c.query<{ id: string; qty: string }>(
    `select id::text, qty
       from inventory_balance
      where site_id = $1 and location_id = $2 and item_id = $3
        and coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($4::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        and coalesce(serial_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        and quality = $6
      for update`,
    [input.siteId, input.locationId, input.itemId, input.lotId ?? null, input.serialId ?? null, quality],
  );

  let balanceId: string;
  let newQty: number;

  if (slot.rows[0]) {
    balanceId = slot.rows[0].id;
    newQty = Number(slot.rows[0].qty) + input.qtyDelta;
    if (newQty < 0) {
      throw Object.assign(new Error('Stok tidak cukup pada lokasi tersebut'), { status: 409, code: 'insufficient_stock' });
    }
    await c.query(
      // received_at hanya direset kalau slot yang tadinya kosong terisi lagi:
      // barang yang datang sekarang memang lebih baru daripada isi sebelumnya.
      // Cast eksplisit wajib: tanpa `::numeric`, Postgres menduga $1 sebagai integer dari
      // `$1 > 0` lalu bentrok dengan tipe kolom numeric -> 42P08 "integer versus numeric".
      `update inventory_balance
          set qty = $1::numeric,
              received_at = case when $1::numeric > 0 and qty <= 0 then now() else received_at end
        where id = $2`,
      [newQty, balanceId],
    );
  } else {
    if (input.qtyDelta < 0) {
      throw Object.assign(new Error('Tidak ada saldo pada slot ini'), { status: 409, code: 'no_balance' });
    }
    const ins = await c.query<{ id: string }>(
      `insert into inventory_balance
         (tenant_id, site_id, location_id, item_id, lot_id, serial_id, quality, qty)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning id::text`,
      [input.tenantId, input.siteId, input.locationId, input.itemId, input.lotId ?? null, input.serialId ?? null, quality, input.qtyDelta],
    );
    balanceId = ins.rows[0]!.id;
    newQty = input.qtyDelta;
  }

  // ---- Nilai persediaan (moving average per gudang + barang) ----------------
  // Pindah bin (putaway/isi ulang/picking) bukan transaksi ekonomi: nilainya tetap.
  const INTERNAL = new Set(['PUTAWAY', 'REPLENISH', 'PICK']);
  const isInternal = INTERNAL.has(input.movementType);
  const r4 = (n: number) => Math.round(n * 10000) / 10000;
  const r6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

  const costRow = await c.query<{ qty_on_hand: string; total_value: string; avg_cost: string }>(
    `select qty_on_hand, total_value, avg_cost from item_cost
      where site_id = $1 and item_id = $2 for update`,
    [input.siteId, input.itemId],
  );

  let costQty = Number(costRow.rows[0]?.qty_on_hand ?? 0);
  let costValue = Number(costRow.rows[0]?.total_value ?? 0);
  let avgCost = Number(costRow.rows[0]?.avg_cost ?? 0);
  let unitCost = avgCost;
  let valueDelta = 0;

  if (!isInternal) {
    if (input.qtyDelta > 0) {
      let incoming = input.unitCost ?? null;
      if (incoming === null) {
        if (avgCost > 0) {
          incoming = avgCost;
        } else {
          const std = await c.query<{ standard_cost: string }>(
            `select standard_cost from item where id = $1`,
            [input.itemId],
          );
          incoming = Number(std.rows[0]?.standard_cost ?? 0);
        }
      }
      unitCost = incoming;
      valueDelta = r4(input.qtyDelta * incoming);
    } else {
      // Keluar selalu memakai harga rata-rata saat itu; rata-rata tidak berubah.
      unitCost = avgCost;
      valueDelta = r4(input.qtyDelta * avgCost);
    }

    costQty = r4(costQty + input.qtyDelta);
    costValue = r4(costValue + valueDelta);
    if (costQty <= 0) {
      costQty = Math.max(0, costQty);
      costValue = 0;
      // avg_cost disimpan sebagai referensi terakhir, bukan direset ke 0.
    } else {
      avgCost = r6(costValue / costQty);
    }

    await c.query(
      `insert into item_cost (site_id, item_id, qty_on_hand, total_value, avg_cost, updated_at)
       values ($1,$2,$3,$4,$5, now())
       on conflict (site_id, item_id) do update
          set qty_on_hand = excluded.qty_on_hand,
              total_value = excluded.total_value,
              avg_cost = excluded.avg_cost,
              updated_at = now()`,
      [input.siteId, input.itemId, costQty, costValue, avgCost],
    );
  }
  // --------------------------------------------------------------------------

  await c.query(
    `insert into stock_ledger
       (tenant_id, site_id, item_id, location_id, lot_id, serial_id, quality, movement_type,
        qty_delta, qty_after, uom_code, ref_type, ref_id, user_id, device_id, client_txn_id, note,
        unit_cost, value_delta, value_after)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      input.tenantId, input.siteId, input.itemId, input.locationId, input.lotId ?? null,
      input.serialId ?? null, quality, input.movementType, input.qtyDelta, newQty, input.uomCode,
      input.refType ?? null, input.refId ?? null, input.userId ?? null, input.deviceId ?? null,
      input.clientTxnId ?? null, input.note ?? null,
      unitCost, valueDelta, costValue,
    ],
  );

  return { balanceId, qtyAfter: newQty, valueAfter: costValue, avgCost };
}

/**
 * Pilih bin tujuan putaway berdasarkan putaway_policy (data, bukan if-hardcode).
 * Urutan: policy aktif dengan priority terkecil -> zona target -> bin aktif dengan beban paling kecil.
 */
export async function pickPutawayTarget(
  c: pg.PoolClient,
  tenantId: string,
  siteId: string,
  itemId: string,
): Promise<{ locationId: string; policy: string }> {
  const item = await c.query<{ category: string | null; attrs: Record<string, unknown> }>(
    `select category, attrs from item where id = $1 and tenant_id = $2`,
    [itemId, tenantId],
  );
  const itemRow = item.rows[0];

  /** Evaluasi kondisi policy secara generik: setiap kunci harus cocok.
   *  `category` diambil dari kolom, kunci lain dari item.attrs (sehingga bisa diperluas tanpa ubah kode). */
  const matches = (conditions: Record<string, unknown>): boolean => {
    const keys = Object.keys(conditions ?? {});
    if (keys.length === 0) return true;
    return keys.every((key) => {
      const expected = conditions[key];
      const actual = key === 'category' ? itemRow?.category : itemRow?.attrs?.[key];
      if (actual === undefined || actual === null) return false;
      if (Array.isArray(expected)) return expected.includes(actual as never);
      if (typeof expected === 'number') return typeof actual === 'number' && actual >= expected;
      return actual === expected;
    });
  };

  const policies = await c.query<{ id: string; name: string; strategy: string; target_zone_id: string | null; conditions: Record<string, unknown> }>(
    `select id::text, name, strategy, target_zone_id, conditions
       from putaway_policy
      where tenant_id = $1 and site_id = $2 and is_active
      order by priority asc`,
    [tenantId, siteId],
  );

  let chosenZone: string | null = null;
  let policyName = 'default-storage';
  for (const p of policies.rows) {
    if (p.target_zone_id && matches(p.conditions)) {
      chosenZone = p.target_zone_id;
      policyName = p.name;
      break;
    }
  }
  if (!chosenZone) {
    const z = await c.query<{ id: string }>(
      `select id::text from zone where site_id = $1 and purpose = 'STORAGE' order by code limit 1`,
      [siteId],
    );
    chosenZone = z.rows[0]?.id ?? null;
  }
  if (!chosenZone) throw Object.assign(new Error('Tidak ada zona penyimpanan aktif'), { status: 409, code: 'no_storage_zone' });

  const target = await c.query<{ id: string }>(
    `select l.id::text
       from location l
       left join inventory_balance b on b.location_id = l.id
      where l.zone_id = $1 and l.is_active
      group by l.id, l.pick_order
      order by coalesce(sum(b.qty), 0) asc, l.pick_order asc
      limit 1`,
    [chosenZone],
  );
  if (!target.rows[0]) throw Object.assign(new Error('Tidak ada bin aktif di zona tujuan'), { status: 409, code: 'no_available_bin' });
  return { locationId: target.rows[0].id, policy: policyName };
}
