#!/usr/bin/env python
"""
Verifikasi dashboard supervisor dengan browser sungguhan.
Menguji: login, KPI, navigasi semua halaman, analisa slotting, dan alur persetujuan.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check.py
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = os.environ.get("UI_BASE", "http://127.0.0.1:8080") + "/desk"
OUT = Path(os.environ.get("UI_OUT", ".local/screens/desk")).resolve()
OUT.mkdir(parents=True, exist_ok=True)

email = os.environ.get("UI_EMAIL", "supervisor@gudangos.local")
password = os.environ.get("UI_PASSWORD", "Super#12345")

errors: list[str] = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(BASE, wait_until="networkidle")
    page.screenshot(path=str(OUT / "01-login.png"))
    print("judul:", page.title())

    page.fill('input[autocomplete="username"]', email)
    page.fill('input[autocomplete="current-password"]', password)
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)
    page.screenshot(path=str(OUT / "02-ringkasan.png"), full_page=True)

    body = page.inner_text("body")
    print("ringkasan tampil:", "Ringkasan operasi" in body)
    print("kartu KPI:", page.locator(".kpi").count())
    print("tabel mutasi ada:", "Mutasi stok terakhir" in body)

    pages = ["Stok & lokasi", "Tugas & wave", "Persetujuan", "Isi ulang", "Kedaluwarsa", "Slotting ABC", "Pesanan", "Akses & peran"]
    for i, name in enumerate(pages, start=3):
        page.click(f"text={name}")
        page.wait_for_timeout(1200)
        ok = name in page.inner_text("body")
        print(f"halaman '{name}':", ok)
        if not ok:
            errors.append(f"halaman {name} tidak tampil")
        if name in ("Persetujuan", "Slotting ABC", "Kedaluwarsa"):
            page.screenshot(path=str(OUT / f"0{i}-{name.split()[0].lower()}.png"), full_page=True)

    # alur persetujuan: buka dokumen pertama, setujui
    page.click("text=Persetujuan")
    page.wait_for_timeout(2000)
    page.screenshot(path=str(OUT / "09-persetujuan.png"), full_page=True)
    rows = page.locator("table tbody tr")
    print("baris tabel persetujuan:", rows.count())
    pending_body = page.inner_text("body")
    if rows.count() == 0:
        print("isi halaman:", repr(pending_body[:400]))
    if rows.count() > 0 and "Tidak ada yang menunggu" not in pending_body:
        rows.first.click()
        page.wait_for_timeout(1500)
        page.screenshot(path=str(OUT / "10-detail-persetujuan.png"), full_page=True)
        page.click("text=Setujui & posting")
        page.wait_for_timeout(2000)
        toast = page.locator(".toast")
        print("toast persetujuan:", toast.inner_text() if toast.count() else "-")
        page.screenshot(path=str(OUT / "11-setelah-approve.png"), full_page=True)

    # slotting: jalankan analisa
    page.click("text=Slotting ABC")
    page.wait_for_timeout(800)
    page.get_by_role("button", name="Analisa", exact=True).click()
    page.wait_for_timeout(1800)
    slot_text = page.inner_text("body")
    found = ("KELAS" in slot_text.upper()) or ("Belum ada riwayat" in slot_text)
    print("slotting punya hasil:", found)
    if not found:
        errors.append("halaman slotting tidak menampilkan hasil analisa")
    page.screenshot(path=str(OUT / "12-slotting.png"), full_page=True)

    browser.close()

print("\nscreenshot:", OUT)
real_errors = [e for e in errors if "ERR_INTERNET_DISCONNECTED" not in e]
if real_errors:
    print("\nERROR DI BROWSER:")
    for e in real_errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console")
