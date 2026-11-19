#!/usr/bin/env node
/**
 * Smoke test nilai persediaan (moving average):
 *   1. Barang masuk dua kali dengan harga berbeda -> rata-rata bergerak
 *   2. Pindah bin (putaway) tidak mengubah nilai
 *   3. Pengiriman keluar memakai rata-rata saat itu, rata-rata tidak berubah
 *   4. Penyesuaian negatif tercatat sebagai kerugian (shrinkage) dalam rupiah
 *   5. Transfer antar gudang memindahkan nilai, bukan menghapusnya
 *   6. Konsistensi: qty item_cost = qty saldo, nilai = jumlah value_delta ledger
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-valuation.mjs
 */
import pg from 'pg';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${label} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
  }
}
const num = (v) => Number(v ?? 0);
const near = (a, b, tol = 0.01) => Math.abs(num(a) - num(b)) <= tol;
const rp = (n) => `Rp ${num(n).toLocaleString('id-ID')}`;

async function req(method, path, token, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}
const apiJson = (m, p, t, b) => req(m, p, t, b);
const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });

const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const supervisor = (await login('supervisor@gudangos.local', 'Super#12345')).json.token;
const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const site = sites.find((s) => s.code === 'WH-JKT');
const other = sites.find((s) => s.code === 'WH2');
const pool = new pg.Pool({ connectionString: DB });
const stamp = Date.now().toString(36).toUpperCase().slice(-5);

// ---- barang uji dengan harga standar 24.000 ---------------------------------
const itemRes = await req('POST', '/api/v1/items', admin, {
  sku: `VAL-${stamp}`,
  name: 'Barang uji valuasi',
  tracking_mode: 'NONE',
  base_uom: 'PCS',
  standard_cost: 24000,
});
check('barang uji dibuat dengan harga standar', itemRes.status === 201, itemRes.json);
const item = itemRes.json;

async function cost(siteId = site.id) {
  const r = await pool.query(
    `select qty_on_hand::float8 qty, total_value::float8 value, avg_cost::float8 avg
       from item_cost where site_id = $1 and item_id = $2`,
    [siteId, item.id],
  );
  return r.rows[0] ?? { qty: 0, value: 0, avg: 0 };
}

async function terima(qty, unitCost) {
  const rec = await req('POST', '/api/v1/receipts', admin, {
    site_id: site.id,
    po_no: `PO-VAL-${stamp}-${qty}-${unitCost}`,
    lines: [{ item_id: item.id, qty, uom_code: 'PCS', unit_cost: unitCost }],
  });
  if (rec.status !== 201) throw new Error(`penerimaan gagal: ${JSON.stringify(rec.json)}`);
  const conf = await confirmReceiptScanned(apiJson, admin, rec.json.id);
  if (conf.status !== 200) throw new Error(`konfirmasi gagal: ${JSON.stringify(conf.json)}`);
  for (const t of conf.json.putaway_tasks ?? []) {
    await req('POST', `/api/v1/tasks/${t.task_id}/claim`, admin, {});
    const done = await req('POST', `/api/v1/tasks/${t.task_id}/complete`, admin, putawayScan(t));
    if (done.status !== 200) throw new Error(`putaway gagal: ${JSON.stringify(done.json)}`);
  }
  return conf.json;
}

/** Ambil satu bin berisi stok barang uji ini. */
async function binDenganStok() {
  const r = await pool.query(
    `select b.location_id::text, l.code, sum(b.qty)::float8 as qty
       from inventory_balance b join location l on l.id = b.location_id
      where b.site_id = $1 and b.item_id = $2 and b.qty > 0
      group by 1, 2 order by 3 desc limit 1`,
    [site.id, item.id],
  );
  return r.rows[0];
}

// ===========================================================================
console.log('1. Barang masuk dua harga berbeda -> moving average');
await terima(10, 25000);
let c = await cost();
check('setelah 10 @ 25.000: qty 10', near(c.qty, 10), c);
check('nilai = Rp 250.000', near(c.value, 250000), c);
check('rata-rata = Rp 25.000', near(c.avg, 25000), c);

await terima(10, 35000);
c = await cost();
check('setelah 10 @ 35.000: qty 20', near(c.qty, 20), c);
check('nilai = Rp 600.000 (bukan 700.000)', near(c.value, 600000), c);
check('rata-rata bergerak ke Rp 30.000', near(c.avg, 30000), c);

const putawayLedger = await pool.query(
  `select sum(value_delta)::float8 as v from stock_ledger
    where site_id = $1 and item_id = $2 and movement_type = 'PUTAWAY'`,
  [site.id, item.id],
);
check('putaway tidak mengubah nilai (value_delta 0)', near(putawayLedger.rows[0].v, 0), putawayLedger.rows[0]);

// ===========================================================================
console.log('\n2. Pengiriman keluar memakai rata-rata saat itu');
const order = await req('POST', '/api/v1/orders', admin, {
  site_id: site.id,
  channel: 'UJI-VAL',
  lines: [{ item_id: item.id, qty: 5, uom_code: 'PCS' }],
});
await req('POST', `/api/v1/orders/${order.json.id}/allocate`, admin, {});
const wave = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [order.json.id] });
const waveTasks = (await req('GET', `/api/v1/waves/${wave.json.wave_id}`, admin)).json.tasks ?? [];
for (const t of waveTasks) {
  await req('POST', `/api/v1/tasks/${t.id}/claim`, admin, {});
  await req('POST', `/api/v1/tasks/${t.id}/complete`, admin, {
    scanned_location: t.from_location,
    scanned_item: t.sku,
  });
}
const ship = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [order.json.id] });
check('pengiriman 5 unit berhasil', ship.status === 201, ship.json);

