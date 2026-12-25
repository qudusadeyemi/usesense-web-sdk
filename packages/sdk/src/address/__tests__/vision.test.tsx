// @vitest-environment jsdom
/**
 * The address vision check on the web door and frontage photos
 * (haa-vision-contract.md section 4): the upload answer's `vision` object,
 * the two retake refusals, the outage that is never a failure, the shop
 * front retake outcome, and what the check saw on the photo list (DR-16),
 * saying faces and plates were blurred only when `vision.blurred` is true.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DoorSurface, type DoorMedia, type DoorUploadResult } from '../DoorSurface';
import { FlowRunner } from '../../flows/FlowRunner';
import { LocationSurface } from '../LocationSurface';
import type { LocationEnv } from '../location';
import { readError } from '../../flows/client';
import type { FlowRunView, PendingAction } from '../../flows/types';
import { readVision, shopFrontRetakeText, visionBlurredText, visionRefusal, visionRefusalText, visionSeenText } from '../vision';
import { registerAddress } from '../index';

// The address kinds render only with the address entry registered.
registerAddress();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const refused = (status: number, code: string) => readError(new Response(JSON.stringify({ error: 'x', code }), { status }));

describe('vision helpers', () => {
  it('reads the vision object, and nothing from a malformed one', () => {
    expect(readVision({ class: 'shop_front', confidence: 0.83, blurred: true, faces: 2, plates: 1, signboard: ' Mama Put ' }))
      .toEqual({ class: 'shop_front', confidence: 0.83, blurred: true, faces: 2, plates: 1, signboard: 'Mama Put' });
    expect(readVision({ class: 'gate', confidence: 7, faces: -1 })).toEqual({ class: 'gate', confidence: 1, blurred: false, faces: 0, plates: 0 });
    expect(readVision(undefined)).toBeNull();
    expect(readVision({ confidence: 1 })).toBeNull();
  });

  it('knows the three refusals from the route\'s answers', async () => {
    expect(visionRefusal(await refused(422, 'not_checked:frontage_blur'))).toBe('blur_failed');
    expect(visionRefusal(await refused(422, 'interior_image'))).toBe('interior');
    const outage = await refused(503, 'vision_unavailable');
    expect(outage.code).toBe('provider_unavailable');
    expect(visionRefusal(outage)).toBe('unavailable');
    expect(visionRefusal(await refused(422, 'incomplete_upload'))).toBeNull();
    expect(visionRefusal(new Error('x'))).toBeNull();
  });

  it('words each refusal and takes overrides', () => {
    // One wording on every platform: the iOS words (DoorPhotoCapture.visionRefusal).
    expect(visionRefusalText('blur_failed')).toBe("We couldn't check that photo. Please take it again.");
    expect(visionRefusalText('interior')).toMatch(/taken inside/);
    expect(visionRefusalText('unavailable')).toBe("We can't check photos right now. Please try again in a few minutes.");
    expect(visionRefusalText('interior', { retakeInterior: 'Outside, please' })).toBe('Outside, please');
    expect(shopFrontRetakeText()).toMatch(/shop front/);
  });

  it('says what the check saw, and blurring only when it blurred', () => {
    const v = { class: 'dwelling_front', confidence: 0.9, blurred: true, faces: 0, plates: 0, signboard: 'No 12' };
    expect(visionSeenText(v)).toBe('This looks like the front of a home. Sign read: "No 12".');
    expect(visionBlurredText(v)).toMatch(/faces and number plates/);
    expect(visionBlurredText({ ...v, blurred: false })).toBeNull();
    expect(visionBlurredText(null)).toBeNull();
    expect(visionSeenText({ ...v, class: 'other', signboard: undefined })).toBeNull();
  });
});

describe('door photos with the vision check', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    let n = 0;
    vi.stubGlobal('URL', Object.assign(Object.create(URL), { createObjectURL: () => `blob:${++n}`, revokeObjectURL: () => {} }));
    HTMLMediaElement.prototype.play = () => Promise.resolve();
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
  const click = (label: string) => act(async () => { button(label).click(); });

  async function mount(onUpload: (b: string) => Promise<string | DoorUploadResult>, notice?: string) {
    const media: DoorMedia = { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: () => {} }] }) as unknown as MediaStream) };
    const env: LocationEnv = { geolocation: null, secureContext: true, permissions: null };
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(<DoorSurface color="#111" busy={false} api={{ recordConsent: async () => {}, collected: async () => [] }} notice={notice}
        onUpload={onUpload} onSubmit={onSubmit} media={media} env={env}
        capture={async () => new Blob(['jpeg'], { type: 'image/jpeg' })} toBase64={async () => 'b64'} />);
    });
    if (!notice) await click('Open the camera');
    await flush();
    return { onSubmit };
  }

  it('shows what the check saw, and that faces and plates were blurred', async () => {
    const { onSubmit } = await mount(async () => ({ documentId: 'd1', vision: { class: 'shop_front', confidence: 0.9, blurred: true, faces: 1, plates: 0, signboard: 'Ade Stores' } }));
    await click('Take photo');
    await flush();
    const seen = host.querySelector('ul[aria-label="What the check saw"]')!;
    expect(seen.textContent).toBe('Photo 1: This looks like a shop front. Sign read: "Ade Stores". Any faces and number plates in it were blurred before it was stored.');
    await click('Use these photos');
    await flush();
    expect(onSubmit.mock.calls[0][0].photos[0].document_id).toBe('d1');
  });

  it('never mentions blurring when the check was off (no vision, or blurred false)', async () => {
    await mount(async () => 'd1');
    await click('Take photo');
    await flush();
    expect(host.textContent).not.toMatch(/blur/i);
    expect(host.querySelector('ul[aria-label="What the check saw"]')).toBeNull();
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await mount(async () => ({ documentId: 'd2', vision: { class: 'gate', confidence: 0.7, blurred: false, faces: 0, plates: 0 } }));
    await click('Take photo');
    await flush();
    expect(host.textContent).toMatch(/This looks like a gate/);
    expect(host.textContent).not.toMatch(/blur/i);
  });

  it('asks for a retake on a blur failure and on an indoor photo, storing nothing', async () => {
    const answers = [refused(422, 'not_checked:frontage_blur'), refused(422, 'interior_image')];
    const { onSubmit } = await mount(async () => { throw await answers.shift(); });
    await click('Take photo');
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/couldn't check that photo\. Please take it again/);
    // The refused photo is marked on the tray with a one-tap retake (UPLOAD-v1).
    expect(host.querySelector('[data-state="needsRetake"]')).not.toBeNull();
    expect(button('Use these photos').disabled).toBe(true);
    await click('Retake photo 1');
    expect(host.querySelectorAll('img').length).toBe(0);
    expect(button('Take photo').disabled).toBe(false);
    await click('Take photo');
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/taken inside/);
    expect(button('Continue without photos')).toBeUndefined();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('treats the check being down as a quiet retry, never a failure', async () => {
    let calls = 0;
    let firstRetry: () => void = () => {};
    const retried = new Promise<void>((r) => { firstRetry = r; });
    const { onSubmit } = await mount(async () => {
      calls++;
      if (calls === 1) throw await refused(503, 'vision_unavailable');
      // Held until the test has looked at the retrying photo.
      await retried;
      return { documentId: 'd9', vision: null };
    });
    await click('Take photo');
    await flush();
    // Retrying quietly: no failure, no way out that submits a failure.
    expect(calls).toBe(2);
    expect(host.querySelector('[data-state="sending"], [data-state="retrying"]')).not.toBeNull();
    expect(button('Continue without photos')).toBeUndefined();
    expect(host.textContent).not.toMatch(/did not upload/);
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => { firstRetry(); });
    await flush();
    expect(host.querySelector('[data-state="done"]')).not.toBeNull();
    await click('Use these photos');
    await flush();
    expect(onSubmit.mock.calls[0][0].photos[0].document_id).toBe('d9');
  });

  it('a frontage photo refused by the check says why, and one checked says what it saw', async () => {
    const action: Extract<PendingAction, { capture: 'location' }> = { kind: 'capture', capture: 'location', requireFrontagePhoto: true };
    const env: LocationEnv = { geolocation: null, secureContext: true, permissions: null };
    let answer: () => Promise<string | DoorUploadResult> = async () => { throw await refused(422, 'interior_image'); };
    await act(async () => {
      root.render(<LocationSurface action={action} color="#111" busy={false} serverErrors={{}} onSubmit={() => {}} env={env}
        preparePhoto={async () => 'b64'} onUploadFrontage={() => answer()} />);
    });
    const pick = async () => {
      const input = host.querySelector('input[type="file"]') as HTMLInputElement;
      Object.defineProperty(input, 'files', { value: [new File(['x'], 'p.jpg', { type: 'image/jpeg' })], configurable: true });
      await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
      await flush();
    };
    await pick();
    expect(host.textContent).toMatch(/taken inside/);
    answer = async () => ({ documentId: 'f1', vision: { class: 'dwelling_front', confidence: 0.8, blurred: true, faces: 0, plates: 0 } });
    await pick();
    expect(host.textContent).toMatch(/Photo added\. This looks like the front of a home\. Any faces and number plates/);
  });
});

describe('the runner and door outcome retake (DR-19)', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); HTMLMediaElement.prototype.play = () => Promise.resolve(); });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  it('brings the door step back with the shop front reason', async () => {
    const door: PendingAction = { kind: 'capture', capture: 'door', toolId: 'residency_digital' };
    const view = (extra: Partial<FlowRunView> = {}): FlowRunView => ({
      flowRun: { id: 'fr_1', state: 'stalled', outcome: null, cursorStepId: 'door', environment: 'production', pendingAction: door },
      definitionSteps: [], stepRuns: [], branding: null, ...extra,
    });
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); } }, geolocation: undefined, permissions: undefined });
    let advanced = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/advance')) { advanced++; return new Response(JSON.stringify(view({ door: { outcome: 'retake', message_key: 'door.retake.shop_front' } }))); }
      if (url.includes('/consents')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(view()));
    }));
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 't' }} onResult={() => {}} onError={(e) => { throw e; }} />); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    // The camera refuses, so the person continues without photos; the server's answer is the retake.
    const open = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Open the camera')!;
    await act(async () => { open.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const skip = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Continue without photos');
    await act(async () => { skip!.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(advanced).toBe(1);
    expect(host.textContent).toMatch(/could not see the shop front/);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(shopFrontRetakeText());
  });
});
