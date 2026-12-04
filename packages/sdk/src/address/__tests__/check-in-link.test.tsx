// @vitest-environment jsdom
/**
 * A check-in opened from a prompt's link (WP 15, web): the exchange code is
 * read and removed from the address bar, swapped for a token held in memory
 * only, and the check-in runs under that token. The token is never in a URL
 * or in browser storage.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkInBase, createAddressTokenClient, parsePromptLink, scrubCodeFromLocation, withoutCode } from '../address-token';

// The engine is mocked; it records the environment it was given.
const engineEnv: (string | undefined)[] = [];
vi.mock('../../components/VerificationCaptureEngine', () => ({
  VerificationCaptureEngine: (p: { sessionData: { session_id: string; environment?: string }; environment?: string; onComplete: (r: unknown) => void }) => {
    engineEnv.push(p.environment ?? p.sessionData.environment);
    return <button type="button" onClick={() => p.onComplete({})}>engine {p.sessionData.session_id}</button>;
  },
}));
const { CheckInApp } = await import('../CheckInApp');
const { AddressCheck } = await import('../index');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LINK = 'https://bank.example/check-in?n=nt_1&a=check_in&w=win_1&code=xc_secret';
const TOKEN = 'obs_token_secret';

describe('prompt links', () => {
  it('reads the relay link, in the query or the fragment', () => {
    expect(parsePromptLink('usesense-address://prompt?n=nt_1&a=check_in&w=win_1&code=xc_1')).toEqual({ code: 'xc_1', notificationId: 'nt_1', action: 'check_in', windowId: 'win_1', claimId: null });
    expect(parsePromptLink('https://x.example/p#c=cl_1&code=xc_2').claimId).toBe('cl_1');
    expect(parsePromptLink('https://x.example/p#c=cl_1&code=xc_2').code).toBe('xc_2');
    expect(parsePromptLink('not a url').code).toBeNull();
    expect(parsePromptLink('https://x.example/?code=<script>').code).toBeNull();
  });
  it('takes the code out and leaves the rest', () => {
    expect(withoutCode(LINK)).toBe('https://bank.example/check-in?n=nt_1&a=check_in&w=win_1');
    expect(withoutCode('https://x.example/p#c=cl_1&code=xc_2')).toBe('https://x.example/p#c=cl_1');
  });
  it('replaces the history entry, so Back does not bring the code back', () => {
    const replaceState = vi.fn();
    scrubCodeFromLocation({ location: { href: LINK } as Location, history: { state: null, replaceState } as unknown as History });
    expect(replaceState).toHaveBeenCalledWith(null, '', 'https://bank.example/check-in?n=nt_1&a=check_in&w=win_1');
  });
  it('checks in under the window', () => {
    expect(checkInBase({ windowId: 'w 1' })).toBe('/v1/address/windows/w%201');
    // The contract has no check-in route for a claim alone.
    expect(() => checkInBase({ windowId: null })).toThrow();
  });
});

describe('address token client', () => {
  function client(responses: Response[]) {
    const fetcher = vi.fn(async () => responses.shift()!);
    const c = createAddressTokenClient({ apiBaseUrl: 'https://api.example', fetcher: fetcher as unknown as typeof fetch });
    const call = (i: number) => {
      const [url, init] = fetcher.mock.calls[i] as unknown as [string, RequestInit];
      return { url, init, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
    };
    return { c, call };
  }
  it('swaps the code with no credential, then sends the token only as a Bearer header', async () => {
    const { c, call } = client([
      new Response(JSON.stringify({ token: TOKEN, token_type: 'observation', expires_at: 'x', window_id: 'win_1', attestation_tier: 'none' }), { status: 200 }),
      new Response(JSON.stringify({ session_id: 's' }), { status: 200 }),
      new Response(JSON.stringify({ result: 'counted', message_key: 'check_in.counted' }), { status: 200 }),
    ]);
    const t = await c.exchange('xc_1', 'web_0123456789abcdef');
    expect(t).toMatchObject({ token: TOKEN, tokenType: 'observation', windowId: 'win_1' });
    expect(call(0).url).toBe('https://api.example/v1/address/tokens/exchange');
    expect(call(0).body).toEqual({ code: 'xc_1', binding: 'web_0123456789abcdef' });
    expect(call(0).headers).not.toHaveProperty('authorization');
    await c.initCheckInSession(t);
    expect(call(1).url).toBe('https://api.example/v1/address/windows/win_1/check-ins/init-session');
    expect(call(1).body.purpose).toBe('check_in');
    expect(call(1).init.method).toBe('POST');
    const burst = { burst_id: 'b', readings: [] };
    await c.submitCheckIn(t, { burst, session_id: 's' });
    expect(call(2).url).toBe('https://api.example/v1/address/windows/win_1/check-ins');
    expect(call(2).body).toEqual({ burst, session_id: 's' });
    for (const i of [1, 2]) {
      expect(call(i).headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call(i).url).not.toContain(TOKEN);
      expect(call(i).init.credentials).toBe('omit');
    }
  });
  it('reads a used or expired code (410 code_invalid) as an invalid link', async () => {
    const { c } = client([new Response(JSON.stringify({ error: 'gone', code: 'code_invalid' }), { status: 410 })]);
    await expect(c.exchange('xc_1', 'web_0123456789abcdef')).rejects.toMatchObject({ code: 'token_invalid', serverCode: 'code_invalid' });
  });
});

describe('the check-in opened from a link', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    window.history.replaceState(null, '', '/check-in?n=nt_1&a=check_in&w=win_1&code=xc_secret');
    // In-memory stores, so anything written to them can be read back.
    for (const name of ['localStorage', 'sessionStorage'] as const) {
      const m = new Map<string, string>();
      const fake = {
        get length() { return m.size; }, key: (i: number) => [...m.keys()][i] ?? null,
        getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, String(v)); },
        removeItem: (k: string) => { m.delete(k); }, clear: () => m.clear(),
      };
      Object.defineProperty(window, name, { value: fake, configurable: true });
    }
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const click = (label: string) => act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith(label))!.click(); });

  function fakeServer(over: Record<string, Response> = {}) {
    // `at`: the address bar at the moment each request was made.
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown>; at: string }[] = [];
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string), at: window.location.href });
      for (const [k, r] of Object.entries(over)) if (url.endsWith(k)) return r;
      if (url.endsWith('/tokens/exchange')) return new Response(JSON.stringify({ token: TOKEN, window_id: 'win_1' }), { status: 200 });
      if (url.endsWith('/check-ins/init-session')) return new Response(JSON.stringify({ session_id: 'sess_1', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null }), { status: 200 });
      if (url.endsWith('/check-ins')) return new Response(JSON.stringify({ result: 'counted', unit_date: '2026-12-02', message_key: 'check_in.counted', check_in_id: 'ci_1' }), { status: 200 });
      if (url.endsWith('/consents')) return new Response(null, { status: 204 });
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    return calls;
  }

  it('removes the code from the address bar before the exchange answers, and keeps the token out of every URL and store', async () => {
    const calls = fakeServer();
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    // The order, proved: the address bar as it was when the exchange was sent
    // already had no code, so it was scrubbed before the exchange, not after.
    expect(calls[0].url).toMatch(/\/tokens\/exchange$/);
    expect(calls[0].at).not.toContain('xc_secret');
    expect(calls[0].body.code).toBe('xc_secret');
    expect(window.location.search).toBe('?n=nt_1&a=check_in&w=win_1');
    await flush();
    expect(host.querySelector('[role="note"]')?.textContent).toMatch(/reviewed by a person/);
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_1');
    await flush();
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.example/v1/address/tokens/exchange',
      'https://api.example/v1/address/windows/win_1/consents',
      'https://api.example/v1/address/windows/win_1/check-ins/init-session',
      'https://api.example/v1/address/windows/win_1/check-ins',
    ]);
    expect(calls[1].body).toMatchObject({ purpose: 'address.check_in', action: 'granted', screen_id: 'web/check-in/explain' });
    expect(calls[0].body.code).toBe('xc_secret');
    expect(String(calls[0].body.binding)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(Object.keys(calls[3].body).sort()).toEqual(['burst', 'session_id']);
    expect(calls[3].body.session_id).toBe('sess_1');
    expect(Object.keys(calls[3].body.burst as object).sort()).toEqual(['burst_id', 'readings']);
    for (const c of calls.slice(1)) expect(c.headers.authorization).toBe(`Bearer ${TOKEN}`);
    // SDK-44: counted by the server, but the person is told it is received and reviewed.
    expect(host.textContent).toMatch(/Check-in received/);
    expect(host.textContent).not.toMatch(/passed|verified|confirmed/i);
    // Nowhere but memory.
    expect(window.location.href).not.toContain(TOKEN);
    const stored = [...Array(window.localStorage.length).keys()].map((i) => window.localStorage.getItem(window.localStorage.key(i)!))
      .concat([...Array(window.sessionStorage.length).keys()].map((i) => window.sessionStorage.getItem(window.sessionStorage.key(i)!)));
    expect(stored.join('')).not.toContain(TOKEN);
    expect(document.cookie).not.toContain(TOKEN);
    await click('Done');
    // Only the wording key and whether it was received: never the raw result.
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'check_in.counted' });
    expect(Object.keys(onResult.mock.calls[0][0]).sort()).toEqual(['messageKey', 'received']);
  });

  it('says the link has expired when the code is refused', async () => {
    fakeServer({ '/tokens/exchange': new Response(JSON.stringify({ error: 'gone', code: 'code_invalid' }), { status: 410 }) });
    const onError = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={onError} />); });
    await flush();
    expect(host.textContent).toMatch(/expired or was already used/);
    expect(document.activeElement?.tagName).toBe('H1');
    await click('Done');
    expect(onError.mock.calls[0][0]).toMatchObject({ code: 'token_invalid' });
  });

  it('opens nothing for a claim prompt that does not say what it wants: the person picks (Phases 4 and 5)', async () => {
    const calls = fakeServer({ '/tokens/exchange': new Response(JSON.stringify({ token: 'adt_x', token_type: 'address', claim_id: 'cl_1' }), { status: 200 }) });
    window.history.replaceState(null, '', '/check-in?c=cl_1&code=xc_2');
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(calls.map((c) => c.url)).toEqual(['https://api.example/v1/address/tokens/exchange']);
    expect(host.textContent).toMatch(/What were you asked to do/);
  });

  it('refuses a window token without a window', async () => {
    fakeServer({ '/tokens/exchange': new Response(JSON.stringify({ token: 'obs_x', token_type: 'observation' }), { status: 200 }) });
    window.history.replaceState(null, '', '/check-in?code=xc_2');
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/not for a check-in/);
  });

  it('does not ask the server anything for a link without a code', async () => {
    const calls = fakeServer();
    window.history.replaceState(null, '', '/check-in?w=win_1');
    await act(async () => { root.render(<CheckInApp options={{}} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(calls).toEqual([]);
    expect(host.textContent).toMatch(/expired or was already used/);
  });

  it('resolves a turned-away check-in as not received, with the wording key only', async () => {
    fakeServer({ '/check-ins': new Response(JSON.stringify({ result: 'not_at_place', message_key: 'check_in.not_at_place' }), { status: 200 }) });
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_1');
    await flush();
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: false, messageKey: 'check_in.not_at_place' });
  });

  it('runs the selfie in the environment the init-session names (a sandbox link stays in sandbox)', async () => {
    engineEnv.length = 0;
    fakeServer({ '/check-ins/init-session': new Response(JSON.stringify({ session_id: 'sess_1', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null, environment: 'sandbox' }), { status: 200 }) });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    expect(engineEnv.length).toBeGreaterThan(0);
    expect(new Set(engineEnv)).toEqual(new Set(['sandbox']));
  });

  it('AddressCheck.open takes the code out of the address bar before it mounts anything', async () => {
    fakeServer();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const p = AddressCheck.open({ apiBaseUrl: 'https://api.example', container });
    // Synchronously: nothing rendered, nothing painted, and the code is gone.
    expect(container.childElementCount).toBe(0);
    expect(window.location.href).not.toContain('xc_secret');
    p.catch(() => {});
    await flush();
    container.remove();
  });

  it('takes the code out when the link given is the page\'s own address', async () => {
    fakeServer();
    const here = window.location.href;
    expect(here).toContain('xc_secret');
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: here }} onResult={() => {}} onError={() => {}} />); });
    expect(window.location.href).not.toContain('xc_secret');
  });

  it('leaves the address bar alone when the link given is another one', async () => {
    const calls = fakeServer();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/p#w=win_1&code=xc_other' }} onResult={() => {}} onError={() => {}} />); });
    expect(window.location.href).toContain('xc_secret');
    expect(calls[0].body.code).toBe('xc_other');
  });

  it('is reachable as AddressCheck.open', () => {
    expect(typeof AddressCheck.open).toBe('function');
  });
});
