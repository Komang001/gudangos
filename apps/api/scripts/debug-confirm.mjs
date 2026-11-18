#!/usr/bin/env node
// Reproduksi jalur konfirmasi penerimaan langsung ke service layer untuk melihat error asli.
import { pool, tx } from '../src/db.ts';
import { pickPutawayTarget, postMovement } from '../src/modules/inventory/service.ts';

const receiptId = process.argv[2];
const tenantId = '11111111-1111-1111-1111-111111111111';
const userId = process.argv[3] ?? null;

try {
  const out = await tx(async (c) => {
    const head = await c.query(
      `select id::text, site_id, status, dock_location_id from receipt where id = $1 and tenant_id = $2 for update`,
      [receiptId, tenantId],
    );
    const receipt = head.rows[0];
    console.log('receipt:', receipt);
    if (!receipt) throw new Error('tidak ada');

    let stagingId = receipt.dock_location_id;
    if (!stagingId) {
      const st = await c.query(
        `select l.id::text from location l join zone z on z.id = l.zone_id
          where z.site_id = $1 and z.purpose in ('RECEIVING','STAGING') order by l.code limit 1`,
        [receipt.site_id],
      );
      stagingId = st.rows[0]?.id;
    }
    console.log('staging:', stagingId);

    const lines = await c.query(
      `select rl.id::text, rl.item_id, rl.qty_received, rl.uom_code, i.tracking_mode, i.sku
         from receipt_line rl join item i on i.id = rl.item_id where rl.receipt_id = $1 order by rl.line_no`,
      [receiptId],
    );
    for (const line of lines.rows) {
      console.log('line:', line.sku, line.tracking_mode, line.qty_received);
      const target = await pickPutawayTarget(c, tenantId, receipt.site_id, line.item_id);
      console.log('  target:', target);
      const mv = await postMovement(c, {
        tenantId, siteId: receipt.site_id, itemId: line.item_id, locationId: stagingId,
        movementType: 'RECEIPT', qtyDelta: Number(line.qty_received), uomCode: line.uom_code,
        refType: 'RECEIPT', refId: receiptId, userId, note: 'debug',
      });
      console.log('  movement:', mv);
      const after = await c.query(`select code from location where id = $1`, [stagingId]);
      console.log('  staging code:', after.rows[0]);
      const task = await c.query(
        `insert into task (tenant_id, site_id, task_type, status, priority, ref_type, ref_id,
                           from_location_id, to_location_id, item_id, qty, uom_code, seq)
         values ($1,$2,'PUTAWAY','OPEN',50,'RECEIPT',$3,$4,$5,$6,$7,$8,
                 coalesce((select max(seq) from task where site_id=$2 and status='OPEN'),0)+1)
         returning id::text`,
        [tenantId, receipt.site_id, receiptId, stagingId, target.locationId, line.item_id, Number(line.qty_received), line.uom_code],
      );
      console.log('  task:', task.rows[0]);
    }
    throw new Error('ROLLBACK_INTENTIONAL');
  });
  console.log('hasil:', out);
} catch (err) {
  if (err.message !== 'ROLLBACK_INTENTIONAL') {
    console.error('ERROR ASLI:', err.message);
    console.error(err.stack);
    if (err.detail) console.error('detail:', err.detail);
    if (err.hint) console.error('hint:', err.hint);
  } else {
    console.log('semua langkah OK (transaksi dibatalkan)');
  }
} finally {
  await pool.end();
}
