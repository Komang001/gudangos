#!/usr/bin/env node
/**
 * Smoke test data grafik Ringkasan:
 *   1. /reports/throughput -> tepat N hari (termasuk hari kosong), urut naik, hari terakhir = hari ini (zona gudang)
 *   2. angka grafik HARUS sama dengan ledger: sum(in) = sum(qty_delta>0), sum(out) = sum(-qty_delta<0), jumlah pergerakan
 *   3. gudang lain tidak ikut terhitung (lingkup site)
 *   4. batas parameter (days=1 -> minimum 7, days=999 -> maksimum 90), site hilang -> 400, site asing -> 404
 *   5. /reports/approval-aging -> empat ember, dokumen 30 jam masuk >24 jam, terlama terhitung
 *   6. izin: peran tanpa report.read ditolak 403
 *
 *   API_BASE=http://127.0.0.1:8080 DATABASE_URL=postgres://... node apps/api/scripts/smoke-charts.mjs
 */
import pg from 'pg';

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
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  return { status: res.status, json };
}

const pool = new pg.Pool({ connectionString: DB });

const admin = (await req('POST', '/api/v1/auth/login', null, {
  email: 'admin@gudangos.local',
  password: 'Admin#12345',
})).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data ?? [];
const whJkt = sites.find((s) => s.code === 'WH-JKT');
const wh2 = sites.find((s) => s.code === 'WH2');
check('dua gudang tersedia untuk uji lingkup', Boolean(whJkt && wh2), sites.map((s) => s.code));

// ---------------------------------------------------------------- 1. bentuk --
const t14 = await req('GET', `/api/v1/reports/throughput?site_id=${whJkt.id}&days=14`, admin);
check('throughput 200', t14.status === 200, t14.json);
const days = t14.json.days ?? [];
check('tepat 14 hari (termasuk hari kosong)', days.length === 14, days.length);
check('urut naik', days.every((d, i) => i === 0 || days[i - 1].date < d.date), days.map((d) => d.date));
const hariIni = (await pool.query(
  `select (now() at time zone timezone)::date::text as d from site where id = $1`,
  [whJkt.id],
)).rows[0].d;
check('hari terakhir = hari ini menurut zona gudang', days.at(-1)?.date === hariIni, `${days.at(-1)?.date} vs ${hariIni}`);
check(
  'setiap hari punya in_qty, out_qty, movements berupa angka',
  days.every((d) => ['in_qty', 'out_qty', 'movements'].every((k) => typeof d[k] === 'number')),
  days.at(-1),
);

// ------------------------------------------- 2. cocokkan dengan ledger ------
const sql = await pool.query(
  `select coalesce(sum(case when qty_delta > 0 then qty_delta end), 0)::text as masuk,
          coalesce(sum(case when qty_delta < 0 then -qty_delta end), 0)::text as keluar,
          count(*)::text as n
     from stock_ledger
    where tenant_id = (select tenant_id from site where id = $1)
      and site_id = $1
      and occurred_at >= now() - interval '14 days'`,
  [whJkt.id],
);
const harapan = {
  masuk: Number(sql.rows[0].masuk),
  keluar: Number(sql.rows[0].keluar),
  n: Number(sql.rows[0].n),
};
const jumlahHari = (key) => days.reduce((s, d) => s + d[key], 0);
check('total masuk grafik = sum(qty_delta>0) di ledger', Math.abs(jumlahHari('in_qty') - harapan.masuk) < 0.001, {
  grafik: jumlahHari('in_qty'),
  ledger: harapan.masuk,
});
check('total keluar grafik = sum(-qty_delta<0) di ledger', Math.abs(jumlahHari('out_qty') - harapan.keluar) < 0.001, {
  grafik: jumlahHari('out_qty'),
  ledger: harapan.keluar,
});
// ledger dibatasi 14 hari kalender; endpoint memotong per hari, jadi boleh <=
check('jumlah pergerakan tidak melebihi ledger 14 hari', jumlahHari('movements') <= harapan.n, {
  grafik: jumlahHari('movements'),
  ledger: harapan.n,
});

// ---------------------------------------------------- 3. lingkup gudang -----
const t2 = await req('GET', `/api/v1/reports/throughput?site_id=${wh2.id}&days=14`, admin);
check('throughput gudang kedua 200', t2.status === 200, t2.json);
const wh2Movements = (t2.json.days ?? []).reduce((s, d) => s + d.movements, 0);
const whJktMovements = jumlahHari('movements');
const wh2Ledger = Number((await pool.query(
  'select count(*)::text as n from stock_ledger where site_id = $1 and occurred_at >= now() - interval \'14 days\'',
  [wh2.id],
)).rows[0].n);
check('gudang kedua hanya menghitung ledger gudangnya sendiri', wh2Movements === wh2Ledger, {
  grafik: wh2Movements,
  ledger: wh2Ledger,
});
check('dua gudang tidak saling menimpa', whJktMovements === 0 || wh2Movements === 0 || whJktMovements !== wh2Movements, {
  whJkt: whJktMovements,
  wh2: wh2Movements,
});

