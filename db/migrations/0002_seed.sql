-- =============================================================================
-- GudangOS — Seed 0002 (master dasar + demo data untuk training mode)
-- Aman dijalankan sekali. Gunakan ON CONFLICT DO NOTHING.
-- =============================================================================
begin;

-- ---------------------------------------------------------------------------
-- UoM
-- ---------------------------------------------------------------------------
insert into uom (code, name) values
  ('PCS','Piece'), ('BOX','Box'), ('SET','Set'), ('KG','Kilogram'),
  ('LTR','Liter'), ('M','Meter'), ('ROLL','Roll'), ('PACK','Pack')
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Permission (dipakai RBAC; aplikasi tidak boleh cek role, harus cek permission)
-- ---------------------------------------------------------------------------
insert into permission (code, description) values
  ('item.read','Lihat master barang'),
  ('item.write','Buat/ubah master barang'),
  ('inventory.read','Lihat stok & ledger'),
  ('inventory.adjust.request','Ajukan penyesuaian stok'),
  ('inventory.adjust.approve','Setujui penyesuaian stok'),
  ('receipt.read','Lihat penerimaan'),
  ('receipt.execute','Lakukan penerimaan / scan inbound'),
  ('receipt.confirm','Tutup dokumen penerimaan'),
  ('order.read','Lihat order keluar'),
  ('order.write','Buat/ubah order keluar'),
  ('order.allocate','Jalankan alokasi stok'),
  ('task.execute','Ambil & selesaikan task di lapangan'),
  ('task.assign','Tugaskan task ke operator'),
  ('count.execute','Lakukan penghitungan fisik'),
  ('count.approve','Setujui hasil penghitungan'),
  ('report.read','Lihat laporan & dashboard'),
  ('settings.policy','Ubah policy putaway/alokasi'),
  ('user.manage','Kelola pengguna & role')
on conflict (code) do nothing;

-- ---------------------------------------------------------------------------
-- Tenant + Site + Zona + Lokasi contoh
-- ---------------------------------------------------------------------------
insert into tenant (id, code, name) values
  ('11111111-1111-1111-1111-111111111111','DEMO','PT Demo Gudang Nusantara')
on conflict (code) do nothing;

insert into site (id, tenant_id, code, name, address) values
  ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111','WH-JKT','Gudang Jakarta','Cikarang, Bekasi')
on conflict (tenant_id, code) do nothing;

insert into zone (id, site_id, code, name, purpose) values
  ('33333333-0000-0000-0000-000000000001','22222222-2222-2222-2222-222222222222','RCV','Area Terima','RECEIVING'),
  ('33333333-0000-0000-0000-000000000002','22222222-2222-2222-2222-222222222222','STO','Rak Penyimpanan','STORAGE'),
  ('33333333-0000-0000-0000-000000000003','22222222-2222-2222-2222-222222222222','PCK','Area Picking Cepat','PICKING'),
  ('33333333-0000-0000-0000-000000000004','22222222-2222-2222-2222-222222222222','STG','Staging Keluar','STAGING'),
  ('33333333-0000-0000-0000-000000000005','22222222-2222-2222-2222-222222222222','QAR','Karantina','QUARANTINE'),
  ('33333333-0000-0000-0000-000000000006','22222222-2222-2222-2222-222222222222','DSP','Area Dispatch','DISPATCH')
on conflict (site_id, code) do nothing;

-- Lokasi: 1 dock, 2 staging, 12 bin storage, 6 bin picking
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select '22222222-2222-2222-2222-222222222222','33333333-0000-0000-0000-000000000001','DOCK-01','DOCK',null,null,null,null,0
where not exists (select 1 from location where code='DOCK-01');
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select '22222222-2222-2222-2222-222222222222','33333333-0000-0000-0000-000000000004','STG-01','STAGING',null,null,null,null,0
where not exists (select 1 from location where code='STG-01');
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select '22222222-2222-2222-2222-222222222222','33333333-0000-0000-0000-000000000002', a.aisle||'-'||a.rack||'-'||a.lvl||'-1','BIN',a.aisle,a.rack,a.lvl,'1',
       (ascii(a.aisle)-64)*100 + a.rack::int*10 + a.lvl::int
from (values ('A','01','1'),('A','01','2'),('A','02','1'),('A','02','2'),
             ('B','01','1'),('B','01','2'),('B','02','1'),('B','02','2'),
             ('C','01','1'),('C','01','2'),('C','02','1'),('C','02','2')) as a(aisle,rack,lvl)
where not exists (select 1 from location l where l.code = a.aisle||'-'||a.rack||'-'||a.lvl||'-1');
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select '22222222-2222-2222-2222-222222222222','33333333-0000-0000-0000-000000000003','P-'||g::text,'BIN','P','00',g::text,'1', g
from generate_series(1,6) g
where not exists (select 1 from location where code = 'P-'||g::text);

-- ---------------------------------------------------------------------------
-- Role standar + permission
-- ---------------------------------------------------------------------------
insert into role (id, tenant_id, code, name) values
  ('44444444-0000-0000-0000-000000000001','11111111-1111-1111-1111-111111111111','ADMIN','Administrator'),
  ('44444444-0000-0000-0000-000000000002','11111111-1111-1111-1111-111111111111','SUPERVISOR','Supervisor Gudang'),
  ('44444444-0000-0000-0000-000000000003','11111111-1111-1111-1111-111111111111','RECEIVER','Petugas Terima'),
  ('44444444-0000-0000-0000-000000000004','11111111-1111-1111-1111-111111111111','PICKER','Petugas Picking'),
  ('44444444-0000-0000-0000-000000000005','11111111-1111-1111-1111-111111111111','AUDITOR','Auditor')
