#!/usr/bin/env python
"""
Verifikasi halaman Master data lewat browser:
  tambah barang, ubah barang, buat zona + bin, import CSV, dan cetak label barcode.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-master.py
"""
import json
import time
import os
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

AKHIR = str(int(time.time()) % 100000)
ZONA = f"UIZ{AKHIR}"
BIN = f"UIB{AKHIR}"
SKU_OK = f"UIIMP{AKHIR}"
SKU_BAD = f"UIBAD{AKHIR}"

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/master")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
PSQL = os.environ.get("PSQL_BIN") or r"C:\IndustrialProgrammer\gudangos\.local\pgsql\bin\psql.exe"
DB_URL = os.environ.get("DATABASE_URL", "postgres://postgres@127.0.0.1:55432/gudangos")

import time

SKU = f"UI-MD-{int(time.time()) % 100000}"  # unik per run: barang uji tidak selalu bisa dihapus (ledger append-only)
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


def purge():
    if not os.path.exists(PSQL) and not shutil.which(PSQL):
        return
    subprocess.run(
        [
            PSQL, DB_URL, "-q", "-c",
            "delete from inventory_balance where location_id in (select id from location where code like 'UI-%');"
            "delete from location where code like 'UI-%';"
            "delete from zone where code like 'UI-%';"
            "update item set is_active = false where sku like 'UI-%';"
            "delete from supplier where code like 'UI-%';",
        ],
        env={**os.environ, "PGPASSWORD": "postgres"},
        capture_output=True,
    )


purge()

status, body = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = body["token"]
_, sites = call("GET", "/api/v1/sites", admin)
site = next(s for s in sites["data"] if s["code"] == "WH-JKT")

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

    print("== buka Master data ==")
    page.click("text=Master data")
    page.wait_for_timeout(1500)
    body_text = page.inner_text("body")
    for label in ["Barang", "Lokasi & bin", "Pemasok & pelanggan", "Import CSV"]:
        print(f"  tab '{label}':", label in body_text)
        if label not in body_text:
            errors.append(f"tab {label} tidak ada")
    page.screenshot(path=str(OUT / "01-master-barang.png"), full_page=True)

    print("\n== tambah barang lewat form ==")
    page.fill('input[placeholder=""]', "", timeout=3000) if page.locator('form').count() else None
    form = page.locator(".card").first
    form.locator(".formgrid input").nth(0).fill(SKU)
    form.locator(".formgrid input").nth(1).fill("Barang UI Uji")
    form.locator(".formgrid input").nth(2).fill("Uji")
    form.locator('button:has-text("Tambah barang")').click()
    page.wait_for_timeout(2000)
    toast = page.locator(".toast")
    print("  toast:", toast.inner_text() if toast.count() else "-")
    if SKU not in page.inner_text("body"):
        errors.append("barang baru tidak muncul di daftar")
    page.screenshot(path=str(OUT / "02-barang-dibuat.png"), full_page=True)

    print("\n== ubah barang ==")
    row = page.locator(f'tr:has-text("{SKU}")').first
    row.locator('button:has-text("Ubah")').click()
    page.wait_for_timeout(800)
    page.locator(".card").first.locator(".formgrid input").nth(1).fill("Barang UI Uji Revisi")
    page.locator('.card').first.locator('button:has-text("Simpan perubahan")').click()
    page.wait_for_timeout(1800)
    print("  toast:", page.locator(".toast").inner_text() if page.locator(".toast").count() else "-")
    st, detail = call("GET", f"/api/v1/items?q={SKU}", admin)
    names = [i["name"] for i in detail.get("data", []) if i["sku"] == SKU]
    print("  nama tersimpan:", names)
    if "Barang UI Uji Revisi" not in names:
        errors.append("perubahan nama tidak tersimpan")

    print("\n== zona & bin ==")
    page.click("text=Lokasi & bin")
    page.wait_for_timeout(1200)
    zcard = page.locator(".card").first
    zcard.locator(".formgrid input").nth(0).fill(ZONA)
    zcard.locator(".formgrid input").nth(1).fill("Zona UI")
    zcard.locator('button:has-text("Tambah zona")').click()
    page.wait_for_timeout(1500)
    print("  toast zona:", page.locator(".toast").inner_text() if page.locator(".toast").count() else "-")

    lcard = page.locator(".card").nth(1)
    lcard.locator("select").first.select_option(label=f"{ZONA} — Zona UI")
    lcard.locator(".formgrid input").nth(0).fill(BIN)
    lcard.locator('button:has-text("Tambah bin")').click()
    page.wait_for_timeout(1500)
    print("  toast bin:", page.locator(".toast").inner_text() if page.locator(".toast").count() else "-")
    if BIN not in page.inner_text("body"):
        errors.append("bin baru tidak muncul")
    page.screenshot(path=str(OUT / "03-lokasi-bin.png"), full_page=True)

    print("\n== import CSV (periksa lalu simpan) ==")
    page.click("text=Import CSV")
    page.wait_for_timeout(800)
    csv = (
        "sku,name,category,base_uom,tracking_mode,min_stock,reorder_point\n"
        f"{SKU_OK},Barang Import UI,Uji,PCS,NONE,5,2\n"
        f"{SKU_BAD},Satuan Salah,Uji,ZZZ,NONE,1,1"
    )
    page.locator('textarea[aria-label="Isi CSV yang akan diimpor"]').fill(csv)
    page.wait_for_timeout(300)
    page.get_by_role("button", name="Periksa dulu").click()
    page.wait_for_timeout(1800)
    text = page.inner_text("body")
    print("  tabel pemeriksaan tampil:", page.get_by_test_id("tabel-impor").count() == 1)
    print("  baris valid ditandai baru:", "baru" in text)
    print("  baris satuan salah dilaporkan:", "ZZZ" in text)
    if page.get_by_test_id("tabel-impor").count() != 1:
        errors.append("tabel pemeriksaan impor tidak muncul")
    if "ZZZ" not in text:
        errors.append("baris bersatuan salah tidak dilaporkan")

    page.get_by_role("button", name="Simpan", exact=True).click()
    page.wait_for_timeout(2200)
    if "tersimpan" not in page.inner_text("body").lower():
        errors.append("notifikasi simpan tidak muncul")
    page.screenshot(path=str(OUT / "04-import.png"), full_page=True)

    print("\n== cetak label bin (popup) ==")
    page.click("text=Lokasi & bin")
    page.wait_for_timeout(1000)
    with page.expect_popup() as pop_info:
        page.locator('button:has-text("Cetak label bin")').click()
    popup = pop_info.value
    popup.wait_for_load_state()
    html = popup.content()
    print("  popup berisi SVG barcode:", "<svg" in html)
    print("  popup memuat kode bin:", BIN in html)
    if "<svg" not in html:
        errors.append("label tidak berisi barcode")
    popup.screenshot(path=str(OUT / "05-label-bin.png"), full_page=True)

    browser.close()

purge()
print("\ndata uji dibersihkan")
print("screenshot:", OUT)

if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console & semua asersi lulus")