c = await cost();
check('qty turun menjadi 15', near(c.qty, 15), c);
check('nilai turun Rp 150.000 -> Rp 450.000', near(c.value, 450000), c);
check('rata-rata TIDAK berubah (Rp 30.000)', near(c.avg, 30000), c);

const shipLedger = await pool.query(
  `select unit_cost::float8, value_delta::float8 from stock_ledger
    where site_id = $1 and item_id = $2 and movement_type = 'SHIP'
    order by occurred_at desc limit 1`,
  [site.id, item.id],
);
check('ledger mencatat keluar sebesar rata-rata', near(shipLedger.rows[0].unit_cost, 30000) && near(shipLedger.rows[0].value_delta, -150000), shipLedger.rows[0]);

// ===========================================================================
console.log('\n3. Penyesuaian negatif = kerugian dalam rupiah');
const bin = await binDenganStok();
// laporan bisa berisi kerugian dari uji sebelumnya pada database yang sama,
// jadi yang diukur adalah pertambahannya.
const shrinkSebelum = num(
  (await req('GET', `/api/v1/reports/shrinkage?site_id=${site.id}&days=30`, admin)).json.summary.total_kerugian,
);
const adj = await req('POST', '/api/v1/adjustments', admin, {
  site_id: site.id,
  reason_code: 'RUSAK',
  note: 'uji valuasi',
  lines: [{ location_id: bin.location_id, item_id: item.id, qty_delta: -2 }],
});
check('pengajuan penyesuaian dibuat', adj.status === 201, adj.json);
const approve = await req('POST', `/api/v1/adjustments/${adj.json.id}/approve`, supervisor, {});
check('penyesuaian disetujui orang berbeda', approve.status === 200, approve.json);

c = await cost();
check('qty turun menjadi 13', near(c.qty, 13), c);
check('nilai turun Rp 60.000 -> Rp 390.000', near(c.value, 390000), c);

const shrink = await req('GET', `/api/v1/reports/shrinkage?site_id=${site.id}&days=30`, admin);
const shrinkNaik = num(shrink.json.summary.total_kerugian) - shrinkSebelum;
check('laporan shrinkage menambah kerugian Rp 60.000', near(shrinkNaik, 60000), {
  sebelum: shrinkSebelum,
  sesudah: shrink.json.summary.total_kerugian,
});

// ===========================================================================
console.log('\n4. Transfer antar gudang memindahkan nilai');
const trf = await req('POST', '/api/v1/transfers', admin, {
  from_site_id: site.id,
  to_site_id: other.id,
  note: 'uji valuasi',
  lines: [{ item_id: item.id, from_location_id: bin.location_id, qty: 3 }],
});
check('transfer dibuat', trf.status === 201, trf.json);
const send = await req('POST', `/api/v1/transfers/${trf.json.id}/send`, admin, {});
check('transfer dikirim', send.status === 200, send.json);

const srcCost = await cost(site.id);
const dstCost = await cost(other.id);
check('gudang asal berkurang nilainya', near(srcCost.qty, 10) && near(srcCost.value, 300000), srcCost);
check('gudang tujuan menerima nilai yang sama', near(dstCost.qty, 3) && near(dstCost.value, 90000), dstCost);
check('rata-rata gudang tujuan = rata-rata asal', near(dstCost.avg, 30000), dstCost);

// ===========================================================================
console.log('\n5. Laporan & konsistensi');
const val = await req('GET', `/api/v1/reports/valuation?site_id=${site.id}`, admin);
const row = (val.json.data ?? []).find((r) => r.item_id === item.id);
check('barang muncul di laporan nilai', Boolean(row), val.json.data?.length);
check('nilai di laporan = nilai di item_cost', near(row.total_value, 300000), row);
check('total laporan = jumlah barisnya',
  near(val.json.summary.total_value, (val.json.data ?? []).reduce((s, r) => s + num(r.total_value), 0)),
  val.json.summary);

const card = await req('GET', `/api/v1/reports/stock-card?site_id=${site.id}&item_id=${item.id}&limit=200`, admin);
const rows = (card.json.data ?? []).slice().reverse();
check('kartu stok berisi riwayat nilai', rows.length >= 6, rows.length);
let walk = 0;
let konsisten = true;
for (const r of rows) {
  walk = Math.round((walk + num(r.value_delta)) * 10000) / 10000;
  if (!near(walk, r.value_after, 0.02)) {
    konsisten = false;
    console.log('       nilai tidak nyambung:', r.movement_type, r.value_delta, r.value_after, 'harusnya', walk);
    break;
  }
}
check('value_after bersambung dari baris ke baris', konsisten);
check('saldo nilai terakhir = angka item_cost', near(walk, srcCost.value, 0.02), { walk, src: srcCost.value });

const bal = await pool.query(
  `select coalesce(sum(qty),0)::float8 as q from inventory_balance where site_id = $1 and item_id = $2`,
  [site.id, item.id],
);
check('qty item_cost = qty saldo gudang', near(srcCost.qty, bal.rows[0].q), { item_cost: srcCost.qty, saldo: bal.rows[0].q });

const ledgerSum = await pool.query(
  `select coalesce(sum(value_delta),0)::float8 as v from stock_ledger where site_id = $1 and item_id = $2`,
  [site.id, item.id],
);
check('nilai item_cost = jumlah value_delta ledger', near(srcCost.value, ledgerSum.rows[0].v, 0.02), {
  item_cost: srcCost.value,
  ledger: ledgerSum.rows[0].v,
});

console.log(`\nringkas: nilai gudang ${rp(srcCost.value)} untuk ${srcCost.qty} unit (rata-rata ${rp(srcCost.avg)})`);
await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
