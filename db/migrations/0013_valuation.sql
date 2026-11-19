-- =============================================================================
-- GudangOS — Migration 0013: nilai persediaan (moving average)
-- =============================================================================
-- Sampai sekarang aplikasi tahu berapa PCS, tapi tidak berapa RUPIAH. Untuk barang
-- bernilai tinggi, "nilai stok saya berapa" adalah pertanyaan pertama manajer —
-- dan shrinkage hanya bisa ditagih kalau ada nilainya.
--
-- Metode: moving average per (gudang, barang).
--   masuk  : avg_baru = (nilai_lama + qty x harga_masuk) / (qty_lama + qty)
--   keluar : nilai keluar = qty x avg saat itu, avg TIDAK berubah
--   pindah : nilai tidak berubah (bukan transaksi ekonomi)
-- Nilai per movement disimpan di stock_ledger, sehingga laporan historis tidak
-- berubah ketika harga barang berubah hari ini.
begin;

-- Harga standar per barang: dipakai bila barang masuk tanpa harga PO.
alter table item add column if not exists standard_cost numeric(18,4) not null default 0;
alter table item drop constraint if exists ck_item_standard_cost;
alter table item add constraint ck_item_standard_cost check (standard_cost >= 0);

-- Harga per baris penerimaan (harga PO). Kosong = pakai harga standar barang.
alter table receipt_line add column if not exists unit_cost numeric(18,4);
alter table receipt_line drop constraint if exists ck_receipt_line_unit_cost;
alter table receipt_line add constraint ck_receipt_line_unit_cost check (unit_cost is null or unit_cost >= 0);

-- Jejak nilai pada ledger (append-only, snapshot per movement).
alter table stock_ledger add column if not exists unit_cost numeric(18,6) not null default 0;
alter table stock_ledger add column if not exists value_delta numeric(18,4) not null default 0;
alter table stock_ledger add column if not exists value_after numeric(18,4) not null default 0;

-- Nilai berjalan per gudang + barang.
create table if not exists item_cost (
  site_id     uuid not null references site(id) on delete cascade,
  item_id     uuid not null references item(id) on delete cascade,
  qty_on_hand numeric(18,4) not null default 0,
  total_value numeric(18,4) not null default 0,
  avg_cost    numeric(18,6) not null default 0 check (avg_cost >= 0),
  updated_at  timestamptz not null default now(),
  primary key (site_id, item_id)
);
create index if not exists ix_item_cost_value on item_cost (site_id, total_value desc);

-- Harga contoh supaya laporan langsung bermakna pada data demo.
update item set standard_cost = 12500000 where sku = 'ELK-LAP-001' and standard_cost = 0;
update item set standard_cost = 85000    where sku = 'FMC-OIL-003' and standard_cost = 0;
update item set standard_cost = 24000    where sku = 'SPR-BRG-002' and standard_cost = 0;

-- Inisialisasi nilai dari stok yang sudah ada (memakai harga standar).
insert into item_cost (site_id, item_id, qty_on_hand, total_value, avg_cost)
select b.site_id, b.item_id, sum(b.qty), sum(b.qty) * i.standard_cost, i.standard_cost
  from inventory_balance b
  join item i on i.id = b.item_id
 group by b.site_id, b.item_id, i.standard_cost
having sum(b.qty) <> 0
on conflict (site_id, item_id) do nothing;

-- Catatan penting: ledger LAMA sengaja tidak dinilai ulang.
-- `stock_ledger` append-only (trigger menolak UPDATE), dan itu memang benar —
-- sejarah pergerakan tidak boleh ditulis ulang hanya karena hari ini kita mulai
-- menghitung uang. Karena itu unit_cost/value_delta baris lama tetap 0, sedangkan
-- nilai berjalan dimulai dari saldo saat migrasi ini dijalankan (item_cost di atas).
-- Akibatnya yang perlu diketahui: laporan nilai bersifat "sejak valuasi aktif".

-- Laporan nilai persediaan (siap dipakai dashboard/laporan).
create or replace view v_stock_valuation as
select ic.site_id,
       s.code as site_code,
       ic.item_id,
       i.sku,
       i.name,
       i.category,
       i.tracking_mode,
       ic.qty_on_hand,
       ic.avg_cost,
       ic.total_value,
       ic.updated_at
  from item_cost ic
  join site s on s.id = ic.site_id
  join item i on i.id = ic.item_id;

commit;
