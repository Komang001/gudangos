#!/usr/bin/env python
"""
Verifikasi manajemen pengguna lewat dashboard (bukan API):
  buat pengguna dari form, login berhasil, nonaktifkan, aktifkan, reset password.

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-users.py
"""
import json
import subprocess
import os
import shutil
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/users")).resolve()
OUT.mkdir(parents=True, exist_ok=True)

EMAIL = "ui.operator@gudangos.local"
PASS1 = "Rahasia#2026"
PASS2 = "Ganti#202600"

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


def login(email, pw):
    return call("POST", "/api/v1/auth/login", None, {"email": email, "password": pw})


# Hapus sisa akun uji supaya skrip bisa dijalankan berulang (khusus lingkungan dev).
PSQL = os.environ.get("PSQL_BIN") or r"C:\IndustrialProgrammer\gudangos\.local\pgsql\bin\psql.exe"
DB_URL = os.environ.get("DATABASE_URL", "postgres://postgres@127.0.0.1:55432/gudangos")


def purge_test_users():
    if not os.path.exists(PSQL) and not shutil.which(PSQL):
        return
    subprocess.run(
        [
            PSQL, DB_URL, "-q", "-c",
            "delete from user_role where user_id in (select id from app_user where email like 'ui.%@gudangos.local');"
            "delete from app_user where email like 'ui.%@gudangos.local';",
        ],
        env={**os.environ, "PGPASSWORD": "postgres"},
        check=False,
        capture_output=True,
    )


purge_test_users()

# login admin untuk verifikasi langsung ke API
status, body = login("admin@gudangos.local", "Admin#12345")
admin = body["token"]

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 950})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    page.goto(ROOT + "/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)

    page.click("text=Akses & peran")
    page.wait_for_timeout(1500)
    page.screenshot(path=str(OUT / "01-halaman-pengguna.png"), full_page=True)

    print("\n== buat pengguna lewat form ==")
    page.click("text=+ Tambah pengguna")
    page.wait_for_timeout(500)
    form = page.locator(".editor--top")
    form.locator('input[placeholder="nama@gudangos.local"]').fill(EMAIL)
    form.locator('input[placeholder="Nama operator"]').fill("Operator UI")
    form.locator('input[type="password"]').fill(PASS1)
    form.locator("select").select_option(label="WH2 — Gudang Bandung")
    form.locator('label.toggle:has-text("PICKER") input').check()
    page.screenshot(path=str(OUT / "02-form-terisi.png"), full_page=True)
    form.locator('button:has-text("Simpan pengguna")').click()
    page.wait_for_timeout(2000)
    toast = page.locator(".toast")
    print("toast:", toast.inner_text() if toast.count() else "-")
    body_text = page.inner_text("body")
    print("baris pengguna muncul:", EMAIL in body_text)
    if EMAIL not in body_text:
        errors.append("pengguna baru tidak muncul di tabel")
    page.screenshot(path=str(OUT / "03-pengguna-dibuat.png"), full_page=True)

    print("\n== login sebagai pengguna baru ==")
    st, res = login(EMAIL, PASS1)
    print("login ->", st, "| wajib ganti pw:", res.get("must_change_password"))
    if st != 200:
        errors.append(f"pengguna baru tidak bisa login ({st})")
    if res.get("must_change_password") is not True:
        errors.append("must_change_password tidak true setelah dibuat dari form")

    print("\n== nonaktifkan dari tabel ==")
    row = page.locator(f'tr:has-text("{EMAIL}")').first
    row.locator('button:has-text("Nonaktifkan")').click()
    page.wait_for_timeout(1500)
    print("toast:", page.locator(".toast").inner_text() if page.locator(".toast").count() else "-")
    st2, res2 = login(EMAIL, PASS1)
    print("login setelah nonaktif ->", st2, res2.get("error", {}).get("code", ""))
    if st2 != 403:
        errors.append("akun nonaktif masih bisa login")
    page.screenshot(path=str(OUT / "04-nonaktif.png"), full_page=True)

    print("\n== aktifkan lagi ==")
    row = page.locator(f'tr:has-text("{EMAIL}")').first
    row.locator('button:has-text("Aktifkan")').click()
    page.wait_for_timeout(1500)
    st3, _ = login(EMAIL, PASS1)
    print("login setelah aktif ->", st3)
    if st3 != 200:
        errors.append("akun tidak bisa login setelah diaktifkan")

    print("\n== reset password dari tabel ==")
    row = page.locator(f'tr:has-text("{EMAIL}")').first
    row.locator('button:has-text("Reset pw")').click()
    page.wait_for_timeout(600)
    page.locator('input[placeholder="Password baru (min. 10, huruf + angka)"]').fill(PASS2)
    page.click('.editor button:has-text("Simpan")')
    page.wait_for_timeout(1800)
    print("toast:", page.locator(".toast").inner_text() if page.locator(".toast").count() else "-")
    st_old, _ = login(EMAIL, PASS1)
    st_new, res_new = login(EMAIL, PASS2)
    print("login password lama ->", st_old, "| password baru ->", st_new)
    if st_old != 401 or st_new != 200:
        errors.append("reset password tidak bekerja seperti seharusnya")
    page.screenshot(path=str(OUT / "05-reset-pw.png"), full_page=True)

    browser.close()

# bersihkan akun uji
purge_test_users()
print("\nakun uji dibersihkan")
print("screenshot:", OUT)

if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console & semua asersi lulus")
