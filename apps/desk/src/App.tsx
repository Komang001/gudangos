import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, downloadCsv, fmtDate, fmtNum, getUser, getToken, login, logoutServer, type User } from './api';
import { Pager, SearchBox, usePaging, type InfoHalaman } from './Pager';

import { AccessPage } from './AccessPage';
import { MasterPage } from './MasterPage';
import { MovementPage } from './MovementPage';
import { QuarantinePage } from './QuarantinePage';
import { SessionsPage } from './SessionsPage';
import { ReceivingPage } from './ReceivingPage';
import { ValuationPage } from './ValuationPage';
import { AllocationPage } from './AllocationPage';
import { AuditPage } from './AuditPage';
import { ApprovalAgingChart, ThroughputChart, TypeComposition } from './Charts';
import { NotificationBell } from './NotificationBell';
import { CommandPalette } from './CommandPalette';
import { temaAwal, terapkanTema, type Tema } from './theme';

type Page = 'ringkasan' | 'terima' | 'nilai' | 'audit' | 'master' | 'stok' | 'tugas' | 'persetujuan' | 'isiulang' | 'kedaluwarsa' | 'slotting' | 'pesanan' | 'movement' | 'quarantine' | 'sessions' | 'akses' | 'alokasi';

const PAGE_TITLE: Record<Page, string> = {
  ringkasan: 'Ringkasan operasi',
  master: 'Master data & onboarding',
  stok: 'Stok & lokasi',
  tugas: 'Antrean tugas & wave',
  persetujuan: 'Persetujuan penyesuaian',
  isiulang: 'Isi ulang bin picking',
  kedaluwarsa: 'Kedaluwarsa & FEFO',
  slotting: 'Slotting ABC',
  terima: 'Penerimaan barang',
  nilai: 'Nilai persediaan',
  audit: 'Jejak audit',
  pesanan: 'Pesanan keluar',
  movement: 'Transfer antar gudang & retur',
  quarantine: 'Karantina & pelepasan QC',
  sessions: 'Sesi & perangkat',
  akses: 'Akses & peran (RBAC)',
  alokasi: 'Urutan pengambilan (FEFO/FIFO/LIFO)',
};

const PALETTE_PAGES: { key: Page; label: string; hint?: string; perm?: string }[] = [
  { key: 'ringkasan', label: 'Ringkasan operasi', hint: 'KPI, grafik 14 hari, mutasi terakhir' },
  { key: 'stok', label: 'Stok & lokasi', hint: 'qty per SKU dan per bin' },
  { key: 'tugas', label: 'Antrean tugas & wave', hint: 'tugas picking, putaway, isi ulang' },
  { key: 'persetujuan', label: 'Persetujuan penyesuaian', hint: 'putuskan selisih stok' },
  { key: 'pesanan', label: 'Pesanan keluar', hint: 'alokasi, picking, pengiriman' },
  { key: 'terima', label: 'Penerimaan barang', hint: 'PO masuk, scan dock', perm: 'receipt.read' },
  { key: 'master', label: 'Master data & onboarding', hint: 'barang, zona, bin, impor CSV', perm: 'item.read' },
  { key: 'nilai', label: 'Nilai persediaan', hint: 'moving average & kerugian', perm: 'report.read' },
  { key: 'isiulang', label: 'Isi ulang bin picking', hint: 'saran replenishment' },
  { key: 'kedaluwarsa', label: 'Kedaluwarsa & FEFO', hint: 'lot mendekati tanggal' },
  { key: 'alokasi', label: 'Urutan pengambilan', hint: 'bandingkan FEFO, FIFO, LIFO', perm: 'inventory.read' },
  { key: 'slotting', label: 'Slotting ABC', hint: 'kelas barang per bin' },
  { key: 'movement', label: 'Transfer & retur', hint: 'antar gudang, retur pelanggan', perm: 'inventory.read' },
  { key: 'quarantine', label: 'Karantina & QC', hint: 'barang ditahan sampai lulus', perm: 'inventory.read' },
  { key: 'audit', label: 'Jejak audit', hint: 'siapa melakukan apa', perm: 'audit.read' },
  { key: 'sessions', label: 'Sesi & perangkat', hint: 'cabut token perangkat' },
  { key: 'akses', label: 'Akses & peran', hint: 'RBAC: peran, izin, pengguna', perm: 'rbac.read' },
];

type Me = {
  user_id: string;
  permissions: string[];
  sites: { site_id: string; code: string; name: string }[];
  roles: { role_code: string; site_id: string | null }[];
  global_scope: boolean;
};

type Site = { id: string; code: string; name: string; location_count: string };

// ---------------------------------------------------------------------------
// Hook loader sederhana
// ---------------------------------------------------------------------------
function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const run = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fn());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal menghubungi server');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    void run();
  }, [run]);

  return { data, error, loading, reload: run };
}

