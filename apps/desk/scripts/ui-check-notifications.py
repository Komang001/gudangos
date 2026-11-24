#!/usr/bin/env python
"""
Verifikasi UI notifikasi:
  lonceng menampilkan jumlah belum dibaca, panel menampilkan isi yang benar,
  dan "Tandai semua" menghapus badge.

  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-notifications.py
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/notifications")).resolve()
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
supervisor = call("POST", "/api/v1/auth/login", None, {"email": "supervisor@gudangos.local", "password": "Super#12345"})[1]["token"]

site = next(s for s in call("GET", "/api/v1/sites", admin)[1]["data"] if s["code"] == "WH-JKT")
items = call("GET", "/api/v1/items?limit=200", admin)[1]["data"]
bulk = next(i for i in items if i["sku"] == "SPR-BRG-002")
_, slots = call("GET", f"/api/v1/inventory/slots?item_id={bulk['id']}", admin)
bin_loc = next((s for s in slots["data"] if float(s["qty"]) > 0), None)
must(bin_loc is not None, "ada stok untuk diajukan penyesuaian", slots)

# bersihkan notifikasi lama agar pengecekan badge pasti
call("POST", "/api/v1/notifications/read-all", admin, {})

_, adj = call("POST", "/api/v1/adjustments", admin, {
    "site_id": site["id"],
    "reason_code": "SELISIH_HITUNG",
    "note": "uji UI notifikasi",
    "lines": [{"location_id": bin_loc["location_id"], "item_id": bulk["id"], "qty_delta": -1}],
})
must(adj.get("id") is not None, "pengajuan penyesuaian dibuat", adj)
st, scan = call("POST", "/api/v1/notifications/scan", admin, {})
must(st == 200 and (scan.get("kinds", {}).get("APPROVAL_PENDING", 0) >= 1), "scan membuat notifikasi", scan)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1500, "height": 1000})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(2200)

    badge = page.locator(".bell__badge")
    must(badge.count() == 1, "lonceng menampilkan badge jumlah")
    jumlah = badge.inner_text().strip() if badge.count() else ""
    print("  badge:", jumlah)
    must(jumlah.isdigit() and int(jumlah) >= 1, "badge berisi angka >= 1", jumlah)
    page.screenshot(path=str(OUT / "01-lonceng-badge.png"))

    page.locator(".bell__button").click()
    page.wait_for_timeout(1200)
    panel = page.locator(".bell__panel")
    must(panel.count() == 1, "panel notifikasi terbuka")
    isi = panel.inner_text()
    must("Penyesuaian" in isi, "panel menampilkan notifikasi penyesuaian", isi[:200])
    must(adj["adj_no"] in isi, "nomor dokumen terlihat di notifikasi", adj["adj_no"])
    page.screenshot(path=str(OUT / "02-panel-notifikasi.png"))

    page.get_by_role("button", name="Tandai semua").click()
    page.wait_for_timeout(1800)
    page.screenshot(path=str(OUT / "03-setelah-dibaca.png"))
    sisa = page.locator(".bell__badge").count()
    must(sisa == 0, "badge hilang setelah semua ditandai", sisa)
    browser.close()

_, ringkas = call("GET", "/api/v1/notifications/summary", admin)
must(ringkas["unread"] == 0, "server: tidak ada yang belum dibaca", ringkas)

# bersihkan dokumen uji
call("POST", f"/api/v1/adjustments/{adj['id']}/reject", supervisor, {"reject_reason": "uji UI notifikasi"})

print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus, 0 error konsol")
