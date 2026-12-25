/**
 * queue.ts: the upload item and its queue (UPLOAD-v1, SPEC section 2).
 *
 * Every photo or file becomes an item with one state:
 *
 *   queued -> preparing -> sending(sent, total) -> checking -> done
 *   side states: paused (offline), retrying(attempt), needsRetake(reason),
 *   failed(reason) with Try again, cancelled.
 *
 * Screens draw the item; they never keep their own idea of "uploading".
 *
 * - At most UPLOAD_LIMITS.concurrency items run at once.
 * - `prepare` (resize, encode) runs once; its result is kept across retries
 *   and a manual Try again, so work is never lost.
 * - `send` is one attempt. A network error with no response, a 5xx or a 429
 *   is retried 3 times after 1, 2 and 4 s (429: Retry-After, clamped to
 *   10 s). Any other 4xx fails at once. UploadRetakeError means the server
 *   refused the content: needsRetake, never retried.
 * - Offline (navigator.onLine and the online/offline events) pauses the
 *   item without spending a retry; it resumes by itself.
 * - The whole item is limited to UPLOAD_LIMITS.totalTimeoutMs of trying
 *   (time paused offline does not count).
 * - No progress for 8 s marks it slow, 30 s very slow (Keep waiting / Try again).
 * - Each item has an Idempotency-Key, the same for all its attempts.
 */

import { UPLOAD_LIMITS, UploadNetworkError, abortError, isAbortError } from './transport';
import { emitUploadEvent, percentOf, type UploadEventListener, type UploadKind } from './events';

/** One item's state. */
export type UploadState =
  | { phase: 'queued' }
  | { phase: 'preparing' }
  | { phase: 'sending'; sent: number; total: number }
  | { phase: 'checking' }
  | { phase: 'done' }
  | { phase: 'paused' }
  | { phase: 'retrying'; attempt: number }
  | { phase: 'needsRetake'; reason: string; message?: string }
  | { phase: 'failed'; reason: string; message?: string; retryable: boolean }
  | { phase: 'cancelled' };

export type UploadPhase = UploadState['phase'];

/** What a screen reads to draw an item. */
export interface UploadSnapshot<R = unknown> {
  id: string;
  kind: UploadKind;
  state: UploadState;
  /** 0 moving, 1 no progress for 8 s, 2 no progress for 30 s (offer Keep waiting / Try again). */
  slow: 0 | 1 | 2;
  /** Bytes of the last attempt, kept after sending for the card's size line. */
  sent: number;
  total: number;
  /** The send's answer, once done. */
  value?: R;
  /** The error that ended it (failed, needsRetake). */
  error?: unknown;
}

/** The server refused the content: the person takes or picks it again. */
export class UploadRetakeError extends Error {
  readonly reason: string;
  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = 'UploadRetakeError';
    this.reason = reason;
  }
}

/** What one attempt gets from the queue. Pass these to the client call. */
export interface UploadAttempt {
  signal: AbortSignal;
  idempotencyKey: string;
  /** 0 for the first attempt. */
  attempt: number;
  itemId: string;
  onProgress: (sent: number, total: number) => void;
  onBodySent: () => void;
}

export interface UploadSpec<P, R> {
  kind: UploadKind;
  /** Resize, rotate, encode. Runs once per item, never again on a retry. */
  prepare?: (signal: AbortSignal) => Promise<P>;
  /** One attempt. Throw UploadRetakeError for content the server refused. */
  send: (prepared: P, attempt: UploadAttempt) => Promise<R>;
  /** Called with every new snapshot. */
  onChange?: (s: UploadSnapshot<R>) => void;
}

/** A handle on one item. */
export interface UploadHandle<R = unknown> {
  readonly id: string;
  readonly kind: UploadKind;
  snapshot(): UploadSnapshot<R>;
  subscribe(fn: (s: UploadSnapshot<R>) => void): () => void;
  /** Resolves with the next settled snapshot: done, failed, needsRetake or cancelled. */
  settled(): Promise<UploadSnapshot<R>>;
  /** Resolves with the value when done; rejects with the error otherwise. */
  result(): Promise<R>;
  /** Stop it. Nothing more is sent; the prepared content is kept by the caller. */
  cancel(): void;
  /** Try again: after a failure, or now while very slow (drops the current attempt). */
  retry(): void;
  /** Keep waiting on a very slow upload: hide the prompt and wait longer. */
  keepWaiting(): void;
}