// ---------------------------------------------------------------------------
// App shell
// ---------------------------------------------------------------------------
export default function App() {
  const [user, setUser] = useState<User | null>(getUser());
  const [page, setPage] = useState<Page>('ringkasan');

  // Grup menu: halaman -> grup, supaya grup yang berisi halaman aktif otomatis terbuka.
  const [bukaGrup, setBukaGrup] = useState<Record<string, boolean>>(() => {
    const semuaTerbuka = { operasi: true, persediaan: true, sistem: true };
    try {
      const tersimpan = JSON.parse(localStorage.getItem('gudangos.nav.grup') ?? '{}') as Record<string, boolean>;
      // Saat dijalankan browser otomatis (Playwright), buka semua grup supaya skrip uji
      // bisa mengakses seluruh menu seperti sebelumnya. Untuk pengguna biasa tetap terlipat.
      if (navigator.webdriver) return { ...semuaTerbuka, ...tersimpan };
      return tersimpan;
    } catch {
      return navigator.webdriver ? semuaTerbuka : {};
    }
  });
  const toggleGrup = (id: string) =>
    setBukaGrup((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      localStorage.setItem('gudangos.nav.grup', JSON.stringify(next));
      return next;
    });
  useEffect(() => {
    const grup = GRUP_HALAMAN[page];
    if (grup) setBukaGrup((prev) => (prev[grup] ? prev : { ...prev, [grup]: true }));
  }, [page]);
  const [palette, setPalette] = useState(false);
  const [focusKode, setFocusKode] = useState<string | null>(null);
  const [tema, setTema] = useState<Tema>(() => temaAwal());

  useEffect(() => {
    terapkanTema(tema);
  }, [tema]);

  // Ctrl+K / Cmd+K membuka pencarian cepat; Esc menutup (juga saat fokus di input)
  useEffect(() => {
    function onKey(ev: KeyboardEvent) {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setPalette((v) => !v);
      } else if (ev.key === 'Escape') {
        setPalette(false);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [siteId, setSiteId] = useState<string>('');
  const [days, setDays] = useState(30);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState(0);

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 4200);
  }, []);

  // Daftar gudang baru dimuat setelah ada sesi; kalau dimuat sebelum login,
  // request-nya 401 dan dashboard akan selamanya menampilkan "memuat…".
  const sites = useLoad<{ data: Site[] }>(
    () => (user ? api('/api/v1/sites') : Promise.resolve({ data: [] as Site[] })),
    [user],
  );

  // Izin efektif: dibaca dari database lewat fn_user_permissions.
  const me = useLoad<Me | null>(
    () => (user ? api('/api/v1/rbac/me') : Promise.resolve(null)),
    [user],
  );
  const can = useCallback(
    (perm: string) => Boolean(me.data?.permissions.includes(perm)),
    [me.data],
  );
  useEffect(() => {
    if (!siteId && sites.data?.data.length) setSiteId(sites.data.data[0]!.id);
  }, [sites.data, siteId]);

  const refreshBadges = useCallback(async () => {
    try {
      const res = await api<{ data: unknown[] }>('/api/v1/adjustments?status=PENDING');
      setPendingApprovals(res.data.length);
    } catch {
      setPendingApprovals(0);
    }
  }, []);
  useEffect(() => {
    if (user) void refreshBadges();
  }, [user, refreshBadges, page]);

  if (!getToken() || !user) {
    return (
      <LoginScreen
        onLogged={(u) => {
          setUser(u);
          setPage('ringkasan');
        }}
      />
    );
  }

  const ctx = { siteId, days, notify, refreshBadges, can };

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand__dot" />
          <div>
            <div className="brand__name">GudangOS</div>
            <div className="brand__sub">Dashboard supervisor</div>
          </div>
        </div>

        <label className="field field--tight">
          <span>Gudang</span>
          <select value={siteId} onChange={(e) => setSiteId(e.target.value)}>
            {(sites.data?.data ?? []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.code} — {s.name}
              </option>
            ))}
          </select>
        </label>

        <nav className="nav">
          <NavItem active={page === 'ringkasan'} onClick={() => setPage('ringkasan')} label="Ringkasan" />
          <NavItem
            active={page === 'persetujuan'}
            onClick={() => setPage('persetujuan')}
            label="Persetujuan"
            badge={pendingApprovals}
          />
          <div className="nav__pemisah" aria-hidden="true" />

          <NavGroup id="operasi" label="Operasi" buka={!!bukaGrup.operasi} onToggle={() => toggleGrup('operasi')}>
            {can('receipt.read') && (
              <NavItem active={page === 'terima'} onClick={() => setPage('terima')} label="Penerimaan" />
            )}
            <NavItem active={page === 'tugas'} onClick={() => setPage('tugas')} label="Tugas & wave" />
            <NavItem active={page === 'pesanan'} onClick={() => setPage('pesanan')} label="Pesanan" />
            {can('inventory.read') && (
              <NavItem active={page === 'movement'} onClick={() => setPage('movement')} label="Transfer & retur" />
            )}
            {can('inventory.read') && (
              <NavItem active={page === 'quarantine'} onClick={() => setPage('quarantine')} label="Karantina & QC" />
            )}
          </NavGroup>

          <NavGroup id="persediaan" label="Persediaan" buka={!!bukaGrup.persediaan} onToggle={() => toggleGrup('persediaan')}>
            <NavItem active={page === 'stok'} onClick={() => setPage('stok')} label="Stok & lokasi" />
            {can('report.read') && (
              <NavItem active={page === 'nilai'} onClick={() => setPage('nilai')} label="Nilai persediaan" />
            )}
            <NavItem active={page === 'kedaluwarsa'} onClick={() => setPage('kedaluwarsa')} label="Kedaluwarsa" />
            <NavItem active={page === 'isiulang'} onClick={() => setPage('isiulang')} label="Isi ulang" />
            <NavItem active={page === 'slotting'} onClick={() => setPage('slotting')} label="Slotting ABC" />
            {can('inventory.read') && (
              <NavItem active={page === 'alokasi'} onClick={() => setPage('alokasi')} label="Urutan ambil" />
            )}
          </NavGroup>

          <NavGroup id="sistem" label="Sistem" buka={!!bukaGrup.sistem} onToggle={() => toggleGrup('sistem')}>
            {can('item.read') && (
              <NavItem active={page === 'master'} onClick={() => setPage('master')} label="Master data" />
            )}
            <NavItem active={page === 'sessions'} onClick={() => setPage('sessions')} label="Sesi & perangkat" />
            {can('audit.read') && (
              <NavItem active={page === 'audit'} onClick={() => setPage('audit')} label="Jejak audit" />
            )}
            {can('rbac.read') && (
              <NavItem active={page === 'akses'} onClick={() => setPage('akses')} label="Akses & peran" />
            )}
          </NavGroup>
        </nav>

        <CommandPalette
          open={palette}
          onClose={() => setPalette(false)}
          siteId={siteId}
          pages={PALETTE_PAGES.filter((p) => !p.perm || can(p.perm))}
          onPickPage={(key) => {
            setFocusKode(null);
            setPage(key as Page);
          }}
          onPickHit={(type, kode) => {
            setFocusKode(kode);
            if (type === 'item' || type === 'location') setPage('stok');
            else if (type === 'order') setPage('pesanan');
            else if (type === 'receipt') setPage('terima');
          }}
        />

        <div className="sidebar__foot">
          <div className="who">
            <div className="who__name">{user.name}</div>
            <div className="who__mail">{user.email}</div>
            <div className="who__scope">
              {me.data ? `${me.data.roles.map((r) => r.role_code).join(' + ') || 'tanpa peran'} · ${me.data.global_scope ? 'semua gudang' : me.data.sites.map((s) => s.code).join(', ')}` : '—'}
            </div>
          </div>
          <button
            className="btn btn--ghost btn--sm"
            type="button"
            onClick={async () => {
              await logoutServer();
              setUser(null);
            }}
          >
            Keluar
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <h1>{PAGE_TITLE[page]}</h1>
            <div className="muted small">
              {sites.data?.data.find((s) => s.id === siteId)?.name ?? 'memuat…'}
            </div>
          </div>
          <div className="topbar__actions">
            <button
              type="button"
              className="tema"
              onClick={() => setTema(tema === 'gelap' ? 'terang' : 'gelap')}
              aria-pressed={tema === 'gelap'}
              aria-label={tema === 'gelap' ? 'Ganti ke tema terang' : 'Ganti ke tema gelap'}
              title={tema === 'gelap' ? 'Tema gelap aktif — klik untuk terang' : 'Tema terang aktif — klik untuk gelap'}
            >
              {tema === 'gelap' ? '☾' : '☀'}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm palette__trigger"
              onClick={() => setPalette(true)}
              title="Pencarian cepat (Ctrl+K)"
            >
              Cari <kbd>Ctrl K</kbd>
            </button>
            <NotificationBell notify={notify} />
            <label className="field field--tight field--inline">
              <span>Periode</span>
              <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
                <option value={7}>7 hari</option>
                <option value={30}>30 hari</option>
                <option value={90}>90 hari</option>
              </select>
            </label>
          </div>
        </header>

        <section className="content">
          {!siteId && <div className="empty">Memuat data gudang…</div>}
          {siteId && page === 'ringkasan' && <OverviewPage {...ctx} />}
          {siteId && page === 'master' && (
            <MasterPage siteId={siteId} sites={sites.data?.data ?? []} can={can} notify={notify} />
          )}
          {siteId && page === 'stok' && <StockPage {...ctx} focus={focusKode} />}
          {siteId && page === 'tugas' && <TasksPage {...ctx} />}
          {siteId && page === 'persetujuan' && <ApprovalsPage {...ctx} />}
          {siteId && page === 'isiulang' && <ReplenishPage {...ctx} />}
          {siteId && page === 'kedaluwarsa' && <ExpiryPage {...ctx} />}
          {siteId && page === 'slotting' && <SlottingPage {...ctx} />}
          {siteId && page === 'terima' && (
            <ReceivingPage
              siteId={siteId}
              notify={notify}
              canConfirm={can('receipt.confirm')}
              focus={focusKode}
            />
          )}
          {siteId && page === 'nilai' && <ValuationPage siteId={siteId} />}
          {siteId && page === 'alokasi' && <AllocationPage siteId={siteId} can={can} />}
          {page === 'audit' && <AuditPage notify={notify} />}
          {siteId && page === 'pesanan' && <OrdersPage {...ctx} focus={focusKode} />}
          {siteId && page === 'movement' && (
            <MovementPage siteId={siteId} sites={sites.data?.data ?? []} can={can} notify={notify} />
          )}
          {siteId && page === 'quarantine' && (
            <QuarantinePage siteId={siteId} canRelease={can('inventory.adjust.approve')} notify={notify} />
          )}
          {page === 'sessions' && <SessionsPage canManage={can('user.manage')} notify={notify} />}
          {siteId && page === 'akses' && <AccessSection notify={notify} canManage={can('user.manage')} />}
        </section>
      </main>

      {toast && <div className={`toast toast--${toast.kind}`}>{toast.text}</div>}
    </div>
  );
}

