/**
 * location.ts: the contract-critical half of the `location` capture kind.
 *
 * Kept out of the React component on purpose. What goes on the wire is a
 * frozen contract every client implements independently (see
 * docs/sdk-specs/location-capture-contract.md in the watchtower repo), so the
 * payload construction is a pure function with its own tests instead of
 * something buried in a submit handler. The same goes for the mapping from
 * browser conditions to screen states and for the best-fix sampler: all of it
 * is decidable without a DOM.
 *
 * The kind is used for the "here now" burst: one foreground reading the
 * server asks for. Nothing here runs in the background, and the web has no
 * attestation, so `attested` is always false.
 */

import { txt, type FlowCopy } from '../flows/copy';
import type { CaptureRung } from '../flows/types';

/** Capability string that tells the server this client renders `location`. */
export const LOCATION_CAPABILITY = 'location_v1';

/** Longest the web samples for a fix, whatever the step asks for. */
export const LOCATION_MAX_SAMPLE_MS = 10_000;

export interface PositionFix {
  lat: number;
  lng: number;
  /** Horizontal accuracy in metres, when the browser reported a usable one (finite, not negative). */
  accuracyM?: number;
}

/**
 * What the screen is showing.
 *
 *  - `explain`: the pre-permission screen, before the browser prompt.
 *  - `acquiring`: sampling for a fix.
 *  - `ready`: a usable fix is held.
 *  - `denied`: the person (or a browser policy) refused the permission.
 *  - `timeout`: no fix arrived inside the sampling window.
 *  - `unavailable`: the device could not produce a usable position.
 *  - `unsupported`: this browser has no Geolocation API.
 *  - `insecure`: the page is not a secure context, where browsers refuse
 *    geolocation outright.
 *  - `blocked`: the embedding page's permissions policy forbids geolocation
 *    (a cross-origin iframe without `allow="geolocation"`). Asking again
 *    cannot change that, so there is no retry.
 *
 * None of the failure states ends the step: each one still submits, without
 * coordinates.
 */
export type LocationState =
  | 'explain'
  | 'acquiring'
  | 'ready'
  | 'denied'
  | 'timeout'
  | 'unavailable'
  | 'unsupported'
  | 'insecure'
  | 'blocked';

/** The bits of the browser the capture needs (injectable for tests). */
export interface LocationEnv {
  /** `navigator.geolocation`, or null when the browser has none. */
  geolocation: Pick<Geolocation, 'watchPosition' | 'clearWatch'> | null;
  /** `window.isSecureContext`. Undefined (very old browsers) is treated as secure. */
  secureContext?: boolean;
  /** `navigator.permissions`, where the browser has it. */
  permissions?: { query(descriptor: { name: 'geolocation' }): Promise<{ state: string }> } | null;
  /**
   * What the document's permissions policy says about geolocation: false when
   * it forbids it, true when it allows it, undefined when the browser cannot
   * say (no Permissions Policy API).
   */
  policyAllowsGeolocation?: boolean;
}

/**
 * Whether the document's permissions policy allows geolocation, read from
 * `document.permissionsPolicy` or the older `document.featurePolicy`.
 * Undefined means unknown: the browser has neither, or the call failed.
 */
export function geolocationAllowedByPolicy(doc: unknown): boolean | undefined {
  type Policy = { allowsFeature?: (feature: string) => unknown };
  const d = doc as { permissionsPolicy?: Policy; featurePolicy?: Policy } | null | undefined;
  try {
    const policy = d?.permissionsPolicy ?? d?.featurePolicy;
    if (!policy || typeof policy.allowsFeature !== 'function') return undefined;
    const allowed = policy.allowsFeature('geolocation');
    return typeof allowed === 'boolean' ? allowed : undefined;
  } catch {
    return undefined;
  }
}

/** Read the capture's environment from the browser globals. Safe without a DOM. */
export function readLocationEnv(): LocationEnv {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  return {
    geolocation: nav?.geolocation ?? null,
    secureContext: typeof window === 'undefined' ? undefined : window.isSecureContext,
    permissions: (nav?.permissions as LocationEnv['permissions']) ?? null,
    policyAllowsGeolocation: geolocationAllowedByPolicy(typeof document === 'undefined' ? undefined : document),
  };
}

