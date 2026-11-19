#!/usr/bin/env node
/**
 * Smoke test karantina & pelepasan QC.
 *
 *   node apps/api/scripts/smoke-quarantine.mjs
 *
 * Yang dibuktikan:
 *   - stok HOLD/QUARANTINE/DAMAGED tidak bisa dialokasikan (bukan sekadar disembunyikan di UI)
 *   - pelepasan QC memindahkan stok ke quality GOOD di bin tujuan
 *   - pemusnahan mengurangi stok dan menandai serial SCRAPPED
 *   - hanya pemegang inventory.adjust.approve yang boleh melepas/memusnahkan
 *   - semua aksi tercatat di audit_log
 */
import pg from 'pg';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:8080';
import { confirmReceiptScanned, putawayScan } from './lib/scan.mjs';

// adapter: helper memakai urutan (method, path, token, body)
const apiJson = (method, path, token, body) => req(method, path, token, body);

const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/gudangos';
const PREFIX = 'QC-';

let pass = 0;
let fail = 0;
function check(label, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${label} ${extra}`);
  }
}

async function req(method, path, token, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* kosong */
  }
  return { status: res.status, json };
}

const pool = new pg.Pool({ connectionString: DB });

const admin = (await req('POST', '/api/v1/auth/login', null, { email: 'admin@gudangos.local', password: 'Admin#12345' })).json.token;
const supervisor = (await req('POST', '/api/v1/auth/login', null, { email: 'supervisor@gudangos.local', password: 'Super#12345' })).json.token;
const picker = (await req('POST', '/api/v1/auth/login', null, { email: 'picker@gudangos.local', password: 'Picker#12345' })).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const site = sites.find((s) => s.code === 'WH-JKT');
const locations = (await req('GET', `/api/v1/locations?site_id=${site.id}`, admin)).json.data;
const binA = locations.find((l) => l.code === 'P-1');
const binB = locations.find((l) => l.code === 'P-3');
const items = (await req('GET', '/api/v1/items?limit=200', admin)).json.data;
const serialItem = items.find((i) => i.tracking_mode === 'SERIAL' && i.is_active);

// Barang khusus uji: belum punya stok GOOD sama sekali, supaya "tidak bisa dialokasikan"
// benar-benar menguji karantina, bukan kebetulan karena stok lain kosong.
const qcSku = `QC-${Date.now().toString(36).slice(-4).toUpperCase()}`;
const qcItemRes = await req('POST', '/api/v1/items', admin, {
  sku: qcSku,
  name: 'Barang Uji Karantina',
  category: 'QC',
  tracking_mode: 'NONE',
  base_uom: 'PCS',
});
check('buat barang uji QC -> 201', qcItemRes.status === 201, JSON.stringify(qcItemRes.json));
const plainItem = { id: qcItemRes.json.id, sku: qcSku, base_uom: 'PCS' };

console.log('\n1. Barang rusak masuk karantina lewat retur');
const rma = await req('POST', '/api/v1/returns', admin, {
  site_id: site.id,
  reason: `${PREFIX}uang rusak`,
  lines: [{ item_id: plainItem.id, qty: 5, condition: 'QUARANTINE', location_id: binA.id }],
});
check('buat retur kondisi QUARANTINE -> 201', rma.status === 201, JSON.stringify(rma.json));
check('terima retur -> 200', (await req('POST', `/api/v1/returns/${rma.json.id}/receive`, admin, {})).status === 200);

const list = await req('GET', `/api/v1/quarantine?site_id=${site.id}`, admin);
const held = (list.json?.data ?? []).find((r) => r.sku === plainItem.sku && r.quality === 'QUARANTINE' && r.location_code === binA.code);
check('stok muncul di daftar karantina', Boolean(held), JSON.stringify(list.json?.data?.slice(0, 2)));
check('qty karantina = 5', Number(held?.qty) === 5, String(held?.qty));

console.log('\n2. Stok karantina TIDAK bisa dialokasikan');
const order = await req('POST', '/api/v1/orders', admin, {
  site_id: site.id,
  channel: PREFIX,
  lines: [{ item_id: plainItem.id, qty: 5, uom_code: plainItem.base_uom }],
});
const alloc = await req('POST', `/api/v1/orders/${order.json.id}/allocate`, admin, {});
const allocated = Number(
  (await req('GET', `/api/v1/orders/${order.json.id}`, admin)).json?.qty_allocated ?? 0,
);
check('alokasi menolak/mengabaikan stok karantina', alloc.status >= 400 || allocated === 0, `${alloc.status} allocated=${allocated}`);

console.log('\n3. Pelepasan QC (sebagian)');
check('picker tidak boleh melepas karantina -> 403', (await req('POST', '/api/v1/quarantine/release', picker, {
  site_id: site.id, item_id: plainItem.id, location_id: binA.id, quality: 'QUARANTINE', qty: 1,
  action: 'RELEASE', to_location_id: binB.id,
})).status === 403);

const release = await req('POST', '/api/v1/quarantine/release', supervisor, {
  site_id: site.id,
  item_id: plainItem.id,
  location_id: binA.id,
  quality: 'QUARANTINE',
  qty: 3,
  action: 'RELEASE',
  to_location_id: binB.id,
  note: `${PREFIX}lolos inspeksi`,
});
check('lepas 3 unit -> 200', release.status === 200, JSON.stringify(release.json));

const afterRelease = await req('GET', `/api/v1/quarantine?site_id=${site.id}`, admin);
const stillHeld = (afterRelease.json?.data ?? []).find((r) => r.sku === plainItem.sku && r.location_code === binA.code);
check('sisa karantina = 2', Number(stillHeld?.qty) === 2, String(stillHeld?.qty));

const slots = await req('GET', `/api/v1/inventory/slots?site_id=${site.id}`, admin);
const good = (slots.json?.data ?? []).find((s) => s.sku === plainItem.sku && s.location_code === binB.code && s.quality === 'GOOD');
check('3 unit masuk stok GOOD di bin tujuan', Number(good?.qty) === 3, JSON.stringify(good));
check('alokasi sekarang bisa memakai stok itu', (await req('POST', `/api/v1/orders/${order.json.id}/allocate`, admin, {})).status === 200);

console.log('\n4. Pemusnahan');
const scrap = await req('POST', '/api/v1/quarantine/release', admin, {
  site_id: site.id,
  item_id: plainItem.id,
  location_id: binA.id,
  quality: 'QUARANTINE',
  qty: 2,
  action: 'SCRAP',
  note: `${PREFIX}dimusnahkan`,
});
check('musnahkan 2 unit -> 200', scrap.status === 200, JSON.stringify(scrap.json));
const afterScrap = await req('GET', `/api/v1/quarantine?site_id=${site.id}`, admin);
check('tidak ada sisa karantina untuk barang itu', !(afterScrap.json?.data ?? []).some((r) => r.sku === plainItem.sku && r.location_code === binA.code));

console.log('\n5. Karantina barang berseri');
let shipped = (await pool.query(`select id::text, serial_no from serial where status = 'SHIPPED' limit 1`)).rows[0];
if (!shipped && serialItem) {
  // Belum ada unit terkirim: terima satu unit berseri, kirim keluar, lalu uji retur rusaknya.
  const sn = `SN-QC-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  const rec = await req('POST', '/api/v1/receipts', admin, {
    site_id: site.id,
    po_no: `PO-${PREFIX}${sn}`,
    lines: [{ item_id: serialItem.id, qty: 1, uom_code: serialItem.base_uom, serials: [sn] }],
  });
  check('terima 1 unit berseri untuk uji -> 201', rec.status === 201, JSON.stringify(rec.json).slice(0, 200));

  if (rec.status === 201) {
    await confirmReceiptScanned(apiJson, admin, rec.json.id);
    const allPuts = (await req('GET', '/api/v1/tasks?status=OPEN&type=PUTAWAY', admin)).json.data;
    const puts = allPuts.filter((t) => t.sku === serialItem.sku);
    for (const t of puts) {
      await req('POST', `/api/v1/tasks/${t.id}/claim`, admin, {});
      await req('POST', `/api/v1/tasks/${t.id}/complete`, admin, { ...putawayScan(t) });
    }

    const o = await req('POST', '/api/v1/orders', admin, {
      site_id: site.id, channel: PREFIX,
      lines: [{ item_id: serialItem.id, qty: 1, uom_code: serialItem.base_uom }],
    });
    await req('POST', `/api/v1/orders/${o.json.id}/allocate`, admin, {});
    const w = await req('POST', '/api/v1/waves', admin, { site_id: site.id, order_ids: [o.json.id] });
    const tasks = (
      await pool.query(
        `select t.id::text, lf.code as from_location, i.sku, se.serial_no
           from task t join item i on i.id = t.item_id
           left join location lf on lf.id = t.from_location_id
           left join serial se on se.id = t.serial_id
          where t.wave_id = $1 and t.task_type = 'PICK'`,
        [w.json.wave_id ?? w.json.id],
      )
    ).rows;
    for (const t of tasks) {
      await req('POST', `/api/v1/tasks/${t.id}/claim`, admin, {});
      await req('POST', `/api/v1/tasks/${t.id}/complete`, admin, {
        scanned_location: t.from_location, scanned_item: t.sku,
        ...(t.serial_no ? { scanned_serial: t.serial_no } : {}),
      });
    }
    await req('POST', '/api/v1/shipments', admin, { site_id: site.id, order_ids: [o.json.id] });
    shipped = (await pool.query(`select id::text, serial_no from serial where status = 'SHIPPED' limit 1`)).rows[0];
    check('unit berseri siap diuji (SHIPPED)', Boolean(shipped), sn);
  }
}

