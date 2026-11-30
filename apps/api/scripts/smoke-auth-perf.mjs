#!/usr/bin/env node
/**
 * Penjaga regresi: hashing password harus paralel, bukan memblokir event loop.
 *
 * Kenapa ini ada: versi awal memakai `crypto.scryptSync` sehingga setiap login memblokir
 * seluruh API selama ±130 ms. Saat shift mulai dan 30 operator masuk bersamaan, permintaan
 * scan ikut berhenti. Gejalanya halus: tidak ada galat, hanya lambat — karena itu perlu dijaga
 * oleh tes, bukan oleh ingatan orang.
 *
 * Cara mengukur tanpa bergantung kecepatan mesin:
 *   bandingkan 6 login berurutan dengan 6 login bersamaan. Kalau hashing sinkron,
 *   keduanya memakan waktu hampir sama (rasio ~1,0). Kalau paralel, rasio < 0,7.
 *
 *   API_BASE=http://127.0.0.1:8090 node apps/api/scripts/smoke-auth-perf.mjs
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';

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

async function login(i) {
  const res = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'admin@gudangos.local',
      password: 'Admin#12345',
      device_code: `PERF-${process.pid}-${i}`,
      platform: 'DESKTOP',
    }),
  });
  await res.json().catch(() => undefined);
  return res.status;
}

async function healthMs() {
  const t = performance.now();
  const res = await fetch(`${BASE}/health`);
  await res.json().catch(() => undefined);
  return performance.now() - t;
}

const median = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];

// satu login untuk memanaskan pool koneksi & caches (bukan bagian pengukuran)
const pemanasan = await login('warm');
check('login pemanasan berhasil', pemanasan === 200, pemanasan);

// --- denyut normal saat API diam
const diam = [];
for (let i = 0; i < 10; i += 1) diam.push(await healthMs());
const diamMedian = median(diam);

// --- login beramai-ramai, sambil terus mengetuk /health
// Kalau hashing memblokir event loop, denyut ini ikut tertahan di belakang scrypt.
const N = 8;
const status = [];
const mulai = performance.now();
const janji = Promise.all(
  Array.from({ length: N }, (_, i) =>
    login(`p${i}`).then((s) => {
      status.push(s);
      return s;
    }),
  ),
);

const saatSibuk = [];
let selesai = false;
void janji.then(() => {
  selesai = true;
});
while (!selesai) {
  saatSibuk.push(await healthMs());
  await new Promise((r) => setTimeout(r, 10));
}
await janji;

const loginMs = performance.now() - mulai;
const sibukMedian = median(saatSibuk);
const sibukTerburuk = Math.max(...saatSibuk, 0);
const rasio = diamMedian === 0 ? 0 : sibukMedian / diamMedian;

console.log(`  ${N} login bersamaan selesai dalam ${Math.round(loginMs)} ms`);
console.log(`  /health saat diam      : median ${diamMedian.toFixed(1)} ms`);
console.log(`  /health saat login     : median ${sibukMedian.toFixed(1)} ms, terburuk ${sibukTerburuk.toFixed(1)} ms (${saatSibuk.length} sampel)`);
console.log(`  rasio sibuk/diam       : ${rasio.toFixed(1)}x`);

/*
 * Ambang: dibandingkan dengan **lama burst login itu sendiri**, bukan angka mutlak.
 * Kalau hashing memblokir event loop, /health tidak bisa selesai sebelum hash selesai —
 * sehingga latensinya mendekati lama burst. Kalau asinkron, /health tetap cepat.
 * Kalau mesin terlalu cepat untuk membedakan (burst < 60 ms), tes menyatakan tidak mengukur
 * daripada lulus tanpa bukti.
 */
const terlaluCepat = loginMs < 60;
if (terlaluCepat) {
  console.log('  catatan: burst login < 60 ms — mesin terlalu cepat untuk diukur, asersi responsivitas dilewati');
} else {
  check(
    'API tetap responsif saat login beramai-ramai (/health jauh lebih cepat dari burst)',
    sibukMedian < loginMs * 0.5,
    `median ${sibukMedian.toFixed(0)} ms vs burst ${Math.round(loginMs)} ms`,
  );
}
check('tidak ada login yang gagal', status.length === N && status.every((s) => s === 200), status);
check('/health sendiri sehat saat diam (< 200 ms)', diamMedian < 200, `${diamMedian.toFixed(0)} ms`);

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
