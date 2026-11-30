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
  DOOR_DOCUMENT_TYPE, DOOR_JPEG_QUALITY, DOOR_MAX_LONG_EDGE, buildDoorInputs, cameraErrorReason, captureDoorFrame, doorCameraConstraints, doorFrameSize,
} from '../door';
import type { LocationEnv } from '../location';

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

function setup(over: { media?: DoorMedia | null; upload?: (b: string) => Promise<string> } = {}) {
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
    const burst = { burst_id: 'b', trigger: 'door' as const, readings: [], attestation_tier: 'none' as const };
    expect(buildDoorInputs([{ documentId: 'd1', takenAt: 't', burst }])).toEqual({ door_capability: 'photo', photos: [{ document_id: 'd1', taken_at: 't', burst }] });
    expect(buildDoorInputs([], 'denied')).toEqual({ door_capability: 'photo', photos: [], camera_error: 'denied' });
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
    expect(inputs.door_capability).toBe('photo');
    expect(inputs.photos.map((p: { document_id: string }) => p.document_id)).toEqual(['doc_1', 'doc_2', 'doc_3']);
    expect(inputs.photos[0].burst).toMatchObject({ trigger: 'door', attestation_tier: 'none' });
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

  it('never traps the person when the camera is refused', async () => {
    const s = setup({ media: { getUserMedia: async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); } } });
    await mount(s);
    await click('Open the camera');
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/turned off/);
    await click('Continue without photos');
    expect(s.onSubmit).toHaveBeenCalledWith({ door_capability: 'photo', photos: [], camera_error: 'denied' });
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
