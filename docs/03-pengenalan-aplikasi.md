# GudangOS — Pengenalan Aplikasi

**Sistem pengelolaan gudang (WMS) untuk gudang sendiri**
Versi dokumen: 1.0 · November 2026 · Status aplikasi: berjalan lokal (PostgreSQL 17 + API + PWA operator + dashboard supervisor)

---

## 1. Apa aplikasi ini

GudangOS adalah **WMS (Warehouse Management System)** — sistem yang mengatur isi gudang: barang apa yang ada, di rak mana, berapa banyak, berapa nilainya, dan siapa yang terakhir menyentuhnya.

Bukan aplikasi kasir, bukan akuntansi, bukan toko online. Ini "otak" di belakang pekerjaan gudang: dari truk barang datang sampai paket keluar ke pelanggan.

Ada dua antarmuka, satu database:

| Antarmuka | Perangkat | Untuk siapa | Isi |
|---|---|---|---|
| **PWA operator** (`/`) | HP / tablet | operator lapangan | daftar tugas, scan kamera, hitung fisik, antrean offline |
| **Dashboard supervisor** (`/desk`) | laptop / desktop | supervisor, admin | stok, pesanan, persetujuan, nilai persediaan, jejak audit, backup, akses & peran |

---

## 2. Masalah yang diselesaikan

| Masalah gudang biasa | Yang dilakukan aplikasi |
|---|---|
| "Di komputer 10, di rak 7" | Setiap pergerakan barang tercatat per bin, tidak ada angka yang diketik tanpa bukti |
| Barang salah kirim karena salah ambil | Picking wajib scan bin → barang → nomor seri; server menolak bila tidak cocok |
| Barang masuk rak yang salah | Putaway wajib scan barang + bin tujuan |
| Pesanan macet karena stok kurang sedikit | Kirim sebagian + backorder: yang ada dikirim, sisanya tetap ditahan untuk pesanan itu |
| "Siapa yang mengubah stok ini?" | Jejak audit append-only: 749 baris tercatat di database contoh, tidak bisa dihapus |
| "Nilai stok saya berapa?" | Nilai persediaan moving average per barang, plus kerugian (shrinkage) dalam rupiah |
| HP operator hilang, akun masih aktif | Sesi per perangkat bisa dicabut seketika oleh admin |
| Approval menumpuk tanpa ada yang tahu | Notifikasi `APPROVAL_PENDING` dan eskalasi `CRITICAL` bila >24 jam |
| Stok habis baru ketahuan saat ada pesanan | Notifikasi `LOW_STOCK` saat qty ≤ titik pesan ulang |
| Tidak tahu gudang sedang sibuk masuk atau keluar | Grafik **Pergerakan stok 14 hari** di Ringkasan (angka langsung dari ledger) |
| Keputusan penyesuaian menggantung berhari-hari | Grafik **Umur persetujuan stok** dengan ember >24 jam ditandai merah |
| Hafal kode SKU tapi tidak hafal letak menunya | **Ctrl+K** mencari barang, bin, pesanan, penerimaan sekaligus dan membuka halaman dengan saringan terisi |
| Shift malam, layar putih menyilaukan | Tombol ☀/☾ menukar tema gelap; pilihan tersimpan per perangkat, kontras teks diuji otomatis |
| Orang lain ingin melihat tanpa memasang apa pun | Tunnel HTTPS sekali jalan + akun **reviewer read-only** (hanya lihat, ditegakkan server) |
| "Berapa orang bisa pakai bersamaan?" | Uji beban: ±25 supervisor bersamaan, p95 pembacaan < 100 ms; login diperbaiki dari 7,5 → 50 login/detik |

---

## 3. Siapa penggunanya

| Peran | Alat | Pekerjaan utama |
|---|---|---|
| **Operator penerimaan** | PWA / dashboard | menerima barang, scan, menaruh di rak |
| **Operator picking** | PWA | mengambil barang sesuai tugas, scan, menyerahkan ke area packing |
| **Operator hitung** | PWA | menghitung fisik (blind count) |
| **Supervisor** | dashboard | menyetujui penyesuaian, memantau KPI, membuat pesanan & wave, melihat nilai stok |
| **Admin** | dashboard | mengelola pengguna, peran, izin, sesi perangkat, master data |

Hak akses tidak ditulis di kode, tetapi di tabel database (permission → role → user, dengan lingkup per gudang). Karena itu admin bisa mengubah izin tanpa developer.

