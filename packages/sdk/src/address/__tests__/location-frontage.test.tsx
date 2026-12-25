// @vitest-environment jsdom
/**
 * The photo of the building on a location step: offered when the step asks
 * for one, uploaded on its own, sent as `frontage_document_id`, and never
 * able to trap the person or fail the run.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowRunner } from '../../flows/FlowRunner';
import { LocationSurface, LocationView, type FrontageStatus } from '../LocationSurface';
import { FRONTAGE_MAX_LONG_EDGE, FRONTAGE_SUBMIT_WAIT_MS, frontageCaptureMethod, prepareFrontagePhoto } from '../frontage';
import { LIGHT_THEME } from '../../flows/theme';
import type { LocationEnv } from '../location';
import type { FlowRunView, PendingAction } from '../../flows/types';
import { registerAddress } from '../index';

// The address kinds render only with the address entry registered.
registerAddress();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type LocationAction = Extract<PendingAction, { kind: 'capture'; capture: 'location' }>;
const ACTION: LocationAction = { kind: 'capture', capture: 'location', toolId: 'address_capture', requireFrontagePhoto: true };
const PRIMARY = '#123456';
const noop = () => {};
const LABEL = 'Add a photo of the building';

function fakeEnv() {
  let success: PositionCallback | null = null;
  const env: LocationEnv = {
    geolocation: { watchPosition(s) { success = s; return 1; }, clearWatch() {} },
    secureContext: true,
    permissions: null,
  };
  return { env, fix: (latitude: number, longitude: number, accuracy: number) => success?.({ coords: { latitude, longitude, accuracy }, timestamp: 0 } as GeolocationPosition) };
}

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => { button(label)!.click(); });
const fileInput = () => host.querySelector('input[type="file"]') as HTMLInputElement | null;
const statuses = () => [...host.querySelectorAll('[role="status"]')] as HTMLElement[];
const photo = (lastModified = 1_000) => new File(['jpeg-bytes'], 'building.jpg', { type: 'image/jpeg', lastModified });
const pick = (file: File = photo()) => act(async () => {
  const input = fileInput()!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
});

async function mount(over: { action?: LocationAction; upload?: (b64: string, method: 'camera' | 'upload') => Promise<string>; prepare?: (f: Blob) => Promise<string> } = {}) {
  const f = fakeEnv();
  const onSubmit = vi.fn();
  const upload = vi.fn(over.upload ?? (async () => 'doc_front_1'));
  const prepare = vi.fn(over.prepare ?? (async () => 'B64'));
  await act(async () => {
    root.render(<LocationSurface
      action={over.action ?? ACTION} color={PRIMARY} busy={false} serverErrors={{}}
      onSubmit={onSubmit} onUploadFrontage={upload} preparePhoto={prepare} env={f.env}
    />);
  });
  return { f, onSubmit, upload, prepare };
}

describe('frontage photo row', () => {
  it('is offered only when the step asks for a photo', async () => {
    await mount({ action: { ...ACTION, requireFrontagePhoto: false } });
    expect(fileInput()).toBeNull();
    expect(button(LABEL)).toBeUndefined();
    expect(statuses()).toHaveLength(1);
  });

  it('is one button over a hidden camera-first image input, with a hint that says it is needed', async () => {
    await mount();
    const input = fileInput()!;
    expect(input.getAttribute('accept')).toBe('image/*');
    expect(input.getAttribute('capture')).toBe('environment');
    expect(input.hidden).toBe(true);
    expect(input.getAttribute('aria-hidden')).toBe('true');
    const add = button(LABEL)!;
    expect(add.type).toBe('button');
    const hint = document.getElementById(add.getAttribute('aria-describedby')!)!;
    expect(hint.textContent).toContain('needed');
    expect(hint.textContent).toContain('still continue');
    // Its own live region, after the location's, empty until there is news.
    expect(statuses()).toHaveLength(2);
    expect(statuses()[1].getAttribute('aria-live')).toBe('polite');
    expect(statuses()[1].textContent).toBe('');
  });

  it('opens the picker from the button', async () => {
    await mount();
    const opened = vi.spyOn(fileInput()!, 'click').mockImplementation(noop);
    await click(LABEL);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('takes its words from copy.location and its colours from the theme', () => {
    const allowed = new Set([...Object.values(LIGHT_THEME).filter((v): v is string => typeof v === 'string'), PRIMARY].map((c) => c.toLowerCase()));
    for (const status of ['idle', 'uploading', 'done', 'failed'] as FrontageStatus[]) {
      for (const asked of [false, true]) {
        const html = renderToStaticMarkup(
          <LocationView state="explain" hasFix={false} color={PRIMARY} busy={false} onShare={noop} onRetry={noop} onContinue={noop} frontage={{ status, asked, onPick: noop }} />,
        );
        const used = (html.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\([^)]*\)/g) ?? []).map((c) => c.toLowerCase());
        expect(used.filter((c) => !allowed.has(c))).toEqual([]);
        expect(html).toContain(LABEL);
      }
    }
  });

  it('reads every string from the white-label copy', async () => {
    const view: FlowRunView = {
      flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'production', pendingAction: ACTION },
      definitionSteps: [], stepRuns: [],
      branding: { display_name: 'Acme', logo_url: null, primary_color: PRIMARY, redirect_url: null, copy: { location: { frontageHint: 'Dash hint', frontageLabel: 'Dash label' } } },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(view), { status: 200 })));
    await act(async () => {
      root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 't', copy: { location: { frontageLabel: 'Code label' } } }} onResult={noop} onError={noop} />);
    });
    await act(async () => {});
    expect(button('Code label')).toBeDefined();
    expect(host.textContent).toContain('Dash hint');
    expect(host.textContent).not.toContain('Dash label');
  });
});

describe('frontage photo upload', () => {
  it('downscales, uploads, reports on its own line, and sends the id in its own key', async () => {
    const stored = deferred<string>();
    const { f, onSubmit, upload, prepare } = await mount({
      action: { ...ACTION, descriptorFields: [{ key: 'landmark', type: 'text', label: 'Nearest landmark', required: false }] },
      upload: () => stored.promise,
    });
    const file = photo();
    await pick(file);
    expect(prepare).toHaveBeenCalledWith(file);
    // jsdom's file input has no capture support, so this is truthfully an upload.
    expect(upload).toHaveBeenCalledWith('B64', 'upload', expect.objectContaining({ idempotencyKey: expect.any(String), attempt: 0 }));
    // The stage in the upload words (UPLOAD-v1), with the photo's small card.
    expect(statuses()[1].textContent).toMatch(/^(Sending your photo|Checking your photo)$/);
    expect(host.querySelector('[role="progressbar"]')).not.toBeNull();
    expect(statuses()[0].textContent).toBe(''); // the location's line is untouched
    expect(button(LABEL)!.disabled).toBe(true);
    expect(fileInput()!.disabled).toBe(true);
    // The way forward is not held by the photo.
    expect(button('Share my location')!.disabled).toBe(false);
    expect(button('Continue without location')!.disabled).toBe(false);

    await act(async () => { stored.resolve('doc_front_1'); });
    expect(statuses()[1].textContent).toBe('Photo added.');
    expect(button(LABEL)!.disabled).toBe(false);

    await click('Share my location');
    await act(async () => { f.fix(6.4281, 3.4219, 24); });
    expect(statuses()[1].textContent).toBe('Photo added.'); // and the location never speaks here
    await click('Continue');
    expect(onSubmit).toHaveBeenCalledWith({
      landmark: '', frontage_document_id: 'doc_front_1',
      latitude: 6.4281, longitude: 3.4219, accuracy_m: 24, attested: false, rung: 'at_the_door',
    });
  });

  it('sends the photo without a position too', async () => {
    const { onSubmit } = await mount();
    await pick();
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ frontage_document_id: 'doc_front_1', rung: 'spoken_description' });
  });

  it('a failed upload says so, can be retried, and can be left behind', async () => {
    let attempt = 0;
    const { onSubmit, upload } = await mount({ upload: async () => { if (++attempt === 1) throw new Error('offline'); return 'doc_front_2'; } });
    await pick();
    expect(statuses()[1].textContent).toContain('did not upload');
    expect(statuses()[1].textContent).toContain('try again');
    expect(statuses()[1].textContent).toContain('continue without it');
    expect(button(LABEL)!.disabled).toBe(false);
    // The same file again: the input was cleared, so the change still fires.
    expect(fileInput()!.value).toBe('');
    await pick();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(statuses()[1].textContent).toBe('Photo added.');
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ frontage_document_id: 'doc_front_2', rung: 'spoken_description' });
  });

  it('a photo the browser cannot prepare fails the photo, never the step', async () => {
    const { onSubmit, upload } = await mount({ prepare: async () => { throw new Error('undecodable'); } });
    await pick();
    expect(upload).not.toHaveBeenCalled();
    expect(statuses()[1].textContent).toContain('did not upload');
    await click('Continue without location'); // the one ask
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });
});

describe('Continue and the frontage photo', () => {
  it('asks for the photo once, then lets the person through without it', async () => {
    const { onSubmit } = await mount();
    await click('Continue without location');
    expect(onSubmit).not.toHaveBeenCalled();
    // Focus is on the button, whose description is the ask.
    expect(document.activeElement).toBe(button(LABEL));
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  it('asks once across both ways of continuing', async () => {
    const { f, onSubmit } = await mount();
    await click('Share my location');
    await act(async () => { f.fix(6.4281, 3.4219, 24); });
    await click('Continue'); // the one ask
    expect(onSubmit).not.toHaveBeenCalled();
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  it('does not ask when the photo is there', async () => {
    const { onSubmit } = await mount();
    await pick();
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('pressed mid-upload, waits for the photo and sends it', async () => {
    const stored = deferred<string>();
    const { onSubmit } = await mount({ upload: () => stored.promise });
    await pick();
    await click('Continue without location');
    expect(onSubmit).not.toHaveBeenCalled();
    // Held like a submit while it waits.
    expect(button('Share my location')!.disabled).toBe(true);
    expect(button('Continue without location')!.disabled).toBe(true);
    await act(async () => { stored.resolve('doc_late'); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ frontage_document_id: 'doc_late', rung: 'spoken_description' });
  });

  it('pressed mid-upload, stops waiting after ten seconds and goes without it', async () => {
    vi.useFakeTimers();
    expect(FRONTAGE_SUBMIT_WAIT_MS).toBe(10_000);
    const stored = deferred<string>();
    const { onSubmit } = await mount({ upload: () => stored.promise });
    await pick();
    await click('Continue without location');
    await act(async () => { await vi.advanceTimersByTimeAsync(FRONTAGE_SUBMIT_WAIT_MS - 1); });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
    // The upload lands afterwards: nothing more is sent and nothing changes.
    await act(async () => { stored.resolve('doc_too_late'); });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(statuses()[1].textContent).not.toBe('Photo added.');
  });

  it('pressed mid-upload that then fails: says so once, then continues', async () => {
    const stored = deferred<string>();
    const { onSubmit } = await mount({ upload: () => stored.promise });
    await pick();
    await click('Continue without location');
    await act(async () => { stored.reject(new Error('offline')); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(statuses()[1].textContent).toContain('did not upload');
    expect(button('Continue without location')!.disabled).toBe(false);
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  it('ignores an upload that completes after the step has gone', async () => {
    const stored = deferred<string>();
    const errors = vi.spyOn(console, 'error').mockImplementation(noop);
    const { onSubmit } = await mount({ upload: () => stored.promise });
    await pick();
    act(() => root.unmount());
    await act(async () => { stored.resolve('doc_orphan'); });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
    root = createRoot(host);
  });
});

describe('capture method is reported truthfully', () => {
  const OPENED = 1_800_000_000_000;
  it('claims the camera only for a fresh file from an input that supports capture', () => {
    expect(frontageCaptureMethod({ captureSupported: true, fileLastModified: OPENED + 4_000, pickerOpenedAt: OPENED })).toBe('camera');
    // A little clock slack is allowed.
    expect(frontageCaptureMethod({ captureSupported: true, fileLastModified: OPENED - 1_000, pickerOpenedAt: OPENED })).toBe('camera');
  });

  it('calls everything else an upload', () => {
    // A desktop browser ignores `capture` and opens a file picker.
    expect(frontageCaptureMethod({ captureSupported: false, fileLastModified: OPENED + 4_000, pickerOpenedAt: OPENED })).toBe('upload');
    // An old file, even where capture is supported.
    expect(frontageCaptureMethod({ captureSupported: true, fileLastModified: OPENED - 86_400_000, pickerOpenedAt: OPENED })).toBe('upload');
    // Not enough to tell.
    expect(frontageCaptureMethod({ captureSupported: true, pickerOpenedAt: OPENED })).toBe('upload');
    expect(frontageCaptureMethod({ captureSupported: true, fileLastModified: OPENED })).toBe('upload');
    expect(frontageCaptureMethod({ captureSupported: true, fileLastModified: Number.NaN, pickerOpenedAt: OPENED })).toBe('upload');
  });
});

/** Stand-ins for the canvas pipeline jsdom does not have. */
function stubImaging(source: { width: number; height: number }, opts: { rejectOptions?: boolean } = {}) {
  const calls = { bitmap: [] as unknown[][], closed: 0, canvas: [] as Array<{ width: number; height: number }>, drawn: [] as unknown[][], encoded: [] as unknown[] };
  vi.stubGlobal('createImageBitmap', vi.fn(async (...args: unknown[]) => {
    calls.bitmap.push(args);
    if (opts.rejectOptions && args[1] !== undefined) throw new TypeError('options not supported');
    return { width: source.width, height: source.height, close: () => { calls.closed++; } };
  }));
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) { calls.canvas.push({ width, height }); }
    getContext() { return { drawImage: (...args: unknown[]) => { calls.drawn.push(args); } }; }
    async convertToBlob(o: unknown) { calls.encoded.push(o); return new Blob(['small-jpeg'], { type: 'image/jpeg' }); }
  });
  return calls;
}

