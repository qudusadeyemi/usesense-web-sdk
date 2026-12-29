// @vitest-environment jsdom
/**
 * The door photo: live camera only (no file input), our screen and the
 * consent before the camera prompt, 960 px JPEG 80, a burst per shutter,
 * one to three photos, every local copy dropped, the camera stopped, and
 * never a trap when the camera will not open.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DoorSurface, type DoorMedia } from '../DoorSurface';
import {
  DOOR_DOCUMENT_TYPE, DOOR_JPEG_QUALITY, DOOR_MAX_LONG_EDGE, buildDoorInputs, cameraErrorReason, contractCameraError, doorPhotoLimits, captureDoorFrame, doorCameraConstraints, doorFrameSize,
} from '../door';
import type { LocationEnv } from '../location';
import { purposeLabel } from '../consent';
import { DOOR_TEXT_VERSION } from '../door';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const revoked: string[] = [];
beforeEach(() => {
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  let n = 0;
  vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: () => `blob:${++n}`, revokeObjectURL: (u: string) => { revoked.push(u); } }));
  revoked.length = 0;
  // jsdom has no media playback.
  HTMLMediaElement.prototype.play = () => Promise.resolve();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
const click = (label: string) => act(async () => { button(label).click(); });

function setup(over: { media?: DoorMedia | null; upload?: (b: string, attempt?: { idempotencyKey: string }) => Promise<string> } = {}) {
  const order: string[] = [];
  const track = { stop: vi.fn() };
  const media: DoorMedia = over.media === undefined ? {
    getUserMedia: vi.fn(async (c: MediaStreamConstraints) => { order.push(`camera ${JSON.stringify(c.video)}`); return { getTracks: () => [track] } as unknown as MediaStream; }),
  } : over.media as DoorMedia;
  const env: LocationEnv = { geolocation: null, secureContext: true, permissions: null };
  const api = { recordConsent: vi.fn(async (b: { purpose: string }) => { order.push(`consent ${b.purpose}`); }), collected: vi.fn(async () => []) };
  let id = 0;
  const onUpload = vi.fn(over.upload ?? (async () => `doc_${++id}`));
  const onSubmit = vi.fn();
  const capture = vi.fn(async () => new Blob(['jpeg'], { type: 'image/jpeg' }));
  const toBase64 = vi.fn(async () => 'b64');
  return { order, track, media, env, api, onUpload, onSubmit, capture, toBase64 };
}

async function mount(s: ReturnType<typeof setup>) {
  await act(async () => {
    root.render(<DoorSurface color="#111" busy={false} api={s.api} onUpload={s.onUpload} onSubmit={s.onSubmit} media={s.media} env={s.env} capture={s.capture} toBase64={s.toBase64} />);
  });
}

describe('door photo contract', () => {
  it('asks for the rear camera, no audio', () => {
    expect(doorCameraConstraints()).toEqual({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
  });
  it('draws at 960 px on the long edge, never upscaled', () => {
    expect(DOOR_MAX_LONG_EDGE).toBe(960);
    expect(doorFrameSize(1920, 1080)).toEqual({ width: 960, height: 540 });
    expect(doorFrameSize(1080, 1920)).toEqual({ width: 540, height: 960 });
    expect(doorFrameSize(640, 480)).toEqual({ width: 640, height: 480 });
  });
  it('encodes JPEG at quality 80 from the live frame', async () => {
    const toBlob = vi.fn((cb: BlobCallback, type?: string, q?: number) => cb(new Blob([`${type} ${q}`])));
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }), toBlob };
    const doc = { createElement: () => canvas } as unknown as Document;
    const blob = await captureDoorFrame({ videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement, doc);
    expect(toBlob.mock.calls[0].slice(1)).toEqual(['image/jpeg', DOOR_JPEG_QUALITY]);
    expect(DOOR_JPEG_QUALITY).toBe(0.8);
    expect(blob).toBeInstanceOf(Blob);
    expect(canvas.width).toBe(0); // the canvas copy is released
  });
  it('uploads under the server\'s existing frontage type', () => {
    expect(DOOR_DOCUMENT_TYPE).toBe('frontage');
  });
  it('builds the advance inputs', () => {
    const at = '2026-12-03T17:12:04.000Z';
    const burst = { burst_id: 'b', trigger: 'door' as const, readings: [{ lat: 6.6, lng: 3.3, accuracy_m: null, captured_at: at }], attestation_tier: 'none' as const, ended_at: at };
    const inputs = buildDoorInputs([{ documentId: 'd1', capturedAt: at, burst }]);
    expect(inputs).toEqual({ capability: 'photo', photos: [{ document_id: 'd1', captured_at: at, burst: { burst_id: 'b', readings: [{ lat: 6.6, lng: 3.3, accuracy_m: null, captured_at: at }] } }] });
    expect(inputs).not.toHaveProperty('camera_error');
    // A photo with no burst still sends one, empty.
    const empty = buildDoorInputs([{ documentId: 'd2', capturedAt: at, burst: null }]) as { photos: { burst: { burst_id: string; readings: unknown[] } }[] };
    expect(Object.keys(empty.photos[0].burst).sort()).toEqual(['burst_id', 'readings']);
    expect(empty.photos[0].burst.readings).toEqual([]);
    expect(buildDoorInputs([], 'denied')).toEqual({ capability: 'photo', photos: [], camera_error: 'denied' });
  });
  it('sends only the contract\'s two camera errors', () => {
    expect(contractCameraError('denied')).toBe('denied');
    expect(contractCameraError('blocked')).toBe('denied');
    expect(contractCameraError('not_found')).toBe('unavailable');
    expect(contractCameraError('in_use')).toBe('unavailable');
  });
  it('reads the step\'s photo counts, held to 1 to 3', () => {
    expect(doorPhotoLimits({})).toEqual({ min: 1, max: 3 });
    expect(doorPhotoLimits({ min_photos: 2, max_photos: 2 })).toEqual({ min: 2, max: 2 });
    expect(doorPhotoLimits({ min_photos: 5, max_photos: 9 })).toEqual({ min: 3, max: 3 });
    expect(doorPhotoLimits({ min_photos: 3, max_photos: 1 })).toEqual({ min: 1, max: 1 });
  });
  it('names why the camera did not open', () => {
    expect(cameraErrorReason({ name: 'NotAllowedError' })).toBe('denied');
    expect(cameraErrorReason({ name: 'NotFoundError' })).toBe('not_found');
    expect(cameraErrorReason({ name: 'NotReadableError' })).toBe('in_use');
    expect(cameraErrorReason(new Error('x'))).toBe('unavailable');
  });
});

describe('door photo screen', () => {
  it('has no file input: photos come only from the live camera', async () => {
    const s = setup();
    await mount(s);
    await click('Open the camera');
    expect(host.querySelector('input[type="file"]')).toBeNull();
    expect(host.querySelector('video')).not.toBeNull();
  });

  it('explains first, then records the consent, then opens the camera', async () => {
    const s = setup();
    await mount(s);
    expect(s.order).toEqual([]);
    expect(document.activeElement).toBe(host.querySelector('h1'));
    await click('Open the camera');
    expect(s.order[0]).toBe('consent address.door_capture');
    expect(s.order[1]).toMatch(/^camera .*environment/);
    expect(host.textContent).toMatch(/Step back so the door/);
  });

  it('takes up to three photos, uploads each, and submits their ids with a burst each', async () => {
    const s = setup();
    await mount(s);
    await click('Open the camera');
    expect(button('Use these photos').disabled).toBe(true);
    await click('Take photo');
    await flush();
    expect(host.querySelector('[role="status"]:last-of-type')?.textContent).toMatch(/Photo 1 of up to 3 added/);
    await click('Take another photo');
    await flush();
    await click('Take another photo');
    await flush();
    expect(button('Take another photo').disabled).toBe(true);
    expect(s.onUpload).toHaveBeenCalledTimes(3);
    await click('Use these photos');
    await flush();
    const inputs = s.onSubmit.mock.calls[0][0];
    expect(Object.keys(inputs).sort()).toEqual(['capability', 'photos']);
    expect(inputs.capability).toBe('photo');
    expect(Object.keys(inputs.photos[0]).sort()).toEqual(['burst', 'captured_at', 'document_id']);
    expect(inputs.photos.map((p: { document_id: string }) => p.document_id)).toEqual(['doc_1', 'doc_2', 'doc_3']);
    expect(inputs.photos[0].burst).toEqual({ burst_id: expect.any(String), readings: [] });
    // The camera is stopped and no local copy is left.
    expect(s.track.stop).toHaveBeenCalled();
    expect(revoked).toEqual(['blob:1', 'blob:2', 'blob:3']);
  });

  it('lets a failed upload be removed and taken again', async () => {
    const s = setup({ upload: async () => { throw new Error('400'); } });
    await mount(s);
    await click('Open the camera');
    await click('Take photo');
    await flush();
    expect(host.textContent).toMatch(/did not upload/);
    expect(button('Use these photos').disabled).toBe(true);
    await act(async () => { (host.querySelector('button[aria-label="Remove 1"]') as HTMLButtonElement).click(); });
    expect(revoked).toEqual(['blob:1']);
    expect(host.querySelectorAll('img')).toHaveLength(0);
  });

  it('offers a way on when the server will not store any photo: photos [] with camera_error unavailable', async () => {
    const s = setup({ upload: async () => { throw new Error('503'); } });
    await mount(s);
    await click('Open the camera');
    expect(button('Continue without photos')).toBeUndefined();
    await click('Take photo');
    await flush();
    expect(host.textContent).toMatch(/did not upload/);
    await click('Continue without photos');
    expect(s.onSubmit).toHaveBeenCalledWith({ capability: 'photo', photos: [], camera_error: 'unavailable' });
    expect(s.track.stop).toHaveBeenCalled();
    expect(revoked).toEqual(['blob:1']);
  });

  it('keeps photos on a network failure: Try again with the same key, never an empty answer', async () => {
    let fail = true;
    const keys: string[] = [];
    const s = setup({ upload: async (_b64: string, attempt?: { idempotencyKey: string }) => {
      keys.push(attempt?.idempotencyKey ?? '');
      if (keys.length === 1) return 'doc_ok';
      if (fail) throw Object.assign(new Error('offline'), { code: 'network_unavailable' });
      return 'doc_2';
    } });
    await mount(s);
    await click('Open the camera');
    await click('Take photo');
    await flush();
    await click('Take another photo');
    for (let i = 0; i < 4; i++) await flush();
    // The second photo failed after its retries: it stays, with Try again.
    expect(host.querySelector('[data-state="failed"]')).not.toBeNull();
    expect(host.textContent).toContain("Couldn't send this photo. Your photo is saved.");
    expect(button('Continue without photos')).toBeUndefined();
    const secondKey = keys[1];
    expect(keys.slice(1).every((k) => k === secondKey)).toBe(true);
    fail = false;
    await click('Try again');
    for (let i = 0; i < 3; i++) await flush();
    expect(keys[keys.length - 1]).toBe(secondKey);
    await click('Use these photos');
    await flush();
    expect(s.onSubmit.mock.calls[0][0].photos.map((p: { document_id: string }) => p.document_id)).toEqual(['doc_ok', 'doc_2']);
  });

  it('never traps the person when the camera is refused', async () => {
    const s = setup({ media: { getUserMedia: async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); } } });
    await mount(s);
    await click('Open the camera');
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/turned off/);
    await click('Continue without photos');
    expect(s.onSubmit).toHaveBeenCalledWith({ capability: 'photo', photos: [], camera_error: 'denied' });
  });

  it('never opens the camera when the step leaves while the consent is being recorded', async () => {
    const s = setup();
    let release: () => void = () => {};
    s.api.recordConsent = vi.fn(() => new Promise<void>((r) => { release = r; })) as unknown as typeof s.api.recordConsent;
    await mount(s);
    await click('Open the camera');
    act(() => root.unmount());
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); });
    expect(s.media!.getUserMedia).not.toHaveBeenCalled();
    root = createRoot(host);
  });

  it('stops a stream the browser hands over after the step left', async () => {
    const s = setup();
    const track = { stop: vi.fn() };
    let give: (m: MediaStream) => void = () => {};
    s.media = { getUserMedia: vi.fn(() => new Promise<MediaStream>((r) => { give = r; })) };
    await mount(s);
    await click('Open the camera');
    act(() => root.unmount());
    await act(async () => { give({ getTracks: () => [track] } as unknown as MediaStream); await new Promise((r) => setTimeout(r, 0)); });
    expect(track.stop).toHaveBeenCalled();
    root = createRoot(host);
  });

  it('says the location is read, and the browser asks for it after our screen and before the camera', async () => {
    const s = setup();
    let success: PositionCallback | null = null;
    s.env = {
      geolocation: { watchPosition: (ok) => { s.order.push('location prompt'); success = ok; return 1; }, clearWatch: () => {} },
      secureContext: true,
      permissions: { query: async () => ({ state: 'prompt' }) } as unknown as Permissions,
    };
    const consents: { text_version?: string }[] = [];
    s.api.recordConsent = vi.fn(async (b: { purpose: string; text_version?: string }) => { consents.push(b); s.order.push(`consent ${b.purpose}`); }) as unknown as typeof s.api.recordConsent;
    await mount(s);
    // The explanation names the location before anything is asked.
    expect(host.textContent).toMatch(/location is read as each photo is taken/i);
    expect(host.textContent).not.toMatch(/blur/i);
    await click('Open the camera');
    await flush();
    // The browser's location question is up; the camera is not asked for yet.
    expect(s.order).toEqual(['consent address.door_capture', 'location prompt']);
    expect(host.querySelector('[role="status"]:last-of-type')?.textContent).toMatch(/camera opens after you answer/);
    expect(host.querySelector('video')).toBeNull();
    await act(async () => { success?.({ coords: { latitude: 6.6, longitude: 3.3, accuracy: 12 }, timestamp: 0 } as GeolocationPosition); });
    await flush();
    expect(s.order[2]).toMatch(/^camera /);
    expect(host.querySelector('video')).not.toBeNull();
    // The consent names the wording that says so.
    expect(consents[0].text_version).toBe(DOOR_TEXT_VERSION);
    expect(DOOR_TEXT_VERSION).toBe('web-door-2');
  });

  it('names the location in the purpose, and never claims photos are blurred', () => {
    expect(purposeLabel('consent.door_capture')).toMatch(/location/);
    expect(purposeLabel('consent.door_capture')).not.toMatch(/blur/i);
  });

  it('closes each photo\'s burst within 10 s of its shutter, and says so while it waits', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = setup();
    // A location that never answers: the burst must still close at 10 s.
    s.env = { geolocation: { watchPosition: () => 1, clearWatch: () => {} }, secureContext: true, permissions: { query: async () => ({ state: 'granted' }) } as unknown as Permissions };
    await mount(s);
    await click('Open the camera');
    await flush();
    await click('Take photo');
    await flush();
    await click('Use these photos');
    await flush();
    expect(s.onSubmit).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]:last-of-type')?.textContent).toMatch(/Finishing the location reading/);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_001); });
    await flush();
    expect(s.onSubmit).toHaveBeenCalledTimes(1);
    expect(s.onSubmit.mock.calls[0][0].photos[0].burst.readings).toEqual([]);
  });

  it('stops the camera when the step goes away', async () => {
    const s = setup();
    await mount(s);
    await click('Open the camera');
    act(() => root.unmount());
    expect(s.track.stop).toHaveBeenCalled();
    root = createRoot(host);
  });
});
