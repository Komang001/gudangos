#!/usr/bin/env python
"""
Verifikasi halaman Transfer & retur lewat browser:
  buat transfer -> kirim -> terima, lalu catat retur -> terima.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-movement.py
"""
import json
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/movement")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
PSQL = os.environ.get("PSQL_BIN") or r"C:\IndustrialProgrammer\gudangos\.local\pgsql\bin\psql.exe"
DB_URL = os.environ.get("DATABASE_URL", "postgres://postgres@127.0.0.1:55432/gudangos")
NOTE = "UI-TEST transfer"
REASON = "UI-TEST retur"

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


def toast_text(page, timeout_ms=3000):
    """Ambil isi toast; tunggu sebentar kalau belum muncul."""
    try:
        page.wait_for_selector(".toast", timeout=timeout_ms)
        return page.locator(".toast").first.inner_text()
    except Exception:
        return "-"


def purge():
    if not os.path.exists(PSQL) and not shutil.which(PSQL):
        return
    subprocess.run(
        [
            PSQL, DB_URL, "-q", "-c",
            f"delete from stock_transfer_line where transfer_id in (select id from stock_transfer where note = '{NOTE}');"
            f"delete from stock_transfer where note = '{NOTE}';"
            f"delete from customer_return_line where return_id in (select id from customer_return where reason = '{REASON}');"
            f"delete from customer_return where reason = '{REASON}';",
        ],
        env={**os.environ, "PGPASSWORD": "postgres"},
        capture_output=True,
    )


purge()

status, body = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = body["token"]
_, sites = call("GET", "/api/v1/sites", admin)
src = next(s for s in sites["data"] if s["code"] == "WH-JKT")
dst = next(s for s in sites["data"] if s["code"] == "WH2")

_, stock = call("GET", f"/api/v1/inventory/available?site_id={src['id']}", admin)
_, items_res = call("GET", "/api/v1/items?limit=200&active=true", admin)
active_ids = {i["id"] for i in items_res["data"]}
candidate = next(
    (s for s in stock["data"] if s["tracking_mode"] == "NONE" and float(s["qty_available"]) >= 5 and s["item_id"] in active_ids),
    None,
)
if not candidate:
    print("tidak ada stok non-serial untuk diuji")
    sys.exit(1)
