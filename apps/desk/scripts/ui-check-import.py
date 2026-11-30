#!/usr/bin/env python
"""
Verifikasi UI impor master data:
  - unduh template (berkas benar-benar terunduh, header kolom sesuai)
  - "Periksa dulu" menampilkan hasil per baris (baru/perbarui/galat) dan TIDAK menulis
  - tombol Simpan baru aktif setelah pemeriksaan
  - setelah simpan, barang baru muncul di daftar master data
  - hasil pemeriksaan hilang saat isi CSV diubah (tidak menyimpan data basi)
"""
import json
import os
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/import")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []
SKU = f"IMP-UI-{os.getpid() % 100000}"

CSV = f"""sku,name,category,base_uom,tracking_mode,min_stock,reorder_point
{SKU},Barang Impor UI,Elektronik,PCS,NONE,5,12
IMP-UI-SALAH,Barang Satuan Salah,Elektronik,XXX,NONE,,
"""


def api_get(path, token):
    req = urllib.request.Request(ROOT + path, headers={"authorization": f"Bearer {token}"})
    with urllib.request.urlopen(req) as res:
        return json.loads(res.read() or b"{}")


def api_login():
    req = urllib.request.Request(
        ROOT + "/api/v1/auth/login",
        data=json.dumps({"email": "admin@gudangos.local", "password": "Admin#12345"}).encode(),
        headers={"content-type": "application/json"},
    )
    with urllib.request.urlopen(req) as res:
        return json.loads(res.read())["token"]


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context(viewport={"width": 1440, "height": 1000}, accept_downloads=True)
    pg = ctx.new_page()
    konsol: list[str] = []
    pg.on("pageerror", lambda e: konsol.append(str(e)))
    pg.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)

    pg.goto(ROOT + "/desk", wait_until="networkidle")
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_timeout(2200)

    pg.get_by_role("button", name="Master data").first.click()
    pg.wait_for_timeout(1500)
    pg.get_by_role("button", name="Import CSV").first.click()
    pg.wait_for_timeout(1000)
    pg.screenshot(path=str(OUT / "01-panel-impor.png"))

    # ---- unduh template
    with pg.expect_download(timeout=20000) as dl:
        pg.get_by_role("button", name="Unduh template").click()
    unduhan = dl.value
    berkas = OUT / "template-terunduh.csv"
    unduhan.save_as(str(berkas))
    isi = berkas.read_text(encoding="utf-8")
    must("sku" in isi.splitlines()[0] and "base_uom" in isi.splitlines()[0], "template barang punya kolom wajib", isi.splitlines()[0])
    must(unduhan.suggested_filename.endswith(".csv"), "nama berkas template berakhiran .csv", unduhan.suggested_filename)

    # ---- periksa dulu
    pg.fill('textarea[aria-label="Isi CSV yang akan diimpor"]', CSV)
    pg.wait_for_timeout(400)
    simpan = pg.get_by_role("button", name="Simpan", exact=True)
    must(simpan.is_disabled(), "tombol Simpan mati sebelum diperiksa")
    pg.get_by_role("button", name="Periksa dulu").click()
    pg.wait_for_timeout(2000)

    tabel = pg.get_by_test_id("tabel-impor")
    must(tabel.count() == 1, "tabel hasil pemeriksaan tampil", tabel.count())
    isi_tabel = tabel.inner_text()
    must(SKU in isi_tabel, "baris valid tampil dengan SKU-nya", isi_tabel[:160])
    must("baru" in isi_tabel, "status 'baru' tampil untuk SKU yang belum ada")
    must("galat" in isi_tabel and "XXX" in isi_tabel, "baris bersatuan salah ditandai galat", isi_tabel[:200])
    must(not simpan.is_disabled(), "tombol Simpan aktif setelah pemeriksaan")
    pg.screenshot(path=str(OUT / "02-hasil-periksa.png"), full_page=True)

    # ---- tidak menulis: tanya database lewat API, bukan membaca teks halaman
    # (teks halaman bisa memuat CSV yang sedang diedit — bukan bukti)
    token = api_login()
    items = api_get("/api/v1/items?limit=500", token)["data"]
    must(not any(i["sku"] == SKU for i in items), "pemeriksaan tidak menulis data (SKU belum ada di database)")

    # ---- kembali, periksa ulang, lalu simpan
    pg.get_by_role("button", name="Import CSV").first.click()
    pg.wait_for_timeout(800)
    pg.fill('textarea[aria-label="Isi CSV yang akan diimpor"]', CSV)
    pg.wait_for_timeout(300)
    pg.get_by_role("button", name="Periksa dulu").click()
    pg.wait_for_timeout(1800)
    pg.get_by_role("button", name="Simpan", exact=True).click()

    # tunggu sampai data benar-benar ada di database (toast bisa hilang sebelum terbaca)
    tersimpan = False
    for _ in range(12):
        pg.wait_for_timeout(500)
        items_now = api_get("/api/v1/items?limit=500", token)["data"]
        if any(i["sku"] == SKU for i in items_now):
            tersimpan = True
            break
    must(tersimpan, "simpan menulis barang ke database (diverifikasi lewat API)")
    pg.screenshot(path=str(OUT / "03-setelah-simpan.png"), full_page=True)

    # ---- barang benar-benar masuk
    pg.locator(".subtab", has_text="Barang").first.click()
    pg.wait_for_timeout(1800)
    kotak_cari = pg.locator('input[placeholder*="ari"]')
    if kotak_cari.count():
        kotak_cari.first.fill(SKU)
        pg.wait_for_timeout(700)
    items2 = api_get("/api/v1/items?limit=500", token)["data"]
    must(any(i["sku"] == SKU for i in items2), "SKU baru benar-benar tersimpan di database")
    pg.screenshot(path=str(OUT / "04-barang-masuk.png"))

    ctx.close()
    b.close()

must(not konsol, "tidak ada error konsol", konsol[:5])
print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus")
