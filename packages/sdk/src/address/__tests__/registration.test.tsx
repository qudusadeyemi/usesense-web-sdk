// @vitest-environment jsdom
/**
 * The address entry's hook into the core runner (flows/extension.ts).
 * Without `registerAddress()` the runner announces only its own capabilities
 * and an address action is unsupported, exactly as before the address kinds
 * existed. With it, the address capabilities are announced and the
 * extension renders the address kinds.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowError, FlowRunView, PendingAction } from '../../flows/types';
import { runnerCapabilities } from '../../flows/extension';
import { createFlowsClient } from '../../flows/client';
import { AddressCheck, registerAddress, unregisterAddress } from '../index';

vi.mock('../../components/VerificationCaptureEngine', () => ({ VerificationCaptureEngine: () => null }));
const { FlowRunner } = await import('../../flows/FlowRunner');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HAA = ['location_v1', 'address_capture_v1', 'agent_visit_v1', 'check_in_v1', 'door_photo_v1'];

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); unregisterAddress(); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function viewWith(pendingAction: PendingAction | { kind: string }): FlowRunView {
  return {
    flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'sandbox', pendingAction: pendingAction as PendingAction },
    definitionSteps: [], stepRuns: [], branding: null,
  };
}

/** Mount a runner on a fake server that always answers `view`; returns the errors it reported. */
async function mount(view: FlowRunView) {
  const errors: FlowError[] = [];
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(view), { status: 200 });
  }));
  vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined, mediaDevices: { getUserMedia: () => Promise.resolve() } });
  await act(async () => {
    root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={(e) => errors.push(e)} />);
  });
  await flush();
  return { errors, urls };
}

const LOCATION: PendingAction = { kind: 'capture', capture: 'location', toolId: 'location' };

describe('without the address entry', () => {
  it('announces only the core capabilities', async () => {
    expect(runnerCapabilities()).toEqual(['device_signals_v1']);
    const { urls } = await mount(viewWith({ kind: 'capture', capture: 'form', fields: [] }));
    expect(urls[0]).toContain('?caps=device_signals_v1');
    expect(urls[0]).not.toMatch(/location_v1|address_capture_v1|check_in_v1|door_photo_v1|agent_visit_v1/);
  });

  for (const action of [
    LOCATION,
    { kind: 'capture', capture: 'address', toolId: 'address_capture' },
    { kind: 'capture', capture: 'check_in' },
    { kind: 'capture', capture: 'door' },
    { kind: 'capture', capture: 'visit' },
    { kind: 'observation' },
  ] as PendingAction[]) {
    const name = action.kind === 'capture' ? action.capture : action.kind;
    it(`treats ${name} as unsupported`, async () => {
      const { errors } = await mount(viewWith(action));
      expect(host.textContent).toMatch(/This step could not be shown here/);
      expect(errors.map((e) => e.code)).toEqual(['unsupported_action']);
    });
  }
});

describe('with the address entry registered', () => {
  it('announces the address capabilities after the core ones', async () => {
    registerAddress();
    registerAddress(); // idempotent
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => Promise.resolve() } });
    expect(runnerCapabilities()).toEqual(['device_signals_v1', ...HAA]);
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 }));
    const c = createFlowsClient({ flowRunId: 'fr_1', sdkToken: 't', fetcher: fetcher as unknown as typeof fetch });
    await c.advance({});
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).client.capabilities).toEqual(['device_signals_v1', ...HAA]);
  });

  it('keeps the camera kinds back where the camera cannot open', () => {
    AddressCheck.register();
    vi.stubGlobal('navigator', {});
    expect(runnerCapabilities()).toEqual(['device_signals_v1', 'location_v1', 'address_capture_v1', 'agent_visit_v1']);
  });

  it('renders the location step through the extension', async () => {
    registerAddress();
    const { errors } = await mount(viewWith(LOCATION));
    expect(host.textContent).toMatch(/Confirm where you are/);
    expect(errors).toEqual([]);
  });

  it('still leaves an observation unsupported: the web does no observation', async () => {
    registerAddress();
    const { errors } = await mount(viewWith({ kind: 'observation' }));
    expect(errors.map((e) => e.code)).toEqual(['unsupported_action']);
  });

  it('stops after unregister', () => {
    registerAddress();
    AddressCheck.unregister();
    expect(runnerCapabilities()).toEqual(['device_signals_v1']);
  });
});

describe('one registry per page', () => {
  it('two separately loaded copies of the core share registrations (ESM and CJS in one app)', async () => {
    vi.resetModules();
    const a = await import('../../flows/extension');
    vi.resetModules();
    const b = await import('../../flows/extension');
    expect(a).not.toBe(b);
    const ext = { name: 'probe-shared', actionKinds: [], capabilities: ['probe_v1'] } as unknown as Parameters<typeof a.registerFlowRunnerExtension>[0];
    a.registerFlowRunnerExtension(ext);
    try {
      expect(b.flowRunnerExtensions().some((e) => e.name === 'probe-shared')).toBe(true);
    } finally {
      b.unregisterFlowRunnerExtension('probe-shared');
    }
    expect(a.flowRunnerExtensions().some((e) => e.name === 'probe-shared')).toBe(false);
  });
});
