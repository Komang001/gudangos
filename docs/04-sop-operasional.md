# GudangOS — SOP Operasional

**Standar Operasional Prosedur penggunaan aplikasi GudangOS**
Versi 1.0 · November 2026 · Berlaku untuk gudang sendiri (single tenant)

---

## 1. Tujuan dan ruang lingkup

SOP ini mengatur **siapa mengerjakan apa, di layar mana, dengan urutan apa** agar stok di aplikasi selalu sama dengan fisik di rak, dan setiap pergerakan barang punya bukti.

Berlaku untuk: penerimaan barang, penempatan, pengambilan & pengiriman, penghitungan fisik, transfer antar gudang, retur pelanggan, karantina, serta pengelolaan akses dan data.

Di luar ruang lingkup: pembelian ke pemasok (dilakukan di luar aplikasi), pengiriman oleh ekspedisi (aplikasi hanya mencatat nomor resi), dan akuntansi keuangan.

---

## 2. Peran dan tanggung jawab

| Peran | Akun contoh | Boleh melakukan | Tidak boleh |
|---|---|---|---|
| **Operator** (RECEIVER/PICKER) | `picker@…` | scan terima/taruh/ambil, hitung fisik | menyetujui penyesuaian, mengubah master data |
| **Supervisor** | `supervisor@…` | semua pekerjaan operator + menyetujui penyesuaian + pesanan/wave | mengelola pengguna & izin |
| **Admin** | `admin@…` | semua, termasuk pengguna, peran, sesi, master data | — |

**Segregation of duties:** orang yang mengajukan penyesuaian **tidak boleh** menyetujuinya sendiri. Sistem menolak dengan `403 same_user_approval`. Ini bukan gangguan, ini kontrol.

---

## 3. Sepuluh aturan wajib

1. **Satu akun satu orang.** Jangan berbagi login; jejak audit menjadi tidak berarti.
2. **Scan, jangan ketik**, kecuali label rusak — dan tulis alasannya di catatan.
3. **Jangan pernah mengubah stok langsung lewat SQL/DBeaver.** Semua perubahan lewat aplikasi agar ledger dan nilai ikut tercatat.
4. **Jangan menghapus riwayat.** `stock_ledger` dan `audit_log` menolak UPDATE/DELETE — itu memang disengaja.
5. **Selesaikan tugas di aplikasi, bukan di kertas.** Tugas yang dikerjakan tanpa ditutup akan muncul lagi sebagai backlog.
6. **Barang rusak jangan dibiarkan di bin GOOD.** Pindahkan ke karantina (lewat retur/QC) supaya tidak teralokasi ke pesanan.
7. **Hitung fisik tanpa melihat angka sistem** (blind count). Kalau melihat, godaan "menyesuaikan" muncul.
8. **Jangan kirim pesanan yang belum dipicking.** Sistem akan menolak; jangan dipaksa dengan penyesuaian stok.
9. **Laporkan HP hilang dalam 1 jam** agar sesinya dicabut (lihat D1).
10. **Backup sebelum perubahan besar** (migrasi, import massal, hapus data uji).

---

# BAGIAN A — SETUP AWAL (sekali saja)

## A1. Menyiapkan gudang, zona, dan bin

**Siapa:** admin · **Di mana:** `/desk` → **Master data** → tab *Lokasi & bin*

1. Pastikan gudang (site) sudah ada — mis. `WH-JKT`. Satu gudang = satu lokasi fisik.
2. Buat zona sesuai fungsi: `RCV` (terima), `STO` (simpan), `PCK` (picking cepat), `STG` (packing), `QAR` (karantina), `DSP` (dispatch).
3. Buat bin di dalam zona. Pola kode yang dipakai: `A-01-1-1` = aisle A, rak 01, level 1, bin 1. **Isi `pick_order`** — angka ini menentukan urutan rute picking (kecil dikunjungi lebih dulu).
4. Hasil yang diharapkan: daftar bin muncul dengan zona dan jumlah lokasi benar.
   *Kalau gagal* `409 duplicate`: kode bin sudah dipakai di gudang itu — pakai kode lain.

## A2. Mendaftarkan barang dan harga

**Siapa:** admin · **Di mana:** `/desk` → **Master data** → tab *Barang*

1. Isi SKU, nama, satuan dasar, dan **mode pelacakan**:
   - `NONE` — barang curah (bearing, baut)
   - `LOT` — berbatch/kedaluwarsa (oli, bahan kimia)
   - `SERIAL` — bernomor seri (laptop, mesin)