---

## 4. Alur besar gudang

```
        BARANG DATANG
              │
      ┌───────▼────────┐   dokumen: Penerimaan (GRN)
      │ 1. TERIMA      │   scan dock + barcode barang + nomor seri
      └───────┬────────┘
              │  stok masuk lokasi transit
      ┌───────▼────────┐   tugas: PUTAWAY
      │ 2. TARUH       │   scan barang + scan bin tujuan
      └───────┬────────┘
              │
      ┌───────▼────────┐
      │ 3. SIMPAN      │   stok per bin, per batch/seri, per kualitas
      └───────┬────────┘
              │  ada pesanan pelanggan
      ┌───────▼────────┐   dokumen: Pesanan (SO) → Alokasi → Wave
      │ 4. AMBIL       │   tugas: PICK, scan bin → barang → seri
      └───────┬────────┘
              │
      ┌───────▼────────┐   dokumen: Pengiriman (SHP)
      │ 5. KIRIM       │   lengkap atau sebagian (sisa = backorder)
      └───────┬────────┘
              │
      ┌───────▼────────┐   dokumen: Hitung (cycle count) → Penyesuaian
      │ 6. HITUNG      │   blind count, selisih disetujui orang lain
      └────────────────┘
```

Di luar alur utama ada: **transfer antar gudang** (lewat bin transit, stok tidak pernah "hilang di jalan"), **retur pelanggan** (berdasarkan kondisi barang), dan **karantina/QC** (barang rusak tidak bisa dialokasikan sampai dilepas).

---

## 5. Modul dan menu

### Dashboard supervisor (`/desk`)

| Menu | Isi |
|---|---|
| Ringkasan | 4 KPI: dock-to-stock, picking/jam, variance hitung, backlog tugas |
| Penerimaan | buat dokumen terima, scan dock/barang/seri, konfirmasi |
| Master data | barang (+ harga standar), zona & bin, pemasok/pelanggan, import CSV, cetak label |
| Stok & lokasi | saldo per bin, ledger pergerakan, KPI stok |
| Nilai persediaan | total nilai, nilai per SKU, kartu stok, kerugian 30 hari |
| Tugas & wave | antrean tugas, wave picking, pengiriman |
| Persetujuan | penyesuaian stok menunggu persetujuan (segregation of duties) |
| Isi ulang | usul replenishment dari storage ke bin picking |
| Kedaluwarsa | lot yang mendekati kedaluwarsa |
| Slotting ABC | analisis barang cepat/lambat pindah per zona |
| Pesanan | pesanan keluar, alokasi, kirim (termasuk kirim sebagian) |
| Transfer & retur | transfer antar gudang, retur pelanggan (RMA) |
| Karantina & QC | lepas ke stok atau musnahkan |
| Sesi & perangkat | sesi login aktif, cabut sesi (HP hilang) |
| Jejak audit | cari riwayat perubahan, ekspor CSV, status backup & uptime API |
| Akses & peran | matriks izin × role, pengguna, lingkup gudang |

### PWA operator (`/`)

| Layar | Isi |
|---|---|
| Tugas | daftar tugas (taruh/ambil/isi ulang), tombol **Tugas berikutnya** (interleaving) |
| Hitung | daftar dokumen hitung + input angka fisik |
| Saya | profil, antrean offline, status koneksi |

---

## 6. Prinsip desain yang dipakai

1. **Scan-first, bukan ketik-first.** Pintu masuk (terima), penempatan (taruh), dan pengambilan (ambil) semuanya wajib bukti scan. Yang tidak dipindai tidak diproses.
2. **Exception-first.** Aplikasi tidak bertanya "barang mana?" tetapi memberi perintah: *"Ambil 3 pcs di bin A-02-1-1"*. Operator hanya menangani yang menyimpang (bin kosong, barang rusak).
3. **Offline-first untuk perangkat lapangan.** Tugas yang diselesaikan saat jaringan putus masuk antrean dan dikirim otomatis; bukti scan tetap ikut, jadi antrean bukan celah melewati verifikasi.
4. **Kebijakan di database, bukan di kode.** Zona tujuan putaway, urutan alokasi (FEFO), kewajiban scan per gudang — semuanya baris tabel yang bisa diubah tanpa mengubah program.
5. **Riwayat tidak bisa dihapus.** `stock_ledger` dan `audit_log` menolak UPDATE/DELETE. Sejarah gudang adalah bukti, bukan data yang boleh dirapikan.
6. **Satu pintu penulisan stok.** Semua perubahan stok lewat satu fungsi; tidak ada modul yang menulis saldo sendiri, sehingga saldo, ledger, dan nilai selalu sinkron.

