#!/usr/bin/env node
/**
 * Smoke test kirim sebagian (partial shipment) + short pick + backorder.
 *
 * Yang dibuktikan:
 *   A. Stok kurang -> yang ada tetap dikirim, sisanya jadi backorder (order PARTIAL)
 *      dan alokasinya tetap menahan stok sampai sisa dipicking.
 *   B. Operator melaporkan barang kurang (short pick): alokasi dipecah, sisa tetap
 *      dialokasikan, order bisa dikirim sebagian lalu dilunasi pada pengiriman kedua.
 *   C. Penjagaan: jumlah tidak wajar ditolak, short pick tanpa alasan ditolak,
 *      unit serial tidak bisa diambil sebagian, kirim ulang order CLOSED ditolak.
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-partial.mjs
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => req(method, path, token, body);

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
    json = JSON.parse(text);
  } catch {
    /* biarkan */
  }
  return { status: res.status, json };
}

const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });
const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const site = sites.find((s) => s.code === 'WH-JKT');
const items = (await req('GET', '/api/v1/items?limit=200', admin)).json.data;
const bulk = items.find((i) => i.sku === 'SPR-BRG-002');
const unit = items.find((i) => i.sku === 'ELK-LAP-001');
const pool = new pg.Pool({ connectionString: DB });

let poSeq = 0;
let serialSeq = 0;

async function available(itemId) {
  const res = await req('GET', `/api/v1/inventory/available?site_id=${site.id}`, admin);
  return num((res.json.data ?? []).find((r) => r.item_id === itemId)?.qty_available);
}

/** Terima barang lalu selesaikan putaway — supaya stok benar-benar ada di bin. */
async function makeStock(itemId, qty, serials = null) {
  poSeq += 1;
  const rec = await req('POST', '/api/v1/receipts', admin, {
    site_id: site.id,
    po_no: `PO-PART-${Date.now().toString(36).toUpperCase()}-${poSeq}`,
    lines: [{ item_id: itemId, qty, uom_code: 'PCS', ...(serials ? { serials } : {}) }],
  });
  if (rec.status !== 201) throw new Error(`gagal buat penerimaan: ${JSON.stringify(rec.json)}`);
  const conf = await confirmReceiptScanned(apiJson, admin, rec.json.id);
  if (conf.status !== 200) throw new Error(`gagal konfirmasi: ${JSON.stringify(conf.json)}`);

  const open = (await req('GET', '/api/v1/tasks?status=OPEN', admin)).json.data ?? [];
  const putaway = open.filter((t) => t.task_type === 'PUTAWAY' && t.item_id === itemId);
  for (const t of putaway) {
    await req('POST', `/api/v1/tasks/${t.id}/claim`, admin, {});
    const done = await req('POST', `/api/v1/tasks/${t.id}/complete`, admin, { note: 'siapkan stok uji', ...putawayScan(t) });
    if (done.status !== 200) throw new Error(`putaway gagal: ${JSON.stringify(done.json)}`);
  }
  return rec.json.id;
}

async function createOrder(qty, itemId = bulk.id) {
  const res = await req('POST', '/api/v1/orders', admin, {
    site_id: site.id,
    channel: 'UJI',
    lines: [{ item_id: itemId, qty, uom_code: 'PCS' }],
  });
  if (res.status !== 201) throw new Error(`gagal buat order: ${JSON.stringify(res.json)}`);
  return res.json;
}

async function orderDetail(id) {
  return (await req('GET', `/api/v1/orders/${id}`, admin)).json;
}

/** Picking semua task pada wave; `shortById` memaksa qty tertentu (short pick). */
async function pickWave(waveId, shortById = {}) {
  const wave = (await req('GET', `/api/v1/waves/${waveId}`, admin)).json;
  for (const t of wave.tasks ?? []) {
    if (t.status === 'COMPLETED') continue;
    await req('POST', `/api/v1/tasks/${t.id}/claim`, admin, {});
    const body = { scanned_location: t.from_location, scanned_item: t.sku };
    if (t.identity && !String(t.identity).startsWith('exp ')) body.scanned_serial = t.identity;
    if (shortById[t.id] !== undefined) {
      body.qty_picked = shortById[t.id];
      if (Number(shortById[t.id]) < num(t.qty)) body.short_reason = 'BIN_KOSONG';
    }
    const r = await req('POST', `/api/v1/tasks/${t.id}/complete`, admin, body);
    if (r.status !== 200) console.log('       (picking gagal)', t.id, r.status, JSON.stringify(r.json));
  }
  return wave;
}

// ===========================================================================
console.log('A. Stok kurang: kirim sebagian, sisanya backorder');
let stokAwal = await available(bulk.id);
if (stokAwal <= 0) {
  // Bisa dijalankan sendiri tanpa bergantung suite lain.
  await makeStock(bulk.id, 5);
  stokAwal = await available(bulk.id);
}
check('ada stok awal untuk diuji', stokAwal > 0, { stokAwal });

