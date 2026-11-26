#!/usr/bin/env python
"""
Konversi dokumen markdown GudangOS ke .docx (versi baca untuk orang non-teknis).

    python scripts/md2docx.py

Sumber  : docs/03-pengenalan-aplikasi.md, docs/04-sop-operasional.md
Hasil   : docs/GudangOS-01-Pengenalan-Aplikasi.docx
          docs/GudangOS-02-SOP-Operasional.docx

Aturan yang dipegang:
  - nama berkas hasil TIDAK berubah (dipakai orang lain sebagai rujukan)
  - tabel markdown menjadi tabel Word dengan baris kepala berwarna
  - blok kode menjadi paragraf monospasi dengan latar terang
  - tidak ada gambar/rumus: dokumen ini dibaca sebagai panduan, bukan laporan teknis
"""
import re
import sys
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

ROOT = Path(__file__).resolve().parents[1]
PASANGAN = [
    ("docs/03-pengenalan-aplikasi.md", "docs/GudangOS-01-Pengenalan-Aplikasi.docx"),
    ("docs/04-sop-operasional.md", "docs/GudangOS-02-SOP-Operasional.docx"),
]

AKSEN = RGBColor(0x0F, 0x76, 0x6E)
ABU = RGBColor(0x64, 0x74, 0x8B)


def shading(cell, warna: str) -> None:
    el = OxmlElement("w:shd")
    el.set(qn("w:val"), "clear")
    el.set(qn("w:color"), "auto")
    el.set(qn("w:fill"), warna)
    cell._tc.get_or_add_tcPr().append(el)


def bersihkan_inline(teks: str) -> str:
    """Buang penanda markdown yang tidak perlu di Word, sisakan teksnya."""
    teks = re.sub(r"\*\*(.+?)\*\*", r"\1", teks)
    teks = re.sub(r"(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)", r"\1", teks)
    teks = re.sub(r"`(.+?)`", r"\1", teks)
    teks = re.sub(r"\[(.+?)\]\((.+?)\)", r"\1 (\2)", teks)
    return teks.replace("\\|", "|").strip()


def tulis_tabel(doc, baris: list[str]) -> None:
    sel = [c.strip() for c in baris[0].strip().strip("|").split("|")]
    isi = []
    for b in baris[2:]:
        isi.append([c.strip() for c in b.strip().strip("|").split("|")])
    tabel = doc.add_table(rows=1, cols=len(sel))
    tabel.style = "Table Grid"
    tabel.alignment = WD_TABLE_ALIGNMENT.LEFT
    kepala = tabel.rows[0].cells
    for i, teks in enumerate(sel):
        kepala[i].text = ""
        par = kepala[i].paragraphs[0]
        run = par.add_run(bersihkan_inline(teks))
        run.bold = True
        run.font.size = Pt(9.5)
        shading(kepala[i], "E6F4F1")
    for kolom in isi:
        sel_baru = tabel.add_row().cells
        for i, teks in enumerate(kolom[: len(sel)]):
            sel_baru[i].text = ""
            run = sel_baru[i].paragraphs[0].add_run(bersihkan_inline(teks))
            run.font.size = Pt(9.5)
    doc.add_paragraph()


def tulis_kode(doc, baris: list[str]) -> None:
    par = doc.add_paragraph()
    par.paragraph_format.left_indent = Pt(10)
    par.paragraph_format.space_before = Pt(4)
    par.paragraph_format.space_after = Pt(8)
    pPr = par._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), "F3F5F7")
    pPr.append(shd)
    run = par.add_run("\n".join(baris))
    run.font.name = "Consolas"
    run.font.size = Pt(9)


def konversi(sumber: Path, tujuan: Path) -> int:
    doc = Document()
    gaya = doc.styles["Normal"]
    gaya.font.name = "Segoe UI"
    gaya.font.size = Pt(10.5)

    for tingkat in (1, 2, 3):
        try:
            h = doc.styles[f"Heading {tingkat}"]
            h.font.color.rgb = AKSEN if tingkat == 1 else RGBColor(0x0F, 0x17, 0x2A)
        except KeyError:
            pass

    baris = sumber.read_text(encoding="utf-8").splitlines()
    i = 0
    jumlah_tabel = 0
    while i < len(baris):
        b = baris[i]
        polos = b.strip()

        if not polos:
            i += 1
            continue

        # blok kode
        if polos.startswith("```"):
            i += 1
            isi = []
            while i < len(baris) and not baris[i].strip().startswith("```"):
                isi.append(baris[i])
                i += 1
            i += 1
            tulis_kode(doc, isi)
            continue

        # tabel
        if polos.startswith("|") and i + 1 < len(baris) and set(baris[i + 1].strip()) <= set("|-: "):
            blok = []
            while i < len(baris) and baris[i].strip().startswith("|"):
                blok.append(baris[i])
                i += 1
            tulis_tabel(doc, blok)
            jumlah_tabel += 1
            continue

        # judul
        if polos.startswith("#"):
            tingkat = len(polos) - len(polos.lstrip("#"))
            teks = bersihkan_inline(polos.lstrip("# ").strip())
            if tingkat == 1:
                p = doc.add_paragraph()
                run = p.add_run(teks)
                run.bold = True
                run.font.size = Pt(20)
                run.font.color.rgb = AKSEN
                p.paragraph_format.space_after = Pt(10)
            else:
                doc.add_heading(teks, level=min(tingkat - 1, 4))
            i += 1
            continue

        # garis pemisah
        if polos in ("---", "***", "___"):
            p = doc.add_paragraph()
            p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            run = p.add_run("· · ·")
            run.font.color.rgb = ABU
            i += 1
            continue

        # kutipan
        if polos.startswith(">"):
            isi = []
            while i < len(baris) and baris[i].strip().startswith(">"):
                isi.append(bersihkan_inline(baris[i].strip()[1:].strip()))
                i += 1
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(14)
            run = p.add_run(" ".join(x for x in isi if x))
            run.italic = True
            run.font.size = Pt(10)
            continue

        # daftar
        m = re.match(r"^(\s*)([-*]|\d+\.)\s+(.*)$", b)
        if m:
            indentasi = len(m.group(1)) // 2
            teks = bersihkan_inline(m.group(3))
            gaya_daftar = "List Bullet" if m.group(2) in ("-", "*") else "List Number"
            p = doc.add_paragraph(teks, style=gaya_daftar)
            p.paragraph_format.left_indent = Pt(18 + 12 * indentasi)
            i += 1
            continue

        # paragraf biasa (gabungkan baris berurutan)
        kumpulan = [polos]
        i += 1
        while i < len(baris):
            lanjut = baris[i].strip()
            if not lanjut or lanjut.startswith(("#", "|", ">", "```", "-", "*")) or re.match(r"^\d+\.", lanjut):
                break
            kumpulan.append(lanjut)
            i += 1
        doc.add_paragraph(bersihkan_inline(" ".join(kumpulan)))

    tujuan.parent.mkdir(parents=True, exist_ok=True)
    doc.save(tujuan)
    return jumlah_tabel


def main() -> int:
    for sumber, tujuan in PASANGAN:
        s = ROOT / sumber
        t = ROOT / tujuan
        if not s.exists():
            print(f"LEWAT (tidak ada): {sumber}")
            continue
        tabel = konversi(s, t)
        print(f"tersimpan: {tujuan}  ({tabel} tabel)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
