-- =============================================================================
-- GudangOS — kumpulan query siap pakai untuk DBeaver (PostgreSQL lokal)
-- Koneksi: gudangos (local) — 127.0.0.1:55432 / gudangos / user postgres
-- =============================================================================

-- 1. Stok per SKU (on hand vs tersedia vs dialokasikan)
select i.sku,
       i.name,
       i.tracking_mode,
       coalesce(sum(b.qty), 0)                       as on_hand,
       coalesce(sum(b.qty_reserved), 0)              as reserved,
       coalesce(sum(b.qty - b.qty_reserved), 0)      as available,
       count(distinct b.location_id) filter (where b.qty > 0) as jml_bin
  from item i
  left join inventory_balance b on b.item_id = i.id
 where i.tenant_id = (select id from tenant where code = 'DEMO')
 group by i.id, i.sku, i.name, i.tracking_mode
 order by i.sku;

-- 2. "Barang ini ada di mana?" — per bin, lot, dan nomor serial
select i.sku, l.code as bin, z.code as zona,
       lo.lot_no, to_char(lo.expiry_date, 'YYYY-MM-DD') as expiry,
       s.serial_no,
       b.qty, b.qty_reserved, b.quality
  from inventory_balance b
  join item i on i.id = b.item_id
  join location l on l.id = b.location_id
  join zone z on z.id = l.zone_id
  left join lot lo on lo.id = b.lot_id
  left join serial s on s.id = b.serial_id
 where b.qty > 0
 order by i.sku, lo.expiry_date nulls last, l.code;

-- 3. Ledger mutasi terakhir (jejak audit, append-only)
select sl.occurred_at, sl.movement_type, i.sku, l.code as bin,
       sl.qty_delta, sl.qty_after,
       coalesce(lo.lot_no, s.serial_no) as identitas,
       sl.ref_type, u.full_name as oleh
  from stock_ledger sl
  join item i on i.id = sl.item_id
  join location l on l.id = sl.location_id
  left join lot lo on lo.id = sl.lot_id
  left join serial s on s.id = sl.serial_id
  left join app_user u on u.id = sl.user_id
 order by sl.id desc
 limit 30;

-- 4. Order keluar + status alokasi & picking
select o.order_no, o.status, o.channel, o.priority,
       count(ol.id)                    as baris,
       sum(ol.qty_ordered)             as qty_order,
       sum(ol.qty_allocated)           as qty_alloc,
       sum(ol.qty_picked)              as qty_pick,
       sum(ol.qty_shipped)             as qty_ship
  from sales_order o
  join order_line ol on ol.order_id = o.id
 group by o.id, o.order_no, o.status, o.channel, o.priority
 order by o.created_at desc;

-- 5. Isi wave picking beserta urutan rute
select w.wave_no, t.seq, t.status, i.sku,
       lf.code as dari, lt.code as ke,
       t.qty, coalesce(lo.lot_no, s.serial_no) as identitas
  from task t
  join wave w on w.id = t.wave_id
  join item i on i.id = t.item_id
  join location lf on lf.id = t.from_location_id
  join location lt on lt.id = t.to_location_id
  left join lot lo on lo.id = t.lot_id
  left join serial s on s.id = t.serial_id
 order by w.created_at desc, t.seq;

-- 6. Antrean kerja operator (beranda lapangan)
select t.priority, t.task_type, t.status, i.sku,
       lf.code as dari, lt.code as ke, t.qty,
       coalesce(u.full_name, '-') as operator,
       t.created_at
  from task t
  left join item i on i.id = t.item_id
  left join location lf on lf.id = t.from_location_id
  left join location lt on lt.id = t.to_location_id
  left join app_user u on u.id = t.assignee_id
 where t.status in ('OPEN', 'ASSIGNED', 'IN_PROGRESS')
 order by t.priority, t.seq nulls last, t.created_at;

-- 7. UJI INTEGRITAS: saldo bin harus sama dengan total ledger per item
select i.sku,
       (select coalesce(sum(qty), 0) from inventory_balance b where b.item_id = i.id)      as saldo_bin,
       (select coalesce(sum(qty_delta), 0) from stock_ledger sl where sl.item_id = i.id)    as total_ledger,
       case when (select coalesce(sum(qty), 0) from inventory_balance b where b.item_id = i.id)
               = (select coalesce(sum(qty_delta), 0) from stock_ledger sl where sl.item_id = i.id)
            then 'COCOK' else 'BEDA' end as integritas
  from item i
 order by i.sku;

-- 8. Jejak audit terakhir (siapa melakukan apa)
select a.created_at, a.action, a.entity_type, a.entity_id,
       coalesce(u.full_name, 'sistem') as aktor, a.ip_address
  from audit_log a
  left join app_user u on u.id = a.actor_user_id
 order by a.id desc
 limit 25;

-- 9. Produktivitas operator hari ini (dari durasi task)
select u.full_name as operator, t.task_type,
       count(*) as jumlah_task,
       round(avg(t.minutes_actual), 2) as rata2_menit,
       round(sum(t.minutes_actual), 2) as total_menit
  from task t
  join app_user u on u.id = t.assignee_id
 where t.status = 'COMPLETED' and t.completed_at::date = current_date
 group by u.full_name, t.task_type
 order by jumlah_task desc;

-- 10. Event integrasi yang belum terkirim (outbox)
select id, event_type, aggregate_type, status, occurred_at
  from outbox_event
 where status = 'PENDING'
 order by occurred_at;
