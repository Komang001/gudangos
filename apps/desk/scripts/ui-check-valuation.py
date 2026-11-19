#!/usr/bin/env python
"""
Verifikasi UI halaman Nilai persediaan:
  total nilai tampil, tabel per barang berisi rata-rata & nilai,
  kartu stok bisa dibuka dan menunjukkan harga/nilai per movement.

  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-valuation.py
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/valuation")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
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


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


_, login = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = login["token"]
site = next(s for s in call("GET", "/api/v1/sites", admin)[1]["data"] if s["code"] == "WH-JKT")
_, val = call("GET", f"/api/v1/reports/valuation?site_id={site['id']}", admin)
summary = val["summary"]
print("ringkas API:", summary)
must(summary["total_value"] > 0, "ada nilai persediaan untuk diuji", summary)
must(len(val["data"]) > 0, "ada SKU bernilai", len(val["data"]))

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1500, "height": 1000})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    page.get_by_role("button", name="Nilai persediaan", exact=True).click()
    page.wait_for_timeout(1600)

    body = page.inner_text("body")
    must("Nilai persediaan" in body, "halaman nilai persediaan terbuka")
    must("Rp" in body, "nilai ditampilkan dalam rupiah")
    must("Kerugian" in body, "blok kerugian tampil")

    # KPI total harus sama dengan API (abaikan format ribuan)
    kpi = page.locator(".kpi__value").first.inner_text()
    angka_kpi = "".join(ch for ch in kpi if ch.isdigit())
    angka_api = str(int(round(summary["total_value"])))
    print("  KPI:", kpi, "| API:", angka_api)
    must(angka_kpi.startswith(angka_api[:9]), "angka KPI sejalan dengan API", f"{angka_kpi} vs {angka_api}")
    page.screenshot(path=str(OUT / "01-nilai-persediaan.png"), full_page=True)

    # buka kartu stok baris pertama
    tombol = page.get_by_role("button", name="Kartu stok").first
    must(tombol.count() > 0, "tombol kartu stok tersedia")
    tombol.click()
    page.wait_for_timeout(1400)
    kartu = page.inner_text("body")
    must("Nilai setelah" in kartu or "nilai setelah" in kartu.lower(), "kartu stok menampilkan nilai berjalan", kartu[-400:])
    page.screenshot(path=str(OUT / "02-kartu-stok.png"), full_page=True)
    browser.close()

print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus, 0 error konsol")
