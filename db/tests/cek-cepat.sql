-- ============================================================
-- CEK CEPAT: apakah hak akses benar-benar ada di database?
-- Hanya 3 query. Tidak mengubah apa pun.
-- ============================================================

\echo
\echo [1] EMPAT TABEL HAK AKSES DAN JUMLAH ISINYA
\echo     kalau ada angka di kolom baris, artinya datanya NYATA tersimpan
\echo

select 'permission (daftar izin)'      as tabel, count(*) as baris from permission
union all
select 'role (daftar jabatan)'         as tabel, count(*) as baris from role
union all
select 'role_permission (siapa boleh apa)' as tabel, count(*) as baris from role_permission
union all
select 'user_role (siapa pegang jabatan apa)' as tabel, count(*) as baris from user_role;

\echo
\echo [2] CONTOH ISI TABEL role_permission UNTUK JABATAN "PICKER"
\echo     ini daftar centang yang tersimpan di database, bukan di kode aplikasi
\echo

select permission_code as izin_yang_dimiliki_picker
  from role_permission
 where role_id = (select id from role where code = 'PICKER')
 order by permission_code;

\echo
\echo [3] TANYA DATABASE: SIAPA BOLEH MENYETUJUI PENYESUAIAN STOK?
\echo     t = boleh, f = tidak boleh (jawaban dihitung oleh database)
\echo

select u.email as pengguna,
       case when fn_has_permission(u.id, 'inventory.adjust.approve')
            then 'BOLEH' else 'tidak' end as setujui_penyesuaian,
       case when fn_has_permission(u.id, 'user.manage')
            then 'BOLEH' else 'tidak' end as kelola_pengguna
  from app_user u
 order by u.email;
