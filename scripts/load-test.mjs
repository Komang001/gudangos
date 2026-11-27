#!/usr/bin/env node
/**
 * Uji beban ringan GudangOS.
 *
 * Tujuan: menjawab "berapa banyak orang yang bisa dilayani bersamaan?" dengan angka,
 * bukan dugaan. Bukan benchmark sintetis: yang diukur adalah endpoint yang benar-benar
 * dipakai supervisor setiap hari.
 *
 * Fase:
 *   1. /health                      — biaya dasar HTTP
 *   2. /inventory/available         — endpoint baca terberat (subquery per barang)
 *   3. /reports/throughput          — agregasi ledger + generate_series (grafik)
 *   4. /search                      — empat query sekaligus (command palette)
 *   5. POST /adjustments × N        — rebutan nomor dokumen: harus unik, tanpa galat
 *
 * Pemakaian:
 *   API_BASE=http://127.0.0.1:8090 DATABASE_URL=postgres://... node scripts/load-test.mjs
 *   CONCURRENCY=10,25 DURATION=8 node scripts/load-test.mjs
 *
 * Mengubah data: fase 5 membuat dokumen penyesuaian lalu menolaknya di akhir.
 * Jalankan terhadap database uji, bukan produksi.
 */
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
const CONCURRENCY = (process.env.CONCURRENCY ?? '10,25').split(',').map((n) => Number(n.trim())).filter(Boolean);
const DURATION = Number(process.env.DURATION ?? 8) * 1000;
const OUT_DIR = process.env.LOAD_OUT ?? '.local/load';

function pct(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function ms(n) {
  return Math.round(n * 10) / 10;
}

async function login(email, password, deviceCode) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, device_code: deviceCode, platform: 'DESKTOP' }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`login ${email} gagal: ${res.status} ${JSON.stringify(json)}`);
  return json.token;
}

/**
 * Jalankan `fn` terus-menerus selama DURATION dengan `conc` pekerja paralel.
 * Mengembalikan latensi tiap permintaan + kode status.
 */
async function jalankan(conc, fn) {
  const latensi = [];
  const status = new Map();
  const akhir = Date.now() + DURATION;

  async function pekerja() {
    while (Date.now() < akhir) {
      const t0 = performance.now();
      try {
        const kode = await fn();
        latensi.push(performance.now() - t0);
        status.set(kode, (status.get(kode) ?? 0) + 1);
      } catch {
        latensi.push(performance.now() - t0);
        status.set('ERR', (status.get('ERR') ?? 0) + 1);
      }
    }
  }

  const mulai = Date.now();
  await Promise.all(Array.from({ length: conc }, () => pekerja()));
  const detik = Math.max(0.001, (Date.now() - mulai) / 1000);
  return {
    conc,
    n: latensi.length,
    rps: Math.round((latensi.length / detik) * 10) / 10,
    p50: ms(pct(latensi, 50)),
    p95: ms(pct(latensi, 95)),
    p99: ms(pct(latensi, 99)),
    max: ms(Math.max(...latensi, 0)),
    status: Object.fromEntries(status),
    galat: status.get('ERR') ?? 0,
  };
}

