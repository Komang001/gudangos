import { useMemo, useState } from 'react';
import { api, ApiError, apiText, fmtNum, openPrintable } from './api';

type Tab = 'items' | 'locations' | 'partners' | 'import';

type Uom = { code: string; name: string };
type Zone = { id: string; code: string; name: string; purpose: string; site_code: string; location_count: string };
type Location = { id: string; code: string; type: string; pick_order: number; zone: string; purpose: string; qty_on_hand: string };
type ItemRow = {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  tracking_mode: string;
  base_uom: string;
  min_stock: string;
  reorder_point: string;
  standard_cost: string;
  is_active: boolean;
};
type Partner = { id: string; code: string; name: string; contact: { email?: string; phone?: string } };
type ImportResult = {
  total: number;
  created?: number;
  updated?: number;
  applied?: number;
  qty_total?: number;
  failed: { line: number; sku: string; message: string }[];
};

const EMPTY_ITEM = {
  sku: '',
  name: '',
  category: '',
  tracking_mode: 'NONE',
  base_uom: 'PCS',
  min_stock: '',
  reorder_point: '',
  serial_prefix: '',
  standard_cost: '',
};

const SAMPLE_ITEMS = `sku,name,category,base_uom,tracking_mode,min_stock,reorder_point
BRG-001,Kabel HDMI 2m,Aksesoris,PCS,NONE,10,5
BRG-002,Oli Mesin 1L,Fluida,LTR,LOT,20,10`;

const SAMPLE_STOCK = `sku,location_code,qty,lot_no,expiry_date
BRG-001,P-1,25,,
BRG-002,P-4,12,LOT-2026-01,2027-01-31`;

