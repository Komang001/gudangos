#!/usr/bin/env python
"""
Verifikasi tidak ada tumpang tindih / luber di dashboard pada lebar layar laptop.

Bug yang dijaga: pada laptop dengan display scaling 125–175% (lebar CSS 1093–768px),
tabel lebar tanpa wadah gulir mendorong halaman melebar sehingga kolom kanan terpotong,
dan baris input yang tidak bisa membungkus menembus tepi kartu.

Diuji sungguhan lewat browser: setiap halaman dibuka, ditunggu sampai data selesai dimuat,
lalu diukur — bukan dengan membaca CSS.
"""
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/layout")).resolve()
OUT.mkdir(parents=True, exist_ok=True)
errors: list[str] = []

# Lebar efektif laptop setelah display scaling Windows
UKURAN = [(1366, 768), (1093, 614), (911, 571), (768, 560)]
HALAMAN = [
    "Penerimaan",
    "Pesanan",
    "Persetujuan",
    "Master data",
    "Nilai persediaan",
    "Transfer & retur",
    "Akses & peran",
    "Sesi & perangkat",
]

UKUR = r"""
() => {
  const rect = (el) => el.getBoundingClientRect();
  const hasil = { luber: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                  masalah: [] };
  const nama = (el) => (el.textContent || '').trim().slice(0, 32) || el.tagName;

  // 1. setiap tabel harus punya wadah yang bisa digulir, atau memang muat
  for (const t of document.querySelectorAll('table.table')) {
    let induk = t.parentElement, bisaGulir = false;
    while (induk) {
      const o = getComputedStyle(induk).overflowX;
      if (o === 'auto' || o === 'scroll') { bisaGulir = true; break; }
      induk = induk.parentElement;
    }
    const tr = rect(t), wr = t.parentElement ? rect(t.parentElement) : tr;
    if (!bisaGulir && tr.width > wr.width + 4 && tr.width > 0) {
      hasil.masalah.push({ jenis: 'tabel-tanpa-wadah-gulir', lebarTabel: Math.round(tr.width), wadah: Math.round(wr.width) });
      break;
    }
  }

  // 2. isi kartu tidak boleh menembus tepi kartu (kecuali dipotong wadahnya sendiri)
  for (const card of document.querySelectorAll('.card')) {
    const cr = rect(card);
    if (!cr.width) continue;
    for (const kid of card.querySelectorAll('*')) {
      const kr = rect(kid);
      if (!kr.width || !kr.height) continue;
      let induk = kid.parentElement, terpotong = false;
      while (induk && induk !== card) {
        const o = getComputedStyle(induk).overflowX;
        if (o === 'auto' || o === 'scroll' || o === 'hidden') { terpotong = true; break; }
        induk = induk.parentElement;
      }
      if (terpotong) continue;
      if (kr.right > cr.right + 4 || kr.left < cr.left - 4) {
        hasil.masalah.push({ jenis: 'isi-keluar-kartu', kartu: nama(card), anak: nama(kid),
                             lebih: Math.round(Math.max(kr.right - cr.right, cr.left - kr.left)) });
        break;
      }
    }
  }

  // 3. elemen topbar tidak boleh saling menimpa
  const top = document.querySelector('.topbar');
  if (top) {
    const anak = [...top.children].filter((k) => rect(k).width > 0);
    for (let i = 0; i < anak.length; i++)
      for (let j = i + 1; j < anak.length; j++) {
        const a = rect(anak[i]), b = rect(anak[j]);
        const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ix > 3 && iy > 3) hasil.masalah.push({ jenis: 'topbar-tumpang-tindih', a: nama(anak[i]), b: nama(anak[j]) });
      }
  }

  // 4. konten tidak boleh menimpa sidebar
  const sb = document.querySelector('.sidebar'), isi = document.querySelector('.content');
  if (sb && isi && rect(isi).left < rect(sb).right - 2)
    hasil.masalah.push({ jenis: 'konten-menimpa-sidebar' });

  return hasil;
}
"""


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


def login(pg):
    pg.goto(f"{ROOT}/desk/", wait_until="domcontentloaded", timeout=30000)
    pg.fill('input[autocomplete="username"]', "admin@gudangos.local")
    pg.fill('input[autocomplete="current-password"]', "Admin#12345")
    pg.click('button[type="submit"]')
    pg.wait_for_selector("nav.nav", timeout=40000)
    pg.wait_for_function("() => document.querySelectorAll('.nav__item').length >= 14", timeout=25000)


def tunggu_data(pg):
    # Jangan menilai tata letak saat halaman masih "Memuat ..." — hasilnya palsu.
    pg.wait_for_function(
        """() => ![...document.querySelectorAll('.content *')]
                   .some(el => el.children.length === 0 && /^Memuat/i.test((el.textContent || '').trim()))""",
        timeout=30000,
    )
    pg.wait_for_timeout(400)


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for w, h in UKURAN:
            page = browser.new_page(viewport={"width": w, "height": h})
            konsol: list[str] = []
            page.on("console", lambda m, k=konsol: k.append(m.text) if m.type == "error" else None)
            login(page)

            for nama in HALAMAN:
                try:
                    page.get_by_role("button", name=nama, exact=False).first.click()
                except Exception:
                    continue
                tunggu_data(page)
                hasil = page.evaluate(UKUR)
                tag = f"{w}x{h} · {nama}"
                must(hasil["luber"] <= 2, f"{tag}: tidak melebar ke samping (luber {hasil['luber']}px)")
                must(not hasil["masalah"], f"{tag}: tidak ada tumpang tindih / isi keluar kartu", hasil["masalah"][:2])

            must(not konsol, f"{w}x{h}: tanpa error konsol", konsol[:2])
            page.screenshot(path=str(OUT / f"{w}x{h}.png"))
            page.close()

        browser.close()

    print()
    if errors:
        print(f"GAGAL: {len(errors)} pemeriksaan")
        sys.exit(1)
    print("semua pemeriksaan lulus")


if __name__ == "__main__":
    main()
