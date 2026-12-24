import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadQueue, UploadRetakeError, classifyUploadError, type Connectivity, type UploadAttempt } from '../queue';
import { UPLOAD_LIMITS, UploadNetworkError, retryAfterMs, sendOnce, type Transport } from '../transport';
import { subscribeUploadEvents, type UploadEvent } from '../events';

function fakeConnectivity(online = true) {
  const subs = new Set<(o: boolean) => void>();
  const c: Connectivity & { set(o: boolean): void } = {
    isOnline: () => online,
    subscribe: (fn) => { subs.add(fn); return () => { subs.delete(fn); }; },
    set: (o) => { online = o; for (const s of [...subs]) s(o); },
  };
  return c;
}

const http = (status: number, extra: Record<string, unknown> = {}) => Object.assign(new Error(`http ${status}`), { status, ...extra });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('UploadQueue', () => {
  it('runs at most two items at once, in order', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    const gates: Array<() => void> = [];
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const handles = [0, 1, 2, 3].map((i) => q.add({
      kind: 'door_photo',
      send: () => new Promise<number>((resolve) => {
        running++; peak = Math.max(peak, running); started.push(i);
        gates.push(() => { running--; resolve(i); });
      }),
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual([0, 1]);
    expect(handles[2].snapshot().state.phase).toBe('queued');
    gates.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual([0, 1, 2]);
    while (gates.length) { gates.shift()!(); await vi.advanceTimersByTimeAsync(0); }
    expect(peak).toBe(2);
    expect(await Promise.all(handles.map((h) => h.result()))).toEqual([0, 1, 2, 3]);
  });

  it('retries a 5xx after 1, 2 and 4 s with one key, then fails retryable', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    const at: number[] = [];
    const keys = new Set<string>();
    const t0 = Date.now();
    const h = q.add({ kind: 'document', send: async (_p, a: UploadAttempt) => { at.push(Date.now() - t0); keys.add(a.idempotencyKey); throw http(503); } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot().state).toEqual({ phase: 'retrying', attempt: 1 });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(at).toEqual([0, 1000, 3000, 7000]);
    expect(keys.size).toBe(1);
    expect(h.snapshot().state).toMatchObject({ phase: 'failed', retryable: true });
  });

  it('waits out a 429 Retry-After, clamped to 10 s', async () => {
    expect(retryAfterMs('3')).toBe(3000);
    expect(retryAfterMs('120')).toBe(UPLOAD_LIMITS.retryAfterCapMs);
    expect(retryAfterMs(null)).toBeNull();
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    let calls = 0;
    const h = q.add({ kind: 'document', send: async () => { if (++calls === 1) throw http(429, { retryAfterMs: retryAfterMs('60') }); return 'ok'; } });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(await h.result()).toBe('ok');
  });

  it('never retries a 4xx, and a refusal is a retake, not a failure', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    const bad = q.add({ kind: 'document', send: async () => { throw http(400, { serverCode: 'invalid_input' }); } });
    const refused = q.add({ kind: 'document', send: async () => { throw new UploadRetakeError('glare', 'Too much glare'); } });
    await vi.advanceTimersByTimeAsync(0);
    expect(bad.snapshot().state).toMatchObject({ phase: 'failed', retryable: false, reason: 'invalid_input' });
    expect(refused.snapshot().state).toEqual({ phase: 'needsRetake', reason: 'glare', message: 'Too much glare' });
  });

  it('prepares once, even across retries', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    const prepare = vi.fn(async () => 'B64');
    let n = 0;
    const h = q.add({ kind: 'door_photo', prepare, send: async (p) => { if (++n < 3) throw http(502); return p; } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await h.result()).toBe('B64');
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('pauses offline without spending a retry, and resumes when back online', async () => {
    const conn = fakeConnectivity(false);
    const q = new UploadQueue({ connectivity: conn });
    const send = vi.fn(async () => 'ok');
    const h = q.add({ kind: 'door_photo', send });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.snapshot().state.phase).toBe('paused');
    expect(send).not.toHaveBeenCalled();
    conn.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.result()).toBe('ok');
  });

  it('going offline mid-send drops the attempt and sends again once online', async () => {
    const conn = fakeConnectivity();
    const q = new UploadQueue({ connectivity: conn });
    let n = 0;
    const h = q.add({
      kind: 'document',
      send: (_p, a) => new Promise((resolve, reject) => {
        n++;
        if (n === 1) a.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        else resolve('second');
      }),
    });
    await vi.advanceTimersByTimeAsync(0);
    conn.set(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot().state.phase).toBe('paused');
    conn.set(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.result()).toBe('second');
  });

  it('fails retryable when the 120 s budget runs out', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    const h = q.add({ kind: 'document', send: (_p, a) => new Promise((_r, reject) => a.signal.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' })))) });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(h.snapshot().state.phase).toBe('sending');
    await vi.advanceTimersByTimeAsync(1);
    expect(h.snapshot().state).toMatchObject({ phase: 'failed', reason: 'timeout', retryable: true });
  });

  it('marks slow at 8 s and very slow at 30 s; Keep waiting hides it again', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    const h = q.add({ kind: 'door_photo', send: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.snapshot().slow).toBe(1);
    await vi.advanceTimersByTimeAsync(22_000);
    expect(h.snapshot().slow).toBe(2);
    h.keepWaiting();
    expect(h.snapshot().slow).toBe(1);
    h.cancel();
    expect(h.snapshot().state.phase).toBe('cancelled');
  });

  it('maps bytes to sending, then checking once the body is out', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity() });
    let attempt!: UploadAttempt;
    let finish!: (v: string) => void;
    const h = q.add({ kind: 'document', send: (_p, a) => { attempt = a; return new Promise((r) => { finish = r; }); } });
    await vi.advanceTimersByTimeAsync(0);
    attempt.onProgress(250, 1000);
    expect(h.snapshot().state).toEqual({ phase: 'sending', sent: 250, total: 1000 });
    attempt.onProgress(1000, 1000);
    expect(h.snapshot().state.phase).toBe('checking');
    finish('id');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot()).toMatchObject({ state: { phase: 'done' }, value: 'id', sent: 1000, total: 1000 });
  });

  it('emits started, progress, completed and failed events with the item id and kind', async () => {
    const seen: UploadEvent[] = [];
    const un = subscribeUploadEvents((e) => seen.push(e));
    const local: UploadEvent[] = [];
    const q = new UploadQueue({ connectivity: fakeConnectivity(), onEvent: (e) => local.push(e) });
    const ok = q.add({ kind: 'frontage_photo', send: async (_p, a) => { a.onProgress(50, 100); a.onProgress(100, 100); return 1; } });
    const bad = q.add({ kind: 'door_photo', send: async () => { throw new UploadRetakeError('interior'); } });
    await vi.advanceTimersByTimeAsync(0);
    un();
    const mine = seen.filter((e) => e.data.item_id === ok.id).map((e) => e.type);
    expect(mine).toEqual(['UPLOAD_STARTED', 'UPLOAD_PROGRESS', 'UPLOAD_PROGRESS', 'UPLOAD_COMPLETED']);
    const completed = seen.find((e) => e.type === 'UPLOAD_COMPLETED')!;
    expect(completed.data).toMatchObject({ kind: 'frontage_photo', bytes_sent: 100, bytes_total: 100, percent: 100 });
    expect(seen.find((e) => e.data.item_id === bad.id && e.type === 'UPLOAD_FAILED')!.data).toEqual({ item_id: bad.id, kind: 'door_photo', reason: 'interior', retryable: false });
    expect(local.length).toBe(seen.length);
  });

  it('Try again after a failure starts afresh', async () => {
    const q = new UploadQueue({ connectivity: fakeConnectivity(), limits: { backoffsMs: [] } });
    let n = 0;
    const h = q.add({ kind: 'document', send: async () => { if (++n === 1) throw http(500); return 'ok'; } });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.snapshot().state.phase).toBe('failed');
    h.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(await h.result()).toBe('ok');
  });
});