/** Online state, with a change feed. */
export interface Connectivity {
  isOnline(): boolean;
  subscribe(fn: (online: boolean) => void): () => void;
}

/** navigator.onLine and the window's online/offline events. Always online where there is no window. */
export function browserConnectivity(): Connectivity {
  return {
    isOnline: () => (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine),
    subscribe: (fn) => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
      const on = () => fn(true);
      const off = () => fn(false);
      window.addEventListener('online', on);
      window.addEventListener('offline', off);
      return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
    },
  };
}

/** How an attempt's error is handled. */
export type ErrorClass =
  | { kind: 'abort' }
  | { kind: 'retake'; reason: string; message?: string }
  | { kind: 'network' }
  | { kind: 'retry'; delayMs: number | null; reason: string }
  | { kind: 'inProgress'; delayMs: number | null }
  | { kind: 'fatal'; reason: string; message?: string };

/**
 * Sort an attempt's error. Understands the SDK's FlowError (status,
 * `network_unavailable`, `retryAfterMs`) without importing it.
 */
export function classifyUploadError(e: unknown): ErrorClass {
  if (isAbortError(e)) return { kind: 'abort' };
  if (e instanceof UploadRetakeError) return { kind: 'retake', reason: e.reason, message: e.message };
  if (e instanceof UploadNetworkError) return { kind: 'network' };
  const x = (e ?? {}) as { code?: string; status?: number; retryAfterMs?: number | null; serverCode?: string; message?: string };
  if (x.code === 'network_unavailable') return { kind: 'network' };
  // The server is still working on the same Idempotency-Key: wait and ask again.
  if (x.status === 409 && (x.serverCode === 'upload_in_progress' || x.code === 'upload_in_progress')) {
    return { kind: 'inProgress', delayMs: typeof x.retryAfterMs === 'number' ? x.retryAfterMs : null };
  }
  if (x.status === 429) return { kind: 'retry', delayMs: typeof x.retryAfterMs === 'number' ? x.retryAfterMs : null, reason: 'rate_limited' };
  if (typeof x.status === 'number' && x.status >= 500) return { kind: 'retry', delayMs: null, reason: x.serverCode || `http_${x.status}` };
  return { kind: 'fatal', reason: x.serverCode || (typeof x.status === 'number' ? `http_${x.status}` : 'error'), message: x.message };
}

const SETTLED: ReadonlySet<UploadPhase> = new Set(['done', 'failed', 'needsRetake', 'cancelled']);

/** The SDK-made key for an item: random, URL-safe. */
export function newIdempotencyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  return [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

let itemSeq = 0;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const t = setTimeout(() => { signal.removeEventListener('abort', on); resolve(); }, ms);
    const on = () => { clearTimeout(t); reject(abortError()); };
    signal.addEventListener('abort', on, { once: true });
  });
}

export interface UploadQueueOptions {
  concurrency?: number;
  connectivity?: Connectivity;
  /** Also told every event of this queue's items (the bus always is). */
  onEvent?: UploadEventListener;
  /** Limits, for tests. */
  limits?: Partial<typeof UPLOAD_LIMITS>;
}

class Item<P, R> implements UploadHandle<R> {
  readonly id: string;
  readonly kind: UploadKind;
  readonly idempotencyKey = newIdempotencyKey();
  private snap: UploadSnapshot<R>;
  private subs = new Set<(s: UploadSnapshot<R>) => void>();
  private waiters: ((s: UploadSnapshot<R>) => void)[] = [];
  private prepared: { value: P } | null = null;
  // Aborts everything of this run (cancel); a new one per run.
  private runCtl = new AbortController();
  // Aborts the attempt in flight (Try again while slow, going offline, the budget).
  private attemptCtl: AbortController | null = null;
  private abortWhy: 'restart' | 'offline' | 'timeout' | null = null;
  private slowTimers: ReturnType<typeof setTimeout>[] = [];
  private budget: { left: number; since: number | null; timer?: ReturnType<typeof setTimeout> };
  private started = false;
  private lastPercent = -1;

  constructor(private readonly q: UploadQueue, private readonly spec: UploadSpec<P, R>) {
    this.id = `upl_${++itemSeq}_${Math.random().toString(36).slice(2, 8)}`;
    this.kind = spec.kind;
    this.snap = { id: this.id, kind: spec.kind, state: { phase: 'queued' }, slow: 0, sent: 0, total: 0 };
    this.budget = { left: q.limits.totalTimeoutMs, since: null };
    if (spec.onChange) this.subs.add(spec.onChange);
  }