export function MasterPage({
  siteId,
  sites,
  can,
  notify,
}: {
  siteId: string;
  sites: { id: string; code: string; name: string }[];
  can: (perm: string) => boolean;
  notify: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('items');
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  // data
  const [items, setItems] = useState<ItemRow[]>([]);
  const [uoms, setUoms] = useState<Uom[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [suppliers, setSuppliers] = useState<Partner[]>([]);
  const [customers, setCustomers] = useState<Partner[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // form
  const [itemForm, setItemForm] = useState(EMPTY_ITEM);
  const [editingItem, setEditingItem] = useState<string | null>(null);
  const [zoneForm, setZoneForm] = useState({ code: '', name: '', purpose: 'STORAGE' });
  const [locForm, setLocForm] = useState({ zone_id: '', code: '', type: 'BIN', aisle: '', rack: '', level: '', bin: '', pick_order: '0' });
  const [partnerForm, setPartnerForm] = useState({ code: '', name: '', email: '' });
  const [partnerKind, setPartnerKind] = useState<'suppliers' | 'customers'>('suppliers');
  const [csv, setCsv] = useState('');
  const [importTarget, setImportTarget] = useState<'items' | 'stock'>('items');
  const [importSite, setImportSite] = useState(siteId);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [labelsSaving, setLabelsSaving] = useState(false);

  // pemuatan data (dipanggil saat tab/versi berubah)
  useMemo(() => {
    let alive = true;
    (async () => {
      try {
        const [it, uo, zo, lo, su, cu] = await Promise.all([
          api<{ data: ItemRow[] }>('/api/v1/items?limit=200'),
          api<{ data: Uom[] }>('/api/v1/uoms'),
          api<{ data: Zone[] }>(`/api/v1/zones?site_id=${siteId}`),
          api<{ data: Location[] }>(`/api/v1/locations?site_id=${siteId}`),
          api<{ data: Partner[] }>('/api/v1/suppliers'),
          api<{ data: Partner[] }>('/api/v1/customers'),
        ]);
        if (!alive) return;
        setItems(it.data);
        setUoms(uo.data);
        setZones(zo.data);
        setLocations(lo.data);
        setSuppliers(su.data);
        setCustomers(cu.data);
        setLoaded(true);
        setError(null);
      } catch (err) {
        if (alive) setError(err instanceof ApiError ? err.message : 'Gagal memuat master data');
      }
    })();
    return () => {
      alive = false;
    };
  }, [siteId, version]);

  const activeZones = useMemo(() => zones.filter((z) => z.site_code === sites.find((s) => s.id === siteId)?.code), [zones, sites, siteId]);

  async function saveItem() {
    setBusy(true);
    try {
      const payload = {
        sku: itemForm.sku.trim(),
        name: itemForm.name.trim(),
        category: itemForm.category.trim() || undefined,
        tracking_mode: itemForm.tracking_mode,
        base_uom: itemForm.base_uom,
        min_stock: itemForm.min_stock ? Number(itemForm.min_stock) : undefined,
        reorder_point: itemForm.reorder_point ? Number(itemForm.reorder_point) : undefined,
        standard_cost: itemForm.standard_cost ? Number(itemForm.standard_cost) : undefined,
        serial_prefix: itemForm.serial_prefix.trim() || undefined,
      };
      if (editingItem) {
        await api(`/api/v1/items/${editingItem}`, { method: 'PUT', body: JSON.stringify(payload) });
        notify('ok', `Barang ${payload.sku} diperbarui`);
      } else {
        await api('/api/v1/items', { method: 'POST', body: JSON.stringify(payload) });
        notify('ok', `Barang ${payload.sku} dibuat`);
      }
      setItemForm(EMPTY_ITEM);
      setEditingItem(null);
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menyimpan barang');
    } finally {
      setBusy(false);
    }
  }

  async function saveZone() {
    setBusy(true);
    try {
      await api('/api/v1/zones', {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId, code: zoneForm.code.trim().toUpperCase(), name: zoneForm.name.trim(), purpose: zoneForm.purpose }),
      });
      notify('ok', `Zona ${zoneForm.code.toUpperCase()} dibuat`);
      setZoneForm({ code: '', name: '', purpose: 'STORAGE' });
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat zona');
    } finally {
      setBusy(false);
    }
  }

  async function saveLocation() {
    setBusy(true);
    try {
      await api('/api/v1/locations', {
        method: 'POST',
        body: JSON.stringify({
          site_id: siteId,
          zone_id: locForm.zone_id,
          code: locForm.code.trim().toUpperCase(),
          type: locForm.type,
          aisle: locForm.aisle || null,
          rack: locForm.rack || null,
          level: locForm.level || null,
          bin: locForm.bin || null,
          pick_order: Number(locForm.pick_order || 0),
        }),
      });
      notify('ok', `Bin ${locForm.code.toUpperCase()} dibuat`);
      setLocForm({ zone_id: locForm.zone_id, code: '', type: 'BIN', aisle: '', rack: '', level: '', bin: '', pick_order: '0' });
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat bin');
    } finally {
      setBusy(false);
    }
  }

  async function savePartner() {
    setBusy(true);
    try {
      await api(`/api/v1/${partnerKind}`, {
        method: 'POST',
        body: JSON.stringify({
          code: partnerForm.code.trim().toUpperCase(),
          name: partnerForm.name.trim(),
          contact: partnerForm.email ? { email: partnerForm.email.trim() } : {},
        }),
      });
      notify('ok', `${partnerKind === 'suppliers' ? 'Pemasok' : 'Pelanggan'} ${partnerForm.code.toUpperCase()} dibuat`);
      setPartnerForm({ code: '', name: '', email: '' });
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menyimpan');
    } finally {
      setBusy(false);
    }
  }

  async function runImport() {
    setBusy(true);
    setResult(null);
    try {
      const path = importTarget === 'items' ? '/api/v1/import/items' : `/api/v1/import/opening-stock?site_id=${importSite}`;
      const raw = await apiText(path, { method: 'POST', body: csv, headers: { 'content-type': 'text/csv' } });
      const parsed = JSON.parse(raw) as ImportResult;
      setResult(parsed);
      notify('ok', importTarget === 'items'
        ? `${parsed.created ?? 0} barang baru, ${parsed.updated ?? 0} diperbarui, ${parsed.failed.length} gagal`
        : `${parsed.applied ?? 0} baris stok diterapkan (${fmtNum(parsed.qty_total ?? 0)} unit), ${parsed.failed.length} gagal`);
      reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Import gagal');
    } finally {
      setBusy(false);
    }
  }

  async function printLabels(kind: 'bin' | 'item', ids?: string[]) {
    setLabelsSaving(true);
    try {
      const params = new URLSearchParams({ kind, copies: '1' });
      if (kind === 'bin') params.set('site_id', siteId);
      if (ids?.length) params.set('ids', ids.join(','));
      const html = await apiText(`/api/v1/labels/print?${params.toString()}`);
      openPrintable(html);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal menyiapkan label');
    } finally {
      setLabelsSaving(false);
    }
  }

  if (error) return <div className="error">{error}</div>;
  if (!loaded) return <div className="empty">Memuat master data…</div>;

  return (
    <div className="stack">
      <div className="subtabs">
        <button className={`subtab ${tab === 'items' ? 'subtab--on' : ''}`} onClick={() => setTab('items')} type="button">
          Barang ({items.length})
        </button>
        <button className={`subtab ${tab === 'locations' ? 'subtab--on' : ''}`} onClick={() => setTab('locations')} type="button">
          Lokasi & bin ({locations.length})
        </button>
        <button className={`subtab ${tab === 'partners' ? 'subtab--on' : ''}`} onClick={() => setTab('partners')} type="button">
          Pemasok & pelanggan
        </button>
        <button className={`subtab ${tab === 'import' ? 'subtab--on' : ''}`} onClick={() => setTab('import')} type="button">
          Import CSV
        </button>
      </div>

      {tab === 'items' && (
        <>
          <div className="card">
            <div className="card__head">
              <h2>{editingItem ? 'Ubah barang' : 'Barang baru'}</h2>
              <div className="card__actions">
                <button className="btn btn--ghost btn--sm" type="button" disabled={labelsSaving} onClick={() => void printLabels('item')}>
                  Cetak label barang
                </button>
                {editingItem && (
                  <button
                    className="btn btn--ghost btn--sm"
                    type="button"
                    onClick={() => {
                      setEditingItem(null);
                      setItemForm(EMPTY_ITEM);
                    }}
                  >
                    Batal ubah
                  </button>
                )}
              </div>
            </div>
            <div className="formgrid">
              <label className="field field--tight">
                <span>SKU</span>
                <input value={itemForm.sku} disabled={!!editingItem} onChange={(e) => setItemForm({ ...itemForm, sku: e.target.value })} />
              </label>
              <label className="field field--tight">
                <span>Nama</span>
                <input value={itemForm.name} onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })} />
              </label>
              <label className="field field--tight">
                <span>Kategori</span>
                <input value={itemForm.category} onChange={(e) => setItemForm({ ...itemForm, category: e.target.value })} />
              </label>
              <label className="field field--tight">
                <span>Satuan dasar</span>
                <select value={itemForm.base_uom} onChange={(e) => setItemForm({ ...itemForm, base_uom: e.target.value })}>
                  {uoms.map((u) => (
                    <option key={u.code} value={u.code}>
                      {u.code} — {u.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field field--tight">
                <span>Pelacakan</span>
                <select value={itemForm.tracking_mode} onChange={(e) => setItemForm({ ...itemForm, tracking_mode: e.target.value })}>
                  <option value="NONE">Tanpa batch/seri</option>
                  <option value="LOT">Batch (expiry)</option>
                  <option value="SERIAL">Nomor seri</option>
                  <option value="LOT_SERIAL">Batch + seri</option>
                </select>
              </label>
              <label className="field field--tight">
                <span>Stok minimum</span>
                <input value={itemForm.min_stock} onChange={(e) => setItemForm({ ...itemForm, min_stock: e.target.value })} />
              </label>
              <label className="field field--tight">
                <span>Titik pesan ulang</span>
                <input value={itemForm.reorder_point} onChange={(e) => setItemForm({ ...itemForm, reorder_point: e.target.value })} />
              </label>
              <label className="field field--tight">
                <span>Harga standar (Rp)</span>
                <input
                  data-testid="item-standard-cost"
                  value={itemForm.standard_cost}
                  onChange={(e) => setItemForm({ ...itemForm, standard_cost: e.target.value })}
                  placeholder="mis. 24000"
                />
              </label>
              <label className="field field--tight">
                <span>Prefiks seri</span>
                <input value={itemForm.serial_prefix} onChange={(e) => setItemForm({ ...itemForm, serial_prefix: e.target.value })} placeholder="mis. SN-LAP" />
              </label>
            </div>
            <div className="row">
              <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('item.write') || itemForm.sku.length < 2 || itemForm.name.length < 2} onClick={() => void saveItem()}>
                {busy ? 'Menyimpan…' : editingItem ? 'Simpan perubahan' : 'Tambah barang'}
              </button>
              <span className="muted small">Satuan dasar tidak bisa diubah sembarangan bila barang sudah punya stok.</span>
            </div>
          </div>

          <div className="card">
            <div className="card__head">
              <h2>Daftar barang</h2>
              <span className="muted small">{items.length} SKU</span>
            </div>
            <table className="table table--compact table--hover">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Nama</th>
                  <th>Kategori</th>
                  <th>Pelacakan</th>
                  <th>Satuan</th>
                  <th className="num">Min</th>
                  <th className="num">ROP</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((it) => (
                  <tr key={it.id} className={editingItem === it.id ? 'row--on' : ''}>
                    <td className="mono">{it.sku}</td>
                    <td>
                      {it.name}
                      {!it.is_active && (
                        <span className="tag" style={{ marginLeft: 6 }}>
                          nonaktif
                        </span>
                      )}
                    </td>
                    <td>{it.category ?? '—'}</td>
                    <td>
                      <span className="tag">{it.tracking_mode}</span>
                    </td>
                    <td>{it.base_uom}</td>
                    <td className="num">{fmtNum(it.min_stock, 2)}</td>
                    <td className="num">{fmtNum(it.reorder_point, 2)}</td>
                    <td className="num">
                      <button
                        className="btn btn--ghost btn--sm"
                        type="button"
                        onClick={() => {
                          setEditingItem(it.id);
                          setItemForm({
                            sku: it.sku,
                            name: it.name,
                            category: it.category ?? '',
                            tracking_mode: it.tracking_mode,
                            base_uom: it.base_uom,
                            min_stock: String(Number(it.min_stock) || ''),
                            reorder_point: String(Number(it.reorder_point) || ''),
                            standard_cost: String(Number(it.standard_cost) || ''),
                            serial_prefix: '',
                          });
                        }}
                      >
                        Ubah
                      </button>
                    </td>
                  </tr>
                ))}
                {items.length === 0 && (
                  <tr>
                    <td colSpan={8} className="muted">
                      Belum ada barang. Tambahkan manual atau lewat Import CSV.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'locations' && (
        <>
          <div className="grid grid--2">
            <div className="card">
              <div className="card__head">
                <h2>Zona baru</h2>
              </div>
              <div className="formgrid formgrid--3">
                <label className="field field--tight">
                  <span>Kode</span>
                  <input value={zoneForm.code} onChange={(e) => setZoneForm({ ...zoneForm, code: e.target.value })} placeholder="STO" />
                </label>
                <label className="field field--tight">
                  <span>Nama</span>
                  <input value={zoneForm.name} onChange={(e) => setZoneForm({ ...zoneForm, name: e.target.value })} placeholder="Area Simpan" />
                </label>
                <label className="field field--tight">
                  <span>Fungsi</span>
                  <select value={zoneForm.purpose} onChange={(e) => setZoneForm({ ...zoneForm, purpose: e.target.value })}>
                    {['STORAGE', 'PICKING', 'RECEIVING', 'STAGING', 'QUARANTINE', 'DISPATCH', 'RETURN'].map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="row">
                <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('settings.policy') || zoneForm.code.length < 1 || zoneForm.name.length < 2} onClick={() => void saveZone()}>
                  Tambah zona
                </button>
              </div>
              <table className="table table--compact">
                <thead>
                  <tr>
                    <th>Kode</th>
                    <th>Nama</th>
                    <th>Fungsi</th>
                    <th className="num">Bin</th>
                  </tr>
                </thead>
                <tbody>
                  {activeZones.map((z) => (
                    <tr key={z.id}>
                      <td className="mono">{z.code}</td>
                      <td>{z.name}</td>
                      <td>{z.purpose}</td>
                      <td className="num">{z.location_count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="card">
              <div className="card__head">
                <h2>Bin baru</h2>
                <button className="btn btn--ghost btn--sm" type="button" disabled={labelsSaving} onClick={() => void printLabels('bin')}>
                  Cetak label bin
                </button>
              </div>
              <div className="formgrid formgrid--3">
                <label className="field field--tight">
                  <span>Zona</span>
                  <select value={locForm.zone_id} onChange={(e) => setLocForm({ ...locForm, zone_id: e.target.value })}>
                    <option value="">pilih…</option>
                    {activeZones.map((z) => (
                      <option key={z.id} value={z.id}>
                        {z.code} — {z.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field field--tight">
                  <span>Kode bin</span>
                  <input value={locForm.code} onChange={(e) => setLocForm({ ...locForm, code: e.target.value })} placeholder="A-01-1-1" />
                </label>
                <label className="field field--tight">
                  <span>Tipe</span>
                  <select value={locForm.type} onChange={(e) => setLocForm({ ...locForm, type: e.target.value })}>
                    {['BIN', 'SHELF', 'FLOOR', 'DOCK', 'STAGING'].map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field field--tight">
                  <span>Aisle</span>
                  <input value={locForm.aisle} onChange={(e) => setLocForm({ ...locForm, aisle: e.target.value })} />
                </label>
                <label className="field field--tight">
                  <span>Rak</span>
                  <input value={locForm.rack} onChange={(e) => setLocForm({ ...locForm, rack: e.target.value })} />
                </label>
                <label className="field field--tight">
                  <span>Level</span>
                  <input value={locForm.level} onChange={(e) => setLocForm({ ...locForm, level: e.target.value })} />
                </label>
                <label className="field field--tight">
                  <span>Urutan rute</span>
                  <input value={locForm.pick_order} onChange={(e) => setLocForm({ ...locForm, pick_order: e.target.value })} />
                </label>
              </div>
              <div className="row">
                <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('settings.policy') || !locForm.zone_id || locForm.code.length < 1} onClick={() => void saveLocation()}>
                  Tambah bin
                </button>
              </div>

              <table className="table table--compact">
                <thead>
                  <tr>
                    <th>Bin</th>
                    <th>Zona</th>
                    <th>Tipe</th>
                    <th className="num">Rute</th>
                    <th className="num">Qty</th>
                  </tr>
                </thead>
                <tbody>
                  {locations.map((l) => (
                    <tr key={l.id}>
                      <td className="mono">{l.code}</td>
                      <td>{l.zone}</td>
                      <td>{l.type}</td>
                      <td className="num">{l.pick_order}</td>
                      <td className="num">{fmtNum(l.qty_on_hand, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {tab === 'partners' && (
        <div className="grid grid--2">
          <div className="card">
            <div className="card__head">
              <h2>Pemasok</h2>
              <span className="muted small">{suppliers.length} data</span>
            </div>
            <div className="formgrid formgrid--3">
              <label className="field field--tight">
                <span>Kode</span>
                <input value={partnerKind === 'suppliers' ? partnerForm.code : ''} onChange={(e) => setPartnerForm({ ...partnerForm, code: e.target.value })} onFocus={() => setPartnerKind('suppliers')} placeholder="SUP-01" />
              </label>
              <label className="field field--tight">
                <span>Nama</span>
                <input value={partnerKind === 'suppliers' ? partnerForm.name : ''} onChange={(e) => setPartnerForm({ ...partnerForm, name: e.target.value })} onFocus={() => setPartnerKind('suppliers')} />
              </label>
              <label className="field field--tight">
                <span>Email</span>
                <input value={partnerKind === 'suppliers' ? partnerForm.email : ''} onChange={(e) => setPartnerForm({ ...partnerForm, email: e.target.value })} onFocus={() => setPartnerKind('suppliers')} />
              </label>
            </div>
            <div className="row">
              <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('item.write') || partnerForm.code.length < 1 || partnerForm.name.length < 2} onClick={() => { setPartnerKind('suppliers'); void savePartner(); }}>
                Tambah pemasok
              </button>
            </div>
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Kode</th>
                  <th>Nama</th>
                  <th>Kontak</th>
                </tr>
              </thead>
              <tbody>
                {suppliers.map((s) => (
                  <tr key={s.id}>
                    <td className="mono">{s.code}</td>
                    <td>{s.name}</td>
                    <td className="small muted">{s.contact?.email ?? '—'}</td>
                  </tr>
                ))}
                {suppliers.length === 0 && (
                  <tr>
                    <td colSpan={3} className="muted">
                      Belum ada pemasok.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="card">
            <div className="card__head">
              <h2>Pelanggan</h2>
              <span className="muted small">{customers.length} data</span>
            </div>
            <div className="formgrid formgrid--3">
              <label className="field field--tight">
                <span>Kode</span>
                <input value={partnerKind === 'customers' ? partnerForm.code : ''} onChange={(e) => setPartnerForm({ ...partnerForm, code: e.target.value })} onFocus={() => setPartnerKind('customers')} placeholder="CUS-01" />
              </label>
              <label className="field field--tight">
                <span>Nama</span>
                <input value={partnerKind === 'customers' ? partnerForm.name : ''} onChange={(e) => setPartnerForm({ ...partnerForm, name: e.target.value })} onFocus={() => setPartnerKind('customers')} />
              </label>
              <label className="field field--tight">
                <span>Email</span>
                <input value={partnerKind === 'customers' ? partnerForm.email : ''} onChange={(e) => setPartnerForm({ ...partnerForm, email: e.target.value })} onFocus={() => setPartnerKind('customers')} />
              </label>
            </div>
            <div className="row">
              <button className="btn btn--primary btn--sm" type="button" disabled={busy || !can('item.write') || partnerForm.code.length < 1 || partnerForm.name.length < 2} onClick={() => { setPartnerKind('customers'); void savePartner(); }}>
                Tambah pelanggan
              </button>
            </div>
            <table className="table table--compact">
              <thead>
                <tr>
                  <th>Kode</th>
                  <th>Nama</th>
                  <th>Kontak</th>
                </tr>
              </thead>
              <tbody>
                {customers.map((c) => (
                  <tr key={c.id}>
                    <td className="mono">{c.code}</td>
                    <td>{c.name}</td>
                    <td className="small muted">{c.contact?.email ?? '—'}</td>
                  </tr>
                ))}
                {customers.length === 0 && (
                  <tr>
                    <td colSpan={3} className="muted">
                      Belum ada pelanggan.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'import' && (
        <div className="stack">
          <div className="card">
            <div className="card__head">
              <h2>Import CSV</h2>
              <div className="card__actions">
                <button className={`btn btn--sm ${importTarget === 'items' ? 'btn--primary' : 'btn--ghost'}`} type="button" onClick={() => setImportTarget('items')}>
                  Master barang
                </button>
                <button className={`btn btn--sm ${importTarget === 'stock' ? 'btn--primary' : 'btn--ghost'}`} type="button" onClick={() => setImportTarget('stock')}>
                  Stok awal
                </button>
              </div>
            </div>

            <p className="muted small">
              Tempel isi CSV atau pilih file. Baris pertama wajib header. Pemisah koma atau titik koma.
              {importTarget === 'items'
                ? ' Kolom: sku, name, category, base_uom, tracking_mode, min_stock, reorder_point.'
                : ' Kolom: sku, location_code, qty, lot_no, expiry_date. Barang berserial harus lewat penerimaan.'}
            </p>

            <div className="row">
              <input
                type="file"
                accept=".csv,text/csv"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) setCsv(await file.text());
                }}
              />
              <button className="btn btn--ghost btn--sm" type="button" onClick={() => setCsv(importTarget === 'items' ? SAMPLE_ITEMS : SAMPLE_STOCK)}>
                Isi contoh
              </button>
              {importTarget === 'stock' && (
                <label className="field field--tight field--inline">
                  <span>Gudang</span>
                  <select value={importSite} onChange={(e) => setImportSite(e.target.value)}>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.code} — {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            <textarea
              className="csvbox"
              value={csv}
              onChange={(e) => setCsv(e.target.value)}
              placeholder={importTarget === 'items' ? SAMPLE_ITEMS : SAMPLE_STOCK}
              spellCheck={false}
            />

            <div className="row">
              <button className="btn btn--primary btn--sm" type="button" disabled={busy || csv.trim().length === 0} onClick={() => void runImport()}>
                {busy ? 'Mengimpor…' : 'Jalankan import'}
              </button>
              <span className="muted small">Import bersifat upsert: SKU yang sudah ada akan diperbarui, bukan diduplikasi.</span>
            </div>
          </div>

          {result && (
            <div className="card">
              <div className="card__head">
                <h2>Hasil import</h2>
                <span className="muted small">
                  {result.total} baris ·{' '}
                  {result.created !== undefined ? `${result.created} baru, ${result.updated} diperbarui` : `${result.applied} diterapkan, ${fmtNum(result.qty_total ?? 0)} unit`}
                </span>
              </div>
              {result.failed.length === 0 ? (
                <div className="note note--ok">Semua baris berhasil diproses.</div>
              ) : (
                <table className="table table--compact">
                  <thead>
                    <tr>
                      <th className="num">Baris</th>
                      <th>SKU</th>
                      <th>Masalah</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.failed.map((f, i) => (
                      <tr key={`${f.line}-${i}`}>
                        <td className="num">{f.line}</td>
                        <td className="mono">{f.sku || '—'}</td>
                        <td className="small">{f.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