const orderA = await createOrder(stokAwal + 4);
const allocA = await req('POST', `/api/v1/orders/${orderA.id}/allocate`, admin, {});
check('alokasi hanya sebesar stok yang ada', allocA.status === 200 && num(allocA.json.lines[0].total_allocated) === stokAwal, allocA.json);

const waveA = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [orderA.id] });
check('wave picking dibuat', waveA.status === 201, waveA.json);
await pickWave(waveA.json.wave_id);

const strictA = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderA.id] });
check('tanpa partial=true, pengiriman kurang ditolak 409 incomplete_pick', strictA.status === 409 && strictA.json.error.code === 'incomplete_pick', strictA.json);

const shipA1 = await req('POST', '/api/v1/shipments', admin, {
  site_id: site.id,
  order_ids: [orderA.id],
  partial: true,
  tracking_no: 'TRK-PART-A1',
});
check('kirim sebagian diterima', shipA1.status === 201 && shipA1.json.kind === 'PARTIAL', shipA1.json);
check('rincian backorder dilaporkan', num(shipA1.json.backorder?.[0]?.qty_backorder) === 4, shipA1.json.backorder);

const detA1 = await orderDetail(orderA.id);
check('order tetap terbuka (PARTIAL)', detA1.status === 'PARTIAL', detA1.status);
check('qty_shipped = stok yang tadi ada', num(detA1.lines[0].qty_shipped) === stokAwal, detA1.lines[0]);
check('qty_backorder = 4', num(detA1.lines[0].qty_backorder) === 4, detA1.lines[0]);
check('stok tersedia habis', (await available(bulk.id)) === 0);

const shipAgain = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderA.id] });
check('kirim ulang tanpa picking baru ditolak 409 not_picked', shipAgain.status === 409 && shipAgain.json.error.code === 'not_picked', shipAgain.json);

// lunasi backorder
await makeStock(bulk.id, 4);
const allocA2 = await req('POST', `/api/v1/orders/${orderA.id}/allocate`, admin, {});
check('sisa backorder bisa dialokasikan', allocA2.status === 200 && allocA2.json.status === 'IN_PROGRESS', allocA2.json);
const waveA2 = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [orderA.id] });
check('wave kedua dibuat untuk sisa', waveA2.status === 201, waveA2.json);
await pickWave(waveA2.json.wave_id);

const shipA2 = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderA.id], tracking_no: 'TRK-PART-A2' });
check('pengiriman kedua melunasi order', shipA2.status === 201 && shipA2.json.kind === 'FULL', shipA2.json);
const detA2 = await orderDetail(orderA.id);
check('order CLOSED setelah lunas', detA2.status === 'CLOSED', detA2.status);
check('qty_shipped = qty_ordered', num(detA2.lines[0].qty_shipped) === num(detA2.lines[0].qty_ordered), detA2.lines[0]);
check('backorder menjadi 0', num(detA2.lines[0].qty_backorder) === 0, detA2.lines[0]);

const shipClosed = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderA.id], partial: true });
check('order CLOSED tidak bisa dikirim lagi (409 invalid_state)', shipClosed.status === 409 && shipClosed.json.error.code === 'invalid_state', shipClosed.json);

// ===========================================================================
console.log('\nB. Short pick: operator hanya menemukan 2 dari 5');
await makeStock(bulk.id, 5);
const orderB = await createOrder(5);
await req('POST', `/api/v1/orders/${orderB.id}/allocate`, admin, {});
const waveB = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [orderB.id] });
const taskB = (await req('GET', `/api/v1/waves/${waveB.json.wave_id}`, admin)).json.tasks[0];
await req('POST', `/api/v1/tasks/${taskB.id}/claim`, admin, {});
const scanB = { scanned_location: taskB.from_location, scanned_item: taskB.sku };

const tooMany = await req('POST', `/api/v1/tasks/${taskB.id}/complete`, admin, { ...scanB, qty_picked: 99, short_reason: 'BIN_KOSONG' });
check('jumlah melebihi tugas ditolak 400 invalid_qty', tooMany.status === 400 && tooMany.json.error.code === 'invalid_qty', tooMany.json);

const noReason = await req('POST', `/api/v1/tasks/${taskB.id}/complete`, admin, { ...scanB, qty_picked: 2 });
check('short pick tanpa alasan ditolak 400 short_reason_required', noReason.status === 400 && noReason.json.error.code === 'short_reason_required', noReason.json);

const untouched = await pool.query(
  `select ol.qty_picked::float8 as picked, ol.qty_allocated::float8 as allocated
     from order_line ol where ol.order_id = $1`,
  [orderB.id],
);
check('percobaan gagal tidak mengubah data', num(untouched.rows[0].picked) === 0 && num(untouched.rows[0].allocated) === 5, untouched.rows[0]);

const shortDone = await req('POST', `/api/v1/tasks/${taskB.id}/complete`, admin, {
  ...scanB,
  qty_picked: 2,
  short_reason: 'BIN_KOSONG',
  note: 'bin hanya berisi 2',
});
check('short pick 2 dari 5 tercatat', shortDone.status === 200, shortDone.json);