2. Isi **harga standar** (Rp). Harga ini dipakai bila penerimaan tidak menyebut harga PO. Tanpa harga, barang tercatat bernilai 0 dan muncul di laporan sebagai *SKU belum punya harga*.
3. Untuk barang berseri, isi prefiks seri (mis. `SN-LAP`) agar penomoran konsisten.
4. Hasil yang diharapkan: barang muncul di daftar, harga tampil.

## A3. Mencetak label rak (lakukan lebih dulu — paling besar efeknya)

**Siapa:** admin · **Di mana:** `/desk` → **Master data** → tab *Import CSV* / tombol **Label**, atau langsung `GET /api/v1/labels/print?kind=bin&site_id=<id>&copies=1`

1. Cetak label semua bin (dan dock) pada kertas A4 3 kolom atau printer label.
2. Tempel di rak **pada posisi yang mudah dipindai dari depan** (jangan di bawah, jangan tertutup barang).
3. Cocokkan satu per satu: kode di label harus sama dengan kode bin di aplikasi.
4. Hasil: setiap rak punya barcode yang bisa dipindai.

## A4. Label barang

- **Barang dengan barcode pabrik** (elektronik): daftarkan barcode itu ke barang (Master data → ubah barang → barcode). Tidak perlu cetak label baru.
- **Barang tanpa barcode** (spare part, cairan): cetak label `kind=item` berisi SKU, tempel di kemasan/bin barang.
- **Barang berseri:** nomor seri dibaca dari label pabrik atau dicetak dari daftar seri saat penerimaan.

## A5. Membuat pengguna dan peran

**Siapa:** admin · **Di mana:** `/desk` → **Akses & peran**

1. **+ Tambah pengguna** → isi nama, email, password awal (minimal 10 karakter, huruf + angka, tidak boleh memuat bagian email).
2. Beri peran sesuai pekerjaan (operator penerimaan/picking, supervisor, auditor).
3. Batasi **lingkup gudang** bila orang itu hanya boleh bekerja di satu gudang.
4. Minta pengguna mengganti password saat login pertama.
5. Hasil: pengguna bisa login; coba login sekali dengan akun tersebut untuk memastikan perannya benar.

## A6. Menetapkan kebijakan scan

Kebijakan disimpan per gudang (`site.require_scan_receipt`, `site.require_scan_putaway`). Bawaannya **wajib scan**. Ubah hanya bila gudang memang belum siap label:

```sql
update site set require_scan_receipt = false where code = 'WH-JKT';
```

Catat alasan perubahan di berita acara — melemahkan kontrol harus punya jejak.

---

# BAGIAN B — RUTIN HARIAN

## B1. Membuka gudang (5 menit, supervisor)

| # | Periksa | Cara |
|---|---|---|
| 1 | API hidup | buka `/desk`; kalau gagal lihat D3 |
| 2 | Tugas menggantung dari hari sebelumnya | menu **Tugas & wave** |
| 3 | Penyesuaian menunggu persetujuan | menu **Persetujuan** |
| 4 | Lot mendekati kedaluwarsa | menu **Kedaluwarsa** |
| 5 | Stok di bawah minimum | menu **Isi ulang** + **notifikasi** |
| 6 | Lonceng notifikasi (🔔) di bilah atas | angka 0 = tidak ada yang menunggu |
| 7 | Grafik **Pergerakan stok 14 hari** | hari ini masuk/keluar wajar? ada hari kosong mencurigakan? |
| 8 | Grafik **Umur persetujuan stok** | tidak ada batang di "lebih dari 24 jam" |

Catat temuan di buku serah terima shift.

## B2. Menerima barang dari pemasok

**Siapa:** supervisor (dokumen) + operator (scan) · **Di mana:** `/desk` → **Penerimaan**

1. Supervisor: **Penerimaan baru** → isi No. PO, pilih pemasok → tambah baris: barang, qty, **harga satuan** (sesuai PO/surat jalan), dan **nomor seri** untuk barang berseri.
2. Klik **Buat dokumen penerimaan**. Dokumen berstatus `OPEN` — **stok belum bertambah**.
3. Operator membongkar barang, lalu **scan**:
   - kolom **Scan bin/dock** → scan label dock (mis. `DOCK-01`)
   - kolom **Scan barang** per baris → scan barcode barang
   - kolom **Scan nomor seri** → scan/paste semua seri, dipisah koma
