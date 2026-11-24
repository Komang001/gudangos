#!/usr/bin/env python
"""
Verifikasi UI halaman Jejak audit (dan status operasional):
  KPI backup, tabel audit, filter aksi, ekspor CSV benar-benar terunduh,
  dan tombol "Backup sekarang" menambah catatan backup di database.

  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-audit.py
"""
import csv
import io
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/audit")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def call(method, path, token=None, body=None, raw=False):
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
            payload = res.read()
            return res.status, (payload if raw else json.loads(payload or b"{}"))
    except urllib.error.HTTPError as e:
        payload = e.read()
        return e.code, (payload if raw else json.loads(payload or b"{}"))


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


_, login = call("POST", "/api/v1/auth/login", None, {"email": "admin@gudangos.local", "password": "Admin#12345"})
admin = login["token"]

_, status_before = call("GET", "/api/v1/admin/status", admin)
_, backups_before = call("GET", "/api/v1/admin/backups?limit=50", admin)
jumlah_backup_awal = len(backups_before.get("data", []))
print("backup tercatat sebelum:", jumlah_backup_awal, "| status:", status_before["backup"]["status"])

_, audit_api = call("GET", "/api/v1/audit?limit=5", admin)
must((audit_api.get("data") or []) != [], "API audit mengembalikan baris", audit_api)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1500, "height": 1000}, accept_downloads=True)
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    page.get_by_role("button", name="Jejak audit", exact=True).click()
    page.wait_for_timeout(1800)

    body = page.inner_text("body")
    body_lc = body.lower()          # label KPI di-CSS uppercase, jadi bandingkan tanpa huruf besar
    must("jejak audit" in body_lc, "halaman jejak audit terbuka")
    must("backup terakhir" in body_lc, "KPI backup terakhir tampil", body[:200])
    must("api berjalan" in body_lc, "KPI uptime API tampil")
    page.screenshot(path=str(OUT / "01-jejak-audit.png"), full_page=True)

    baris = page.locator("table tbody tr")
    must(baris.count() > 0, "tabel jejak audit berisi baris", baris.count())

    # filter aksi pertama yang tersedia
    # halaman punya beberapa <select> (gudang, periode, aksi, entitas, rentang);
    # pilih yang berisi opsi aksi audit, bukan yang pertama di halaman
    page.wait_for_timeout(800)
    pilihan = page.locator("select:has(option[value='auth.login'])")
    opsi = [o for o in pilihan.locator("option").all_inner_texts() if o and not o.startswith("semua")]
    if opsi:
        aksi = opsi[0].split(" (")[0]
        pilihan.first.select_option(value=aksi)
        page.wait_for_timeout(1500)
        teks = page.inner_text("table")
        must(aksi in teks, f"filter aksi '{aksi}' menyaring tabel", teks[:200])
    page.screenshot(path=str(OUT / "02-filter-aksi.png"), full_page=True)

    # ekspor CSV benar-benar mengunduh berkas dengan isi
    with page.expect_download() as unduhan:
        page.get_by_role("button", name="Ekspor CSV").click()
    berkas = unduhan.value
    tujuan = OUT / (berkas.suggested_filename or "audit.csv")
    berkas.save_as(str(tujuan))
    isi = tujuan.read_text(encoding="utf-8-sig", errors="replace")
    rows = list(csv.reader(io.StringIO(isi), delimiter=";"))
    must(tujuan.stat().st_size > 100, "berkas CSV terunduh dan berisi", tujuan.stat().st_size)
    must(len(rows) > 1, "CSV punya header + baris data", len(rows))
    must(any("aksi" in c.lower() for c in rows[0]), "header CSV memuat kolom aksi", rows[0][:5])

    # backup manual dari dashboard
    page.get_by_role("button", name="Backup sekarang").first.click()
    page.wait_for_timeout(4000)
    toast = page.locator(".toast")
    toast_text = toast.inner_text() if toast.count() else ""
    print("  toast:", toast_text or "(sudah hilang)")
    page.screenshot(path=str(OUT / "03-backup-dari-dashboard.png"), full_page=True)
    browser.close()

# ---------- verifikasi di server ----------
_, backups_after = call("GET", "/api/v1/admin/backups?limit=50", admin)
jumlah_backup_akhir = len(backups_after.get("data", []))
must(jumlah_backup_akhir > jumlah_backup_awal, "backup baru tercatat di database", {
    "sebelum": jumlah_backup_awal,
    "sesudah": jumlah_backup_akhir,
})
_, status_after = call("GET", "/api/v1/admin/status", admin)
must(status_after["backup"]["status"] == "AMAN", "status backup menjadi AMAN setelah backup", status_after["backup"])
must((status_after["backup"]["ukuran_byte"] or 0) > 50_000, "berkas backup berukuran wajar", status_after["backup"])

print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus, 0 error konsol")