/**
 * The state the screen opens in. An insecure page and a browser without
 * geolocation cannot ask at all, so they skip the explanation and say why.
 * The insecure check comes first: some browsers keep `navigator.geolocation`
 * on an http page and only fail when it is called. A permissions policy that
 * forbids geolocation is the same kind of dead end: the browser would refuse
 * without asking, and a retry could never succeed.
 */
export function initialLocationState(env: Pick<LocationEnv, 'geolocation' | 'secureContext' | 'policyAllowsGeolocation'>): LocationState {
  if (env.secureContext === false) return 'insecure';
  if (!env.geolocation) return 'unsupported';
  if (env.policyAllowsGeolocation === false) return 'blocked';
  return 'explain';
}

/**
 * The permission as the browser already holds it, or undefined when it cannot
 * be read (no Permissions API, or one that does not know `geolocation`).
 * Never throws and never prompts.
 */
export async function queryLocationPermission(env: Pick<LocationEnv, 'permissions'>): Promise<'granted' | 'denied' | 'prompt' | undefined> {
  try {
    const status = await env.permissions?.query({ name: 'geolocation' });
    const state = status?.state;
    return state === 'granted' || state === 'denied' || state === 'prompt' ? state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A fix is usable only if both coordinates are in range and it is not null
 * island.
 *
 * `0, 0` means the device failed and reported zeroes. Submitting it would mint
 * a Place in the Gulf of Guinea inside a registry shared across every
 * customer, and a poisoned Place propagates to every future subject who
 * resolves onto it. The server rejects it too; catching it here saves a
 * pointless round trip and lets the person retry.
 */
export function isUsableFix(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (lat === 0 && lng === 0) return false;
  return true;
}

/** A reported accuracy is usable only when it is a finite, non-negative radius. */
export function isUsableAccuracy(accuracyM: number | undefined | null): accuracyM is number {
  return typeof accuracyM === 'number' && Number.isFinite(accuracyM) && accuracyM >= 0;
}

/**
 * Turn a GeolocationPositionError code into the state the screen shows:
 * 1 (PERMISSION_DENIED) is `denied`, 3 (TIMEOUT) is `timeout`, and anything
 * else, 2 (POSITION_UNAVAILABLE) included, is `unavailable`.
 */
export function stateForGeolocationError(code: number): Extract<LocationState, 'denied' | 'timeout' | 'unavailable'> {
  if (code === 1) return 'denied';
  if (code === 3) return 'timeout';
  return 'unavailable';
}

/**
 * Keys a descriptor field may never use: the wire keys of the reading itself,
 * and the names this file gives the same values internally.
 */
export const RESERVED_LOCATION_KEYS: ReadonlySet<string> = new Set([
  'latitude', 'longitude', 'accuracy_m', 'attested', 'rung', 'frontage_document_id',
  'lat', 'lng', 'accuracyM',
]);

/**
 * Build the exact `inputs` payload for an advance call.
 *
 * Two rules from the contract are enforced here and not trusted to the
 * caller:
 *
 *   No fix means no coordinates at all, and the rung drops to
 *   `spoken_description`. Whatever descriptors were collected still go, and a
 *   step must never fail because a permission was denied.
 *
 *   `attested` is always false. The web platform has no attestation
 *   primitive, and saying so plainly is better than omitting it: the server
 *   then records a weaker evidence class instead of inferring one.
 *
 * A third keeps the wire keys out of reach of the step's configuration: a
 * descriptor field whose key is one of RESERVED_LOCATION_KEYS is dropped, so
 * a field named `latitude` or `attested` can never stand in for a reading.
 * The frontage photo's id has its own argument for the same reason, and goes
 * with or without a fix.
 */
export function buildLocationInputs(input: {
  fix: PositionFix | null;
  descriptors: Record<string, string | number | boolean>;
  requestedRung?: CaptureRung;
  /** Id the document endpoint returned for the frontage photo, when one was added. */
  frontageDocumentId?: string | null;
}): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input.descriptors)) {
    if (!RESERVED_LOCATION_KEYS.has(key)) out[key] = value;
  }

  const frontageId = typeof input.frontageDocumentId === 'string' ? input.frontageDocumentId.trim() : '';
  if (frontageId) out.frontage_document_id = frontageId;

  if (input.fix && isUsableFix(input.fix.lat, input.fix.lng)) {
    out.latitude = input.fix.lat;
    out.longitude = input.fix.lng;
    if (isUsableAccuracy(input.fix.accuracyM)) {
      out.accuracy_m = Math.round(input.fix.accuracyM);
    }
    out.attested = false;
    out.rung = input.requestedRung ?? 'at_the_door';
    return out;
  }

  out.rung = 'spoken_description';
  return out;
}