  snapshot(): UploadSnapshot<R> { return this.snap; }

  subscribe(fn: (s: UploadSnapshot<R>) => void): () => void {
    this.subs.add(fn);
    return () => { this.subs.delete(fn); };
  }

  settled(): Promise<UploadSnapshot<R>> {
    if (SETTLED.has(this.snap.state.phase)) return Promise.resolve(this.snap);
    return new Promise((r) => this.waiters.push(r));
  }

  async result(): Promise<R> {
    const s = await this.settled();
    if (s.state.phase === 'done') return s.value as R;
    if (s.state.phase === 'cancelled') throw abortError('Upload cancelled');
    throw s.error ?? new Error(s.state.phase === 'failed' ? s.state.message ?? s.state.reason : 'Upload not accepted');
  }

  cancel(): void {
    if (SETTLED.has(this.snap.state.phase)) return;
    this.runCtl.abort();
    this.q.dequeue(this);
    this.finish({ phase: 'cancelled' });
  }

  retry(): void {
    const p = this.snap.state.phase;
    if (p === 'failed' || p === 'cancelled') {
      // The same bytes, so the same Idempotency-Key: the server replays an
      // answer it already has instead of storing the file twice.
      this.runCtl = new AbortController();
      this.budget = { left: this.q.limits.totalTimeoutMs, since: null };
      this.started = false;
      this.set({ state: { phase: 'queued' }, slow: 0, error: undefined });
      this.q.enqueue(this);
      return;
    }
    if (p === 'sending') {
      // Very slow while the body is still going out: drop this attempt and
      // send again now, same key. Never in checking: the server has the
      // whole body and is working on it; only the budget ends that wait.
      this.abortWhy = 'restart';
      this.attemptCtl?.abort();
    }
  }

  keepWaiting(): void {
    if (this.snap.slow !== 2) return;
    this.set({ slow: 1 });
    this.clearSlow();
    this.slowTimers.push(setTimeout(() => this.set({ slow: 2 }), this.q.limits.verySlowAfterMs));
  }

  // ── internals ──

  private set(patch: Partial<UploadSnapshot<R>>): void {
    this.snap = { ...this.snap, ...patch };
    for (const s of [...this.subs]) { try { s(this.snap); } catch { /* a screen's error is its own */ } }
  }

  private finish(state: UploadState, extra: Partial<UploadSnapshot<R>> = {}): void {
    this.clearSlow();
    this.pauseBudget();
    this.set({ state, slow: 0, ...extra });
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r(this.snap);
  }

  private clearSlow(): void {
    for (const t of this.slowTimers) clearTimeout(t);
    this.slowTimers = [];
  }

  /** Progress (or a new stage): not slow, and the slow clocks start again. */
  private moving(): void {
    this.clearSlow();
    if (this.snap.slow !== 0) this.set({ slow: 0 });
    const checking = this.snap.state.phase === 'checking';
    // A proof of address check can take 20 s: say "longer than usual" only after it.
    const first = checking && this.kind === 'proof_of_address' ? Math.max(this.q.limits.slowAfterMs, 20_000) : this.q.limits.slowAfterMs;
    this.slowTimers.push(setTimeout(() => this.set({ slow: 1 }), first));
    this.slowTimers.push(setTimeout(() => this.set({ slow: 2 }), Math.max(first, this.q.limits.verySlowAfterMs)));
  }

  private emitProgress(type: 'UPLOAD_STARTED' | 'UPLOAD_PROGRESS' | 'UPLOAD_COMPLETED'): void {
    const { sent, total } = this.snap;
    emitUploadEvent({ type, data: { item_id: this.id, kind: this.kind, bytes_sent: sent, bytes_total: total, percent: type === 'UPLOAD_COMPLETED' ? 100 : percentOf(sent, total) } }, this.q.onEvent);
  }

  private emitFailed(reason: string, retryable: boolean): void {
    emitUploadEvent({ type: 'UPLOAD_FAILED', data: { item_id: this.id, kind: this.kind, reason, retryable } }, this.q.onEvent);
  }

  private startBudget(): void {
    if (this.budget.since !== null) return;
    this.budget.since = Date.now();
    this.budget.timer = setTimeout(() => {
      this.abortWhy = 'timeout';
      this.budget.left = 0;
      this.attemptCtl?.abort();
      this.budgetSpent?.();
    }, Math.max(0, this.budget.left));
  }

  private pauseBudget(): void {
    if (this.budget.since === null) return;
    if (this.budget.timer !== undefined) clearTimeout(this.budget.timer);
    this.budget.left -= Date.now() - this.budget.since;
    this.budget.since = null;
  }

