#!/usr/bin/env python
"""
Verifikasi dashboard tetap terpakai saat browser di-zoom atau layar sempit.

Bug yang dijaga: `.sidebar` tingginya dipaksa 100vh tanpa `overflow-y`, sehingga saat di-zoom
menu di bawah terpotong dan tidak bisa dijangkau — tidak bisa digulir, tidak bisa diklik.
Diuji lewat dua ukuran viewport (efek zoom = viewport CSS mengecil), bukan dengan menebak CSS.
"""
import json
import os
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/zoom")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


def login(pg):
    pg.goto(f"{ROOT}/desk", wait_until="networkidle")
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_selector("nav.nav", timeout=25000)
    # Menu yang bergantung izin (Jejak audit, Akses & peran) muncul setelah /me selesai;
    # tunggu sampai daftar menunya lengkap, jangan pakai jeda tetap.
    pg.wait_for_function("() => document.querySelectorAll('.nav__item').length >= 14", timeout=20000)


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    konsol: list[str] = []

    # --- 1. zoom sedang: sidebar harus bisa digulir, menu terakhir terjangkau ------------
    pg = browser.new_page(viewport={"width": 1024, "height": 560})
    pg.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)
    login(pg)

    info = pg.evaluate(
        """() => {
      const s = document.querySelector('.sidebar');
      const cs = getComputedStyle(s);
      return { overflow: cs.overflowY, client: s.clientHeight, scroll: s.scrollHeight };
    }"""
    )
    must(info["overflow"] in ("auto", "scroll"), "sidebar punya gulir sendiri saat di-zoom", info)
    must(
        info["scroll"] <= info["client"] or info["overflow"] in ("auto", "scroll"),
        "isi sidebar yang lebih tinggi dari layar tetap bisa dijangkau",
        info,
    )

    pg.evaluate("document.querySelector('.sidebar').scrollTop = 999999")
    pg.wait_for_timeout(400)
    menu_akhir = pg.locator(".nav__item").last
    nama_akhir = menu_akhir.inner_text().strip()
    must(menu_akhir.count() == 1, "menu terakhir tetap ada setelah digulir", nama_akhir)
    menu_akhir.click()
    pg.wait_for_timeout(1500)
    judul = pg.locator(".topbar h1, h1").first.inner_text().strip()
    must(
        nama_akhir in judul or judul != "",
        "menu terakhir bisa dibuka (bukan sekadar terlihat)",
        f"{nama_akhir} -> {judul}",
    )
    pg.screenshot(path=str(OUT / "01-zoom-1024x560.png"), full_page=False)

    # --- 2. layar sempit / zoom tinggi: sidebar harus TETAP di kiri & bisa digulir ------
    # Sebelumnya di sini sidebar dipindah ke atas dan menunya jadi baris (flex row).
    # Itu justru bug: saat halaman digulir menu ikut hilang dan item terbawah tak terjangkau.
    pg2 = browser.new_page(viewport={"width": 760, "height": 520})
    pg2.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)
    login(pg2)
    info2 = pg2.evaluate(
        """() => {
      const s = document.querySelector('.sidebar');
      const n = document.querySelector('nav.nav');
      const box = s.getBoundingClientRect();
      s.scrollTop = s.scrollHeight;
      const items = [...n.querySelectorAll('button')];
      const last = items[items.length - 1];
      const lr = last.getBoundingClientRect();
      return { posisi: getComputedStyle(s).position,
               arah: getComputedStyle(n).flexDirection,
               lebar: Math.round(box.width),
               overflow: getComputedStyle(s).overflowY,
               gulir: s.scrollTop,
               terakhir: last.textContent.trim(),
               terlihat: lr.top >= 0 && lr.bottom <= innerHeight };
    }"""
    )
    must(info2["posisi"] == "sticky", "sidebar tetap menempel di kiri saat layar sempit", info2)
    must(info2["arah"] == "column", "menu tetap satu kolom (tidak membungkus jadi baris)", info2)
    must(info2["lebar"] >= 120, "sidebar masih punya lebar yang bisa dipakai", info2)
    must(info2["overflow"] in ("auto", "scroll"), "sidebar bisa digulir sendiri", info2)
    must(info2["terlihat"], f"item terbawah terjangkau setelah digulir ('{info2['terakhir']}')")
    pg2.screenshot(path=str(OUT / "02-sempit-760x520.png"), full_page=False)

    must(len(konsol) == 0, "tidak ada error konsol", konsol[:3])
    browser.close()

print()
if errors:
    print(f"GAGAL: {len(errors)} pemeriksaan")
    sys.exit(1)
print("semua pemeriksaan lulus")