describe('preparing the photo for upload', () => {
  it('downscales to 1600 px on the long edge, upright, as JPEG base64', async () => {
    expect(FRONTAGE_MAX_LONG_EDGE).toBe(1600);
    const calls = stubImaging({ width: 3000, height: 4000 });
    const file = photo();
    const b64 = await prepareFrontagePhoto(file);
    expect(atob(b64)).toBe('small-jpeg');
    expect(calls.bitmap[0]).toEqual([file, { imageOrientation: 'from-image' }]);
    expect(calls.canvas).toEqual([{ width: 1200, height: 1600 }]);
    expect(calls.drawn[0].slice(1)).toEqual([0, 0, 1200, 1600]);
    expect(calls.encoded[0]).toMatchObject({ type: 'image/jpeg' });
    expect(calls.closed).toBeGreaterThan(0);
  });

  it('never upscales a small photo', async () => {
    const calls = stubImaging({ width: 800, height: 600 });
    await prepareFrontagePhoto(photo());
    expect(calls.canvas).toEqual([{ width: 800, height: 600 }]);
  });

  it('falls back to the default decode where the orientation option is rejected', async () => {
    const calls = stubImaging({ width: 3200, height: 1600 }, { rejectOptions: true });
    const file = photo();
    await prepareFrontagePhoto(file);
    expect(calls.bitmap.slice(0, 2)).toEqual([[file, { imageOrientation: 'from-image' }], [file]]);
    expect(calls.canvas).toEqual([{ width: 1600, height: 800 }]);
  });

  it('without createImageBitmap, decodes through an image and revokes its object URL', async () => {
    const calls = stubImaging({ width: 1, height: 1 });
    vi.stubGlobal('createImageBitmap', undefined);
    const created = vi.fn(() => 'blob:photo');
    const revoked = vi.fn();
    vi.stubGlobal('URL', Object.assign(function () {}, { createObjectURL: created, revokeObjectURL: revoked }));
    vi.stubGlobal('Image', class {
      width = 2400; height = 3200; onload: (() => void) | null = null; onerror: (() => void) | null = null;
      set src(_v: string) { queueMicrotask(() => this.onload?.()); }
    });
    await prepareFrontagePhoto(photo());
    expect(calls.canvas).toEqual([{ width: 1200, height: 1600 }]);
    expect(revoked).toHaveBeenCalledWith('blob:photo');
  });

  it('revokes the object URL when the image cannot be decoded, and rejects', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const revoked = vi.fn();
    vi.stubGlobal('URL', Object.assign(function () {}, { createObjectURL: () => 'blob:bad', revokeObjectURL: revoked }));
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null; onerror: (() => void) | null = null;
      set src(_v: string) { queueMicrotask(() => this.onerror?.()); }
    });
    await expect(prepareFrontagePhoto(photo())).rejects.toThrow();
    expect(revoked).toHaveBeenCalledWith('blob:bad');
  });
});

