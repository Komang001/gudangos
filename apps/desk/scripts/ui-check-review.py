#!/usr/bin/env python
"""
Verifikasi layar login versi review:
  - tidak ada kredensial tertulis (kata sandi admin/operator tidak muncul di halaman)
  - tombol "Masuk sebagai reviewer (hanya lihat)" bisa dipakai dan langsung membuka dashboard
  - reviewer tidak melihat tombol persetujuan (karena memang tidak boleh menyetujui)
  - tidak ada error konsol

Butuh akun reviewer: jalankan `node apps/api/scripts/seed-demo.mjs` lebih dulu.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/review")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    ctx = b.new_context(viewport={"width": 1440, "height": 950})
    pg = ctx.new_page()
    konsol: list[str] = []
    pg.on("pageerror", lambda e: konsol.append(str(e)))
    pg.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)

    pg.goto(ROOT + "/desk", wait_until="networkidle")
    pg.wait_for_timeout(600)

    halaman = pg.inner_text("body")
    must("Masuk sebagai reviewer" in halaman, "tombol reviewer ada di layar login")
    must("Super#12345" not in halaman, "kata sandi supervisor tidak tertulis di layar")
    must("Picker#12345" not in halaman, "kata sandi operator tidak tertulis di layar")
    must("Admin#12345" not in halaman, "kata sandi admin tidak tertulis di layar")

    email_terisi = pg.input_value('input[autocomplete="username"]')
    sandi_terisi = pg.input_value('input[autocomplete="current-password"]')
    must(email_terisi == "" and sandi_terisi == "", "form login tidak terisi otomatis", f"'{email_terisi}'/'{sandi_terisi}'")
    pg.screenshot(path=str(OUT / "01-login-review.png"))

    # masuk sebagai reviewer
    pg.get_by_role("button", name="Masuk sebagai reviewer (hanya lihat)").click()
    pg.wait_for_timeout(2500)
    judul = pg.inner_text(".topbar h1") if pg.locator(".topbar h1").count() else ""
    must("Ringkasan" in judul, "reviewer langsung masuk ke dashboard", judul)
    nama = pg.inner_text(".who__name") if pg.locator(".who__name").count() else ""
    must("Reviewer" in nama, "identitas yang masuk adalah akun reviewer", nama)
    pg.screenshot(path=str(OUT / "02-dashboard-reviewer.png"))

    # halaman persetujuan: tidak boleh ada tombol menyetujui
    if pg.locator(".nav__item", has_text="Persetujuan").count():
        pg.locator(".nav__item", has_text="Persetujuan").first.click()
        pg.wait_for_timeout(1800)
        isi = pg.inner_text("body")
        ada_setujui = pg.get_by_role("button", name="Setujui").count()
        must(ada_setujui == 0, "tombol Setujui tidak muncul untuk reviewer", ada_setujui)
        print("  (isi halaman persetujuan:", isi[:60].replace("\n", " "), "…)")
        pg.screenshot(path=str(OUT / "03-persetujuan-reviewer.png"))

    # halaman master data: tombol impor/simpan tetap terlihat tetapi akan ditolak server;
    # yang penting di sini: aplikasi tidak error dan tetap bisa dibaca
    if pg.locator(".nav__item", has_text="Master data").count():
        pg.locator(".nav__item", has_text="Master data").first.click()
        pg.wait_for_timeout(1500)
        must(pg.locator("table").count() >= 1, "reviewer tetap bisa melihat daftar master data")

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
