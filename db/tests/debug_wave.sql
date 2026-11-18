\set ON_ERROR_STOP off
-- reproduksi query alokasi untuk wave
select a.id::text as allocation_id, o.id::text as order_id, ol.id::text as order_line_id,
       a.item_id::text, a.lot_id::text, a.serial_id::text, a.location_id::text,
       a.qty::float8 as qty, loc.pick_order, ol.uom_code,
       o.priority as order_priority, o.carrier_id::text
  from allocation a
  join order_line ol on ol.id = a.order_line_id
  join sales_order o on o.id = ol.order_id
  join location loc on loc.id = a.location_id
 where a.status = 'ALLOCATED'
 order by loc.pick_order, o.priority, o.created_at
 for update of a;
