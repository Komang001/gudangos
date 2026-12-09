import { useEffect, useRef, useState } from 'react';

export type InfoHalaman = {
  limit: number;
  offset: number;
  total: number;
  halaman: number;
  total_halaman: number;
};

/**
 * Pager untuk daftar yang diambil dari server.
 * Menampilkan rentang baris + tombol sebelumnya/berikutnya, bukan sekadar nomor halaman,
 * karena jumlah data bisa berubah saat pengguna mencari.
 */
export function Pager({
  page,
  onPage,
  satuan = 'baris',
}: {
  page: InfoHalaman | null | undefined;
  onPage: (offset: number) => void;
  satuan?: string;
}) {
  if (!page || page.total === 0) return null;
  const mulai = page.offset + 1;
  const akhir = Math.min(page.offset + page.limit, page.total);
  const bisaMundur = page.offset > 0;
  const bisaMaju = akhir < page.total;

  return (
    <div className="pager">
      <span className="pager__info">
        {mulai}–{akhir} dari <strong>{page.total.toLocaleString('id-ID')}</strong> {satuan}
      </span>
      <div className="pager__aksi">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => onPage(Math.max(0, page.offset - page.limit))}
          disabled={!bisaMundur}
          aria-label="Halaman sebelumnya"
        >
          ‹ Sebelumnya
        </button>
        <span className="pager__posisi">
          {page.halaman} / {page.total_halaman}
        </span>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => onPage(page.offset + page.limit)}
          disabled={!bisaMaju}
          aria-label="Halaman berikutnya"
        >
          Berikutnya ›
        </button>
      </div>
    </div>
  );
}

/**
 * Kotak cari dengan jeda ketik (debounce) supaya tidak membanjiri API.
 * Nilai yang dikirim ke pemanggil baru berubah setelah pengguna berhenti mengetik.
 */
export function SearchBox({
  nilai,
  onCari,
  placeholder = 'Cari…',
  jeda = 300,
  label,
}: {
  nilai: string;
  onCari: (teks: string) => void;
  placeholder?: string;
  jeda?: number;
  label?: string;
}) {
  const [teks, setTeks] = useState(nilai);
  const terakhir = useRef(nilai);

  // Sinkron bila nilai direset dari luar (mis. tombol bersihkan filter).
  useEffect(() => {
    if (nilai !== terakhir.current) {
      terakhir.current = nilai;
      setTeks(nilai);
    }
  }, [nilai]);

  useEffect(() => {
    if (teks === terakhir.current) return;
    const t = window.setTimeout(() => {
      terakhir.current = teks;
      onCari(teks);
    }, jeda);
    return () => window.clearTimeout(t);
  }, [teks, jeda, onCari]);

  return (
    <div className="searchbox">
      {label ? <span className="searchbox__label">{label}</span> : null}
      <input
        type="search"
        className="input searchbox__input"
        value={teks}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(e) => setTeks(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            window.clearTimeout(0);
            terakhir.current = teks;
            onCari(teks);
          }
          if (e.key === 'Escape') {
            setTeks('');
            terakhir.current = '';
            onCari('');
          }
        }}
      />
      {teks ? (
        <button
          type="button"
          className="searchbox__hapus"
          aria-label="Bersihkan pencarian"
          onClick={() => {
            setTeks('');
            terakhir.current = '';
            onCari('');
          }}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}

/** State paging standar: pencarian selalu mengembalikan tampilan ke halaman pertama. */
export function usePaging(bawaanLimit = 25) {
  const [cari, setCari] = useState('');
  const [offset, setOffset] = useState(0);
  const limit = bawaanLimit;

  const ubahCari = (teks: string) => {
    setCari(teks);
    setOffset(0);
  };

  return { cari, setCari: ubahCari, offset, setOffset, limit };
}
