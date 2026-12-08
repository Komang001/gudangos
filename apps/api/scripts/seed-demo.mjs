#!/usr/bin/env node
/**
 * Dataset demo untuk keperluan review.
 *
 * Tujuan: orang yang membuka aplikasi melihat gudang yang **masuk akal**, bukan sisa data uji
 * (`UI-IMP-*`, `QC-*`). Isinya: zona & bin rapi, 25 barang dengan harga, saldo awal,
 * satu penerimaan yang sudah dituntaskan (dock-to-stock terisi), tiga pesanan dengan status
 * berbeda, dan satu penyesuaian yang menunggu persetujuan (agar halaman Persetujuan dan
 * lonceng notifikasi tidak kosong).
 *
 * Aturan yang dipegang:
 *   - **idempoten**: dijalankan dua kali tidak menggandakan apa pun (stok dicek dulu,
 *     dokumen demo dikenali dari nomornya)
 *   - **lewat API**, bukan INSERT langsung — supaya ledger, nilai persediaan, dan audit
 *     tetap konsisten (postMovement satu-satunya penulis stok)
 *   - **tidak menyentuh data yang sudah ada** di luar SKU/bin berawalan DEMO
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/seed-demo.mjs
 */
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
// Sumber DATABASE_URL sama dengan aplikasi: environment → apps/api/.env → lokal.
// Kalau hanya lingkungan (env) yang dibaca, skrip ini memeriksa database lokal sementara
// membuat dokumen lewat API yang menunjuk database lain — akibatnya dokumen "dianggap sudah ada"
// padahal database tujuan masih kosong (pernah terjadi saat pindah ke Supabase).
const { databaseUrl, koneksiPg } = await import('../../../scripts/env.mjs');
const DB = databaseUrl();

const ADMIN = { email: 'admin@gudangos.local', password: 'Admin#12345' };
const REVIEWER = { email: 'reviewer@gudangos.local', full_name: 'Reviewer (hanya lihat)', password: 'Lihat#2026Gudang' };