4. Klik **Konfirmasi penerimaan**.
5. Hasil yang diharapkan: stok masuk, tugas **TARUH** muncul di HP operator.

**Bila ditolak:**

| Pesan | Arti | Tindakan |
|---|---|---|
| `Scan bin/dock penerimaan wajib` | belum scan dock | scan label dock |
| `Dock tidak cocok…` | salah dock | pindah ke dock yang benar atau perbaiki dokumen |
| `Barang X belum discan` | ada baris terlewat | scan semua baris |
| `Nomor seri tidak cocok…` | jumlah/seri tidak sama dengan dokumen | hitung ulang fisik; bila barang kurang, buat dokumen baru sesuai kenyataan — jangan paksakan |

> **Penting:** bila fisik kurang dari surat jalan, **jangan** konfirmasi lalu menyesuaikan stok. Buat dokumen penerimaan sesuai jumlah yang benar-benar diterima, dan catat kekurangan ke pemasok.

## B3. Menaruh barang (putaway)

**Siapa:** operator · **Di mana:** PWA → **Tugas** → kartu **TARUH**

1. Buka tugas, tekan **Ambil tugas ini**.
2. Scan **barang** → scan **bin tujuan** (aplikasi menyebut bin tujuannya).
3. Tekan **Selesaikan tugas**.
4. Hasil: stok pindah dari area terima ke bin; saldo per bin bertambah.

*Kalau bin penuh atau tidak layak:* jangan taruh di bin lain tanpa scan. Laporkan ke supervisor untuk mengubah bin tujuan (tugas bisa diselesaikan dengan `to_location_id` baru oleh supervisor).

## B4. Memproses pesanan keluar

**Siapa:** supervisor (dokumen & wave) + operator (picking) · **Di mana:** `/desk` → **Pesanan**, PWA untuk picking

1. Supervisor membuat pesanan: **Pesanan** → tambah pesanan (pelanggan, baris barang & qty).
2. Klik **Alokasi** → sistem memilih bin secara FEFO + rute terdekat. Status menjadi `IN_PROGRESS` (lengkap) atau `PARTIAL` (stok kurang).
3. Buat **wave** dari menu **Tugas & wave** → tugas PICK muncul di HP operator, urut rute.
4. Operator: buka tugas → **Ambil tugas ini** → scan **bin asal** → scan **barang** → scan **nomor seri** (bila berseri) → **Selesaikan tugas**.
5. Supervisor: **Pesanan** → tombol **Kirim** (bila lengkap) atau **Kirim sebagian (n)** (bila kurang).
6. Hasil: stok keluar, status pesanan `CLOSED`; bila sebagian, `PARTIAL` dengan sisa tercatat.

## B5. Kirim sebagian dan short pick

**Kapan:** stok di bin kurang dari yang diminta.

1. Operator menemukan bin hanya berisi 2 dari 5 → isi **Jumlah yang diambil = 2** → pilih **alasan** (bin kosong / rusak / tidak ditemukan) → selesaikan.
2. Supervisor melihat sisa di kolom **Sisa** pada menu Pesanan.
3. Klik **Kirim sebagian (2)** untuk mengirim yang ada.
4. Sisa tetap **ditahan** untuk pesanan itu (tidak bisa direbut pesanan lain). Setelah stok datang: **Alokasi** lagi → wave → picking → **Kirim** untuk melunasi.

> Jangan membuat pesanan baru untuk sisa pengiriman. Backorder pada pesanan yang sama menjaga riwayat pelanggan tetap satu.

## B6. Menghitung fisik (cycle count)

**Siapa:** operator (hitung) + supervisor (setujui) · **Di mana:** `/desk` → **Stok & lokasi** / PWA → **Hitung**

1. Supervisor membuat dokumen hitung untuk zona/bin tertentu.
2. Operator menghitung tanpa melihat angka sistem (blind count) dan mengisi hasil.
3. Bila menemukan barang yang tidak ada di sistem, tambahkan **baris temuan**.
4. Supervisor menutup dokumen → terbentuk **penyesuaian menunggu persetujuan**.
5. **Orang berbeda** menyetujui (admin/supervisor lain).
6. Hasil: stok menyesuaikan, ledger mencatat `ADJUST`, nilai ikut berubah.

*Selisih besar (>5% atau >Rp 1 juta):* jangan langsung setujui. Hitung ulang, cek pengiriman/penerimaan yang belum ditutup, baru putuskan.

