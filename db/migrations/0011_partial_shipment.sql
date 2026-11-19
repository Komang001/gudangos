-- =============================================================================
-- GudangOS — Migration 0011: kirim sebagian & backorder
-- =============================================================================
-- Dunia nyata jarang punya stok lengkap. Sebelum ini, satu baris kurang membuat
-- seluruh pengiriman ditolak, sehingga orang "memaksa" stok lewat penyesuaian
-- manual — persis yang merusak akurasi.
--
-- Sekarang: yang sudah dipicking dikirim, sisanya tetap menjadi backorder pada
-- order yang sama (status PARTIAL) dan alokasinya tetap menahan stok.
begin;

-- Jenis pengiriman: FULL (order selesai) atau PARTIAL (masih ada sisa).
alter table shipment add column kind text not null default 'FULL';
-- Rincian sisa saat pengiriman ini dibuat: [{order_line_id, sku, qty_backorder}]
alter table shipment add column backorder jsonb not null default '[]'::jsonb;

create index ix_shipment_kind on shipment (tenant_id, kind, shipped_at desc nulls last);

-- Satu pengiriman bisa memuat beberapa order; tabel ini menyimpan status tiap
-- order pada saat pengiriman itu (FULL/PARTIAL) supaya riwayat tidak ambigu.
create table if not exists shipment_order (
  shipment_id uuid not null references shipment(id) on delete cascade,
  order_id    uuid not null references sales_order(id) on delete cascade,
  kind        text not null,
  primary key (shipment_id, order_id)
);
create index if not exists ix_shipment_order_order on shipment_order (order_id);

-- Ringkasan pemenuhan: dipakai dashboard, laporan, dan untuk menjawab
-- "berapa yang masih kurang?" tanpa menjumlah ulang di aplikasi.
create or replace view v_order_fulfillment as
select o.id       as order_id,
       o.tenant_id,
       o.site_id,
       o.order_no,
       o.status,
       coalesce(sum(ol.qty_ordered), 0)                     as qty_ordered,
       coalesce(sum(ol.qty_allocated), 0)                   as qty_allocated,
       coalesce(sum(ol.qty_picked), 0)                      as qty_picked,
       coalesce(sum(ol.qty_shipped), 0)                     as qty_shipped,
       coalesce(sum(ol.qty_ordered - ol.qty_shipped), 0)    as qty_backorder
  from sales_order o
  join order_line ol on ol.order_id = o.id
 group by o.id, o.tenant_id, o.site_id, o.order_no, o.status;

commit;
