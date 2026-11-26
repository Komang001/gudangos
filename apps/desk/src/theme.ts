/**
 * Tema terang/gelap.
 *
 * Satu sumber untuk dua antarmuka: nilai disimpan di localStorage dengan kunci yang sama,
 * dan diterapkan sebagai atribut `data-tema` di <html>. Semua warna berasal dari token
 * (lihat docs/05-ui-standards.md §13), jadi mengganti tema cukup menukar nilai token —
 * tidak ada komponen yang perlu tahu tema sedang apa.
 */

export type Tema = 'terang' | 'gelap';

const KUNCI = 'gudangos.tema';

export function temaAwal(): Tema {
  if (typeof window === 'undefined') return 'terang';
  const simpan = window.localStorage.getItem(KUNCI);
  if (simpan === 'gelap' || simpan === 'terang') return simpan;
  // hormati preferensi sistem saat pertama kali dibuka
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'gelap' : 'terang';
}

export function terapkanTema(tema: Tema): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.tema = tema;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', tema === 'gelap' ? '#0b1220' : '#0f172a');
  try {
    window.localStorage.setItem(KUNCI, tema);
  } catch {
    // localStorage bisa diblokir (mode privat ketat); tema tetap jalan untuk sesi ini
  }
}
