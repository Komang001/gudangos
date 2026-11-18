#!/usr/bin/env node
/**
 * Smoke test transfer antar gudang & retur pelanggan.
 *
 *   node apps/api/scripts/smoke-transfers-returns.mjs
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
    console.log(`  FAIL ${label} ${extra}`);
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
    json = JSON.parse(text);
  } catch {
    /* biarkan */
  }
  return { status: res.status, json };
}

const login = (email, password) => req('POST', '/api/v1/auth/login', null, { email, password });

const admin = (await login('admin@gudangos.local', 'Admin#12345')).json.token;
const picker = (await login('picker@gudangos.local', 'Picker#12345')).json.token;

const sites = (await req('GET', '/api/v1/sites', admin)).json.data;
const src = sites.find((s) => s.code === 'WH-JKT');
const dst = sites.find((s) => s.code === 'WH2');

const pool = new pg.Pool({ connectionString: DB });

// ---------- pastikan gudang tujuan punya zona + bin untuk menerima ----------
const zone = await req('POST', '/api/v1/zones', admin, { site_id: dst.id, code: 'TSTZ', name: 'Zona Uji Terima', purpose: 'STORAGE' });
let dstZoneId = zone.json?.id;
if (!dstZoneId) {
  const zones = (await req('GET', `/api/v1/zones?site_id=${dst.id}`, admin)).json.data;
  dstZoneId = zones.find((z) => z.code === 'TSTZ')?.id;
}
const bin = await req('POST', '/api/v1/locations', admin, {
  site_id: dst.id,
  zone_id: dstZoneId,
  code: 'TST-BIN-1',
  type: 'BIN',
  pick_order: 10,
});
let dstBinId = bin.json?.id;
if (!dstBinId) {
  const locs = (await req('GET', `/api/v1/locations?site_id=${dst.id}`, admin)).json.data;
  dstBinId = locs.find((l) => l.code === 'TST-BIN-1')?.id;
}
check('gudang tujuan punya bin penerima', Boolean(dstBinId));

// ---------- ambil barang & bin sumber yang punya stok ----------
const stock = (await req('GET', `/api/v1/inventory/available?site_id=${src.id}`, admin)).json.data;
const candidate = stock.find((s) => Number(s.qty_available) >= 20 && s.tracking_mode === 'NONE');
check('ada barang non-serial dengan stok >= 20', Boolean(candidate), JSON.stringify(stock.map((s) => [s.sku, s.qty_available])));
const slots = (await req('GET', `/api/v1/inventory/slots?site_id=${src.id}&item_id=${candidate.item_id}`, admin)).json.data;
const slot = slots.find((s) => Number(s.qty_available) >= 20);
check('ada bin sumber dengan stok cukup', Boolean(slot), JSON.stringify(slots.map((s) => [s.location_code, s.qty_available])));

const qtyBeforeSrc = Number(candidate.qty_available);
const dstBefore = (await req('GET', `/api/v1/inventory/slots?site_id=${dst.id}&item_id=${candidate.item_id}`, admin)).json.data
  .filter((s) => s.location_code === 'TST-BIN-1')
  .reduce((sum, s) => sum + Number(s.qty), 0);

console.log('\n1. Buat & kirim transfer');
const created = await req('POST', '/api/v1/transfers', admin, {
  from_site_id: src.id,
  to_site_id: dst.id,
  note: 'Uji transfer',
  lines: [{ item_id: candidate.item_id, from_location_id: slot.location_id, qty: 5 }],
});
check('buat transfer -> 201', created.status === 201, `${created.status} ${JSON.stringify(created.json)}`);
const transferId = created.json?.id;
check('nomor dokumen TRF', String(created.json?.transfer_no ?? '').startsWith('TRF-'));

check('gudang asal = tujuan ditolak -> 400', (await req('POST', '/api/v1/transfers', admin, {
  from_site_id: src.id, to_site_id: src.id, lines: [{ item_id: candidate.item_id, from_location_id: slot.location_id, qty: 1 }],
})).status === 400);
check('picker tidak boleh transfer -> 403', (await req('POST', '/api/v1/transfers', picker, {
  from_site_id: src.id, to_site_id: dst.id, lines: [{ item_id: candidate.item_id, from_location_id: slot.location_id, qty: 1 }],
})).status === 403);

const sent = await req('POST', `/api/v1/transfers/${transferId}/send`, admin, {});
check('kirim transfer -> 200', sent.status === 200, JSON.stringify(sent.json));
check('status jadi IN_PROGRESS', sent.json?.status === 'IN_PROGRESS');