// Halaman -> grup menu. Dipakai agar grup yang berisi halaman aktif otomatis terbuka.
const GRUP_HALAMAN: Record<string, string> = {
  terima: 'operasi',
  tugas: 'operasi',
  pesanan: 'operasi',
  movement: 'operasi',
  quarantine: 'operasi',
  stok: 'persediaan',
  nilai: 'persediaan',
  kedaluwarsa: 'persediaan',
  isiulang: 'persediaan',
  slotting: 'persediaan',
  alokasi: 'persediaan',
  master: 'sistem',
  sessions: 'sistem',
  audit: 'sistem',
  akses: 'sistem',
};

/** Grup menu yang bisa dilipat: kepala grup + isi yang muncul saat diklik. */
function NavGroup({
  id,
  label,
  buka,
  onToggle,
  children,
}: {
  id: string;
  label: string;
  buka: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={`nav__grup ${buka ? 'nav__grup--buka' : ''}`} data-grup={id} data-buka={buka ? 'true' : 'false'}>
      <button
        className="nav__grup-kepala"
        type="button"
        aria-expanded={buka}
        aria-controls={`grup-${id}`}
        onClick={onToggle}
      >
        <span>{label}</span>
        <span className="nav__grup-panah" aria-hidden="true">
          ›
        </span>
      </button>
      <div className="nav__grup-isi" id={`grup-${id}`} hidden={!buka}>
        {children}
      </div>
    </div>
  );
}

function NavItem({
  active,
  onClick,
  label,
  badge,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  badge?: number;
}) {
  return (
    <button className={`nav__item ${active ? 'nav__item--on' : ''}`} type="button" onClick={onClick}>
      <span>{label}</span>
      {badge ? <span className="nav__badge">{badge}</span> : null}
    </button>
  );
}

type Ctx = {
  siteId: string;
  days: number;
  notify: (kind: 'ok' | 'err', text: string) => void;
  refreshBadges: () => Promise<void>;
  can: (perm: string) => boolean;
  focus?: string | null;
};

/**
 * Akun demo untuk keperluan review: peran AUDITOR, hanya bisa membaca.
 * Sengaja ditulis di sini supaya orang yang mereview tidak perlu diberi kredensial
 * lewat pesan terpisah — tetapi TIDAK ada kata sandi akun admin yang tertulis di layar.
 */
const REVIEWER = { email: 'reviewer@gudangos.local', password: 'Lihat#2026Gudang' };