describe('classifyUploadError', () => {
  it('sorts errors', () => {
    expect(classifyUploadError(new UploadNetworkError('x', 'network'))).toEqual({ kind: 'network' });
    expect(classifyUploadError({ code: 'network_unavailable' })).toEqual({ kind: 'network' });
    expect(classifyUploadError(http(503)).kind).toBe('retry');
    expect(classifyUploadError(http(422)).kind).toBe('fatal');
    expect(classifyUploadError(Object.assign(new Error(), { name: 'AbortError' }))).toEqual({ kind: 'abort' });
  });
});

describe('sendOnce idle timeout', () => {
  it('rejects a stalled body after 20 s with no bytes', async () => {
    const stalled: Transport = (req) => new Promise((_r, reject) => {
      req.onUploadProgress?.(10, 100);
      req.signal?.addEventListener('abort', () => reject(Object.assign(new Error('a'), { name: 'AbortError' })));
    });
    const p = sendOnce(stalled, { url: 'u', method: 'POST', headers: {}, body: 'x' });
    const caught = p.catch((e) => e);
    await vi.advanceTimersByTimeAsync(19_999);
    await vi.advanceTimersByTimeAsync(1);
    const e = await caught;
    expect(e).toBeInstanceOf(UploadNetworkError);
    expect((e as UploadNetworkError).reason).toBe('idle');
  });

  it('does not time out while the server checks a fully sent body', async () => {
    let answer!: () => void;
    const slowCheck: Transport = (req) => new Promise((resolve) => {
      req.onUploadProgress?.(100, 100);
      req.onBodySent?.();
      answer = () => resolve({ status: 200, header: () => null, text: '{}' });
    });
    const p = sendOnce(slowCheck, { url: 'u', method: 'POST', headers: {}, body: 'x' });
    await vi.advanceTimersByTimeAsync(60_000);
    answer();
    await expect(p).resolves.toMatchObject({ status: 200 });
  });
});
