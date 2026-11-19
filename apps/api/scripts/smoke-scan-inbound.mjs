#!/usr/bin/env node
/**
 * Smoke test verifikasi scan di pintu masuk barang:
 *   A. Penerimaan wajib cocok: dock, barcode barang, dan nomor seri.
 *   B. Putaway wajib cocok: barang yang ditaruh dan bin tujuan.
 *   C. Kewajiban itu kebijakan database (site.require_scan_*), bukan hardcode:
 *      dimatikan lewat SQL → alur tanpa scan diterima, dinyalakan lagi → ditolak.
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-scan-inbound.mjs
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

const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });
const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const site = (await req('GET', '/api/v1/sites', admin)).json.data.find((s) => s.code === 'WH-JKT');
const items = (await req('GET', '/api/v1/items?limit=200', admin)).json.data;
const bulk = items.find((i) => i.sku === 'SPR-BRG-002');
const serialItem = items.find((i) => i.sku === 'ELK-LAP-001');
const pool = new pg.Pool({ connectionString: DB });
const stamp = Date.now().toString(36).toUpperCase().slice(-5);

async function available(itemId) {
  const rows = (await req('GET', `/api/v1/inventory/available?site_id=${site.id}`, admin)).json.data ?? [];
  return Number(rows.find((r) => r.item_id === itemId)?.qty_available ?? 0);
}

async function buatPenerimaan(serials) {
  const res = await req('POST', '/api/v1/receipts', admin, {
    site_id: site.id,
    po_no: `PO-SCAN-${stamp}`,
    lines: [
      { item_id: bulk.id, qty: 10, uom_code: 'PCS' },
      { item_id: serialItem.id, qty: serials.length, uom_code: 'PCS', serials },
    ],
  });
  return res;
}

// ===========================================================================
console.log('A. Penerimaan: dock, barang, dan nomor seri harus cocok');
const serials = [`SN-SCAN-${stamp}-1`, `SN-SCAN-${stamp}-2`];
const stokSebelum = await available(bulk.id);
const rec = await buatPenerimaan(serials);
check('dokumen penerimaan dibuat', rec.status === 201, rec.json);
const receiptId = rec.json.id;

const doc = (await req('GET', `/api/v1/receipts/${receiptId}`, admin)).json;
check('dokumen memuat kode dock untuk dipindai', Boolean(doc.dock_code), doc.dock_code);
check('baris berseri memuat daftar nomor seri', (doc.lines.find((l) => l.sku === serialItem.sku)?.serials ?? []).length === 2, doc.lines);

const tanpaScan = await req('POST', `/api/v1/receipts/${receiptId}/confirm`, admin, {});
check('konfirmasi tanpa scan ditolak 400 scan_required', tanpaScan.status === 400 && tanpaScan.json.error.code === 'scan_required', tanpaScan.json);
check('stok belum bertambah sebelum diverifikasi', (await available(bulk.id)) === stokSebelum);

const dockSalah = await req('POST', `/api/v1/receipts/${receiptId}/confirm`, admin, { scanned_location: 'DOCK-SALAH' });
check('dock salah ditolak 409 wrong_location', dockSalah.status === 409 && dockSalah.json.error.code === 'wrong_location', dockSalah.json);

const lineBulk = doc.lines.find((l) => l.sku === bulk.sku);
const lineSerial = doc.lines.find((l) => l.sku === serialItem.sku);

const barangKurang = await req('POST', `/api/v1/receipts/${receiptId}/confirm`, admin, {
  scanned_location: doc.dock_code,
  lines: [{ line_id: lineBulk.id, scanned_item: bulk.sku }],
});
check('baris yang belum discan ditolak 400 scan_required', barangKurang.status === 400 && barangKurang.json.error.code === 'scan_required', barangKurang.json);

const barangSalah = await req('POST', `/api/v1/receipts/${receiptId}/confirm`, admin, {
  scanned_location: doc.dock_code,
  lines: [
    { line_id: lineBulk.id, scanned_item: 'BRG-SALAH' },
    { line_id: lineSerial.id, scanned_item: serialItem.sku, scanned_serials: serials },
  ],
});
check('barcode barang salah ditolak 409 wrong_item', barangSalah.status === 409 && barangSalah.json.error.code === 'wrong_item', barangSalah.json);

const seriKurang = await req('POST', `/api/v1/receipts/${receiptId}/confirm`, admin, {
  scanned_location: doc.dock_code,
  lines: [
    { line_id: lineBulk.id, scanned_item: bulk.sku },
    { line_id: lineSerial.id, scanned_item: serialItem.sku, scanned_serials: [serials[0]] },
  ],
});
check('jumlah seri tidak lengkap ditolak 409 wrong_serial', seriKurang.status === 409 && seriKurang.json.error.code === 'wrong_serial', seriKurang.json);

const seriSalah = await req('POST', `/api/v1/receipts/${receiptId}/confirm`, admin, {
  scanned_location: doc.dock_code,
  lines: [
    { line_id: lineBulk.id, scanned_item: bulk.sku },
    { line_id: lineSerial.id, scanned_item: serialItem.sku, scanned_serials: [serials[0], 'SN-ORANG-LAIN'] },
  ],
});
check('nomor seri asing ditolak 409 wrong_serial', seriSalah.status === 409 && seriSalah.json.error.code === 'wrong_serial', seriSalah.json);
check('percobaan gagal tidak mengubah stok', (await available(bulk.id)) === stokSebelum);

const benar = await confirmReceiptScanned(
  (m, p, t, b) => req(m, p, t, b),
  admin,
  receiptId,
);
check('konfirmasi dengan scan lengkap diterima', benar.status === 200, benar.json);
check('stok bertambah setelah verifikasi', (await available(bulk.id)) === stokSebelum + 10, null);
check('tugas putaway terbentuk', (benar.json.putaway_tasks ?? []).length === 2, benar.json.putaway_tasks);

const bukti = await pool.query(`select scanned_at, scan_evidence from receipt where id = $1`, [receiptId]);
const ev = bukti.rows[0];
check('bukti scan tersimpan di dokumen', Boolean(ev.scanned_at) && (ev.scan_evidence.lines ?? []).length === 2, ev.scan_evidence);
check('bukti menyimpan dock yang dipindai', ev.scan_evidence.scanned_location === doc.dock_code, ev.scan_evidence.scanned_location);

const audit = await pool.query(
  `select after_data from audit_log where action = 'receipt.confirm' and entity_id = $1 order by created_at desc limit 1`,
  [receiptId],
);
check('audit mencatat verifikasi scan', Boolean(audit.rows[0]?.after_data?.scan_required), audit.rows[0]?.after_data);

// ===========================================================================
console.log('\nB. Putaway: barang dan bin tujuan harus cocok');
const taskBulk = benar.json.putaway_tasks.find((t) => t.sku === bulk.sku);
check('tugas putaway barang non-serial ada', Boolean(taskBulk), benar.json.putaway_tasks);

await req('POST', `/api/v1/tasks/${taskBulk.task_id}/claim`, admin, {});
const putawayTanpaScan = await req('POST', `/api/v1/tasks/${taskBulk.task_id}/complete`, admin, {});
check('putaway tanpa scan ditolak 400 scan_required', putawayTanpaScan.status === 400 && putawayTanpaScan.json.error.code === 'scan_required', putawayTanpaScan.json);

const putawayBarangSalah = await req('POST', `/api/v1/tasks/${taskBulk.task_id}/complete`, admin, {
  scanned_item: 'BRG-SALAH',
  scanned_to_location: taskBulk.to_location,
});
check('putaway barang salah ditolak 409 wrong_item', putawayBarangSalah.status === 409 && putawayBarangSalah.json.error.code === 'wrong_item', putawayBarangSalah.json);

const putawayBinSalah = await req('POST', `/api/v1/tasks/${taskBulk.task_id}/complete`, admin, {
  scanned_item: bulk.sku,
  scanned_to_location: 'BIN-SALAH',
});
check('putaway bin salah ditolak 409 wrong_destination', putawayBinSalah.status === 409 && putawayBinSalah.json.error.code === 'wrong_destination', putawayBinSalah.json);

const putawayBenar = await req('POST', `/api/v1/tasks/${taskBulk.task_id}/complete`, admin, putawayScan(taskBulk));
check('putaway dengan scan benar diterima', putawayBenar.status === 200, putawayBenar.json);

const evidenceTask = await pool.query(`select scan_evidence from task where id = $1`, [taskBulk.task_id]);
check('bukti scan putaway tersimpan di tugas', Boolean(evidenceTask.rows[0]?.scan_evidence?.scanned_to_location), evidenceTask.rows[0]);

// ===========================================================================
console.log('\nC. Kewajiban scan = kebijakan database, bukan hardcode');
await pool.query(`update site set require_scan_putaway = false where id = $1`, [site.id]);
const tugasLain = benar.json.putaway_tasks.find((t) => t.sku === serialItem.sku);
await req('POST', `/api/v1/tasks/${tugasLain.task_id}/claim`, admin, {});
const tanpaScanDiizinkan = await req('POST', `/api/v1/tasks/${tugasLain.task_id}/complete`, admin, {});
check('kebijakan dimatikan → putaway tanpa scan diterima', tanpaScanDiizinkan.status === 200, tanpaScanDiizinkan.json);
await pool.query(`update site set require_scan_putaway = true where id = $1`, [site.id]);

await pool.query(`update site set require_scan_receipt = false where id = $1`, [site.id]);
const rec2 = await buatPenerimaan([`SN-NOSCAN-${stamp}-1`]);
const tanpaScanPenerimaan = await req('POST', `/api/v1/receipts/${rec2.json.id}/confirm`, admin, {});
check('kebijakan penerimaan dimatikan → konfirmasi tanpa scan diterima', tanpaScanPenerimaan.status === 200, tanpaScanPenerimaan.json);
await pool.query(`update site set require_scan_receipt = true where id = $1`, [site.id]);

const policy = await pool.query(`select require_scan_receipt, require_scan_putaway from site where id = $1`, [site.id]);
check('kebijakan dikembalikan ke wajib scan', policy.rows[0].require_scan_receipt && policy.rows[0].require_scan_putaway, policy.rows[0]);

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
