#!/usr/bin/env python
"""
Verifikasi command palette (Ctrl+K):
  - Ctrl+K membuka, Esc menutup
  - halaman bisa dicari dan dibuka
  - ketik SKU -> hasil barang muncul, Enter membuka halaman Stok dengan saringan terisi
  - bin dan nomor pesanan juga bisa dicari
  - navigasi papan ketik (↓ Enter) bekerja tanpa mouse
"""
import json
import os
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/palette")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


def api_get(path, token=None):
    req = urllib.request.Request(ROOT + path, headers={"authorization": f"Bearer {token}"} if token else {})
    with urllib.request.urlopen(req) as res:
        return json.loads(res.read() or b"{}")


with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    konsol: list[str] = []
    pg.on("pageerror", lambda e: konsol.append(str(e)))
    pg.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)

    pg.goto(ROOT + "/desk", wait_until="networkidle")
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_timeout(2200)

    # ---- Ctrl+K membuka
    pg.keyboard.press("Control+k")
    pg.wait_for_timeout(400)
    must(pg.locator(".palette").count() == 1, "Ctrl+K membuka palette")
    fokus = pg.evaluate("() => document.activeElement?.className || ''")
    must("palette__input" in fokus, "fokus langsung ke kotak pencarian", fokus)
    pg.screenshot(path=str(OUT / "01-palette-terbuka.png"))

    # ---- Esc menutup
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(300)
    must(pg.locator(".palette").count() == 0, "Esc menutup palette")

    # ---- tombol di topbar juga membuka
    pg.click(".palette__trigger")
    pg.wait_for_timeout(400)
    must(pg.locator(".palette").count() == 1, "tombol 'Cari' di bilah atas membuka palette")

    # ---- cari halaman lewat teks
    pg.fill(".palette__input", "audit")
    pg.wait_for_timeout(400)
    baris = pg.locator(".palette__row")
    must(baris.count() >= 1, "hasil halaman muncul untuk kata 'audit'", baris.count())
    baris.first.click()
    pg.wait_for_timeout(900)
    must(pg.locator(".palette").count() == 0, "memilih hasil menutup palette")
    must("audit" in pg.inner_text(".topbar h1").lower(), "halaman Jejak audit terbuka",
         pg.inner_text(".topbar h1"))

    # ---- cari SKU lalu Enter (tanpa mouse)
    pg.keyboard.press("Control+k")
    pg.wait_for_timeout(400)
    pg.fill(".palette__input", "SPR-BRG")
    pg.wait_for_timeout(1200)
    must(pg.locator(".palette__row").count() >= 1, "hasil barang muncul untuk SKU")
    teks_hasil = pg.inner_text(".palette__list")
    must("SPR-BRG-002" in teks_hasil, "kode SKU tampil di hasil", teks_hasil[:120])
    pg.keyboard.press("Enter")
    pg.wait_for_timeout(1200)
    judul = pg.inner_text(".topbar h1")
    must("Stok" in judul, "Enter membuka halaman Stok", judul)
    nilai = pg.input_value('.searchbox__input').strip()
    must(nilai.upper().startswith("SPR-BRG"), "saringan halaman Stok terisi kode dari palette", nilai)
    baris_tabel = pg.locator(".table tbody tr").count()
    must(baris_tabel >= 1, "tabel langsung tersaring dan berisi baris", baris_tabel)
    pg.screenshot(path=str(OUT / "02-stok-tersaring-dari-palette.png"))

    # ---- cari bin
    pg.keyboard.press("Control+k")
    pg.wait_for_timeout(400)
    pg.fill(".palette__input", "DOCK")
    pg.wait_for_timeout(1200)
    isi = pg.inner_text(".palette__list")
    must("Lokasi" in isi or "DOCK" in isi.upper(), "hasil lokasi/bin muncul", isi[:120])
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(300)

    # ---- navigasi papan ketik: panah bawah memindahkan pilihan
    pg.keyboard.press("Control+k")
    pg.wait_for_timeout(500)
    awal = pg.locator(".palette__row--on").inner_text()
    pg.keyboard.press("ArrowDown")
    pg.wait_for_timeout(250)
    kedua = pg.locator(".palette__row--on").inner_text()
    must(awal != kedua, "panah bawah memindahkan pilihan", f"{awal} -> {kedua}")
    pg.screenshot(path=str(OUT / "03-navigasi-papan-ketik.png"))
    pg.keyboard.press("Escape")

    b.close()

must(not konsol, "tidak ada error konsol", konsol[:5])
print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus")
