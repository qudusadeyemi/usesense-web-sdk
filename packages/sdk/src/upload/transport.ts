/**
 * transport.ts: one HTTP attempt for an upload, with real byte progress
 * (UPLOAD-v1, SPEC section 2).
 *
 * fetch() cannot report request progress, so the default transport is XHR
 * with `upload.onprogress`, the same approach the face scan's /signals
 * upload has used since 4.x (api-client.ts). Where XHR is missing, or an
 * integrator injected their own `fetch`, the fetch transport is used: the
 * same request, no byte progress (the bar shows sending without a percent).
 *
 * `sendOnce` adds the idle timeout to either transport: no bytes moving for
 * UPLOAD_LIMITS.idleTimeoutMs while the body is going out fails the attempt
 * as a network error, which the queue retries. Once the last byte is sent the
 * attempt waits for the server (the "checking" stage) and is bounded by the
 * item's total budget instead: a document check can legitimately take 20 s
 * with nothing moving, so the attempt is never aborted on its own once the
 * server has the whole body. A transport that cannot see bytes (fetch) gets
 * no idle timer at all.
 */

/** Time limits for every upload (SPEC section 2). */
export const UPLOAD_LIMITS = {
  /** No bytes moving while sending, per attempt, ms. */
  idleTimeoutMs: 20_000,
  /** The whole item, across attempts, ms. */
  totalTimeoutMs: 120_000,
  /** Wait before retries 1, 2 and 3, ms. */
  backoffsMs: [1000, 2000, 4000] as readonly number[],
  /** A 429's Retry-After is honoured up to this, ms. */
  retryAfterCapMs: 10_000,
  /**
   * Waits after a 409 `upload_in_progress` (the server is still working on
   * the same key), ms; the last repeats. Never counted as a retry: only the
   * item's budget ends them.
   */
  inProgressBackoffsMs: [2000, 4000, 8000] as readonly number[],
  /** No progress for this long shows `upload.slow`, ms. */
  slowAfterMs: 8_000,
  /** No progress for this long shows `upload.verySlow` with Keep waiting / Try again, ms. */
  verySlowAfterMs: 30_000,
  /** At most this many items send at once. */
  concurrency: 2,
} as const;

/** Timeout for a plain JSON request (advance, get, cancel, init-session), ms. */
export const REQUEST_TIMEOUT_MS = 60_000;

/** One request. `body` is sent as is: a string, a Blob or a FormData. */
export interface TransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | Blob | FormData | null;
  signal?: AbortSignal;
  /** Bytes of the body sent so far, and its size (0 when unknown). */
  onUploadProgress?: (sent: number, total: number) => void;
  /** The last byte of the body went out: the server is working on it. */
  onBodySent?: () => void;
  /** Any sign of life (bytes either way). */
  onActivity?: () => void;
  credentials?: RequestCredentials;
}

/** What an attempt answered: status, a header lookup and the body text. */
export interface TransportResponse {
  status: number;
  header(name: string): string | null;
  text: string;
}

/**
 * Sends one request. Rejects with UploadNetworkError when no response came,
 * AbortError when aborted. `reportsProgress: false` marks a transport that
 * cannot see bytes going out (fetch): it gets no idle timeout.
 */
export type Transport = ((req: TransportRequest) => Promise<TransportResponse>) & { reportsProgress?: boolean };

/** No response was received (network down, connection reset, stalled). Safe to retry. */
export class UploadNetworkError extends Error {
  readonly reason: 'network' | 'idle' | 'offline';
  constructor(message: string, reason: 'network' | 'idle' | 'offline' = 'network') {
    super(message);
    this.name = 'UploadNetworkError';
    this.reason = reason;
  }
}

/** An abort the caller asked for (cancel, or the total budget). */
export function abortError(message = 'Upload aborted'): Error {
  return Object.assign(new Error(message), { name: 'AbortError' });
}

export function isAbortError(e: unknown): boolean {
  return (e as { name?: string } | null)?.name === 'AbortError';
}

/** The size of a body in bytes, or 0 when it cannot be told. */
export function bodySize(body: TransportRequest['body']): number {
  if (body == null) return 0;
  if (typeof body === 'string') {
    // Base64 and JSON are ASCII; count anything else properly.
    return /^[\x00-\x7F]*$/.test(body) ? body.length : new TextEncoder().encode(body).length;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
  return 0;
}

/** XHR transport: real `upload.onprogress` bytes. */
export function xhrTransport(): Transport {
  const t: Transport = (req) => new Promise<TransportResponse>((resolve, reject) => {
    if (req.signal?.aborted) { reject(abortError()); return; }
    const xhr = new XMLHttpRequest();
    xhr.open(req.method, req.url, true);
    // The browser sets Content-Length itself and refuses it from a page.
    for (const [k, v] of Object.entries(req.headers)) if (k.toLowerCase() !== 'content-length') xhr.setRequestHeader(k, v);
    if (req.credentials === 'include') xhr.withCredentials = true;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      req.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      try { xhr.abort(); } catch { /* already done */ }
      finish(() => reject(abortError()));
    };
    req.signal?.addEventListener('abort', onAbort);
    xhr.upload.onprogress = (e) => {
      req.onActivity?.();
      req.onUploadProgress?.(e.loaded, e.lengthComputable ? e.total : 0);
    };
    xhr.upload.onload = () => { req.onActivity?.(); req.onBodySent?.(); };
    xhr.onprogress = () => req.onActivity?.();
    xhr.onload = () => finish(() => resolve({ status: xhr.status, header: (n) => xhr.getResponseHeader(n), text: xhr.responseText }));
    xhr.onerror = () => finish(() => reject(new UploadNetworkError('Network request failed')));
    xhr.ontimeout = () => finish(() => reject(new UploadNetworkError('Network request timed out')));
    xhr.onabort = () => finish(() => reject(abortError()));
    xhr.send(req.body ?? null);
  });
  t.reportsProgress = true;
  return t;
}

