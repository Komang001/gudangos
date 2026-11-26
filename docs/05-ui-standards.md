# GudangOS — Standar UI & UX

> **Sumber kebenaran.** Semua halaman dan komponen baru wajib mengikuti dokumen ini.
> Kalau sebuah halaman perlu menyimpang, ubah dokumen ini dulu — beserta alasannya — baru kodenya.
> Tujuannya bukan kerapian semata: operator gudang berpindah aplikasi di tengah shift, dan
> supervisor memakai layar yang sama 8 jam sehari. Ketidakkonsistenan kecil menjadi salah klik
> saat orang sedang tergesa.

Berlaku untuk dua antarmuka:

| Antarmuka | Pengguna | Perangkat | Berkas gaya |
|---|---|---|---|
| Dashboard (`/desk`) | supervisor, admin | desktop 1280–1920 px | `apps/desk/src/styles.css` |
| PWA (`/`) | operator | ponsel 360–430 px, sarung tangan | `apps/web/src/styles.css` |

Keduanya memakai **kosakata token yang sama** (`--panel`, `--pos`, `--neg`, `--warn`, `--info`),
walau nilai radius dan kepadatannya berbeda.

---

## 1. Prinsip

1. **Satu tugas per layar.** Halaman menjawab satu pertanyaan ("apa yang harus saya kerjakan?"), bukan menampilkan semua yang bisa dilakukan.
2. **Angka harus terbaca tanpa mengklik.** Qty, nilai, sisa, dan status tampil di tabel — bukan disembunyikan di detail.
3. **Aksi merusak harus mahal.** Membatalkan, menolak, menghapus, atau menyesuaikan stok selalu butuh konfirmasi atau alasan tertulis.
4. **Pesan untuk manusia, kode untuk mesin.** Setiap penolakan menyebut apa yang salah, kenapa, dan apa langkah berikutnya — plus `code` untuk ditelusuri.
5. **Warna hanya untuk arti.** Hijau/merah/kuning tidak dipakai sebagai hiasan; kalau tidak ada artinya, pakai netral.

---

## 2. Kerangka (app shell)

| Bagian | Nilai | Aturan |
|---|---|---|
| Sidebar | `--sidebar-w` = **248 px**, `sticky top 0`, tinggi `100vh` | tidak boleh ikut tergulir; menu aktif memakai `--accent-deep` |
| Topbar | padding `20px 24px`, judul `--fs-lg` (21 px) | aksi utama di kanan; lonceng notifikasi selalu di paling kanan |
| Isi | grid 2–4 kolom, jarak `--sp-4` | satu `card` = satu topik |
| Footer | **tidak** `fixed` | mengikuti alur, bukan menutupi tabel |
| Breakpoint | **1100 px** | grid 4 → 2 kolom, grid 2 → 1 kolom |

Sidebar yang tergulir bersama isi adalah kesalahan paling sering: menu menghilang tepat saat
operator butuh berpindah halaman.

---

## 3. Skala jarak dan tipe

Jangan menulis `padding: 9px` atau `font-size: 12.5px`. Pakai skala:

| Token | Nilai | Dipakai untuk |
|---|---|---|
| `--sp-1` | 4 px | jarak di dalam badge, ikon–teks |
| `--sp-2` | 8 px | padding sel tabel, jarak antar tombol |
| `--sp-3` | 12 px | padding kartu bagian dalam, jarak field |
| `--sp-4` | 16 px | jarak antar kartu |
| `--sp-5` | 24 px | padding halaman |
| `--sp-6` | 32 px | pemisah bagian besar |

| Token | Nilai | Dipakai untuk |
|---|---|---|
| `--fs-xs` | 11 px | badge status, label kolom, kode |
| `--fs-sm` | 12 px | teks bantu, keterangan KPI |
| `--fs-md` | 13 px | isi tabel, tombol |
| `--fs-body` | 14 px | teks isi |
| `--fs-lg` | 21 px | judul halaman |
| `--fs-xl` | 26 px | angka KPI |

