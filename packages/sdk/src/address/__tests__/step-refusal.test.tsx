// @vitest-environment jsdom
/**
 * A refused check-in or door submit (422 without field errors, bad_burst,
 * session_required, 409, 410) is the step's to show: the runner re-reads the
 * run and says so on the step, and the door screen goes back to the live
 * camera. It never ends the whole run.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRunView, PendingAction } from '../../flows/types';
import { FlowError } from '../../flows/types';
import { isStepRefusal } from '../step-refusal';
import { registerAddress } from '../index';

// The address kinds render only with the address entry registered.
registerAddress();

vi.mock('../../components/VerificationCaptureEngine', () => ({
  VerificationCaptureEngine: (p: { sessionData: { session_id: string }; onComplete: (r: unknown) => void }) => (
    <button type="button" onClick={() => p.onComplete({})}>engine {p.sessionData.session_id}</button>
  ),
}));
vi.mock('../../flows/device-signals', async (orig) => ({ ...(await orig<typeof import('../../flows/device-signals')>()), collectDeviceBinding: async () => null }));
const { FlowRunner } = await import('../../flows/FlowRunner');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); HTMLMediaElement.prototype.play = () => Promise.resolve(); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => { button(label)!.click(); });

function viewWith(action: PendingAction): FlowRunView {
  return { flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'sandbox', pendingAction: action }, definitionSteps: [], stepRuns: [], branding: null };
}

function server(view: FlowRunView, refusal: Response) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url.replace('https://api.example/v1/sdk/flow-runs/fr_1', '')}`);
    if (url.endsWith('/init-session')) return new Response(JSON.stringify({ session_id: 'sess_9', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null }), { status: 200 });
    if (url.endsWith('/advance')) return refusal.clone();
    if (url.includes('/address/consents')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(view), { status: 200 });
  }));
  return calls;
}

describe('which refusals stay on the step', () => {
  it('reads the server\'s refusals of one submit', () => {
    expect(isStepRefusal(new FlowError('invalid_input', 'x', 'invalid_input'))).toBe(true);
    expect(isStepRefusal(new FlowError('invalid_input', 'x', 'invalid_input', { errors: [{ field_key: 'a', message: 'b' }] }))).toBe(false);
    expect(isStepRefusal(new FlowError('unknown', 'x', 'bad_burst', undefined, 422))).toBe(true);
    expect(isStepRefusal(new FlowError('unknown', 'x', 'session_required', undefined, 422))).toBe(true);
    expect(isStepRefusal(new FlowError('unknown', 'x', 'anything', undefined, 409))).toBe(true);
    expect(isStepRefusal(new FlowError('unknown', 'x', 'anything', undefined, 410))).toBe(true);
    expect(isStepRefusal(new FlowError('provider_unavailable', 'x', 'internal', undefined, 500))).toBe(false);
    expect(isStepRefusal(new FlowError('token_expired', 'x', '', undefined, 401))).toBe(false);
  });
});

describe('the runner keeps a refused check-in on the step', () => {
  it('re-reads the run and shows the refusal on the check-in screen, without ending the run', async () => {
    const view = viewWith({ kind: 'capture', capture: 'check_in', toolId: 'residency_digital' });
    const calls = server(view, new Response(JSON.stringify({ error: 'session_id is required', code: 'session_required' }), { status: 422 }));
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    const onError = vi.fn();
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={onError} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_9');
    await flush();
    expect(onError).not.toHaveBeenCalled();
    // The run was read again after the refused advance.
    expect(calls.slice(calls.indexOf('POST /advance')).map((c) => c.split('?')[0])).toEqual(['POST /advance', 'GET ']);
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/did not go through/);
    expect(button('Start check-in')).toBeDefined();
  });

  it('says the check is finished for a 410', async () => {
    const view = viewWith({ kind: 'capture', capture: 'check_in', toolId: 'residency_digital' });
    server(view, new Response(JSON.stringify({ error: 'ended', code: 'window_ended' }), { status: 410 }));
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    const onError = vi.fn();
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={onError} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_9');
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/already finished/);
  });

  it('still ends the run on a fault that is not a refusal', async () => {
    const view = viewWith({ kind: 'capture', capture: 'check_in', toolId: 'residency_digital' });
    server(view, new Response(JSON.stringify({ error: 'boom', code: 'internal' }), { status: 500 }));
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    const onError = vi.fn();
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={onError} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_9');
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('the runner keeps a refused door submit on the step', () => {
  it('goes back to the live camera with the refusal, without ending the run', async () => {
    const view = viewWith({ kind: 'capture', capture: 'door', toolId: 'residency_digital', min_photos: 1, max_photos: 3 } as PendingAction);
    server(view, new Response(JSON.stringify({ error: 'bad photos', code: 'invalid_input' }), { status: 422 }));
    let n = 0;
    const getUserMedia = vi.fn(async () => {
      if (++n === 1) throw Object.assign(new Error('no'), { name: 'NotAllowedError' });
      return { getTracks: () => [{ stop: () => {} }] } as unknown as MediaStream;
    });
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined, mediaDevices: { getUserMedia } });
    const onError = vi.fn();
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={onError} />); });
    await flush();
    await click('Open the camera');
    await flush();
    await click('Continue without photos');
    await flush();
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/did not go through/);
    // Straight back to the live camera, not the explanation.
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(host.querySelector('video')).not.toBeNull();
    expect(button('Open the camera')).toBeUndefined();
  });
});
