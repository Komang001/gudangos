#!/usr/bin/env python
"""
Verifikasi UI kirim sebagian di dashboard:
  order yang kurang stok -> tombol "Kirim sebagian (n)" -> status PARTIAL + kolom Sisa.

Siapkan datanya lewat API (order + picking nyata), lalu periksa lewat browser.

  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-partial.py
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/partial")).resolve()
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



st, login = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = login["token"]
sites = call("GET", "/api/v1/sites", admin)[1]["data"]
site = next(s for s in sites if s["code"] == "WH-JKT")
items = call("GET", "/api/v1/items?limit=200", admin)[1]["data"]
bulk = next(i for i in items if i["sku"] == "SPR-BRG-002")


def available():
    rows = call("GET", f"/api/v1/inventory/available?site_id={site['id']}", admin)[1]["data"]
    return float(next((r for r in rows if r["item_id"] == bulk["id"]), {"qty_available": 0})["qty_available"])


def putaway_open():
    tasks = call("GET", "/api/v1/tasks?status=OPEN", admin)[1]["data"]
    for t in tasks:
        if t["task_type"] == "PUTAWAY" and t.get("item_id") == bulk["id"]:
            call("POST", f"/api/v1/tasks/{t['id']}/claim", admin, {})
            call("POST", f"/api/v1/tasks/{t['id']}/complete", admin, {**putaway_scan(t), "note": "siapkan uji partial"})


def receive(qty):
    st, rec = call("POST", "/api/v1/receipts", admin, {
        "site_id": site["id"],
        "po_no": f"PO-UIPART-{int(__import__('time').time())}",
        "lines": [{"item_id": bulk["id"], "qty": qty, "uom_code": "PCS"}],
    })
    must(st == 201, "penerimaan uji dibuat", rec)
    confirm_receipt(rec["id"])
    putaway_open()


if available() < 4:
    receive(8)
stok = available()
print("stok tersedia:", stok)
must(stok > 0, "ada stok untuk diuji")

# ---------- order yang sengaja lebih besar dari stok ----------
target = stok + 3
st, order = call("POST", "/api/v1/orders", admin, {
    "site_id": site["id"],
    "channel": "UJI-PARTIAL",
    "lines": [{"item_id": bulk["id"], "qty": target, "uom_code": "PCS"}],
})
must(st == 201, "order dibuat", order)
call("POST", f"/api/v1/orders/{order['id']}/allocate", admin, {})
st, wave = call("POST", "/api/v1/waves", admin, {"site_id": site["id"], "order_ids": [order["id"]]})
must(st == 201, "wave dibuat", wave)

detail = call("GET", f"/api/v1/waves/{wave['wave_id']}", admin)[1]
for t in detail.get("tasks", []):
    call("POST", f"/api/v1/tasks/{t['id']}/claim", admin, {})
    body = {"scanned_location": t["from_location"], "scanned_item": t["sku"]}
    if t.get("identity") and not str(t["identity"]).startswith("exp "):
        body["scanned_serial"] = t["identity"]
    call("POST", f"/api/v1/tasks/{t['id']}/complete", admin, body)

st, det = call("GET", f"/api/v1/orders/{order['id']}", admin)
line = det["lines"][0]
print(f"order {order['order_no']}: dipicking {line['qty_picked']}, sisa {line['qty_backorder']}")
must(float(line["qty_picked"]) > 0, "barang sudah dipicking")
must(float(line["qty_backorder"]) > 0, "masih ada sisa (backorder)")

# ---------- browser ----------
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1500, "height": 960})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)
    page.click("text=Pesanan")
    page.wait_for_timeout(1500)

    row = page.locator(f'tr:has-text("{order["order_no"]}")').first
    must(row.count() > 0, "pesanan tampil di tabel")
    row_text = row.inner_text()
    print("  baris:", " | ".join(row_text.split("\n")))
    must("sisa" in page.inner_text("table").lower(), "kolom Sisa ada")
    button = row.locator('button:has-text("Kirim sebagian")')
    must(button.count() == 1, "tombol 'Kirim sebagian' tampil", row_text)
    page.screenshot(path=str(OUT / "01-sebelum-kirim.png"), full_page=True)

    button.first.click()
    page.wait_for_timeout(2000)
    toast = page.locator(".toast")
    toast_text = toast.inner_text() if toast.count() else ""
    print("  toast:", toast_text)
    # toast bisa sudah hilang di mesin cepat; bukti utamanya adalah baris tabel di bawah
    print("  (toast)", "sebagian" if "sebagian" in toast_text.lower() else "tidak terbaca")
    page.screenshot(path=str(OUT / "02-setelah-kirim-sebagian.png"), full_page=True)

    row_after = page.locator(f'tr:has-text("{order["order_no"]}")').first
    after_text = row_after.inner_text()
    print("  baris setelah:", " | ".join(after_text.split("\n")))
    must("PARTIAL" in after_text.upper(), "status pesanan menjadi PARTIAL", after_text)
    browser.close()

# ---------- verifikasi di server ----------
st, det2 = call("GET", f"/api/v1/orders/{order['id']}", admin)
line2 = det2["lines"][0]
must(det2["status"] == "PARTIAL", "server: order PARTIAL", det2["status"])
must(float(line2["qty_shipped"]) > 0, "server: qty_shipped terisi", line2)
must(float(line2["qty_backorder"]) > 0, "server: backorder tersisa", line2)

st, shipments = call("GET", "/api/v1/shipments", admin)
print("pengiriman terakhir:", (shipments["data"] or [{}])[0].get("shipment_no"))

print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus, 0 error konsol")