const srcAfter = (await req('GET', `/api/v1/inventory/available?site_id=${src.id}`, admin)).json.data.find((s) => s.item_id === candidate.item_id);
check('stok gudang asal berkurang 5', Number(srcAfter?.qty_available) === qtyBeforeSrc - 5, `${srcAfter?.qty_available} vs ${qtyBeforeSrc - 5}`);

const transitRows = await pool.query(
  `select b.qty::float8 as qty from inventory_balance b
     join location l on l.id = b.location_id
    where l.code = 'TRANSIT-01' and l.site_id = $1 and b.item_id = $2`,
  [dst.id, candidate.item_id],
);
check('stok masuk bin TRANSIT-01 gudang tujuan', Number(transitRows.rows[0]?.qty ?? 0) === 5, JSON.stringify(transitRows.rows));

check('kirim dua kali -> 409', (await req('POST', `/api/v1/transfers/${transferId}/send`, admin, {})).status === 409);

console.log('\n2. Terima transfer di gudang tujuan');
check('bin gudang asal tidak boleh jadi tujuan -> 400', (await req('POST', `/api/v1/transfers/${transferId}/receive`, admin, { to_location_id: slot.location_id })).status === 400);
const received = await req('POST', `/api/v1/transfers/${transferId}/receive`, admin, { to_location_id: dstBinId });
check('terima transfer -> 200', received.status === 200, JSON.stringify(received.json));
check('status jadi CLOSED', received.json?.status === 'CLOSED');
check('terima dua kali -> 409', (await req('POST', `/api/v1/transfers/${transferId}/receive`, admin, { to_location_id: dstBinId })).status === 409);

const dstSlots = (await req('GET', `/api/v1/inventory/slots?site_id=${dst.id}&item_id=${candidate.item_id}`, admin)).json.data;
const inBin = dstSlots.find((s) => s.location_code === 'TST-BIN-1');
const inTransit = dstSlots.find((s) => s.location_code === 'TRANSIT-01');
check('stok masuk bin tujuan', Number(inBin?.qty ?? 0) === dstBefore + 5, `${inBin?.qty} vs ${dstBefore + 5}`);
check('bin transit sudah kosong', Number(inTransit?.qty ?? 0) === 0, String(inTransit?.qty));

console.log('\n3. Batal & stok tidak cukup');
const draft2 = await req('POST', '/api/v1/transfers', admin, {
  from_site_id: src.id, to_site_id: dst.id,
  lines: [{ item_id: candidate.item_id, from_location_id: slot.location_id, qty: 2 }],
});
check('batal transfer DRAFT -> 200', (await req('POST', `/api/v1/transfers/${draft2.json.id}/cancel`, admin, {})).status === 200);
check('kirim transfer yang dibatalkan -> 409', (await req('POST', `/api/v1/transfers/${draft2.json.id}/send`, admin, {})).status === 409);

const tooMuch = await req('POST', '/api/v1/transfers', admin, {
  from_site_id: src.id, to_site_id: dst.id,
  lines: [{ item_id: candidate.item_id, from_location_id: slot.location_id, qty: 999999 }],
});
const tooMuchSend = await req('POST', `/api/v1/transfers/${tooMuch.json.id}/send`, admin, {});
check('stok tidak cukup ditolak -> 409', tooMuchSend.status === 409, `${tooMuchSend.status} ${JSON.stringify(tooMuchSend.json)}`);
const stillDraft = await req('GET', `/api/v1/transfers/${tooMuch.json.id}`, admin);
check('transfer gagal tetap DRAFT (rollback)', stillDraft.json?.status === 'DRAFT');
const srcFinal = (await req('GET', `/api/v1/inventory/available?site_id=${src.id}`, admin)).json.data.find((s) => s.item_id === candidate.item_id);
check('stok asal konsisten setelah percobaan gagal', Number(srcFinal?.qty_available) === qtyBeforeSrc - 5, String(srcFinal?.qty_available));

console.log('\n4. Retur pelanggan');
const binA = (await req('GET', `/api/v1/locations?site_id=${src.id}`, admin)).json.data.find((l) => l.code === 'P-1');
const beforeReturn = (await req('GET', `/api/v1/inventory/slots?site_id=${src.id}&item_id=${candidate.item_id}`, admin)).json.data
  .filter((s) => s.location_code === 'P-1')
  .reduce((sum, s) => sum + Number(s.qty), 0);

const rma = await req('POST', '/api/v1/returns', admin, {
  site_id: src.id,
  reason: 'Barang tidak sesuai pesanan',
  lines: [{ item_id: candidate.item_id, qty: 3, condition: 'GOOD', location_id: binA.id }],
});
check('buat retur -> 201', rma.status === 201, `${rma.status} ${JSON.stringify(rma.json)}`);
check('nomor dokumen RMA', String(rma.json?.return_no ?? '').startsWith('RMA-'));
check('bin wajib untuk kondisi GOOD -> 400', (await req('POST', '/api/v1/returns', admin, {
  site_id: src.id, lines: [{ item_id: candidate.item_id, qty: 1, condition: 'GOOD' }],
})).status === 400);