/**
 * How long to sample for: the step's `locationMaxWaitMs`, never longer than
 * LOCATION_MAX_SAMPLE_MS. A missing or nonsensical value gets the full window.
 */
export function samplingWindowMs(maxWaitMs?: number): number {
  if (maxWaitMs === undefined || !Number.isFinite(maxWaitMs) || maxWaitMs <= 0) return LOCATION_MAX_SAMPLE_MS;
  return Math.min(maxWaitMs, LOCATION_MAX_SAMPLE_MS);
}

/**
 * Geolocation options for a capture: high accuracy, never a cached fix.
 *
 * `locationAccuracyTargetM` is deliberately NOT translated into a hard gate.
 * It is advisory: sampling stops early once it is reached, and otherwise the
 * best fix inside the window is reported with the accuracy actually achieved.
 * Treating it as a requirement would hang in exactly the places this exists
 * for, where positioning error from wireless and cell sources routinely runs
 * 20 to 50 m.
 */
export function geolocationOptions(maxWaitMs?: number): PositionOptions {
  return {
    enableHighAccuracy: true,
    timeout: samplingWindowMs(maxWaitMs),
    maximumAge: 0,
  };
}

/** A fix with a reported accuracy beats one without; otherwise the tighter wins. */
export function isBetterFix(candidate: PositionFix, best: PositionFix | null): boolean {
  if (!best) return true;
  if (candidate.accuracyM === undefined) return false;
  if (best.accuracyM === undefined) return true;
  return candidate.accuracyM < best.accuracyM;
}

export type SampleResult =
  | { state: 'ready'; fix: PositionFix }
  | { state: 'denied' | 'timeout' | 'unavailable'; fix: null };

/**
 * How long to wait for the browser to say anything at all after the call.
 * Its own `timeout` option does not count time spent on the permission
 * prompt, and some browsers (Firefox on desktop) never call back when the
 * prompt is dismissed or left unanswered.
 */
export const LOCATION_PROMPT_WATCHDOG_MS = 45_000;

/**
 * Take the best fix from `watchPosition` inside the sampling window.
 *
 * The window opens at the first position callback, so time spent on the
 * browser's permission prompt never eats into the sampling that follows.
 * Sampling then runs until the accuracy target is reached or the window
 * closes, however many readings arrive, and the best fix goes with the
 * accuracy actually achieved. An error after a usable fix keeps the fix: a
 * reading in hand is worth more than the reason the next one failed.
 *
 * Before the first callback two things can end it. The browser's own timeout
 * reports that no position arrived once it started looking. And if nothing
 * is heard at all for LOCATION_PROMPT_WATCHDOG_MS (a prompt dismissed or left
 * unanswered), a watchdog settles as `timeout`, so the caller can offer a
 * retry. A `watchPosition` that throws settles as `unavailable`.
 *
 * `onProgress` fires each time the best fix improves, so the caller can submit
 * the best so far if the person continues before sampling ends. `cancel`
 * stops the watch; the promise then never settles.
 */
