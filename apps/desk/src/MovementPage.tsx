import { useMemo, useState } from 'react';
import { api, ApiError, fmtDate, fmtNum } from './api';
import { Pager, SearchBox, usePaging, type InfoHalaman } from './Pager';

type Tab = 'transfer' | 'return';

type Site = { id: string; code: string; name: string };
type Item = { id: string; sku: string; name: string; tracking_mode: string; base_uom: string };
type Location = { id: string; code: string; zone: string; purpose: string };

type TransferRow = {
  id: string;
  transfer_no: string;
  status: string;
  note: string | null;
  created_at: string;
  sent_at: string | null;
  received_at: string | null;
  from_site: string;
  to_site: string;
  line_count: string;
  qty_total: string;
};

type ReturnRow = {
  id: string;
  return_no: string;
  status: string;
  reason: string | null;
  created_at: string;
  received_at: string | null;
  site_code: string;
  customer_name: string | null;
  line_count: string;
  qty_total: string;
};

type TransferLine = { item_id: string; from_location_id: string; qty: string };
type ReturnLine = { item_id: string; qty: string; condition: string; location_id: string; lot_no: string; serial_no: string };

const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  IN_PROGRESS: 'Di perjalanan',
  CLOSED: 'Selesai',
  CANCELLED: 'Dibatalkan',
};

const emptyTransferLine = (): TransferLine => ({ item_id: '', from_location_id: '', qty: '' });
const emptyReturnLine = (): ReturnLine => ({ item_id: '', qty: '', condition: 'GOOD', location_id: '', lot_no: '', serial_no: '' });

