import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  api,
  ApiError,
  getUser,
  getToken,
  isOfflineError,
  login,
  logoutServer,
  type CountLine,
  type CountRow,
  type TaskDetail,
  type TaskRow,
  type User,
} from './api';
import { enqueue, flushQueue, listQueue, newTxnId, queueSize, removeMany, type QueuedOp } from './offline';
import { ScanField } from './ScanField';
import { temaAwal, terapkanTema, type Tema } from './theme';

type Screen =
  | { name: 'tasks' }
  | { name: 'task'; id: string }
  | { name: 'counts' }
  | { name: 'count'; id: string }
  | { name: 'me' };

const TYPE_LABEL: Record<string, string> = {
  UNLOAD: 'Bongkar',
  PUTAWAY: 'Taruh',
  PICK: 'Ambil',
  REPLENISH: 'Isi ulang',
  TRANSFER: 'Pindah',
  CYCLE_COUNT: 'Hitung',
};

export default function App() {
  const [user, setUser] = useState<User | null>(getUser());
  const [screen, setScreen] = useState<Screen>({ name: 'tasks' });
  const [tema, setTema] = useState<Tema>(() => temaAwal());
  useEffect(() => {
    terapkanTema(tema);
  }, [tema]);
  const [online, setOnline] = useState(navigator.onLine);
  const [pending, setPending] = useState(0);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Izin efektif diambil dari database (GET /rbac/me) dan di-cache supaya tetap
  // tahu menu apa yang boleh dibuka saat perangkat sedang offline.
  const [perms, setPerms] = useState<string[] | null>(() => {
    try {
      const raw = localStorage.getItem('gudangos.perms');
      return raw ? (JSON.parse(raw) as string[]) : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    if (!user) return;
    api<{ permissions: string[] }>('/api/v1/rbac/me')
      .then((r) => {
        setPerms(r.permissions);
        localStorage.setItem('gudangos.perms', JSON.stringify(r.permissions));
      })
      .catch(() => undefined);
  }, [user]);
  const can = useCallback((perm: string) => (perms ? perms.includes(perm) : true), [perms]);

  const notify = useCallback((kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => setToast(null), 4000);
  }, []);

  const refreshQueue = useCallback(async () => {
    try {
      setPending(await queueSize());
    } catch {
      setPending(0);
    }
  }, []);

  const sync = useCallback(async () => {
    try {
      const res = await flushQueue();
      await refreshQueue();
      if (res.applied > 0) notify('ok', `${res.applied} transaksi terkirim ke server`);
      return true;
    } catch (err) {
      await refreshQueue();
      notify('err', (err as Error).message);
      return false;
    }
  }, [notify, refreshQueue]);

  useEffect(() => {
    void refreshQueue();
    const on = () => {
      setOnline(true);
      void sync();
    };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    if (navigator.onLine) void sync();
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, [refreshQueue, sync]);

  if (!getToken() || !user) {
    return (
      <LoginScreen
        onLogged={(u) => {
          setUser(u);
          setScreen({ name: 'tasks' });
        }}
      />
    );
  }

  const props = { notify, online, pending, refreshQueue, sync };

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <div className="topbar__hi">Halo, {user.name.split(' ')[0]}</div>
          <div className="topbar__sub">{online ? 'Tersambung' : 'Mode offline'}</div>
        </div>
        <div className="topbar__aksi">
          <button
            type="button"
            className="tema"
            onClick={() => setTema(tema === 'gelap' ? 'terang' : 'gelap')}
            aria-pressed={tema === 'gelap'}
            aria-label={tema === 'gelap' ? 'Ganti ke tema terang' : 'Ganti ke tema gelap'}
          >
            {tema === 'gelap' ? '☾' : '☀'}
          </button>
          <div className={`pill ${online ? 'pill--ok' : 'pill--warn'}`}>
            {pending > 0 ? `${pending} antre` : online ? 'Online' : 'Offline'}
          </div>
        </div>
      </header>

      {!online && (
        <div className="banner">
          Tidak ada koneksi. Pekerjaan tetap bisa dicatat dan akan dikirim otomatis.
        </div>
      )}

      <main className="screen">
        {screen.name === 'tasks' && (
          <TasksScreen {...props} onOpen={(id) => setScreen({ name: 'task', id })} />
        )}
        {screen.name === 'task' && (
          <TaskScreen
            {...props}
            id={screen.id}
            onBack={() => {
              setScreen({ name: 'tasks' });
              void refreshQueue();
            }}
          />
        )}
        {screen.name === 'counts' && (
          <CountsScreen {...props} onOpen={(id) => setScreen({ name: 'count', id })} />
        )}
        {screen.name === 'count' && (
          <CountScreen {...props} id={screen.id} onBack={() => setScreen({ name: 'counts' })} />
        )}
        {screen.name === 'me' && (
          <MeScreen
            {...props}
            user={user}
            onLogout={() => {
              void (async () => {
                await logoutServer();
                setUser(null);
              })();
            }}
          />
        )}
      </main>

      <nav className="tabs">
        <TabButton active={screen.name === 'tasks' || screen.name === 'task'} onClick={() => setScreen({ name: 'tasks' })}>
          Tugas
        </TabButton>
        <TabButton active={screen.name === 'counts' || screen.name === 'count'} onClick={() => setScreen({ name: 'counts' })} hidden={!can('count.execute')}>
          Hitung
        </TabButton>
        <TabButton active={screen.name === 'me'} onClick={() => setScreen({ name: 'me' })}>
          Saya
        </TabButton>
      </nav>

      {toast && <div className={`toast toast--${toast.kind}`}>{toast.text}</div>}
    </div>
  );
}