/**
 * fetch transport, for an injected fetch or an engine without XHR. No byte
 * progress: the body counts as sent when the response arrives. `fetcher`
 * defaults to the global fetch, read at call time.
 */
export function fetchTransport(fetcher?: typeof fetch): Transport {
  const t: Transport = async (req) => {
    const f = fetcher ?? globalThis.fetch.bind(globalThis);
    let res: Response;
    try {
      res = await f(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body ?? undefined,
        signal: req.signal,
        ...(req.credentials ? { credentials: req.credentials } : {}),
      });
    } catch (e) {
      if (isAbortError(e) || req.signal?.aborted) throw abortError();
      throw new UploadNetworkError(e instanceof Error ? e.message : 'Network unavailable');
    }
    const size = bodySize(req.body);
    if (size > 0) req.onUploadProgress?.(size, size);
    req.onBodySent?.();
    // A test double may hand back a minimal object: read what is there.
    const text = typeof res.text === 'function' ? await res.text()
      : typeof (res as { json?: () => Promise<unknown> }).json === 'function' ? JSON.stringify(await (res as { json: () => Promise<unknown> }).json())
      : '';
    return { status: res.status, header: (n) => res.headers?.get?.(n) ?? null, text };
  };
  // No bytes to watch: an idle timer would run through the whole request
  // and cut off a long server check. The item's budget is the only limit.
  t.reportsProgress = false;
  return t;
}

let defaultOverride: Transport | null = null;

/** The transport used when none is given: XHR where it exists, else fetch. */
export function defaultTransport(): Transport {
  if (defaultOverride) return defaultOverride;
  return typeof XMLHttpRequest !== 'undefined' ? xhrTransport() : fetchTransport();
}

/**
 * Replace the default transport (tests, or a host that must route every
 * request through its own fetch). Pass null to restore the default.
 */
export function setDefaultTransport(t: Transport | null): void {
  defaultOverride = t;
}

/** The transport for a client: the injected fetch when there is one, else the default. */
export function transportFor(fetcher?: typeof fetch): Transport {
  return fetcher ? fetchTransport(fetcher) : defaultTransport();
}

export interface SendOnceOptions {
  /** Idle limit while the body is going out, ms. Default UPLOAD_LIMITS.idleTimeoutMs. 0 turns it off. */
  idleTimeoutMs?: number;
  /** Whole-request limit, ms (a plain request). 0 or undefined: none. */
  timeoutMs?: number;
}

/**
 * One attempt with the idle timeout (and an optional whole-request limit).
 * A stall rejects as UploadNetworkError('idle'); the caller's abort as AbortError.
 */
export function sendOnce(transport: Transport, req: TransportRequest, opts: SendOnceOptions = {}): Promise<TransportResponse> {
  // A transport that cannot report progress gets no idle timer (see fetchTransport).
  const idleMs = transport.reportsProgress === false ? 0 : opts.idleTimeoutMs ?? UPLOAD_LIMITS.idleTimeoutMs;
  const inner = new AbortController();
  let why: 'idle' | 'timeout' | null = null;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let whole: ReturnType<typeof setTimeout> | undefined;
  let bodySent = false;
  const clearIdle = () => { if (idle !== undefined) clearTimeout(idle); idle = undefined; };
  const kick = () => {
    clearIdle();
    if (!idleMs || bodySent) return;
    idle = setTimeout(() => { why = 'idle'; inner.abort(); }, idleMs);
  };
  const onOuterAbort = () => inner.abort();
  if (req.signal?.aborted) inner.abort();
  req.signal?.addEventListener('abort', onOuterAbort);
  if (opts.timeoutMs) whole = setTimeout(() => { why = 'timeout'; inner.abort(); }, opts.timeoutMs);
  kick();
  const cleanup = () => {
    clearIdle();
    if (whole !== undefined) clearTimeout(whole);
    req.signal?.removeEventListener('abort', onOuterAbort);
  };
  return transport({
    ...req,
    signal: inner.signal,
    onUploadProgress: (sent, total) => { kick(); req.onUploadProgress?.(sent, total); },
    onBodySent: () => { bodySent = true; clearIdle(); req.onBodySent?.(); },
    onActivity: () => { kick(); req.onActivity?.(); },
  }).then(
    (r) => { cleanup(); return r; },
    (e) => {
      cleanup();
      if (why === 'idle') throw new UploadNetworkError(`Upload stalled (no bytes for ${Math.round(idleMs / 1000)} s)`, 'idle');
      if (why === 'timeout') throw new UploadNetworkError('Request timed out', 'idle');
      throw e;
    },
  );
}

/** A Retry-After header as ms (seconds or an HTTP date), clamped to the cap; null when absent. */
export function retryAfterMs(header: string | null | undefined, now: number = Date.now()): number | null {
  if (!header) return null;
  const s = Number(header.trim());
  let ms: number;
  if (Number.isFinite(s)) ms = s * 1000;
  else {
    const at = Date.parse(header);
    if (!Number.isFinite(at)) return null;
    ms = at - now;
  }
  return Math.max(0, Math.min(UPLOAD_LIMITS.retryAfterCapMs, ms));
}
