// @vitest-environment jsdom
/**
 * Accessibility of the address kinds' screens: a name only on an element
 * that can carry one (a section, a form), the check-in outcome read out by
 * moving focus to its heading, the door's "opening" state announced, and
 * Cancel on the outcome screen cancelling the run as it does everywhere.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRunView } from '../../flows/types';
import type { LocationEnv } from '../location';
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
const { CheckInSurface } = await import('../CheckInSurface');
const { DoorSurface } = await import('../DoorSurface');
const { AddressSurface } = await import('../AddressSurface');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => { button(label)!.click(); });

/** Elements named by aria-labelledby must be ones that expose a name: a landmark or a role. */
function namedPlainDivs(): Element[] {
  return [...host.querySelectorAll('[aria-labelledby]')].filter((e) => e.tagName === 'DIV' && !e.getAttribute('role'));
}

const noLocation: LocationEnv = { geolocation: null, secureContext: true, permissions: null };

describe('names on the address kinds\' screens', () => {
  it('the check-in screen is a named section, not a plain div', async () => {
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={null} env={noLocation} onStartFace={() => {}} />); });
    expect(namedPlainDivs()).toEqual([]);
    expect(host.querySelector('section[aria-labelledby]')).not.toBeNull();
  });
  it('the door screen is a named section, not a plain div', async () => {
    await act(async () => { root.render(<DoorSurface color="#111" busy={false} api={null} media={null} env={noLocation} onUpload={async () => 'd'} onSubmit={() => {}} />); });
    expect(namedPlainDivs()).toEqual([]);
    expect(host.querySelector('section[aria-labelledby]')).not.toBeNull();
  });
  it('the address confirm screen is a named section, not a plain div', async () => {
    const api = {
      profile: async (c: string) => ({ country: c, profile: null }), regions: async () => ({ country: 'NG', version: 'v', regions: [] }),
      recordConsent: async () => {}, collected: async () => [],
    };
    const draft = { country: 'NG', placeType: 'home' as const, regionIds: [], regionNames: [], fields: { directions: 'Blue gate opposite the market' }, hereNow: false, hours: {} };
    await act(async () => {
      root.render(<AddressSurface action={{ kind: 'capture', capture: 'address', toolId: 'address_capture', addressConfig: { place_type: 'home', countries: ['NG'], entry_modes: ['typed'], here_now: 'off' } }}
        color="#111" busy={false} serverErrors={{}} onSubmit={() => {}} api={api as never} draft={draft as never} />);
    });
    await flush();
    await act(async () => { (host.querySelector('form') as HTMLFormElement).requestSubmit(); });
    expect(host.textContent).toMatch(/Check your address/);
    expect(namedPlainDivs()).toEqual([]);
  });
});

describe('the door camera opening', () => {
  it('announces that the camera is opening', async () => {
    let give: (m: MediaStream) => void = () => {};
    const media = { getUserMedia: vi.fn(() => new Promise<MediaStream>((r) => { give = r; })) };
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    await act(async () => { root.render(<DoorSurface color="#111" busy={false} api={null} media={media} env={noLocation} onUpload={async () => 'd'} onSubmit={() => {}} />); });
    await click('Open the camera');
    expect(host.querySelector('[role="status"]:last-of-type')?.textContent).toMatch(/Opening the camera/);
    await act(async () => { give({ getTracks: () => [{ stop: () => {} }] } as unknown as MediaStream); await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector('[role="status"]:last-of-type')?.textContent).toBe('');
  });
});

describe('the check-in outcome in a run', () => {
  async function toOutcome(onCancel?: () => void) {
    const view: FlowRunView = {
      flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'sandbox', pendingAction: { kind: 'capture', capture: 'check_in', toolId: 'residency_digital' } },
      definitionSteps: [], stepRuns: [], branding: null,
    };
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0].replace('https://api.example/v1/sdk/flow-runs/fr_1', '')}`);
      if (url.endsWith('/init-session')) return new Response(JSON.stringify({ session_id: 'sess_9', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null }), { status: 200 });
      if (url.endsWith('/advance')) return new Response(JSON.stringify({ ...view, flowRun: { ...view.flowRun, cursorStepId: 's2', pendingAction: { kind: 'capture', capture: 'form', fields: [] } }, check_in: { result: 'counted', message_key: 'check_in.counted' } }), { status: 200 });
      if (url.endsWith('/cancel')) return new Response(JSON.stringify({ ...view, flowRun: { ...view.flowRun, state: 'cancelled', pendingAction: null } }), { status: 200 });
      if (url.includes('/address/consents')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify(view), { status: 200 });
    }));
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example', onCancel }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_9');
    await flush();
    return calls;
  }

  it('moves focus to the outcome heading, so it is read out', async () => {
    await toOutcome();
    expect(host.textContent).toMatch(/Check-in received/);
    expect(document.activeElement?.tagName).toBe('H1');
    expect(document.activeElement?.textContent).toBe('Check-in received');
  });

  it('Cancel on the outcome screen cancels the run, as on every other screen', async () => {
    const onCancel = vi.fn();
    const calls = await toOutcome(onCancel);
    await act(async () => { (host.querySelector('button[aria-label="Cancel"]') as HTMLButtonElement).click(); });
    await flush();
    expect(calls).toContain('POST /cancel');
    expect(onCancel).toHaveBeenCalled();
  });
});
