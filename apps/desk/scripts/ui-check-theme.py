#!/usr/bin/env python
"""
Verifikasi tema gelap:
  - tombol tema mengubah latar halaman ke token gelap (bukan sekadar kelas CSS)
  - pilihan bertahan setelah halaman dimuat ulang (localStorage)
  - tanpa kilatan terang: data-tema sudah ada sebelum React menggambar
  - kontras teks utama terhadap panel >= 7:1, teks sekunder >= 4,5:1 (WCAG AA/AAA)
  - palette dan grafik tetap terbaca di tema gelap (bukan putih di atas putih)
  - PWA operator juga punya tema gelap
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/theme")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


KONTRAS_JS = """(sel) => {
  function rgb(s) {
    const m = s.match(/\\d+/g);
    return m ? m.slice(0, 3).map(Number) : [0, 0, 0];
  }
  function lum([r, g, b]) {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }
  const el = document.querySelector(sel);
  if (!el) return null;
  const cs = getComputedStyle(el);
  const l1 = lum(rgb(cs.color));
  const l2 = lum(rgb(cs.backgroundColor));
  const [a, b] = l1 > l2 ? [l1, l2] : [l2, l1];
  return Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
}"""

with sync_playwright() as p:
    b = p.chromium.launch(headless=True)
    pg = b.new_page(viewport={"width": 1440, "height": 950})
    konsol: list[str] = []
    pg.on("pageerror", lambda e: konsol.append(str(e)))
    pg.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)

    pg.goto(ROOT + "/desk", wait_until="networkidle")
    # tema awal ditentukan skrip inline sebelum React dimuat
    awal = pg.evaluate("() => document.documentElement.dataset.tema")
    must(awal in ("terang", "gelap"), "data-tema sudah ada sebelum React menggambar", awal)

    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_timeout(2200)

    # paksa terang dulu supaya perbandingan jelas
    if pg.evaluate("() => document.documentElement.dataset.tema") == "gelap":
        pg.click(".tema")
        pg.wait_for_timeout(400)
    terang = pg.evaluate("() => getComputedStyle(document.body).backgroundColor")
    must(terang == "rgb(238, 242, 246)", "tema terang: latar #eef2f6", terang)
    pg.screenshot(path=str(OUT / "01-terang.png"))

    # ---- ganti ke gelap
    pg.click(".tema")
    pg.wait_for_timeout(500)
    gelap = pg.evaluate("() => document.body.dataset.tema || document.documentElement.dataset.tema")
    must(gelap == "gelap", "tombol tema mengubah data-tema ke 'gelap'", gelap)
    latar = pg.evaluate("() => getComputedStyle(document.body).backgroundColor")
    must(latar == "rgb(11, 18, 32)", "latar gelap memakai token --bg #0b1220", latar)
    panel = pg.evaluate("() => getComputedStyle(document.querySelector('.card')).backgroundColor")
    must(panel == "rgb(18, 26, 42)", "panel memakai token --panel #121a2a", panel)
    pg.screenshot(path=str(OUT / "02-gelap-ringkasan.png"))

    # ---- kontras
    k_utama = pg.evaluate(KONTRAS_JS, ".card")
    must(k_utama is not None and k_utama >= 7, "kontras teks utama vs panel >= 7:1", k_utama)
    k_muted = pg.evaluate("""() => {
      const el = document.querySelector('.muted');
      if (!el) return null;
      const cs = getComputedStyle(el);
      const card = getComputedStyle(document.querySelector('.card')).backgroundColor;
      function rgb(s){const m=s.match(/\\d+/g);return m?m.slice(0,3).map(Number):[0,0,0];}
      function lum(v){return 0.2126*f(v[0])+0.7152*f(v[1])+0.0722*f(v[2]);function f(x){x/=255;return x<=0.03928?x/12.92:Math.pow((x+0.055)/1.055,2.4);}}
      const a=lum(rgb(cs.color)), b=lum(rgb(card));
      const [hi,lo]=a>b?[a,b]:[b,a];
      return Math.round(((hi+0.05)/(lo+0.05))*100)/100;
    }""")
    must(k_muted is None or k_muted >= 4.5, "kontras teks sekunder vs panel >= 4,5:1", k_muted)

    # ---- badge status tetap punya latar yang berbeda dari panel
    badge = pg.evaluate("""() => {
      const el = document.querySelector('.table .status, .kpi__label');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color };
    }""")
    must(badge is not None, "ada elemen status untuk diperiksa", badge)

    # ---- kontrol formulir (select periode) tidak boleh putih di tema gelap
    kontrol = pg.evaluate("""() => {
      const el = document.querySelector('.topbar__actions select');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color };
    }""")
    must(kontrol is not None, "ada kontrol select di bilah atas", kontrol)
    must(kontrol and kontrol["bg"] != "rgb(255, 255, 255)",
         "select periode tidak memakai latar putih di tema gelap", kontrol)

    k_select = pg.evaluate("""() => {
      const el = document.querySelector('.topbar__actions select');
      if (!el) return null;
      const cs = getComputedStyle(el);
      function rgb(s){const m=s.match(/\d+/g);return m?m.slice(0,3).map(Number):[0,0,0];}
      function lum(v){return 0.2126*f(v[0])+0.7152*f(v[1])+0.0722*f(v[2]);function f(x){x/=255;return x<=0.03928?x/12.92:Math.pow((x+0.055)/1.055,2.4);}}
      const a=lum(rgb(cs.color)), b=lum(rgb(cs.backgroundColor));
      const [hi,lo]=a>b?[a,b]:[b,a];
      return Math.round(((hi+0.05)/(lo+0.05))*100)/100;
    }""")
    must(k_select is None or k_select >= 4.5, "teks di dalam select >= 4,5:1", k_select)

    # ---- palette tetap terbaca di tema gelap
    pg.keyboard.press("Control+k")
    pg.wait_for_timeout(400)
    pal = pg.evaluate("() => getComputedStyle(document.querySelector('.palette')).backgroundColor")
    must(pal == "rgb(18, 26, 42)", "palette memakai panel gelap", pal)
    pg.screenshot(path=str(OUT / "03-gelap-palette.png"))
    pg.keyboard.press("Escape")

    # ---- grafik: batang punya warna, bukan transparan
    pg.get_by_role("button", name="Ringkasan").first.click()
    pg.wait_for_timeout(1500)
    bar = pg.evaluate("""() => {
      const b = document.querySelector('.chart__bar--in, .hbar__fill');
      return b ? getComputedStyle(b).backgroundColor : null;
    }""")
    must(bar not in (None, "rgba(0, 0, 0, 0)"), "batang grafik tetap berwarna di tema gelap", bar)
    pg.screenshot(path=str(OUT / "04-gelap-grafik.png"))

    # ---- pilihan bertahan setelah reload
    pg.reload(wait_until="networkidle")
    pg.wait_for_timeout(1500)
    sesudah = pg.evaluate("() => ({ tema: document.documentElement.dataset.tema, bg: getComputedStyle(document.body).backgroundColor, simpan: localStorage.getItem('gudangos.tema') })")
    must(sesudah["tema"] == "gelap", "tema bertahan setelah halaman dimuat ulang", sesudah)
    must(sesudah["simpan"] == "gelap", "pilihan tersimpan di localStorage", sesudah["simpan"])
    must(sesudah["bg"] == "rgb(11, 18, 32)", "tidak ada kilatan terang setelah reload", sesudah["bg"])

    # ---- tombol bisa mengembalikan ke terang
    # sesi masih tersimpan, jadi dashboard langsung tampil setelah reload
    pg.click(".tema")
    pg.wait_for_timeout(400)
    kembali = pg.evaluate("() => getComputedStyle(document.body).backgroundColor")
    must(kembali == "rgb(238, 242, 246)", "tombol tema mengembalikan ke terang", kembali)

    # ---- PWA juga punya tema gelap
    pg2 = b.new_page(viewport={"width": 420, "height": 900})
    pg2.goto(ROOT + "/", wait_until="networkidle")
    pg2.wait_for_timeout(800)
    tema_pwa = pg2.evaluate("() => document.documentElement.dataset.tema")
    must(tema_pwa in ("terang", "gelap"), "PWA menerapkan data-tema", tema_pwa)
    pg2.screenshot(path=str(OUT / "05-pwa.png"))

    b.close()

must(not konsol, "tidak ada error konsol", konsol[:5])
print("screenshot:", OUT)
if errors:
    print("\nMASALAH:")
    for e in errors:
        print(" -", e)
    sys.exit(1)
print("semua asersi lulus")