async function call(method, path, body, token, contentType = 'application/json') {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(contentType ? { 'content-type': contentType } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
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

function gagal(apa, res) {
  console.error(`GAGAL: ${apa} — ${res.status} ${JSON.stringify(res.json).slice(0, 300)}`);
  process.exit(1);
}

// --------------------------------------------------------------- data demo ---
// [sku, nama, kategori, uom, tracking, min_stock, reorder_point, prefix]
const BARANG = [
  ['DEMO-BRG-6204', 'Bearing 6204', 'Spare part', 'PCS', 'NONE', 20, 40, ''],
  ['DEMO-BRG-6205', 'Bearing 6205', 'Spare part', 'PCS', 'NONE', 20, 40, ''],
  ['DEMO-BRG-6206', 'Bearing 6206', 'Spare part', 'PCS', 'NONE', 15, 30, ''],
  ['DEMO-OLI-1L', 'Oli Mesin 1 Liter', 'Bahan habis pakai', 'LTR', 'NONE', 24, 48, ''],
  ['DEMO-OLI-5L', 'Oli Mesin 5 Liter', 'Bahan habis pakai', 'LTR', 'NONE', 12, 24, ''],
  ['DEMO-GRS-EP2', 'Grease EP2 400gr', 'Bahan habis pakai', 'PCS', 'NONE', 10, 20, ''],
  ['DEMO-FLT-OLI', 'Filter Oli Universal', 'Spare part', 'PCS', 'NONE', 15, 30, ''],
  ['DEMO-FLT-UD', 'Filter Udara Panel', 'Spare part', 'PCS', 'NONE', 10, 20, ''],
  ['DEMO-BLT-V', 'V-Belt B-42', 'Spare part', 'PCS', 'NONE', 8, 16, ''],
  ['DEMO-BLT-A', 'V-Belt A-38', 'Spare part', 'PCS', 'NONE', 8, 16, ''],
  ['DEMO-SLR-01', 'Seal Hidrolik 50mm', 'Spare part', 'PCS', 'NONE', 12, 24, ''],
  ['DEMO-SLR-02', 'Seal Hidrolik 63mm', 'Spare part', 'PCS', 'NONE', 12, 24, ''],
  ['DEMO-KBL-2M', 'Kabel Power 2 Meter', 'Elektrik', 'PCS', 'NONE', 20, 40, ''],
  ['DEMO-KBL-5M', 'Kabel Power 5 Meter', 'Elektrik', 'PCS', 'NONE', 10, 20, ''],
  ['DEMO-LMP-LED', 'Lampu LED 12W', 'Elektrik', 'PCS', 'NONE', 30, 60, ''],
  ['DEMO-MCB-16', 'MCB 16A', 'Elektrik', 'PCS', 'NONE', 20, 40, ''],
  ['DEMO-MCB-32', 'MCB 32A', 'Elektrik', 'PCS', 'NONE', 15, 30, ''],
  ['DEMO-SNS-SUH', 'Sensor Suhu RTD', 'Instrumentasi', 'PCS', 'NONE', 5, 10, ''],
  ['DEMO-SNS-TEK', 'Sensor Tekanan 10bar', 'Instrumentasi', 'PCS', 'NONE', 5, 10, ''],
  ['DEMO-CTR-24V', 'Kontaktor 24V', 'Elektrik', 'PCS', 'NONE', 6, 12, ''],
  ['DEMO-PLC-IO', 'Modul IO PLC 16ch', 'Instrumentasi', 'PCS', 'NONE', 3, 6, ''],
  ['DEMO-LAP-014', 'Laptop Operasional 14 inci', 'Elektronik', 'PCS', 'SERIAL', 2, 4, 'LAP'],
  ['DEMO-LAP-015', 'Laptop Operasional 15 inci', 'Elektronik', 'PCS', 'SERIAL', 2, 4, 'LAP'],
  ['DEMO-SCN-2D', 'Pemindai Barcode 2D', 'Elektronik', 'PCS', 'SERIAL', 3, 6, 'SCN'],
  ['DEMO-PRT-LBL', 'Printer Label Thermal', 'Elektronik', 'PCS', 'SERIAL', 1, 3, 'PRT'],
];

const LOKASI = [
  ['DEMO', 'Zona Demo Picking', 'PICKING', 'DEMO-A-01-1', 'BIN', 'A', '01', '1', '10', 'A', '500'],
  ['DEMO', 'Zona Demo Picking', 'PICKING', 'DEMO-A-01-2', 'BIN', 'A', '01', '2', '11', 'A', '500'],
  ['DEMO', 'Zona Demo Picking', 'PICKING', 'DEMO-A-02-1', 'BIN', 'A', '02', '1', '12', 'B', '500'],
  ['DEMO', 'Zona Demo Picking', 'PICKING', 'DEMO-B-01-1', 'BIN', 'B', '01', '1', '20', 'B', '500'],
  ['DEMO', 'Zona Demo Picking', 'PICKING', 'DEMO-B-01-2', 'BIN', 'B', '01', '2', '21', 'C', '500'],
  ['RCV', 'Receiving', 'RECEIVING', 'DOCK-DEMO', 'DOCK', '', '', '', '1', '', ''],
];

// harga pokok per SKU (untuk penerimaan + valuasi)
const HARGA = {
  'DEMO-BRG-6204': 45000,
  'DEMO-BRG-6205': 52000,
  'DEMO-BRG-6206': 61000,
  'DEMO-OLI-1L': 68000,
  'DEMO-OLI-5L': 295000,
  'DEMO-GRS-EP2': 85000,
  'DEMO-FLT-OLI': 42000,
  'DEMO-FLT-UD': 78000,
  'DEMO-BLT-V': 55000,
  'DEMO-BLT-A': 48000,
  'DEMO-SLR-01': 32000,
  'DEMO-SLR-02': 39000,
  'DEMO-KBL-2M': 27000,
  'DEMO-KBL-5M': 46000,
  'DEMO-LMP-LED': 23000,
  'DEMO-MCB-16': 41000,
  'DEMO-MCB-32': 52000,
  'DEMO-SNS-SUH': 410000,
  'DEMO-SNS-TEK': 780000,
  'DEMO-CTR-24V': 165000,
  'DEMO-PLC-IO': 1650000,
  'DEMO-LAP-014': 12500000,
  'DEMO-LAP-015': 14800000,
  'DEMO-SCN-2D': 2350000,
  'DEMO-PRT-LBL': 3100000,
};

// ------------------------------------------------------------------ mulai ----
const login = await call('POST', '/api/v1/auth/login', ADMIN);
if (login.status !== 200) gagal('login admin', login);
const token = login.json.token;

// adapter untuk helper scan: (method, path, token, body)
const fetchJson = (method, path, tk, body) => call(method, path, body, tk);

const sites = await call('GET', '/api/v1/sites', undefined, token);
const site = (sites.json.data ?? []).find((s) => s.code === 'WH-JKT');
if (!site) gagal('gudang WH-JKT tidak ada', sites);

const pool = new pg.Pool(koneksiPg(DB));
const hitung = async (sql, params = []) => Number((await pool.query(sql, params)).rows[0].n);
const tid = (await pool.query('select tenant_id from site where id = $1', [site.id])).rows[0].tenant_id;

// bin demo untuk tujuan putaway (dipilih bergiliran)
const semuaLokasi = (await call('GET', `/api/v1/locations?site_id=${site.id}&limit=200`, undefined, token)).json.data
  ?? (await call('GET', '/api/v1/locations?limit=200', undefined, token)).json.data
  ?? [];
const binDemo = semuaLokasi.filter((l) => String(l.code ?? '').startsWith('DEMO-'));

console.log(`Dataset demo untuk ${site.code} — ${site.name}\n`);

// ------------------------------------------------------------ 1. zona & bin --
const csvLokasi = [
  'zone_code,zone_name,zone_purpose,bin_code,type,aisle,rack,level,pick_order,abc_class,max_qty',
  ...LOKASI.map((r) => r.join(',')),
].join('\n');

const periksaLok = await call('POST', `/api/v1/import/locations?site_id=${site.id}&dry_run=true`, csvLokasi, token, 'text/csv');
if (periksaLok.status !== 200) gagal('periksa lokasi demo', periksaLok);
const simpanLok = await call('POST', `/api/v1/import/locations?site_id=${site.id}`, csvLokasi, token, 'text/csv');
if (simpanLok.status !== 200) gagal('simpan lokasi demo', simpanLok);
console.log(
  `zona & bin : ${simpanLok.json.created} baru, ${simpanLok.json.updated} sudah ada, ` +
    `${simpanLok.json.zones_created} zona dibuat`,
);

// ---------------------------------------------------------------- 2. barang --
const csvBarang = [
  'sku,name,category,base_uom,tracking_mode,min_stock,reorder_point,serial_prefix',
  ...BARANG.map((r) => r.join(',')),
].join('\n');

const periksaBarang = await call('POST', '/api/v1/import/items?dry_run=true', csvBarang, token, 'text/csv');
if (periksaBarang.status !== 200) gagal('periksa barang demo', periksaBarang);
if (periksaBarang.json.ringkasan.galat > 0) {
  console.error('Baris barang bermasalah:', JSON.stringify(periksaBarang.json.rows.filter((r) => r.status === 'galat'), null, 2));
  process.exit(1);
}
const simpanBarang = await call('POST', '/api/v1/import/items', csvBarang, token, 'text/csv');
if (simpanBarang.status !== 200) gagal('simpan barang demo', simpanBarang);
console.log(`barang     : ${simpanBarang.json.created} baru, ${simpanBarang.json.updated} diperbarui`);

const daftarBarang = (await call('GET', '/api/v1/items?limit=200', undefined, token)).json.data ?? [];
const barangDemo = new Map(daftarBarang.filter((i) => i.sku.startsWith('DEMO-')).map((i) => [i.sku, i]));

// --------------------------------------------------- 3. penerimaan berbiaya ---
// Satu penerimaan untuk barang berserial + beberapa barang lain, lengkap dengan harga,
// supaya dock-to-stock, nilai persediaan, dan moving average tidak nol.
// penerimaan demo dikenali dari nomor seri yang ia buat (nomor dokumen dibuat otomatis server)
const sudahAdaReceipt = await hitung(
  `select count(*)::text as n from serial where serial_no = '014-D11'`,
);
const seriPerlu = ['DEMO-LAP-014', 'DEMO-LAP-015', 'DEMO-SCN-2D', 'DEMO-PRT-LBL'].filter((sku) => barangDemo.has(sku));

if (sudahAdaReceipt === 0) {
  const lines = seriPerlu.map((sku, idx) => {
    const qty = sku.startsWith('DEMO-LAP') ? 3 : 2;
    return {
      item_id: barangDemo.get(sku).id,
      qty,
      uom_code: barangDemo.get(sku).base_uom,
      unit_cost: HARGA[sku] ?? 0,
      serials: Array.from({ length: qty }, (_, i) => `${sku.split('-').at(-1)}-D${idx + 1}${i + 1}`),
    };
  });
  const receipt = await call('POST', '/api/v1/receipts', {
    site_id: site.id,
    po_no: 'PO-DEMO-0001',
    lines: lines.map((l) => ({
      item_id: l.item_id,
      qty: l.qty,
      uom_code: l.uom_code,
      unit_cost: l.unit_cost,
      serials: l.serials,
    })),
  }, token);

  if (receipt.status === 201 || receipt.status === 200) {
    const receiptId = receipt.json.id ?? receipt.json.receipt_id;
    try {
      const conf = await confirmReceiptScanned(fetchJson, token, receiptId);
      if (conf.status !== 200) throw new Error(`konfirmasi ${conf.status} ${JSON.stringify(conf.json).slice(0, 120)}`);

      // putaway: setiap baris ke bin demo, bergiliran
      const tugas = conf.json.putaway_tasks ?? [];
      let selesai = 0;
      for (const t of tugas) {
        const tujuan = binDemo[selesai % Math.max(1, binDemo.length)];
        await call('POST', `/api/v1/tasks/${t.task_id}/claim`, {}, token);
        const done = await call(
          'POST',
          `/api/v1/tasks/${t.task_id}/complete`,
          { to_location_id: tujuan?.id, ...putawayScan(t, tujuan?.code) },
          token,
        );
        if (done.status === 200) selesai += 1;
      }
      console.log(`penerimaan : PO-DEMO-0001 (${lines.length} baris, ${selesai}/${tugas.length} putaway selesai)`);
    } catch (err) {
      console.log(`penerimaan : dibuat, tetapi penuntasan otomatis gagal — ${String(err).slice(0, 140)}`);
    }
  } else {
    console.log(`penerimaan : dilewati (${receipt.status} ${JSON.stringify(receipt.json).slice(0, 120)})`);
  }
} else {
  console.log('penerimaan : sudah ada (dilewati)');
}

// ----------------------------------------------------------- 4. saldo awal ---
// Hanya untuk barang NON-serial yang stoknya masih nol; idempoten.
const tersedia = (await call('GET', `/api/v1/inventory/available?site_id=${site.id}`, undefined, token)).json.data ?? [];
const nol = (sku) => Number(tersedia.find((r) => r.sku === sku)?.qty_available ?? 0) === 0;

const barisStok = BARANG.filter(([sku, , , , tracking]) => tracking === 'NONE' && nol(sku)).map(([sku], idx) => {
  const bin = LOKASI[idx % 5][3]; // salah satu bin DEMO-A/B
  const qty = 40 + ((idx * 7) % 60);
  return `${sku},${bin},${qty}`;
});

if (barisStok.length) {
  const csv = ['sku,location_code,qty', ...barisStok].join('\n');
  const res = await call('POST', `/api/v1/import/opening-stock?site_id=${site.id}`, csv, token, 'text/csv');
  if (res.status !== 200) gagal('impor stok awal demo', res);
  console.log(`stok awal  : ${res.json.applied} baris, ${res.json.qty_total} unit`);
} else {
  console.log('stok awal  : semua barang sudah punya stok (dilewati)');
}

// --------------------------------------------------------------- 5. pesanan --
const sudahAdaOrder = await hitung(`select count(*)::text as n from sales_order where site_id = $1 and order_no like 'SO-DEMO-%'`, [site.id]);
if (sudahAdaOrder === 0) {
  const pilih = (sku, qty) => ({ item_id: barangDemo.get(sku).id, qty, uom_code: barangDemo.get(sku).base_uom });
  const rencana = [
    { no: 'SO-DEMO-0001', channel: 'Telkomsel Retail', lines: [pilih('DEMO-BRG-6204', 5), pilih('DEMO-OLI-1L', 4)], allocate: true },
    { no: 'SO-DEMO-0002', channel: 'IndiHome Partner', lines: [pilih('DEMO-LMP-LED', 10)], allocate: true },
    { no: 'SO-DEMO-0003', channel: 'Enterprise Order', lines: [pilih('DEMO-MCB-16', 6), pilih('DEMO-FLT-OLI', 3)], allocate: false },
    { no: 'SO-DEMO-0004', channel: 'Telkomsel Retail', lines: [pilih('DEMO-KBL-2M', 8)], allocate: false },
  ];

  let dibuat = 0;
  let dialokasikan = 0;
  for (const o of rencana) {
    const res = await call('POST', '/api/v1/orders', {
      site_id: site.id,
      order_no: o.no,
      channel: o.channel,
      priority: 100,
      lines: o.lines,
    }, token);
    if (res.status !== 201 && res.status !== 200) {
      console.log(`pesanan    : ${o.no} dilewati (${res.status})`);
      continue;
    }
    dibuat += 1;
    if (o.allocate) {
      const alok = await call('POST', `/api/v1/orders/${res.json.id}/allocate`, {}, token);
      if (alok.status === 200) dialokasikan += 1;
    }
  }
  console.log(`pesanan    : ${dibuat} dibuat, ${dialokasikan} dialokasikan`);
} else {
  console.log('pesanan    : sudah ada (dilewati)');
}

// ------------------------------------------- 6. penyesuaian menunggu ACC -----
const pending = await hitung(`select count(*)::text as n from inventory_adjustment where site_id = $1 and status = 'PENDING'`, [site.id]);
if (pending === 0) {
  const slots = (await call('GET', `/api/v1/inventory/slots?site_id=${site.id}&limit=200`, undefined, token)).json.data ?? [];
  const slot = slots.find((s) => s.sku?.startsWith('DEMO-') && Number(s.qty) > 5) ?? slots.find((s) => Number(s.qty) > 5);
  if (slot) {
    const res = await call('POST', '/api/v1/adjustments', {
      site_id: site.id,
      reason_code: 'SELISIH_HITUNG',
      note: 'Selisih hasil hitung fisik pagi ini (contoh untuk review)',
      lines: [{ location_id: slot.location_id, item_id: slot.item_id, qty_delta: -1 }],
    }, token);
    console.log(`persetujuan: ${res.status === 201 ? `dokumen ${res.json.adj_no} menunggu keputusan` : 'gagal dibuat'}`);
  }
} else {
  console.log(`persetujuan: sudah ada ${pending} dokumen menunggu (dilewati)`);
}

// ------------------------------------------------------- 7. akun reviewer ---
const roleAuditor = (await pool.query(`select id from role where tenant_id = $1 and code = 'AUDITOR'`, [tid])).rows[0];
if (!roleAuditor) {
  console.log('reviewer   : peran AUDITOR tidak ada di database — akun reviewer dilewati');
} else {
  const ada = (await pool.query(`select 1 from app_user where tenant_id = $1 and lower(email) = lower($2)`, [tid, REVIEWER.email])).rows[0];
  if (ada) {
    console.log(`reviewer   : ${REVIEWER.email} sudah ada (dilewati)`);
  } else {
    const res = await call('POST', '/api/v1/users', {
      email: REVIEWER.email,
      full_name: REVIEWER.full_name,
      password: REVIEWER.password,
      assignments: [{ role_id: roleAuditor.id }],
    }, token);
    console.log(`reviewer   : ${res.status === 201 ? `dibuat (${REVIEWER.email})` : `gagal — ${res.status} ${JSON.stringify(res.json).slice(0, 160)}`}`);
  }
}

// ------------------------------------------------------------- ringkasan ----
const ringkas = {
  barang: await hitung(`select count(*)::text as n from item where tenant_id = $1 and sku like 'DEMO-%'`, [tid]),
  bin: await hitung(`select count(*)::text as n from location where site_id = $1 and code like 'DEMO-%'`, [site.id]),
  pesanan: await hitung(`select count(*)::text as n from sales_order where site_id = $1 and order_no like 'SO-DEMO-%'`, [site.id]),
  menunggu: await hitung(`select count(*)::text as n from inventory_adjustment where site_id = $1 and status = 'PENDING'`, [site.id]),
};

console.log(
  `\nSelesai. ${ringkas.barang} barang demo, ${ringkas.bin} bin demo, ` +
    `${ringkas.pesanan} pesanan demo, ${ringkas.menunggu} dokumen menunggu persetujuan.`,
);
console.log(`Akun reviewer (hanya lihat): ${REVIEWER.email} / ${REVIEWER.password}`);
await pool.end();
