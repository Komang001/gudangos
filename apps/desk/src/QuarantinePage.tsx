import { useMemo, useState } from 'react';
import { api, ApiError, fmtNum } from './api';
import { Pager, SearchBox, usePaging, type InfoHalaman } from './Pager';

type Held = {
  item_id: string;
  location_id: string;
  lot_id: string | null;
  serial_id: string | null;
  quality: string;
  qty: number;
  sku: string;
  name: string;
  tracking_mode: string;
  base_uom: string;
  location_code: string;
  zone_code: string;
  lot_no: string | null;
  expiry_date: string | null;
  serial_no: string | null;
  held_since: string | null;
};

type Location = { id: string; code: string; zone: string; purpose: string };

const QUALITY_LABEL: Record<string, string> = {
  HOLD: 'Ditahan',
  QUARANTINE: 'Karantina',
  DAMAGED: 'Rusak',
};

export function QuarantinePage({
  siteId,
  canRelease,
  notify,
}: {
  siteId: string;
  canRelease: boolean;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [version, setVersion] = useState(0);
  const pg = usePaging(50);
  const [page, setPage] = useState<InfoHalaman | null>(null);
  const [ringkasanServer, setRingkasanServer] = useState<Record<string, number>>({});
  const [rows, setRows] = useState<Held[] | null>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [action, setAction] = useState<{ row: Held; mode: 'RELEASE' | 'SCRAP' } | null>(null);
  const [qty, setQty] = useState('');
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');

  useMemo(() => {
    let alive = true;
    (async () => {
      try {
        const [q, l] = await Promise.all([
          api<{ data: Held[]; page?: InfoHalaman; total_qty_by_quality?: Record<string, number> }>(
            `/api/v1/quarantine?site_id=${siteId}&q=${encodeURIComponent(pg.cari)}` +
              `&limit=${pg.limit}&offset=${pg.offset}`,
          ),
          api<{ data: Location[] }>(`/api/v1/locations?site_id=${siteId}`),
        ]);
        if (!alive) return;
        setRows(q.data);
        setPage(q.page ?? null);
        setRingkasanServer(q.total_qty_by_quality ?? {});
        setLocations(l.data.filter((x) => x.purpose !== 'DOCK'));
        setError(null);
      } catch (err) {
        if (alive) setError(err instanceof ApiError ? err.message : 'Gagal memuat karantina');
      }
    })();
    return () => {
      alive = false;
    };
  }, [siteId, version, pg.cari, pg.offset, pg.limit]);

  // Ringkasan memakai angka dari server (seluruh hasil filter), bukan hanya halaman ini.
  const summary = ringkasanServer;

  function openAction(row: Held, mode: 'RELEASE' | 'SCRAP') {
    setAction({ row, mode });
    setQty(String(Number(row.qty)));
    setTarget('');
    setNote('');
  }

  async function submit() {
    if (!action) return;
    const { row, mode } = action;
    setBusy(`${row.item_id}:${row.location_id}:${row.quality}`);
    try {
      await api('/api/v1/quarantine/release', {
        method: 'POST',
        body: JSON.stringify({
          site_id: siteId,
          item_id: row.item_id,
          location_id: row.location_id,
          quality: row.quality,
          lot_id: row.lot_id,
          serial_id: row.serial_id,
          qty: Number(qty),
          action: mode,
          to_location_id: mode === 'RELEASE' ? target : null,
          note: note || undefined,
        }),
      });
      notify('ok', mode === 'RELEASE' ? 'Barang dilepas ke stok normal' : 'Barang dimusnahkan');
      setAction(null);
      setVersion((v) => v + 1);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal memproses');
    } finally {
      setBusy(null);
    }
  }

  if (error) return <div className="error">{error}</div>;
  if (!rows) return <div className="empty">Memuat data karantina…</div>;

  return (
    <div className="stack">
      <div className="grid grid--3">
        {['QUARANTINE', 'HOLD', 'DAMAGED'].map((q) => (
          <div key={q} className={`kpi ${q === 'DAMAGED' ? 'kpi--warn' : ''}`}>
            <div className="kpi__label">{QUALITY_LABEL[q]}</div>
            <div className="kpi__value">{fmtNum(summary[q] ?? 0, 2)}</div>
            <div className="kpi__hint">unit tidak bisa dijual sampai dilepas</div>
          </div>
        ))}
      </div>

      {!canRelease && (
        <div className="note">
          Anda hanya bisa melihat. Pelepasan/pemusnahan butuh izin <code>inventory.adjust.approve</code>.
        </div>
      )}

      <div className="card">
        <div className="card__head">
          <h2>Stok ditahan</h2>
          <div className="row">
            <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari SKU / lot / bin…" label="Cari" />
            <span className="muted small">{page?.total ?? (rows ?? []).length} baris</span>
          </div>
        </div>

        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Barang</th>
              <th>Bin</th>
              <th>Batch / Seri</th>
              <th>Kondisi</th>
              <th className="num">Qty</th>
              <th className="num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const key = `${r.item_id}:${r.location_id}:${r.quality}:${r.serial_no ?? r.lot_no ?? i}`;
              return (
                <tr key={key}>
                  <td className="mono">{r.sku}</td>
                  <td>{r.name}</td>
                  <td className="mono">
                    {r.location_code} <span className="muted small">({r.zone_code})</span>
                  </td>
                  <td className="mono">
                    {r.serial_no ?? r.lot_no ?? '—'}
                    {r.expiry_date && <span className="muted small"> · exp {r.expiry_date}</span>}
                  </td>
                  <td>
                    <span className="status status--partial">{QUALITY_LABEL[r.quality] ?? r.quality}</span>
                  </td>
                  <td className="num">
                    {fmtNum(r.qty, 2)} <span className="muted small">{r.base_uom}</span>
                  </td>
                  <td className="num">
                    <div className="row row--end">
                      <button className="btn btn--primary btn--sm" type="button" disabled={!canRelease || busy !== null} onClick={() => openAction(r, 'RELEASE')}>
                        Lepas ke stok
                      </button>
                      <button className="btn btn--ghost btn--sm" type="button" disabled={!canRelease || busy !== null} onClick={() => openAction(r, 'SCRAP')}>
                        Musnahkan
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Tidak ada stok yang ditahan. Bagus.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={page} onPage={pg.setOffset} satuan="baris" />

        {action && (
          <div className="editor">
            <div className="editor__title">
              {action.mode === 'RELEASE' ? 'Lepas ke stok normal' : 'Musnahkan'} — {action.row.sku} @ {action.row.location_code} (
              {QUALITY_LABEL[action.row.quality] ?? action.row.quality})
            </div>
            <div className="formgrid formgrid--3">
              <label className="field field--tight">
                <span>Qty (maks {fmtNum(action.row.qty, 2)})</span>
                <input value={qty} onChange={(e) => setQty(e.target.value)} />
              </label>
              {action.mode === 'RELEASE' && (
                <label className="field field--tight">
                  <span>Bin tujuan</span>
                  <select value={target} onChange={(e) => setTarget(e.target.value)}>
                    <option value="">pilih bin…</option>
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.code} — {l.zone}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field field--tight">
                <span>Catatan</span>
                <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="mis. lolos inspeksi / rusak permanen" />
              </label>
            </div>
            <div className="row">
              <button
                className={`btn btn--sm ${action.mode === 'RELEASE' ? 'btn--primary' : 'btn--danger'}`}
                type="button"
                disabled={
                  busy !== null ||
                  !(Number(qty) > 0) ||
                  Number(qty) > Number(action.row.qty) ||
                  (action.mode === 'RELEASE' && !target)
                }
                onClick={() => void submit()}
              >
                {busy ? 'Memproses…' : action.mode === 'RELEASE' ? 'Lepas' : 'Musnahkan'}
              </button>
              <button className="btn btn--ghost btn--sm" type="button" onClick={() => setAction(null)}>
                Batal
              </button>
              <span className="muted small">
                Pelepasan memindahkan stok ke quality GOOD sehingga bisa dialokasikan lagi.
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
