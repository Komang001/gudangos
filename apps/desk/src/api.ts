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

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const hasBody = init.body !== undefined && init.body !== null;
  const res = await fetch(path, {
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

export async function login(email: string, password: string) {
  const res = await api<{ token: string; user: User }>('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  setSession(res.token, res.user);
  return res.user;
}

export const fmtNum = (v: number | string | null | undefined, digits = 0): string => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n.toLocaleString('id-ID', { maximumFractionDigits: digits }) : '-';
};

export const fmtDate = (v: string | null | undefined): string =>
  v ? new Date(v).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '-';
