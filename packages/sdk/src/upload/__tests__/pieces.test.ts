// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_LIMITS, UploadNetworkError, xhrTransport } from '../transport';
import { IMAGE_MAX_BYTES, IMAGE_MAX_EDGE, ImageTooLargeError, preparedSize, prepareImage, type ImagePrepEnv } from '../image-prep';
import { UPLOAD_COPY_DEFAULTS, formatBytes, stageText, summaryLine, uploadText } from '../copy';
import { mergeCopy } from '../../flows/copy';
import { bytesToBar, UploadProgress, UPLOAD_PROGRESS } from '../../capture/upload-progress';
import { documentUploadSpec, RunStateChangedError } from '../../flows/document-upload';
import { UploadRetakeError, type UploadAttempt, type UploadSnapshot } from '../queue';
import { FlowError } from '../../flows/types';

afterEach(() => { vi.unstubAllGlobals(); });

/** A fake XMLHttpRequest the test drives. */
class FakeXhr {
  static last: FakeXhr;
  headers: Record<string, string> = {};
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  status = 0;
  responseText = '';
  aborted = false;
  withCredentials = false;
  body: unknown;
  constructor() { FakeXhr.last = this; }
  open() {}
  setRequestHeader(k: string, v: string) { this.headers[k] = v; }
  getResponseHeader(n: string) { return n.toLowerCase() === 'retry-after' ? '4' : null; }
  send(b: unknown) { this.body = b; }
  abort() { this.aborted = true; }
}

describe('xhrTransport', () => {
  it('reports real upload bytes, the body sent, and the response', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const progress: Array<[number, number]> = [];
    const bodySent = vi.fn();
    const p = xhrTransport()({ url: 'https://x/u', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '9', 'idempotency-key': 'k1' }, body: '{"a":1}', onUploadProgress: (s, t) => progress.push([s, t]), onBodySent: bodySent });
    const x = FakeXhr.last;
    expect(x.headers).toEqual({ 'content-type': 'application/json', 'idempotency-key': 'k1' });
    x.upload.onprogress!({ loaded: 3, total: 7, lengthComputable: true });
    x.upload.onprogress!({ loaded: 7, total: 7, lengthComputable: true });
    x.upload.onload!();
    x.status = 429; x.responseText = '{}';
    x.onload!();
    const r = await p;
    expect(progress).toEqual([[3, 7], [7, 7]]);
    expect(bodySent).toHaveBeenCalledTimes(1);
    expect(r.status).toBe(429);
    expect(r.header('Retry-After')).toBe('4');
  });

  it('rejects a network error as UploadNetworkError and aborts on the signal', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const p1 = xhrTransport()({ url: 'u', method: 'POST', headers: {}, body: 'x' });
    FakeXhr.last.onerror!();
    await expect(p1).rejects.toBeInstanceOf(UploadNetworkError);
    const ctl = new AbortController();
    const p2 = xhrTransport()({ url: 'u', method: 'POST', headers: {}, body: 'x', signal: ctl.signal });
    const x = FakeXhr.last;
    ctl.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(x.aborted).toBe(true);
  });
});

describe('the shared limits', () => {
  it('match SPEC', () => {
    expect(UPLOAD_LIMITS).toMatchObject({ idleTimeoutMs: 20_000, totalTimeoutMs: 120_000, backoffsMs: [1000, 2000, 4000], retryAfterCapMs: 10_000, slowAfterMs: 8_000, verySlowAfterMs: 30_000, concurrency: 2 });
  });
});

