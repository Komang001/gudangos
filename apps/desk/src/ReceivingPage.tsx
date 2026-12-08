import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, fmtDate, fmtNum } from './api';

type ReceiptRow = {
  id: string;
  receipt_no: string;
  status: string;
  supplier: string | null;
  line_count: number;
  created_at: string;
  received_at: string | null;
};

type ReceiptLine = {
  id: string;
  line_no: number;
  sku: string;
  name: string;
  tracking_mode: string;
  qty_received: string;
  uom_code: string;
  lot_no: string | null;
  serials: string[] | null;
};

type ReceiptDetail = {
  id: string;
  receipt_no: string;
  status: string;
  dock_code: string | null;
  scanned_at: string | null;
  require_scan_receipt: boolean;
  lines: ReceiptLine[];
};

type ItemOpt = { id: string; sku: string; name: string; tracking_mode: string; base_uom: string };
type SupplierOpt = { id: string; code: string; name: string };

type DraftLine = { item_id: string; qty: string; serials: string; unit_cost: string; lot_no: string; expiry_date: string };

export function ReceivingPage({
  siteId,
  notify,
  canConfirm,
  focus,
}: {
  siteId: string;
  notify: (kind: 'ok' | 'err', text: string) => void;
  canConfirm: boolean;
  focus?: string | null;
}) {
  const [version, setVersion] = useState(0);
  const [receipts, setReceipts] = useState<ReceiptRow[] | null>(null);
  const [cari, setCari] = useState('');
  const [items, setItems] = useState<ItemOpt[]>([]);
  const [suppliers, setSuppliers] = useState<SupplierOpt[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReceiptDetail | null>(null);
  const [scanDock, setScanDock] = useState('');
  const [scanLines, setScanLines] = useState<Record<string, { item: string; serials: string }>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // form penerimaan baru
  const [poNo, setPoNo] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [lines, setLines] = useState<DraftLine[]>([{ item_id: '', qty: '', serials: '', unit_cost: '', lot_no: '', expiry_date: '' }]);

  useEffect(() => {
    if (focus) setCari(focus);
  }, [focus]);

  const reload = useCallback(async () => {
    try {
      const [r, i, s] = await Promise.all([
        api<{ data: ReceiptRow[] }>('/api/v1/receipts'),
        api<{ data: ItemOpt[] }>('/api/v1/items?limit=200&active=true'),
        api<{ data: SupplierOpt[] }>('/api/v1/suppliers'),
      ]);
      setReceipts(r.data);
      setItems(i.data);
      setSuppliers(s.data);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat penerimaan');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, version]);

  async function buka(id: string) {
    setOpenId(id);
    setDetail(null);
    setScanLines({});
    setScanDock('');
    try {
      const d = await api<ReceiptDetail>(`/api/v1/receipts/${id}`);
      setDetail(d);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal memuat dokumen');
    }
  }

  async function buat() {
    const isi = lines.filter((l) => l.item_id && Number(l.qty) > 0);
    if (isi.length === 0) {
      notify('err', 'Isi minimal satu baris barang');
      return;
    }
    // Server menolak barang ber-lot tanpa nomor lot; lebih baik dicegah di sini
    // supaya supervisor tidak menunggu jawaban server untuk tahu kesalahannya.
    const tanpaLot = isi.find((l) => {
      const mode = items.find((i) => i.id === l.item_id)?.tracking_mode ?? '';
      const butuhLot = mode === 'LOT' || mode === 'LOT_SERIAL';
      return butuhLot && !l.lot_no.trim();
    });
    if (tanpaLot) {
      const sku = items.find((i) => i.id === tanpaLot.item_id)?.sku ?? 'barang';
      notify('err', `${sku} memakai nomor lot — isi nomor lot (dan tanggal kedaluwarsa bila ada)`);
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ id: string; receipt_no: string }>('/api/v1/receipts', {
        method: 'POST',
        body: JSON.stringify({
          site_id: siteId,
          po_no: poNo || undefined,
          supplier_id: supplierId || undefined,
          lines: isi.map((l) => ({
            item_id: l.item_id,
            qty: Number(l.qty),
            uom_code: items.find((i) => i.id === l.item_id)?.base_uom ?? 'PCS',
            unit_cost: l.unit_cost ? Number(l.unit_cost) : undefined,
            lot_no: l.lot_no.trim() || undefined,
            expiry_date: l.expiry_date || undefined,
            serials: l.serials
              ? l.serials
                  .split(/[,\n]/)
                  .map((s) => s.trim())
                  .filter(Boolean)
              : undefined,
          })),
        }),
      });
      notify('ok', `Penerimaan ${res.receipt_no} dibuat — lanjut scan fisik`);
      setPoNo('');
      setLines([{ item_id: '', qty: '', serials: '', unit_cost: '', lot_no: '', expiry_date: '' }]);
      setVersion((v) => v + 1);
      await buka(res.id);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat penerimaan');
    } finally {
      setBusy(false);
    }
  }

  async function konfirmasi() {
    if (!detail) return;
    setBusy(true);
    try {
      const evidence = {
        scanned_location: scanDock || undefined,
        lines: detail.lines.map((l) => ({
          line_id: l.id,
          scanned_item: scanLines[l.id]?.item || undefined,
          scanned_serials: scanLines[l.id]?.serials
            ? scanLines[l.id].serials
                .split(/[,\n]/)
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
        })),
      };
      const res = await api<{ putaway_tasks: { sku: string; qty: number; to_location: string }[] }>(
        `/api/v1/receipts/${detail.id}/confirm`,
        { method: 'POST', body: JSON.stringify(evidence) },
      );
      notify(
        'ok',
        `${detail.receipt_no}: stok masuk, ${res.putaway_tasks.length} tugas putaway dibuat`,
      );
      setVersion((v) => v + 1);
      await buka(detail.id);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Konfirmasi gagal');
    } finally {
      setBusy(false);
    }
  }

  if (error) return <div className="error">{error}</div>;
  if (receipts === null) return <div className="empty">Memuat penerimaan…</div>;

  const kata = cari.trim().toLowerCase();
  const daftar = receipts ?? [];
  const tersaring = daftar.filter(
    (r) =>
      !kata ||
      (r.receipt_no ?? '').toLowerCase().includes(kata) ||
      (r.supplier ?? '').toLowerCase().includes(kata),
  );

  return (
    <div className="stack">
      <div className="card">
        <div className="card__head">
          <h2>Penerimaan baru</h2>
          <span className="muted small">barang masuk dari pemasok — belum menambah stok sebelum dikonfirmasi</span>
        </div>
        <div className="row">
          <label className="field field--tight">
            <span>No. PO</span>
            <input data-testid="po-no" value={poNo} onChange={(e) => setPoNo(e.target.value)} placeholder="PO-2026-001" />
          </label>
          <label className="field field--tight">
            <span>Pemasok</span>
            <select data-testid="supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">— opsional —</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {lines.map((l, idx) => (
          <div className="row" key={idx}>
            <label className="field field--tight" style={{ flex: 2 }}>
              <span>Barang</span>
              <select
                data-testid={`item-${idx}`}
                value={l.item_id}
                onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, item_id: e.target.value } : x)))}
              >
                <option value="">pilih barang…</option>
                {items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.sku} — {i.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field field--tight">
              <span>Qty</span>
              <input
                data-testid={`qty-${idx}`}
                type="number"
                min={1}
                value={l.qty}
                onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: e.target.value } : x)))}
              />
            </label>
            <label className="field field--tight">
              <span>Harga satuan (Rp)</span>
              <input
                data-testid={`unit-cost-${idx}`}
                type="number"
                min={0}
                value={l.unit_cost}
                onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, unit_cost: e.target.value } : x)))}
                placeholder="harga PO"
              />
            </label>
            {(items.find((i) => i.id === l.item_id)?.tracking_mode ?? '').includes('LOT') && (
              <>
                <label className="field field--tight">
                  <span>Nomor lot (wajib)</span>
                  <input
                    data-testid={`lot-${idx}`}
                    value={l.lot_no}
                    onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, lot_no: e.target.value } : x)))}
                    placeholder="LOT-2026-001"
                  />
                </label>
                <label className="field field--tight">
                  <span>Kedaluwarsa</span>
                  <input
                    data-testid={`expiry-${idx}`}
                    type="date"
                    value={l.expiry_date}
                    onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, expiry_date: e.target.value } : x)))}
                  />
                </label>
              </>
            )}
            <label className="field field--tight" style={{ flex: 2 }}>
              <span>Nomor seri (pisah koma, wajib untuk barang berseri)</span>
              <input
                data-testid={`serials-${idx}`}
                value={l.serials}
                onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, serials: e.target.value } : x)))}
                placeholder="SN-0001, SN-0002"
              />
            </label>
            <button
              className="btn btn--ghost btn--sm"
              type="button"
              onClick={() => setLines((prev) => (prev.length === 1 ? prev : prev.filter((_, i) => i !== idx)))}
            >
              Hapus
            </button>
          </div>
        ))}

        <div className="row">
          <button
            className="btn btn--ghost btn--sm"
            type="button"
            onClick={() => setLines((prev) => [...prev, { item_id: '', qty: '', serials: '', unit_cost: '', lot_no: '', expiry_date: '' }])}
          >
            + Tambah baris
          </button>
          <button className="btn btn--primary" data-testid="buat-penerimaan" type="button" disabled={busy} onClick={() => void buat()}>
            {busy ? 'Menyimpan…' : 'Buat dokumen penerimaan'}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <h2>Dokumen penerimaan</h2>
          <div className="row">
            <input
              className="filter"
              placeholder="Saring nomor / pemasok…"
              value={cari}
              onChange={(e) => setCari(e.target.value)}
              aria-label="Saring penerimaan"
            />
            <span className="muted small">
              {tersaring.length === daftar.length
                ? `${daftar.length} dokumen`
                : `${tersaring.length} dari ${daftar.length} dokumen`}
            </span>
          </div>
        </div>
        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Status</th>
              <th>Pemasok</th>
              <th className="num">Baris</th>
              <th>Dibuat</th>
              <th className="num">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {tersaring.map((r) => (
              <tr key={r.id} className={openId === r.id ? 'row--on' : ''}>
                <td className="mono">{r.receipt_no}</td>
                <td>
                  <span className={`status status--${r.status.toLowerCase()}`}>{r.status}</span>
                </td>
                <td>{r.supplier ?? '—'}</td>
                <td className="num">{r.line_count}</td>
                <td className="small muted">{fmtDate(r.created_at)}</td>
                <td className="num">
                  <button className="btn btn--ghost btn--sm" type="button" onClick={() => void buka(r.id)}>
                    Buka
                  </button>
                </td>
              </tr>
            ))}
            {receipts.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  Belum ada penerimaan.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
      </div>

      {detail && (
        <div className="card">
          <div className="card__head">
            <h2>
              {detail.receipt_no} <span className="muted small">· {detail.status}</span>
            </h2>
            <span className="muted small">
              {detail.require_scan_receipt ? 'scan fisik wajib di gudang ini' : 'scan fisik tidak diwajibkan'}
            </span>
          </div>

          {detail.status !== 'OPEN' && detail.status !== 'PARTIAL' ? (
            <p className="muted">
              Dokumen sudah {detail.status}
              {detail.scanned_at ? ` · diverifikasi scan ${fmtDate(detail.scanned_at)}` : ''}.
            </p>
          ) : (
            <>
              <label className="field field--tight">
                <span>Scan bin/dock penerimaan {detail.dock_code ? `(${detail.dock_code})` : ''}</span>
                <input data-testid="scan-dock" value={scanDock} onChange={(e) => setScanDock(e.target.value)} placeholder={detail.dock_code ?? 'DOCK-01'} />
              </label>

              <div className="tablewrap">
            <table className="table table--compact">
                <thead>
                  <tr>
                    <th>Barang</th>
                    <th className="num">Qty</th>
                    <th>Scan barang</th>
                    <th>Scan nomor seri</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((l) => (
                    <tr key={l.id}>
                      <td>
                        <div className="mono">{l.sku}</div>
                        <div className="muted small">{l.name}</div>
                      </td>
                      <td className="num">
                        {fmtNum(l.qty_received, 2)} {l.uom_code}
                      </td>
                      <td>
                        <input
                          data-testid={`scan-item-${l.sku}`}
                          value={scanLines[l.id]?.item ?? ''}
                          onChange={(e) =>
                            setScanLines((prev) => ({ ...prev, [l.id]: { ...prev[l.id], item: e.target.value } }))
                          }
                          placeholder={l.sku}
                        />
                      </td>
                      <td>
                        {(l.serials ?? []).length > 0 ? (
                          <input
                            data-testid={`scan-serials-${l.sku}`}
                            value={scanLines[l.id]?.serials ?? ''}
                            onChange={(e) =>
                              setScanLines((prev) => ({ ...prev, [l.id]: { ...prev[l.id], serials: e.target.value } }))
                            }
                            placeholder={(l.serials ?? []).join(', ')}
                          />
                        ) : (
                          <span className="muted small">tidak berseri</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

              <div className="row">
                <button
                  className="btn btn--primary"
                  data-testid="konfirmasi-penerimaan"
                  type="button"
                  disabled={busy || !canConfirm}
                  onClick={() => void konfirmasi()}
                >
                  {busy ? 'Memverifikasi…' : 'Konfirmasi penerimaan'}
                </button>
                {!canConfirm && <span className="muted small">butuh izin receipt.confirm</span>}
              </div>
              <p className="muted small">
                Server mencocokkan dock, barcode barang, dan nomor seri dengan dokumen. Salah satu tidak cocok →
                penerimaan ditolak, stok tidak bertambah.
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}
