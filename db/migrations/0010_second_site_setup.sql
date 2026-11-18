-- 0010: gudang kedua (WH2) harus benar-benar bisa dipakai.
--
-- Sebelumnya WH2 hanya satu baris di tabel `site` (dibuat untuk menguji batas akses
-- per gudang), tanpa zona penyimpanan. Akibatnya penerimaan barang di WH2 gagal
-- dengan "Tidak ada zona penyimpanan aktif" — gudang yang tidak bisa menerima apa pun.
-- Migrasi ini melengkapinya dan idempoten, jadi aman dijalankan pada database lama.

-- ---------- zona ----------
insert into zone (site_id, code, name, purpose)
select w.id, v.code, v.name, v.purpose::zone_purpose
from site w
cross join (values
  ('RCV', 'Area Terima WH2',       'RECEIVING'),
  ('STO', 'Rak Penyimpanan WH2',   'STORAGE'),
  ('PCK', 'Area Picking WH2',      'PICKING'),
  ('DSP', 'Area Dispatch WH2',     'DISPATCH'),
  ('QAR', 'Karantina WH2',         'QUARANTINE')
) as v(code, name, purpose)
where w.code = 'WH2'
on conflict (site_id, code) do nothing;

-- ---------- lokasi ----------
-- 1 dock, 1 staging, 8 bin penyimpanan (2 aisle x 4 rak), 2 bin picking.

-- Dock + staging
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select w.id, z.id, 'DOCK-01', 'DOCK', null, null, null, null, 0
from site w join zone z on z.site_id = w.id and z.code = 'RCV'
where w.code = 'WH2'
on conflict (site_id, code) do nothing;

insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select w.id, z.id, 'STG-01', 'STAGING', null, null, null, null, 1
from site w join zone z on z.site_id = w.id and z.code = 'DSP'
where w.code = 'WH2'
on conflict (site_id, code) do nothing;

-- 8 bin penyimpanan: B-01-1-1 .. B-02-4-1
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select w.id, z.id,
       'B-' || lpad(a::text, 2, '0') || '-' || r::text || '-1',
       'BIN', lpad(a::text, 2, '0'), r::text, '1', r::text,
       (a - 1) * 4 + r
from site w
join zone z on z.site_id = w.id and z.code = 'STO'
cross join generate_series(1, 2) as a
cross join generate_series(1, 4) as r
where w.code = 'WH2'
on conflict (site_id, code) do nothing;

-- 2 bin picking
insert into location (site_id, zone_id, code, type, aisle, rack, level, bin, pick_order)
select w.id, z.id, 'P-' || i::text, 'BIN', 'P', i::text, '1', i::text, i
from site w
join zone z on z.site_id = w.id and z.code = 'PCK'
cross join generate_series(1, 2) as i
where w.code = 'WH2'
on conflict (site_id, code) do nothing;

-- ---------- policy putaway ----------
-- Tanpa policy, putaway hanya jatuh ke fallback "zona STORAGE pertama".
-- Policy eksplisit membuat perilaku WH2 sama jelasnya dengan WH-JKT.
insert into putaway_policy (tenant_id, site_id, name, priority, strategy, target_zone_id, conditions)
select w.tenant_id, w.id, 'Penyimpanan standar WH2', 100, 'FIXED_BIN', z.id, '{}'::jsonb
from site w join zone z on z.site_id = w.id and z.code = 'STO'
where w.code = 'WH2'
  and not exists (select 1 from putaway_policy p where p.site_id = w.id and p.name = 'Penyimpanan standar WH2');

insert into putaway_policy (tenant_id, site_id, name, priority, strategy, target_zone_id, conditions)
select w.tenant_id, w.id, 'Fast mover WH2 ke picking', 20, 'ABC_ZONE', z.id, '{}'::jsonb
from site w join zone z on z.site_id = w.id and z.code = 'PCK'
where w.code = 'WH2'
  and not exists (select 1 from putaway_policy p where p.site_id = w.id and p.name = 'Fast mover WH2 ke picking');

insert into allocation_policy (tenant_id, site_id, name, priority, strategy, conditions)
select w.tenant_id, w.id, 'FEFO WH2', 100, 'FEFO', '{}'::jsonb
from site w where w.code = 'WH2'
  and not exists (select 1 from allocation_policy a where a.site_id = w.id and a.name = 'FEFO WH2');