on conflict (tenant_id, code) do nothing;

insert into role_permission (role_id, permission_code)
select '44444444-0000-0000-0000-000000000001', code from permission on conflict do nothing;

insert into role_permission (role_id, permission_code)
select '44444444-0000-0000-0000-000000000002', code from permission
where code in ('item.read','item.write','inventory.read','inventory.adjust.request','inventory.adjust.approve',
               'receipt.read','receipt.confirm','order.read','order.write','order.allocate',
               'task.execute','task.assign','count.execute','count.approve','report.read','settings.policy')
on conflict do nothing;

insert into role_permission (role_id, permission_code)
select '44444444-0000-0000-0000-000000000003', code from permission
where code in ('item.read','inventory.read','receipt.read','receipt.execute','task.execute')
on conflict do nothing;

insert into role_permission (role_id, permission_code)
select '44444444-0000-0000-0000-000000000004', code from permission
where code in ('item.read','inventory.read','order.read','task.execute')
on conflict do nothing;

insert into role_permission (role_id, permission_code)
select '44444444-0000-0000-0000-000000000005', code from permission
where code in ('item.read','inventory.read','receipt.read','order.read','report.read','count.execute')
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Policy contoh (bisa diubah via API tanpa deploy ulang)
-- ---------------------------------------------------------------------------
insert into putaway_policy (tenant_id, site_id, name, priority, strategy, target_zone_id, conditions)
select '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
       'Barang bernilai tinggi ke rak terkunci', 10, 'FIXED_BIN', '33333333-0000-0000-0000-000000000002',
       '{"category":["ELECTRONICS"]}'::jsonb
where not exists (select 1 from putaway_policy where name='Barang bernilai tinggi ke rak terkunci');

insert into putaway_policy (tenant_id, site_id, name, priority, strategy, target_zone_id, conditions)
select '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
       'Fast mover ke zona picking', 20, 'ABC_ZONE', '33333333-0000-0000-0000-000000000003',
       '{}'::jsonb
where not exists (select 1 from putaway_policy where name='Fast mover ke zona picking');

insert into allocation_policy (tenant_id, site_id, name, priority, strategy, conditions)
select '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
       'FEFO default', 100, 'FEFO', '{}'::jsonb
where not exists (select 1 from allocation_policy where name='FEFO default');

insert into labor_standard (tenant_id, task_type, seconds_per_unit) values
  ('11111111-1111-1111-1111-111111111111','UNLOAD', 45),
  ('11111111-1111-1111-1111-111111111111','PUTAWAY', 90),
  ('11111111-1111-1111-1111-111111111111','PICK', 60),
  ('11111111-1111-1111-1111-111111111111','REPLENISH', 120),
  ('11111111-1111-1111-1111-111111111111','CYCLE_COUNT', 40)
on conflict (tenant_id, task_type) do nothing;

-- ---------------------------------------------------------------------------
-- Number sequence dokumen
-- ---------------------------------------------------------------------------
insert into number_sequence (tenant_id, doc_type, prefix, next_value) values
  ('11111111-1111-1111-1111-111111111111','RECEIPT','GRN',1),
  ('11111111-1111-1111-1111-111111111111','ASN','ASN',1),
  ('11111111-1111-1111-1111-111111111111','ORDER','SO',1),
  ('11111111-1111-1111-1111-111111111111','SHIPMENT','SHP',1),
  ('11111111-1111-1111-1111-111111111111','CYCLE_COUNT','CC',1),
  ('11111111-1111-1111-1111-111111111111','ADJUSTMENT','ADJ',1)
on conflict (tenant_id, doc_type) do nothing;

-- ---------------------------------------------------------------------------
-- Barang contoh: 1 serial-tracked, 1 batch/expiry, 1 non-tracked
-- (memperlihatkan model universal: satu tabel, perilaku ikut tracking_mode)
-- ---------------------------------------------------------------------------
insert into item (tenant_id, sku, name, category, tracking_mode, base_uom, serial_prefix, min_stock, reorder_point)
values
  ('11111111-1111-1111-1111-111111111111','ELK-LAP-001','Laptop ThinkPad T14','ELECTRONICS','SERIAL','PCS','SN-LAP',2,2),
  ('11111111-1111-1111-1111-111111111111','SPR-BRG-002','Bearing 6204','SPAREPART','NONE','PCS',null,20,10),
  ('11111111-1111-1111-1111-111111111111','FMC-OIL-003','Oli Hidrolik 20L','CONSUMABLE','LOT','LTR',null,10,5)
on conflict (tenant_id, sku) do nothing;

insert into item_barcode (item_id, barcode, uom_code, is_primary)
select i.id, i.sku, i.base_uom, true from item i
where i.tenant_id='11111111-1111-1111-1111-111111111111'
on conflict (item_id, barcode) do nothing;

insert into item_uom (item_id, uom_code, factor, is_base)
select i.id, i.base_uom, 1, true from item i
where i.tenant_id='11111111-1111-1111-1111-111111111111'
on conflict (item_id, uom_code) do nothing;

commit;
