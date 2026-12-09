#!/usr/bin/env python
"""
Verifikasi menu sidebar berbentuk grup (dropdown):
  - ada 3 grup: Operasi, Persediaan, Sistem
  - klik kepala grup membuka/menutup isinya (aria-expanded ikut berubah)
  - grup yang berisi halaman aktif otomatis terbuka
  - pilihan lipat/ buka diingat setelah halaman dimuat ulang (localStorage)
  - tidak ada error konsol
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/nav")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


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


def status_grup(pg):
    return pg.evaluate(
        """() => Object.fromEntries([...document.querySelectorAll('.nav__grup')].map(
            (g) => [g.dataset.grup, g.dataset.buka === 'true']))"""
    )


def terlihat(pg, teks):
    return pg.evaluate(
        """(teks) => [...document.querySelectorAll('.nav__item')]
             .some((b) => b.offsetParent !== null && b.innerText.trim() === teks)""",
        teks,
    )


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 1440, "height": 900})
    konsol: list[str] = []
    page.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)
    login(page)

    grup = status_grup(page)
    must(set(grup) == {"operasi", "persediaan", "sistem"}, "tiga grup menu tersedia", grup)
    must(all(grup.values()), "semua grup terbuka saat browser otomatis (agar menu bisa diakses skrip uji)", grup)

    # klik kepala grup -> isi grup hilang
    page.get_by_role("button", name="Operasi", exact=True).click()
    page.wait_for_timeout(250)
    after = status_grup(page)
    page.wait_for_function("() => !document.querySelector('[data-grup=\"operasi\"] .nav__item')?.offsetParent")
    must(after["operasi"] is False, "klik kepala grup menutup isinya", after)
    must(not terlihat(page, "Penerimaan"), "item Penerimaan tersembunyi saat grup ditutup")
    must(terlihat(page, "Persetujuan"), "item di luar grup (Persetujuan) tetap terlihat")

    # buka lagi
    page.get_by_role("button", name="Operasi", exact=True).click()
    page.wait_for_timeout(250)
    must(status_grup(page)["operasi"] is True, "klik kedua membuka grup lagi")
    must(terlihat(page, "Penerimaan"), "item Penerimaan terlihat lagi")

    # navigasi ke halaman dalam grup lain -> grup itu otomatis terbuka
    page.get_by_role("button", name="Stok & lokasi").click()
    page.wait_for_timeout(1200)
    must(status_grup(page)["persediaan"] is True, "grup yang berisi halaman aktif terbuka")

    # lipat Persediaan, muat ulang -> pilihan diingat
    page.get_by_role("button", name="Persediaan", exact=True).click()
    page.wait_for_timeout(250)
    tersimpan = page.evaluate("() => localStorage.getItem('gudangos.nav.grup')")
    must(tersimpan and '"persediaan":false' in tersimpan.replace(" ", ""), "pilihan grup disimpan di localStorage", tersimpan)

    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector("nav.nav", timeout=40000)
    page.wait_for_function("() => document.querySelectorAll('.nav__item').length >= 14", timeout=25000)
    page.wait_for_timeout(400)
    grup_ulang = status_grup(page)
    must(grup_ulang["persediaan"] is False, "setelah reload, grup Persediaan tetap terlipat", grup_ulang)

    page.screenshot(path=str(OUT / "nav-grup.png"))
    must(not konsol, "tanpa error konsol", konsol[:2])
    browser.close()

print()
if errors:
    print(f"GAGAL: {len(errors)} pemeriksaan")
    for e in errors:
        print(f" - {e}")
    sys.exit(1)
print("semua pemeriksaan lulus")
