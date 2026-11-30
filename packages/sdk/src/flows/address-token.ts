/**
 * address-token.ts: a check-in opened from a prompt's link (spec 16.9, API-11,
 * API-20, 17), outside any Flow run.
 *
 * The operator relays the prompt (`address.capture_prompt_due`) and its deep
 * link, `usesense-address://prompt?n=&a=&w=&c=&code=` (modules/address/
 * notifications/relay.ts in usesense-watchtower). A web page opened from it
 * carries the same parameters. The link holds a one-time exchange code, never
 * a token. This file:
 *
 *   1. reads the code (and the window or claim) from the link, and removes
 *      the code from the address bar and the session history at once, so it
 *      is not left in history, a bookmark or a shared screenshot;
 *   2. swaps it at `POST /v1/address/tokens/exchange` for an address token;
 *   3. uses that token as a Bearer for the check-in's own routes.
 *
 * The token lives in memory for the page's life and nowhere else: never in a
 * URL, never in localStorage, sessionStorage, IndexedDB or a cookie. A reload
 * needs a fresh link. That is the point.
 */

import { SDK_CAPABILITIES } from '../capture/step-up-round';
import { resolveClientContext } from '../client-context';
import { apiOrigin } from '../utils/api-base';
import { readError, type InitSessionResponse } from './client';
import { FlowError } from './types';
import type { CheckInBurst } from './check-in';
import type { ConsentBody } from './address-client';

/** The parameters of a prompt link. */
export interface PromptLink {
  /** The one-time exchange code (API-20). */
  code: string | null;
  /** The notification id. */
  notificationId: string | null;
  /** The action the prompt asked for, e.g. `check_in`. */
  action: string | null;
  windowId: string | null;
  claimId: string | null;
}

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const clean = (v: string | null): string | null => (v && ID.test(v) ? v : null);

/** Read a prompt link: query parameters, or the same in the fragment. */
export function parsePromptLink(href: string): PromptLink {
  let url: URL;
  try { url = new URL(href); } catch { return { code: null, notificationId: null, action: null, windowId: null, claimId: null }; }
  const q = url.searchParams;
  const h = new URLSearchParams(url.hash.replace(/^#/, ''));
  const get = (k: string) => q.get(k) ?? h.get(k);
  return { code: clean(get('code')), notificationId: clean(get('n')), action: clean(get('a')), windowId: clean(get('w')), claimId: clean(get('c')) };
}

/** The link with the exchange code taken out, from the query and the fragment. */
export function withoutCode(href: string): string {
  let url: URL;
  try { url = new URL(href); } catch { return href; }
  url.searchParams.delete('code');
  if (url.hash) {
    const h = new URLSearchParams(url.hash.replace(/^#/, ''));
    if (h.has('code')) {
      h.delete('code');
      const rest = h.toString();
      url.hash = rest ? `#${rest}` : '';
    }
  }
  return url.toString();
}

/**
 * Take the code out of the address bar, replacing the history entry so Back
 * does not bring it back either. Safe without a window.
 */
export function scrubCodeFromLocation(win: Pick<Window, 'location' | 'history'> | undefined = typeof window === 'undefined' ? undefined : window): void {
  if (!win) return;
  try {
    const next = withoutCode(win.location.href);
    if (next !== win.location.href) win.history.replaceState(win.history.state, '', next);
  } catch { /* a sandboxed frame may refuse; the code is single use anyway */ }
}

/** What the exchange returns. The token stays in memory. */
export interface AddressToken {
  token: string;
  expiresAt: string | null;
  windowId: string | null;
  claimId: string | null;
}

/** The answer to a check-in (16.3, RE-20). */
export interface CheckInAnswer {
  result: string;
  unit_date?: string | null;
  message_key: string;
  check_in_id?: string;
}

export interface AddressTokenClient {
  exchange(code: string): Promise<AddressToken>;
  /** The face session for a check-in's selfie, under the address token. */
  initCheckInSession(token: AddressToken): Promise<InitSessionResponse>;
  submitCheckIn(token: AddressToken, body: { burst: CheckInBurst; session_id: string | null }): Promise<CheckInAnswer>;
  /** Only with a window: the window's consent route (16.3). */
  recordConsent(token: AddressToken, body: ConsentBody): Promise<void>;
}

/**
 * Where a check-in goes: under its window (16.3) when there is one, under its
 * claim (16.9) otherwise.
 */
export function checkInBase(token: Pick<AddressToken, 'windowId' | 'claimId'>): string {
  if (token.windowId) return `/v1/address/windows/${encodeURIComponent(token.windowId)}`;
  if (token.claimId) return `/v1/address/claims/${encodeURIComponent(token.claimId)}`;
  throw new FlowError('token_invalid', 'The link does not name a window or a claim');
}

export function createAddressTokenClient(opts: { apiBaseUrl?: string; fetcher?: typeof fetch }): AddressTokenClient {
  const f = opts.fetcher ?? fetch.bind(globalThis);
  const origin = apiOrigin(opts.apiBaseUrl);
  async function send<T>(path: string, body: unknown, token?: string, noContent = false): Promise<T> {
    let res: Response;
    try {
      res = await f(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        // The token is a header the page set; nothing for the browser to store.
        credentials: 'omit',
      });
    } catch (e) {
      throw new FlowError('network_unavailable', e instanceof Error ? e.message : 'Network unavailable');
    }
    if (!res.ok) {
      const err = await readError(res);
      // API-20: a used, revoked or expired code is 410 code_invalid.
      if (res.status === 410 || err.serverCode === 'code_invalid') throw new FlowError('token_invalid', err.message, err.serverCode || 'code_invalid');
      throw err;
    }
    return (noContent || res.status === 204 ? undefined : await res.json()) as T;
  }
  return {
    exchange: async (code) => {
      const r = await send<{ token?: string; expires_at?: string; window_id?: string | null; claim_id?: string | null }>('/v1/address/tokens/exchange', { code });
      if (!r || typeof r.token !== 'string' || !r.token) throw new FlowError('token_invalid', 'The link could not be opened');
      return { token: r.token, expiresAt: r.expires_at ?? null, windowId: r.window_id ?? null, claimId: r.claim_id ?? null };
    },
    initCheckInSession: (t) => send<InitSessionResponse>(`${checkInBase(t)}/check-ins/init-session`, {
      purpose: 'check_in', client_context: resolveClientContext(undefined), capabilities: SDK_CAPABILITIES,
    }, t.token),
    submitCheckIn: (t, body) => send<CheckInAnswer>(`${checkInBase(t)}/check-ins`, body, t.token),
    recordConsent: async (t, body) => {
      if (!t.windowId) return;
      await send<void>(`/v1/address/windows/${encodeURIComponent(t.windowId)}/consents`, body, t.token, true);
    },
  };
}