## B7. Menutup gudang (supervisor)

1. Pastikan **tidak ada tugas terbuka** (menu Tugas & wave).
2. Pastikan tidak ada penyesuaian `PENDING` yang dibiarkan tanpa alasan.
3. Catat kejadian penting (barang rusak, keterlambatan, selisih) di buku shift.
4. Bila ada perubahan besar besok (import, migrasi), lakukan **backup** (Bagian E).

---

# BAGIAN C — PROSES BERKALA

## C0c. Membagikan aplikasi untuk review

Hanya untuk demo, **jangan** dipakai saat data kerja asli sudah masuk.

1. `node apps/api/scripts/seed-demo.mjs` — mengisi data demo dan membuat akun reviewer.
2. `powershell -ExecutionPolicy Bypass -File scripts\share-tunnel.ps1` — mencetak URL HTTPS.
3. Kirim URL ke reviewer; mereka menekan **Masuk sebagai reviewer (hanya lihat)**.
4. `Ctrl+C` di jendela skrip untuk menutup akses.

Akun reviewer hanya bisa membaca. Kalau reviewer melaporkan tombol yang tidak berfungsi, itu
memang disengaja — server menolak semua perubahan dari peran itu.

## C0b. Memasukkan data awal (barang, zona, bin)

Dilakukan **sekali di awal**, sebelum gudang beroperasi, oleh admin atau supervisor.

1. Buka **Master data & onboarding → Import CSV**.
2. Pilih **Barang** atau **Zona & bin**, lalu klik **Unduh template** — isi di Excel, simpan
   sebagai CSV.
3. Tempel/pilih berkasnya, lalu klik **Periksa dulu**. Periksa tabel hasilnya:
   - `baru` — akan ditambahkan;
   - `perbarui` — sudah ada, datanya akan diubah;
   - `galat` — tidak akan disimpan, alasannya ditulis di kolom Keterangan.
4. Perbaiki baris bergalat di CSV (biasanya satuan salah tulis atau SKU ganda), lalu **Periksa dulu** lagi.
5. Kalau ringkasannya sudah sesuai, klik **Simpan**. Hanya baris yang lolos yang ditulis.

Aturannya:

- **Jangan mengimpor saat ada operator bekerja.** Impor mengubah master data; lebih aman di luar jam kerja.
- Satuan harus sudah ada di daftar satuan. Kalau belum, tambahkan dulu — jangan mengakali dengan satuan lain.
- Barang berserial wajib punya `serial_prefix` (mis. `LAP`), karena nomor seri dibuat dari situ.
- **Stok awal** (panel bawah) hanya sekali, sebelum operasi. Setelah ada transaksi nyata, saldo
  pembuka tidak boleh dipakai lagi.

## C0a. Tema gelap untuk shift malam

Klik ikon ☀/☾ di kanan atas dashboard (atau di header aplikasi operator). Pilihan tersimpan per
perangkat, jadi tidak mengganggu rekan yang bertugas pagi.

Yang perlu diingat:

- Tema tidak mengubah isi maupun izin — hanya warna.
- Kalau layar terasa terlalu gelap saat mengecek label fisik, kembali ke tema terang: kontras teks
  di kedua tema sudah diuji, tetapi mata orang berbeda-beda.

## C0. Mencari sesuatu dengan cepat (Ctrl+K)

Tekan **Ctrl+K** di dashboard. Satu kotak untuk dua kebutuhan:

- **Butuh halaman**: ketik namanya (`audit`, `pesanan`, `sesi`) lalu Enter.
- **Punya kodenya**: ketik SKU, kode bin, nomor pesanan, atau nomor penerimaan. Enter akan membawa
  Anda ke halaman yang benar **dengan saringan sudah terisi** — tidak perlu mencari di tabel panjang.

Hasil yang muncul mengikuti izin peran Anda; kalau nomor pesanan tidak muncul, berarti peran Anda
memang tidak diberi `order.read`.

## C7. Menetapkan strategi pengambilan (FEFO / FIFO / LIFO)

**Di mana:** `/desk` → **Urutan ambil**. Butuh izin `settings.policy` (biasanya supervisor/admin).

Kapan dipakai: saat gudang mulai menyimpan barang yang umur simpannya berbeda-beda, atau saat
barang lama menumpuk di belakang karena rute picking selalu melewati bin yang sama.

