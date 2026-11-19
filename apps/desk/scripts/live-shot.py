"""Tangkap layar dashboard setelah login (bukti tampil di mesin ini)."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = os.environ.get("UI_BASE", "http://127.0.0.1:8080") + "/desk"
OUT = Path(".local/screens/live").resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors = []

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    page = b.new_page(viewport={"width": 1500, "height": 940})
    page.on("console", lambda m: errors.append(f"{m.type}: {m.text}") if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
    page.goto(ROOT, wait_until="networkidle")
    page.screenshot(path=str(OUT / "01-login.png"))
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click('button[type="submit"]')
    page.wait_for_timeout(2200)
    page.screenshot(path=str(OUT / "02-ringkasan.png"), full_page=True)
    print("judul halaman:", page.title())
    print("menu terlihat:", [t.strip() for t in page.locator("nav button").all_inner_texts()][:12])
    print("kpi:", [t.strip().replace("\n", " ") for t in page.locator(".kpi").all_inner_texts()][:4])
    b.close()

print("error konsol:", errors if errors else "tidak ada")
print("screenshot:", OUT)
