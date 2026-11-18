#!/usr/bin/env python
"""
Verifikasi halaman "Akses & peran" di dashboard:
  - matriks izin benar-benar dibaca dari database
  - mencentang izin menulis ke role_permission (dicek ulang lewat API)
  - membuat role baru dari UI
  - pengguna tanpa user.manage tidak bisa mengubah (checkbox disabled)

Pakai:
  C:\\IndustrialProgrammer\\DispatchAssistant\\.venv\\Scripts\\python.exe apps/desk/scripts/ui-check-rbac.py
"""
import json
import os
import sys
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
BASE = ROOT + "/desk"
OUT = Path(os.environ.get("UI_OUT", ".local/screens/rbac")).resolve()
OUT.mkdir(parents=True, exist_ok=True)

errors: list[str] = []


def call(method: str, path: str, token: str | None = None, body=None):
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


def login_api(email, password):
    status, body = call("POST", "/api/v1/auth/login", None, {"email": email, "password": password})
    assert status == 200, body
    return body["token"]


def ui_login(page, email, password):
    page.goto(BASE, wait_until="networkidle")
    page.fill('input[autocomplete="username"]', email)
    page.fill('input[autocomplete="current-password"]', password)
    page.click('button[type="submit"]')
    page.wait_for_timeout(1800)


admin_token = login_api("admin@gudangos.local", "Admin#12345")
_, roles_before = call("GET", "/api/v1/rbac/roles", admin_token)
auditor = next(r for r in roles_before["data"] if r["code"] == "AUDITOR")
had_report_read = "report.read" in auditor["permissions"]
print("AUDITOR sebelum:", "report.read" if had_report_read else "tanpa report.read")

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 940})
    page.on("console", lambda m: errors.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))

    print("\n== admin ==")
    ui_login(page, "admin@gudangos.local", "Admin#12345")
    page.click("text=Akses & peran")
    page.wait_for_timeout(2000)
    page.screenshot(path=str(OUT / "01-matriks-admin.png"), full_page=True)

    boxes = page.locator(".table--matrix input[type=checkbox]")
    total = boxes.count()
    print("checkbox matriks:", total)
    enabled = sum(1 for i in range(total) if boxes.nth(i).is_enabled())
    print("checkbox aktif (bisa diubah):", enabled)
    if enabled < 50:
        errors.append("terlalu sedikit checkbox yang aktif untuk admin")
    if enabled == total:
        errors.append("role ADMIN seharusnya tidak bisa diubah")

    # baris izin report.read di kolom AUDITOR
    headers = page.evaluate("() => [...document.querySelectorAll('.table--matrix thead th')].map(t => t.innerText.trim())")
    print("kolom:", headers)
    role_idx = next(i for i, h in enumerate(headers) if h.startswith("AUDITOR"))
    target = page.locator('tr:has-text("report.read")').first.locator("td.matrix__cell").nth(role_idx - 1).locator("input")
    target.click()
    page.wait_for_timeout(1500)
    toast = page.locator(".toast")
    print("toast:", toast.inner_text() if toast.count() else "-")
    page.screenshot(path=str(OUT / "02-sesudah-centang.png"), full_page=True)

    # role baru dari UI
    page.fill('input[placeholder="KODE"]', "UI_RBAC")
    page.fill('input[placeholder="Nama role"]', "Role dari UI")
    page.click('button:has-text("Buat")')
    page.wait_for_timeout(1800)
    body_text = page.inner_text("body")
    print("role UI_RBAC muncul di tabel:", "UI_RBAC" in body_text)
    if "UI_RBAC" not in body_text:
        errors.append("role baru tidak muncul di daftar")
    page.screenshot(path=str(OUT / "03-role-baru.png"), full_page=True)

    print("\n== supervisor (tanpa user.manage) ==")
    page.click("text=Keluar")
    page.wait_for_timeout(800)
    ui_login(page, "supervisor@gudangos.local", "Super#12345")
    page.click("text=Akses & peran")
    page.wait_for_timeout(1800)
    read_only = page.locator(".table--matrix input[type=checkbox]")
    read_only_count = read_only.count()
    read_only_enabled = sum(1 for i in range(read_only_count) if read_only.nth(i).is_enabled())
    print("checkbox terlihat:", read_only_count, "| bisa diubah:", read_only_enabled)
    print("ada catatan hanya-lihat:", "hanya bisa melihat" in page.inner_text("body"))
    if read_only_enabled != 0:
        errors.append("supervisor seharusnya tidak bisa mengubah izin")
    page.screenshot(path=str(OUT / "04-supervisor-readonly.png"), full_page=True)

    browser.close()

print("\n== verifikasi balik ke database ==")
_, roles_after = call("GET", "/api/v1/rbac/roles", admin_token)
auditor_after = next(r for r in roles_after["data"] if r["code"] == "AUDITOR")
now_has = "report.read" in auditor_after["permissions"]
print("AUDITOR sekarang punya report.read:", now_has, "(sebelumnya:", had_report_read, ")")
if now_has == had_report_read:
    errors.append("centang di UI tidak mengubah role_permission")

created = next((r for r in roles_after["data"] if r["code"] == "UI_RBAC"), None)
print("role UI_RBAC di database:", bool(created), created["id"] if created else "")

# kembalikan keadaan semula
call("PUT", f"/api/v1/rbac/roles/{auditor['id']}", admin_token, {"permissions": auditor["permissions"]})
if created:
    call("DELETE", f"/api/v1/rbac/roles/{created['id']}", admin_token)
_, roles_final = call("GET", "/api/v1/rbac/roles", admin_token)
final_auditor = next(r for r in roles_final["data"] if r["code"] == "AUDITOR")
print("dipulihkan — AUDITOR punya report.read:", "report.read" in final_auditor["permissions"])
print("role uji terhapus:", not any(r["code"] == "UI_RBAC" for r in roles_final["data"]))

print("\nscreenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors[:10]:
        print(" -", e)
    sys.exit(1)
print("tidak ada error console & semua asersi lulus")
