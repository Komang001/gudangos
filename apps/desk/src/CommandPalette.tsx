import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';

/**
 * Command palette (Ctrl+K).
 *
 * Alasan keberadaannya: supervisor hafal kode — SKU, bin, nomor pesanan — tetapi harus
 * mengingat kode itu ada di menu mana. Dengan palette, satu kotak menjawab keduanya:
 * lompat ke halaman, atau cari kode lalu langsung dibawa ke halaman yang tepat dengan
 * filter sudah terisi.
 *
 * Aturan (docs/05-ui-standards.md §12):
 *  - bisa dipakai tanpa mouse: ↑ ↓ untuk memilih, Enter membuka, Esc menutup
 *  - hasil dikelompokkan maksimal 5 per jenis; tidak ada daftar tanpa ujung
 *  - izin dihormati: hasil yang tidak boleh dilihat tidak pernah dikirim server
 *  - tanpa hasil tetap jujur: "tidak ada yang cocok", bukan kotak kosong
 */

export type PalettePage = { key: string; label: string; hint?: string };
type Hit = { type: string; id: string; code: string; label: string; hint: string };
type Group = { type: string; label: string; items: Hit[] };

const IKON: Record<string, string> = {
  page: '→',
  item: '▢',
  location: '⌗',
  order: '🧾',
  receipt: '⇩',
};

export function CommandPalette({
  open,
  onClose,
  siteId,
  pages,
  onPickPage,
  onPickHit,
}: {
  open: boolean;
  onClose: () => void;
  siteId: string;
  pages: PalettePage[];
  onPickPage: (key: string) => void;
  onPickHit: (type: string, code: string) => void;
}) {
  const [teks, setTeks] = useState('');
  const [groups, setGroups] = useState<Group[]>([]);
  const [aktif, setAktif] = useState(0);
  const [memuat, setMemuat] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      setTeks('');
      setGroups([]);
      setAktif(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  // pencarian ke server, ditunda 180 ms supaya tidak menembak tiap ketukan
  useEffect(() => {
    if (!open) return;
    const q = teks.trim();
    if (q.length === 0) {
      setGroups([]);
      setMemuat(false);
      return;
    }
    setMemuat(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await api<{ groups: Group[] }>(
          `/api/v1/search?q=${encodeURIComponent(q)}&site_id=${siteId}`,
        );
        setGroups(res.groups ?? []);
        setAktif(0);
      } catch {
        setGroups([]);
      } finally {
        setMemuat(false);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [teks, open, siteId]);

  const halamanCocok = useMemo(() => {
    const q = teks.trim().toLowerCase();
    if (q.length === 0) return pages;
    return pages.filter((p) => p.label.toLowerCase().includes(q));
  }, [pages, teks]);

  type Baris =
    | { kind: 'page'; key: string; label: string; hint?: string }
    | { kind: 'hit'; hit: Hit };

  const baris: Baris[] = useMemo(() => {
    const list: Baris[] = halamanCocok.map((p) => ({ kind: 'page', key: p.key, label: p.label, hint: p.hint }));
    for (const g of groups) for (const h of g.items) list.push({ kind: 'hit', hit: h });
    return list;
  }, [halamanCocok, groups]);

  useEffect(() => {
    if (aktif >= baris.length) setAktif(baris.length === 0 ? 0 : baris.length - 1);
  }, [baris.length, aktif]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${aktif}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [aktif]);

  function pilih(i: number) {
    const b = baris[i];
    if (!b) return;
    if (b.kind === 'page') onPickPage(b.key);
    else onPickHit(b.hit.type, b.hit.code);
    onClose();
  }

  if (!open) return null;

  const kosong = teks.trim().length > 0 && !memuat && baris.length === 0;

  return (
    <div className="palette__backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Pencarian cepat"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="palette__input"
          placeholder="Cari barang, bin, pesanan, penerimaan, atau halaman…"
          value={teks}
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={baris.length ? `palette-item-${aktif}` : undefined}
          onChange={(e) => setTeks(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setAktif((i) => Math.min(i + 1, baris.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setAktif((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pilih(aktif);
            }
          }}
        />

        <div className="palette__list" id="palette-list" role="listbox" ref={listRef}>
          {halamanCocok.length > 0 && (
            <div className="palette__group-label">Halaman</div>
          )}
          {baris.map((b, i) => {
            if (b.kind === 'page') {
              return (
                <button
                  key={`p-${b.key}`}
                  id={`palette-item-${i}`}
                  data-idx={i}
                  role="option"
                  aria-selected={i === aktif}
                  className={`palette__row ${i === aktif ? 'palette__row--on' : ''}`}
                  onMouseEnter={() => setAktif(i)}
                  onClick={() => pilih(i)}
                  type="button"
                >
                  <span className="palette__ikon">{IKON.page}</span>
                  <span className="palette__code">{b.label}</span>
                  <span className="palette__label">{b.hint ?? 'buka halaman'}</span>
                </button>
              );
            }
            const sebelumnya = i > 0 ? baris[i - 1] : null;
            const judulGrup =
              sebelumnya && sebelumnya.kind === 'hit' ? null : groupLabel(b.hit.type, groups);
            return (
              <div key={`h-${b.hit.type}-${b.hit.id}`}>
                {judulGrup && <div className="palette__group-label">{judulGrup}</div>}
                <button
                  id={`palette-item-${i}`}
                  data-idx={i}
                  role="option"
                  aria-selected={i === aktif}
                  className={`palette__row ${i === aktif ? 'palette__row--on' : ''}`}
                  onMouseEnter={() => setAktif(i)}
                  onClick={() => pilih(i)}
                  type="button"
                >
                  <span className="palette__ikon">{IKON[b.hit.type] ?? '·'}</span>
                  <span className="palette__code">{b.hit.code}</span>
                  <span className="palette__label">{b.hit.label}</span>
                  <span className="palette__hint">{b.hit.hint}</span>
                </button>
              </div>
            );
          })}

          {memuat && <div className="palette__empty">mencari…</div>}
          {kosong && <div className="palette__empty">tidak ada yang cocok dengan "{teks.trim()}"</div>}
        </div>

        <div className="palette__foot">
          <span>↑ ↓ pilih</span>
          <span>Enter buka</span>
          <span>Esc tutup</span>
          <span className="palette__foot-note">hasil mengikuti izin peran Anda</span>
        </div>
      </div>
    </div>
  );
}

function groupLabel(type: string, groups: Group[]): string | null {
  return groups.find((g) => g.type === type)?.label ?? null;
}
