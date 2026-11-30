/**
 * address-token.ts: a check-in opened from a prompt's link (spec 16.9, API-11,
 * API-20, 17), outside any Flow run.
 *
 * The operator relays the prompt (`address.capture_prompt_due`) and its deep
 * link, `<deep_link_scheme>://prompt?n=&a=&w=&c=&code=`, on the scheme the
 * organisation set for its app (contract, "Reminder links": there is no
 * shared scheme any more). A web page opened from it carries the same
 * parameters, best in the fragment; the scheme does not matter here. The
 * link holds a one-time exchange code, never a token. This file:
 *
 *   1. reads the code (and the window or claim) from the link, and removes
 *      the code from the address bar and the session history at once, so it
 *      is not left in history, a bookmark or a shared screenshot;
 *   2. swaps it at `POST /v1/address/tokens/exchange` (`{code, binding}`,
 *      the binding a random id for this page) for a token. Web never sends
 *      `scheme`: only a native app, which knows the scheme a link arrived on,
 *      does;
 *   3. uses that token as a Bearer for the window's check-in routes
 *      (haa-phase1-contract.md, "Out of a run").
 *
 * The token lives in memory for the page's life and nowhere else: never in a
 * URL, never in localStorage, sessionStorage, IndexedDB or a cookie. A reload
 * needs a fresh link. That is the point.
 */

import { SDK_CAPABILITIES } from '../capture/step-up-round';
import { resolveClientContext } from '../client-context';
import { apiOrigin } from '../utils/api-base';
import { readError, type InitSessionResponse } from './client';
import { FlowError, type SubjectAddress } from './types';
import type { WireBurst } from './check-in';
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

// The last link taken from the page, kept for one repeat read: React's
// Strict Mode renders twice on mount, and the second read would otherwise
// see the address bar already scrubbed.
let lastTaken: { scrubbedHref: string; link: PromptLink } | null = null;

/**
 * Read the prompt link and, when it is the page's own address (no `link`
 * given, or `link` equal to the address bar), take the code out of the
 * address bar at once. Synchronous, so a caller can do it before anything
 * is painted.
 */
export function takePromptLink(
  link: string | undefined,
  win: Pick<Window, 'location' | 'history'> | undefined = typeof window === 'undefined' ? undefined : window,
): PromptLink {
  const href = win?.location.href;
  const fromPage = link === undefined || (href !== undefined && link === href);
  if (fromPage && href !== undefined && lastTaken && lastTaken.scrubbedHref === href && !parsePromptLink(href).code) {
    const again = lastTaken.link;
    lastTaken = null;
    return again;
  }
  const parsed = parsePromptLink(link ?? href ?? '');
  if (fromPage && win) {
    scrubCodeFromLocation(win);
    lastTaken = parsed.code ? { scrubbedHref: win.location.href, link: parsed } : null;
  }
  return parsed;
}

/** What the exchange returns (contract). The token stays in memory. */
export interface AddressToken {
  token: string;
  /** `observation` (obs_..., window prompts) or `address` (adt_..., claim prompts). */
  tokenType: 'observation' | 'address' | string;
  expiresAt: string | null;
  windowId: string | null;
  claimId: string | null;
  /**
   * Whose address this is, short form (contract): shown before anything is
   * asked, without starting a face session. Undefined when the server did
   * not send the field at all (older servers); null when it has none.
   */
  subjectAddress?: SubjectAddress | null;
  /** The operator's display name; undefined when not sent, null when none. */
  operatorName?: string | null;
}

/**
 * A random web session id, the exchange's `binding` for a browser (contract:
 * 8 to 128 safe characters). Made per page and held in memory, like the
 * token: the same page repeating the exchange gets the same token back.
 */
export function newWebBinding(): string {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  const bytes = new Uint8Array(24);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return `web_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** The answer to a check-in (16.3, RE-20). */
export interface CheckInAnswer {
  result: string;
  unit_date?: string | null;
  message_key: string;
  check_in_id?: string;
}

export interface AddressTokenClient {
  exchange(code: string, binding: string): Promise<AddressToken>;
  /** The face session for a check-in's selfie, under the address token. */
  initCheckInSession(token: AddressToken): Promise<InitSessionResponse>;
  submitCheckIn(token: AddressToken, body: { burst: WireBurst; session_id: string | null }): Promise<CheckInAnswer>;
  /** Only with a window: the window's consent route (16.3). */
  recordConsent(token: AddressToken, body: ConsentBody): Promise<void>;
}

/**
 * Where a check-in goes: under its window, with the observation token
 * (contract). A prompt for a claim alone (an address token) has no check-in
 * route in Phase 1.
 */
export function checkInBase(token: Pick<AddressToken, 'windowId'>): string {
  if (token.windowId) return `/v1/address/windows/${encodeURIComponent(token.windowId)}`;
  throw new FlowError('token_invalid', 'The link does not name a check-in window');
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
    exchange: async (code, binding) => {
      const r = await send<{
        token?: string; token_type?: string; expires_at?: string; window_id?: string | null; claim_id?: string | null;
        subject_address?: SubjectAddress | null; operator_name?: string | null;
      }>('/v1/address/tokens/exchange', { code, binding });
      if (!r || typeof r.token !== 'string' || !r.token) throw new FlowError('token_invalid', 'The link could not be opened');
      return {
        token: r.token, tokenType: r.token_type ?? '', expiresAt: r.expires_at ?? null, windowId: r.window_id ?? null, claimId: r.claim_id ?? null,
        ...('subject_address' in r ? { subjectAddress: r.subject_address ?? null } : {}),
        ...('operator_name' in r ? { operatorName: r.operator_name ?? null } : {}),
      };
    },
    // `purpose` is what the route reads; the client context and capabilities
    // are the extra fields the in-run init-session carries, ignored if unknown.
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