1. Cari barang yang ingin diperiksa, isi qty pesanan bila perlu, klik **Bandingkan**.
2. Baca tiga kolom: **FEFO** (kedaluwarsa terdekat), **FIFO** (paling lama tersimpan), **LIFO**
   (paling baru masuk). Kolom yang berlaku ditandai **dipakai sekarang**.
3. Kalau ketiganya menunjuk bin yang sama, pilihan strategi tidak mengubah apa pun — halaman
   akan memberi tahu.
4. Pilih strategi, klik **Simpan strategi**. Berlaku untuk seluruh gudang dan tercatat di
   Jejak audit sebagai `allocation.policy`.

### Lot kedaluwarsa

- Lot yang **sudah lewat** tanggal kedaluwarsanya **tidak dialokasikan** secara default.
  Di halaman Urutan ambil barisnya ditandai *dilewati*; jumlahnya tidak dihitung terambil.
- Kalau memang harus dikeluarkan (pemusnahan, retur ke pemasok), centang
  **"Izinkan lot kedaluwarsa dialokasikan"** lalu simpan. Lakukan hanya dengan persetujuan
  atasan, karena barang itu tidak boleh dijual.
- Penerimaan barang ber-lot **wajib** mengisi nomor lot. Tanggal kedaluwarsa diisi bila ada —
  tanpa tanggal, barang itu tidak akan pernah didahulukan FEFO.

Aturan yang dipegang:

- **Default FEFO** dan jangan diganti untuk barang berumur simpan (obat, makanan, bahan kimia).
- **FIFO** cocok untuk barang tanpa kedaluwarsa yang stoknya menumpuk.
- **LIFO** hanya untuk kasus khusus (mis. barang yang ditumpuk dan yang teratas paling mudah
  diambil). Untuk barang bernilai tinggi, LIFO memperbesar risiko stok tua tertinggal.
- Mengubah strategi **tidak** mengubah qty maupun nilai persediaan — hanya urutan pengambilan.
- Setelah mengganti strategi, periksa satu pesanan nyata: buka **Pesanan** → alokasikan → lihat
  bin yang dipilih pada kolom picks. Kalau bin-nya tidak sesuai harapan, periksa `received_at`
  slot tersebut (stok yang pernah kosong lalu terisi lagi akan dianggap baru).

## C1. Transfer antar gudang

**Di mana:** `/desk` → **Transfer & retur** → tab *Transfer*

1. Buat transfer: gudang asal, gudang tujuan, barang + qty + bin asal.
2. **Kirim** → stok pindah ke bin transit gudang tujuan (status `IN_PROGRESS`).
3. **Terima** di gudang tujuan → pilih bin tujuan → status `CLOSED`.
4. Aturan: selama perjalanan stok **tetap tercatat** (di bin transit), tidak pernah "hilang di jalan". Pembatalan hanya boleh saat status `DRAFT`.

## C2. Retur pelanggan (RMA)

1. Buat retur: pelanggan, barang, qty, **kondisi** barang (`GOOD` / `HOLD` / `QUARANTINE` / `DAMAGED` / `SCRAP`).
2. Barang berseri wajib menyebut nomor seri (1 unit per baris).
3. Terima retur → tentukan bin tujuan (kecuali `SCRAP`).
4. `GOOD` kembali bisa dijual; `HOLD`/`QUARANTINE` tidak bisa dialokasikan sampai dilepas QC; `SCRAP` tidak menambah stok.

## C3. Karantina dan pemusnahan

**Di mana:** `/desk` → **Karantina & QC**

- **Lepas ke stok** → barang kembali `GOOD` dan bisa dijual.
- **Musnahkan** → stok berkurang, seri menjadi `SCRAPPED`, dan **nilainya tercatat sebagai kerugian**.

Keduanya butuh izin `inventory.adjust.approve` — operator tidak bisa melakukannya sendiri.

## C4. Tinjauan nilai persediaan (bulanan)

**Di mana:** `/desk` → **Nilai persediaan**

1. Catat total nilai, jumlah SKU, dan **SKU tanpa harga** — yang terakhir harus nol; kalau tidak, lengkapi harga standar.
2. Buka **Kartu stok** barang bernilai besar untuk memastikan pergerakan masuk akal.
3. Bandingkan **kerugian 30 hari** dengan bulan lalu; bila naik tajam, cari penyebabnya (selisih hitung, rusak, pencurian).
4. Laporkan ke pemilik: total nilai, kerugian, dan barang bernilai tertinggi.

## C5. Tinjauan akses (bulanan)

