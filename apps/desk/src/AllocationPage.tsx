/**
 * Urutan pengambilan stok: FEFO / FIFO / LIFO.
 *
 * Kenapa halaman ini ada: aplikasi GudangOS belum dipakai untuk produk tertentu, jadi strategi
 * "mana yang diambil lebih dulu" tidak bisa diputuskan sekali untuk selamanya. Daripada
 * menebak, supervisor bisa melihat **ketiga urutan berdampingan** untuk barang yang sama,
 * lalu memilih yang berlaku untuk gudangnya. Default tetap FEFO (yang paling dekat
 * kedaluwarsa), karena itu aman untuk barang berumur simpan.
 *
 * Yang ditampilkan bukan simulasi terpisah: angkanya berasal dari endpoint yang membaca tabel
 * saldo yang sama dengan mesin alokasi (`inventory_balance.received_at` untuk FIFO/LIFO,
 * `lot.expiry_date` untuk FEFO, `location.pick_order` untuk rute).
 */
import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, fmtNum } from './api';

type Item = { id: string; sku: string; name: string; tracking_mode: string };

type BarisUrutan = {
  urutan: number;
  bin: string;
  zona: string;
  tersedia: number;
  akan_diambil: number;
  kedaluwarsa: string | null;
  /** selisih hari terhadap hari ini; negatif = sudah lewat */
  sisa_hari: number | null;
  /** true = lot kedaluwarsa dan akan dilewati mesin alokasi */
  dilewati: boolean;
  masuk: string;
  lot: string | null;
  seri: string | null;
};

type Banding = {
  item: { sku: string; name: string; tracking_mode: string };
  strategy: string;
  allow_expired: boolean;
  qty_diminta: number | null;
  jumlah_slot: number;
  urutan: Record<'FEFO' | 'FIFO' | 'LIFO', BarisUrutan[]>;
};

type Policy = {
  site_id: string;
  strategy: string;
  allow_expired: boolean;
  policies: { name: string; strategy: string; priority: number; is_active: boolean }[];
  pilihan: string[];
};

const LABEL: Record<string, string> = {
  FEFO: 'FEFO — kedaluwarsa terdekat',
  FIFO: 'FIFO — paling lama tersimpan',
  LIFO: 'LIFO — paling baru masuk',
  NEAREST_LOCATION: 'Rute terdekat',
  CONSOLIDATE: 'Gabung di bin tersedikit',
};

const tanggal = (iso: string | null): string => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: '2-digit' });
};

const jumlah = (n: number): string => fmtNum(n, Number.isInteger(n) ? 0 : 2);

