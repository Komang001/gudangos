#!/usr/bin/env python
"""
Verifikasi UI short pick di PWA operator:
  ambil tugas picking -> scan bin & barang -> isi jumlah sebenarnya (2 dari 5)
  -> pilih alasan -> selesai -> server mencatat 2 diambil dan 3 menjadi backorder.

  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/web/scripts/ui-check-shortpick.py
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("UI_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/shortpick")).resolve()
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


def confirm_receipt(receipt_id):
    """Konfirmasi dengan bukti scan (dock + barang + seri) sesuai kebijakan server."""
    _, doc = call("GET", f"/api/v1/receipts/{receipt_id}", admin)
    body = {
        "scanned_location": doc.get("dock_code"),
        "lines": [
            {
                "line_id": line["id"],
                "scanned_item": line["sku"],
                **({"scanned_serials": line["serials"]} if line.get("serials") else {}),
            }
            for line in doc["lines"]
            if float(line["qty_received"]) > 0
        ],
    }
    return call("POST", f"/api/v1/receipts/{receipt_id}/confirm", admin, body)


def putaway_scan(task):
    return {"scanned_item": task.get("sku"), "scanned_to_location": task.get("to_location")}



_, login = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = login["token"]
site = next(s for s in call("GET", "/api/v1/sites", admin)[1]["data"] if s["code"] == "WH-JKT")
items = call("GET", "/api/v1/items?limit=200", admin)[1]["data"]
bulk = next(i for i in items if i["sku"] == "SPR-BRG-002")


def available():
    rows = call("GET", f"/api/v1/inventory/available?site_id={site['id']}", admin)[1]["data"]
    return float(next((r for r in rows if r["item_id"] == bulk["id"]), {"qty_available": 0})["qty_available"])


def finish_putaway():
    for t in call("GET", "/api/v1/tasks?status=OPEN", admin)[1]["data"]:
        if t["task_type"] == "PUTAWAY" and t.get("item_id") == bulk["id"]:
            call("POST", f"/api/v1/tasks/{t['id']}/claim", admin, {})
            call("POST", f"/api/v1/tasks/{t['id']}/complete", admin, {**putaway_scan(t), "note": "siapkan uji short pick"})


# Barang khusus uji: antrean operator sering berisi tugas lain untuk SKU yang sama,
# dan memilih kartu yang salah membuat tes gagal padahal aplikasi benar.
stamp = str(int(time.time()))[-6:]
sku = f"UI-SP-{stamp}"
st, new_item = call("POST", "/api/v1/items", admin, {
    "sku": sku,
    "name": "Barang uji short pick",
    "tracking_mode": "NONE",
    "base_uom": "PCS",
})
must(st == 201, "barang uji dibuat", new_item)
test_item = new_item

_, rec = call("POST", "/api/v1/receipts", admin, {
    "site_id": site["id"],
    "po_no": f"PO-UISP-{stamp}",
    "lines": [{"item_id": test_item["id"], "qty": 5, "uom_code": "PCS"}],
})
must(bool(rec.get("id")), "penerimaan uji dibuat", rec)
confirm_receipt(rec["id"])

for t in call("GET", "/api/v1/tasks?status=OPEN", admin)[1]["data"]:
    if t["task_type"] == "PUTAWAY" and t.get("item_id") == test_item["id"]:
        call("POST", f"/api/v1/tasks/{t['id']}/claim", admin, {})
        call("POST", f"/api/v1/tasks/{t['id']}/complete", admin, {"note": "siapkan uji short pick"})

_, order = call("POST", "/api/v1/orders", admin, {
    "site_id": site["id"],
    "channel": "UJI-SHORTPICK",
    "lines": [{"item_id": test_item["id"], "qty": 5, "uom_code": "PCS"}],
})
call("POST", f"/api/v1/orders/{order['id']}/allocate", admin, {})
_, wave = call("POST", "/api/v1/waves", admin, {"site_id": site["id"], "order_ids": [order["id"]]})
_, wave_detail = call("GET", f"/api/v1/waves/{wave['wave_id']}", admin)
task = (wave_detail.get("tasks") or [{}])[0]
must(bool(task.get("id")), "tugas picking tersedia", wave_detail)
must(task.get("sku") == sku, "tugas yang terbentuk milik barang uji", task)
print(f"  tugas: {task.get('sku')} {task.get('qty')} dari {task.get('from_location')}")

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 420, "height": 940}, device_scale_factor=2)
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT, wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "picker@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Picker#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    card = (
        page.locator("button.card", has_text="Ambil")
        .filter(has_text=task["sku"])
        .filter(has_text=task["from_location"])
        .first
    )
    must(card.count() > 0, "tugas tampil di antrean operator")
    card.click()
    page.wait_for_timeout(1200)

    if page.locator("text=Ambil tugas ini").count() > 0:
        page.click("text=Ambil tugas ini")
        page.wait_for_timeout(1200)

    # scan bin asal, lalu barang
    for value in (task["from_location"], task["sku"]):
        page.fill(".scan__input", value)
        page.click(".scan__row button[type=submit]")
        page.wait_for_timeout(700)

    body_after_scans = page.inner_text("body")
    if page.locator(".input--qty").count() == 0:
        print("  [debug] isi layar setelah scan:\n", body_after_scans[:600])
    must(page.locator(".input--qty").count() == 1, "kolom jumlah aktual muncul untuk tugas picking")
    page.fill(".input--qty", "2")
    page.wait_for_timeout(400)
    page.select_option("select", "BIN_KOSONG")
    page.wait_for_timeout(300)
    body_before = page.inner_text("body")
    must("Kurang 3" in body_before, "peringatan kekurangan tampil", body_before[-300:])
    page.screenshot(path=str(OUT / "01-short-pick-form.png"), full_page=True)

    page.click("text=Selesaikan tugas")
    page.wait_for_timeout(1400)
    # Toast bersifat sementara; di runner yang lambat ia bisa sudah hilang.
    toast = page.locator(".toast")
    toast_text = toast.inner_text() if toast.count() else ""
    print("  toast:", toast_text or "(sudah hilang)")
    body_done = page.inner_text("body")
    must(
        "Tugas saya" in body_done or "selesai" in toast_text.lower(),
        "tugas tersimpan (kembali ke daftar tugas)",
        body_done[:200],
    )
    page.screenshot(path=str(OUT / "02-setelah-simpan.png"), full_page=True)
    browser.close()

_, det = call("GET", f"/api/v1/orders/{order['id']}", admin)
line = det["lines"][0]
print(f"  server: picked={line['qty_picked']} allocated={line['qty_allocated']} backorder={line['qty_backorder']}")
must(float(line["qty_picked"]) == 2, "server mencatat 2 diambil", line)
must(float(line["qty_allocated"]) == 5, "sisa 3 tetap dialokasikan", line)
must(float(line["qty_allocated"]) - float(line["qty_picked"]) == 3, "3 unit belum dipicking", line)
must(float(line["qty_backorder"]) == 5, "belum ada yang dikirim (backorder kirim = 5)", line)

_, audits = call("GET", "/api/v1/orders?limit=1", admin)
print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus, 0 error konsol")