Radius: `--r-sm` 8, `--r-md` 10, `--radius` 12, `--r-lg` 14, `--r-pill` untuk badge bulat.

---

## 4. Warna dan artinya

| Token | Arti | Contoh pemakaian |
|---|---|---|
| `--pos` / `--pos-soft` | selesai, aman, sesuai | status `CLOSED`, ABC-A, selisih nol |
| `--warn` / `--warn-soft` | butuh perhatian, belum selesai | `IN_PROGRESS`, `PARTIAL`, stok menipis |
| `--neg` / `--neg-soft` | gagal, hilang, ditolak | `CANCELLED`, selisih minus, kerugian |
| `--info` / `--info-soft` | informasi netral bergerak | `OPEN`, penerimaan, putaway |
| `--neutral-soft` / `--neutral-ink` | tanpa arti khusus | label netral, `DRAFT` |
| `--accent` | aksi utama, penanda merek | tombol primer, menu aktif, fokus |
| `--muted` | teks penjelas | keterangan, kolom sekunder |

**Dilarang** membuat warna status baru di dalam komponen. Kalau butuh arti baru, tambahkan token
di `:root` dan catat di tabel ini.

---

## 5. Tabel (komponen paling sering)

- **Kepadatan**: normal `--sp-2` (8/10 px); `--table--compact` 6/9 px untuk layar padat.
- **Angka rata kanan** dengan `font-variant-numeric: tabular-nums` (kelas `.num`). Kolom angka yang rata kiri membuat orang salah baca besaran.
- **Header menempel** (`position: sticky; top: 0`) — tabel panjang tetap punya judul kolom saat halaman digulir.
- **Satu baris satu entitas.** Jangan menggabungkan dua barang dalam satu baris.
- **Status sebagai badge**, bukan teks biasa — supaya bisa dipindai mata, bukan dibaca.
- **Keadaan kosong wajib ditulis**: "Belum ada pesanan untuk gudang ini", bukan tabel kosong tanpa keterangan.
- **Baris yang bisa diklik** memakai `.table--hover` (kursor + `--hover`) agar terasa bisa ditekan.
- **Kolom aksi paling kanan**, maksimal 2 tombol; sisanya masuk menu atau halaman detail.

---

## 6. Umpan balik

| Kejadian | Bentuk | Aturan |
|---|---|---|
| Aksi berhasil | toast `--ok` kanan bawah, ±3 detik | kalimat pendek + akibatnya ("Dikirim 4 dari 6 — sisa menjadi backorder") |
| Aksi gagal | toast `--err` atau kotak galat di kartu | sebut `code` dan langkah perbaikan |
| Memuat | teks "Memuat…" pada area yang bersangkutan | jangan mengosongkan seluruh halaman |
| Kondisi halaman | `.note` (kuning) / `.note--ok` (hijau) | hanya untuk hal yang berlaku sepanjang halaman |
| Aksi merusak | konfirmasi tertulis / isi alasan | wajib untuk batal, tolak, sesuaikan stok, cabut sesi |

Aturan pesan galat (tiga bagian, satu baris bila mungkin):

> "Bin yang dipindai bukan tujuan tugas ini (`wrong_destination`). Periksa label rak, lalu pindai ulang."

Dilarang: menampilkan stack trace, nama tabel, atau pesan pustaka (`ZodError`, `duplicate key`)
ke layar pengguna. Itu untuk log.

---

## 7. Formulir

- Label **di atas** field, teks bantu di bawahnya dengan `--fs-sm` dan `--muted`.
- Urutan mengikuti alur kerja fisik: gudang → lokasi → barang → jumlah.
- Tombol utama di kanan bawah; "Batal" sebagai `--ghost` di kirinya.
- Selama mengirim: tombol `disabled` + teks berubah ("Menyimpan…"), bukan tombol yang bisa ditekan dua kali.
- Validasi tampil di dekat field yang salah, bukan hanya toast global.
- Angka qty memakai `inputmode="decimal"`/`numeric` agar papan ketik ponsel benar.