_, slots = call("GET", f"/api/v1/inventory/slots?site_id={src['id']}&item_id={candidate['item_id']}", admin)
slot = next(s for s in slots["data"] if float(s["qty_available"]) >= 5)
sku = candidate["sku"]
bin_code = slot["location_code"]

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

    print("== buka Transfer & retur ==")
    page.click("text=Transfer & retur")
    page.wait_for_timeout(1500)
    body_text = page.inner_text("body")
    print("  tab transfer:", "Transfer antar gudang" in body_text)
    print("  tab retur:", "Retur pelanggan" in body_text)
    page.screenshot(path=str(OUT / "01-halaman-transfer.png"), full_page=True)

    print("\n== buat transfer ==")
    card = page.locator(".card").first
    card.locator("select").first.select_option(label=f"{dst['code']} — {dst['name']}")
    card.locator('input[placeholder="opsional"]').fill(NOTE)
    row = card.locator("tbody tr").first
    # pilih barang berdasarkan SKU
    opts = row.locator("select").nth(0).locator("option")
    for i in range(opts.count()):
        if opts.nth(i).inner_text().startswith(sku):
            row.locator("select").nth(0).select_option(index=i)
            break
    row.locator("select").nth(1).select_option(label=bin_code)
    row.locator("input.num").fill("1")
    page.screenshot(path=str(OUT / "02-form-transfer.png"), full_page=True)
    page.click('button:has-text("Buat transfer")')
    page.wait_for_timeout(2000)
    create_toast = toast_text(page)
    print("  toast:", create_toast)
    if "dibuat" not in create_toast and create_toast != "-":
        errors.append(f"transfer gagal dibuat: {create_toast}")

    _, trs = call("GET", f"/api/v1/transfers?site_id={src['id']}", admin)
    mine = next((t for t in trs["data"] if t["note"] == NOTE), None)
    if not mine:
        errors.append("transfer tidak tercatat di API")
    transfer_no = mine["transfer_no"] if mine else "TIDAK-ADA"
    print("  nomor transfer:", transfer_no)

    trow = page.locator(f'tr:has-text("{transfer_no}")').first
    print("  baris transfer tampil:", trow.count() > 0, "—", trow.inner_text() if trow.count() else "-")
    trow.locator('button:has-text("Kirim")').click()
    page.wait_for_timeout(2200)
    print("  toast kirim:", toast_text(page))
    page.screenshot(path=str(OUT / "03-transfer-dikirim.png"), full_page=True)

    print("\n== terima transfer ==")
    page.locator(f'tr:has-text("{transfer_no}")').first.locator('button:has-text("Terima")').click()
    page.wait_for_timeout(1800)
    select = page.locator('.editor select').last
    labels = [select.locator("option").nth(i).inner_text() for i in range(select.locator("option").count())]
    print("  pilihan bin tujuan:", labels)
    target = next((l for l in labels if l.startswith("TST-BIN-1")), labels[1] if len(labels) > 1 else "")
    select.select_option(label=target)
    page.click('button:has-text("Konfirmasi terima")')
    page.wait_for_timeout(2200)
    print("  toast terima:", toast_text(page))
    text = page.inner_text("body")
    print("  status Selesai muncul:", "Selesai" in text)
    if "Selesai" not in text:
        errors.append("status transfer tidak berubah menjadi Selesai")
    page.screenshot(path=str(OUT / "04-transfer-diterima.png"), full_page=True)

    print("\n== retur pelanggan ==")
    page.click("text=Retur pelanggan")
    page.wait_for_timeout(1500)
    rcard = page.locator(".card").first
    rcard.locator('input[placeholder="mis. tidak sesuai pesanan"]').fill(REASON)
    rrow = rcard.locator("tbody tr").first
    ropts = rrow.locator("select").nth(0).locator("option")
    for i in range(ropts.count()):
        if ropts.nth(i).inner_text().startswith(sku):
            rrow.locator("select").nth(0).select_option(index=i)
            break
    rrow.locator("input.num").fill("2")
    rrow.locator("select").nth(1).select_option(label="GOOD")
    rrow.locator("select").nth(2).select_option(label=bin_code)
    page.click('button:has-text("Catat retur")')
    page.wait_for_timeout(2000)
    retur_toast = toast_text(page)
    print("  toast:", retur_toast)
    if "dicatat" not in retur_toast and retur_toast != "-":
        errors.append(f"retur gagal dicatat: {retur_toast}")
    page.screenshot(path=str(OUT / "05-retur-dicatat.png"), full_page=True)

    _, rmas = call("GET", f"/api/v1/returns?site_id={src['id']}", admin)
    my_rma = next((r for r in rmas["data"] if r["reason"] == REASON), None)
    rma_no = my_rma["return_no"] if my_rma else "TIDAK-ADA"
    print("  nomor retur:", rma_no)
    page.locator(f'tr:has-text("{rma_no}")').first.locator('button:has-text("Terima")').click()
    page.wait_for_timeout(2200)
    print("  toast terima retur:", toast_text(page))
    page.screenshot(path=str(OUT / "06-retur-diterima.png"), full_page=True)

    browser.close()

# verifikasi balik ke API
_, transfers = call("GET", f"/api/v1/transfers?site_id={src['id']}", admin)
ui_transfer = next((t for t in transfers["data"] if t["note"] == NOTE), None)
print("\n== verifikasi API ==")
print("  transfer tercatat:", bool(ui_transfer), ui_transfer["status"] if ui_transfer else "")
if not ui_transfer or ui_transfer["status"] != "CLOSED":
    errors.append("transfer dari UI tidak berstatus CLOSED")

_, returns = call("GET", f"/api/v1/returns?site_id={src['id']}", admin)
ui_return = next((r for r in returns["data"] if r["reason"] == REASON), None)
print("  retur tercatat:", bool(ui_return), ui_return["status"] if ui_return else "")
if not ui_return or ui_return["status"] != "CLOSED":
    errors.append("retur dari UI tidak berstatus CLOSED")

purge()
print("\ndokumen uji dibersihkan")
print("screenshot:", OUT)

if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console & semua asersi lulus")
