#!/usr/bin/env python
"""
Verifikasi grafik Ringkasan:
  - grafik pergerakan 14 hari tampil (14 kolom batang)
  - grafik umur persetujuan / komposisi tampil
  - setiap grafik bisa dibaca mesin (role=img + aria-label, atau hbar dengan angka)
  - tidak ada error konsol
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")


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
OUT = Path(os.environ.get("UI_OUT", ".local/screens/charts")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


# --- siapkan satu pengajuan PENDING supaya grafik umur persetujuan punya isi ---
_, login = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = login["token"]
site = next(s for s in call("GET", "/api/v1/sites", admin)[1]["data"] if s["code"] == "WH-JKT")
items = call("GET", "/api/v1/items?limit=200", admin)[1]["data"]
barang = next((i for i in items if i["sku"] == "SPR-BRG-002"), items[0])
slots = call("GET", f"/api/v1/inventory/slots?item_id={barang['id']}", admin)[1]["data"]
bin_loc = next((x for x in slots if float(x["qty"]) > 0), slots[0] if slots else None)
adj = {}
if bin_loc:
    st, adj = call("POST", "/api/v1/adjustments", admin, {
        "site_id": site["id"],
        "reason_code": "SELISIH_HITUNG",
        "note": "uji grafik ringkasan",
        "lines": [{"location_id": bin_loc["location_id"], "item_id": barang["id"], "qty_delta": 0.01}],
    })
    must(st == 201 and adj.get("id"), "dokumen penyesuaian dibuat untuk uji grafik", adj)

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 1100})
    konsol: list[str] = []
    pg.on("pageerror", lambda e: konsol.append(str(e)))
    pg.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)

    pg.goto(ROOT + "/desk", wait_until="networkidle")
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_timeout(2500)

    # ---- grafik pergerakan
    kolom = pg.locator(".chart__col")
    must(kolom.count() == 14, "grafik pergerakan punya 14 kolom (14 hari)", kolom.count())

    plot = pg.locator(".chart__plot").first
    aria = plot.get_attribute("aria-label") or ""
    must("total masuk" in aria.lower() and "unit" in aria, "grafik punya ringkasan teks untuk pembaca layar", aria[:120])

    judul = pg.locator(".chart__bar[title]").first.get_attribute("title") or ""
    must("masuk" in judul and "unit" in judul, "batang punya tooltip angka", judul)

    tinggi = pg.evaluate("""() => {
      const bars = [...document.querySelectorAll('.chart__bar')];
      return { jumlah: bars.length, ada_tinggi: bars.some(b => b.style.height && b.style.height !== '0%') };
    }""")
    # hari tanpa nilai tidak digambar (batang 0 akan menyesatkan), jadi jumlahnya <= 2 x 14
    must(1 <= tinggi["jumlah"] <= 28, "batang tergambar secukupnya (tanpa batang nol)", tinggi)
    must(tinggi["ada_tinggi"], "setidaknya satu batang punya tinggi (data nyata)", tinggi)

    # ---- komposisi pergerakan
    hbar = pg.locator(".hbar")
    must(hbar.count() >= 2, "komposisi pergerakan tergambar", hbar.count())
    pg.screenshot(path=str(OUT / "01-ringkasan-grafik.png"), full_page=True)

    # ---- umur persetujuan
    teks = pg.inner_text("body")
    must("Umur persetujuan stok" in teks, "panel umur persetujuan ada di halaman", teks[:80])
    if adj.get("id"):
        umur = pg.locator(".card").nth(1)
        isi = umur.inner_text()
        bars = umur.locator(".hbar__fill").count()
        must(bars == 4, "grafik umur menampilkan empat ember", bars)
        must("menunggu" in isi.lower() and "jam" in isi, "grafik umur menyebut jumlah & umur terlama", isi[:120])
        umur.screenshot(path=str(OUT / "02-umur-persetujuan.png"))

    # ---- token: batang memakai warna token, bukan hitam default
    warna = pg.evaluate("""() => {
      const b = document.querySelector('.chart__bar--in');
      const o = document.querySelector('.chart__bar--out');
      return { masuk: b ? getComputedStyle(b).backgroundColor : null,
               keluar: o ? getComputedStyle(o).backgroundColor : null };
    }""")
    must(warna["masuk"] not in (None, "rgba(0, 0, 0, 0)") and warna["keluar"] not in (None, "rgba(0, 0, 0, 0)"),
         "batang memakai warna dari token", warna)

    b.close()

if adj.get("id"):
    _, spv = call("POST", "/api/v1/auth/login", None, {"email": "supervisor@gudangos.local", "password": "Super#12345"})
    call("POST", f"/api/v1/adjustments/{adj['id']}/reject", spv["token"], {"reject_reason": "selesai uji grafik"})

must(not konsol, "tidak ada error konsol", konsol[:5])
print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus")