---

## 8. PWA operator (khusus)

- Sasaran sentuh **minimal 44 px**; tombol utama selebar layar.
- Alur **scan-first**: bin → barang → seri. Kolom teks selalu di atas tombol.
- Kamera hanya aktif saat dibutuhkan; ada tombol tutup.
- **Status jaringan selalu terlihat**: "Mode offline — 3 tugas menunggu dikirim".
- Antrean offline tidak boleh menghilangkan data; kirim ulang harus idempoten (`client_txn_id`).
- Konfirmasi berhasil memakai **getaran + warna + teks**, karena layar sering dilihat sambil berjalan.

---

## 9. Checklist sebelum menambah halaman

1. Semua warna dari token? (`grep '#[0-9a-f]\{3,6\}'` tidak menemukan apa pun di luar `:root`)
2. Semua ukuran teks dari skala `--fs-*`?
3. Tabel: header sticky, kolom angka rata kanan, ada keadaan kosong?
4. Aksi merusak punya konfirmasi/alasan?
5. Pesan galat menyebut sebab + langkah, dan menyertakan `code`?
6. Ada jalur untuk pengguna dengan izin terbatas (tombol tersembunyi **dan** server menolak)?
7. Uji di 1280 px dan 430 px?

---

## 10. Yang dilarang

- Menulis nilai warna langsung di komponen (`.tsx` inline style) — kecuali warna dinamis dari data (mis. grafik).
- `!important` untuk menimpa token.
- `fixed` untuk footer atau tombol yang menutupi tabel.
- Menambah `font-size` baru di luar skala hanya karena "kelihatan lebih pas".
- Menampilkan pesan galat mentah dari server/pustaka ke pengguna.
- Menyembunyikan tombol sebagai satu-satunya kontrol izin — server tetap wajib menolak.

---

*Terakhir diperbarui bersama perubahan token di `apps/desk/src/styles.css` dan `apps/web/src/styles.css`.
Kalau token berubah, dokumen ini ikut berubah dalam commit yang sama.*

---

## 11. Grafik

Grafik dipakai hanya untuk menjawab pertanyaan tren — bukan menggantikan angka. Kalau sebuah
angka penting untuk keputusan, angka itu **juga** harus tertulis sebagai teks.

Aturan:

1. **Tanpa pustaka grafik.** Batang CSS (`div`) atau SVG sebaris. Menambah dependensi grafik
   (±100 kB) untuk dua grafik tidak sepadan. Ukuran bundel dashboard dijaga di bawah 300 kB.
2. **Warna dari token saja**: batang "masuk" `--info`, "keluar" `--accent`, tingkat kegentingan
   `--pos` → `--info` → `--warn` → `--neg`. Tidak ada hex langsung di komponen.
3. **Nilai nol tidak digambar.** Batang setinggi 2 px untuk nilai 0 terbaca sebagai "ada sedikit",
   dan itu menyesatkan. Hari kosong cukup ditandai garis nol + keterangan.
4. **Setiap batang punya `title`** berisi tanggal dan angka, supaya angka pasti bisa dibaca
   tanpa menebak dari tinggi.
5. **Setiap grafik punya `aria-label`** yang merangkum total; elemen sumbu diberi `aria-hidden`.
6. **Sumbu menyebut satuan** dan skalanya ("0 – 1.036 unit/hari"), bukan hanya garis tanpa angka.
7. **Keadaan kosong ditulis**: "Tidak ada penyesuaian yang menunggu persetujuan", bukan kotak kosong.
8. **Ember tetap lengkap** walau nol (mis. empat ember umur persetujuan) agar tinggi batang bisa
   dibandingkan antar waktu tanpa bentuk grafik berubah.
