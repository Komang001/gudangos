-- =============================================================================
-- BUKTI RBAC ADA DI DATABASE
-- Jalankan di psql atau DBeaver. Semua query di sini READ-ONLY kecuali
-- bagian 9 yang memang percobaan (dan ada perintah pemulihannya).
--
-- psql:
--   C:\IndustrialProgrammer\gudangos\.local\pgsql\bin\psql.exe ^
--     -h 127.0.0.1 -p 55432 -U postgres -d gudangos ^
--     -f C:\IndustrialProgrammer\gudangos\db\tests\rbac-proof.sql
-- =============================================================================

select '=== 1. TABEL RBAC DAN JUMLAH BARISNYA ===' as bagian;

select table_name,
       (xpath('/row/c/text()',
              query_to_xml('select count(*) as c from ' || table_name, false, true, '')))[1]::text::int as baris
  from information_schema.tables
 where table_schema = 'public'
   and table_name in ('permission', 'role', 'role_permission', 'user_role', 'app_user')
 order by table_name;

select '=== 2. SEMUA IZIN, DIKELOMPOKKAN PER MODUL ===' as bagian;

select module, count(*) as jumlah, string_agg(code, ', ' order by code) as izin
  from permission
 group by module
 order by module;

select '=== 3. ROLE + JUMLAH IZIN + JUMLAH PENGGUNA ===' as bagian;

select code, name, is_system, permission_count, user_count
  from v_role_summary
 order by code;

select '=== 4. SIAPA PUNYA ROLE APA (termasuk batas gudang) ===' as bagian;

select u.email, r.code as role, coalesce(s.code, 'SEMUA GUDANG') as lingkup
  from user_role ur
  join app_user u on u.id = ur.user_id
  join role r     on r.id = ur.role_id
  left join site s on s.id = ur.site_id
 order by u.email, r.code;

select '=== 5. MATRIKS ROLE x IZIN (pivot) ===' as bagian;

select permission_module as modul,
       max(case when role_code = 'ADMIN'      then 'v' end) as admin,
       max(case when role_code = 'SUPERVISOR' then 'v' end) as supervisor,
       max(case when role_code = 'RECEIVER'   then 'v' end) as receiver,
       max(case when role_code = 'PICKER'     then 'v' end) as picker,
       max(case when role_code = 'AUDITOR'    then 'v' end) as auditor,
       permission_code as izin
  from v_rbac_matrix
 where granted
 group by permission_module, permission_code
 order by permission_module, permission_code;

select '=== 6. IZIN EFEKTIF PER PENGGUNA (fungsi database) ===' as bagian;

select u.email, count(p.permission_code) as total_izin,
       string_agg(p.permission_code, ', ' order by p.permission_code) as izin
  from app_user u
  left join fn_user_permissions(u.id) p on true
 group by u.email
 order by u.email;

select '=== 7. UJI SATU IZIN (jawaban true/false dari database) ===' as bagian;

select u.email,
       fn_has_permission(u.id, 'inventory.adjust.approve') as boleh_setujui_penyesuaian,
       fn_has_permission(u.id, 'user.manage')              as boleh_kelola_user,
       fn_has_permission(u.id, 'task.execute')             as boleh_kerjakan_tugas,
       coalesce(array_length(array(select site_id from fn_user_sites(u.id)), 1), 0) as jumlah_gudang_dibatasi
  from app_user u
 order by u.email;

select '=== 8. RIWAYAT PERUBAHAN HAK AKSES (audit_log) ===' as bagian;

select a.created_at, actor.email as oleh, a.action, a.entity_type, a.entity_id
  from audit_log a
  left join app_user actor on actor.id = a.actor_user_id
 where action like 'rbac.%'
 order by created_at desc
 limit 20;

-- =============================================================================
-- 9. PERCOBAAN: buktikan aplikasi MEMBACA dari tabel, bukan dari kode
--
--    Langkah (jalankan satu per satu, jangan sekaligus):
--
--    (a) Pastikan picker saat ini TIDAK punya izin menyetujui:
--        select fn_has_permission((select id from app_user
--                                   where email='picker@gudangos.local'),
--                                 'inventory.adjust.approve');
--
--    (b) Beri izin itu lewat SQL murni (bukan lewat aplikasi):
--        insert into role_permission (role_id, permission_code)
--        select r.id, 'inventory.adjust.approve'
--          from role r where r.code = 'RECEIVER'
--        on conflict do nothing;
--
--    (c) Login ulang sebagai picker, lalu buka http://127.0.0.1:8080/desk
--        Halaman "Persetujuan" sekarang bisa dipakai (tombol Setujui aktif).
--
--    (d) Cabut lagi izinnya, lalu login ulang — tombol kembali mati:
--        delete from role_permission
--         where permission_code = 'inventory.adjust.approve'
--           and role_id in (select id from role where code = 'RECEIVER');
--
--    (e) Cabut izin dari role PICKER dan coba panggil API-nya langsung:
--        delete from role_permission
--         where permission_code = 'task.execute'
--           and role_id in (select id from role where code = 'PICKER');
--        -- lalu (dengan token picker) :
--        --   curl -i -X POST http://127.0.0.1:8080/api/v1/tasks/<id>/claim ^
--        --        -H "authorization: Bearer <token>"
--        -- hasilnya 403 {"error":{"code":"forbidden"}} tanpa mengubah kode aplikasi
--
--    Pulihkan kondisi awal:
--        -- jalankan ulang migrasi 0006 (idempoten):
--        --   psql ... -f db\migrations\0006_rbac.sql
--        -- atau beri izin kembali:
--        insert into role_permission (role_id, permission_code) values
--          ((select id from role where code='PICKER'), 'task.execute')
--        on conflict do nothing;
-- =============================================================================