async function main() {
  const admin = await login('admin@gudangos.local', 'Admin#12345', 'LOAD-ADMIN');
  const sites = await (await fetch(`${BASE}/api/v1/sites`, { headers: { authorization: `Bearer ${admin}` } })).json();
  const site = (sites.data ?? []).find((s) => s.code === 'WH-JKT') ?? sites.data?.[0];
  if (!site) throw new Error('tidak ada gudang untuk diuji');

  const items = await (await fetch(`${BASE}/api/v1/items?limit=200`, { headers: { authorization: `Bearer ${admin}` } })).json();
  const barang = (items.data ?? [])[0];
  const slots = await (await fetch(`${BASE}/api/v1/inventory/slots?item_id=${barang.id}`, { headers: { authorization: `Bearer ${admin}` } })).json();
  const bin = (slots.data ?? [])[0];

  const auth = { authorization: `Bearer ${admin}` };
  const hasil = [];
  const catat = (nama, r) => {
    hasil.push({ endpoint: nama, ...r });
    console.log(
      `  ${nama.padEnd(30)} c=${String(r.conc).padEnd(3)} rps=${String(r.rps).padEnd(7)} ` +
        `p50=${String(r.p50).padEnd(6)} p95=${String(r.p95).padEnd(7)} p99=${String(r.p99).padEnd(7)} max=${r.max} galat=${r.galat}`,
    );
  };

  console.log(`Uji beban ${BASE} — ${DURATION / 1000} detik per fase, konkurensi ${CONCURRENCY.join(', ')}\n`);

  for (const conc of CONCURRENCY) {
    catat(
      'GET /health',
      await jalankan(conc, async () => (await fetch(`${BASE}/health`)).status),
    );
    catat(
      'GET /inventory/available',
      await jalankan(conc, async () => (await fetch(`${BASE}/api/v1/inventory/available?site_id=${site.id}`, { headers: auth })).status),
    );
    catat(
      'GET /reports/throughput',
      await jalankan(conc, async () => (await fetch(`${BASE}/api/v1/reports/throughput?site_id=${site.id}&days=14`, { headers: auth })).status),
    );
    catat(
      'GET /search',
      await jalankan(conc, async () => (await fetch(`${BASE}/api/v1/search?q=SPR&site_id=${site.id}`, { headers: auth })).status),
    );
    catat(
      'POST /auth/login',
      await jalankan(conc, async () => {
        const res = await fetch(`${BASE}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'admin@gudangos.local', password: 'Admin#12345', device_code: 'LOAD-ADM', platform: 'DESKTOP' }),
        });
        return res.status;
      }),
    );
  }

  // ------------------------------------------------ fase 5: rebutan nomor ---
  console.log('\nRebutan nomor dokumen (20 permintaan bersamaan):');
  const janji = Array.from({ length: 20 }, (_, i) =>
    fetch(`${BASE}/api/v1/adjustments`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        site_id: site.id,
        reason_code: 'SELISIH_HITUNG',
        note: `uji beban ${i}`,
        lines: [{ location_id: bin.location_id, item_id: barang.id, qty_delta: 0.001 }],
      }),
    }).then(async (r) => ({ status: r.status, json: await r.json() })),
  );
  const t0 = performance.now();
  const jawab = await Promise.all(janji);
  const durasiTulis = performance.now() - t0;

  const dibuat = jawab.filter((j) => j.status === 201);
  const nomor = dibuat.map((j) => j.json.adj_no);
  const unik = new Set(nomor);
  const galatTulis = jawab.filter((j) => j.status !== 201);

  console.log(`  ${dibuat.length}/20 dokumen dibuat dalam ${Math.round(durasiTulis)} ms`);
  console.log(`  nomor unik          : ${unik.size}/${nomor.length}`);
  console.log(`  galat               : ${galatTulis.length}${galatTulis.length ? ' -> ' + JSON.stringify(galatTulis.slice(0, 3)) : ''}`);

  const urut = nomor
    .map((n) => Number(n.split('-').at(-1)))
    .sort((a, b) => a - b);
  const celah = urut.some((v, i) => i > 0 && v !== urut[i - 1] + 1);
  console.log(`  deret tanpa celah   : ${celah ? 'TIDAK (ada nomor terlewat)' : 'ya'}`);

  // bersihkan dokumen uji
  const spv = await login('supervisor@gudangos.local', 'Super#12345', 'LOAD-SPV');
  for (const j of dibuat) {
    await fetch(`${BASE}/api/v1/adjustments/${j.json.id}/reject`, {
      method: 'POST',
      headers: { authorization: `Bearer ${spv}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reject_reason: 'selesai uji beban' }),
    });
  }
  console.log(`  ${dibuat.length} dokumen uji ditolak (dibersihkan)`);

  // ------------------------------------------------------------- simpan -----
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const berkas = path.join(OUT_DIR, `load-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(
    berkas,
    JSON.stringify(
      {
        base: BASE,
        durasi_detik: DURATION / 1000,
        hasil,
        tulis: {
          dibuat: dibuat.length,
          unik: unik.size,
          galat: galatTulis.length,
          ms: Math.round(durasiTulis),
          celah_nomor: celah,
        },
      },
      null,
      2,
    ),
  );
  console.log(`\nHasil lengkap: ${berkas}`);

  // ------------------------------------------------------------- penilaian --
  const target = hasil.filter((h) => h.endpoint.startsWith('GET'));
  const lambat = target.filter((h) => h.p95 > 200);
  const gagal = target.filter((h) => h.galat > 0 || Object.keys(h.status).some((k) => k !== '200'));
  console.log('\nPenilaian:');
  console.log(`  endpoint baca dengan p95 > 200 ms : ${lambat.length ? lambat.map((h) => `${h.endpoint}@c${h.conc}=${h.p95}ms`).join(', ') : 'tidak ada'}`);
  console.log(`  endpoint baca dengan galat/status : ${gagal.length ? gagal.map((h) => h.endpoint).join(', ') : 'tidak ada'}`);
  console.log(`  nomor dokumen aman saat rebutan   : ${unik.size === nomor.length && galatTulis.length === 0 ? 'ya' : 'TIDAK'}`);

  const adaMasalah = lambat.length > 0 || gagal.length > 0 || unik.size !== nomor.length || galatTulis.length > 0;
  process.exit(adaMasalah ? 1 : 0);
}

main().catch((err) => {
  console.error('uji beban gagal:', err.message);
  process.exit(2);
});
