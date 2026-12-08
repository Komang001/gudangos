#!/usr/bin/env python
"""Bukti visual + asersi standar UI: token, header tabel menempel, badge, lonceng."""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/ui-standards")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
TRANSPARAN = ("rgba(0, 0, 0, 0)", "transparent")
errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 900})
    errs = []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.on("console", lambda m: errs.append(m.text) if m.type == "error" else None)

    pg.goto(ROOT + "/desk", wait_until="networkidle")
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_timeout(2000)

    # halaman stok: tabel paling panjang
    pg.get_by_role("button", name="Stok").first.click()
    pg.wait_for_timeout(1500)
    pg.screenshot(path=str(OUT / "01-stok-atas.png"))

    # gulir 600px; tabel di DB uji bisa pendek, jadi sticky dibuktikan lewat CSS
    posisi = pg.evaluate("""() => {
      const th = document.querySelector('.table thead th');
      if (!th) return null;
      const cs = getComputedStyle(th);
      return { pos: cs.position, bg: cs.backgroundColor,
               top: Math.round(th.getBoundingClientRect().top) };
    }""")
    must(posisi is not None, "halaman stok punya tabel", posisi)
    must(bool(posisi) and posisi["pos"] == "sticky", "header tabel memakai position: sticky", posisi)
    must(bool(posisi) and posisi["bg"] not in TRANSPARAN, "header tabel punya latar (tidak tembus)",
         posisi["bg"] if posisi else None)

    bisa_gulir = pg.evaluate(
        "() => document.documentElement.scrollHeight > window.innerHeight + 240"
    )
    if bisa_gulir:
        # arahkan kursor ke area konten dulu: sejak sidebar punya gulir sendiri, roda mouse
        # di atas sidebar akan menggulir menu (perilaku yang diinginkan), bukan halaman.
        pg.mouse.move(pg.viewport_size["width"] // 2, pg.viewport_size["height"] // 2)
        pg.mouse.wheel(0, 600)
        pg.wait_for_timeout(500)
        setelah = pg.evaluate(
            "() => Math.round(document.querySelector('.table thead th').getBoundingClientRect().top)"
        )
        print("  thead setelah digulir, top =", setelah)
        must(0 <= setelah <= 12, "header benar-benar menempel di tepi atas saat digulir", setelah)
        pg.screenshot(path=str(OUT / "02-stok-digulir-header-menempel.png"))
    else:
        print("  catatan: tabel pendek (halaman tidak bisa digulir) — sticky dibuktikan lewat CSS")
        pg.screenshot(path=str(OUT / "02-stok-header-sticky-css.png"))

    # token terbaca dari CSS yang benar-benar disajikan
    tokens = pg.evaluate("""() => {
      const s = getComputedStyle(document.documentElement);
      return ['--panel','--pos','--neg','--warn','--sp-3','--fs-md','--r-sm','--hover']
        .map(k => k + '=' + s.getPropertyValue(k).trim());
    }""")
    print("token:", tokens)
    ada = all(t.split('=')[1] for t in tokens)
    must(ada, "token desain tersedia di :root", tokens)

    # badge status memakai token (warna latar bukan transparan)
    pg.get_by_role("button", name="Pesanan").first.click()
    pg.wait_for_timeout(1500)
    badge = pg.evaluate("""() => {
      const el = document.querySelector('.table .status');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { text: el.textContent.trim(), bg: cs.backgroundColor, color: cs.color };
    }""")
    print("badge:", badge)
    must(bool(badge) and badge["bg"] not in TRANSPARAN,
         "badge status punya latar (token terpakai)")
    pg.screenshot(path=str(OUT / "03-pesanan-badge.png"))

    # lonceng: latar tombol tidak transparan (bug var(--card) yang diperbaiki)
    bell = pg.evaluate("""() => {
      const el = document.querySelector('.bell__button');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, w: Math.round(el.getBoundingClientRect().width) };
    }""")
    print("lonceng:", bell)
    must(bool(bell) and bell["bg"] not in TRANSPARAN, "tombol lonceng punya latar panel", bell)

    b.close()

must(not errs, "tidak ada error konsol", errs[:5])
print("screenshot:", OUT)

if errors:
    print("\nMASALAH:")
    for e in errors:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus")