function TabButton({ active, onClick, children, hidden }: { active: boolean; onClick: () => void; children: ReactNode; hidden?: boolean }) {
  if (hidden) return null;
  return (
    <button className={`tab ${active ? 'tab--active' : ''}`} onClick={onClick} type="button">
      {children}
    </button>
  );
}

type Common = {
  notify: (kind: 'ok' | 'err', text: string) => void;
  online: boolean;
  pending: number;
  refreshQueue: () => Promise<void>;
  sync: () => Promise<boolean>;
};

function LoginScreen({ onLogged }: { onLogged: (u: User) => void }) {
  const [email, setEmail] = useState('picker@gudangos.local');
  const [password, setPassword] = useState('Picker#12345');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onLogged(await login(email, password));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Tidak bisa menghubungi server');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login__brand">
        <img src="/icon.svg" alt="" width={64} height={64} />
        <h1>GudangOS</h1>
        <p>Aplikasi operator gudang</p>
      </div>
      <form className="login__form" onSubmit={submit}>
        <label className="field">
          <span>Email</span>
          <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" inputMode="email" />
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
        {error && <div className="scan__error">{error}</div>}
        <button className="btn btn--primary btn--xl" type="submit" disabled={busy}>
          {busy ? 'Memeriksa…' : 'Masuk'}
        </button>
      </form>
      <div className="login__hint">
        Akun demo: <code>picker@gudangos.local</code> / <code>Picker#12345</code>
        <br />
        Supervisor: <code>supervisor@gudangos.local</code> / <code>Super#12345</code>
      </div>
    </div>
  );
}