1. **Akses & peran** → periksa daftar pengguna: siapa yang sudah tidak bertugas?
2. **Nonaktifkan** akun yang tidak dipakai (jangan dihapus — riwayat harus tetap terbaca).
3. **Sesi & perangkat** → cabut sesi yang tidak dikenal.
4. Periksa matriks izin: pastikan operator tidak punya izin persetujuan.

---


## C6. Menangani notifikasi (setiap hari, supervisor)

Lonceng di bilah atas menunjukkan jumlah yang belum dibaca. Tiga jenis dan tindakannya:

| Jenis | Arti | Tindakan |
|---|---|---|
| **Persetujuan** (`APPROVAL_PENDING`) | ada penyesuaian stok menunggu | buka **Persetujuan**, periksa alasan & selisih, setujui atau tolak. Jangan biarkan menggantung |
| **Persetujuan terlambat** (`APPROVAL_AGING`, merah) | sudah > 24 jam menunggu | setujui/tolak hari itu juga; kalau data tidak jelas, tolak dengan alasan agar pengaju memperbaiki |
| **Stok menipis** (`LOW_STOCK`) | qty ≤ titik pesan ulang | buat pesanan pembelian ke pemasok, atau jalankan **Isi ulang** bila stok ada di zona storage |

Aturan pemakaiannya:

1. **Tandai dibaca hanya setelah ditindaklanjuti**, bukan untuk menghilangkan angka. Badge adalah daftar kerja.
2. Stok menipis dikirim **sekali per hari per barang** — kalau masih menipis besok, akan muncul lagi. Itu memang tujuannya.
3. Notifikasi muncul juga di Telegram (ringkasan), tetapi **tindak lanjut tetap di dashboard** — Telegram hanya pemberitahu.
4. Kalau lonceng ramai terus untuk barang yang sama, perbaiki **titik pesan ulang** barang itu (Master data → barang), jangan matikan notifikasinya.

# BAGIAN D — KEJADIAN KHUSUS

## D1. HP operator hilang atau dicuri

**Siapa:** admin · **batas waktu 1 jam**

1. `/desk` → **Sesi & perangkat** → pilih pengguna → **Cabut semua sesi pengguna ini**.
2. Nonaktifkan akun bila HP memang tidak kembali.
3. Ganti password pengguna.
4. Catat kejadian (waktu, perangkat, tindakan) — pencabutan otomatis masuk audit.

## D2. Barang tidak ditemukan di bin

1. Jangan langsung menyesuaikan stok.
2. Cari di bin sekitar (salah taruh paling sering terjadi), cek riwayat lewat **Kartu stok**.
3. Bila tetap tidak ada: buat **hitung fisik** untuk bin tersebut, lalu penyesuaian dengan alasan `TIDAK_DITEMUKAN` — disetujui orang lain.
4. Bila pola berulang di satu orang/zona, laporkan sebagai dugaan kehilangan.

## D3. Dashboard/API tidak bisa dibuka

| Gejala | Cek | Tindakan |
|---|---|---|
| Halaman tidak terbuka sama sekali | `curl http://127.0.0.1:8080/health` tidak menjawab | nyalakan API: `node scripts/api-autostart.js` |
| Health menjawab `db: down` | port `55432` | nyalakan DB: `node scripts/pg-autostart.js` |
| Halaman terbuka, data kosong | login/izin | pastikan peran pengguna, cek `site_id` |

Keduanya sudah terdaftar untuk autostart saat logon; kalau setelah restart laptop aplikasi tetap mati, periksa entri registry Run (`GudangOS-PostgreSQL`, `GudangOS-API`).

## D4. Salah input dokumen

- **Penerimaan** yang belum dikonfirmasi: perbaiki/batalkan dokumennya (stok belum berubah).
- **Penerimaan** yang sudah dikonfirmasi: jangan dihapus. Koreksi lewat **penyesuaian** dengan alasan yang jelas + persetujuan orang lain, atau **retur ke pemasok** (belum tersedia — catat manual).
- **Pesanan** yang salah: batalkan pesanan (`CANCEL`) — reservasi dilepas otomatis, stok yang sudah dipicking tetap harus diselesaikan/dikembalikan lewat penyesuaian.

## D5. Lupa password / akun tidak bisa login

1. **Pesan 429 "Terlalu banyak percobaan login"** → akun sedang dibatasi 15 menit karena 5 kali salah password.
   Tunggu 15 menit, atau admin **reset password** (langkah di bawah) — reset tidak menghapus penalti,
   jadi pastikan password baru diketik benar.
