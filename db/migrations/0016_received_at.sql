-- 0016_received_at.sql
--
-- Menyimpan kapan stok **masuk** ke sebuah slot (bin + barang + lot/seri + kualitas).
--
-- Kenapa perlu: FEFO bisa dihitung dari tanggal kedaluwarsa, tetapi FIFO dan LIFO tidak bisa
-- dihitung dari apa pun yang ada sekarang — `inventory_balance` hanya punya `updated_at`,
-- yang berubah setiap kali qty disentuh. Tanpa penanda waktu masuk, "paling awal masuk" dan
-- "paling akhir masuk" hanyalah tebakan, dan strategi LIFO tidak bisa dipertanggungjawabkan.
--
-- Isi kolom:
--   received_at = waktu qty *pertama* masuk ke slot ini sejak terakhir kosong.
--   Kalau saldo turun ke 0 lalu terisi lagi, nilainya direset (barang itu memang baru datang).

alter table inventory_balance
  add column if not exists received_at timestamptz not null default now();

-- backfill: pakai mutasi positif paling awal untuk identitas slot yang sama.
-- Kalau tidak ada mutasi (data aneh), biarkan default now() — jangan sampai null.
update inventory_balance b
   set received_at = coalesce(sl.first_in, b.received_at)
  from (
        select site_id, location_id, item_id,
               coalesce(lot_id, '00000000-0000-0000-0000-000000000000'::uuid) as lot_key,
               coalesce(serial_id, '00000000-0000-0000-0000-000000000000'::uuid) as serial_key,
               quality,
               min(occurred_at) as first_in
          from stock_ledger
         where qty_delta > 0
         group by 1,2,3,4,5,6
       ) sl
 where b.site_id = sl.site_id
   and b.location_id = sl.location_id
   and b.item_id = sl.item_id
   and coalesce(b.lot_id, '00000000-0000-0000-0000-000000000000'::uuid) = sl.lot_key
   and coalesce(b.serial_id, '00000000-0000-0000-0000-000000000000'::uuid) = sl.serial_key
   and b.quality = sl.quality;

-- urutan FIFO/LIFO memakai kolom ini; sertakan site_id karena hampir semua query difilter site.
create index if not exists ix_balance_received
  on inventory_balance (site_id, item_id, received_at);

comment on column inventory_balance.received_at is
  'Waktu qty masuk ke slot ini (reset saat saldo kosong lalu terisi lagi). Dipakai FIFO/LIFO.';

-- satu nama policy per gudang: dipakai endpoint PUT /allocation/policy sebagai target upsert
create unique index if not exists ux_alloc_policy_name
  on allocation_policy (site_id, name);
