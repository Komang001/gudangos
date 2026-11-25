/**
 * Grafik halaman Ringkasan.
 *
 * Aturan yang dipegang (lihat docs/05-ui-standards.md §11):
 *  - tanpa pustaka grafik: batang CSS, warna dari token, tidak ada hex langsung
 *  - setiap batang punya <title> sehingga angka bisa dibaca tanpa menebak
 *  - setiap grafik punya ringkasan teks (aria-label) dan angka penting tampil sebagai teks
 *  - sumbu memakai satuan yang jelas (qty, jumlah dokumen, jam)
 */

export type DayRow = { date: string; in_qty: number; out_qty: number; movements: number };
export type TypeRow = { movement_type: string; movements: number; qty: number };
export type AgeRow = { bucket: string; label: string; count: number; oldest_hours: number | null };

const BULAN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function tglPendek(iso: string): string {
  const [, m, d] = iso.split('-').map(Number);
  return `${d} ${BULAN[(m ?? 1) - 1]}`;
}

function angka(n: number, desimal = 0): string {
  return n.toLocaleString('id-ID', { minimumFractionDigits: desimal, maximumFractionDigits: desimal });
}

// ---------------------------------------------------------------------------
// Pergerakan 14 hari: masuk di atas garis, keluar di bawah garis.
// ---------------------------------------------------------------------------
export function ThroughputChart({ days, totals }: { days: DayRow[]; totals: { in_qty: number; out_qty: number; movements: number } }) {
  if (days.length === 0) return <div className="empty">Belum ada pergerakan stok pada periode ini.</div>;

  const puncak = Math.max(...days.map((d) => Math.max(d.in_qty, d.out_qty)), 1);
  const hariAktif = days.filter((d) => d.movements > 0).length;
  const rataMasuk = hariAktif === 0 ? 0 : totals.in_qty / hariAktif;
  const ringkas =
    `Grafik pergerakan ${days.length} hari. Total masuk ${angka(totals.in_qty)} unit, ` +
    `keluar ${angka(totals.out_qty)} unit, ${angka(totals.movements)} pergerakan tercatat.`;

  return (
    <div className="chart">
      <div className="chart__legend">
        <span>
          <i className="chart__dot chart__dot--in" /> masuk{' '}
          <strong>{angka(totals.in_qty)}</strong> unit
        </span>
        <span>
          <i className="chart__dot chart__dot--out" /> keluar{' '}
          <strong>{angka(totals.out_qty)}</strong> unit
        </span>
        <span className="chart__legend-note">{angka(totals.movements)} pergerakan</span>
      </div>

      <div className="chart__plot" role="img" aria-label={ringkas}>
        {days.map((d) => {
          const naik = (d.in_qty / puncak) * 100;
          const turun = (d.out_qty / puncak) * 100;
          return (
            <div className="chart__col" key={d.date}>
              <div className="chart__half chart__half--up">
                {d.in_qty > 0 && (
                  <div
                    className="chart__bar chart__bar--in"
                    style={{ height: `${naik}%` }}
                    title={`${tglPendek(d.date)} — masuk ${angka(d.in_qty, 2)} unit`}
                  />
                )}
              </div>
              <div className="chart__zero" />
              <div className="chart__half chart__half--down">
                {d.out_qty > 0 && (
                  <div
                    className="chart__bar chart__bar--out"
                    style={{ height: `${turun}%` }}
                    title={`${tglPendek(d.date)} — keluar ${angka(d.out_qty, 2)} unit`}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="chart__labels" aria-hidden="true">
        {days.map((d) => (
          <span className="chart__label" key={d.date}>
            {tglPendek(d.date)}
          </span>
        ))}
      </div>
      <div className="chart__axis">
        <span>
          skala: 0 – {angka(puncak, 0)} unit/hari · rata-rata masuk {angka(rataMasuk, 1)} unit pada{' '}
          {hariAktif} hari aktif
        </span>
        <span>hari tanpa pergerakan tampil sebagai garis kosong</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Umur persetujuan: empat ember, warna mengikuti tingkat kegentingan.
// ---------------------------------------------------------------------------
export function ApprovalAgingChart({
  buckets,
  pendingTotal,
  oldestHours,
}: {
  buckets: AgeRow[];
  pendingTotal: number;
  oldestHours: number | null;
}) {
  if (pendingTotal === 0) {
    return <div className="empty">Tidak ada penyesuaian yang menunggu persetujuan.</div>;
  }
  const puncak = Math.max(...buckets.map((b) => b.count), 1);
  const nada: Record<string, string> = {
    lt2: 'pos',
    h2_8: 'info',
    h8_24: 'warn',
    gt24: 'neg',
  };

  return (
    <div className="chart">
      <div className="chart__legend">
        <span>
          <strong>{angka(pendingTotal)}</strong> dokumen menunggu
        </span>
        {oldestHours !== null && (
          <span className={oldestHours >= 24 ? 'neg' : 'muted'}>
            terlama {angka(oldestHours, 1)} jam
          </span>
        )}
      </div>
      <div className="hbars">
        {buckets.map((b) => (
          <div className="hbar" key={b.bucket}>
            <span className="hbar__label">{b.label}</span>
            <span className="hbar__track">
              <span
                className={`hbar__fill hbar__fill--${nada[b.bucket] ?? 'info'}`}
                style={{ width: `${(b.count / puncak) * 100}%` }}
                title={`${b.label}: ${angka(b.count)} dokumen`}
              />
            </span>
            <span className="hbar__value num">{angka(b.count)}</span>
          </div>
        ))}
      </div>
      <div className="chart__axis">
        <span>lebih dari 24 jam sebaiknya tidak terjadi — keputusan tertahan berarti stok tidak akurat</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Komposisi pergerakan: ke mana kerja gudang sebenarnya pergi.
// ---------------------------------------------------------------------------
export function TypeComposition({ rows }: { rows: TypeRow[] }) {
  if (rows.length === 0) return <div className="empty">Belum ada pergerakan pada periode ini.</div>;
  const puncak = Math.max(...rows.map((r) => r.qty), 1);

  return (
    <div className="chart">
      <div className="hbars">
        {rows.map((r) => (
          <div className="hbar hbar--wide" key={r.movement_type}>
            <span className="hbar__label">
              <span className={`pill pill--${r.movement_type.toLowerCase()}`}>{r.movement_type}</span>
            </span>
            <span className="hbar__track">
              <span
                className="hbar__fill hbar__fill--info"
                style={{ width: `${(r.qty / puncak) * 100}%` }}
                title={`${r.movement_type}: ${angka(r.qty, 2)} unit dari ${angka(r.movements)} pergerakan`}
              />
            </span>
            <span className="hbar__value num">{angka(r.movements)}×</span>
          </div>
        ))}
      </div>
      <div className="chart__axis">
        <span>panjang batang = jumlah unit; angka kanan = berapa kali jenis itu terjadi</span>
      </div>
    </div>
  );
}
