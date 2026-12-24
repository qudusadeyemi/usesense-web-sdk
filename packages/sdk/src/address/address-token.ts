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
import { readError, readTransportError, type InitSessionResponse, type UploadRequestOptions } from '../flows/client';
import { REQUEST_TIMEOUT_MS, UPLOAD_LIMITS, isAbortError, sendOnce, transportFor, type TransportResponse } from '../upload/transport';
import { FlowError, type SubjectAddress } from '../flows/types';
import type { WireBurst } from './check-in';
import type { AddressProfileResponse, AddressRegionListing, ConsentBody } from './address-client';
import type { DisputeAnswer, DisputeExplanation } from './dispute';
import { CHECK_IN_CAPABILITY } from './capabilities';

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
  /** What a reviewer's request or a dispute asks for (`k=`), when the link says. */
  requestedKind?: string | null;
  /** The request's id (`r=`). */
  requestId?: string | null;
  /** The visit a visit prompt is about (`v=`). */
  visitId?: string | null;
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
  const out: PromptLink = { code: clean(get('code')), notificationId: clean(get('n')), action: clean(get('a')), windowId: clean(get('w')), claimId: clean(get('c')) };
  const k = clean(get('k'));
  const r = clean(get('r'));
  if (k) out.requestedKind = k;
  if (r) out.requestId = r;
  const v = clean(get('v'));
  if (v) out.visitId = v;
  return out;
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
  /** An address token's purpose (`evidence_request`, `dispute`, `monitoring`, `operator`), when the server says. */
  purpose?: string | null;
  /** What was asked, when the server says (contract, "What was asked"). */
  requested?: RequestedStep | null;
}

/** What a reviewer's request or a dispute asks the customer for. */
export interface RequestedStep {
  /** `check_in`, `re_enter_address`, `document`, `agent_visit`, `which_is_right`. */
  kind: string;
  request_id?: string | null;
  /** `open`, `fulfilled`, `lapsed`, `cancelled`, or null when unknown. */
  state?: string | null;
  due_at?: string | null;
  dispute_id?: string | null;
  /** For `agent_visit`: the claim's current visit, when there is one. */
  visit_id?: string | null;
  visit_status?: string | null;
}

/** A visit as the claim's visit routes answer it (contract section 5). */
export interface LinkVisit {
  visit_id: string;
  status: string;
  availability?: { days: string[]; band: string } | null;
  can_change?: boolean;
  attempt?: number;
  booked_at?: string | null;
  closed_reason?: string | null;
}

/** A booking from a link (POST /v1/address/claims/{id}/visits). */
export interface LinkVisitBooking {
  availability: { days: string[]; band: string };
  contact_phone?: string;
  directions?: string;
  consent: { purpose: 'address.agent_visit'; text_version: string; locale: string; screen_id: string };
}

/** The TL-16 answers to "Your bill shows ... Which is right?" (`which_is_right`). */
export type BillHomeAnswer = 'bill_for_another_place' | 'live_at_bill_address' | 'both_mine';

/** A proof of address sent from a link (POST /v1/address/claims/{id}/documents). */
export interface ClaimDocumentUpload {
  file: Blob;
  fileName: string;
  captureMethod: 'camera' | 'upload';
  holderRelation?: string;
  consent: { textVersion: string; locale: string; screenId: string };
}

