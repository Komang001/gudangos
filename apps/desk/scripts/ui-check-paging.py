#!/usr/bin/env python
"""
Verifikasi pencarian & pagination bekerja pada halaman yang datanya bisa panjang.

Yang diuji di browser sungguhan:
  1. kotak cari ada dan benar-benar menyaring (kata yang tidak ada -> tabel kosong),
     lalu bersih -> baris kembali;
  2. pager menampilkan rentang "a–b dari N";
  3. tombol "Berikutnya" memuat baris yang berbeda (bukan halaman yang sama).

Halaman dipilih karena datanya melebihi satu halaman pada data demo:
Stok (28 SKU), Nilai persediaan (27 SKU), Sesi (ratusan), Master data (28 SKU), Jejak audit.
"""
import os
import re
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/paging")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []

HALAMAN = ["Stok & lokasi", "Nilai persediaan", "Sesi & perangkat", "Master data", "Jejak audit"]


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


def login(pg):
    pg.goto(f"{ROOT}/desk/", wait_until="domcontentloaded", timeout=30000)
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_selector("nav.nav", timeout=40000)
    pg.wait_for_function("() => document.querySelectorAll('.nav__item').length >= 14", timeout=25000)


def tunggu_data(pg):
    pg.wait_for_function(
        """() => ![...document.querySelectorAll('.content *')]
                   .some(el => el.children.length === 0 && /^Memuat/i.test((el.textContent || '').trim()))""",
        timeout=30000,
    )
    pg.wait_for_timeout(500)


def baris_tabel(pg):
    """Teks baris pertama tabel data (tanpa header)."""
    return pg.evaluate(
        """() => {
            const t = document.querySelector('.content table.table');
            if (!t) return null;
            const tr = t.querySelector('tbody tr');
            return tr ? tr.innerText.replace(/\\s+/g, ' ').trim().slice(0, 80) : null;
        }"""
    )


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        konsol: list[str] = []
        page.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)
        login(page)

        for nama in HALAMAN:
            print(f"\n── {nama}")
            try:
                page.get_by_role("button", name=nama, exact=False).first.click()
            except Exception as e:
                must(False, f"{nama}: menu bisa dibuka", str(e)[:80])
                continue
            tunggu_data(page)

            kotak = page.locator('input[type="search"]').first
            must(kotak.count() > 0, f"{nama}: ada kotak pencarian")
            if kotak.count() == 0:
                continue

            sebelum = baris_tabel(page)

            # 1. cari kata yang pasti tidak ada -> tabel kosong
            kotak.fill("zzzxq")
            page.wait_for_timeout(1400)
            kosong = baris_tabel(page)
            must(
                kosong is None or "tidak" in (kosong or "").lower() or "belum" in (kosong or "").lower(),
                f"{nama}: pencarian menyaring sampai kosong",
                kosong,
            )

            # 2. bersihkan -> data kembali
            kotak.fill("")
            page.wait_for_timeout(1400)
            sesudah = baris_tabel(page)
            # Jejak audit terus bertambah selama pengujian (setiap aksi menulis log),
            # jadi baris pertama boleh berbeda — yang penting data kembali muncul.
            if nama == "Jejak audit":
                must(sesudah is not None, f"{nama}: data kembali setelah pencarian dibersihkan")
            else:
                must(sesudah is not None and sesudah == sebelum, f"{nama}: data kembali setelah pencarian dibersihkan")

            # 3. pager & halaman berikutnya
            pager = page.locator(".pager").first
            if pager.count() == 0:
                print("  (lewat) tidak ada pager — data muat satu halaman")
                continue
            teks = pager.inner_text().replace("\n", " ")
            must(bool(re.search(r"\d+–\d+ dari \d+", teks)), f"{nama}: pager menampilkan rentang & total", teks[:70])

            berikut = pager.get_by_role("button", name="Berikutnya")
            if berikut.is_disabled():
                print("  (lewat) hanya satu halaman")
                continue
            baris_hal1 = baris_tabel(page)
            berikut.click()
            page.wait_for_timeout(1500)
            baris_hal2 = baris_tabel(page)
            must(baris_hal2 is not None and baris_hal2 != baris_hal1, f"{nama}: halaman berikutnya memuat baris berbeda")

        page.screenshot(path=str(OUT / "paging.png"))
        must(not konsol, "tanpa error konsol selama uji", konsol[:2])
        browser.close()

    print()
    if errors:
        print(f"GAGAL: {len(errors)} pemeriksaan")
        sys.exit(1)
    print("semua pemeriksaan lulus")


if __name__ == "__main__":
    main()