export function AllocationPage({ siteId, can }: { siteId: string; can: (perm: string) => boolean }) {
  const [cari, setCari] = useState('');
  const [hasil, setHasil] = useState<Item[]>([]);
  const [item, setItem] = useState<Item | null>(null);
  const [qty, setQty] = useState('1');
  const [banding, setBanding] = useState<Banding | null>(null);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [pilihan, setPilihan] = useState('');
  const [izinkanLewat, setIzinkanLewat] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pesan, setPesan] = useState('');
  const [galat, setGalat] = useState('');

  const muatPolicy = useCallback(async () => {
    if (!siteId) return;
    try {
      const p = await api<Policy>(`/api/v1/allocation/policy?site_id=${siteId}`);
      setPolicy(p);
      setPilihan(p.strategy);
      setIzinkanLewat(p.allow_expired === true);
    } catch (err) {
      setGalat(err instanceof ApiError ? err.message : 'Gagal memuat strategi');
    }
  }, [siteId]);

  useEffect(() => {
    setBanding(null);
    setItem(null);
    setHasil([]);
    void muatPolicy();
  }, [muatPolicy]);

  const cariBarang = async () => {
    setBusy(true);
    setGalat('');
    try {
      const res = await api<{ data: Item[] }>(`/api/v1/items?q=${encodeURIComponent(cari.trim())}&limit=8`);
      setHasil(res.data ?? []);
      if ((res.data ?? []).length === 0) setGalat('Barang tidak ditemukan. Coba kode SKU yang lain.');
    } catch (err) {
      setGalat(err instanceof ApiError ? err.message : 'Pencarian gagal');
    } finally {
      setBusy(false);
    }
  };

  const bandingkan = async (target?: Item) => {
    const dipilih = target ?? item;
    if (!dipilih || !siteId) return;
    setBusy(true);
    setGalat('');
    setPesan('');
    try {
      const angka = Number(qty);
      const q = Number.isFinite(angka) && angka > 0 ? `&qty=${angka}` : '';
      const res = await api<Banding>(`/api/v1/allocation/compare?site_id=${siteId}&item_id=${dipilih.id}${q}`);
      setBanding(res);
      setItem(dipilih);
      if (res.jumlah_slot === 0) setGalat('Barang ini belum punya stok tersedia di gudang ini.');
    } catch (err) {
      setGalat(err instanceof ApiError ? err.message : 'Gagal membandingkan');
    } finally {
      setBusy(false);
    }
  };

  const simpanPolicy = async () => {
    if (!siteId || !pilihan) return;
    setBusy(true);
    setGalat('');
    setPesan('');
    try {
      await api('/api/v1/allocation/policy', {
        method: 'PUT',
        body: JSON.stringify({
          site_id: siteId,
          strategy: pilihan,
          allow_expired: izinkanLewat,
          name: `Strategi ${pilihan}`,
        }),
      });
      await muatPolicy();
      if (banding) await bandingkan();
      setPesan(
        `Strategi gudang sekarang ${pilihan}` +
          (izinkanLewat ? ' (lot kedaluwarsa ikut dialokasikan)' : ' (lot kedaluwarsa dilewati)') +
          '. Alokasi pesanan berikutnya memakai urutan ini.',
      );
    } catch (err) {
      setGalat(err instanceof ApiError ? err.message : 'Gagal menyimpan strategi');
    } finally {
      setBusy(false);
    }
  };

  const urutan = banding ? (['FEFO', 'FIFO', 'LIFO'] as const) : [];
  const samaSemua =
    banding !== null &&
    urutan.every((s) => (banding.urutan[s] ?? []).map((x) => x.bin).join('|') === (banding.urutan.FEFO ?? []).map((x) => x.bin).join('|'));

  return (
    <div className="card" data-testid="alokasi">
      <div className="card__head">
        <div>
          <h2>Urutan pengambilan</h2>
          <p className="muted">
            Bandingkan urutan FEFO, FIFO, dan LIFO untuk barang yang sama sebelum memilih strategi gudang.
            Default <strong>{policy?.strategy ?? 'FEFO'}</strong> — yang paling dekat kedaluwarsa diambil lebih dulu.
          </p>
        </div>
      </div>

      <div className="formgrid formgrid--3">
        <label className="field">
          <span>Cari barang</span>
          <input
            aria-label="Cari barang untuk dibandingkan"
            value={cari}
            placeholder="SKU atau nama"
            onChange={(e) => setCari(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void cariBarang();
            }}
          />
        </label>
        <label className="field">
          <span>Qty pesanan (opsional)</span>
          <input
            aria-label="Qty pesanan"
            inputMode="decimal"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
          />
        </label>
        <div className="field field--inline">
          <button className="btn btn--primary" onClick={() => void cariBarang()} disabled={busy || cari.trim().length < 2}>
            Cari
          </button>
          <button className="btn" onClick={() => void bandingkan()} disabled={busy || !item}>
            Bandingkan
          </button>
        </div>
      </div>

      {hasil.length > 0 && (
        <div className="chips chips--wrap" data-testid="hasil-cari">
          {hasil.map((h) => (
            <button
              key={h.id}
              className={`chip ${item?.id === h.id ? 'chip--on' : ''}`}
              onClick={() => {
                setItem(h);
                void bandingkan(h);
                setHasil([]);
              }}
            >
              {h.sku} · {h.name}
            </button>
          ))}
        </div>
      )}

      {galat && <div className="error">{galat}</div>}
      {pesan && <div className="ok">{pesan}</div>}

      {banding && (
        <>
          <p className="muted">
            <strong>{banding.item.sku}</strong> {banding.item.name} — {banding.jumlah_slot} slot berisi stok
            {banding.qty_diminta ? `, diminta ${jumlah(banding.qty_diminta)}` : ''}. Angka dalam kurung: diambil / tersedia.
            {samaSemua &&
              ' Ketiga urutan menunjuk bin yang sama karena semua slot barang ini punya waktu masuk dan tanggal kedaluwarsa yang sama — jadi pilihan strategi memang tidak mengubah hasil untuk barang ini.'}
          </p>

          <p data-testid="rencana-ambil">
            Dengan strategi <strong>{banding.strategy}</strong>
            {banding.qty_diminta ? ` untuk ${jumlah(banding.qty_diminta)} unit` : ''} pesanan akan mengambil:{' '}
            {(banding.urutan[banding.strategy as 'FEFO' | 'FIFO' | 'LIFO'] ?? [])
              .filter((b) => b.akan_diambil > 0)
              .map((b) => `${b.bin} ${jumlah(b.akan_diambil)}`)
              .join(', ') || 'belum ada stok tersedia'}
            .
            {!banding.allow_expired &&
              (banding.urutan[banding.strategy as 'FEFO' | 'FIFO' | 'LIFO'] ?? []).some((b) => b.dilewati) &&
              ' Lot yang sudah kedaluwarsa dilewati — nyalakan "izinkan lot kedaluwarsa" bila memang harus dikeluarkan.'}
          </p>

          <div className="grid grid--3" data-testid="tabel-urutan">
            {urutan.map((s) => (
              <div key={s} className={`card ${banding.strategy === s ? 'card--aktif' : ''}`} data-strategi={s}>
                <div className="card__head">
                  <h3>{LABEL[s]}</h3>
                  {banding.strategy === s && <span className="badge badge--ok">dipakai sekarang</span>}
                </div>
                <div className="tablewrap">
            <table className="table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Bin</th>
                      <th>Ambil</th>
                      <th>Exp</th>
                      <th>Masuk</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(banding.urutan[s] ?? []).map((b) => (
                      <tr key={`${s}-${b.urutan}-${b.bin}`} className={b.dilewati ? 'muted' : ''}>
                        <td>{b.urutan}</td>
                        <td>
                          {b.bin}
                          {b.lot ? <span className="muted"> · {b.lot}</span> : null}
                        </td>
                        <td>
                          {jumlah(b.akan_diambil)} <span className="muted">({jumlah(b.tersedia)})</span>
                          {b.dilewati && <span className="badge badge--bad">dilewati</span>}
                        </td>
                        <td>
                          {b.kedaluwarsa ? (
                            <>
                              {tanggal(b.kedaluwarsa)}
                              {b.sisa_hari !== null && (
                                <span className={`badge ${b.sisa_hari < 0 ? 'badge--bad' : b.sisa_hari <= 30 ? 'badge--warn' : 'badge--ok'}`}>
                                  {b.sisa_hari < 0 ? `lewat ${Math.abs(b.sisa_hari)} hari` : b.sisa_hari === 0 ? 'hari ini' : `${b.sisa_hari} hari lagi`}
                                </span>
                              )}
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>{tanggal(b.masuk)}</td>
                      </tr>
                    ))}
                    {(banding.urutan[s] ?? []).length === 0 && (
                      <tr>
                        <td colSpan={5} className="muted">
                          Tidak ada stok tersedia.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
            </div>
              </div>
            ))}
          </div>
        </>
      )}

      {can('settings.policy') && (
        <div className="formgrid formgrid--3" data-testid="pilih-strategi">
          <label className="field">
            <span>Strategi gudang ini</span>
            <select aria-label="Strategi pengambilan" value={pilihan} onChange={(e) => setPilihan(e.target.value)}>
              {(policy?.pilihan ?? ['FEFO', 'FIFO', 'LIFO']).map((p) => (
                <option key={p} value={p}>
                  {LABEL[p] ?? p}
                </option>
              ))}
            </select>
          </label>
          <div className="field field--inline">
            <button className="btn btn--primary" onClick={() => void simpanPolicy()} disabled={busy || !pilihan}>
              Simpan strategi
            </button>
          </div>
          <label className="field field--inline" data-testid="izinkan-kedaluwarsa">
            <input
              type="checkbox"
              checked={izinkanLewat}
              onChange={(e) => setIzinkanLewat(e.target.checked)}
            />
            <span>Izinkan lot kedaluwarsa dialokasikan (default: ditolak)</span>
          </label>
          <p className="muted small">
            Berlaku untuk seluruh gudang, dicatat di Jejak audit. Mengubah strategi tidak mengubah stok —
            hanya menentukan bin mana yang diambil lebih dulu.
          </p>
        </div>
      )}
    </div>
  );
}