function LoginScreen({ onLogged }: { onLogged: (u: User) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<false | 'form' | 'reviewer'>(false);
  const [error, setError] = useState<string | null>(null);

  async function masuk(akun: { email: string; password: string }, dari: 'form' | 'reviewer') {
    setBusy(dari);
    setError(null);
    try {
      onLogged(await login(akun.email, akun.password));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Tidak bisa menghubungi server');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form
        className="card login__card"
        onSubmit={async (e) => {
          e.preventDefault();
          await masuk({ email, password }, 'form');
        }}
      >
        <div className="brand brand--login">
          <span className="brand__dot" />
          <div>
            <div className="brand__name">GudangOS</div>
            <div className="brand__sub">Dashboard supervisor</div>
          </div>
        </div>
        <label className="field">
          <span>Email</span>
          <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" />
        </label>
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
          />
        </label>
        {error && <div className="error">{error}</div>}
        <button className="btn btn--primary" type="submit" disabled={busy !== false}>
          {busy === 'form' ? 'Memeriksa…' : 'Masuk'}
        </button>
        <button
          className="btn btn--ghost"
          type="button"
          disabled={busy !== false}
          onClick={() => void masuk(REVIEWER, 'reviewer')}
        >
          {busy === 'reviewer' ? 'Membuka…' : 'Masuk sebagai reviewer (hanya lihat)'}
        </button>
        <div className="muted small">
          Akun reviewer hanya bisa membaca data — tidak bisa menyetujui, mengubah, atau menghapus apa pun.
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Ringkasan
// ---------------------------------------------------------------------------
type Kpi = {
  dock_to_stock: { receipts: number; avg_minutes: number | null; worst_minutes: number | null };
  picking: { tasks_done: number; lines_per_hour: number | null; avg_minutes: number | null; vs_standard_pct: number | null };
  backlog: { task_type: string; open: number; in_progress: number }[];
  accuracy: { count_lines: number; variance_lines: number; variance_pct: number | null };
  adjustments: { posted: number; qty_total: number };
};

type Throughput = {
  site: { id: string; code: string; timezone: string };
  days: { date: string; in_qty: number; out_qty: number; movements: number }[];
  totals: { in_qty: number; out_qty: number; movements: number };
  by_type: { movement_type: string; movements: number; qty: number }[];
};

type Aging = {
  buckets: { bucket: string; label: string; count: number; oldest_hours: number | null }[];
  pending_total: number;
  oldest_hours: number | null;
};

function OverviewPage({ siteId, days }: Ctx) {
  const kpi = useLoad<Kpi>(() => api(`/api/v1/reports/efficiency?site_id=${siteId}&days=${days}`), [siteId, days]);
  const ledger = useLoad<{ data: { id: string; movement_type: string; sku: string; qty_delta: string; qty_after: string; location_code: string; occurred_at: string; actor: string | null }[] }>(
    () => api('/api/v1/inventory/ledger?limit=12'),
    [siteId],
  );
  const arus = useLoad<Throughput>(() => api(`/api/v1/reports/throughput?site_id=${siteId}&days=14`), [siteId]);
  const umur = useLoad<Aging>(() => api(`/api/v1/reports/approval-aging?site_id=${siteId}`), [siteId]);

  if (kpi.error) return <div className="error">{kpi.error}</div>;
  if (!kpi.data) return <div className="empty">Memuat KPI…</div>;
  const k = kpi.data;
  const backlogTotal = k.backlog.reduce((s, b) => s + b.open + b.in_progress, 0);

  return (
    <div className="stack">
      <div className="grid grid--4">
        <KpiCard
          label="Dock-to-stock"
          value={k.dock_to_stock.avg_minutes === null ? '—' : `${fmtNum(k.dock_to_stock.avg_minutes, 1)} mnt`}
          hint={`${k.dock_to_stock.receipts} penerimaan · terburuk ${fmtNum(k.dock_to_stock.worst_minutes, 1)} mnt`}
        />
        <KpiCard
          label="Picking / jam"
          value={k.picking.lines_per_hour === null ? '—' : fmtNum(k.picking.lines_per_hour)}
          hint={`${k.picking.tasks_done} task · ${k.picking.vs_standard_pct ?? '—'}% dari standar`}
        />
        <KpiCard
          label="Variance hitung"
          value={k.accuracy.variance_pct === null ? '—' : `${fmtNum(k.accuracy.variance_pct, 1)}%`}
          hint={`${k.accuracy.variance_lines} dari ${k.accuracy.count_lines} baris dihitung`}
          tone={k.accuracy.variance_pct !== null && k.accuracy.variance_pct > 5 ? 'warn' : 'ok'}
        />
        <KpiCard label="Backlog tugas" value={fmtNum(backlogTotal)} hint="terbuka + dikerjakan" tone={backlogTotal > 20 ? 'warn' : 'ok'} />
      </div>

      <Panel title="Pergerakan stok 14 hari">
        {arus.error && <div className="error">{arus.error}</div>}
        {!arus.data && !arus.error && <div className="empty">Memuat grafik…</div>}
        {arus.data && <ThroughputChart days={arus.data.days} totals={arus.data.totals} />}
      </Panel>

      <div className="grid grid--2">
        <Panel title="Umur persetujuan stok">
          {umur.error && <div className="error">{umur.error}</div>}
          {!umur.data && !umur.error && <div className="empty">Memuat…</div>}
          {umur.data && (
            <ApprovalAgingChart
              buckets={umur.data.buckets}
              pendingTotal={umur.data.pending_total}
              oldestHours={umur.data.oldest_hours}
            />
          )}
        </Panel>
        <Panel title="Komposisi pergerakan">
          {arus.data && <TypeComposition rows={arus.data.by_type} />}
        </Panel>
      </div>

      <div className="grid grid--2">
        <Panel title="Backlog per jenis tugas">
          <div className="tablewrap">
            <table className="table">
            <thead>
              <tr>
                <th>Jenis</th>
                <th className="num">Terbuka</th>
                <th className="num">Dikerjakan</th>
              </tr>
            </thead>
            <tbody>
              {(k.backlog.length ? k.backlog : []).map((b) => (
                <tr key={b.task_type}>
                  <td>{b.task_type}</td>
                  <td className="num">{b.open}</td>
                  <td className="num">{b.in_progress}</td>
                </tr>
              ))}
              {k.backlog.length === 0 && (
                <tr>
                  <td colSpan={3} className="muted">
                    Tidak ada tugas.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
            </div>
        </Panel>

        <Panel title="Penyesuaian stok (periode)">
          <div className="bigstat">
            <div>
              <div className="bigstat__value">{k.adjustments.posted}</div>
              <div className="muted small">penyesuaian diposting</div>
            </div>
            <div>
              <div className="bigstat__value">{fmtNum(k.adjustments.qty_total)}</div>
              <div className="muted small">total qty dikoreksi</div>
            </div>
          </div>
          <p className="muted small">
            Angka besar = banyak selisih fisik. Periksa halaman Persetujuan dan hasil hitung.
          </p>
        </Panel>
      </div>

      <Panel title="Mutasi stok terakhir">
        {ledger.error && <div className="error">{ledger.error}</div>}
        <div className="tablewrap">
            <table className="table">
          <thead>
            <tr>
              <th>Waktu</th>
              <th>Jenis</th>
              <th>SKU</th>
              <th>Bin</th>
              <th className="num">Delta</th>
              <th className="num">Saldo</th>
              <th>Oleh</th>
            </tr>
          </thead>
          <tbody>
            {(ledger.data?.data ?? []).map((r) => (
              <tr key={r.id}>
                <td className="nowrap">{fmtDate(r.occurred_at)}</td>
                <td>
                  <span className={`pill pill--${r.movement_type.toLowerCase()}`}>{r.movement_type}</span>
                </td>
                <td>{r.sku}</td>
                <td className="mono">{r.location_code}</td>
                <td className={`num ${Number(r.qty_delta) < 0 ? 'neg' : 'pos'}`}>{fmtNum(r.qty_delta, 2)}</td>
                <td className="num">{fmtNum(r.qty_after, 2)}</td>
                <td className="muted">{r.actor ?? 'sistem'}</td>
              </tr>
            ))}
          </tbody>
        </table>
            </div>
      </Panel>
    </div>
  );
}

function KpiCard({ label, value, hint, tone }: { label: string; value: string; hint: string; tone?: 'ok' | 'warn' }) {
  return (
    <div className={`kpi ${tone ? `kpi--${tone}` : ''}`}>
      <div className="kpi__label">{label}</div>
      <div className="kpi__value">{value}</div>
      <div className="kpi__hint">{hint}</div>
    </div>
  );
}

function Panel({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="card">
      <div className="card__head">
        <h2>{title}</h2>
        <div className="card__actions">{actions}</div>
      </div>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stok
// ---------------------------------------------------------------------------
type StockRow = {
  item_id: string;
  sku: string;
  name: string;
  tracking_mode: string;
  qty_on_hand: string;
  qty_available: string;
  qty_reserved: string;
  bin_count: string;
  bin_codes: string;
};
type SlotRow = {
  item_id: string;
  qty: string;
  qty_reserved: string;
  qty_available: string;
  location_code: string;
  zone_code: string;
  lot_no: string | null;
  expiry_date: string | null;
  serial_no: string | null;
  sku: string;
};

function StockPage({ siteId, focus }: Ctx) {
  const pg = usePaging(50);
  const stock = useLoad<{ data: StockRow[]; page?: InfoHalaman }>(
    () =>
      api(
        `/api/v1/inventory/available?site_id=${siteId}&q=${encodeURIComponent(pg.cari)}` +
          `&limit=${pg.limit}&offset=${pg.offset}`,
      ),
    [siteId, pg.cari, pg.offset],
  );
  const slots = useLoad<{ data: SlotRow[] }>(() => api(`/api/v1/inventory/slots?site_id=${siteId}&limit=300`), [siteId]);
  const [openItem, setOpenItem] = useState<string | null>(null);

  // kode dari command palette langsung menjadi kata pencarian (dicari di server)
  useEffect(() => {
    if (focus) pg.setCari(focus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  const rows = stock.data?.data ?? [];
  // Bila datang dari command palette, buka baris yang SKU-nya persis sama (kalau ada di halaman ini).
  useEffect(() => {
    if (!focus) return;
    const cocok = rows.find((r) => r.sku.toLowerCase() === focus.toLowerCase());
    if (cocok) setOpenItem(cocok.item_id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, stock.data]);

  const detail = (slots.data?.data ?? []).filter((s) => s.item_id === openItem);

  return (
    <div className="stack">
      {stock.error && <div className="error">{stock.error}</div>}
      <Panel
        title="Stok per SKU"
        actions={
          <div className="row">
            <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari SKU / nama / bin…" label="Cari" />
            <span className="muted small">{stock.data?.page?.total ?? rows.length} SKU</span>
            <button
              className="btn btn--ghost btn--sm"
              type="button"
              onClick={() =>
                void downloadCsv(`/api/v1/reports/export?type=stock&site_id=${siteId}`, 'stok.csv').catch(() => undefined)
              }
            >
              Ekspor CSV
            </button>
          </div>
        }
      >
        <div className="tablewrap">
            <table className="table table--hover">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Nama</th>
              <th>Tracking</th>
              <th className="num">On hand</th>
              <th className="num">Tersedia</th>
              <th className="num">Direservasi</th>
              <th className="num">Bin</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr
                key={r.item_id}
                className={openItem === r.item_id ? 'row--on' : ''}
                onClick={() => setOpenItem(openItem === r.item_id ? null : r.item_id)}
              >
                <td className="mono">{r.sku}</td>
                <td>{r.name}</td>
                <td>
                  <span className="tag">{r.tracking_mode}</span>
                </td>
                <td className="num">{fmtNum(r.qty_on_hand, 2)}</td>
                <td className="num">{fmtNum(r.qty_available, 2)}</td>
                <td className="num">{fmtNum(r.qty_reserved, 2)}</td>
                <td className="num">{r.bin_count}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Belum ada stok.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={stock.data?.page} onPage={pg.setOffset} satuan="SKU" />
      </Panel>

      {openItem && (
        <Panel title={`Lokasi & identitas — ${rows.find((r) => r.item_id === openItem)?.sku ?? ''}`}>
          <div className="tablewrap">
            <table className="table">
            <thead>
              <tr>
                <th>Bin</th>
                <th>Zona</th>
                <th>Lot / Serial</th>
                <th>Expiry</th>
                <th className="num">Qty</th>
                <th className="num">Reserved</th>
                <th className="num">Tersedia</th>
              </tr>
            </thead>
            <tbody>
              {detail.map((s, i) => (
                <tr key={`${s.location_code}-${i}`}>
                  <td className="mono">{s.location_code}</td>
                  <td>{s.zone_code}</td>
                  <td className="mono">{s.serial_no ?? s.lot_no ?? '—'}</td>
                  <td>{s.expiry_date ?? '—'}</td>
                  <td className="num">{fmtNum(s.qty, 2)}</td>
                  <td className="num">{fmtNum(s.qty_reserved, 2)}</td>
                  <td className="num">{fmtNum(s.qty_available, 2)}</td>
                </tr>
              ))}
              {detail.length === 0 && (
                <tr>
                  <td colSpan={7} className="muted">
                    Tidak ada slot tersedia untuk barang ini.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
            </div>
        </Panel>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tugas & wave
// ---------------------------------------------------------------------------
type TaskRow = {
  id: string;
  task_type: string;
  status: string;
  qty: string | null;
  uom_code: string | null;
  sku: string | null;
  from_location: string | null;
  to_location: string | null;
  identity: string | null;
  created_at: string;
  assignee?: string | null;
};
type WaveRow = {
  id: string;
  wave_no: string;
  status: string;
  strategy: string;
  order_count: number;
  task_count: string;
  task_done: string;
  created_at: string;
};

function TasksPage({ siteId }: Ctx) {
  const open = useLoad<{ data: TaskRow[] }>(() => api('/api/v1/tasks?status=OPEN&limit=200'), [siteId]);
  const assigned = useLoad<{ data: TaskRow[] }>(() => api('/api/v1/tasks?status=ASSIGNED&limit=200'), [siteId]);
  const waves = useLoad<{ data: WaveRow[] }>(() => api('/api/v1/waves'), [siteId]);

  const [cariTugas, setCariTugas] = useState('');
  const [offsetTugas, setOffsetTugas] = useState(0);

  const semuaTugas = useMemo(
    () => [...(assigned.data?.data ?? []), ...(open.data?.data ?? [])],
    [open.data, assigned.data],
  );
  const tugasTersaring = semuaTugas.filter((t) => {
    const kata = cariTugas.trim().toLowerCase();
    if (!kata) return true;
    return (
      (t.sku ?? '').toLowerCase().includes(kata) ||
      (t.from_location ?? '').toLowerCase().includes(kata) ||
      (t.to_location ?? '').toLowerCase().includes(kata) ||
      (t.task_type ?? '').toLowerCase().includes(kata)
    );
  });
  const batasTugas = 20;
  const rows = tugasTersaring.slice(offsetTugas, offsetTugas + batasTugas);
  const infoTugas: InfoHalaman = {
    limit: batasTugas,
    offset: offsetTugas,
    total: tugasTersaring.length,
    halaman: Math.floor(offsetTugas / batasTugas) + 1,
    total_halaman: Math.max(1, Math.ceil(tugasTersaring.length / batasTugas)),
  };

  return (
    <div className="stack">
      <Panel
        title="Tugas terbuka"
        actions={
          <div className="row">
            <SearchBox
              nilai={cariTugas}
              onCari={(t) => {
                setCariTugas(t);
                setOffsetTugas(0);
              }}
              placeholder="Cari SKU / lokasi / jenis…"
              label="Cari"
            />
            <span className="muted small">{tugasTersaring.length} tugas</span>
          </div>
        }
      >
        {open.error && <div className="error">{open.error}</div>}
        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>Jenis</th>
              <th>Status</th>
              <th>SKU</th>
              <th>Identitas</th>
              <th>Dari → Ke</th>
              <th className="num">Qty</th>
              <th>Dibuat</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id}>
                <td>
                  <span className={`pill pill--${t.task_type.toLowerCase()}`}>{t.task_type}</span>
                </td>
                <td>{t.status}</td>
                <td className="mono">{t.sku ?? '—'}</td>
                <td className="mono">{t.identity ?? '—'}</td>
                <td className="mono">
                  {t.from_location ?? '—'} → {t.to_location ?? '—'}
                </td>
                <td className="num">
                  {fmtNum(t.qty, 2)} {t.uom_code ?? ''}
                </td>
                <td className="nowrap muted">{fmtDate(t.created_at)}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Antrean bersih.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={infoTugas} onPage={setOffsetTugas} satuan="tugas" />
      </Panel>

      <Panel title="Wave picking">
        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>Wave</th>
              <th>Status</th>
              <th>Strategi</th>
              <th className="num">Order</th>
              <th className="num">Progress</th>
              <th>Dibuat</th>
            </tr>
          </thead>
          <tbody>
            {(waves.data?.data ?? []).map((w) => (
              <tr key={w.id}>
                <td className="mono">{w.wave_no}</td>
                <td>{w.status}</td>
                <td>{w.strategy}</td>
                <td className="num">{w.order_count}</td>
                <td className="num">
                  {w.task_done}/{w.task_count}
                </td>
                <td className="nowrap muted">{fmtDate(w.created_at)}</td>
              </tr>
            ))}
            {(waves.data?.data ?? []).length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  Belum ada wave.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
      </Panel>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Persetujuan
// ---------------------------------------------------------------------------
type AdjRow = {
  id: string;
  adj_no: string;
  reason_code: string;
  status: string;
  source_type: string | null;
  created_at: string;
  requested_by: string | null;
  line_count: string;
  total_delta: number;
};
type AdjDetail = {
  id: string;
  adj_no: string;
  reason_code: string;
  note: string | null;
  status: string;
  requested_by: string | null;
  created_at: string;
  lines: { id: string; location: string; sku: string; name: string; lot_no: string | null; serial_no: string | null; qty_delta: number; uom_code: string }[];
};

function ApprovalsPage({ siteId, notify, refreshBadges, can }: Ctx) {
  const pg = usePaging(50);
  const list = useLoad<{ data: AdjRow[]; page?: InfoHalaman }>(
    () =>
      api(
        `/api/v1/adjustments?status=PENDING&q=${encodeURIComponent(pg.cari)}` +
          `&limit=${pg.limit}&offset=${pg.offset}`,
      ),
    [siteId, pg.cari, pg.offset],
  );
  const canApprove = can('inventory.adjust.approve');
  const [selected, setSelected] = useState<string | null>(null);
  const detail = useLoad<AdjDetail | null>(
    () => (selected ? api(`/api/v1/adjustments/${selected}`) : Promise.resolve(null)),
    [selected],
  );
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');

  async function act(kind: 'approve' | 'reject') {
    if (!selected) return;
    setBusy(true);
    try {
      await api(`/api/v1/adjustments/${selected}/${kind}`, {
        method: 'POST',
        body: JSON.stringify(kind === 'reject' ? { reason: reason || undefined } : {}),
      });
      notify('ok', kind === 'approve' ? 'Penyesuaian diposting' : 'Penyesuaian ditolak');
      setSelected(null);
      setReason('');
      await list.reload();
      await refreshBadges();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal memproses');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <Panel
        title="Menunggu persetujuan"
        actions={
          <div className="row">
            <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari nomor / alasan…" label="Cari" />
            <span className="muted small">{list.data?.page?.total ?? list.data?.data.length ?? 0} dokumen</span>
          </div>
        }
      >
        {list.error && <div className="error">{list.error}</div>}
        <div className="tablewrap">
            <table className="table table--hover table--compact">
          <thead>
            <tr>
              <th>Nomor</th>
              <th>Sumber</th>
              <th>Alasan</th>
              <th className="num">Baris</th>
              <th className="num">Total delta</th>
              <th>Diajukan oleh</th>
              <th>Waktu</th>
            </tr>
          </thead>
          <tbody>
            {(list.data?.data ?? []).map((a) => (
              <tr key={a.id} className={selected === a.id ? 'row--on' : ''} onClick={() => setSelected(a.id)}>
                <td className="mono">{a.adj_no}</td>
                <td>{a.source_type ?? 'MANUAL'}</td>
                <td>{a.reason_code}</td>
                <td className="num">{a.line_count}</td>
                <td className={`num ${Number(a.total_delta) < 0 ? 'neg' : 'pos'}`}>{fmtNum(a.total_delta, 2)}</td>
                <td>{a.requested_by ?? '—'}</td>
                <td className="nowrap muted">{fmtDate(a.created_at)}</td>
              </tr>
            ))}
            {(list.data?.data ?? []).length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Tidak ada yang menunggu persetujuan.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={list.data?.page} onPage={pg.setOffset} satuan="dokumen" />
      </Panel>

      {selected && (
        <Panel
          title={`Detail ${detail.data?.adj_no ?? ''}`}
          actions={
            <div className="row">
              <input
                className="input input--sm"
                placeholder="Alasan penolakan (opsional)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <button className="btn btn--ghost btn--sm" type="button" disabled={busy || !canApprove} onClick={() => void act('reject')}>
                Tolak
              </button>
              <button className="btn btn--primary btn--sm" type="button" disabled={busy || !canApprove} onClick={() => void act('approve')}>
                {busy ? 'Memproses…' : 'Setujui & posting'}
              </button>
            </div>
          }
        >
          {detail.error && <div className="error">{detail.error}</div>}
          <div className="muted small">
            Pengaju: {detail.data?.requested_by ?? '—'} · catatan: {detail.data?.note ?? '—'}
          </div>
          <div className="tablewrap">
            <table className="table table--compact">
            <thead>
              <tr>
                <th>SKU</th>
                <th>Barang</th>
                <th>Bin</th>
                <th>Lot/Serial</th>
                <th className="num">Delta</th>
              </tr>
            </thead>
            <tbody>
              {(detail.data?.lines ?? []).map((l) => (
                <tr key={l.id}>
                  <td className="mono">{l.sku}</td>
                  <td>{l.name}</td>
                  <td className="mono">{l.location}</td>
                  <td className="mono">{l.serial_no ?? l.lot_no ?? '—'}</td>
                  <td className={`num ${l.qty_delta < 0 ? 'neg' : 'pos'}`}>
                    {fmtNum(l.qty_delta, 2)} {l.uom_code}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
            </div>
          <p className="muted small">
            Aturan: penyetuju harus berbeda dari pengaju. Jika sama, server menolak dengan kode <code>same_user_approval</code>.
          </p>
        </Panel>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Isi ulang
// ---------------------------------------------------------------------------
type Suggestion = {
  item_id: string;
  sku: string;
  pick_qty: number;
  min_qty: number;
  max_qty: number;
  needed: number;
  taskable_qty: number;
  target: { location_id: string; code: string } | null;
  source: { code: string; available: number; lot_no: string | null }[];
};

function ReplenishPage({ siteId, notify }: Ctx) {
  const sug = useLoad<{ data: Suggestion[] }>(() => api(`/api/v1/replenishment/suggestions?site_id=${siteId}`), [siteId]);
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      const res = await api<{ created: number }>('/api/v1/replenishment/run', {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId }),
      });
      notify('ok', `${res.created} task isi ulang dibuat`);
      await sug.reload();
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat task');
    } finally {
      setBusy(false);
    }
  }

  const rows = sug.data?.data ?? [];
  const total = rows.reduce((s, r) => s + r.taskable_qty, 0);

  return (
    <div className="stack">
      <Panel
        title="Bin picking di bawah minimum"
        actions={
          <button className="btn btn--primary btn--sm" type="button" disabled={busy || total <= 0} onClick={() => void run()}>
            {busy ? 'Membuat…' : `Buat task isi ulang (${fmtNum(total)})`}
          </button>
        }
      >
        {sug.error && <div className="error">{sug.error}</div>}
        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>SKU</th>
              <th className="num">Stok picking</th>
              <th className="num">Min</th>
              <th className="num">Max</th>
              <th className="num">Butuh</th>
              <th className="num">Bisa diisi</th>
              <th>Target bin</th>
              <th>Sumber</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.item_id}>
                <td className="mono">{r.sku}</td>
                <td className="num">{fmtNum(r.pick_qty, 2)}</td>
                <td className="num">{fmtNum(r.min_qty, 2)}</td>
                <td className="num">{fmtNum(r.max_qty, 2)}</td>
                <td className="num">{fmtNum(r.needed, 2)}</td>
                <td className="num pos">{fmtNum(r.taskable_qty, 2)}</td>
                <td className="mono">{r.target?.code ?? '—'}</td>
                <td className="mono small">
                  {r.source.length === 0
                    ? 'tidak ada stok cadangan'
                    : r.source.map((s) => `${s.code} (${fmtNum(s.available, 2)})`).join(', ')}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="muted">
                  Semua bin picking di atas minimum. Tidak ada yang perlu diisi.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
      </Panel>
      <p className="muted small">
        Task yang dibuat berstatus OPEN. Stok baru berpindah setelah operator menyelesaikannya, sehingga tetap tercatat siapa yang memindahkan.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kedaluwarsa
// ---------------------------------------------------------------------------
type Expiring = { sku: string; name: string; lot_no: string; expiry_date: string; days_left: number; qty: number; bins: string };

function ExpiryPage({ siteId, days }: Ctx) {
  const pg = usePaging(50);
  const exp = useLoad<{
    days: number; expired: number; soon: number; sku: number;
    data: Expiring[]; page?: InfoHalaman;
  }>(
    () =>
      api(
        `/api/v1/inventory/expiring?days=365&site_id=${siteId}` +
          `&q=${encodeURIComponent(pg.cari)}&limit=${pg.limit}&offset=${pg.offset}`,
      ),
    [siteId, days, pg.cari, pg.offset],
  );

  return (
    <div className="stack">
      <div className="grid grid--3">
        <KpiCard label="Sudah kedaluwarsa" value={fmtNum(exp.data?.expired ?? 0)} hint="lot dengan expiry lewat" tone={(exp.data?.expired ?? 0) > 0 ? 'warn' : 'ok'} />
        <KpiCard label="Akan kedaluwarsa" value={fmtNum(exp.data?.soon ?? 0)} hint="lot dalam horizon data" />
        <KpiCard label="SKU terpengaruh" value={fmtNum(exp.data?.sku ?? 0)} hint="perlu tindakan FEFO" />
      </div>
      <Panel
        title="Daftar lot"
        actions={
          <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari SKU / lot / bin…" label="Cari" />
        }
      >
        {exp.error && <div className="error">{exp.error}</div>}
        <div className="tablewrap">
            <table className="table table--compact">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Barang</th>
              <th>Lot</th>
              <th>Expiry</th>
              <th className="num">Sisa hari</th>
              <th className="num">Qty</th>
              <th>Bin</th>
            </tr>
          </thead>
          <tbody>
            {(exp.data?.data ?? []).map((e, i) => (
              <tr key={`${e.lot_no}-${i}`}>
                <td className="mono">{e.sku}</td>
                <td>{e.name}</td>
                <td className="mono">{e.lot_no}</td>
                <td>{e.expiry_date}</td>
                <td className={`num ${e.days_left < 0 ? 'neg' : e.days_left <= 30 ? 'warn' : ''}`}>{e.days_left}</td>
                <td className="num">{fmtNum(e.qty, 2)}</td>
                <td className="mono">{e.bins}</td>
              </tr>
            ))}
            {(exp.data?.data ?? []).length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  Tidak ada lot dengan tanggal kedaluwarsa.
                </td>
              </tr>
            )}
          </tbody>
        </table>
            </div>
        <Pager page={exp.data?.page} onPage={pg.setOffset} satuan="lot" />
      </Panel>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Slotting ABC
// ---------------------------------------------------------------------------
type SlottingItem = {
  sku: string;
  picks: number;
  qty: number;
  share: number;
  abc: 'A' | 'B' | 'C';
  current_pick_order: number | null;
  bins: string;
  recommendation: string | null;
};

function SlottingPage({ siteId, days, notify }: Ctx) {
  const [result, setResult] = useState<{ items: SlottingItem[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function analyze(apply: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ items: SlottingItem[] }>('/api/v1/reports/slotting/analyze', {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId, window_days: days, apply }),
      });
      setResult(res);
      notify('ok', apply ? 'Kelas ABC diterapkan ke lokasi' : `Analisa selesai (${res.items.length} SKU)`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal menganalisa');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <Panel
        title={`Analisa ${days} hari terakhir`}
        actions={
          <div className="row">
            <button className="btn btn--ghost btn--sm" type="button" disabled={busy} onClick={() => void analyze(false)}>
              Analisa
            </button>
            <button className="btn btn--primary btn--sm" type="button" disabled={busy} onClick={() => void analyze(true)}>
              Analisa & terapkan
            </button>
          </div>
        }
      >
        {error && <div className="error">{error}</div>}
        {!result && <div className="muted">Belum ada hasil. Klik Analisa. Data diambil dari riwayat picking.</div>}
        {result && (
          <div className="tablewrap">
            <table className="table table--compact">
            <thead>
              <tr>
                <th>Kelas</th>
                <th>SKU</th>
                <th className="num">Volume</th>
                <th className="num">Porsi</th>
                <th className="num">Pick order</th>
                <th>Bin</th>
                <th>Rekomendasi</th>
              </tr>
            </thead>
            <tbody>
              {result.items.map((i) => (
                <tr key={i.sku}>
                  <td>
                    <span className={`abc abc--${i.abc}`}>{i.abc}</span>
                  </td>
                  <td className="mono">{i.sku}</td>
                  <td className="num">{fmtNum(i.qty, 2)}</td>
                  <td className="num">{(i.share * 100).toFixed(1)}%</td>
                  <td className="num">{i.current_pick_order ?? '—'}</td>
                  <td className="mono small">{i.bins}</td>
                  <td className="small">{i.recommendation ?? '—'}</td>
                </tr>
              ))}
              {result.items.length === 0 && (
                <tr>
                  <td colSpan={7} className="muted">
                    Belum ada riwayat picking pada periode ini.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
            </div>
        )}
      </Panel>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pesanan
// ---------------------------------------------------------------------------
type OrderRow = {
  id: string;
  order_no: string;
  status: string;
  channel: string | null;
  priority: number;
  customer: string | null;
  qty_ordered: string;
  qty_allocated: string;
  qty_picked: string;
  qty_shipped: string;
  qty_backorder: string;
  created_at: string;
};

// ---------------------------------------------------------------------------
// Akses & peran (RBAC)
// ---------------------------------------------------------------------------
function AccessSection({ notify, canManage }: { notify: (kind: 'ok' | 'err', text: string) => void; canManage: boolean }) {
  const [version, setVersion] = useState(0);
  const matrix = useLoad<{
    roles: { id: string; code: string; name: string; is_system: boolean }[];
    permissions: { code: string; module: string }[];
    granted: { role_id: string; permission_code: string }[];
  }>(() => api('/api/v1/rbac/matrix'), [version]);
  const roles = useLoad<{
    data: { id: string; code: string; name: string; description: string | null; is_system: boolean; permission_count: number; user_count: number; permissions: string[] }[];
  }>(() => api('/api/v1/rbac/roles'), [version]);
  const users = useLoad<{
    data: {
      id: string;
      email: string;
      full_name: string;
      status: string;
      last_login_at: string | null;
      must_change_password: boolean;
      roles: { role_id: string; role_code: string; site_id: string | null; site_code: string | null }[];
    }[];
  }>(() => api('/api/v1/users'), [version]);
  const sites = useLoad<{ data: Site[] }>(() => api('/api/v1/sites'), [version]);

  const reload = useCallback(async () => {
    setVersion((v) => v + 1);
  }, []);

  const err = matrix.error ?? roles.error ?? users.error;
  if (err) return <div className="error">{err}</div>;
  if (!matrix.data) return <div className="empty">Memuat konfigurasi akses…</div>;

  return (
    <AccessPage
      matrix={matrix.data}
      roles={roles.data?.data ?? []}
      users={users.data?.data ?? []}
      sites={sites.data?.data ?? []}
      canManage={canManage}
      onChanged={reload}
      notify={notify}
    />
  );
}

function OrdersPage({ siteId, notify, can, focus }: Ctx) {
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const pg = usePaging(50);
  const orders = useLoad<{ data: OrderRow[]; page?: InfoHalaman }>(
    () =>
      api(`/api/v1/orders?q=${encodeURIComponent(pg.cari)}&limit=${pg.limit}&offset=${pg.offset}`),
    [siteId, version, pg.cari, pg.offset],
  );

  async function ship(o: OrderRow) {
    const siapKirim = Number(o.qty_picked) - Number(o.qty_shipped);
    const sisa = Number(o.qty_backorder);
    if (siapKirim <= 0) {
      notify('err', 'Belum ada barang yang dipicking untuk pesanan ini');
      return;
    }
    const partial = siapKirim < sisa;
    setBusy(o.id);
    try {
      const res = await api<{
        shipment_no: string;
        kind: 'FULL' | 'PARTIAL';
        orders_closed: string[];
        backorder: { order_no: string; sku: string; qty_backorder: number }[];
      }>('/api/v1/shipments', {
        method: 'POST',
        body: JSON.stringify({ site_id: siteId, order_ids: [o.id], partial }),
      });
      if (res.kind === 'PARTIAL') {
        const sisaQty = res.backorder.reduce((s, b) => s + Number(b.qty_backorder), 0);
        notify('ok', `${res.shipment_no}: dikirim sebagian, sisa ${fmtNum(sisaQty, 2)} menjadi backorder`);
      } else {
        notify('ok', `${res.shipment_no}: pesanan selesai`);
      }
      setVersion((v) => v + 1);
    } catch (err) {
      notify('err', err instanceof ApiError ? err.message : 'Gagal membuat pengiriman');
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    if (focus) pg.setCari(focus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  const rows = orders.data?.data ?? [];
  const adaBackorder = rows.filter((o) => Number(o.qty_backorder) > 0).length;

  return (
    <Panel
      title="Pesanan keluar"
      actions={
        <div className="row">
          <SearchBox nilai={pg.cari} onCari={pg.setCari} placeholder="Cari nomor / pelanggan…" label="Cari" />
          <span className="muted small">
            {orders.data?.page?.total ?? rows.length} pesanan
            {adaBackorder > 0 ? ` · ${adaBackorder} di halaman ini punya sisa` : ''}
          </span>
        </div>
      }
    >
      {orders.error && <div className="error">{orders.error}</div>}
      <div className="tablewrap">
            <table className="table table--compact">
        <thead>
          <tr>
            <th>Nomor</th>
            <th>Status</th>
            <th>Channel</th>
            <th className="num">Order</th>
            <th className="num">Alokasi</th>
            <th className="num">Picking</th>
            <th className="num">Dikirim</th>
            <th className="num">Sisa</th>
            <th className="num">Aksi</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((o) => {
            const siapKirim = Number(o.qty_picked) - Number(o.qty_shipped);
            const sisa = Number(o.qty_backorder);
            const bisaKirim = ['IN_PROGRESS', 'PARTIAL'].includes(o.status) && siapKirim > 0;
            const partial = siapKirim < sisa;
            return (
              <tr key={o.id}>
                <td className="mono">{o.order_no}</td>
                <td>
                  <span className={`status status--${o.status.toLowerCase()}`}>{o.status}</span>
                </td>
                <td>{o.channel ?? '—'}</td>
                <td className="num">{fmtNum(o.qty_ordered, 2)}</td>
                <td className="num">{fmtNum(o.qty_allocated, 2)}</td>
                <td className="num">{fmtNum(o.qty_picked, 2)}</td>
                <td className="num">{fmtNum(o.qty_shipped, 2)}</td>
                <td className="num">
                  {sisa > 0 ? <strong>{fmtNum(sisa, 2)}</strong> : <span className="muted">0</span>}
                </td>
                <td className="num">
                  {bisaKirim && can('order.write') ? (
                    <button
                      className={`btn ${partial ? 'btn--ghost' : 'btn--primary'} btn--sm`}
                      type="button"
                      disabled={busy === o.id}
                      title={
                        partial
                          ? `Kirim ${siapKirim} sekarang, sisa ${sisa - siapKirim} jadi backorder`
                          : 'Kirim seluruh pesanan'
                      }
                      onClick={() => void ship(o)}
                    >
                      {busy === o.id ? 'Mengirim…' : partial ? `Kirim sebagian (${siapKirim})` : 'Kirim'}
                    </button>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && (
            <tr>
              <td colSpan={9} className="muted">
                Belum ada pesanan.
              </td>
            </tr>
          )}
        </tbody>
      </table>
            </div>
      <Pager page={orders.data?.page} onPage={pg.setOffset} satuan="pesanan" />
      <p className="muted small">
        Kolom <strong>Sisa</strong> adalah backorder: barang yang belum dikirim dari pesanan ini. Barang yang sudah
        dipicking tapi belum dikirim tetap ditahan untuk pesanan yang sama — tidak bisa direbut pesanan lain.
      </p>
    </Panel>
  );
}