const afterShort = await pool.query(
  `select ol.qty_picked::float8 as picked, ol.qty_allocated::float8 as allocated,
          (select coalesce(sum(qty_reserved),0)::float8 from inventory_balance
            where site_id = $2 and item_id = $3) as reserved,
          (select coalesce(sum(qty),0)::float8 from allocation
            where status = 'ALLOCATED' and order_line_id = ol.id) as sisa_alokasi
     from order_line ol where ol.order_id = $1`,
  [orderB.id, site.id, bulk.id],
);
check('qty_picked bertambah 2', num(afterShort.rows[0].picked) === 2, afterShort.rows[0]);
check('qty_allocated tetap 5 (sisa masih dialokasikan)', num(afterShort.rows[0].allocated) === 5, afterShort.rows[0]);
check('sisa 3 tetap menahan stok (reserved = 3)', num(afterShort.rows[0].reserved) === 3, afterShort.rows[0]);
check('sisa 3 punya baris alokasi baru', num(afterShort.rows[0].sisa_alokasi) === 3, afterShort.rows[0]);

const shortAudit = await pool.query(
  `select after_data from audit_log where action = 'task.short_pick' and entity_id = $1`,
  [taskB.id],
);
check('short pick tercatat di audit', shortAudit.rows.length === 1 && num(shortAudit.rows[0].after_data.short) === 3, shortAudit.rows[0]);

const shipB1 = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderB.id], partial: true });
check('kirim sebagian 2 dari 5', shipB1.status === 201 && shipB1.json.kind === 'PARTIAL', shipB1.json);
const detB1 = await orderDetail(orderB.id);
check('backorder 3 setelah short pick', num(detB1.lines[0].qty_backorder) === 3, detB1.lines[0]);

const waveB2 = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [orderB.id] });
check('wave kedua memakai alokasi sisa tanpa alokasi ulang', waveB2.status === 201, waveB2.json);
await pickWave(waveB2.json.wave_id);
const shipB2 = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderB.id] });
check('kiriman kedua melunasi order B', shipB2.status === 201 && shipB2.json.kind === 'FULL', shipB2.json);
const detB2 = await orderDetail(orderB.id);
check('order B CLOSED, shipped 5, backorder 0',
  detB2.status === 'CLOSED' && num(detB2.lines[0].qty_shipped) === 5 && num(detB2.lines[0].qty_backorder) === 0,
  { status: detB2.status, line: detB2.lines[0] });

// ===========================================================================
console.log('\nC. Barang serial tidak boleh diambil sebagian');
serialSeq += 1;
await makeStock(unit.id, 1, [`SN-PART-${Date.now().toString(36).toUpperCase()}-${serialSeq}`]);
const orderC = await createOrder(1, unit.id);
const allocC = await req('POST', `/api/v1/orders/${orderC.id}/allocate`, admin, {});
check('unit serial teralokasi', allocC.status === 200 && num(allocC.json.lines[0].total_allocated) === 1, allocC.json);
const waveC = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [orderC.id] });
const taskC = (await req('GET', `/api/v1/waves/${waveC.json.wave_id}`, admin)).json.tasks[0];
await req('POST', `/api/v1/tasks/${taskC.id}/claim`, admin, {});
const serialPartial = await req('POST', `/api/v1/tasks/${taskC.id}/complete`, admin, {
  scanned_location: taskC.from_location,
  scanned_item: taskC.sku,
  scanned_serial: taskC.identity,
  qty_picked: 0,
  short_reason: 'BIN_KOSONG',
});
check('serial sebagian ditolak 409 serial_partial', serialPartial.status === 409 && serialPartial.json.error.code === 'serial_partial', serialPartial.json);
await pickWave(waveC.json.wave_id);
const shipC = await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [orderC.id] });
check('order serial lunas terkirim FULL', shipC.status === 201 && shipC.json.kind === 'FULL', shipC.json);

// ===========================================================================
console.log('\nD. Integritas setelah semua mutasi');
const integ = await pool.query(
  `select i.sku,
          (select coalesce(sum(qty),0)::float8 from inventory_balance b where b.item_id = i.id) as saldo,
          (select coalesce(sum(qty_delta),0)::float8 from stock_ledger l where l.item_id = i.id) as ledger
     from item i where i.id = any($1::uuid[])`,
  [[bulk.id, unit.id]],
);
for (const r of integ.rows) {
  check(`saldo = ledger untuk ${r.sku}`, num(r.saldo) === num(r.ledger), r);
}
const reserved = await pool.query(
  `select coalesce(sum(qty_reserved),0)::float8 as r from inventory_balance where site_id = $1`,
  [site.id],
);
check('tidak ada reservasi menggantung setelah semua order lunas', num(reserved.rows[0].r) === 0, reserved.rows[0]);

const partialAudit = await pool.query(`select count(*)::int as n from audit_log where action = 'shipment.partial'`);
check('pengiriman sebagian tercatat di audit', partialAudit.rows[0].n >= 2, partialAudit.rows[0]);

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
