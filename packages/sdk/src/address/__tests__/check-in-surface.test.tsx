// @vitest-environment jsdom
/**
 * The check-in screen and its run path: our explanation (with the SDK-44
 * notice) before any browser prompt, the consent before the location is read,
 * the burst handed to the existing face capture, and the burst submitted
 * with the face session.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocationEnv } from '../location';
import type { FlowRunView } from '../../flows/types';
import { registerAddress } from '../index';

// The address kinds render only with the address entry registered.
registerAddress();

// The face capture is the existing engine; here it completes on a press.
vi.mock('../../components/VerificationCaptureEngine', () => ({
  VerificationCaptureEngine: (p: { sessionData: { session_id: string }; onComplete: (r: unknown) => void }) => (
    <button type="button" onClick={() => p.onComplete({ identity_id: 'id_1' })}>engine {p.sessionData.session_id}</button>
  ),
}));
vi.mock('../../flows/device-signals', async (orig) => ({ ...(await orig<typeof import('../../flows/device-signals')>()), collectDeviceBinding: async () => null }));

const { CheckInSurface } = await import('../CheckInSurface');
const { FlowRunner } = await import('../../flows/FlowRunner');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => { button(label)!.click(); });

function fakeEnv(order: string[], permission = 'prompt') {
  let success: PositionCallback | null = null;
  let failure: PositionErrorCallback | null = null;
  const env: LocationEnv = {
    geolocation: {
      watchPosition(s, f) { order.push('watchPosition'); success = s; failure = f ?? null; return 1; },
      clearWatch() {},
    },
    secureContext: true,
    permissions: { query: async () => ({ state: permission }) },
  };
  return {
    env,
    fix: (a: number) => act(async () => { success?.({ coords: { latitude: 6.6, longitude: 3.3, accuracy: a }, timestamp: 0 } as GeolocationPosition); }),
    fail: (code: number) => act(async () => { failure?.({ code, message: '' } as GeolocationPositionError); }),
  };
}

describe('check-in screen', () => {
  it('says a browser check-in is reviewed before anything starts, and asks nothing of the browser yet', async () => {
    const order: string[] = [];
    const { env } = fakeEnv(order);
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={null} env={env} onStartFace={() => {}} />); });
    expect(host.querySelector('[role="note"]')?.textContent).toMatch(/reviewed by a person/);
    expect(document.activeElement).toBe(host.querySelector('h1'));
    expect(order).toEqual([]);
  });

  it('records the consent, then reads the location, then hands the burst to the selfie', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const order: string[] = [];
    const g = fakeEnv(order);
    const api = { recordConsent: vi.fn(async (b: { purpose: string; screen_id?: string }) => { order.push(`consent ${b.purpose} ${b.screen_id}`); }), collected: vi.fn(async () => []) };
    const onStartFace = vi.fn();
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={api} env={g.env} onStartFace={onStartFace} />); });
    await click('Start check-in');
    await flush();
    expect(order).toEqual(['consent address.check_in web/check-in/explain', 'watchPosition']);
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/Reading your location/);
    await g.fix(30);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    expect(document.activeElement).toBe(host.querySelector('[role="status"]'));
    await click('Continue to selfie');
    const burst = onStartFace.mock.calls[0][0];
    expect(burst.readings).toHaveLength(1);
    expect(burst.readings[0]).toMatchObject({ lat: 6.6, lng: 3.3, accuracy_m: 30 });
    expect(burst.attestation_tier).toBe('none');
  });

  it('never traps the person: a refused location still goes on to the selfie, with no readings', async () => {
    const order: string[] = [];
    const g = fakeEnv(order);
    const onStartFace = vi.fn();
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={null} env={g.env} onStartFace={onStartFace} />); });
    await click('Start check-in');
    await flush();
    await g.fail(1);
    await flush();
    expect(host.querySelector('[role="status"]')?.textContent).toMatch(/may not count/);
    expect(button('Try again')).toBeDefined();
    await click('Continue to selfie');
    expect(onStartFace.mock.calls[0][0].readings).toEqual([]);
  });

  it('never reads the location after the screen left while the consent was being recorded', async () => {
    const order: string[] = [];
    const g = fakeEnv(order);
    let release: () => void = () => {};
    const api = { recordConsent: vi.fn(() => new Promise<void>((r) => { release = r; })) };
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={api} env={g.env} onStartFace={() => {}} />); });
    await click('Start check-in');
    act(() => root.unmount());
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); });
    expect(order).toEqual([]);
    root = createRoot(host);
  });

  it('never reads the location after the screen left while the permission was being read', async () => {
    const order: string[] = [];
    const g = fakeEnv(order);
    let answer: (v: { state: string }) => void = () => {};
    g.env.permissions = { query: () => new Promise((r) => { answer = r; }) } as unknown as LocationEnv['permissions'];
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={null} env={g.env} onStartFace={() => {}} />); });
    await click('Start check-in');
    act(() => root.unmount());
    await act(async () => { answer({ state: 'prompt' }); await new Promise((r) => setTimeout(r, 0)); });
    expect(order).toEqual([]);
    root = createRoot(host);
  });

  it('records the consent once, however often Start is pressed', async () => {
    const order: string[] = [];
    const g = fakeEnv(order);
    let release: () => void = () => {};
    const api = { recordConsent: vi.fn(() => new Promise<void>((r) => { release = r; })) };
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={api} env={g.env} onStartFace={() => {}} />); });
    const start = button('Start check-in')!;
    await act(async () => { start.click(); start.click(); });
    await act(async () => { release(); await new Promise((r) => setTimeout(r, 0)); });
    await flush();
    expect(api.recordConsent).toHaveBeenCalledTimes(1);
    expect(order.filter((o) => o === 'watchPosition')).toHaveLength(1);
  });

  it('does not prompt again when the permission is already denied', async () => {
    const order: string[] = [];
    const g = fakeEnv(order, 'denied');
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={null} env={g.env} onStartFace={() => {}} />); });
    await click('Start check-in');
    await flush();
    expect(order).toEqual([]);
  });
});

describe('the runner runs a check_in step', () => {
  it('starts the face capture with the check-in purpose and submits {burst, session_id}', async () => {
    const view: FlowRunView = {
      flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'sandbox', pendingAction: { kind: 'capture', capture: 'check_in', toolId: 'residency_digital' } },
      definitionSteps: [], stepRuns: [], branding: null,
    };
    const calls: { url: string; body?: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
      if (url.endsWith('/init-session')) return new Response(JSON.stringify({ session_id: 'sess_9', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null }), { status: 200 });
      if (url.endsWith('/advance')) return new Response(JSON.stringify({ ...view, flowRun: { ...view.flowRun, state: 'awaiting_review', pendingAction: null }, check_in: { result: 'counted', unit_date: '2026-12-02', message_key: 'check_in.counted' } }), { status: 200 });
      if (url.includes('/address/consents')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(view), { status: 200 });
    }));
    // No geolocation here: the check-in goes on without readings.
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    await act(async () => {
      root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />);
    });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    const init = calls.find((c) => c.url.endsWith('/init-session'))!;
    expect(init.body).toMatchObject({ toolId: 'residency_digital', purpose: 'check_in' });
    await click('engine sess_9');
    await flush();
    const adv = calls.find((c) => c.url.endsWith('/advance'))!;
    // Exactly {burst, session_id}; the burst is {burst_id, readings}, sent with none.
    expect(Object.keys(adv.body!.inputs as object).sort()).toEqual(['burst', 'session_id']);
    expect((adv.body!.inputs as { session_id: string }).session_id).toBe('sess_9');
    expect(Object.keys((adv.body!.inputs as { burst: object }).burst).sort()).toEqual(['burst_id', 'readings']);
    expect((adv.body!.inputs as { burst: { readings: unknown[] } }).burst.readings).toEqual([]);
    expect(calls.find((c) => c.url.includes('/address/consents'))?.body).toMatchObject({ purpose: 'address.check_in', action: 'granted' });
    // The check_in result on the advance response comes first, received and
    // reviewed (SDK-44), never passed; then the run's own end screen.
    expect(host.textContent).toMatch(/Check-in received/);
    expect(host.textContent).not.toMatch(/passed|verified|confirmed/i);
    await click('Continue');
    expect(host.textContent).toMatch(/Under review/);
  });
});
