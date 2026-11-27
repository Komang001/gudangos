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

async function waktu(fn) {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

// satu login untuk memanaskan pool koneksi & caches (bukan bagian pengukuran)
const pemanasan = await login('warm');
check('login pemanasan berhasil', pemanasan === 200, pemanasan);

const N = 8;
const sekuensial = await waktu(async () => {
  for (let i = 0; i < N; i += 1) await login(`s${i}`);
});

const bersamaan = await waktu(async () => {
  await Promise.all(Array.from({ length: N }, (_, i) => login(`p${i}`)));
});

const rasio = bersamaan / sekuensial;
console.log(`  ${N} login berurutan: ${Math.round(sekuensial)} ms`);
console.log(`  ${N} login bersamaan: ${Math.round(bersamaan)} ms (rasio ${rasio.toFixed(2)})`);

// Ambang 0,85 sengaja longgar: runner CI bisa hanya punya 2 inti sehingga keuntungan paralel
// mengecil. Hashing sinkron memberi rasio ~1,0 (semua antre), jadi 0,85 tetap memisahkan
// "paralel" dari "memblokir" tanpa bergantung kecepatan mesin.
check('login bersamaan lebih cepat dari berurutan (rasio < 0,85)', rasio < 0.85, `rasio ${rasio.toFixed(2)}`);

// selama login bersamaan, endpoint lain tidak boleh ikut membeku
let sehatTerburuk = 0;
const janji = Promise.all(Array.from({ length: N }, (_, i) => login(`q${i}`)));
const t0 = performance.now();
while (performance.now() - t0 < 400) {
  const t = performance.now();
  const res = await fetch(`${BASE}/health`);
  await res.json().catch(() => undefined);
  sehatTerburuk = Math.max(sehatTerburuk, performance.now() - t);
  await new Promise((r) => setTimeout(r, 20));
}
const status = await janji;
check('tidak ada login gagal saat bersamaan', status.every((s) => s === 200), status);
check('endpoint lain tetap responsif saat login bersamaan (/health < 400 ms)', sehatTerburuk < 400, `${Math.round(sehatTerburuk)} ms`);

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