export function MovementPage({
  siteId,
  sites,
  can,
  notify,
}: {
  siteId: string;
  sites: Site[];
  can: (perm: string) => boolean;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('transfer');
  const pg = usePaging(50);
  const [cariRetur, setCariRetur] = useState('');
  const [offsetRetur, setOffsetRetur] = useState(0);
  const [page, setPage] = useState<InfoHalaman | null>(null);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  const [items, setItems] = useState<Item[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [transfers, setTransfers] = useState<TransferRow[]>([]);
  const [returns, setReturns] = useState<ReturnRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [toSite, setToSite] = useState('');
  const [note, setNote] = useState('');
  const [tLines, setTLines] = useState<TransferLine[]>([emptyTransferLine()]);

  const [reason, setReason] = useState('');
  const [rLines, setRLines] = useState<ReturnLine[]>([emptyReturnLine()]);

  const [receiving, setReceiving] = useState<string | null>(null);
  const [receiveBin, setReceiveBin] = useState('');
  const [remoteLocations, setRemoteLocations] = useState<Record<string, Location[]>>({});

  const currentSite = sites.find((s) => s.id === siteId);
  const otherSites = useMemo(() => sites.filter((s) => s.id !== siteId), [sites, siteId]);

  useMemo(() => {
    let alive = true;
    (async () => {
      try {
        const [it, lo, tr, re] = await Promise.all([
          api<{ data: Item[] }>('/api/v1/items?limit=200&active=true'),
          api<{ data: Location[] }>(`/api/v1/locations?site_id=${siteId}`),
          api<{ data: TransferRow[]; page?: InfoHalaman }>(
            `/api/v1/transfers?site_id=${siteId}&q=${encodeURIComponent(pg.cari)}` +
              `&limit=${pg.limit}&offset=${pg.offset}`,
          ),
          api<{ data: ReturnRow[] }>(`/api/v1/returns?site_id=${siteId}&limit=200`),
        ]);
        if (!alive) return;
        setItems(it.data);
        setLocations(lo.data);
        setTransfers(tr.data);
        setPage(tr.page ?? null);
        setReturns(re.data);
        setLoaded(true);
        setError(null);
      } catch (err) {
        if (alive) setError(err instanceof ApiError ? err.message : 'Gagal memuat data pergerakan');
      }
    })();
    return () => {
      alive = false;
    };
  }, [siteId, version, pg.cari, pg.offset, pg.limit]);

  async function loadRemote(site: string) {
    if (remoteLocations[site]) return;
    try {
      const res = await api<{ data: Location[] }>(`/api/v1/locations?site_id=${site}`);
      setRemoteLocations((prev) => ({ ...prev, [site]: res.data }));
    } catch {
      /* abaikan */
    }
  }

  async function createTransfer() {
    setBusy(true);
    try {
      const res = await api<{ transfer_no: string }>('/api/v1/transfers', {
        method: 'POST',
        body: JSON.stringify({
          from_site_id: siteId,
          to_site_id: toSite,
          note: note || undefined,
          lines: tLines
            .filter((l) => l.item_id && l.from_location_id && Number(l.qty) > 0)
            .map((l) => ({ item_id: l.item_id, from_location_id: l.from_location_id, qty: Number(l.qty) })),
        }),
      });
      notify('ok', `Transfer ${res.transfer_no} dibuat (Draft)`);
      setTLines([emptyTransferLine()]);
      setNote('');
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat transfer');
    } finally {
      setBusy(false);
    }
  }

  async function sendTransfer(id: string, no: string) {
    setBusy(true);
    try {
      await api(`/api/v1/transfers/${id}/send`, { method: 'POST', body: JSON.stringify({}) });
      notify('ok', `${no} dikirim — stok ada di area transit gudang tujuan`);
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal mengirim transfer');
    } finally {
      setBusy(false);
    }
  }

  async function receiveTransfer(id: string, no: string) {
    if (!receiveBin) {
      notify('err', 'Pilih bin tujuan penerimaan lebih dulu');
      return;
    }
    setBusy(true);
    try {
      await api(`/api/v1/transfers/${id}/receive`, { method: 'POST', body: JSON.stringify({ to_location_id: receiveBin }) });
      notify('ok', `${no} diterima di bin tujuan`);
      setReceiving(null);
      setReceiveBin('');
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menerima transfer');
    } finally {
      setBusy(false);
    }
  }

  async function cancelTransfer(id: string, no: string) {
    setBusy(true);
    try {
      await api(`/api/v1/transfers/${id}/cancel`, { method: 'POST', body: JSON.stringify({}) });
      notify('ok', `${no} dibatalkan`);
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membatalkan');
    } finally {
      setBusy(false);
    }
  }

  async function createReturn() {
    setBusy(true);
    try {
      const res = await api<{ return_no: string }>('/api/v1/returns', {
        method: 'POST',
        body: JSON.stringify({
          site_id: siteId,
          reason: reason || undefined,
          lines: rLines
            .filter((l) => l.item_id && Number(l.qty) > 0)
            .map((l) => ({
              item_id: l.item_id,
              qty: Number(l.qty),
              condition: l.condition,
              location_id: l.condition === 'SCRAP' ? null : l.location_id || null,
              lot_no: l.lot_no || null,
              serial_no: l.serial_no || null,
            })),
        }),
      });
      notify('ok', `Retur ${res.return_no} dicatat (Draft) — klik Terima untuk memasukkan stok`);
      setRLines([emptyReturnLine()]);
      setReason('');
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal mencatat retur');
    } finally {
      setBusy(false);
    }
  }

  async function receiveReturn(id: string, no: string) {
    setBusy(true);
    try {
      await api(`/api/v1/returns/${id}/receive`, { method: 'POST', body: JSON.stringify({}) });
      notify('ok', `${no} diterima — stok masuk sesuai kondisi`);
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menerima retur');
    } finally {
      setBusy(false);
    }
  }

  if (error) return <div className="error">{error}</div>;
  if (!loaded) return <div className="empty">Memuat transfer & retur…</div>;

  const returTersaring = returns.filter((r) => {
    const kata = cariRetur.trim().toLowerCase();
    if (!kata) return true;
    return (
      (r.return_no ?? '').toLowerCase().includes(kata) ||
      (r.customer_name ?? '').toLowerCase().includes(kata) ||
      (r.reason ?? '').toLowerCase().includes(kata) ||
      (r.status ?? '').toLowerCase().includes(kata)
    );
  });
  const batasRetur = 20;
  const returHalaman = returTersaring.slice(offsetRetur, offsetRetur + batasRetur);
  const infoRetur: InfoHalaman = {
    limit: batasRetur,
    offset: offsetRetur,
    total: returTersaring.length,
    halaman: Math.floor(offsetRetur / batasRetur) + 1,
    total_halaman: Math.max(1, Math.ceil(returTersaring.length / batasRetur)),
  };

  const statusClass = (s: string) => (s === 'CLOSED' ? 'closed' : s === 'IN_PROGRESS' ? 'in_progress' : s === 'CANCELLED' ? 'cancelled' : 'open');

  return (
    <div className="stack">
      <div className="subtabs">
        <button className={`subtab ${tab === 'transfer' ? 'subtab--on' : ''}`} onClick={() => setTab('transfer')} type="button">
          Transfer antar gudang ({page?.total ?? transfers.length})
        </button>
        <button className={`subtab ${tab === 'return' ? 'subtab--on' : ''}`} onClick={() => setTab('return')} type="button">
          Retur pelanggan ({returTersaring.length})
        </button>
      </div>

      {tab === 'transfer' && (
        <>
          <div className="card">
            <div className="card__head">
              <h2>Transfer baru</h2>
              <span className="muted small">stok berpindah ke area transit gudang tujuan sampai diterima</span>
            </div>
            <div className="formgrid">
              <label className="field field--tight">
                <span>Dari gudang</span>
                <input value={currentSite ? `${currentSite.code} — ${currentSite.name}` : ''} disabled />
              </label>
              <label className="field field--tight">
                <span>Ke gudang</span>
                <select value={toSite} onChange={(e) => setToSite(e.target.value)}>
                  <option value="">pilih gudang tujuan…</option>
                  {otherSites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field field--tight">
                <span>Catatan</span>
                <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="opsional" />
              </label>
            </div>

            <div className="tablewrap">
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Barang</th>
                  <th>Dari bin</th>
                  <th className="num">Qty</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tLines.map((line, idx) => (
                  <tr key={idx}>
                    <td>
                      <select
                        value={line.item_id}
                        onChange={(e) => setTLines((prev) => prev.map((l, i) => (i === idx ? { ...l, item_id: e.target.value } : l)))}
                      >
                        <option value="">pilih barang…</option>
                        {items.map((it) => (
                          <option key={it.id} value={it.id}>
                            {it.sku} — {it.name}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <select
                        value={line.from_location_id}
                        onChange={(e) => setTLines((prev) => prev.map((l, i) => (i === idx ? { ...l, from_location_id: e.target.value } : l)))}
                      >
                        <option value="">pilih bin…</option>
                        {locations.map((l) => (
                          <option key={l.id} value={l.id}>
                            {l.code}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="num">
                      <input
                        className="input input--sm num"
                        value={line.qty}
                        onChange={(e) => setTLines((prev) => prev.map((l, i) => (i === idx ? { ...l, qty: e.target.value } : l)))}
                      />
                    </td>
                    <td className="num">
                      <button className="btn btn--ghost btn--sm" type="button" onClick={() => setTLines((prev) => prev.filter((_, i) => i !== idx))}>
                        Hapus
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>

            <div className="row">
              <button className="btn btn--ghost btn--sm" type="button" onClick={() => setTLines((prev) => [...prev, emptyTransferLine()])}>
                + Tambah baris
              </button>
              <button
                className="btn btn--primary btn--sm"
                type="button"
                disabled={busy || !can('transfer.execute') || !toSite || !tLines.some((l) => l.item_id && l.from_location_id && Number(l.qty) > 0)}
                onClick={() => void createTransfer()}
              >
                {busy ? 'Menyimpan…' : 'Buat transfer'}
              </button>
            </div>
          </div>

          <div className="card">
            <div className="card__head">
              <h2>Daftar transfer</h2>
              <div className="row">
                <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari nomor / catatan…" label="Cari" />
                <span className="muted small">{page?.total ?? transfers.length} dokumen</span>
              </div>
            </div>
            <div className="tablewrap">
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Nomor</th>
                  <th>Rute</th>
                  <th>Status</th>
                  <th className="num">Baris</th>
                  <th className="num">Qty</th>
                  <th>Dibuat</th>
                  <th className="num">Aksi</th>
                </tr>
              </thead>
              <tbody>
                {transfers.map((t) => (
                  <tr key={t.id}>
                    <td className="mono">{t.transfer_no}</td>
                    <td>
                      {t.from_site} → {t.to_site}
                    </td>
                    <td>
                      <span className={`status status--${statusClass(t.status)}`}>{STATUS_LABEL[t.status] ?? t.status}</span>
                    </td>
                    <td className="num">{t.line_count}</td>
                    <td className="num">{fmtNum(t.qty_total, 2)}</td>
                    <td className="nowrap muted small">{fmtDate(t.created_at)}</td>
                    <td className="num">
                      <div className="row row--end">
                        {t.status === 'DRAFT' && (
                          <>
                            <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('transfer.execute')} onClick={() => void sendTransfer(t.id, t.transfer_no)}>
                              Kirim
                            </button>
                            <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={() => void cancelTransfer(t.id, t.transfer_no)}>
                              Batal
                            </button>
                          </>
                        )}
                        {t.status === 'IN_PROGRESS' && (
                          <button
                            className="btn btn--primary btn--sm"
                            type="button"
                            disabled={busy || !can('transfer.execute')}
                            onClick={async () => {
                              setReceiving(t.id);
                              setReceiveBin('');
                              const target = sites.find((s) => s.code === t.to_site);
                              if (target) await loadRemote(target.id);
                            }}
                          >
                            Terima
                          </button>
                        )}
                        {t.status === 'CLOSED' && <span className="muted small">{fmtDate(t.received_at)}</span>}
                        {t.status === 'CANCELLED' && <span className="muted small">—</span>}
                      </div>
                    </td>
                  </tr>
                ))}
                {transfers.length === 0 && (
                  <tr>
                    <td colSpan={7} className="muted">
                      Belum ada transfer.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
            <Pager page={page} onPage={pg.setOffset} satuan="dokumen" />

            {receiving && (
              <div className="editor">
                <div className="editor__title">Terima transfer — pilih bin di gudang tujuan</div>
                <div className="row">
                  <select value={receiveBin} onChange={(e) => setReceiveBin(e.target.value)}>
                    <option value="">pilih bin tujuan…</option>
                    {Object.values(remoteLocations)
                      .flat()
                      .map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.code} · {l.zone}
                        </option>
                      ))}
                  </select>
                  <button
                    className="btn btn--primary btn--sm"
                    type="button"
                    disabled={busy || !receiveBin}
                    onClick={() => {
                      const row = transfers.find((t) => t.id === receiving);
                      if (row) void receiveTransfer(row.id, row.transfer_no);
                    }}
                  >
                    Konfirmasi terima
                  </button>
                  <button className="btn btn--ghost btn--sm" type="button" onClick={() => setReceiving(null)}>
                    Batal
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {tab === 'return' && (
        <>
          <div className="card">
            <div className="card__head">
              <h2>Retur baru</h2>
              <span className="muted small">barang kembali dengan kondisi — GOOD masuk stok, DAMAGED masuk karantina, SCRAP tidak menambah stok</span>
            </div>
            <div className="formgrid">
              <label className="field field--tight">
                <span>Alasan</span>
                <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="mis. tidak sesuai pesanan" />
              </label>
            </div>

            <div className="tablewrap">
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Barang</th>
                  <th className="num">Qty</th>
                  <th>Kondisi</th>
                  <th>Bin tujuan</th>
                  <th>Lot</th>
                  <th>No. seri</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rLines.map((line, idx) => {
                  const item = items.find((i) => i.id === line.item_id);
                  const needsSerial = item?.tracking_mode === 'SERIAL' || item?.tracking_mode === 'LOT_SERIAL';
                  return (
                    <tr key={idx}>
                      <td>
                        <select
                          value={line.item_id}
                          onChange={(e) => setRLines((prev) => prev.map((l, i) => (i === idx ? { ...l, item_id: e.target.value } : l)))}
                        >
                          <option value="">pilih barang…</option>
                          {items.map((it) => (
                            <option key={it.id} value={it.id}>
                              {it.sku} — {it.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="num">
                        <input
                          className="input input--sm num"
                          value={line.qty}
                          onChange={(e) => setRLines((prev) => prev.map((l, i) => (i === idx ? { ...l, qty: e.target.value } : l)))}
                        />
                      </td>
                      <td>
                        <select
                          value={line.condition}
                          onChange={(e) => setRLines((prev) => prev.map((l, i) => (i === idx ? { ...l, condition: e.target.value } : l)))}
                        >
                          {['GOOD', 'HOLD', 'QUARANTINE', 'DAMAGED', 'SCRAP'].map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <select
                          value={line.location_id}
                          disabled={line.condition === 'SCRAP'}
                          onChange={(e) => setRLines((prev) => prev.map((l, i) => (i === idx ? { ...l, location_id: e.target.value } : l)))}
                        >
                          <option value="">{line.condition === 'SCRAP' ? 'tidak perlu' : 'pilih bin…'}</option>
                          {locations.map((l) => (
                            <option key={l.id} value={l.id}>
                              {l.code}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <input
                          className="input input--sm"
                          value={line.lot_no}
                          onChange={(e) => setRLines((prev) => prev.map((l, i) => (i === idx ? { ...l, lot_no: e.target.value } : l)))}
                          placeholder="opsional"
                        />
                      </td>
                      <td>
                        <input
                          className="input input--sm"
                          value={line.serial_no}
                          onChange={(e) => setRLines((prev) => prev.map((l, i) => (i === idx ? { ...l, serial_no: e.target.value } : l)))}
                          placeholder={needsSerial ? 'wajib' : 'opsional'}
                        />
                      </td>
                      <td className="num">
                        <button className="btn btn--ghost btn--sm" type="button" onClick={() => setRLines((prev) => prev.filter((_, i) => i !== idx))}>
                          Hapus
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </div>

            <div className="row">
              <button className="btn btn--ghost btn--sm" type="button" onClick={() => setRLines((prev) => [...prev, emptyReturnLine()])}>
                + Tambah baris
              </button>
              <button
                className="btn btn--primary btn--sm"
                type="button"
                disabled={busy || !can('return.execute') || !rLines.some((l) => l.item_id && Number(l.qty) > 0)}
                onClick={() => void createReturn()}
              >
                {busy ? 'Menyimpan…' : 'Catat retur'}
              </button>
            </div>
          </div>

          <div className="card">
            <div className="card__head">
              <h2>Daftar retur</h2>
              <div className="row">
                <SearchBox
                  nilai={cariRetur}
                  onCari={(t) => {
                    setCariRetur(t);
                    setOffsetRetur(0);
                  }}
                  placeholder="Cari nomor / pelanggan…"
                  label="Cari"
                />
                <span className="muted small">{returTersaring.length} dokumen</span>
              </div>
            </div>
            <div className="tablewrap">
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Nomor</th>
                  <th>Alasan</th>
                  <th>Status</th>
                  <th className="num">Baris</th>
                  <th className="num">Qty</th>
                  <th>Dibuat</th>
                  <th className="num">Aksi</th>
                </tr>
              </thead>
              <tbody>
                {returHalaman.map((r) => (
                  <tr key={r.id}>
                    <td className="mono">{r.return_no}</td>
                    <td className="small">{r.reason ?? '—'}</td>
                    <td>
                      <span className={`status status--${statusClass(r.status)}`}>{STATUS_LABEL[r.status] ?? r.status}</span>
                    </td>
                    <td className="num">{r.line_count}</td>
                    <td className="num">{fmtNum(r.qty_total, 2)}</td>
                    <td className="nowrap muted small">{fmtDate(r.created_at)}</td>
                    <td className="num">
                      {r.status === 'DRAFT' ? (
                        <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('return.execute')} onClick={() => void receiveReturn(r.id, r.return_no)}>
                          Terima
                        </button>
                      ) : (
                        <span className="muted small">{fmtDate(r.received_at)}</span>
                      )}
                    </td>
                  </tr>
                ))}
                {returHalaman.length === 0 && (
                  <tr>
                    <td colSpan={7} className="muted">
                      Belum ada retur.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
            <Pager page={infoRetur} onPage={setOffsetRetur} satuan="dokumen" />
          </div>
        </>
      )}
    </div>
  );
}
