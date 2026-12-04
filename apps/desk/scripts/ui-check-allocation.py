#!/usr/bin/env python
"""
Verifikasi halaman "Urutan pengambilan" (FEFO / FIFO / LIFO) di dashboard.

Yang diperiksa — semuanya lewat browser, bukan dengan membaca kode:
  1. menu "Urutan ambil" membuka halaman dan judulnya benar
  2. pencarian barang lalu "Bandingkan" menampilkan tiga kolom strategi
  3. kolom strategi aktif bertanda "dipakai sekarang", dan angkanya berupa angka (bukan kosong)
  4. kotak pilih strategi ada untuk admin dan menyimpan pilihan ke server
  5. tidak ada error konsol

Jalankan setelah `npm run build` di apps/desk dan API hidup:
    python apps/desk/scripts/ui-check-allocation.py
"""
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = os.environ.get("API_BASE", "http://127.0.0.1:8080")
OUT = Path(os.environ.get("UI_OUT", ".local/screens/alokasi")).resolve()
OUT.mkdir(parents=True, exist_ok=True)

errors: list[str] = []


def must(cond, label, extra=""):
    print(("  ok   " if cond else "  FAIL ") + label, "" if cond else extra)
    if not cond:
        errors.append(label)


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


status, login = call("POST", "/api/v1/auth/login", body={"email": "admin@gudangos.local", "password": "Admin#12345"})
if status != 200:
    print("login gagal:", status, login)
    sys.exit(1)
token = login["token"]
_, sites = call("GET", "/api/v1/sites", token)
site_id = sites["data"][0]["id"]

# barang contoh: pakai yang punya stok (seed demo menyediakan SPR-BRG-002)
_, items = call("GET", "/api/v1/items?q=SPR&limit=1", token)
sku = items["data"][0]["sku"] if items.get("data") else ""


