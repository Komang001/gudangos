-- =============================================================================
-- GudangOS — Migration 0012: verifikasi scan di penerimaan & putaway
-- =============================================================================
-- Picking sudah wajib scan sejak awal, tetapi pintu masuk barang (penerimaan) dan
-- penempatan (putaway) masih bisa diketik manual. Semua kesalahan hilir berasal
-- dari situ: barang salah diterima, seri salah ketik, barang masuk bin salah.
--
-- Kebijakan disimpan di database, bukan di kode: gudang yang masih memakai input
-- manual bisa mematikan kewajiban scan tanpa mengubah aplikasi.
begin;

alter table site add column if not exists require_scan_receipt boolean not null default true;
alter table site add column if not exists require_scan_putaway boolean not null default true;

-- Bukti apa yang benar-benar dipindai, disimpan bersama dokumennya.
alter table receipt add column if not exists scanned_at timestamptz;
alter table receipt add column if not exists scan_evidence jsonb not null default '{}'::jsonb;
alter table task    add column if not exists scan_evidence jsonb;

commit;
