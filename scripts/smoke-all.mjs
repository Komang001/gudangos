#!/usr/bin/env node
/**
 * Jalankan SEMUA smoke test dalam urutan yang benar.
 *
 * Urutan penting: sebagian tes memakai stok yang dibuat tes sebelumnya
 * (inbound membuat stok, transfer memindahkan sebagian, outbound menghabiskan).
 *
 *   node scripts/smoke-all.mjs                     # default: http://127.0.0.1:8080 (DB dev)
 *   API_BASE=http://127.0.0.1:8090 DATABASE_URL=postgres://... node scripts/smoke-all.mjs
 *
 * Untuk hasil paling bersih, arahkan ke database kosong:
 *   createdb gudangos_test; migrasi 0001..terakhir; seed-demo-users; lalu jalankan skrip ini.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiBase = process.env.API_BASE ?? 'http://127.0.0.1:8080';

const suites = [
  ['smoke-flow', 'inbound: terima barang, putaway, selesaikan task'],
  ['smoke-scan-inbound', 'scan penerimaan & putaway + kebijakan per gudang'],
  ['smoke-counting', 'cycle count + approval (butuh stok dari inbound)'],
  ['smoke-transfers-returns', 'transfer antar gudang + retur pelanggan'],
  ['smoke-allocation', 'strategi pengambilan FEFO/FIFO/LIFO dari database'],
  ['smoke-outbound', 'alokasi, wave picking, shipment'],
  ['smoke-partial', 'kirim sebagian, short pick, backorder'],
  ['smoke-valuation', 'nilai persediaan moving average + shrinkage'],
  ['smoke-sync', 'sinkronisasi offline idempoten'],
  ['smoke-efficiency', 'replenishment, interleaving, expiry, slotting, KPI'],
  ['smoke-rbac', 'izin dari database, batas per gudang'],
  ['smoke-users', 'buat/nonaktifkan pengguna, reset password'],
  ['smoke-masterdata', 'barang, zona, bin, import CSV, label barcode'],
  ['smoke-import', 'impor master data: periksa (dry run) lalu simpan + zona & bin'],
  ['smoke-quarantine', 'karantina & pelepasan QC'],
  ['smoke-sessions', 'sesi & perangkat (token bisa dicabut)'],
  ['smoke-charts', 'grafik Ringkasan: throughput & umur persetujuan'],
  ['smoke-search', 'pencarian cepat: barang, bin, pesanan, penerimaan + izin'],
  ['smoke-auth-perf', 'hashing password paralel (login tidak memblokir API)'],
  ['smoke-notifications', 'notifikasi approval, eskalasi & stok menipis'],
  ['smoke-reviewer', 'akun reviewer read-only: baca boleh, tulis ditolak 403'],
  // Terakhir: skrip ini sengaja memicu throttle login, jadi jangan dijalankan
  // sebelum suite lain yang masih butuh login normal.
  ['smoke-hardening', 'throttle login, jejak audit, ekspor CSV, backup & status ops'],
];

console.log(`Menjalankan ${suites.length} smoke test terhadap ${apiBase}\n`);

const results = [];
for (const [name, description] of suites) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [`apps/api/scripts/${name}.mjs`], {
    cwd: root,
    env: { ...process.env, API_BASE: apiBase },
    encoding: 'utf8',
  });
  const ok = res.status === 0;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const assertions = (res.stdout ?? '').match(/^\s+ok /gm)?.length ?? 0;
  results.push({ name, ok, assertions, seconds });
  const assertionText = assertions ? `${String(assertions).padStart(3)} asersi` : '  skenario';
  console.log(`${ok ? 'LULUS' : 'GAGAL'}  ${name.padEnd(26)} ${assertionText}  ${seconds}s  — ${description}`);
  if (!ok) {
    const lines = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.split('\n').filter((l) => l.trim());
    const fails = lines.filter((l) => l.includes('FAIL'));
    const shown = fails.length ? fails.slice(0, 5) : lines.slice(-12);
    for (const line of shown) console.log(`       ${line.trim().slice(0, 300)}`);
  }
}

const failed = results.filter((r) => !r.ok);
const totalAssertions = results.reduce((s, r) => s + r.assertions, 0);
console.log(`\n${failed.length === 0 ? 'SEMUA LULUS' : `${failed.length} GAGAL`} — ${results.length - failed.length}/${results.length} suite, ${totalAssertions} asersi`);
process.exit(failed.length === 0 ? 0 : 1);