export function sampleBestFix(
  geolocation: Pick<Geolocation, 'watchPosition' | 'clearWatch'>,
  opts: { maxWaitMs?: number; accuracyTargetM?: number } = {},
  onProgress?: (fix: PositionFix) => void,
): { promise: Promise<SampleResult>; cancel: () => void } {
  const windowMs = samplingWindowMs(opts.maxWaitMs);
  const target = opts.accuracyTargetM;
  let best: PositionFix | null = null;
  let done = false;
  // Held in an object because the callbacks close over it before it is set.
  const watch: { id?: number } = {};
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let resolve: (r: SampleResult) => void = () => {};

  const clearWatch = (id: number) => {
    try { geolocation.clearWatch(id); } catch { /* nothing left to stop */ }
  };
  const stop = () => {
    done = true;
    if (windowTimer !== undefined) clearTimeout(windowTimer);
    if (watchdog !== undefined) clearTimeout(watchdog);
    if (watch.id !== undefined) clearWatch(watch.id);
  };
  const settle = (fallback: 'denied' | 'timeout' | 'unavailable') => {
    if (done) return;
    stop();
    resolve(best ? { state: 'ready', fix: best } : { state: fallback, fix: null });
  };

  const promise = new Promise<SampleResult>((res) => { resolve = res; });

  // Armed before the call, so a browser that answers synchronously clears it.
  watchdog = setTimeout(() => settle('timeout'), LOCATION_PROMPT_WATCHDOG_MS);

  let watchId: number;
  try {
    watchId = geolocation.watchPosition(
      (pos) => {
        if (done) return;
        // The browser is talking: the prompt was answered.
        if (watchdog !== undefined) { clearTimeout(watchdog); watchdog = undefined; }
        // The window opens here, at the first reading, and not at the call.
        // A device that only ever reports unusable positions ends it as
        // `unavailable`.
        if (windowTimer === undefined) windowTimer = setTimeout(() => settle('unavailable'), windowMs);
        const { latitude, longitude, accuracy } = pos.coords;
        if (!isUsableFix(latitude, longitude)) return;
        const fix: PositionFix = { lat: latitude, lng: longitude, accuracyM: isUsableAccuracy(accuracy) ? accuracy : undefined };
        if (isBetterFix(fix, best)) {
          best = fix;
          onProgress?.(fix);
        }
        if (target !== undefined && best?.accuracyM !== undefined && best.accuracyM <= target) settle('unavailable');
      },
      (err) => settle(stateForGeolocationError(err.code)),
      geolocationOptions(opts.maxWaitMs),
    );
  } catch {
    // Some embedded browsers throw instead of calling the error callback.
    settle('unavailable');
    return { promise, cancel: () => {} };
  }
  // A geolocation that answered synchronously settled before the id existed.
  if (done) clearWatch(watchId);
  else watch.id = watchId;

  return { promise, cancel: () => { if (!done) stop(); } };
}

/** Status line for each state, read from the white-label copy with built-in defaults. */
export function statusFor(
  state: LocationState,
  accuracyM?: number,
  copy?: FlowCopy['location'],
): { text: string; tone: 'muted' | 'ok' | 'warn' } {
  switch (state) {
    case 'acquiring':
      return { text: txt(copy?.acquiring, 'Finding your location…'), tone: 'muted' };
    case 'ready':
      return isUsableAccuracy(accuracyM)
        ? { text: txt(copy?.foundAccuracy, 'Location found, accurate to about {accuracy} m').replace('{accuracy}', String(Math.round(accuracyM))), tone: 'ok' }
        : { text: txt(copy?.found, 'Location found'), tone: 'ok' };
    case 'denied':
      return { text: txt(copy?.denied, 'Location is turned off for this page. You can still continue without it.'), tone: 'warn' };
    case 'timeout':
      return { text: txt(copy?.timeout, 'Finding your location took too long. You can try again, or still continue without it.'), tone: 'warn' };
    case 'unavailable':
      return { text: txt(copy?.unavailable, 'We could not get your location. You can still continue without it.'), tone: 'warn' };
    case 'unsupported':
      return { text: txt(copy?.unsupported, 'This browser cannot share a location. You can still continue without it.'), tone: 'warn' };
    case 'insecure':
      return { text: txt(copy?.insecure, 'Location only works on a secure (https) page. You can still continue without it.'), tone: 'warn' };
    case 'blocked':
      return { text: txt(copy?.blocked, 'Location is blocked for this page by the site it is shown in. You can still continue without it.'), tone: 'warn' };
    default:
      return { text: '', tone: 'muted' };
  }
}

/** Whether "Try again" makes sense: only where asking again can change the answer. */
export function canRetryLocation(state: LocationState): boolean {
  return state === 'denied' || state === 'timeout' || state === 'unavailable';
}
