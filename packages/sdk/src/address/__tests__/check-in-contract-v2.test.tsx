// @vitest-environment jsdom
/**
 * The check-in contract as revised (haa-phase1-contract.md): the in-run action
 * carries `subject_address` and `operator_name` (shown on the explanation) and,
 * for native SDKs, `checkInConfig.attestation_nonce`, which the web accepts and
 * ignores: a browser never sends `attestation`. The exchange from the web is
 * `{code, binding}` with no `scheme`. A refused check-in (403
 * consent_required, 422 session_invalid, 409 session_used) records nothing and
 * may be taken again; a seventh out-of-run session in a day is 429.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRunView, PendingAction } from '../../flows/types';
import { FlowError } from '../../flows/types';
import { whoseAddressLine } from '../check-in';
import { isStepRefusal } from '../step-refusal';
import { readError } from '../../flows/client';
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
const { CheckInApp } = await import('../CheckInApp');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label)) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => { button(label)!.click(); });

describe('whose address the check-in is for', () => {
  it('says the area, the region and the operator, leaving out what is missing', () => {
    expect(whoseAddressLine({ area: 'Ikeja', region: 'Lagos' }, 'XYZ Bank')).toBe('Checking in for your address in Ikeja, Lagos, for XYZ Bank.');
    expect(whoseAddressLine({ region: 'Lagos' }, null)).toBe('Checking in for your address in Lagos.');
    expect(whoseAddressLine({ area: '  ', region: 'Lagos' }, '')).toBe('Checking in for your address in Lagos.');
    expect(whoseAddressLine(null, 'XYZ Bank')).toBe('Checking in for your address, for XYZ Bank.');
    expect(whoseAddressLine(null, null)).toBeNull();
    expect(whoseAddressLine(undefined, undefined)).toBeNull();
  });
});

describe('the revised refusals stay on the step', () => {
  it('reads consent_required, session_invalid and session_used as refusals of one try', async () => {
    const e403 = await readError(new Response(JSON.stringify({ error: 'no grant', code: 'consent_required' }), { status: 403 }));
    expect(e403).toMatchObject({ serverCode: 'consent_required', status: 403 });
    expect(isStepRefusal(e403)).toBe(true);
    expect(isStepRefusal(new FlowError('unknown', 'x', 'session_invalid', undefined, 422))).toBe(true);
    expect(isStepRefusal(new FlowError('unknown', 'x', 'session_used', undefined, 409))).toBe(true);
    // A bad run token is still not one.
    expect(isStepRefusal(new FlowError('token_invalid', 'x', 'forbidden', undefined, 403))).toBe(false);
  });
});

function runView(action: PendingAction): FlowRunView {
  return { flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'sandbox', pendingAction: action }, definitionSteps: [], stepRuns: [], branding: null };
}

async function runCheckIn(action: PendingAction, advance: () => Response) {
  const view = runView(action);
  const calls: { url: string; body?: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (url.endsWith('/init-session')) return new Response(JSON.stringify({ session_id: 'sess_9', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null }), { status: 200 });
    if (url.endsWith('/advance')) return advance();
    if (url.includes('/address/consents')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(view), { status: 200 });
  }));
  vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
  const onError = vi.fn();
  await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={onError} />); });
  await flush();
  return { calls, onError };
}

describe('the in-run check-in, revised', () => {
  const action = {
    kind: 'capture', capture: 'check_in', toolId: 'residency_digital', window_id: '0b5c1f8e-6c55-4a0e-9a59-2f2a7f1d6c10',
    checkInConfig: { attestation_nonce: 'an_' + 'A'.repeat(43), attestation_nonce_expires_at: '2026-12-02T22:24:03Z' },
    subject_address: { area: 'Ikeja', region: 'Lagos' }, operator_name: 'XYZ Bank',
  } as PendingAction;

  it('shows whose address it is on the explanation, before anything is asked', async () => {
    await runCheckIn(action, () => new Response('{}', { status: 500 }));
    expect(host.textContent).toMatch(/Checking in for your address in Ikeja, Lagos, for XYZ Bank\./);
    // Never the street or anything else from the claim: only what was sent.
    expect(host.querySelector('[role="note"]')?.textContent).toMatch(/reviewed by a person/);
  });

  it('leaves the line out when the server sends neither', async () => {
    await runCheckIn({ ...(action as object), subject_address: null, operator_name: null } as PendingAction, () => new Response('{}', { status: 500 }));
    expect(host.textContent).not.toMatch(/Checking in for your address/);
  });

  it('ignores the attestation nonce: the advance is exactly {burst, session_id}, never attestation', async () => {
    const view = runView(action);
    const { calls } = await runCheckIn(action, () => new Response(JSON.stringify({ ...view, flowRun: { ...view.flowRun, state: 'awaiting_review', pendingAction: null }, check_in: { result: 'counted', message_key: 'check_in.counted' } }), { status: 200 }));
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_9');
    await flush();
    const adv = calls.find((c) => c.url.endsWith('/advance'))!;
    expect(Object.keys(adv.body!.inputs as object).sort()).toEqual(['burst', 'session_id']);
    expect(JSON.stringify(calls.map((c) => c.body ?? {}))).not.toContain('an_');
    // The consent was answered before the advance was sent.
    const order = calls.map((c) => c.url);
    expect(order.findIndex((u) => u.includes('/address/consents'))).toBeLessThan(order.findIndex((u) => u.endsWith('/advance')));
  });

  it('keeps a 403 consent_required on the step, which records the consent again', async () => {
    const { calls, onError } = await runCheckIn(action, () => new Response(JSON.stringify({ error: 'no grant', code: 'consent_required' }), { status: 403 }));
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_9');
    await flush();
    expect(onError).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/did not go through/);
    await click('Start check-in');
    await flush();
    expect(calls.filter((c) => c.url.includes('/address/consents'))).toHaveLength(2);
  });
});

describe('the check-in from a link, revised', () => {
  const TOKEN = 'obs_token_secret';
  function server(over: Record<string, () => Response> = {}) {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      for (const [k, r] of Object.entries(over)) if (url.endsWith(k)) return r();
      if (url.endsWith('/tokens/exchange')) return new Response(JSON.stringify({ token: TOKEN, token_type: 'observation', window_id: 'win_1', attestation_tier: 'none' }), { status: 200 });
      if (url.endsWith('/check-ins/init-session')) return new Response(JSON.stringify({ session_id: `sess_${calls.length}`, session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null, environment: 'production', attestation_nonce: 'an_x', attestation_nonce_expires_at: 'x' }), { status: 200 });
      if (url.endsWith('/check-ins')) return new Response(JSON.stringify({ result: 'counted', message_key: 'check_in.counted' }), { status: 200 });
      if (url.endsWith('/consents')) return new Response(null, { status: 204 });
      return new Response('{}', { status: 404 });
    }));
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    return calls;
  }

  it('exchanges with {code, binding} only: the web never sends scheme, whatever scheme the link was on', async () => {
    const calls = server();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'xyzbank://prompt?n=nt_1&a=check_in&w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(calls[0].url).toBe('https://api.example/v1/address/tokens/exchange');
    expect(Object.keys(calls[0].body).sort()).toEqual(['binding', 'code']);
    expect(calls[0].body.code).toBe('xc_1');
  });

  it('shows whose address it is from the exchange, before any face session, and starts the session only at the selfie', async () => {
    const calls = server({ '/tokens/exchange': () => new Response(JSON.stringify({ token: TOKEN, token_type: 'observation', window_id: 'win_1', attestation_tier: 'none', subject_address: { area: 'Ikeja', region: 'Lagos' }, operator_name: 'XYZ Bank' }), { status: 200 }) });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/Checking in for your address in Ikeja, Lagos, for XYZ Bank\./);
    // Opening the link spent no face session.
    expect(calls.map((c) => c.url.replace('https://api.example', ''))).toEqual(['/v1/address/tokens/exchange']);
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine');
    await flush();
    expect(calls.map((c) => c.url.replace('https://api.example', ''))).toEqual([
      '/v1/address/tokens/exchange',
      '/v1/address/windows/win_1/consents',
      '/v1/address/windows/win_1/check-ins/init-session',
      '/v1/address/windows/win_1/check-ins',
    ]);
  });

  it('shows no whose-address line when the exchange says neither', async () => {
    server({ '/tokens/exchange': () => new Response(JSON.stringify({ token: TOKEN, window_id: 'win_1', subject_address: null, operator_name: null }), { status: 200 }) });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(button('Start check-in')).toBeDefined();
    expect(host.textContent).not.toMatch(/Checking in for your address/);
  });

  it('falls back to the init-session fields only when the exchange did not send them', async () => {
    const initWith = (extra: object) => () => new Response(JSON.stringify({ session_id: 's1', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null, environment: 'production', subject_address: { region: 'Oyo' }, operator_name: 'From init', ...extra }), { status: 200 });
    // An exchange without the fields (an older server); the first try is refused, so the explanation shows again.
    let refuse = true;
    server({
      '/check-ins/init-session': initWith({}),
      '/check-ins': () => { if (refuse) { refuse = false; return new Response(JSON.stringify({ error: 'used', code: 'session_used' }), { status: 409 }); } return new Response(JSON.stringify({ result: 'counted', message_key: 'check_in.counted' }), { status: 200 }); },
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).not.toMatch(/Checking in for your address/);
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine');
    await flush();
    expect(host.textContent).toMatch(/Checking in for your address in Oyo, for From init\./);
  });

  it('keeps the exchange\'s answer over the init-session\'s when the exchange sent the fields', async () => {
    let refuse = true;
    server({
      '/tokens/exchange': () => new Response(JSON.stringify({ token: TOKEN, window_id: 'win_1', subject_address: null, operator_name: null }), { status: 200 }),
      '/check-ins/init-session': () => new Response(JSON.stringify({ session_id: 's1', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null, environment: 'production', subject_address: { region: 'Oyo' }, operator_name: 'From init' }), { status: 200 }),
      '/check-ins': () => { if (refuse) { refuse = false; return new Response(JSON.stringify({ error: 'used', code: 'session_used' }), { status: 409 }); } return new Response('{}', { status: 200 }); },
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine');
    await flush();
    expect(host.textContent).not.toMatch(/Checking in for your address/);
  });

  it('never sends attestation, and ignores the nonce the init-session gives', async () => {
    const calls = server();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine');
    await flush();
    const submit = calls.find((c) => c.url.endsWith('/check-ins'))!;
    expect(Object.keys(submit.body).sort()).toEqual(['burst', 'session_id']);
  });

  it('takes a refused check-in (409 session_used) again with a new face session, nothing ended', async () => {
    let refuse = true;
    const calls = server({ '/check-ins': () => {
      if (refuse) { refuse = false; return new Response(JSON.stringify({ error: 'used', code: 'session_used' }), { status: 409 }); }
      return new Response(JSON.stringify({ result: 'counted', message_key: 'check_in.counted' }), { status: 200 });
    } });
    const onError = vi.fn();
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={onResult} onError={onError} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine');
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/did not go through/);
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine');
    await flush();
    await click('Done');
    expect(onError).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'check_in.counted' });
    const sessions = calls.filter((c) => c.url.endsWith('/check-ins')).map((c) => c.body.session_id);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).not.toBe(sessions[1]);
  });

  it('says to try tomorrow when the day\'s sessions are used up (429 rate_limited)', async () => {
    server({ '/check-ins/init-session': () => new Response(JSON.stringify({ error: 'too many', code: 'rate_limited' }), { status: 429 }) });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    // Opening spends no session: the limit shows when the selfie is started.
    expect(host.textContent).not.toMatch(/No more check-ins/);
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    expect(host.textContent).toMatch(/No more check-ins can be started today/);
    expect(host.textContent).toMatch(/Try again tomorrow/);
  });
});