2. Admin: **Akses & peran** → pilih pengguna → **Reset pw**. Password baru harus diganti saat login.
3. Kalau pengguna mengaku tidak pernah salah memasukkan password, curigai percobaan dari orang lain:
   periksa **Jejak audit** dengan aksi `auth.login_failed` dan alamat IP-nya.

## D6. Perangkat offline

PWA tetap bisa dipakai: tugas yang diselesaikan masuk **antrean offline** dan terkirim otomatis saat jaringan kembali. Jangan menutup paksa aplikasi sebelum antrean kosong — periksa di layar **Saya** → *Antrean offline*.

---

# BAGIAN E — BACKUP DAN PEMULIHAN

## E1. Backup otomatis (sudah berjalan sendiri)

Sejak versi ini, backup berjalan **otomatis setiap hari** di dalam proses API:

- jam target `BACKUP_HOUR` (bawaan **02:00**), dijalankan penjadwal internal;
- hasilnya **diverifikasi** dengan membaca ulang isi dump (jumlah tabel berisi data);
- disimpan di `.local/backup/gudangos-YYYYMMDD-HHmm.dump`;
- retensi: **14 backup terakhir** + satu per **Senin** selama 60 hari;
- setiap hasil dicatat di tabel `backup_run` (berhasil/gagal, ukuran, pemicu).

**Cara memeriksa (30 detik, bagian dari rutin harian):**
buka `/desk` → **Jejak audit** → lihat KPI **Backup terakhir**:

| Status | Arti | Tindakan |
|---|---|---|
| `AMAN` | backup < 26 jam | tidak ada |
| `TERLAMBAT` | backup terakhir > 26 jam | jalankan **Backup sekarang**, lalu cek `.local/logs/api.log` |
| `BELUM_PERNAH` | belum ada backup sukses | jalankan **Backup sekarang** hari ini juga |

## E2. Backup manual (sebelum perubahan besar)

Wajib dijalankan sebelum: migrasi skema, import massal, penghapusan data uji, atau perubahan konfigurasi.

Cara cepat — dashboard: **Jejak audit** → **Backup sekarang**.

Cara terminal (dari folder proyek):

```bash
node scripts/backup.js            # dump + verifikasi isi + retensi
node scripts/backup.js --verify   # sekaligus uji restore ke database sementara
```

Hasil uji nyata: **268 KB, 57 tabel berisi data, 0,7 detik**; dengan `--verify` restore terbukti
sama (284 baris ledger) dalam 2,8 detik.

## E3. Uji restore (wajib sebulan sekali)

```bash
node scripts/backup.js --verify
```

Perintah itu membuat database sementara, me-restore dump ke sana, membandingkan jumlah baris
`stock_ledger` dengan produksi, lalu menghapus database sementara. Sukses = angka sama.

Aturan penyimpanan: **satu salinan wajib di luar laptop** (flashdisk/drive kantor), minimal
seminggu sekali. Backup yang hanya ada di mesin yang sama bukan backup.

## E4. Kalau API mati (dashboard tidak bisa dibuka)

1. Cek: `curl http://127.0.0.1:8080/health`.
2. Tunggu maksimal **5 menit** — `watchdog` memeriksa tiap 5 menit dan menyalakan ulang otomatis
   (lihat `.local/logs/watchdog.log`).
3. Kalau masih mati, nyalakan manual: `node scripts/api-autostart.js`.
4. Kalau database juga mati (`db: down`): `node scripts/pg-autostart.js`.
5. Setelah hidup, jalankan backup manual (E2) dan periksa `Jejak audit` untuk melihat aktivitas
   terakhir sebelum mati.

> Alarm: isi `TELEGRAM_BOT_TOKEN` + `ALERT_CHAT_ID` di `apps/api/.env` agar kejadian ini dikirim
> ke HP. Tanpa itu, kejadian tetap tercatat di log dan dashboard, tetapi tidak ada yang diberi tahu.

## E5. Membaca jejak audit (rutin mingguan)

**Siapa:** supervisor/admin · **Di mana:** `/desk` → **Jejak audit**

1. Pilih rentang **7 hari**, lalu periksa aksi yang sensitif:
   `task.short_pick`, `shipment.partial`, `adjustment.approve`, `quarantine.scrap`,
   `user.role_change`, `session.revoke`.
