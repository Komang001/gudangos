import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, ApiError, fmtDate, fmtNum } from './api';
import { Pager, SearchBox, usePaging, type InfoHalaman } from './Pager';

type ValRow = {
  item_id: string;
  sku: string;
  name: string;
  category: string | null;
  qty_on_hand: number;
  avg_cost: number;
  total_value: number;
};

type ValSummary = { sku: number; total_qty: number; total_value: number; sku_tanpa_harga: number };

type ShrinkRow = { bucket: string; movements: number; qty: number; value: number };

type CardRow = {
  id: string;
  occurred_at: string;
  movement_type: string;
  location_code: string;
  qty_delta: number;
  qty_after: number;
  unit_cost: number;
  value_delta: number;
  value_after: number;
  ref_type: string | null;
  actor: string | null;
};

const rp = (n: number) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(n ?? 0));

const LABEL: Record<string, string> = {
  RECEIPT: 'Terima',
  PUTAWAY: 'Taruh',
  PICK: 'Ambil',
  SHIP: 'Kirim',
  ADJUST: 'Penyesuaian',
  TRANSFER: 'Transfer',
  RETURN: 'Retur',
  REPLENISH: 'Isi ulang',
  CYCLE_COUNT: 'Hitung',
};

export function ValuationPage({ siteId }: { siteId: string }) {
  const [rows, setRows] = useState<ValRow[] | null>(null);
  const [summary, setSummary] = useState<ValSummary | null>(null);
  const [shrink, setShrink] = useState<{ data: ShrinkRow[]; summary: { hari: number; total_kerugian: number } } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openItem, setOpenItem] = useState<string | null>(null);
  const [card, setCard] = useState<CardRow[] | null>(null);
  const [onlyStock, setOnlyStock] = useState(true);
  const pg = usePaging(50);
  const [page, setPage] = useState<InfoHalaman | null>(null);

  const load = useCallback(async () => {
    try {
      const [v, s] = await Promise.all([
        api<{ data: ValRow[]; summary: ValSummary; page?: InfoHalaman }>(
          `/api/v1/reports/valuation?site_id=${siteId}${onlyStock ? '&only_stock=true' : ''}` +
            `&q=${encodeURIComponent(pg.cari)}&limit=${pg.limit}&offset=${pg.offset}`,
        ),
        api<{ data: ShrinkRow[]; summary: { hari: number; total_kerugian: number } }>(
          `/api/v1/reports/shrinkage?site_id=${siteId}&days=30`,
        ),
      ]);
      setRows(v.data);
      setSummary(v.summary);
      setPage(v.page ?? null);
      setShrink(s);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat nilai persediaan');
    }
  }, [siteId, onlyStock, pg.cari, pg.offset, pg.limit]);

  useEffect(() => {
    void load();
  }, [load]);

  async function bukaKartu(itemId: string) {
    if (openItem === itemId) {
      setOpenItem(null);
      setCard(null);
      return;
    }
    setOpenItem(itemId);
    setCard(null);
    try {
      const res = await api<{ data: CardRow[] }>(`/api/v1/reports/stock-card?site_id=${siteId}&item_id=${itemId}&limit=60`);
      setCard(res.data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat kartu stok');
    }
  }

  if (error) return <div className="error">{error}</div>;
  if (!rows || !summary) return <div className="empty">Memuat nilai persediaan…</div>;

  const total = summary.total_value || 1;

  return (
    <div className="stack">
      <div className="grid grid--3">
        <div className="kpi">
          <div className="kpi__label">Nilai persediaan</div>
          <div className="kpi__value" style={{ fontSize: 24 }}>{rp(summary.total_value)}</div>
          <div className="kpi__hint">{fmtNum(summary.total_qty, 2)} unit · moving average</div>
        </div>
        <div className="kpi">
          <div className="kpi__label">SKU dinilai</div>
          <div className="kpi__value">{fmtNum(summary.sku, 0)}</div>
          <div className="kpi__hint">
            {summary.sku_tanpa_harga > 0 ? `${summary.sku_tanpa_harga} SKU belum punya harga` : 'semua SKU punya harga'}
          </div>
        </div>
        <div className={`kpi ${shrink && shrink.summary.total_kerugian > 0 ? 'kpi--warn' : 'kpi--ok'}`}>
          <div className="kpi__label">Kerugian 30 hari</div>
          <div className="kpi__value" style={{ fontSize: 24 }}>{rp(shrink?.summary.total_kerugian ?? 0)}</div>
          <div className="kpi__hint">penyesuaian & pemusnahan, bukan penjualan</div>
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <h2>Nilai per barang</h2>
          <div className="row">
            <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari SKU / nama / kategori…" label="Cari" />
            <label className="muted small">
              <input type="checkbox" checked={onlyStock} onChange={(e) => setOnlyStock(e.target.checked)} /> sembunyikan stok kosong
            </label>
          </div>
        </div>
        <div className="tablewrap">
        <table className="table table--compact">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Barang</th>
              <th className="num">Qty</th>
              <th className="num">Rata-rata</th>
              <th className="num">Nilai</th>
              <th className="num">Porsi</th>
              <th className="num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.item_id}>
                <tr className={openItem === r.item_id ? 'row--on' : ''}>
                  <td className="mono">{r.sku}</td>
                  <td>
                    {r.name}
                    {r.category && <div className="muted small">{r.category}</div>}
                  </td>
                  <td className="num">{fmtNum(r.qty_on_hand, 2)}</td>
                  <td className="num">{rp(r.avg_cost)}</td>
                  <td className="num">
                    <strong>{rp(r.total_value)}</strong>
                  </td>
                  <td className="num muted">{((r.total_value / total) * 100).toFixed(1)}%</td>
                  <td className="num">
                    <button className="btn btn--ghost btn--sm" type="button" onClick={() => void bukaKartu(r.item_id)}>
                      {openItem === r.item_id ? 'Tutup' : 'Kartu stok'}
                    </button>
                  </td>
                </tr>
                {openItem === r.item_id && (
                  <tr>
                    <td colSpan={7}>
                      {!card ? (
                        <div className="muted small">Memuat kartu stok…</div>
                      ) : (
                        <table className="table table--compact">
                          <thead>
                            <tr>
                              <th>Waktu</th>
                              <th>Jenis</th>
                              <th>Bin</th>
                              <th className="num">Qty</th>
                              <th className="num">Harga</th>
                              <th className="num">Nilai</th>
                              <th className="num">Nilai setelah</th>
                            </tr>
                          </thead>
                          <tbody>
                            {card.map((c) => (
                              <tr key={c.id}>
                                <td className="small muted nowrap">{fmtDate(c.occurred_at)}</td>
                                <td className="small">{LABEL[c.movement_type] ?? c.movement_type}</td>
                                <td className="mono small">{c.location_code}</td>
                                <td className="num">{fmtNum(c.qty_delta, 2)}</td>
                                <td className="num">{rp(c.unit_cost)}</td>
                                <td className="num" style={{ color: c.value_delta < 0 ? '#b91c1c' : undefined }}>
                                  {c.value_delta === 0 ? '—' : rp(c.value_delta)}
                                </td>
                                <td className="num">{rp(c.value_after)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Belum ada stok bernilai.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
        <Pager page={page} onPage={pg.setOffset} satuan="SKU" />
        <p className="muted small">
          Rata-rata bergerak: barang masuk mencampur harga baru ke rata-rata, barang keluar memakai rata-rata saat itu
          sehingga rata-rata tidak berubah. Pindah bin tidak mengubah nilai.
        </p>
      </div>

      <div className="card">
        <div className="card__head">
          <h2>Kerugian persediaan ({shrink?.summary.hari ?? 30} hari)</h2>
          <span className="muted small">selisih hitung, barang rusak, dan pemusnahan</span>
        </div>
        <div className="tablewrap">
        <table className="table table--compact">
          <thead>
            <tr>
              <th>Sumber</th>
              <th className="num">Kejadian</th>
              <th className="num">Qty</th>
              <th className="num">Nilai</th>
            </tr>
          </thead>
          <tbody>
            {(shrink?.data ?? []).map((s) => (
              <tr key={s.bucket}>
                <td>{s.bucket}</td>
                <td className="num">{s.movements}</td>
                <td className="num">{fmtNum(s.qty, 2)}</td>
                <td className="num">{rp(s.value)}</td>
              </tr>
            ))}
            {(shrink?.data ?? []).length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  Tidak ada kerugian tercatat — bagus.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  );
}