9. Tinggi plot 190 px (150 px di bawah 1100 px). Jangan membuat grafik lebih tinggi dari
   satu layar laptop — supervisor harus bisa melihat KPI dan grafik tanpa menggulir jauh.

Komponen yang ada: `ThroughputChart`, `ApprovalAgingChart`, `TypeComposition`
(`apps/desk/src/Charts.tsx`), diuji oleh `apps/desk/scripts/ui-check-charts.py`.

---

## 12. Command palette (Ctrl+K)

Palette menjawab satu masalah: pengguna hafal **kode**, tetapi tidak hafal **letak menunya**.
Satu kotak, dua hasil: lompat ke halaman, atau cari kode lalu dibawa ke halaman yang tepat
dengan saringan sudah terisi.

Aturan:

1. **Selalu bisa dipakai tanpa mouse**: `Ctrl+K`/`Cmd+K` membuka, `↑` `↓` memilih, `Enter` membuka,
   `Esc` menutup. Klik juga harus bekerja — tetapi bukan satu-satunya jalan.
2. **Fokus langsung ke kotak input** saat dibuka; jangan biarkan pengguna mencari kotak itu.
3. **Hasil dikelompokkan dan dibatasi** (maksimal 5 per jenis). Daftar tanpa ujung lebih lambat
   daripada mengetik lebih spesifik.
4. **Pencarian ditunda** ±180 ms agar tidak menembak server tiap ketukan.
5. **Hasil mengikuti izin**, dan penyaringan itu dilakukan **server** — bukan disembunyikan di UI.
6. **Tanpa hasil jujur**: tampilkan `tidak ada yang cocok dengan "…"`, bukan kotak kosong.
7. **Nomor dokumen persis di posisi pertama**, supaya menempelkan nomor pesanan langsung membuka
   dokumen itu, bukan lima pesanan lain yang kebetulan berawalan sama.
8. **Halaman tetap bisa dicari walau server tidak menjawab** — daftar halaman disaring di klien.
9. Setelah memilih hasil, **halaman tujuan wajib menyorot hasilnya** (saringan terisi), bukan
   sekadar berpindah halaman.

---

## 13. Tema gelap

Tema gelap bukan hiasan: shift malam di gudang gelap, dan layar putih menyilaukan operator.
Karena semua warna sudah berupa token, tema **hanya menukar nilai token** — tidak ada komponen
yang boleh tahu tema sedang apa.

Aturan:

1. **Satu blok `:root[data-tema='gelap']`** per aplikasi (`apps/desk`, `apps/web`). Tidak ada
   `@media (prefers-color-scheme)` yang menimpa komponen satu per satu.
2. **Terapkan sebelum React menggambar.** Skrip kecil di `index.html` membaca `localStorage`
   lalu menulis `data-tema` di `<html>`. Tanpa ini muncul kilatan putih (FOUC) di setiap muat ulang.
3. **Hormati sistem saat pertama dibuka** (`prefers-color-scheme`), lalu simpan pilihan pengguna.
4. **Kontras minimum**: teks utama vs panel **≥ 7:1**, teks sekunder **≥ 4,5:1**.
   Diukur di browser sungguhan (`ui-check-theme.py`), bukan diperkirakan dari palet.
5. **Kontrol formulir ikut diperiksa.** Kesalahan paling mudah terjadi di sini: `select`/`input`
   yang dulu ditulis `background: #fff` menjadi putih dengan teks terang. Semua kontrol wajib
   memakai `var(--panel)`.
6. **Warna status berubah nada, bukan arti**: hijau tetap berarti aman, merah tetap berarti gagal;
   hanya kecerahannya yang disesuaikan (`--pos-soft`/`--pos-ink`).
7. **Warna grafik** tetap dari token; batang "keluar" memakai `--accent-strong` agar tetap terbaca
   di atas panel gelap.
8. **Tema tidak boleh mengubah tata letak.** Kalau ada elemen bergeser saat tema diganti, itu bug.