2. Gunakan kolom **Cari** untuk nama orang atau nomor dokumen tertentu.
3. Untuk temuan, klik **Ekspor CSV** dan lampirkan ke berita acara — jangan mengandalkan screenshot.
4. Pola yang perlu diwaspadai: short pick berulang oleh orang yang sama, penyesuaian negatif
   berulang di bin yang sama, atau approval oleh orang yang juga mengajukan.

# LAMPIRAN 1 — Pesan kesalahan dan artinya

| Kode | Arti | Tindakan |
|---|---|---|
| `scan_required` | ada langkah scan yang belum dilakukan | scan sesuai pesan (dock/barang/seri/bin) |
| `wrong_location` | bin/dock yang dipindai bukan yang seharusnya | pindah ke lokasi benar; jangan paksa |
| `wrong_destination` | bin tujuan putaway salah | scan bin yang disebut aplikasi |
| `wrong_item` | barang yang dipindai bukan barang tugas | ambil barang yang benar |
| `wrong_serial` | nomor seri tidak cocok | cocokkan fisik seri dengan dokumen |
| `serial_partial` | unit berseri tidak bisa diambil sebagian | satu seri = satu unit |
| `short_reason_required` | jumlah diambil kurang tapi alasan kosong | isi alasan |
| `invalid_qty` | jumlah di luar batas tugas | periksa angka |
| `insufficient_stock` | stok di bin tidak cukup | cek bin lain / hitung ulang |
| `not_picked` | belum ada barang dipicking | selesaikan picking dulu |
| `incomplete_pick` | pengiriman kurang dan tidak memakai kirim sebagian | klik **Kirim sebagian** atau lengkapi picking |
| `invalid_state` | dokumen sudah dalam status yang tidak mengizinkan aksi | muat ulang halaman, cek status |
| `session_revoked` / `session_expired` | sesi dicabut / kedaluwarsa (8 jam) | login ulang |
| `site_forbidden` | mencoba mengakses gudang di luar lingkup | minta admin memperluas lingkup |
| `same_user_approval` | menyetujui pengajuan sendiri | minta orang lain menyetujui |
| `no_storage_zone` | gudang belum punya zona penyimpanan | lengkapi zona & bin (A1) |

---

# LAMPIRAN 2 — Perintah darurat

```bash
cd C:\IndustrialProgrammer\gudangos

node scripts/pg-autostart.js            # nyalakan database (tanpa jendela)
node scripts/api-autostart.js           # nyalakan API
node scripts/api-autostart.js --restart # restart API setelah ubah kode
node scripts/api-autostart.js --stop    # matikan API
curl http://127.0.0.1:8080/health       # cek status: harus {"status":"ok","db":"up"}

node scripts/check-api-contract.mjs     # pastikan kontrak API masih sinkron

# jalankan pemindaian notifikasi sekarang (juga tersedia sebagai tombol di dashboard)
curl -X POST -H "authorization: Bearer <token-admin>" http://127.0.0.1:8080/api/v1/notifications/scan
```

Membuka database dengan tampilan (untuk investigasi):

```
klik dua kali: buka-database.cmd
klik dua kali: bukti-rbac.cmd          # bukti izin dibaca dari database
```

---

# LAMPIRAN 3 — Checklist harian (cetak dan tempel)

```
Tanggal: ____________   Shift: ______   Supervisor: ____________________

PEMBUKAAN
[ ] Dashboard terbuka, /health "ok"
[ ] Tidak ada tugas menggantung dari kemarin  (jumlah: ____)
[ ] Tidak ada persetujuan menunggu           (jumlah: ____)
[ ] Lot mendekati kedaluwarsa diperiksa
[ ] Stok di bawah minimum diperiksa

SELAMA SHIFT
[ ] Semua penerimaan dikonfirmasi dengan scan
[ ] Semua tugas putaway/picking ditutup
[ ] Barang rusak dipindah ke karantina
[ ] Selisih ditemukan → dokumen hitung dibuat

PENUTUPAN
[ ] Tugas terbuka: ____ (alasan bila ada)
[ ] Penyesuaian pending: ____ (alasan bila ada)
[ ] Kejadian penting dicatat:
    ______________________________________________________________
[ ] Backup dijalankan (bila ada perubahan besar): [ ]

Tanda tangan: ____________________
```

---

*Dokumen ini bagian dari repo GudangOS. Perubahan prosedur harus disertai perubahan versi dokumen dan dicatat di riwayat git.*