// --------------------------------------------------------- 4. batas param ---
const t7 = await req('GET', `/api/v1/reports/throughput?site_id=${whJkt.id}&days=7`, admin);
check('days=7 menghasilkan 7 hari', (t7.json.days ?? []).length === 7, (t7.json.days ?? []).length);
const tMin = await req('GET', `/api/v1/reports/throughput?site_id=${whJkt.id}&days=1`, admin);
check('days=1 dijepit ke minimum 7', (tMin.json.days ?? []).length === 7, (tMin.json.days ?? []).length);
const tMax = await req('GET', `/api/v1/reports/throughput?site_id=${whJkt.id}&days=999`, admin);
check('days=999 dijepit ke maksimum 90', (tMax.json.days ?? []).length === 90, (tMax.json.days ?? []).length);

const tanpaSite = await req('GET', '/api/v1/reports/throughput', admin);
check('tanpa site_id -> 400 missing_site', tanpaSite.status === 400 && tanpaSite.json.error?.code === 'missing_site', tanpaSite.json);
const siteAsing = await req('GET', '/api/v1/reports/throughput?site_id=00000000-0000-0000-0000-000000000000', admin);
check('site tidak dikenal -> 404 site_not_found', siteAsing.status === 404 && siteAsing.json.error?.code === 'site_not_found', siteAsing.json);

// --------------------------------------------- 5. umur persetujuan stok -----
// Pilih barang yang masih punya stok (jangan berasumsi suite lain menyisakan stok).
const tersedia = (await req('GET', `/api/v1/inventory/available?site_id=${whJkt.id}`, admin)).json.data ?? [];
const kandidat = tersedia.find((r) => Number(r.qty_available) >= 1);
check('ada barang dengan stok tersedia', Boolean(kandidat), tersedia.length);
const barang = { id: kandidat.item_id, sku: kandidat.sku };
const slots = (await req('GET', `/api/v1/inventory/slots?item_id=${barang.id}`, admin)).json.data ?? [];
const bin = slots.find((s) => Number(s.qty) > 0);
check('ada slot berisi stok untuk diajukan penyesuaian', Boolean(bin), slots.length);

async function buatPenyesuaian(catatan) {
  const res = await req('POST', '/api/v1/adjustments', admin, {
    site_id: whJkt.id,
    reason_code: 'SELISIH_HITUNG',
    note: catatan,
    lines: [{ location_id: bin.location_id, item_id: barang.id, qty_delta: 0.01 }],
  });
  return res.json;
}

const adoBaru = await buatPenyesuaian('uji aging baru');
const ado10 = await buatPenyesuaian('uji aging 10 jam');
const ado30 = await buatPenyesuaian('uji aging 30 jam');
check('tiga pengajuan dibuat', [adoBaru, ado10, ado30].every((a) => a.id), [adoBaru.adj_no, ado10.adj_no, ado30.adj_no]);

// mundurkan waktu: satu 10 jam, satu 30 jam
await pool.query(`update inventory_adjustment set created_at = now() - interval '10 hours' where id = $1`, [ado10.id]);
await pool.query(`update inventory_adjustment set created_at = now() - interval '30 hours' where id = $1`, [ado30.id]);

const aging = await req('GET', `/api/v1/reports/approval-aging?site_id=${whJkt.id}`, admin);
check('aging 200 + empat ember', aging.status === 200 && (aging.json.buckets ?? []).length === 4, aging.json.buckets);
const ember = Object.fromEntries((aging.json.buckets ?? []).map((b) => [b.bucket, b.count]));
check('dokumen baru masuk ember <2 jam', ember.lt2 >= 1, ember);
check('dokumen 10 jam masuk ember 8-24 jam', ember.h8_24 >= 1, ember);
check('dokumen 30 jam masuk ember >24 jam', ember.gt24 >= 1, ember);
check('jumlah menunggu >= 3', aging.json.pending_total >= 3, aging.json.pending_total);
check('terlama >= 30 jam', (aging.json.oldest_hours ?? 0) >= 30, aging.json.oldest_hours);
check(
  'ember dijumlahkan = pending_total',
  (aging.json.buckets ?? []).reduce((s, b) => s + b.count, 0) === aging.json.pending_total,
  aging.json.pending_total,
);

// ---------------------------------------------------------- 6. izin ---------
const pickerLogin = await req('POST', '/api/v1/auth/login', null, {
  email: 'picker@gudangos.local',
  password: 'Picker#12345',
});
let picker = pickerLogin.json.token;
let tanpaIzin = null;
if (picker) {
  tanpaIzin = await req('GET', `/api/v1/reports/throughput?site_id=${whJkt.id}&days=14`, picker);
} else {
  // akun demo berbeda-beda antar seed: cari pengguna mana pun yang tidak punya report.read
  const kandidat = (await req('GET', '/api/v1/users?limit=50', admin)).json.data ?? [];
  for (const u of kandidat) {
    if (u.email === 'admin@gudangos.local') continue;
    const coba = await req('POST', '/api/v1/auth/login', null, { email: u.email, password: 'Picker#12345' });
    if (coba.json.token) {
      const tolak = await req('GET', `/api/v1/reports/throughput?site_id=${whJkt.id}`, coba.json.token);
      if (tolak.status === 403) {
        tanpaIzin = tolak;
        break;
      }
    }
  }
}
check('peran tanpa report.read ditolak 403', tanpaIzin?.status === 403, tanpaIzin?.json ?? 'tidak ada akun tanpa izin');

// ------------------------------------------------------------- bersihkan ----
for (const a of [adoBaru, ado10, ado30]) {
  await req('POST', `/api/v1/adjustments/${a.id}/reject`, admin, { reject_reason: 'selesai uji grafik' });
}
await pool.end();

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
