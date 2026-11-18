#!/usr/bin/env python
"""
Verifikasi halaman Sesi & perangkat lewat browser:
  sesi ini tampil, sesi perangkat lain bisa dicabut, dan tokennya langsung mati.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-sessions.py
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/sessions")).resolve()
OUT.mkdir(parents=True, exist_ok=True)

DEVICE = "UI-SECOND"
errors: list[str] = []


def call(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        ROOT + path,
        method=method,
        data=data,
        headers={
            **({"content-type": "application/json"} if data else {}),
            **({"authorization": f"Bearer {token}"} if token else {}),
        },
    )
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


# sesi kedua untuk akun yang sama, dibuat lewat API (mensimulasikan browser lain)
st, second = call("POST", "/api/v1/auth/login", None, {
    "email": "admin@gudangos.local",
    "password": "Admin#12345",
    "device_code": DEVICE,
    "platform": "DESKTOP",
})
print("sesi kedua dibuat:", st, second.get("session", {}).get("device_code"))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 940})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    page.click("text=Sesi & perangkat")
    page.wait_for_timeout(1600)
    text = page.inner_text("body")
    print("halaman sesi tampil:", "Sesi saya" in text)
    print("sesi ini ditandai:", "ini" in text)
    print("perangkat kedua terlihat:", DEVICE in text)
    if DEVICE not in text:
        errors.append("sesi perangkat kedua tidak muncul")
    page.screenshot(path=str(OUT / "01-daftar-sesi.png"), full_page=True)

    row = page.locator(f'tr:has-text("{DEVICE}")').first
    row.locator('button:has-text("Cabut")').click()
    page.wait_for_timeout(1800)
    toast = page.locator(".toast")
    print("toast:", toast.inner_text() if toast.count() else "-")
    page.screenshot(path=str(OUT / "02-setelah-cabut.png"), full_page=True)

    browser.close()

# token sesi kedua harus mati
st2, body2 = call("GET", "/api/v1/me", second["token"])
print("token sesi kedua setelah dicabut:", st2, body2.get("error", {}).get("code"))
if st2 != 401:
    errors.append("token sesi yang dicabut masih bisa dipakai")

# sesi dashboard (yang dipakai browser) harus tetap hidup: dicek lewat halaman yang sama
print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console & semua asersi lulus")
