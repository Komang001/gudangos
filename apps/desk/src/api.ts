/** Klien API + sesi untuk dashboard desktop. */
export type User = { id: string; tenant_id: string; email: string; name: string; permissions?: string[] };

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

const TOKEN_KEY = 'gudangos.desk.token';
const USER_KEY = 'gudangos.desk.user';

export const getToken = (): string | null => localStorage.getItem(TOKEN_KEY);
export const getUser = (): User | null => {
  const raw = localStorage.getItem(USER_KEY);
  return raw ? (JSON.parse(raw) as User) : null;
};
export const setSession = (token: string, user: User): void => {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
};
export const clearSession = (): void => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
};

/**
 * Alamat API.
 *
 * Kosong = satu origin (API menyajikan halaman sekaligus) — perilaku lama.
 * Diisi = UI berdiri sendiri (GitHub Pages/Vercel) dan API di tempat lain:
 *   VITE_API_BASE=https://xxx.trycloudflare.com
 */
const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');
const alamat = (path: string): string => (path.startsWith('http') ? path : `${API_BASE}${path}`);

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const hasBody = init.body !== undefined && init.body !== null;
  const res = await fetch(alamat(path), {
    ...init,
    headers: {
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });

  if (res.status === 401 && !path.includes('/auth/login')) {
    clearSession();
    throw new ApiError(401, 'unauthorized', 'Sesi berakhir, silakan login ulang');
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

/** Ambil respons mentah (CSV / HTML label) dengan token yang sama. */
export async function apiText(path: string, init: RequestInit = {}): Promise<string> {
  const token = getToken();
  const res = await fetch(alamat(path), {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let code = 'error';
    try {
      const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
      message = parsed.error?.message ?? message;
      code = parsed.error?.code ?? code;
    } catch {
      /* bukan JSON */
    }
    if (res.status === 401) clearSession();
    throw new ApiError(res.status, code, message);
  }
  return text;
}

/** Buka HTML (label) di tab baru tanpa membocorkan token ke URL. */
export function openPrintable(html: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  window.open(url, '_blank');
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Kode perangkat stabil per instalasi (dipakai untuk membedakan sesi). */
export function deviceCode(prefix = 'DESK'): string {
  const key = 'gudangos.desk.device';
  let code = localStorage.getItem(key);
  if (!code) {
    code = `${prefix}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    localStorage.setItem(key, code);
  }
  return code;
}

export async function login(email: string, password: string) {
  const res = await api<{ token: string; user: User; session?: { id: string; device_code: string | null } }>(
    '/api/v1/auth/login',
    {
      method: 'POST',
      body: JSON.stringify({ email, password, device_code: deviceCode(), platform: 'DESKTOP' }),
    },
  );
  setSession(res.token, res.user);
  localStorage.setItem('gudangos.desk.session', res.session?.id ?? '');
  return res.user;
}

/** Cabut sesi di server (bukan hanya menghapus token di browser). */
export async function logoutServer(): Promise<void> {
  try {
    await api('/api/v1/auth/logout', { method: 'POST' });
  } catch {
    /* sesi mungkin sudah mati — tetap lanjut hapus lokal */
  }
  clearSession();
}

export const fmtNum = (v: number | string | null | undefined, digits = 0): string => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n.toLocaleString('id-ID', { maximumFractionDigits: digits }) : '-';
};

export const fmtDate = (v: string | null | undefined): string =>
  v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-';

/** Unduh CSV dengan token (file tidak bisa dibuka lewat <a href> biasa karena butuh header). */
export async function downloadCsv(path: string, filename: string): Promise<void> {
  const token = getToken();
  const res = await fetch(alamat(path), { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new ApiError(res.status, 'export_failed', `Gagal mengunduh (HTTP ${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
