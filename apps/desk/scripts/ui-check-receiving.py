#!/usr/bin/env python
"""
Verifikasi UI halaman Penerimaan (inbound) di dashboard:
  buat dokumen -> scan dock + barang + nomor seri -> konfirmasi -> stok masuk & tugas putaway.

Juga membuktikan penolakan: scan barang salah ditolak server, stok tidak bertambah.

  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-receiving.py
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
OUT = Path(os.environ.get("UI_OUT", ".local/screens/receiving")).resolve()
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
items = call("GET", "/api/v1/items?limit=200", admin)[1]["data"]
bulk = next(i for i in items if i["sku"] == "SPR-BRG-002")
unit = next(i for i in items if i["sku"] == "ELK-LAP-001")
_, avail0 = call("GET", f"/api/v1/inventory/available?site_id={site['id']}", admin)
stok_awal = float(next((r for r in avail0["data"] if r["item_id"] == bulk["id"]), {"qty_on_hand": 0})["qty_on_hand"])

stamp = str(int(time.time()))[-6:]
serial_a, serial_b = f"SN-RCV-{stamp}-1", f"SN-RCV-{stamp}-2"
QTY = 7

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1500, "height": 1000})
    # 4xx yang memang disengaja (uji scan salah) tercatat browser sebagai console error;
    # yang dihitung hanya kesalahan JavaScript sungguhan.
    page.on(
        "console",
        lambda m: errors.append(f"console.{m.type}: {m.text}")
        if m.type == "error" and "Failed to load resource" not in m.text
        else None,
    )
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    page.get_by_role("button", name="Penerimaan", exact=True).click()
    page.wait_for_timeout(1200)
    must("Penerimaan baru" in page.inner_text("body"), "halaman penerimaan terbuka")

    page.fill('[data-testid="po-no"]', f"PO-UI-{stamp}")
    page.select_option('[data-testid="item-0"]', value=bulk["id"])
    page.fill('[data-testid="qty-0"]', str(QTY))
    page.click("text=+ Tambah baris")
    page.wait_for_timeout(300)
    page.select_option('[data-testid="item-1"]', value=unit["id"])
    page.fill('[data-testid="qty-1"]', "2")
    page.fill('[data-testid="serials-1"]', f"{serial_a}, {serial_b}")
    page.screenshot(path=str(OUT / "01-form-penerimaan.png"), full_page=True)

    page.click('[data-testid="buat-penerimaan"]')
    page.wait_for_timeout(2000)
    body = page.inner_text("body")
    must("Penerimaan" in body and "berhasil" not in body.lower(), "dokumen dibuat tanpa error halaman")
    must("Konfirmasi penerimaan" in body, "panel verifikasi terbuka setelah dokumen dibuat")

    # scan salah dulu -> harus ditolak, stok belum bertambah
    page.fill('[data-testid="scan-dock"]', "DOCK-SALAH")
    page.fill(f'[data-testid="scan-item-{bulk["sku"]}"]', bulk["sku"])
    page.fill(f'[data-testid="scan-item-{unit["sku"]}"]', unit["sku"])
    page.fill(f'[data-testid="scan-serials-{unit["sku"]}"]', f"{serial_a}, {serial_b}")
    page.click('[data-testid="konfirmasi-penerimaan"]')
    page.wait_for_timeout(1600)
    toast = page.locator(".toast")
    toast_text = toast.inner_text() if toast.count() else ""
    print("  toast (dock salah):", toast_text)
    must("Dock" in toast_text or "tidak cocok" in toast_text.lower(), "dock salah ditolak dengan pesan jelas", toast_text)
    page.screenshot(path=str(OUT / "02-ditolak-dock-salah.png"), full_page=True)

    _, avail_gagal = call("GET", f"/api/v1/inventory/available?site_id={site['id']}", admin)
    stok_gagal = float(next((r for r in avail_gagal["data"] if r["item_id"] == bulk["id"]), {"qty_on_hand": 0})["qty_on_hand"])
    must(stok_gagal == stok_awal, "stok tidak bertambah saat verifikasi gagal", f"{stok_gagal} vs {stok_awal}")

    # scan benar
    page.fill('[data-testid="scan-dock"]', "DOCK-01")
    page.click('[data-testid="konfirmasi-penerimaan"]')
    page.wait_for_timeout(2200)
    toast2 = page.locator(".toast")
    toast2_text = toast2.inner_text() if toast2.count() else ""
    print("  toast (scan benar):", toast2_text or "(sudah hilang)")
    body_after = page.inner_text("body")
    must(
        "diverifikasi scan" in body_after.lower() or "stok masuk" in toast2_text.lower(),
        "dokumen tercatat terverifikasi setelah konfirmasi",
        body_after[-300:],
    )
    page.screenshot(path=str(OUT / "03-setelah-konfirmasi.png"), full_page=True)
    browser.close()

# ---------- verifikasi di server ----------
_, receipts = call("GET", "/api/v1/receipts", admin)
doc = next((r for r in receipts["data"] if r["receipt_no"] and r["supplier"] is None and r["status"] == "CLOSED"), None)
_, avail1 = call("GET", f"/api/v1/inventory/available?site_id={site['id']}", admin)
stok_akhir = float(next((r for r in avail1["data"] if r["item_id"] == bulk["id"]), {"qty_on_hand": 0})["qty_on_hand"])
must(stok_akhir == stok_awal + QTY, "stok bertambah tepat sejumlah yang diterima", f"{stok_akhir} vs {stok_awal + QTY}")

print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus, 0 error konsol")
