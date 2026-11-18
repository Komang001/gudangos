-- =============================================================================
-- GudangOS — Migration 0004: cycle count & penyesuaian stok
--   Menambah konteks cakupan hitung (zona/barang) dan jejak asal adjustment,
--   sehingga setiap koreksi stok bisa ditelusuri sampai ke penghitungan fisiknya.
-- =============================================================================
begin;

alter table cycle_count add column zone_id uuid references zone(id);
alter table cycle_count add column item_id uuid references item(id);
alter table cycle_count add column notes text;

alter table inventory_adjustment add column source_type text;                 -- CYCLE_COUNT | MANUAL
alter table inventory_adjustment add column source_id uuid;                   -- id dokumen sumber
alter table inventory_adjustment add column rejected_by uuid references app_user(id);
alter table inventory_adjustment add column rejected_at timestamptz;
alter table inventory_adjustment add column reject_reason text;

alter table inventory_adjustment_line add column cycle_count_line_id uuid references cycle_count_line(id);
alter table inventory_adjustment_line add column note text;

create index ix_cc_status on cycle_count (tenant_id, status, scheduled_date desc);
create index ix_adjustment_status on inventory_adjustment (tenant_id, status);
create index ix_adjustment_line_adj on inventory_adjustment_line (adjustment_id);

-- Nomor dokumen bila tenant lama belum punya
insert into number_sequence (tenant_id, doc_type, prefix, next_value)
select id, 'CYCLE_COUNT', 'CC', 1 from tenant
on conflict (tenant_id, doc_type) do nothing;

insert into number_sequence (tenant_id, doc_type, prefix, next_value)
select id, 'ADJUSTMENT', 'ADJ', 1 from tenant
on conflict (tenant_id, doc_type) do nothing;

-- Peran lapangan boleh MENGHITUNG dan MENGAJUKAN koreksi, tapi tetap tidak boleh menyetujui.
-- Tanpa ini, operator tidak bisa membuka/mengisi dokumen hitung, dan tidak bisa melaporkan
-- barang rusak/hilang yang ia temukan di lapangan.
insert into role_permission (role_id, permission_code)
select r.id, p.code
  from role r
  cross join (values ('count.execute'), ('inventory.adjust.request')) as p(code)
 where r.code in ('RECEIVER', 'PICKER')
on conflict do nothing;

commit;