describe('prepareImage', () => {
  const env = (sizes: number[], dims = { width: 4000, height: 3000 }) => {
    const qualities: number[] = [];
    const drawn: Array<[number, number]> = [];
    const e: ImagePrepEnv = {
      decode: async () => ({ source: {} as CanvasImageSource, ...dims, release: vi.fn() }),
      encode: async (_s, w, h, q) => { qualities.push(q); drawn.push([w, h]); return new Blob([new Uint8Array(sizes.shift() ?? 10)], { type: 'image/jpeg' }); },
    };
    return { e, qualities, drawn };
  };

  it('caps the long edge by kind and never upscales', () => {
    expect(IMAGE_MAX_EDGE).toMatchObject({ document: 2000, proof_of_address: 2000, frontage_photo: 1600, door_photo: 960 });
    expect(preparedSize('document', 4000, 3000)).toEqual({ width: 2000, height: 1500 });
    expect(preparedSize('frontage_photo', 3000, 4000)).toEqual({ width: 1200, height: 1600 });
    expect(preparedSize('door_photo', 1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(preparedSize('document', 800, 600)).toEqual({ width: 800, height: 600 });
  });

  it('encodes JPEG at 0.8 and steps the quality down to fit the budget', async () => {
    const big = IMAGE_MAX_BYTES.door_photo + 1;
    const { e, qualities, drawn } = env([big, big, 1000]);
    const r = await prepareImage(new Blob(['x']), 'door_photo', e);
    expect(qualities).toEqual([0.8, 0.7, 0.6]);
    expect(drawn[0]).toEqual([960, 720]);
    expect(r).toMatchObject({ mimeType: 'image/jpeg', width: 960, height: 720, byteLength: 1000 });
  });

  it('throws ImageTooLargeError when no step fits', async () => {
    const big = IMAGE_MAX_BYTES.document + 1;
    const { e } = env([big, big, big, big]);
    await expect(prepareImage(new Blob(['x']), 'document', e)).rejects.toBeInstanceOf(ImageTooLargeError);
  });
});

describe('upload copy', () => {
  it('has the SPEC defaults', () => {
    expect(UPLOAD_COPY_DEFAULTS.preparing).toBe('Getting your photo ready');
    expect(UPLOAD_COPY_DEFAULTS.checkingHint).toBe('Usually under 10 seconds');
    expect(UPLOAD_COPY_DEFAULTS.offline).toBe("You're offline. Your photos are saved and will send when you're back online.");
    expect(uploadText(undefined, 'sending', { item: 'photo' })).toBe('Sending your photo');
    expect(uploadText(undefined, 'failed', { item: 'document' })).toBe("Couldn't send this document. Your document is saved.");
    for (const v of Object.values(UPLOAD_COPY_DEFAULTS)) expect(v).not.toMatch(/\u2014/);
  });

  it('takes overrides, ignoring blanks, and merges through mergeCopy', () => {
    expect(uploadText({ retry: 'Réessayer' }, 'retry')).toBe('Réessayer');
    expect(uploadText({ retry: '  ' }, 'retry')).toBe('Try again');
    const merged = mergeCopy({ upload: { retry: 'Again' } }, { upload: { cancel: 'Stop', retry: 'Server' } });
    expect(merged?.upload).toMatchObject({ retry: 'Again', cancel: 'Stop' });
  });

  it('says the stage for a snapshot, and sums the tray', () => {
    const snap = (state: UploadSnapshot['state'], kind: UploadSnapshot['kind'] = 'door_photo'): UploadSnapshot => ({ id: 'i', kind, state, slow: 0, sent: 0, total: 0 });
    expect(stageText(undefined, snap({ phase: 'checking' }, 'document'))).toBe('Checking it can be read');
    expect(stageText(undefined, snap({ phase: 'done' }), { n: 2 })).toBe('Photo 2 added');
    expect(stageText(undefined, snap({ phase: 'paused' }))).toMatch(/offline/);
    expect(summaryLine(undefined, [snap({ phase: 'done' }), snap({ phase: 'sending', sent: 50, total: 100 }), snap({ phase: 'queued' })])).toBe('1 added · 1 (50%) sending · 1 waiting');
    expect(formatBytes(2.4 * 1024 * 1024)).toBe('2.4 MB');
  });
});

describe('the face scan bar', () => {
  it('maps bytes onto 4% to 85%, never going back', () => {
    expect(bytesToBar(0)).toBeCloseTo(UPLOAD_PROGRESS.start);
    expect(bytesToBar(1)).toBeCloseTo(0.85);
    expect(bytesToBar(0.5)).toBeCloseTo(0.445);
    const p = new UploadProgress();
    p.advance('sending', 0);
    p.sent(500, 1000, 10);
    const a = p.value(10);
    p.sent(200, 1000, 20);
    expect(p.value(20)).toBeGreaterThanOrEqual(a);
  });
});

describe('documentUploadSpec', () => {
  const attempt = (): UploadAttempt => ({ signal: new AbortController().signal, idempotencyKey: 'k', attempt: 0, itemId: 'i', onProgress: vi.fn(), onBodySent: vi.fn() });
  const imageEnv: ImagePrepEnv = {
    decode: async () => ({ source: {} as CanvasImageSource, width: 100, height: 100, release: () => {} }),
    encode: async () => new Blob(['jpeg'], { type: 'image/jpeg' }),
  };

  it('sends the prepared image with the attempt hooks and returns the stored document', async () => {
    const uploadDocument = vi.fn(async () => ({ document_id: 'doc_1', status: 'completed' as const }));
    const spec = documentUploadSpec({ client: { uploadDocument }, source: { from: 'file', file: new File(['x'], 'id.jpg', { type: 'image/jpeg' }) }, documentCategory: 'national_id', imageEnv });
    const prepared = await spec.prepare!(new AbortController().signal);
    expect(prepared).toEqual({ data: btoa('jpeg'), mimeType: 'image/jpeg' });
    const a = attempt();
    await expect(spec.send(prepared, a)).resolves.toMatchObject({ document_id: 'doc_1' });
    expect(uploadDocument).toHaveBeenCalledWith(expect.objectContaining({ documentType: 'national_id', captureMethod: 'upload' }), expect.objectContaining({ idempotencyKey: 'k', onProgress: a.onProgress }));
  });

  it('turns a refusal into a retake, a provider outage into a retry, a 409 into a run state change', async () => {
    const answers: unknown[] = [
      { document_id: 'd', status: 'failed', reason: 'unreadable' },
      { document_id: 'd', status: 'failed', reason: 'provider' },
    ];
    const uploadDocument = vi.fn(async () => {
      const a = answers.shift();
      if (!a) throw new FlowError('unknown', 'conflict', 'not_awaiting_document', undefined, 409);
      return a as never;
    });
    const spec = documentUploadSpec({ client: { uploadDocument }, source: { from: 'camera', frame: new Blob(['x']) }, documentCategory: 'passport', imageEnv });
    const p = { data: 'B', mimeType: 'image/jpeg' };
    await expect(spec.send(p, attempt())).rejects.toBeInstanceOf(UploadRetakeError);
    await expect(spec.send(p, attempt())).rejects.toMatchObject({ status: 503 });
    await expect(spec.send(p, attempt())).rejects.toBeInstanceOf(RunStateChangedError);
  });

  it('a 409 upload_in_progress is not a run state change: the queue waits for it', async () => {
    const uploadDocument = vi.fn(async () => { throw new FlowError('unknown', 'still working', 'upload_in_progress', undefined, 409); });
    const spec = documentUploadSpec({ client: { uploadDocument }, source: { from: 'camera', frame: new Blob(['x']) }, documentCategory: 'passport', imageEnv });
    const e = await spec.send({ data: 'B', mimeType: 'image/jpeg' }, attempt()).catch((x) => x);
    expect(e).not.toBeInstanceOf(RunStateChangedError);
    expect(e).toMatchObject({ status: 409, serverCode: 'upload_in_progress' });
  });

  it('an image that cannot be decoded asks for a retake', async () => {
    const spec = documentUploadSpec({ client: { uploadDocument: vi.fn() }, source: { from: 'file', file: new File(['x'], 'a.jpg', { type: 'image/jpeg' }) }, documentCategory: 'passport', imageEnv: { decode: async () => { throw new Error('bad'); } } });
    await expect(spec.prepare!(new AbortController().signal)).rejects.toBeInstanceOf(UploadRetakeError);
  });
});
