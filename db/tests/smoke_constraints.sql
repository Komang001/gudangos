\set ON_ERROR_STOP off
-- 1) saldo ganda pada slot yang sama harus ditolak unique index
insert into inventory_balance (tenant_id, site_id, location_id, item_id, qty)
select i.tenant_id, l.site_id, l.id, i.id, 5
from item i, location l where i.sku='SPR-BRG-002' and l.code='A-01-1-1';
insert into inventory_balance (tenant_id, site_id, location_id, item_id, qty)
select i.tenant_id, l.site_id, l.id, i.id, 7
from item i, location l where i.sku='SPR-BRG-002' and l.code='A-01-1-1';

-- 2) qty_reserved > qty harus ditolak CHECK
insert into inventory_balance (tenant_id, site_id, location_id, item_id, qty, qty_reserved)
select i.tenant_id, l.site_id, l.id, i.id, 1, 2
from item i, location l where i.sku='SPR-BRG-002' and l.code='A-01-2-1';

-- 3) ledger idempotency: client_txn_id sama harus ditolak
insert into stock_ledger (tenant_id, site_id, item_id, location_id, movement_type, qty_delta, qty_after, uom_code, client_txn_id)
select i.tenant_id, l.site_id, i.id, l.id, 'RECEIPT', 5, 5, 'PCS', 'txn-001'
from item i, location l where i.sku='SPR-BRG-002' and l.code='A-01-1-1';
insert into stock_ledger (tenant_id, site_id, item_id, location_id, movement_type, qty_delta, qty_after, uom_code, client_txn_id)
select i.tenant_id, l.site_id, i.id, l.id, 'RECEIPT', 5, 5, 'PCS', 'txn-001'
from item i, location l where i.sku='SPR-BRG-002' and l.code='A-01-1-1';

-- 4) audit_log & ledger append-only
insert into audit_log (tenant_id, action, entity_type, entity_id)
values ('11111111-1111-1111-1111-111111111111','item.update','item','x1');
update audit_log set action='diubah' where entity_type='item';
delete from stock_ledger where client_txn_id='txn-001';

-- 5) stok tersedia (view) dan hitung data seed
select i.sku, v.qty, v.qty_reserved, v.qty_available
from v_inventory_available v join item i on i.id = v.item_id;
select sku, tracking_mode from item order by sku;