const got = await req('POST', `/api/v1/returns/${rma.json.id}/receive`, admin, {});
check('terima retur -> 200', got.status === 200, JSON.stringify(got.json));
check('1 baris masuk stok', got.json?.stocked_lines === 1);
check('terima retur dua kali -> 409', (await req('POST', `/api/v1/returns/${rma.json.id}/receive`, admin, {})).status === 409);
const afterReturn = (await req('GET', `/api/v1/inventory/slots?site_id=${src.id}&item_id=${candidate.item_id}`, admin)).json.data
  .filter((s) => s.location_code === 'P-1')
  .reduce((sum, s) => sum + Number(s.qty), 0);
check('stok bertambah 3 setelah retur', afterReturn === beforeReturn + 3, `${beforeReturn} -> ${afterReturn}`);

const damagedBefore = (await pool.query(
  `select coalesce(sum(b.qty),0)::float8 as qty from inventory_balance b
     join location l on l.id = b.location_id
    where l.code = 'P-1' and b.item_id = $1 and b.quality = 'DAMAGED'`,
  [candidate.item_id],
)).rows[0].qty;

const rmaDamaged = await req('POST', '/api/v1/returns', admin, {
  site_id: src.id,
  reason: 'Kemasan rusak',
  lines: [{ item_id: candidate.item_id, qty: 2, condition: 'DAMAGED', location_id: binA.id }],
});
await req('POST', `/api/v1/returns/${rmaDamaged.json.id}/receive`, admin, {});
const qualityRows = await pool.query(
  `select b.quality::text, b.qty::float8 from inventory_balance b
     join location l on l.id = b.location_id
    where l.code = 'P-1' and b.item_id = $1 order by b.quality::text`,
  [candidate.item_id],
);
const damagedAfter = qualityRows.rows.filter((r) => r.quality === 'DAMAGED').reduce((s, r) => s + r.qty, 0);
check('kondisi DAMAGED tercatat terpisah dari GOOD', damagedAfter === damagedBefore + 2, JSON.stringify(qualityRows.rows));
check('kondisi GOOD tetap ada di bin yang sama', qualityRows.rows.some((r) => r.quality === 'GOOD'));

const rmaScrap = await req('POST', '/api/v1/returns', admin, {
  site_id: src.id,
  reason: 'Rusak total',
  lines: [{ item_id: candidate.item_id, qty: 4, condition: 'SCRAP' }],
});
const scrapResult = await req('POST', `/api/v1/returns/${rmaScrap.json.id}/receive`, admin, {});
check('SCRAP tidak menambah stok', scrapResult.json?.stocked_lines === 0 && scrapResult.json?.scrapped_lines === 1, JSON.stringify(scrapResult.json));

console.log('\n5. Retur barang berserial (kirim dulu, lalu retur)');

// Uji ini tidak boleh "dilewati" hanya karena belum ada unit terkirim:
// kalau tidak ada, buat sendiri lewat alur outbound yang sesungguhnya.
let serialRow = (
  await pool.query(
    `select se.serial_no, i.id::text as item_id, i.sku, i.base_uom
       from serial se join item i on i.id = se.item_id
      where se.status = 'SHIPPED' limit 1`,
  )
).rows[0];

