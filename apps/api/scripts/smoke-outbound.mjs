#!/usr/bin/env node
/**
 * Smoke test alur OUTBOUND end-to-end lewat HTTP API:
 *   terima stok -> buat order -> alokasi -> wave -> picking -> pengiriman -> cek stok & ledger
 * Diasumsikan sudah ada stok dari smoke-flow.mjs (2 laptop serial + 50 bearing).
 * Bisa juga dijalankan mandiri: script ini menerima stok dulu lewat API.
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => call(method, path, body, token);


async function call(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const step = (n) => console.log(`\n=== ${n} ===`);
const must = (cond, msg, extra) => {
  if (!cond) {
    console.error('GAGAL:', msg, extra ?? '');
    process.exit(1);
  }
};

const login = await call('POST', '/api/v1/auth/login', {
  email: 'admin@gudangos.local',
  password: 'Admin#12345',
});
must(login.status === 200, 'login', login.json);
const token = login.json.token;
step('1. login'); console.log('OK:', login.json.user.name);

const sites = await call('GET', '/api/v1/sites', null, token);
// Pilih gudang utama secara eksplisit: urutan /sites bergantung collation database,
// jadi data[0] bisa saja WH2 di server lain (ini pernah memecahkan CI).
const site = sites.json.data.find((s) => s.code === 'WH-JKT');
if (!site) throw new Error('gudang WH-JKT tidak ada di database');
const items = await call('GET', '/api/v1/items', null, token);
const laptop = items.json.data.find((i) => i.tracking_mode === 'SERIAL');
const bearing = items.json.data.find((i) => i.tracking_mode === 'NONE');
step('2. konteks');
console.log(`site ${site.code} | serial ${laptop.sku} | non-serial ${bearing.sku}`);

// Pastikan ada stok. Bila kosong, terima dulu lewat API.
let available = await call('GET', '/api/v1/inventory/available', null, token);
const stockOf = (sku) => Number(available.json.data.find((r) => r.sku === sku)?.qty_available ?? 0);
if (stockOf(laptop.sku) < 2 || stockOf(bearing.sku) < 50) {
  const serials = ['SN-OUT-001', 'SN-OUT-002', 'SN-OUT-003'];
  const rec = await call(
    'POST',
    '/api/v1/receipts',
    {
      site_id: site.id,
      po_no: 'PO-OUTBOUND-001',
      lines: [
        { item_id: laptop.id, qty: 3, uom_code: 'PCS', serials },
        { item_id: bearing.id, qty: 100, uom_code: 'PCS' },
      ],
    },
    token,
  );
  must(rec.status === 201, 'buat penerimaan', rec.json);
  const conf = await confirmReceiptScanned(apiJson, token, rec.json.id);
  must(conf.status === 200, 'konfirmasi penerimaan', conf.json);
  for (const t of conf.json.putaway_tasks) {
    const claim = await call('POST', `/api/v1/tasks/${t.task_id}/claim`, {}, token);
    must(claim.status === 200, 'claim putaway', claim.json);
    const done = await call('POST', `/api/v1/tasks/${t.task_id}/complete`, { ...putawayScan(t) }, token);
    must(done.status === 200, 'complete putaway', done.json);
  }
  available = await call('GET', '/api/v1/inventory/available', null, token);
  step('3. stok awal disiapkan');
} else {
  step('3. stok awal sudah ada');
}
console.table(
  available.json.data.map((r) => ({ sku: r.sku, on_hand: r.qty_on_hand, available: r.qty_available })),
);

// --- Order -----------------------------------------------------------------
const order = await call(
  'POST',
  '/api/v1/orders',
  {
    site_id: site.id,
    channel: 'B2B',
    priority: 10,
    lines: [
      { item_id: laptop.id, qty: 2, uom_code: 'PCS' },
      { item_id: bearing.id, qty: 30, uom_code: 'PCS' },
    ],
  },
  token,
);
must(order.status === 201, 'buat order', order.json);
step('4. buat order'); console.log(order.json);

const order2 = await call(
  'POST',
  '/api/v1/orders',
  { site_id: site.id, channel: 'RETAIL', priority: 50, lines: [{ item_id: bearing.id, qty: 10, uom_code: 'PCS' }] },
  token,
);
must(order2.status === 201, 'buat order kedua', order2.json);
console.log('order kedua:', order2.json.order_no);

// --- Alokasi ---------------------------------------------------------------
const alloc = await call('POST', `/api/v1/orders/${order.json.id}/allocate`, {}, token);
must(alloc.status === 200, 'alokasi order 1', alloc.json);
step('5. alokasi FEFO order 1');
console.log(JSON.stringify(alloc.json, null, 2));

const alloc2 = await call('POST', `/api/v1/orders/${order2.json.id}/allocate`, {}, token);
must(alloc2.status === 200, 'alokasi order 2', alloc2.json);
step('6. alokasi order 2');
console.log(JSON.stringify(alloc2.json.lines, null, 2));

const availAfterAlloc = await call('GET', '/api/v1/inventory/available', null, token);
step('7. stok setelah alokasi (reservasi mengurangi available, on_hand tetap)');
console.table(
  availAfterAlloc.json.data.map((r) => ({ sku: r.sku, on_hand: r.qty_on_hand, available: r.qty_available })),
);

// --- Wave ------------------------------------------------------------------
const wave = await call('POST', '/api/v1/waves', { site_id: site.id, strategy: 'ZONE' }, token);
must(wave.status === 201, 'buat wave', wave.json);
step('8. wave picking'); console.log(wave.json);

const waveDetail = await call('GET', `/api/v1/waves/${wave.json.wave_id}`, null, token);
console.log('rute picking:');
console.table(
  waveDetail.json.tasks.map((t) => ({ seq: t.seq, sku: t.sku, identity: t.identity, dari: t.from_location, ke: t.to_location, order: t.order_no })),
);

// --- Picking ---------------------------------------------------------------
const picks = await call('GET', '/api/v1/tasks?status=OPEN&type=PICK', null, token);
step('9. antrean picking'); console.log('jumlah task:', picks.json.data.length);
let picked = 0;
let scanChecked = false;
for (const t of picks.json.data) {
  const claim = await call('POST', `/api/v1/tasks/${t.id}/claim`, {}, token);
  must(claim.status === 200, `claim pick ${t.id}`, claim.json);

  const scans = {
    scanned_location: t.from_location,
    scanned_item: t.sku,
    ...(t.tracking_mode === 'SERIAL' || t.tracking_mode === 'LOT_SERIAL' ? { scanned_serial: t.identity } : {}),
  };

  if (!scanChecked) {
    // Verifikasi scan ditegakkan server: tanpa scan, salah bin, dan salah unit harus ditolak.
    const noScan = await call('POST', `/api/v1/tasks/${t.id}/complete`, {}, token);
    must(noScan.status === 400 && noScan.json?.error?.code === 'scan_required', 'pick tanpa scan ditolak', noScan.json);

    const wrongBin = await call('POST', `/api/v1/tasks/${t.id}/complete`, { ...scans, scanned_location: 'BIN-SALAH' }, token);
    must(wrongBin.status === 409 && wrongBin.json?.error?.code === 'wrong_location', 'scan bin salah ditolak', wrongBin.json);

    const wrongItem = await call('POST', `/api/v1/tasks/${t.id}/complete`, { ...scans, scanned_item: 'BRG-SALAH' }, token);
    must(wrongItem.status === 409 && wrongItem.json?.error?.code === 'wrong_item', 'scan barang salah ditolak', wrongItem.json);

    if (scans.scanned_serial) {
      const wrongSerial = await call('POST', `/api/v1/tasks/${t.id}/complete`, { ...scans, scanned_serial: 'SN-SALAH' }, token);
      must(wrongSerial.status === 409 && wrongSerial.json?.error?.code === 'wrong_serial', 'scan seri salah ditolak', wrongSerial.json);
    }
    scanChecked = true;
  }

  const done = await call('POST', `/api/v1/tasks/${t.id}/complete`, scans, token);
  must(done.status === 200, `complete pick ${t.id}`, done.json);
  picked += 1;
}
console.log(`${picked}/${picks.json.data.length} task picking selesai`);

const orderDetail = await call('GET', `/api/v1/orders/${order.json.id}`, null, token);
step('10. status order setelah picking');
console.log({
  order_no: orderDetail.json.order_no,
  status: orderDetail.json.status,
  lines: orderDetail.json.lines.map((l) => ({ sku: l.sku, ordered: l.qty_ordered, picked: l.qty_picked })),
  allocations: orderDetail.json.allocations.map((a) => ({ serial: a.serial_no, status: a.status, qty: a.qty })),
});

// --- Pengiriman ------------------------------------------------------------
const ship = await call(
  'POST',
  '/api/v1/shipments',
  {
    site_id: site.id,
    order_ids: [order.json.id, order2.json.id],
    tracking_no: 'RESI-DEMO-0001',
  },
  token,
);
must(ship.status === 201, 'buat pengiriman', ship.json);
step('11. pengiriman'); console.log(ship.json);

const shipDetail = await call('GET', `/api/v1/shipments/${ship.json.shipment_id}`, null, token);
console.table(
  shipDetail.json.lines.map((l) => ({ sku: l.sku, identity: l.identity, qty: l.qty, order: l.order_no })),
);

// --- Verifikasi akhir ------------------------------------------------------
const finalAvail = await call('GET', '/api/v1/inventory/available', null, token);
step('12. stok akhir');
console.table(
  finalAvail.json.data.map((r) => ({ sku: r.sku, on_hand: r.qty_on_hand, available: r.qty_available, bin: r.bin_count })),
);

const slots = await call('GET', '/api/v1/inventory/slots', null, token);
console.log('slot tersisa:', slots.json.data.map((s) => `${s.sku}@${s.location_code}=${s.qty}`));

const ledger = await call('GET', '/api/v1/inventory/ledger?limit=12', null, token);
step('13. ledger terakhir');
console.table(
  ledger.json.data.map((r) => ({ type: r.movement_type, sku: r.sku, delta: r.qty_delta, after: r.qty_after, bin: r.location_code })),
);

const orders = await call('GET', '/api/v1/orders', null, token);
step('14. order akhir');
console.table(
  orders.json.data.map((o) => ({
    order_no: o.order_no, status: o.status, qty_ordered: o.qty_ordered, allocated: o.qty_allocated, picked: o.qty_picked,
  })),
);

const again = await call('POST', `/api/v1/shipments`, { site_id: site.id, order_ids: [order.json.id] }, token);
step('15. kirim ulang order yang sudah CLOSED');
console.log('status', again.status, again.json?.error?.code ?? 'ok');
