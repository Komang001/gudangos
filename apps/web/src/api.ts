/** Klien API + sesi. Tidak ada dependensi: cukup fetch + localStorage. */

export type User = { id: string; tenant_id: string; email: string; name: string; permissions?: string[] };

export type TaskRow = {
  id: string;
  task_type: 'UNLOAD' | 'PUTAWAY' | 'PICK' | 'REPLENISH' | 'TRANSFER' | 'CYCLE_COUNT';
  status: string;
  priority: number;
  seq: number | null;
  qty: string | null;
  uom_code: string | null;
  from_location: string | null;
  to_location: string | null;
  sku: string | null;
  name: string | null;
  tracking_mode: string | null;
  identity: string | null;
  created_at: string;
  assigned_at: string | null;
  minutes_actual: string | null;
};

export type TaskDetail = TaskRow & {
  from_location_id: string | null;
  to_location_id: string | null;
  item_id: string | null;
  barcode: string | null;
  lot_no: string | null;
  expiry_date: string | null;
  serial_no: string | null;
  assignee: string | null;
  note: string | null;
};

export type CountRow = {
  id: string;
  count_no: string;
  type: string;
  status: string;
  zone: string | null;
  line_count: string;
  counted_lines: string;
  variance_lines: string;
};

export type CountLine = {
  id: string;
  location: string;
  sku: string;
  name: string;
  lot_no: string | null;
  serial_no: string | null;
  counted_qty: number | null;
  system_qty: number | null;
  variance: number | null;
  status: string;
};

export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const TOKEN_KEY = 'gudangos.token';
const USER_KEY = 'gudangos.user';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function getUser(): User | null {
  const raw = localStorage.getItem(USER_KEY);
  return raw ? (JSON.parse(raw) as User) : null;
}

export function setSession(token: string, user: User): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

/** Kosong = satu origin; diisi = UI terpisah dari API (VITE_API_BASE). */
const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');
const alamat = (path: string): string => (path.startsWith('http') ? path : `${API_BASE}${path}`);

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const hasBody = init.body !== undefined && init.body !== null;
  const res = await fetch(alamat(path), {
    ...init,
    headers: {
      // Header content-type hanya dikirim bila ada body: Fastify menolak
      // application/json dengan body kosong (400 Bad Request).
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });

  if (res.status === 401 && !path.includes('/auth/login')) {
    clearSession();
    throw new ApiError(401, 'unauthorized', 'Sesi habis, silakan login ulang');
  }

  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!res.ok) {
    const err = (body as { error?: { code?: string; message?: string; details?: unknown } })?.error;
    throw new ApiError(res.status, err?.code ?? 'error', err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return body as T;
}

/** Kode perangkat stabil per instalasi PWA (untuk membedakan sesi di server). */
export function deviceCode(): string {
  const key = 'gudangos.device';
  let code = localStorage.getItem(key);
  if (!code) {
    code = `PWA-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    localStorage.setItem(key, code);
  }
  return code;
}

export async function login(email: string, password: string) {
  const res = await api<{ token: string; user: User; session?: { id: string; device_code: string | null } }>(
    '/api/v1/auth/login',
    {
      method: 'POST',
      body: JSON.stringify({ email, password, device_code: deviceCode(), platform: 'PWA' }),
    },
  );
  setSession(res.token, res.user);
  return res.user;
}

/** Cabut sesi di server, lalu hapus token lokal. */
export async function logoutServer(): Promise<void> {
  try {
    await api('/api/v1/auth/logout', { method: 'POST' });
  } catch {
    /* sesi mungkin sudah dicabut admin — tetap bersihkan lokal */
  }
  clearSession();
}

/** true bila error disebabkan jaringan mati / server tak terjangkau (bukan penolakan server). */
export function isOfflineError(err: unknown): boolean {
  return err instanceof TypeError || (err instanceof ApiError ? false : true);
}