---

## 7. Batas aplikasi (apa yang belum ada)

Jujur di depan, supaya tidak salah harap:

| Belum ada | Keterangan |
|---|---|
| Notifikasi ke pihak luar | approval menunggu, approval terlambat, dan stok menipis sudah memberi kabar (lonceng + ringkasan Telegram); belum ada notifikasi ke pelanggan, ekspedisi, atau pemasok |
| Uji restore terjadwal otomatis | tersedia lewat `node scripts/backup.js --verify` dan dijalankan manual sebulan sekali |
| Retur ke pemasok (RTV) | retur pelanggan sudah ada |
| Printer label thermal (ZPL) | label dicetak lewat browser (A4 3 kolom / PDF) |
| Billing 3PL, RFID, SSO | di luar cakupan tahap ini |
| Aplikasi native iOS/Android | PWA sudah bisa dipasang di layar utama dan jalan offline |

---

## 8. Bentuk teknis (ringkas)

| Bagian | Teknologi |
|---|---|
| Database | PostgreSQL 17 portable, 13 migrasi SQL, 61 tabel, port `55432` |
| API | Node.js 24 + TypeScript langsung (tanpa build), Fastify, JWT + sesi per perangkat |
| Frontend | React 18 + Vite; PWA operator (service worker, offline) dan dashboard supervisor |
| Satu origin | API menyajikan `/` (PWA) dan `/desk` (dashboard) — tanpa CORS, token tidak menyeberang domain |
| Label barcode | Code128 dibuat di server (`bwip-js`), tanpa internet |
| Uji otomatis | 22 suite smoke (478 asersi) + 21 pemeriksaan UI browser, dijalankan di CI setiap push |

**Akun demo** (ganti sebelum dipakai sungguhan):

| Email | Peran |
|---|---|
| `admin@gudangos.local` | ADMIN — semua izin |
| `supervisor@gudangos.local` | SUPERVISOR — boleh menyetujui penyesuaian |
| `picker@gudangos.local` | RECEIVER + PICKER — hanya lapangan |

---

## 9. Istilah yang dipakai

| Istilah | Arti |
|---|---|
| **GRN / Penerimaan** | dokumen barang masuk dari pemasok |
| **Putaway** | menaruh barang dari area terima ke rak penyimpanan |
| **Bin / lokasi** | satu slot rak, mis. `A-01-1-1` (aisle-rak-level-bin) |
| **Picking** | mengambil barang dari rak sesuai pesanan |
| **Wave** | sekumpulan tugas picking yang dikerjakan bersama |
| **Backorder** | sisa pesanan yang belum terkirim, tetap ditahan untuk pesanan itu |
| **Short pick** | operator menemukan barang kurang dari yang diminta |
| **Cycle count** | menghitung fisik sebagian stok, tanpa menghentikan gudang |
| **Blind count** | penghitung tidak melihat angka sistem, supaya tidak "menyesuaikan" |
| **FEFO** | First Expired First Out — barang kedaluwarsa terdekat keluar lebih dulu |
| **Moving average** | harga rata-rata bergerak untuk menilai persediaan |
| **Shrinkage** | susut: nilai barang hilang karena selisih hitung, rusak, atau musnah |
| **RBAC** | hak akses berbasis peran dan izin yang tersimpan di database |

---

## 10. Status dan bukti (per November 2026)

| Bukti | Hasil |
|---|---|
| Migrasi dari database kosong | 15 migrasi berjalan bersih |
| Smoke test | 22 suite, 478 asersi — semua lulus |
| Pemeriksaan UI (browser sungguhan) | 20 pemeriksaan, 0 error konsol |
| Kontrak API | 97 path, sinkron dengan kode (diperiksa otomatis) |
| CI | hijau di setiap push (kontrak, type-check, API+smoke, build+UI) |
| Data contoh | 32 barang, 2 gudang, 284 baris ledger, 749 baris audit, nilai stok Rp 178 juta |

Cara membuktikan sendiri: lihat `README.md` (bagian "Verifikasi") dan `db/tests/rbac-proof.sql` untuk bukti bahwa izin benar-benar dibaca dari database.