function TasksScreen({ notify, online, refreshQueue, sync, pending, onOpen }: Common & { onOpen: (id: string) => void }) {
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [mine, setMine] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<{ data: TaskRow[] }>(`/api/v1/tasks?status=OPEN${mine ? '&mine=true' : ''}`);
      const assigned = await api<{ data: TaskRow[] }>(`/api/v1/tasks?status=ASSIGNED${mine ? '&mine=true' : ''}`);
      const inProgress = await api<{ data: TaskRow[] }>(`/api/v1/tasks?status=IN_PROGRESS${mine ? '&mine=true' : ''}`);
      const all = [...assigned.data, ...inProgress.data, ...res.data];
      const seen = new Set<string>();
      setTasks(all.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true))));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat tugas. Periksa koneksi.');
    } finally {
      setLoading(false);
    }
  }, [mine]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="stack">
      <div className="row row--between">
        <h2 className="h2">Tugas saya</h2>
        <button
          className="btn btn--ghost btn--sm"
          onClick={async () => {
            if (pending > 0) await sync();
            await load();
            await refreshQueue();
          }}
        >
          Muat ulang
        </button>
      </div>

      <button
        className="btn btn--primary btn--xl"
        type="button"
        onClick={async () => {
          try {
            const res = await api<{
              task: { task_id: string; sku: string | null; reason: string } | null;
            }>('/api/v1/tasks/next', { method: 'POST', body: JSON.stringify({ claim: true }) });
            if (!res.task) {
              notify('ok', 'Tidak ada tugas terbuka');
              return;
            }
            notify('ok', `${res.task.sku ?? 'Tugas'} — ${res.task.reason}`);
            onOpen(res.task.task_id);
          } catch (err) {
            notify('err', err instanceof ApiError ? err.message : 'Gagal mengambil tugas berikutnya');
          }
        }}
      >
        Tugas berikutnya
      </button>
      <div className="muted small">Sistem memilih tugas terdekat dari posisi terakhir, bukan urutan masuk.</div>

      <div className="segmented">
        <button className={!mine ? 'seg seg--on' : 'seg'} onClick={() => setMine(false)} type="button">
          Semua
        </button>
        <button className={mine ? 'seg seg--on' : 'seg'} onClick={() => setMine(true)} type="button">
          Hanya saya
        </button>
      </div>

      {loading && <div className="muted">Memuat…</div>}
      {error && <div className="scan__error">{error}</div>}
      {!loading && tasks.length === 0 && !error && (
        <div className="empty">
          <strong>Tidak ada tugas menunggu.</strong>
          <span>Antrean bersih. Tugas baru muncul di sini saat ada penerimaan atau order.</span>
        </div>
      )}

      {tasks.map((t) => (
        <button key={t.id} className="card" onClick={() => onOpen(t.id)} type="button">
          <div className="card__head">
            <span className={`badge badge--${t.task_type.toLowerCase()}`}>{TYPE_LABEL[t.task_type] ?? t.task_type}</span>
            <span className="card__status">{t.status}</span>
          </div>
          <div className="card__sku">{t.sku ?? '-'}</div>
          <div className="card__name">{t.name ?? ''}</div>
          <div className="card__meta">
            <span>Qty {Number(t.qty ?? 0)} {t.uom_code ?? ''}</span>
            <span>
              {t.from_location ?? '-'} → {t.to_location ?? '-'}
            </span>
          </div>
          {t.identity && <div className="card__identity">{t.identity}</div>}
        </button>
      ))}

      {pending > 0 && (
        <button className="btn btn--warn" onClick={() => void sync()} type="button">
          Kirim {pending} transaksi offline
        </button>
      )}
      {!online && <div className="muted">Offline — data di layar bisa sudah tidak terbaru.</div>}
    </div>
  );
}

