/**
 * InAsset API Client
 */

export const SESSION_TOKEN_STORAGE_KEY = 'inasset_session_token';

// Keep bearer token and active company scope strictly in JS memory;
// HttpOnly cookie handles persistence across page reloads seamlessly.
let inMemorySessionToken: string | null = null;
let inMemoryActiveCompanyId: number | null = null;

if (typeof window !== 'undefined') {
  try {
    localStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
    localStorage.removeItem('inasset_session_user_id');
  } catch {
    // Ignore storage access errors in restricted sandbox frames
  }
}

export interface FetchJsonOptions extends RequestInit {
  /** Maximum time in ms before aborting a stalled request (default: 15000ms). Pass 0 to disable. */
  timeoutMs?: number;
  /** Number of automatic retries on transient network/502/503/504 startup errors (default: 0). */
  retryOnTransient?: number;
  /** Omit X-AssetPlus-Company-Id header for global/session/company-list discovery calls. */
  skipCompanyHeader?: boolean;
  /** Optional Idempotency-Key header for mutation replay protection. */
  idempotencyKey?: string;
  /** Called with the successful response before its body is read (e.g. to read paging headers). */
  onResponse?: (res: Response) => void;
}

/** Generate a fresh UUID-backed idempotency key for safe mutation retries. */
export function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export class ApiRequestError extends Error {
  status: number;
  isTimeout: boolean;
  isNetworkError: boolean;

  constructor(
    message: string,
    opts: { status?: number; isTimeout?: boolean; isNetworkError?: boolean } = {}
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = opts.status ?? 0;
    this.isTimeout = Boolean(opts.isTimeout);
    this.isNetworkError = Boolean(opts.isNetworkError);
  }
}

export function getSessionToken(): string | null {
  return inMemorySessionToken;
}

export function setSessionToken(token: string | null | undefined): void {
  inMemorySessionToken = token || null;
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
      localStorage.removeItem('inasset_session_user_id');
    } catch {
      // Ignore storage access errors
    }
  }
}

export function setActiveCompanyHeader(companyId: number | null | undefined): void {
  const num = Number(companyId);
  inMemoryActiveCompanyId = Number.isInteger(num) && num > 0 ? num : null;
}

export function getActiveCompanyHeader(): number | null {
  return inMemoryActiveCompanyId;
}

export function clearSessionAuth(): void {
  inMemorySessionToken = null;
  inMemoryActiveCompanyId = null;
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(SESSION_TOKEN_STORAGE_KEY);
      localStorage.removeItem('inasset_session_user_id');
      localStorage.removeItem('inasset_user');
    } catch {
      // Ignore storage access errors
    }
  }
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      ('name' in err) &&
      (err as { name?: string }).name === 'AbortError'
  );
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchJson<T>(url: string, options?: FetchJsonOptions): Promise<T> {
  const {
    timeoutMs = 15_000,
    retryOnTransient = 0,
    skipCompanyHeader = false,
    idempotencyKey,
    onResponse,
    signal: callerSignal,
    ...fetchInit
  } = options || {};

  const maxAttempts = Math.max(1, 1 + Math.floor(retryOnTransient));
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt++;
    if (callerSignal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    const requestToken = getSessionToken();
    const authHeaders: Record<string, string> = {
      'X-Requested-With': 'XMLHttpRequest',
    };
    if (requestToken) {
      authHeaders['Authorization'] = `Bearer ${requestToken}`;
    }
    if (!skipCompanyHeader && inMemoryActiveCompanyId) {
      authHeaders['X-AssetPlus-Company-Id'] = String(inMemoryActiveCompanyId);
    }
    if (idempotencyKey) {
      authHeaders['Idempotency-Key'] = idempotencyKey;
    }

    const controller = new AbortController();
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const onCallerAbort = () => {
      controller.abort();
    };
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    try {
      const res = await fetch(url, {
        credentials: 'include',
        ...fetchInit,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
          ...fetchInit.headers,
        },
      });

      if (!res.ok) {
        const isTransientStatus = res.status === 502 || res.status === 503 || res.status === 504;
        if (isTransientStatus && attempt < maxAttempts) {
          await sleepWithAbort(400 * attempt, callerSignal);
          continue;
        }
        // Only clear session auth on 401 if no newer login token superseded this in-flight request
        if (
          res.status === 401 &&
          !url.includes('/api/auth/login') &&
          !url.includes('/api/auth/mfa/challenge/') &&
          getSessionToken() === requestToken
        ) {
          clearSessionAuth();
        }
        const errorBody = await res.json().catch(() => ({ error: res.statusText }));
        throw new ApiRequestError(errorBody.error || `Request failed with status ${res.status}`, {
          status: res.status,
        });
      }

      onResponse?.(res);
      return await res.json();
    } catch (err: unknown) {
      if (timedOut) {
        if (attempt < maxAttempts) {
          await sleepWithAbort(400 * attempt, callerSignal);
          continue;
        }
        throw new ApiRequestError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, {
          isTimeout: true,
          isNetworkError: true,
        });
      }
      if (isAbortError(err) || callerSignal?.aborted) {
        throw err;
      }
      if (err instanceof ApiRequestError) {
        throw err;
      }
      // Network error (e.g., server restarting or offline)
      if (attempt < maxAttempts) {
        await sleepWithAbort(400 * attempt, callerSignal);
        continue;
      }
      const message = err instanceof Error ? err.message : 'Network connection error';
      throw new ApiRequestError(message, { isNetworkError: true });
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  throw new ApiRequestError('Request failed after retries', { isNetworkError: true });
}

export async function downloadAuthenticatedFile(url: string, fallbackFilename: string): Promise<void> {
  const token = getSessionToken();
  const headers: Record<string, string> = {
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (inMemoryActiveCompanyId) {
    headers['X-AssetPlus-Company-Id'] = String(inMemoryActiveCompanyId);
  }
  const res = await fetch(url, {
    credentials: 'include',
    headers,
  });
  if (!res.ok) {
    if (res.status === 401 && getSessionToken() === token) clearSessionAuth();
    const errBody = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(errBody.error || `Download failed (${res.status})`);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('Content-Disposition') || '';
  const match = disposition.match(/filename="?([^"]+)"?/i);
  const filename = match ? match[1] : fallbackFilename;

  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

export interface ListPage<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

function withPageParams(url: string, page: number, pageSize: number): string {
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}page=${page}&page_size=${pageSize}`;
}

/** One page of a list endpoint (audit A-09: ?page=&page_size= with X-Total-Count headers). */
export async function fetchListPage<T>(
  url: string,
  page: number,
  pageSize: number,
  options?: FetchJsonOptions
): Promise<ListPage<T>> {
  let total = 0;
  const rows = await fetchJson<T[]>(withPageParams(url, page, pageSize), {
    ...options,
    onResponse: (res) => {
      total = Number(res.headers.get('X-Total-Count') || 0);
      options?.onResponse?.(res);
    },
  });
  const list = Array.isArray(rows) ? rows : [];
  if (!total) total = (page - 1) * pageSize + list.length;
  return { rows: list, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

/**
 * The whole list, fetched page by page so very large registers never hit the request timeout
 * or build one huge response on the server.
 */
export async function fetchAllPages<T>(url: string, pageSize = 500, options?: FetchJsonOptions): Promise<T[]> {
  const first = await fetchListPage<T>(url, 1, pageSize, options);
  const all = [...first.rows];
  for (let page = 2; page <= first.totalPages; page++) {
    const next = await fetchListPage<T>(url, page, pageSize, options);
    all.push(...next.rows);
    if (next.rows.length < pageSize) break;
  }
  return all;
}