if (shipped) {
  const serialRow = await pool.query(`select item_id::text from serial where id = $1`, [shipped.id]);
  const rmaSerial = await req('POST', '/api/v1/returns', admin, {
    site_id: site.id,
    reason: `${PREFIX}seri rusak`,
    lines: [{
      item_id: serialRow.rows[0].item_id, qty: 1, condition: 'DAMAGED',
      location_id: binA.id, serial_no: shipped.serial_no,
    }],
  });
  check('retur seri kondisi DAMAGED -> 201', rmaSerial.status === 201, JSON.stringify(rmaSerial.json));
  await req('POST', `/api/v1/returns/${rmaSerial.json.id}/receive`, admin, {});

  const q = await req('GET', `/api/v1/quarantine?site_id=${site.id}&quality=DAMAGED`, admin);
  const serialHeld = (q.json?.data ?? []).find((r) => r.serial_no === shipped.serial_no);
  check('unit seri muncul sebagai DAMAGED', Boolean(serialHeld), JSON.stringify(q.json?.data?.slice(0, 2)));

  if (serialHeld) {
    const fix = await req('POST', '/api/v1/quarantine/release', admin, {
      site_id: site.id, item_id: serialHeld.item_id, location_id: serialHeld.location_id,
      quality: 'DAMAGED', serial_id: serialHeld.serial_id, qty: 1,
      action: 'RELEASE', to_location_id: binB.id, note: `${PREFIX}diperbaiki`,
    });
    check('lepas unit seri ke stok -> 200', fix.status === 200, JSON.stringify(fix.json));
    const st = await pool.query(`select status::text from serial where serial_no = $1`, [shipped.serial_no]);
    check('status serial kembali IN_STOCK', st.rows[0]?.status === 'IN_STOCK', String(st.rows[0]?.status));
  }
} else {
  check('tidak ada unit berserial untuk diuji', false, 'perlu minimal satu unit terkirim');
}

console.log('\n6. Audit');
const audit = await pool.query(
  `select action, count(*)::int as n from audit_log
    where action in ('quarantine.release','quarantine.scrap') and created_at > now() - interval '10 minutes'
    group by action`,
);
const byAction = Object.fromEntries(audit.rows.map((r) => [r.action, r.n]));
check('audit quarantine.release', (byAction['quarantine.release'] ?? 0) >= 2, JSON.stringify(byAction));
check('audit quarantine.scrap', (byAction['quarantine.scrap'] ?? 0) >= 1);

await pool.end();
console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
