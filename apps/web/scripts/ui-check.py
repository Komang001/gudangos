#!/usr/bin/env python
"""
Verifikasi UI PWA GudangOS dengan browser sungguhan (Playwright/Chromium).

Tujuan: membuktikan aplikasi benar-benar merender dan bisa dipakai, bukan hanya "build sukses".
Menangkap console error, mengisi form login, membuka tugas, dan menyimpan screenshot.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/web/scripts/ui-check.py
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = os.environ.get("UI_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens")).resolve()
OUT.mkdir(parents=True, exist_ok=True)

email = os.environ.get("UI_EMAIL", "picker@gudangos.local")
password = os.environ.get("UI_PASSWORD", "Picker#12345")

errors: list[str] = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 420, "height": 900}, device_scale_factor=2)
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.goto(BASE, wait_until="networkidle")
    page.screenshot(path=str(OUT / "01-login.png"), full_page=True)
    print("login page title:", page.title())
    print("login contains 'GudangOS':", "GudangOS" in page.inner_text("body"))

    page.fill('input[autocomplete="username"]', email)
    page.fill('input[autocomplete="current-password"]', password)
    page.click('button[type="submit"]')
    page.wait_for_timeout(1500)

    # Pastikan service worker aktif, lalu reload sekali supaya navigasi dikendalikan SW
    # (dibutuhkan untuk uji mode offline di bawah).
    page.evaluate("navigator.serviceWorker.ready.then(() => true)")
    page.reload(wait_until="networkidle")
    page.wait_for_timeout(1200)
    page.screenshot(path=str(OUT / "02-tugas.png"), full_page=True)

    body = page.inner_text("body")
    print("setelah login, ada 'Tugas saya':", "Tugas saya" in body)
    cards = page.locator("button.card")
    print("jumlah kartu tugas:", cards.count())

    if cards.count() > 0:
        # pilih tugas berstatus OPEN supaya alur "Ambil tugas" -> scan ikut teruji
        target = None
        for i in range(cards.count()):
            if "OPEN" in cards.nth(i).inner_text():
                target = cards.nth(i)
                break
        (target or cards.first).click()
        page.wait_for_timeout(1200)
        page.screenshot(path=str(OUT / "03-detail-tugas.png"), full_page=True)
        detail = page.inner_text("body")
        print("detail memuat 'Ambil tugas' atau 'Scan':", ("Ambil tugas" in detail) or ("Scan" in detail))
        # ambil tugas lalu lihat langkah scan
        if "Ambil tugas ini" in detail:
            page.click("text=Ambil tugas ini")
            page.wait_for_timeout(1200)
            page.screenshot(path=str(OUT / "04-langkah-scan.png"), full_page=True)
            print("langkah scan tampil:", "Langkah 1" in page.inner_text("body"))

    page.click("text=Saya")
    page.wait_for_timeout(800)
    page.screenshot(path=str(OUT / "05-akun.png"), full_page=True)
    print("tab akun tampil:", "Antrean offline" in page.inner_text("body"))

    # uji mode offline: matikan jaringan, pastikan aplikasi tetap terbuka
    print("SW registrations:", page.evaluate("navigator.serviceWorker.getRegistrations().then(r => r.length)"))
    print("SW controller:", page.evaluate("navigator.serviceWorker.controller ? 'yes' : 'no'"))
    print("cache names:", page.evaluate("caches.keys().then(k => k.join(','))"))
    print(
        "cached files:",
        page.evaluate(
            "caches.open('gudangos-shell-v1').then(c => c.keys()).then(r => r.map(x => new URL(x.url).pathname).join(' '))"
        ),
    )
    page.context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    page.wait_for_timeout(1500)
    page.screenshot(path=str(OUT / "06-offline.png"), full_page=True)
    offline_text = page.inner_text("body")
    stays_open = ("Mode offline" in offline_text) or ("Tugas saya" in offline_text)
    print("aplikasi tetap terbuka saat offline:", stays_open)
    if not stays_open:
        print("teks offline:", repr(offline_text[:200]))
        sys.exit(1)
    page.context.set_offline(False)

    browser.close()

print("\nscreenshot:", OUT)
# Error jaringan saat uji offline adalah ekspektasi, bukan cacat aplikasi.
real_errors = [e for e in errors if "ERR_INTERNET_DISCONNECTED" not in e]
if real_errors:
    print("\nERROR DI BROWSER:")
    for e in real_errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console (kecuali putus jaringan yang disengaja)")
