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

import { txt, type FlowCopy } from './copy';
import type { CaptureRung } from './types';

/** Capability string that tells the server this client renders `location`. */
export const LOCATION_CAPABILITY = 'location_v1';

/** Longest the web samples for a fix, whatever the step asks for. */
export const LOCATION_MAX_SAMPLE_MS = 10_000;

export interface PositionFix {
  lat: number;
  lng: number;
  /** Horizontal accuracy in metres, when the browser reported a finite one. */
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
  | 'insecure';

/** The bits of the browser the capture needs (injectable for tests). */
export interface LocationEnv {
  /** `navigator.geolocation`, or null when the browser has none. */
  geolocation: Pick<Geolocation, 'watchPosition' | 'clearWatch'> | null;
  /** `window.isSecureContext`. Undefined (very old browsers) is treated as secure. */
  secureContext?: boolean;
  /** `navigator.permissions`, where the browser has it. */
  permissions?: { query(descriptor: { name: 'geolocation' }): Promise<{ state: string }> } | null;
}

/** Read the capture's environment from the browser globals. Safe without a DOM. */
export function readLocationEnv(): LocationEnv {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  return {
    geolocation: nav?.geolocation ?? null,
    secureContext: typeof window === 'undefined' ? undefined : window.isSecureContext,
    permissions: (nav?.permissions as LocationEnv['permissions']) ?? null,
  };
}

/**
 * The state the screen opens in. An insecure page and a browser without
 * geolocation cannot ask at all, so they skip the explanation and say why.
 * The insecure check comes first: some browsers keep `navigator.geolocation`
 * on an http page and only fail when it is called.
 */
export function initialLocationState(env: Pick<LocationEnv, 'geolocation' | 'secureContext'>): LocationState {
  if (env.secureContext === false) return 'insecure';
  if (!env.geolocation) return 'unsupported';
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
 */
export function buildLocationInputs(input: {
  fix: PositionFix | null;
  descriptors: Record<string, string | number | boolean>;
  requestedRung?: CaptureRung;
}): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = { ...input.descriptors };

  if (input.fix && isUsableFix(input.fix.lat, input.fix.lng)) {
    out.latitude = input.fix.lat;
    out.longitude = input.fix.lng;
    if (input.fix.accuracyM !== undefined && Number.isFinite(input.fix.accuracyM)) {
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
 * Take the best fix from `watchPosition` inside the sampling window.
 *
 * The window is measured from the call, so a slow answer to the browser's
 * permission prompt shortens the sampling that follows and never extends the
 * whole. It ends early when the accuracy target is reached. With no reading
 * at all the browser's own timeout (which does not count time spent on the
 * prompt) ends it. An error after a usable fix keeps the fix: a reading in
 * hand is worth more than the reason the next one failed.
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
  const startedAt = Date.now();
  let best: PositionFix | null = null;
  let done = false;
  // Held in an object because the callbacks close over it before it is set.
  const watch: { id?: number } = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolve: (r: SampleResult) => void = () => {};

  const stop = () => {
    done = true;
    if (timer !== undefined) clearTimeout(timer);
    if (watch.id !== undefined) geolocation.clearWatch(watch.id);
  };
  const settle = (fallback: 'denied' | 'timeout' | 'unavailable') => {
    if (done) return;
    stop();
    resolve(best ? { state: 'ready', fix: best } : { state: fallback, fix: null });
  };

  const promise = new Promise<SampleResult>((res) => { resolve = res; });

  const watchId = geolocation.watchPosition(
    (pos) => {
      if (done) return;
      const { latitude, longitude, accuracy } = pos.coords;
      if (isUsableFix(latitude, longitude)) {
        const fix: PositionFix = { lat: latitude, lng: longitude, accuracyM: Number.isFinite(accuracy) ? accuracy : undefined };
        if (isBetterFix(fix, best)) {
          best = fix;
          onProgress?.(fix);
        }
        if (target !== undefined && best?.accuracyM !== undefined && best.accuracyM <= target) {
          settle('unavailable');
          return;
        }
      }
      // Readings are arriving, so the browser's timeout will not fire again:
      // bound the rest of the window ourselves. A device that only ever
      // reports unusable positions ends here as `unavailable`.
      if (timer === undefined) {
        timer = setTimeout(() => settle('unavailable'), Math.max(0, windowMs - (Date.now() - startedAt)));
      }
    },
    (err) => settle(stateForGeolocationError(err.code)),
    geolocationOptions(opts.maxWaitMs),
  );
  // A geolocation that answered synchronously settled before the id existed.
  if (done) geolocation.clearWatch(watchId);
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
      return accuracyM !== undefined && Number.isFinite(accuracyM)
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
    default:
      return { text: '', tone: 'muted' };
  }
}

/** Whether "Try again" makes sense: only where asking again can change the answer. */
export function canRetryLocation(state: LocationState): boolean {
  return state === 'denied' || state === 'timeout' || state === 'unavailable';
}