/** What the claim document route answers: received (201) or failed with a retake allowed (200). */
export interface ClaimDocumentAnswer {
  document_id?: string;
  status: 'received' | 'failed' | string;
  reason?: string;
  request_id?: string | null;
  dispute_id?: string | null;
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

/** An answer to NT-MOVE-CHECK (POST /v1/address/claims/{id}/answers). */
export type MoveCheckAnswer = 'still_here' | 'moved' | 'only_away';

/** What the recapture route answers (haa-phase45-contract.md, "Claim recapture (API-11)"). */
export interface RecaptureAnswer {
  claim_id: string;
  previous_claim_id?: string;
  source?: string;
  replayed?: boolean;
  capture?: { result?: 'saved' | 'review' | 'blocked' | string; reasons?: string[] } | null;
  address_token?: { token: string; expires_at?: string } | null;
  next?: {
    kind: 'window' | 'check_in' | 'done' | string;
    reason?: string | null;
    setup?: { window_id?: string; observation_token?: string; token_expires_at?: string; route?: string } | null;
  } | null;
}

/** The observation setup answer the claim window routes give (Phase 2 contract section 3, plus `purpose`). */
interface WindowSetupAnswer {
  window_id?: string;
  observation_token?: string;
  token_expires_at?: string;
  route?: string;
  purpose?: string;
}

/**
 * The window a claim route opened, as a token the check-in screens use: the
 * observation token for that window, in memory like the address token.
 */
export function windowTokenFrom(setup: WindowSetupAnswer | null | undefined, from: AddressToken): AddressToken | null {
  if (!setup || typeof setup.observation_token !== 'string' || !setup.observation_token || typeof setup.window_id !== 'string' || !setup.window_id) return null;
  return {
    token: setup.observation_token, tokenType: 'observation', expiresAt: setup.token_expires_at ?? null, windowId: setup.window_id, claimId: from.claimId,
    ...(from.subjectAddress !== undefined ? { subjectAddress: from.subjectAddress } : {}),
    ...(from.operatorName !== undefined ? { operatorName: from.operatorName } : {}),
  };
}

/**
 * The claim routes take the address token (API-11). The web announces only
 * what it can complete there: the check-in. Never a device block: a
 * `platform: "web"` is refused, since the web never observes in the
 * background (spec 8.13).
 */
export const CLAIM_WINDOW_BODY = { capabilities: [CHECK_IN_CAPABILITY] } as const;

export interface AddressTokenClient {
  exchange(code: string, binding: string): Promise<AddressToken>;
  /** The face session for a check-in's selfie, under the address token. */
  initCheckInSession(token: AddressToken): Promise<InitSessionResponse>;
  submitCheckIn(token: AddressToken, body: { burst: WireBurst; session_id: string | null }): Promise<CheckInAnswer>;
  /** Only with a window: the window's consent route (16.3). */
  recordConsent(token: AddressToken, body: ConsentBody): Promise<void>;
  /**
   * With an address token: open (or reopen) the claim's check-in window and
   * get its observation token. `refresh` is a monitoring reminder (NT-REFRESH:
   * POST .../windows); `check_in` an evidence request or a dispute
   * (POST .../check-ins).
   */
  openClaimWindow(token: AddressToken, kind: 'refresh' | 'check_in'): Promise<AddressToken>;
  /** NT-MOVE-CHECK's answer. 204. */
  answerMoveCheck(token: AddressToken, answer: MoveCheckAnswer): Promise<void>;
  /** "This is wrong" from a link (POST /v1/address/claims/{id}/disputes). */
  openDispute(token: AddressToken, body: { explanation: DisputeExplanation; statement?: string }): Promise<DisputeAnswer>;
  /** Re-enter the address (POST /v1/address/claims/{id}/recapture), with the address capture's payload. */
  recapture(token: AddressToken, body: Record<string, unknown>): Promise<RecaptureAnswer>;
  /**
   * The country profile and region lists for re-entering the address, read
   * with the address token under the old claim (16.2,
   * GET /v1/address/claims/{id}/profiles/{country} and .../regions).
   */
  profile(token: AddressToken, country: string): Promise<AddressProfileResponse>;
  regions(token: AddressToken, query: { country: string; parent?: string | null; q?: string | null }): Promise<AddressRegionListing>;
  /** A proof of address for a reviewer's request or a dispute (multipart, the original bytes). */
  uploadDocument(token: AddressToken, upload: ClaimDocumentUpload, attempt?: UploadRequestOptions): Promise<ClaimDocumentAnswer>;
  /** The answer to "Which is right?" (POST .../answers, question bill_home). 204. */
  answerBillHome(token: AddressToken, answer: BillHomeAnswer): Promise<void>;
  /** "Change or cancel" on a booked visit, under the address token. */
  changeVisit(token: AddressToken, visitId: string, availability: { days: string[]; band: string }): Promise<LinkVisit>;
  cancelVisit(token: AddressToken, visitId: string): Promise<LinkVisit>;
  /** Book the visit a reviewer or a dispute asked for, with the person's times and consent. One Idempotency-Key per answer. */
  bookVisit(token: AddressToken, body: LinkVisitBooking, idempotencyKey: string): Promise<LinkVisit>;
  /** The claim's current visit (GET .../visits/current); 404 not_found when none. */
  currentVisit(token: AddressToken): Promise<LinkVisit>;
}

/** The claim routes' base, for an address token. */
export function claimBase(token: Pick<AddressToken, 'claimId'>): string {
  if (token.claimId) return `/v1/address/claims/${encodeURIComponent(token.claimId)}`;
  throw new FlowError('token_invalid', 'The link does not name an address');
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
  async function send<T>(path: string, body: unknown, token?: string, noContent = false, method: 'POST' | 'GET' = 'POST', extra: Record<string, string> = {}): Promise<T> {
    let res: Response;
    // A FormData body sets its own multipart content type.
    const form = typeof FormData !== 'undefined' && body instanceof FormData;
    // Every request has a limit: a fetch with none can hang the screen forever.
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS) : undefined;
    try {
      res = await f(`${origin}${path}`, {
        method,
        headers: { ...(method === 'POST' && !form ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
        body: method === 'POST' ? (form ? body as FormData : JSON.stringify(body)) : undefined,
        // The token is a header the page set; nothing for the browser to store.
        credentials: 'omit',
        ...(ctl ? { signal: ctl.signal } : {}),
      });
    } catch (e) {
      throw new FlowError('network_unavailable', ctl?.signal.aborted ? 'The request timed out' : e instanceof Error ? e.message : 'Network unavailable');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (!res.ok) {
      const err = await readError(res);
      // API-20: a used, revoked or expired code is 410 code_invalid.
      if (res.status === 410 || err.serverCode === 'code_invalid') throw new FlowError('token_invalid', err.message, err.serverCode || 'code_invalid');
      throw err;
    }
    return (noContent || res.status === 204 ? undefined : await res.json()) as T;
  }

  // A proof of address: multipart, the original bytes (wire format
  // unchanged), through the upload transport for byte progress, the idle
  // timeout and the queue's signal. The route honours Idempotency-Key.
  async function sendFile<T>(path: string, form: FormData, token: string, o: UploadRequestOptions = {}): Promise<T> {
    let r: TransportResponse;
    try {
      r = await sendOnce(transportFor(opts.fetcher), {
        url: `${origin}${path}`,
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, ...(o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : {}) },
        body: form,
        signal: o.signal,
        onUploadProgress: o.onProgress,
        onBodySent: o.onBodySent,
        credentials: 'omit',
      }, { idleTimeoutMs: UPLOAD_LIMITS.idleTimeoutMs, timeoutMs: o.signal ? undefined : UPLOAD_LIMITS.totalTimeoutMs });
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw new FlowError('network_unavailable', e instanceof Error ? e.message : 'Network unavailable');
    }
    if (r.status < 200 || r.status >= 300) throw readTransportError(r);
    return JSON.parse(r.text) as T;
  }
  return {
    exchange: async (code, binding) => {
      const r = await send<{
        token?: string; token_type?: string; expires_at?: string; window_id?: string | null; claim_id?: string | null;
        subject_address?: SubjectAddress | null; operator_name?: string | null;
        purpose?: string | null; requested?: RequestedStep | null;
      }>('/v1/address/tokens/exchange', { code, binding });
      if (!r || typeof r.token !== 'string' || !r.token) throw new FlowError('token_invalid', 'The link could not be opened');
      return {
        token: r.token, tokenType: r.token_type ?? '', expiresAt: r.expires_at ?? null, windowId: r.window_id ?? null, claimId: r.claim_id ?? null,
        ...('subject_address' in r ? { subjectAddress: r.subject_address ?? null } : {}),
        ...('operator_name' in r ? { operatorName: r.operator_name ?? null } : {}),
        ...('purpose' in r ? { purpose: r.purpose ?? null } : {}),
        ...('requested' in r ? { requested: r.requested && typeof r.requested.kind === 'string' ? r.requested : null } : {}),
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
    openClaimWindow: async (t, kind) => {
      const setup = await send<WindowSetupAnswer>(`${claimBase(t)}/${kind === 'refresh' ? 'windows' : 'check-ins'}`, CLAIM_WINDOW_BODY, t.token);
      const w = windowTokenFrom(setup, t);
      if (!w) throw new FlowError('unknown', 'The check-in could not be opened');
      return w;
    },
    answerMoveCheck: async (t, answer) => {
      await send<void>(`${claimBase(t)}/answers`, { question: 'move_check', answer }, t.token, true);
    },
    openDispute: (t, body) => send<DisputeAnswer>(`${claimBase(t)}/disputes`, body, t.token),
    recapture: (t, body) => send<RecaptureAnswer>(`${claimBase(t)}/recapture`, body, t.token),
    profile: (t, country) => send<AddressProfileResponse>(`${claimBase(t)}/profiles/${encodeURIComponent(country.toUpperCase())}`, undefined, t.token, false, 'GET'),
    regions: (t, { country, parent, q }) => {
      const p = new URLSearchParams({ country: country.toUpperCase() });
      if (parent) p.set('parent', parent);
      if (q) p.set('q', q);
      return send<AddressRegionListing>(`${claimBase(t)}/regions?${p.toString()}`, undefined, t.token, false, 'GET');
    },
    uploadDocument: (t, u, attempt) => {
      const fd = new FormData();
      fd.append('file', u.file, u.fileName);
      fd.append('captureMethod', u.captureMethod);
      if (u.holderRelation) fd.append('holder_relation', u.holderRelation);
      fd.append('consent_purpose', 'address.document');
      fd.append('consent_text_version', u.consent.textVersion);
      fd.append('consent_locale', u.consent.locale);
      fd.append('consent_screen_id', u.consent.screenId);
      return sendFile<ClaimDocumentAnswer>(`${claimBase(t)}/documents`, fd, t.token, attempt);
    },
    answerBillHome: async (t, answer) => {
      await send<void>(`${claimBase(t)}/answers`, { question: 'bill_home', answer }, t.token, true);
    },
    changeVisit: (t, id, availability) => send<LinkVisit>(`${claimBase(t)}/visits/${encodeURIComponent(id)}/availability`, { availability }, t.token),
    cancelVisit: (t, id) => send<LinkVisit>(`${claimBase(t)}/visits/${encodeURIComponent(id)}/cancel`, {}, t.token),
    bookVisit: (t, body, key) => send<LinkVisit>(`${claimBase(t)}/visits`, body, t.token, false, 'POST', { 'idempotency-key': key }),
    currentVisit: (t) => send<LinkVisit>(`${claimBase(t)}/visits/current`, undefined, t.token, false, 'GET'),
  };
}