function TaskScreen({ id, onBack, notify, online, refreshQueue }: Common & { id: string; onBack: () => void }) {
  const [task, setTask] = useState<TaskDetail | null>(null);
  const [claimed, setClaimed] = useState(false);
  const [step, setStep] = useState(0);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const t = await api<TaskDetail>(`/api/v1/tasks/${id}`);
      setTask(t);
      setClaimed(t.status !== 'OPEN');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat tugas');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const steps = useMemo(() => {
    if (!task) return [] as { key: string; label: string; hint: string; expected: (string | null | undefined)[] }[];
    const itemCodes = [task.barcode, task.serial_no, task.sku];
    if (task.task_type === 'PUTAWAY' || task.task_type === 'REPLENISH') {
      return [
        { key: 'item', label: 'Scan barang', hint: `${task.sku} — ${task.name ?? ''}`, expected: itemCodes },
        { key: 'dest', label: 'Scan bin tujuan', hint: `Taruh di ${task.to_location}`, expected: [task.to_location] },
      ];
    }
    if (task.task_type === 'PICK') {
      const steps = [
        { key: 'src', label: 'Scan bin asal', hint: `Ambil dari ${task.from_location}`, expected: [task.from_location] },
        { key: 'item', label: 'Scan barang', hint: `${task.sku} — ${task.name ?? ''}`, expected: itemCodes },
      ];
      if (task.serial_no) {
        steps.push({
          key: 'serial',
          label: 'Scan nomor seri',
          hint: `Harus unit yang dialokasikan: ${task.serial_no}`,
          expected: [task.serial_no],
        });
      }
      return steps;
    }
    return [];
  }, [task]);

  // Hasil scan fisik per langkah, dikirim ke server untuk diverifikasi ulang.
  const [scans, setScans] = useState<Record<string, string>>({});

  // Short pick: operator melaporkan jumlah yang benar-benar ada di bin.
  // Kosong berarti sesuai tugas; server tetap memvalidasi batasnya.
  const [qtyPicked, setQtyPicked] = useState('');
  const [shortReason, setShortReason] = useState('');
  const plannedQty = Number(task?.qty ?? 0);
  const pickedQty = qtyPicked === '' ? plannedQty : Number(qtyPicked);
  const shortfall = plannedQty - pickedQty;

  async function claim() {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/v1/tasks/${id}/claim`, { method: 'POST' });
      setClaimed(true);
      notify('ok', 'Tugas diambil');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal mengambil tugas');
    } finally {
      setBusy(false);
    }
  }

  async function complete() {
    if (!task) return;
    if (task.task_type === 'PICK') {
      if (!Number.isFinite(pickedQty) || pickedQty < 0 || pickedQty > plannedQty) {
        setError(`Jumlah diambil harus antara 0 dan ${plannedQty}`);
        return;
      }
      if (shortfall > 0 && !shortReason) {
        setError('Isi alasan kenapa barang kurang');
        return;
      }
    }
    setBusy(true);
    setError(null);
    const txn = newTxnId();
    // Putaway/isi-ulang: server memverifikasi barang & bin tujuan yang dipindai.
    const putawayPayload =
      task.task_type === 'PUTAWAY' || task.task_type === 'REPLENISH'
        ? { scanned_item: scans.item, scanned_to_location: scans.dest }
        : {};
    // PICK: nama field berbeda karena yang dipindai adalah bin asal.
    const pickScanPayload =
      task.task_type === 'PICK'
        ? { scanned_location: scans.src, scanned_item: scans.item, scanned_serial: scans.serial }
        : {};
    // Hanya kirim bila memang menyimpang dari tugas, supaya jejak audit bersih.
    const pickedPayload =
      task.task_type === 'PICK' && qtyPicked !== '' && pickedQty !== plannedQty
        ? { qty_picked: pickedQty, short_reason: shortReason }
        : {};
    try {
      if (!online) throw new TypeError('offline');
      await api(`/api/v1/tasks/${id}/complete`, {
        method: 'POST',
        body: JSON.stringify({
          note: note || undefined,
          client_txn_id: txn,
          ...pickScanPayload,
          ...putawayPayload,
          ...pickedPayload,
        }),
      });
      notify('ok', 'Tugas selesai');
      await refreshQueue();
      onBack();
    } catch (err) {
      if (isOfflineError(err) || !online) {
        await enqueue({
          id: txn,
          type: 'TASK_COMPLETE',
          payload: {
            task_id: id,
            note: note || undefined,
            ...pickScanPayload,
            ...putawayPayload,
            ...pickedPayload,
          },
          label: `${TYPE_LABEL[task.task_type] ?? task.task_type} ${task.sku ?? ''}`,
        });
        notify('ok', 'Tersimpan offline — akan dikirim otomatis');
        await refreshQueue();
        onBack();
      } else {
        setError(err instanceof ApiError ? err.message : 'Gagal menyelesaikan tugas');
      }
    } finally {
      setBusy(false);
    }
  }

  if (!task) {
    return (
      <div className="stack">
        <button className="btn btn--ghost btn--sm" onClick={onBack} type="button">
          ← Kembali
        </button>
        {error ? <div className="scan__error">{error}</div> : <div className="muted">Memuat…</div>}
      </div>
    );
  }

  const doneSteps = steps.slice(0, step);
  const active = steps[step];

  return (
    <div className="stack">
      <button className="btn btn--ghost btn--sm" onClick={onBack} type="button">
        ← Kembali
      </button>

      <div className={`card card--big badge--${task.task_type.toLowerCase()}`}>
        <div className="card__head">
          <span className={`badge badge--${task.task_type.toLowerCase()}`}>{TYPE_LABEL[task.task_type] ?? task.task_type}</span>
          <span className="card__status">{task.status}</span>
        </div>
        <div className="card__sku">{task.sku}</div>
        <div className="card__name">{task.name}</div>
        <div className="big-qty">
          {Number(task.qty ?? 0)} <small>{task.uom_code}</small>
        </div>
        <div className="card__meta">
          <span>{task.from_location ?? '-'}</span>
          <span>→</span>
          <span>{task.to_location ?? '-'}</span>
        </div>
        {(task.serial_no || task.lot_no) && (
          <div className="card__identity">{task.serial_no ?? task.lot_no}</div>
        )}
      </div>

      {error && <div className="scan__error">{error}</div>}

      {!claimed && (
        <button className="btn btn--primary btn--xl" onClick={() => void claim()} disabled={busy} type="button">
          Ambil tugas ini
        </button>
      )}

      {claimed && (
        <div className="stack">
          {doneSteps.map((s) => (
            <div key={s.key} className="step step--done">
              <span className="step__mark">✓</span>
              <div>
                <div className="step__label">{s.label}</div>
                <div className="step__hint">selesai</div>
              </div>
            </div>
          ))}

          {active && (
            <div className="step step--active">
              <div className="step__label">
                Langkah {step + 1} dari {steps.length}
              </div>
              <ScanField
                label={active.label}
                hint={active.hint}
                expected={active.expected}
                autoFocus
                onValid={(value) => {
                  setScans((prev) => ({ ...prev, [active.key]: value }));
                  setStep((s) => s + 1);
                }}
              />
            </div>
          )}

          {!active && (
            <>
              {task.task_type === 'PICK' && (
                <div className="card">
                  <div className="card__head">
                    <strong>Jumlah yang diambil</strong>
                  </div>
                  <p className="muted small">
                    Tugas meminta {plannedQty} {task.uom_code ?? ''}. Kalau di bin kurang, isi jumlah sebenarnya —
                    sisanya tetap dialokasikan untuk order ini dan dikirim menyusul.
                  </p>
                  <div className="row">
                    <input
                      className="input input--qty"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={plannedQty}
                      value={qtyPicked === '' ? String(plannedQty) : qtyPicked}
                      onChange={(e) => setQtyPicked(e.target.value)}
                    />
                    <button
                      className="btn btn--ghost btn--sm"
                      type="button"
                      onClick={() => {
                        setQtyPicked('');
                        setShortReason('');
                      }}
                    >
                      Sesuai tugas
                    </button>
                  </div>
                  {shortfall > 0 && (
                    <label className="field">
                      <span>Alasan kurang (wajib)</span>
                      <select value={shortReason} onChange={(e) => setShortReason(e.target.value)}>
                        <option value="">pilih alasan…</option>
                        <option value="BIN_KOSONG">Bin kosong</option>
                        <option value="RUSAK">Barang rusak</option>
                        <option value="TIDAK_DITEMUKAN">Tidak ditemukan</option>
                        <option value="LAIN">Lain-lain</option>
                      </select>
                    </label>
                  )}
                  {shortfall > 0 && (
                    <p className="small" style={{ color: 'var(--warn, #b45309)' }}>
                      Kurang {shortfall} {task.uom_code ?? ''} — akan menjadi backorder.
                    </p>
                  )}
                </div>
              )}

              <label className="field">
                <span>Catatan (opsional)</span>
                <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="mis. kemasan penyok" />
              </label>
              <button className="btn btn--primary btn--xl" onClick={() => void complete()} disabled={busy} type="button">
                {busy ? 'Menyimpan…' : 'Selesaikan tugas'}
              </button>
            </>
          )}

          <button
            className="btn btn--ghost"
            onClick={() => {
              setStep(0);
              setScans({});
            }}
            type="button"
          >
            Ulangi scan
          </button>
        </div>
      )}
    </div>
  );
}

function CountsScreen({ onOpen }: Common & { onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<CountRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const open = await api<{ data: CountRow[] }>('/api/v1/cycle-counts?status=OPEN');
        const prog = await api<{ data: CountRow[] }>('/api/v1/cycle-counts?status=IN_PROGRESS');
        setRows([...open.data, ...prog.data]);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Gagal memuat dokumen hitung');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  return (
    <div className="stack">
      <h2 className="h2">Penghitungan fisik</h2>
      {loading && <div className="muted">Memuat…</div>}
      {error && <div className="scan__error">{error}</div>}
      {!loading && rows.length === 0 && !error && (
        <div className="empty">
          <strong>Tidak ada dokumen hitung aktif.</strong>
          <span>Supervisor membuat dokumen hitung dari dashboard.</span>
        </div>
      )}
      {rows.map((c) => (
        <button key={c.id} className="card" onClick={() => onOpen(c.id)} type="button">
          <div className="card__head">
            <span className="badge badge--cycle_count">{c.type}</span>
            <span className="card__status">{c.status}</span>
          </div>
          <div className="card__sku">{c.count_no}</div>
          <div className="card__meta">
            <span>{c.counted_lines}/{c.line_count} baris</span>
            <span>{c.variance_lines} selisih</span>
          </div>
        </button>
      ))}
    </div>
  );
}

function CountScreen({ id, onBack, notify, online, refreshQueue }: Common & { id: string; onBack: () => void }) {
  const [lines, setLines] = useState<CountLine[]>([]);
  const [title, setTitle] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ count_no: string; lines: CountLine[] }>(`/api/v1/cycle-counts/${id}`);
      setTitle(res.count_no);
      setLines(res.lines);
      setValues(
        Object.fromEntries(
          res.lines.map((l) => [l.id, l.counted_qty === null ? '' : String(l.counted_qty)]),
        ),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat dokumen');
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(line: CountLine) {
    const raw = values[line.id];
    const qty = Number(raw);
    if (raw === '' || Number.isNaN(qty) || qty < 0) {
      setError('Isi jumlah hasil hitung (angka ≥ 0)');
      return;
    }
    const txn = newTxnId();
    try {
      if (!online) throw new TypeError('offline');
      await api(`/api/v1/cycle-counts/${id}/count`, {
        method: 'POST',
        body: JSON.stringify({ line_id: line.id, counted_qty: qty }),
      });
      notify('ok', `${line.sku} tercatat: ${qty}`);
      await load();
    } catch (err) {
      if (isOfflineError(err) || !online) {
        await enqueue({
          id: txn,
          type: 'COUNT_RECORD',
          payload: { count_id: id, line_id: line.id, counted_qty: qty },
          label: `Hitung ${line.sku} = ${qty}`,
        });
        notify('ok', 'Tersimpan offline');
        await refreshQueue();
      } else {
        setError(err instanceof ApiError ? err.message : 'Gagal menyimpan hasil hitung');
      }
    }
  }

  return (
    <div className="stack">
      <button className="btn btn--ghost btn--sm" onClick={onBack} type="button">
        ← Kembali
      </button>
      <h2 className="h2">{title || 'Dokumen hitung'}</h2>
      <div className="muted">
        Blind count: angka sistem disembunyikan. Hitung fisik, isi jumlah, simpan.
      </div>
      {error && <div className="scan__error">{error}</div>}

      {lines.map((l) => (
        <div className="card card--count" key={l.id}>
          <div className="card__head">
            <span className="badge">{l.location}</span>
            <span className="card__status">{l.status}</span>
          </div>
          <div className="card__sku">{l.sku}</div>
          <div className="card__name">{l.name}</div>
          {l.serial_no && <div className="card__identity">{l.serial_no}</div>}
          {l.lot_no && <div className="card__identity">Lot {l.lot_no}</div>}
          <div className="scan__row">
            <input
              className="scan__input"
              inputMode="decimal"
              placeholder="Jumlah fisik"
              value={values[l.id] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [l.id]: e.target.value }))}
            />
            <button className="btn btn--primary" onClick={() => void save(l)} type="button">
              Simpan
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function MeScreen({
  user,
  onLogout,
  sync,
  pending,
  refreshQueue,
  notify,
}: Common & { user: User; onLogout: () => void }) {
  const [queue, setQueue] = useState<QueuedOp[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setQueue(await listQueue());
    await refreshQueue();
  }, [refreshQueue]);

  useEffect(() => {
    void load();
  }, [load, pending]);

  return (
    <div className="stack">
      <h2 className="h2">Akun</h2>
      <div className="card">
        <div className="card__sku">{user.name}</div>
        <div className="card__name">{user.email}</div>
        <div className="card__meta">
          <span>{user.permissions?.length ?? 0} izin</span>
          <span>{user.tenant_id.slice(0, 8)}…</span>
        </div>
      </div>

      <h3 className="h3">Antrean offline ({queue.length})</h3>
      {queue.length === 0 ? (
        <div className="muted">Tidak ada transaksi menunggu.</div>
      ) : (
        <>
          {queue.map((q) => (
            <div className="card card--queue" key={q.id}>
              <div className="card__sku">{q.label}</div>
              <div className="card__meta">
                <span>{new Date(q.ts).toLocaleString('id-ID')}</span>
                <span>{q.type}</span>
              </div>
            </div>
          ))}
          <button
            className="btn btn--primary"
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await sync();
              await load();
              setBusy(false);
            }}
          >
            {busy ? 'Mengirim…' : 'Kirim semua ke server'}
          </button>
        </>
      )}

      <button
        className="btn btn--ghost"
        type="button"
        onClick={async () => {
          await removeMany(queue.map((q) => q.id));
          notify('ok', 'Antrean dibersihkan tanpa dikirim');
          await load();
        }}
      >
        Kosongkan antrean (batalkan)
      </button>

      <button className="btn btn--danger" type="button" onClick={onLogout}>
        Keluar
      </button>
      <a className="btn btn--ghost" href="/desk" style={{ textAlign: 'center', textDecoration: 'none' }}>
        Buka dashboard supervisor (desktop)
      </a>
      <div className="muted small">GudangOS Operator v0.1.0</div>
    </div>
  );
}
