#!/usr/bin/env python
"""
Verifikasi halaman Karantina & QC lewat browser:
  stok karantina tampil, dilepas sebagian ke stok normal, dan jumlahnya berkurang.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-quarantine.py
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/quarantine")).resolve()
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


status, body = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = body["token"]
_, sites = call("GET", "/api/v1/sites", admin)
site = next(s for s in sites["data"] if s["code"] == "WH-JKT")
_, locs = call("GET", f"/api/v1/locations?site_id={site['id']}", admin)
bin_p1 = next(l for l in locs["data"] if l["code"] == "P-1")
bin_p3 = next(l for l in locs["data"] if l["code"] == "P-3")

# Siapkan stok karantina lewat retur (satu-satunya jalur resmi masuk karantina)
sku = f"UIQC-{int(time.time()) % 10000}"
st, item = call("POST", "/api/v1/items", admin, {"sku": sku, "name": "Barang QC UI", "tracking_mode": "NONE", "base_uom": "PCS"})
print("barang uji:", st, item.get("sku"))
st, rma = call("POST", "/api/v1/returns", admin, {
    "site_id": site["id"], "reason": "UI-TEST karantina",
    "lines": [{"item_id": item["id"], "qty": 4, "condition": "QUARANTINE", "location_id": bin_p1["id"]}],
})
print("retur karantina:", st)
call("POST", f"/api/v1/returns/{rma['id']}/receive", admin, {})

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 960})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    page.click("text=Karantina & QC")
    page.wait_for_timeout(1800)
    text = page.inner_text("body")
    print("KPI karantina tampil:", "Karantina" in text and "Rusak" in text)
    print("baris stok ditahan ada:", sku in text)
    if sku not in text:
        errors.append("stok karantina tidak muncul di tabel")
    page.screenshot(path=str(OUT / "01-karantina.png"), full_page=True)

    row = page.locator(f'tr:has-text("{sku}")').first
    row.locator('button:has-text("Lepas ke stok")').click()
    page.wait_for_timeout(700)
    panel = page.locator(".editor").last
    panel.locator("input").first.fill("3")
    panel.locator("select").first.select_option(label=f"{bin_p3['code']} — {bin_p3['zone']}")
    page.screenshot(path=str(OUT / "02-form-lepas.png"), full_page=True)
    panel.locator('button:has-text("Lepas")').first.click()
    page.wait_for_timeout(2200)

    toast = page.locator(".toast")
    print("toast:", toast.inner_text() if toast.count() else "-")
    page.screenshot(path=str(OUT / "03-setelah-lepas.png"), full_page=True)

    browser.close()

# verifikasi di server
st, q = call("GET", f"/api/v1/quarantine?site_id={site['id']}", admin)
rows = [r for r in q.get("data", []) if r["sku"] == sku]
remaining = sum(float(r["qty"]) for r in rows)
print("sisa karantina di server:", remaining)
if remaining != 1:
    errors.append(f"sisa karantina seharusnya 1, dapat {remaining}")

st, slots = call("GET", f"/api/v1/inventory/slots?site_id={site['id']}", admin)
good = [s for s in slots.get("data", []) if s["sku"] == sku and s.get("quality") == "GOOD" and s["location_code"] == bin_p3["code"]]
print("stok GOOD di bin tujuan:", sum(float(s["qty"]) for s in good))
if sum(float(s["qty"]) for s in good) != 3:
    errors.append("pelepasan tidak menghasilkan 3 unit GOOD di bin tujuan")

# bersihkan sisa (musnahkan supaya tidak menumpuk)
for r in rows:
    call("POST", "/api/v1/quarantine/release", admin, {
        "site_id": site["id"], "item_id": r["item_id"], "location_id": r["location_id"],
        "quality": r["quality"], "lot_id": r["lot_id"], "serial_id": r["serial_id"],
        "qty": float(r["qty"]), "action": "SCRAP", "note": "bersihkan data uji",
    })

print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console & semua asersi lulus")
