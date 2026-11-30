import { useEffect, useState } from 'react';
import { api, ApiError, downloadCsv, fmtNum } from './api';

/**
 * Panel impor master data: periksa dulu, baru simpan.
 *
 * Kenapa dua langkah: mengisi 300 SKU lalu mengetahui 40 di antaranya salah **setelah**
 * data masuk membuat orang harus membereskan data setengah jadi. Di sini semuanya
 * diperiksa tanpa menulis apa pun, hasilnya tampil per baris, dan tombol simpan baru
 * terbuka setelah pemeriksaan dijalankan.
 */

type Jenis = 'items' | 'locations';

type Baris = {
  line: number;
  sku?: string;
  kunci?: string;
  zone?: string;
  name?: string;
  status: 'baru' | 'perbarui' | 'galat';
  message: string | null;
};

type Hasil = {
  mode: 'periksa' | 'simpan';
  ditulis: boolean;
  ringkasan: { total: number; baru: number; perbarui: number; galat: number };
  rows: Baris[];
  created?: number;
  updated?: number;
  zones_created?: number;
  failed?: { line: number; sku: string; message: string }[];
};

const CONTOH: Record<Jenis, string> = {
  items: [
    'sku,name,category,base_uom,tracking_mode,min_stock,reorder_point,serial_prefix,barcode',
    'SPR-BRG-021,Bearing 6205,Spare part,PCS,NONE,10,25,,8991234567890',
    'ELK-LAP-002,Laptop Lenovo ThinkPad,Elektronik,UNIT,SERIAL,,2,LAP,',
  ].join('\n'),
  locations: [
    'zone_code,zone_name,zone_purpose,bin_code,type,aisle,rack,level,pick_order,abc_class,max_qty',
    'PCK,Picking,PICKING,PCK-A-01-1,BIN,A,01,1,10,A,120',
    'PCK,Picking,PICKING,PCK-A-01-2,BIN,A,01,2,20,A,120',
  ].join('\n'),
};

const KETERANGAN: Record<Jenis, string> = {
  items:
    'Kolom wajib: sku, name, base_uom. tracking_mode: NONE / LOT / SERIAL / LOT_SERIAL (berserial wajib serial_prefix). Satuan harus ada di daftar satuan.',
  locations:
    'Kolom wajib: zone_code, bin_code. Zona yang belum ada akan dibuat bila zone_name diisi. type: BIN / SHELF / FLOOR / DOCK / STAGING. abc_class: A / B / C.',
};

