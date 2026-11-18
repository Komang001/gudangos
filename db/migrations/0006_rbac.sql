-- =============================================================================
-- GudangOS — Migration 0006: RBAC lengkap & dapat diverifikasi di database
--   * permission diberi modul (untuk pengelompokan UI & audit)
--   * role diberi deskripsi + penanda role sistem (tidak boleh dihapus)
--   * fungsi & view agar hak akses bisa diperiksa langsung dengan SQL
-- =============================================================================
begin;

-- ---------- struktur ----------
alter table permission add column if not exists module text not null default 'UMUM';

update permission set module = case
  when code like 'item.%'      then 'MASTER'
  when code like 'inventory.%' then 'INVENTORY'
  when code like 'receipt.%'   then 'INBOUND'
  when code like 'order.%'     then 'OUTBOUND'
  when code like 'task.%'      then 'TASKING'
  when code like 'count.%'     then 'COUNTING'
  when code like 'report.%'    then 'REPORT'
  when code like 'settings.%'  then 'SETTINGS'
  when code like 'rbac.%'      then 'ADMIN'
  when code like 'user.%'      then 'ADMIN'
  else 'UMUM'
end;

alter table role add column if not exists description text;
alter table role add column if not exists is_system boolean not null default false;

update role set is_system = true
 where code in ('ADMIN','SUPERVISOR','RECEIVER','PICKER','AUDITOR');

-- permission baru: melihat konfigurasi akses tanpa boleh mengubahnya
insert into permission (code, description, module) values
  ('rbac.read', 'Lihat peran, izin, dan penugasan pengguna', 'ADMIN')
on conflict (code) do nothing;

insert into role_permission (role_id, permission_code)
select r.id, 'rbac.read' from role r where r.code in ('ADMIN','AUDITOR','SUPERVISOR')
on conflict do nothing;

-- Gudang kedua untuk menguji batas akses per site (idempoten).
insert into site (id, tenant_id, code, name)
values ('33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111', 'WH2', 'Gudang Bandung')
on conflict do nothing;

create index if not exists ix_user_role_site on user_role (site_id) where site_id is not null;
create index if not exists ix_role_permission_perm on role_permission (permission_code);

-- ---------- fungsi: dipakai aplikasi maupun query manual ----------

-- Semua izin efektif satu pengguna (gabungan seluruh role-nya).
create or replace function fn_user_permissions(p_user uuid)
returns table (permission_code text)
language sql stable as $$
  select distinct rp.permission_code
    from user_role ur
    join role_permission rp on rp.role_id = ur.role_id
   where ur.user_id = p_user
$$;

-- Cek satu izin: select fn_has_permission('<user uuid>', 'inventory.adjust.approve');
create or replace function fn_has_permission(p_user uuid, p_code text)
returns boolean
language sql stable as $$
  select exists (select 1 from fn_user_permissions(p_user) f where f.permission_code = p_code)
$$;

-- Site yang boleh diakses pengguna. Kosong = semua site (peran global).
create or replace function fn_user_sites(p_user uuid)
returns table (site_id uuid)
language sql stable as $$
  select distinct ur.site_id from user_role ur where ur.user_id = p_user and ur.site_id is not null
$$;

-- ---------- view: matriks & izin efektif ----------

-- Matriks role x permission untuk seluruh tenant (dasar halaman "Akses & peran").
create or replace view v_rbac_matrix as
select r.tenant_id,
       r.id            as role_id,
       r.code          as role_code,
       r.name          as role_name,
       r.is_system,
       p.code          as permission_code,
       p.module        as permission_module,
       p.description   as permission_description,
       (rp.role_id is not null) as granted
  from role r
  cross join permission p
  left join role_permission rp
         on rp.role_id = r.id and rp.permission_code = p.code;

-- Izin efektif per pengguna, termasuk batas site (site_id null = semua site).
create or replace view v_user_effective_permissions as
select u.id         as user_id,
       u.tenant_id,
       u.email,
       u.full_name,
       r.code       as role_code,
       ur.site_id,
       p.module     as permission_module,
       p.code       as permission_code
  from app_user u
  join user_role ur      on ur.user_id = u.id
  join role r            on r.id = ur.role_id
  join role_permission rp on rp.role_id = r.id
  join permission p       on p.code = rp.permission_code;

-- Ringkasan cepat: berapa izin per role (untuk sanity check setelah seed/migrasi).
create or replace view v_role_summary as
select r.tenant_id, r.code, r.name, r.is_system,
       count(rp.permission_code) as permission_count,
       (select count(*) from user_role ur where ur.role_id = r.id) as user_count
  from role r
  left join role_permission rp on rp.role_id = r.id
 group by r.id, r.tenant_id, r.code, r.name, r.is_system;

commit;