  // Set while waiting out a backoff, so the budget can end the wait.
  private budgetSpent: (() => void) | null = null;

  /** Goes offline while sending: drop the attempt (the body is incomplete) and pause. */
  wentOffline(): void {
    if (this.snap.state.phase === 'sending') {
      this.abortWhy = 'offline';
      this.attemptCtl?.abort();
    }
  }

  /** The item's work, run inside a queue slot. */
  async run(): Promise<void> {
    const run = this.runCtl;
    const signal = run.signal;
    const conn = this.q.connectivity;
    try {
      if (!this.prepared) {
        if (this.spec.prepare) {
          this.set({ state: { phase: 'preparing' } });
          this.prepared = { value: await this.spec.prepare(signal) };
        } else {
          this.prepared = { value: undefined as P };
        }
      }
      let retries = 0;
      let inProgress = 0;
      let attempt = 0;
      for (;;) {
        if (signal.aborted) throw abortError();
        // Offline: wait for the connection, spending no retry and no budget.
        if (!conn.isOnline()) {
          this.pauseBudget();
          this.clearSlow();
          this.set({ state: { phase: 'paused' }, slow: 0 });
          await new Promise<void>((resolve, reject) => {
            const un = conn.subscribe((online) => { if (online) { un(); signal.removeEventListener('abort', ab); resolve(); } });
            const ab = () => { un(); reject(abortError()); };
            signal.addEventListener('abort', ab, { once: true });
          });
          continue;
        }
        this.startBudget();
        const ctl = new AbortController();
        this.attemptCtl = ctl;
        this.abortWhy = null;
        const onRunAbort = () => ctl.abort();
        signal.addEventListener('abort', onRunAbort, { once: true });
        this.lastPercent = -1;
        this.set({ state: { phase: 'sending', sent: 0, total: this.snap.total }, sent: 0 });
        this.moving();
        if (!this.started) { this.started = true; this.emitProgress('UPLOAD_STARTED'); }
        const unOffline = conn.subscribe((online) => { if (!online) this.wentOffline(); });
        try {
          const value = await this.spec.send(this.prepared.value, {
            signal: ctl.signal,
            idempotencyKey: this.idempotencyKey,
            attempt,
            itemId: this.id,
            onProgress: (sent, total) => {
              if (ctl.signal.aborted || this.snap.state.phase !== 'sending') return;
              this.set({ state: { phase: 'sending', sent, total }, sent, total });
              this.moving();
              const pct = percentOf(sent, total);
              if (pct !== this.lastPercent) { this.lastPercent = pct; this.emitProgress('UPLOAD_PROGRESS'); }
              if (total > 0 && sent >= total) this.toChecking();
            },
            onBodySent: () => { if (!ctl.signal.aborted) this.toChecking(); },
          });
          unOffline();
          signal.removeEventListener('abort', onRunAbort);
          if (this.snap.total === 0 && this.snap.sent > 0) this.set({ total: this.snap.sent });
          this.set({ sent: this.snap.total || this.snap.sent });
          this.finish({ phase: 'done' }, { value });
          this.emitProgress('UPLOAD_COMPLETED');
          return;
        } catch (e) {
          unOffline();
          signal.removeEventListener('abort', onRunAbort);
          if (signal.aborted) throw abortError();
          const why = this.abortWhy;
          this.abortWhy = null;
          // A restart keeps the retries spent: the budget bounds them all.
          if (why === 'restart') { attempt++; continue; }
          if (why === 'offline') { attempt++; continue; }
          if (why === 'timeout' || this.budget.left <= 0) {
            this.fail('timeout', true, e, 'This is taking too long.');
            return;
          }
          const c = classifyUploadError(e);
          if (c.kind === 'abort') throw e;
          if (c.kind === 'retake') {
            this.finish({ phase: 'needsRetake', reason: c.reason, message: c.message }, { error: e });
            this.emitFailed(c.reason, false);
            return;
          }
          if (c.kind === 'fatal') { this.fail(c.reason, false, e, c.message); return; }
          if (c.kind === 'network' && !conn.isOnline()) { attempt++; continue; }
          let delay: number;
          if (c.kind === 'inProgress') {
            // Not a failure and not a retry spent: the first send is still
            // being worked on. Ask again, same key, within the budget.
            const steps = this.q.limits.inProgressBackoffsMs;
            delay = Math.max(c.delayMs ?? 0, steps[Math.min(inProgress, steps.length - 1)]!);
            inProgress++;
          } else {
            if (retries >= this.q.limits.backoffsMs.length) {
              this.fail(c.kind === 'network' ? 'network' : c.reason, true, e);
              return;
            }
            delay = c.kind === 'retry' && c.delayMs !== null ? c.delayMs : this.q.limits.backoffsMs[retries]!;
            retries++;
          }
          attempt++;
          if (c.kind === 'inProgress') {
            // The server has the bytes and is checking them: say so, with
            // the slow hints (Keep waiting), never Try again.
            this.set({ state: { phase: 'checking' } });
            if (this.snap.slow === 0 && this.slowTimers.length === 0) this.moving();
          } else {
            this.clearSlow();
            this.set({ state: { phase: 'retrying', attempt: retries }, slow: 0 });
          }
          const spent = new AbortController();
          this.budgetSpent = () => spent.abort();
          const both = new AbortController();
          const ab = () => both.abort();
          signal.addEventListener('abort', ab, { once: true });
          spent.signal.addEventListener('abort', ab, { once: true });
          try {
            await wait(delay, both.signal);
          } catch {
            if (signal.aborted) throw abortError();
            this.fail('timeout', true, e, 'This is taking too long.');
            return;
          } finally {
            this.budgetSpent = null;
            signal.removeEventListener('abort', ab);
          }
        }
      }
    } catch (e) {
      if (signal.aborted || isAbortError(e)) {
        if (!SETTLED.has(this.snap.state.phase)) this.finish({ phase: 'cancelled' });
        return;
      }
      // prepare() threw: the content cannot be sent as it is.
      if (e instanceof UploadRetakeError) {
        this.finish({ phase: 'needsRetake', reason: e.reason, message: e.message }, { error: e });
        this.emitFailed(e.reason, false);
        return;
      }
      this.fail('prepare_failed', false, e, e instanceof Error ? e.message : undefined);
    } finally {
      this.attemptCtl = null;
    }
  }