export function ImportPanel({
  siteId,
  canWrite,
  notify,
  onDone,
}: {
  siteId: string;
  canWrite: boolean;
  notify: (kind: 'ok' | 'err', text: string) => void;
  onDone?: () => void;
}) {
  const [jenis, setJenis] = useState<Jenis>('items');
  const [csv, setCsv] = useState('');
  const [hasil, setHasil] = useState<Hasil | null>(null);
  const [busy, setBusy] = useState<'periksa' | 'simpan' | null>(null);

  // hasil pemeriksaan hanya berlaku untuk isi & jenis yang sama
  useEffect(() => {
    setHasil(null);
  }, [csv, jenis]);

  const siapSimpan =
    hasil?.mode === 'periksa' && hasil.ringkasan.baru + hasil.ringkasan.perbarui > 0 && !busy;

  async function jalankan(mode: 'periksa' | 'simpan') {
    if (!canWrite) {
      notify('err', 'Peran Anda tidak boleh mengubah master data');
      return;
    }
    setBusy(mode);
    try {
      const qs = new URLSearchParams();
      if (jenis === 'locations') qs.set('site_id', siteId);
      if (mode === 'periksa') qs.set('dry_run', 'true');
      const res = await api<Hasil>(`/api/v1/import/${jenis}${qs.toString() ? `?${qs}` : ''}`, {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: csv,
      });
      setHasil(res);
      if (mode === 'periksa') {
        notify('ok', `Diperiksa: ${res.ringkasan.baru} baru, ${res.ringkasan.perbarui} diperbarui, ${res.ringkasan.galat} bermasalah`);
      } else {
        notify('ok', `Tersimpan: ${res.created ?? 0} baru, ${res.updated ?? 0} diperbarui${res.zones_created ? `, ${res.zones_created} zona dibuat` : ''}`);
        onDone?.();
      }
    } catch (err) {
      const pesan = err instanceof ApiError ? err.message : 'Impor gagal';
      notify('err', pesan);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      <div className="card">
        <div className="card__head">
          <h2>Impor master data</h2>
          <div className="card__actions">
            <button
              className={`btn btn--sm ${jenis === 'items' ? 'btn--primary' : 'btn--ghost'}`}
              type="button"
              onClick={() => setJenis('items')}
            >
              Barang
            </button>
            <button
              className={`btn btn--sm ${jenis === 'locations' ? 'btn--primary' : 'btn--ghost'}`}
              type="button"
              onClick={() => setJenis('locations')}
            >
              Zona & bin
            </button>
          </div>
        </div>

        <p className="muted small">{KETERANGAN[jenis]}</p>

        <div className="row">
          <button
            className="btn btn--ghost btn--sm"
            type="button"
            onClick={() =>
              void downloadCsv(
                `/api/v1/import/template?type=${jenis}`,
                jenis === 'items' ? 'template-barang.csv' : 'template-zona-bin.csv',
              ).catch(() => notify('err', 'Gagal mengunduh template'))
            }
          >
            Unduh template
          </button>
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (file) setCsv(await file.text());
            }}
          />
          <button className="btn btn--ghost btn--sm" type="button" onClick={() => setCsv(CONTOH[jenis])}>
            Isi contoh
          </button>
        </div>

        <textarea
          className="csvbox"
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
          placeholder={CONTOH[jenis]}
          spellCheck={false}
          aria-label="Isi CSV yang akan diimpor"
        />

        <div className="row">
          <button
            className="btn btn--primary btn--sm"
            type="button"
            disabled={busy !== null || csv.trim().length === 0}
            onClick={() => void jalankan('periksa')}
          >
            {busy === 'periksa' ? 'Memeriksa…' : 'Periksa dulu'}
          </button>
          <button
            className="btn btn--sm"
            type="button"
            disabled={!siapSimpan}
            onClick={() => void jalankan('simpan')}
            title={siapSimpan ? 'Simpan baris yang lolos pemeriksaan' : 'Jalankan pemeriksaan lebih dulu'}
          >
            {busy === 'simpan' ? 'Menyimpan…' : 'Simpan'}
          </button>
          <span className="muted small">Pemeriksaan tidak menulis apa pun — aman dicoba berulang.</span>
        </div>
      </div>

      {hasil && (
        <div className="card">
          <div className="card__head">
            <h2>{hasil.mode === 'periksa' ? 'Hasil pemeriksaan' : 'Hasil simpan'}</h2>
            <span className="muted small">
              {fmtNum(hasil.ringkasan.total)} baris · {hasil.ringkasan.baru} baru · {hasil.ringkasan.perbarui}{' '}
              diperbarui · {hasil.ringkasan.galat} bermasalah
              {hasil.zones_created ? ` · ${hasil.zones_created} zona dibuat` : ''}
            </span>
          </div>

          {hasil.ringkasan.galat === 0 ? (
            <div className="note note--ok">
              {hasil.mode === 'periksa'
                ? 'Semua baris lolos pemeriksaan. Tekan Simpan untuk menulis ke database.'
                : 'Semua baris tersimpan.'}
            </div>
          ) : (
            <div className="note">
              {hasil.ringkasan.galat} baris bermasalah akan dilewati. Perbaiki di CSV lalu periksa ulang.
            </div>
          )}

          <table className="table table--compact" data-testid="tabel-impor">
            <thead>
              <tr>
                <th className="num">Baris</th>
                <th>{jenis === 'items' ? 'SKU' : 'Bin'}</th>
                <th>Nama / Zona</th>
                <th>Status</th>
                <th>Keterangan</th>
              </tr>
            </thead>
            <tbody>
              {hasil.rows.map((r) => (
                <tr key={`${r.line}-${r.sku ?? r.kunci}`}>
                  <td className="num">{r.line}</td>
                  <td className="mono">{r.sku ?? r.kunci}</td>
                  <td className="muted">{jenis === 'items' ? r.name : r.zone}</td>
                  <td>
                    <span className={`pill pill--${r.status === 'baru' ? 'ship' : r.status === 'perbarui' ? 'receipt' : 'adjust'}`}>
                      {r.status}
                    </span>
                  </td>
                  <td className={r.status === 'galat' ? 'neg' : 'muted'}>{r.message ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
