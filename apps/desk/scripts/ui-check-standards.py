#!/usr/bin/env python
"""Bukti visual: header tabel menempel saat digulir + token warna konsisten."""
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(".local/screens/ui-standards").resolve()
OUT.mkdir(parents=True, exist_ok=True)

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

    # gulir 520px lalu pastikan thead masih terlihat di dalam viewport
    pg.mouse.wheel(0, 520)
    pg.wait_for_timeout(600)
    box = pg.evaluate("""() => {
      const th = document.querySelector('.table thead th');
      if (!th) return null;
      const r = th.getBoundingClientRect();
      const cs = getComputedStyle(th);
      return { top: Math.round(r.top), height: Math.round(r.height), pos: cs.position,
               bg: cs.backgroundColor };
    }""")
    print("thead saat digulir:", box)
    ok = box and box["pos"] == "sticky" and 0 <= box["top"] <= 120
    print(("  ok   " if ok else "  FAIL ") + "header tabel menempel di atas saat halaman digulir")
    pg.screenshot(path=str(OUT / "02-stok-digulir-header-menempel.png"))

    # token terbaca dari CSS yang benar-benar disajikan
    tokens = pg.evaluate("""() => {
      const s = getComputedStyle(document.documentElement);
      return ['--panel','--pos','--neg','--warn','--sp-3','--fs-md','--r-sm','--hover']
        .map(k => k + '=' + s.getPropertyValue(k).trim());
    }""")
    print("token:", tokens)
    ada = all(t.split('=')[1] for t in tokens)
    print(("  ok   " if ada else "  FAIL ") + "token desain tersedia di :root")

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
    print(("  ok   " if badge and badge["bg"] not in ("rgba(0, 0, 0, 0)", "transparent") else "  FAIL ")
          + "badge status punya latar (token terpakai)")
    pg.screenshot(path=str(OUT / "03-pesanan-badge.png"))

    # lonceng: latar tombol tidak transparan (bug var(--card) yang diperbaiki)
    bell = pg.evaluate("""() => {
      const el = document.querySelector('.bell__button');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, w: Math.round(el.getBoundingClientRect().width) };
    }""")
    print("lonceng:", bell)
    print(("  ok   " if bell and bell["bg"] != "rgba(0, 0, 0, 0)" else "  FAIL ")
          + "tombol lonceng punya latar panel")

    b.close()
    print("error konsol:", errs[:5] if errs else "tidak ada")
    print("screenshot:", OUT)