  private toChecking(): void {
    if (this.snap.state.phase !== 'sending') return;
    const total = this.snap.total || this.snap.sent;
    this.set({ state: { phase: 'checking' }, sent: total, total });
    this.moving();
  }

  private fail(reason: string, retryable: boolean, error: unknown, message?: string): void {
    this.finish({ phase: 'failed', reason, retryable, ...(message ? { message } : {}) }, { error });
    this.emitFailed(reason, retryable);
  }
}

interface Runnable { run(): Promise<void> }

/** Runs items, at most `concurrency` at once. */
export class UploadQueue {
  readonly limits: typeof UPLOAD_LIMITS;
  readonly connectivity: Connectivity;
  readonly onEvent?: UploadEventListener;
  private readonly concurrency: number;
  private readonly waiting: Runnable[] = [];
  private active = 0;

  constructor(opts: UploadQueueOptions = {}) {
    this.limits = { ...UPLOAD_LIMITS, ...opts.limits } as typeof UPLOAD_LIMITS;
    this.concurrency = Math.max(1, opts.concurrency ?? this.limits.concurrency);
    this.connectivity = opts.connectivity ?? browserConnectivity();
    this.onEvent = opts.onEvent;
  }

  /** Add an item; it starts as soon as a slot is free. */
  add<P = undefined, R = unknown>(spec: UploadSpec<P, R>): UploadHandle<R> {
    const item = new Item<P, R>(this, spec);
    this.enqueue(item);
    return item;
  }

  /** Items running now. */
  get running(): number { return this.active; }

  /** @internal */
  enqueue(item: Runnable): void {
    this.waiting.push(item);
    this.pump();
  }

  /** @internal */
  dequeue(item: Runnable): void {
    const i = this.waiting.indexOf(item);
    if (i >= 0) this.waiting.splice(i, 1);
  }

  private pump(): void {
    while (this.active < this.concurrency && this.waiting.length > 0) {
      const item = this.waiting.shift()!;
      this.active++;
      void item.run().finally(() => { this.active--; this.pump(); });
    }
  }
}

let shared: UploadQueue | null = null;

/** The page's one queue: every upload point shares the two slots. */
export function sharedUploadQueue(): UploadQueue {
  if (!shared) shared = new UploadQueue();
  return shared;
}

/** Replace the page's queue (tests use short backoffs). Items already added keep running. */
export function configureSharedUploadQueue(opts: UploadQueueOptions): UploadQueue {
  shared = new UploadQueue(opts);
  return shared;
}