describe('the frontage photo in a real run', () => {
  const STEP: LocationAction = { ...ACTION, descriptorFields: [{ key: 'locality', type: 'text', label: 'Area', required: true }] };
  const runView = (pendingAction: PendingAction, cursorStepId = 's_loc'): FlowRunView => ({
    flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId, environment: 'production', pendingAction },
    definitionSteps: [], stepRuns: [], branding: null,
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  async function run(documents: () => Response, advances: Array<() => Response>) {
    stubImaging({ width: 3000, height: 4000 });
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    let advanced = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!init || init.method === 'GET') return json(runView(STEP));
      sent.push({ url, body: JSON.parse(init.body as string) });
      return url.endsWith('/documents') ? documents() : advances[advanced++]();
    }));
    const onError = vi.fn();
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 't' }} onResult={noop} onError={onError} />); });
    await act(async () => {});
    return { sent, onError };
  }
  const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const type = (value: string) => act(async () => {
    const input = host.querySelector('input:not([type="file"])') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it('uploads through the document endpoint as a frontage, without leaving the screen, then sends the id', async () => {
    const rejected = () => json({ error: 'Invalid input', code: 'invalid_input', details: { errors: [{ field_key: 'locality', message: 'Unknown area' }] } }, 422);
    const { sent, onError } = await run(
      () => json({ document_id: 'doc_front_9', status: 'completed' }),
      [rejected, () => json(runView({ kind: 'capture', capture: 'form', fields: ['next'] }, 's_next'))],
    );
    await pick();
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://api.usesense.ai/v1/sdk/flow-runs/fr_1/documents');
    expect(sent[0].body).toEqual({ data: btoa('small-jpeg'), mimeType: 'image/jpeg', side: 'single', documentType: 'frontage', captureMethod: 'upload' });
    // Still on the step: the upload did not advance the run or show the loader.
    expect(statuses()[1].textContent).toBe('Photo added.');

    await type('Vctoria Island');
    await click('Continue without location');
    await settle();
    expect(sent[1].body.inputs).toEqual({ locality: 'Vctoria Island', frontage_document_id: 'doc_front_9', rung: 'spoken_description' });
    // The server rejected a field: the photo is still held, and not asked for again.
    expect(host.textContent).toContain('Unknown area');
    expect(statuses()[1].textContent).toBe('Photo added.');
    await type('Victoria Island');
    await click('Continue without location');
    await settle();
    expect(sent[2].body.inputs).toEqual({ locality: 'Victoria Island', frontage_document_id: 'doc_front_9', rung: 'spoken_description' });
    expect(sent).toHaveLength(3); // one upload, two advances
    expect(onError).not.toHaveBeenCalled();
  });

  for (const [name, documents] of [
    ['a failed store', () => json({ document_id: 'doc_x', status: 'failed', reason: 'unreadable' })],
    ['a server error', () => json({ error: 'boom', code: 'internal' }, 500)],
  ] as const) {
    it(`${name} never fails the run: the person retries or continues`, async () => {
      const { sent, onError } = await run(documents, [() => json(runView({ kind: 'capture', capture: 'form', fields: ['next'] }, 's_next'))]);
      await pick();
      await settle();
      expect(onError).not.toHaveBeenCalled();
      expect(statuses()[1].textContent).toContain('did not upload');
      await type('Victoria Island');
      await click('Continue without location'); // the one ask
      await click('Continue without location');
      await settle();
      expect(sent[sent.length - 1].body.inputs).toEqual({ locality: 'Victoria Island', rung: 'spoken_description' });
      expect(onError).not.toHaveBeenCalled();
    });
  }
});