if (!serialRow) {
  const tenantId = (await pool.query(`select id::text from tenant where code = 'DEMO'`)).rows[0].id;
  const candidate = (
    await pool.query(
      `select i.id::text as item_id, i.sku, i.base_uom
         from item i
         join v_inventory_available v on v.item_id = i.id
        where i.tenant_id = $1 and i.tracking_mode in ('SERIAL', 'LOT_SERIAL')
          and v.site_id = $2 and v.qty_available >= 1
        order by i.sku
        limit 1`,
      [tenantId, src.id],
    )
  ).rows[0];

  if (!candidate) {
    check('tidak ada stok berserial untuk diuji (dilewati)', true);
  } else {
    try {
      const order = await req('POST', '/api/v1/orders', admin, {
        site_id: src.id,
        channel: 'UJI-RMA',
        lines: [{ item_id: candidate.item_id, qty: 1, uom_code: candidate.base_uom }],
      });
      const alloc = await req('POST', `/api/v1/orders/${order.json.id}/allocate`, admin, {});
      const wave = await req('POST', '/api/v1/waves', admin, { site_id: src.id, order_ids: [order.json.id] });
      const tasks = (
        await pool.query(
          `select t.id::text, lf.code as from_location, i.sku, i.tracking_mode::text, se.serial_no
             from task t
             join item i on i.id = t.item_id
             left join location lf on lf.id = t.from_location_id
             left join serial se on se.id = t.serial_id
            where t.wave_id = $1 and t.task_type = 'PICK'
            order by t.created_at`,
          [wave.json.wave_id ?? wave.json.id],
        )
      ).rows;

      for (const task of tasks) {
        await req('POST', `/api/v1/tasks/${task.id}/claim`, admin, {});
        await req('POST', `/api/v1/tasks/${task.id}/complete`, admin, {
          scanned_location: task.from_location,
          scanned_item: task.sku,
          ...(task.serial_no ? { scanned_serial: task.serial_no } : {}),
        });
      }

      const ship = await req('POST', '/api/v1/shipments', admin, { site_id: src.id, order_ids: [order.json.id] });
      check('outbound uji untuk retur berhasil', ship.status === 200 || ship.status === 201, JSON.stringify(ship.json).slice(0, 200));

      serialRow = (
        await pool.query(
          `select se.serial_no, i.id::text as item_id, i.sku, i.base_uom
             from serial se join item i on i.id = se.item_id
            where se.status = 'SHIPPED' and se.item_id = $1 limit 1`,
          [candidate.item_id],
        )
      ).rows[0];
      check('unit berserial berstatus SHIPPED', Boolean(serialRow), serialRow?.serial_no ?? '-');
      void alloc;
    } catch (err) {
      check('menyiapkan unit terkirim', false, String(err.message));
    }
  }
}

if (serialRow) {
  const row = serialRow;
  check('retur serial tanpa nomor seri -> 400', (await req('POST', '/api/v1/returns', admin, {
    site_id: src.id, lines: [{ item_id: row.item_id, qty: 1, condition: 'GOOD', location_id: binA.id }],
  })).status === 400);
  check('nomor seri asing -> 404', (await req('POST', '/api/v1/returns', admin, {
    site_id: src.id, lines: [{ item_id: row.item_id, qty: 1, condition: 'GOOD', location_id: binA.id, serial_no: 'SN-TIDAK-ADA' }],
  })).status === 404);
  const serialRma = await req('POST', '/api/v1/returns', admin, {
    site_id: src.id,
    lines: [{ item_id: row.item_id, qty: 1, condition: 'GOOD', location_id: binA.id, serial_no: row.serial_no }],
  });
  check('retur serial dengan nomor benar -> 201', serialRma.status === 201, JSON.stringify(serialRma.json));
  if (serialRma.status === 201) {
    await req('POST', `/api/v1/returns/${serialRma.json.id}/receive`, admin, {});
    const s = await pool.query(`select status::text from serial where serial_no = $1`, [row.serial_no]);
    check('status serial kembali IN_STOCK', s.rows[0]?.status === 'IN_STOCK', String(s.rows[0]?.status));
  }
}

console.log('\n6. Audit & daftar dokumen');
const audits = await pool.query(
  `select action from audit_log where action like 'transfer.%' or action like 'return.%' order by created_at desc limit 20`,
);
const actions = audits.rows.map((r) => r.action);
check('audit transfer.create/send/receive', ['transfer.create', 'transfer.send', 'transfer.receive'].every((a) => actions.includes(a)), actions.join(','));
check('audit return.create/receive', ['return.create', 'return.receive'].every((a) => actions.includes(a)));

const list = await req('GET', `/api/v1/transfers?site_id=${src.id}`, admin);
check('daftar transfer menampilkan dokumen', (list.json?.data ?? []).length >= 3);
const rmaList = await req('GET', `/api/v1/returns?site_id=${src.id}`, admin);
check('daftar retur menampilkan dokumen', (rmaList.json?.data ?? []).length >= 3);

// ---------- bersihkan dokumen uji (ledger tetap append-only) ----------
await pool.query(`delete from stock_transfer_line where transfer_id in (select id from stock_transfer where note = 'Uji transfer' or note is null)`);
await pool.query(`delete from stock_transfer where note = 'Uji transfer'`);
await pool.query(`delete from customer_return_line where return_id in (select id from customer_return where reason in ('Barang tidak sesuai pesanan','Kemasan rusak','Rusak total'))`);
await pool.query(`delete from customer_return where reason in ('Barang tidak sesuai pesanan','Kemasan rusak','Rusak total')`);
await pool.end();

console.log(`\n${fail === 0 ? 'LULUS' : 'GAGAL'} — ${pass} lulus, ${fail} gagal`);
process.exit(fail === 0 ? 0 : 1);