def skenario(pw):
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={"width": 1440, "height": 1000})
    konsol: list[str] = []
    page.on("console", lambda m: konsol.append(m.text) if m.type == "error" else None)

    page.goto(f"{ROOT}/desk", wait_until="networkidle")
    page.fill('input[autocomplete="username"]', "admin@gudangos.local")
    page.fill('input[autocomplete="current-password"]', "Admin#12345")
    page.click("button[type=submit]")
    page.wait_for_selector("nav.nav", timeout=15000)

    page.get_by_role("button", name="Urutan ambil").click()
    page.wait_for_selector("[data-testid=alokasi]", timeout=10000)
    must(page.get_by_role("heading", name="Urutan pengambilan").count() > 0, "menu Urutan ambil membuka halaman")

    kartu_hal = page.locator("[data-testid=alokasi]")
    kartu_hal.locator("[aria-label='Cari barang untuk dibandingkan']").fill(sku or "SPR")
    kartu_hal.get_by_role("button", name="Cari", exact=True).click()
    page.wait_for_selector("[data-testid=hasil-cari] .chip", timeout=10000)
    page.locator("[data-testid=hasil-cari] .chip").first.click()
    page.wait_for_selector("[data-testid=tabel-urutan]", timeout=10000)

    kartu = page.locator("[data-testid=tabel-urutan] [data-strategi]")
    must(kartu.count() == 3, "tiga kolom strategi tampil", kartu.count())

    for nama in ("FEFO", "FIFO", "LIFO"):
        isi = page.locator(f"[data-testid=tabel-urutan] [data-strategi={nama}] tbody tr").first.inner_text()
        must(bool(isi.strip()), f"kolom {nama} berisi baris stok", isi)

    aktif = page.locator("[data-strategi].card--aktif")
    must(aktif.count() == 1, "tepat satu kolom ditandai aktif", aktif.count())
    must("dipakai sekarang" in aktif.inner_text(), "kolom aktif memuat penanda 'dipakai sekarang'")

    kotak = page.locator("[data-testid=pilih-strategi]")
    must(kotak.count() == 1, "admin melihat pilihan strategi")

    # ganti ke FIFO lalu kembali ke FEFO, buktikan tersimpan di server
    pilih = page.locator("[aria-label='Strategi pengambilan']")
    pilih.select_option("FIFO")
    kartu_hal.get_by_role("button", name="Simpan strategi").click()
    page.wait_for_selector(".ok, .error", timeout=10000)
    must("FIFO" in page.locator(".ok").first.inner_text(), "pesan simpan menyebut strategi FIFO", page.locator(".ok").first.inner_text())

    _, pol = call("GET", f"/api/v1/allocation/policy?site_id={site_id}", token)
    must(pol.get("strategy") == "FIFO", "server menyimpan strategi FIFO", pol.get("strategy"))

    pilih.select_option("FEFO")
    kartu_hal.get_by_role("button", name="Simpan strategi").click()
    page.wait_for_timeout(800)
    _, pol2 = call("GET", f"/api/v1/allocation/policy?site_id={site_id}", token)
    must(pol2.get("strategy") == "FEFO", "strategi dikembalikan ke FEFO", pol2.get("strategy"))

    page.screenshot(path=str(OUT / "01-urutan-pengambilan.png"), full_page=True)

    # --- lot kedaluwarsa: penanda & izin -----------------------------------
    # Cari barang yang lot-nya benar-benar punya tanggal kedaluwarsa. Di database uji yang
    # baru dimigrasi belum tentu ada; kalau tidak ada, penanda dilewati dengan catatan —
    # pembuktian algoritmanya ada di smoke-allocation (yang membuat lot lewat & aman sendiri).
    _, expiring = call("GET", f"/api/v1/inventory/expiring?days=365&site_id={site_id}", token)
    lot_exp = [d for d in (expiring.get("data") or []) if d.get("expiry_date")]
    if not lot_exp:
        print("  lewat  tidak ada lot ber-tanggal kedaluwarsa di database ini — penanda dilewati")
    else:
        kartu_hal.locator("[aria-label='Cari barang untuk dibandingkan']").fill(lot_exp[0]["sku"])
        kartu_hal.get_by_role("button", name="Cari", exact=True).click()
        page.wait_for_selector("[data-testid=hasil-cari] .chip", timeout=10000)
        page.locator("[data-testid=hasil-cari] .chip").first.click()
        page.wait_for_selector("[data-testid=tabel-urutan]", timeout=10000)

        badge = page.locator("[data-strategi] .badge--bad, [data-strategi] .badge--warn").first
        must(badge.count() > 0, "lot berkedaluwarsa ditandai di tabel", badge.count())
        if badge.count() > 0:
            must("lewat" in badge.inner_text() or "hari" in badge.inner_text(), "penanda menyebut sisa/lewat hari", badge.inner_text())

    izin = page.locator("[data-testid=izinkan-kedaluwarsa] input[type=checkbox]")
    must(izin.count() == 1, "ada pilihan mengizinkan lot kedaluwarsa")
    must(izin.is_checked() is False, "default: lot kedaluwarsa tidak diizinkan")

    izin.check()
    kartu_hal.get_by_role("button", name="Simpan strategi").click()
    page.wait_for_timeout(900)
    _, polIzin = call("GET", f"/api/v1/allocation/policy?site_id={site_id}", token)
    must(polIzin.get("allow_expired") is True, "server menyimpan izin kedaluwarsa", polIzin.get("allow_expired"))

    izin.uncheck()
    kartu_hal.get_by_role("button", name="Simpan strategi").click()
    page.wait_for_timeout(900)
    _, polBalik = call("GET", f"/api/v1/allocation/policy?site_id={site_id}", token)
    must(polBalik.get("allow_expired") is False, "izin dikembalikan ke tolak", polBalik.get("allow_expired"))

    must(len(konsol) == 0, "tidak ada error konsol", konsol[:3])
    browser.close()


with sync_playwright() as pw:
    skenario(pw)

print()
if errors:
    print(f"GAGAL: {len(errors)} pemeriksaan")
    sys.exit(1)
print("semua pemeriksaan lulus")
