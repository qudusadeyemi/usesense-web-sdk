/**
 * Tests for the `location` capture kind (the "here now" reading).
 *
 * These guard a frozen wire contract that every client implements
 * independently, so they assert the exact payload and not "something
 * reasonable". The rule that matters most is that no failure path ends the
 * step: a denied permission still submits and still advances.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildLocationInputs,
  canRetryLocation,
  geolocationAllowedByPolicy,
  geolocationOptions,
  initialLocationState,
  isBetterFix,
  isUsableAccuracy,
  isUsableFix,
  LOCATION_CAPABILITY,
  LOCATION_MAX_SAMPLE_MS,
  LOCATION_PROMPT_WATCHDOG_MS,
  queryLocationPermission,
  RESERVED_LOCATION_KEYS,
  sampleBestFix,
  samplingWindowMs,
  stateForGeolocationError,
  statusFor,
  type LocationState,
} from '../location';
import { FLOW_RUNNER_CAPABILITIES } from '../../flows/device-signals';
import { addressCapabilities } from '../capabilities';
import { mergeCopy } from '../../flows/copy';

const LAGOS = { lat: 6.4281, lng: 3.4219, accuracyM: 24 };
const DESCRIPTORS = { street_name: 'Adeola Odeku Street', locality: 'Victoria Island' };

describe('usable fix', () => {
  it('accepts a normal coordinate', () => {
    expect(isUsableFix(6.4281, 3.4219)).toBe(true);
  });

  it('rejects null island', () => {
    // The device failed and reported zeroes. Submitting it would mint a Place
    // in the Gulf of Guinea inside a registry shared across every customer.
    expect(isUsableFix(0, 0)).toBe(false);
  });

  it('rejects out-of-range coordinates', () => {
    expect(isUsableFix(91, 3)).toBe(false);
    expect(isUsableFix(6, 181)).toBe(false);
  });

  it('rejects NaN, which is what a broken sensor produces', () => {
    expect(isUsableFix(Number.NaN, 3.4219)).toBe(false);
  });
});

describe('submit payload (frozen wire shape)', () => {
  it('sends the coordinate, its accuracy, and the requested rung', () => {
    const out = buildLocationInputs({ fix: LAGOS, descriptors: DESCRIPTORS, requestedRung: 'at_the_door' });
    expect(out).toEqual({
      street_name: 'Adeola Odeku Street',
      locality: 'Victoria Island',
      latitude: 6.4281,
      longitude: 3.4219,
      accuracy_m: 24,
      attested: false,
      rung: 'at_the_door',
    });
  });

  it('sends exactly these keys for a bare here-now reading, and no timestamp', () => {
    const out = buildLocationInputs({ fix: LAGOS, descriptors: {} });
    expect(Object.keys(out).sort()).toEqual(['accuracy_m', 'attested', 'latitude', 'longitude', 'rung']);
  });

  it('sends coordinates as decimal degrees, unrounded', () => {
    const out = buildLocationInputs({ fix: { lat: 6.428123456, lng: 3.421987654, accuracyM: 8 }, descriptors: {} });
    expect(out.latitude).toBe(6.428123456);
    expect(out.longitude).toBe(3.421987654);
  });

  it('always reports attested false, because the web has no attestation', () => {
    // Saying so plainly beats omitting it: the server records a weaker
    // evidence class and does not have to infer one from the platform.
    const out = buildLocationInputs({ fix: LAGOS, descriptors: {}, requestedRung: 'at_the_door' });
    expect(out.attested).toBe(false);
    // Literally false whenever a position goes, whatever else is supplied.
    const loud = buildLocationInputs({ fix: LAGOS, descriptors: { attested: true }, frontageDocumentId: 'doc_1' });
    expect(loud.attested).toStrictEqual(false);
  });

  it('rounds accuracy to whole metres', () => {
    const out = buildLocationInputs({ fix: { ...LAGOS, accuracyM: 23.7419 }, descriptors: {} });
    expect(out.accuracy_m).toBe(24);
  });

  it('omits accuracy when the browser did not report one', () => {
    const out = buildLocationInputs({ fix: { lat: 6.4281, lng: 3.4219 }, descriptors: {} });
    expect('accuracy_m' in out).toBe(false);
  });

  it('defaults the rung when the step did not name one', () => {
    const out = buildLocationInputs({ fix: LAGOS, descriptors: {} });
    expect(out.rung).toBe('at_the_door');
  });

  it('sends the frontage document id only through its own argument', () => {
    const out = buildLocationInputs({ fix: LAGOS, descriptors: DESCRIPTORS, frontageDocumentId: ' doc_1 ' });
    expect(out.frontage_document_id).toBe('doc_1');
    expect(out.rung).toBe('at_the_door');
    // With no photo the key is absent, never empty.
    for (const none of [undefined, null, '', '  ']) {
      expect('frontage_document_id' in buildLocationInputs({ fix: LAGOS, descriptors: {}, frontageDocumentId: none })).toBe(false);
    }
  });

  it('sends the frontage document id with no fix too', () => {
    expect(buildLocationInputs({ fix: null, descriptors: {}, frontageDocumentId: 'doc_1' }))
      .toEqual({ frontage_document_id: 'doc_1', rung: 'spoken_description' });
  });

  it('never lets a descriptor field stand in for a wire key', () => {
    const hostile = {
      latitude: 1, longitude: 2, accuracy_m: 3, attested: true, rung: 'agent_visit',
      frontage_document_id: 'doc_from_a_field', lat: 4, lng: 5, accuracyM: 6,
      landmark: 'behind the market',
    };
    expect([...RESERVED_LOCATION_KEYS].sort()).toEqual(Object.keys(hostile).filter((k) => k !== 'landmark').sort());
    // With a fix: the reading's own values, and nothing from the fields.
    expect(buildLocationInputs({ fix: LAGOS, descriptors: hostile })).toEqual({
      landmark: 'behind the market',
      latitude: 6.4281, longitude: 3.4219, accuracy_m: 24, attested: false, rung: 'at_the_door',
    });
    // Without one: no coordinates at all, and no attested flag.
    expect(buildLocationInputs({ fix: null, descriptors: hostile })).toEqual({
      landmark: 'behind the market', rung: 'spoken_description',
    });
  });
});

describe('no position is not a failure', () => {
  it('submits the descriptors alone, at a lower rung', () => {
    // A denied permission must never end the step.
    const out = buildLocationInputs({ fix: null, descriptors: DESCRIPTORS, requestedRung: 'at_the_door' });
    expect(out).toEqual({
      street_name: 'Adeola Odeku Street',
      locality: 'Victoria Island',
      rung: 'spoken_description',
    });
  });

  it('sends no coordinates at all, never zeroes, and no attested flag', () => {
    const out = buildLocationInputs({ fix: null, descriptors: {} });
    expect(out).toEqual({ rung: 'spoken_description' });
  });

  it('drops the rung even when a usable-looking fix is actually null island', () => {
    const out = buildLocationInputs({ fix: { lat: 0, lng: 0 }, descriptors: {}, requestedRung: 'at_the_door' });
    expect(out.rung).toBe('spoken_description');
    expect('latitude' in out).toBe(false);
  });

  it('never claims a rung higher than it performed', () => {
    const out = buildLocationInputs({ fix: null, descriptors: {}, requestedRung: 'agent_visit' });
    expect(out.rung).toBe('spoken_description');
  });
});

describe('permission and error state mapping', () => {
  it('maps each GeolocationPositionError code to its own state', () => {
    expect(stateForGeolocationError(1)).toBe('denied'); // PERMISSION_DENIED
    expect(stateForGeolocationError(2)).toBe('unavailable'); // POSITION_UNAVAILABLE
    expect(stateForGeolocationError(3)).toBe('timeout'); // TIMEOUT
    expect(stateForGeolocationError(99)).toBe('unavailable');
  });

  const geolocation = { watchPosition: () => 1, clearWatch: () => {} };

  it('opens on the explanation when the browser can ask', () => {
    expect(initialLocationState({ geolocation, secureContext: true })).toBe('explain');
    // Very old browsers do not report isSecureContext: let them try.
    expect(initialLocationState({ geolocation, secureContext: undefined })).toBe('explain');
  });

  it('reports an insecure page before anything else', () => {
    // Some browsers keep navigator.geolocation on http and fail only when called.
    expect(initialLocationState({ geolocation, secureContext: false })).toBe('insecure');
    expect(initialLocationState({ geolocation: null, secureContext: false })).toBe('insecure');
  });

  it('reports a browser with no Geolocation API', () => {
    expect(initialLocationState({ geolocation: null, secureContext: true })).toBe('unsupported');
  });

  it('reports a permissions policy that forbids geolocation, and only a known refusal', () => {
    expect(initialLocationState({ geolocation, secureContext: true, policyAllowsGeolocation: false })).toBe('blocked');
    expect(initialLocationState({ geolocation, secureContext: true, policyAllowsGeolocation: true })).toBe('explain');
    expect(initialLocationState({ geolocation, secureContext: true, policyAllowsGeolocation: undefined })).toBe('explain');
    expect(canRetryLocation('blocked')).toBe(false);
    expect(statusFor('blocked', undefined, { blocked: 'Z' }).text).toBe('Z');
  });

  it('reads the permissions policy where the browser has one, and calls absence unknown', () => {
    const policy = (allowed: unknown) => ({ allowsFeature: (f: string) => (f === 'geolocation' ? allowed : true) });
    expect(geolocationAllowedByPolicy({ permissionsPolicy: policy(false) })).toBe(false);
    expect(geolocationAllowedByPolicy({ permissionsPolicy: policy(true) })).toBe(true);
    // The older name, still the only one in some browsers.
    expect(geolocationAllowedByPolicy({ featurePolicy: policy(false) })).toBe(false);
    expect(geolocationAllowedByPolicy({})).toBeUndefined();
    expect(geolocationAllowedByPolicy(undefined)).toBeUndefined();
    expect(geolocationAllowedByPolicy({ permissionsPolicy: {} })).toBeUndefined();
    expect(geolocationAllowedByPolicy({ permissionsPolicy: policy('yes') })).toBeUndefined();
    expect(geolocationAllowedByPolicy({ permissionsPolicy: { allowsFeature: () => { throw new Error('detached'); } } })).toBeUndefined();
  });

  it('reads the permission the browser already holds, and never throws', async () => {
    const perms = (state: string) => ({ permissions: { query: async () => ({ state }) } });
    expect(await queryLocationPermission(perms('granted'))).toBe('granted');
    expect(await queryLocationPermission(perms('denied'))).toBe('denied');
    expect(await queryLocationPermission(perms('prompt'))).toBe('prompt');
    expect(await queryLocationPermission(perms('something_new'))).toBeUndefined();
    expect(await queryLocationPermission({ permissions: null })).toBeUndefined();
    expect(await queryLocationPermission({ permissions: { query: async () => { throw new TypeError('unknown name'); } } })).toBeUndefined();
  });

  it('offers a retry only where asking again can change the answer', () => {
    const retry: LocationState[] = ['denied', 'timeout', 'unavailable'];
    const all: LocationState[] = ['explain', 'acquiring', 'ready', 'denied', 'timeout', 'unavailable', 'unsupported', 'insecure', 'blocked'];
    for (const s of all) expect(canRetryLocation(s)).toBe(retry.includes(s));
  });
});

describe('status line', () => {
  it('tells the person they can continue in every failure state', () => {
    for (const s of ['denied', 'timeout', 'unavailable', 'unsupported', 'insecure', 'blocked'] as const) {
      const status = statusFor(s);
      expect(status.text).toContain('still continue');
      expect(status.tone).toBe('warn');
    }
  });

  it('gives each failure state its own words', () => {
    const texts = (['denied', 'timeout', 'unavailable', 'unsupported', 'insecure', 'blocked'] as const).map((s) => statusFor(s).text);
    expect(new Set(texts).size).toBe(6);
  });

  it('reports the accuracy it achieved, not the one it wanted', () => {
    expect(statusFor('ready', 137.4).text).toContain('137 m');
    expect(statusFor('ready').text).toBe('Location found');
  });

  it('says nothing before the person has been asked', () => {
    expect(statusFor('explain').text).toBe('');
  });

  it('takes every string from the white-label copy', () => {
    const copy = {
      acquiring: 'A', found: 'B', foundAccuracy: 'C {accuracy}', denied: 'D', timeout: 'E',
      unavailable: 'F', unsupported: 'G', insecure: 'H',
    };
    expect(statusFor('acquiring', undefined, copy).text).toBe('A');
    expect(statusFor('ready', undefined, copy).text).toBe('B');
    expect(statusFor('ready', 12, copy).text).toBe('C 12');
    expect(statusFor('denied', undefined, copy).text).toBe('D');
    expect(statusFor('timeout', undefined, copy).text).toBe('E');
    expect(statusFor('unavailable', undefined, copy).text).toBe('F');
    expect(statusFor('unsupported', undefined, copy).text).toBe('G');
    expect(statusFor('insecure', undefined, copy).text).toBe('H');
    // A blank override keeps the default.
    expect(statusFor('denied', undefined, { denied: '  ' }).text).toContain('still continue');
  });

  it('merges location copy code over dashboard, like every other group', () => {
    const merged = mergeCopy({ location: { title: 'Code title' } }, { location: { title: 'Dash title', denied: 'Dash denied' } });
    expect(merged?.location).toEqual({ title: 'Code title', denied: 'Dash denied' });
  });
});

describe('geolocation options', () => {
  it('asks for high accuracy and never a cached fix', () => {
    const o = geolocationOptions();
    expect(o.enableHighAccuracy).toBe(true);
    expect(o.maximumAge).toBe(0);
  });

  it('honours a shorter step timeout and never samples past ten seconds', () => {
    expect(LOCATION_MAX_SAMPLE_MS).toBe(10_000);
    expect(samplingWindowMs()).toBe(10_000);
    expect(samplingWindowMs(4_000)).toBe(4_000);
    expect(samplingWindowMs(20_000)).toBe(10_000);
    expect(samplingWindowMs(0)).toBe(10_000);
    expect(samplingWindowMs(Number.NaN)).toBe(10_000);
    expect(geolocationOptions(45_000).timeout).toBe(10_000);
    expect(geolocationOptions(4_000).timeout).toBe(4_000);
  });

  it('does not turn the accuracy target into a hard gate', () => {
    const o = geolocationOptions() as PositionOptions & { accuracyTarget?: number };
    expect(o.accuracyTarget).toBeUndefined();
  });
});

describe('capability', () => {
  it('declares location_v1 with the address capabilities, never with the core runner\'s', () => {
    expect(LOCATION_CAPABILITY).toBe('location_v1');
    expect(FLOW_RUNNER_CAPABILITIES).toEqual(['device_signals_v1']);
    expect(addressCapabilities({ hasGetUserMedia: false })).toContain('location_v1');
  });
});

/** A controllable stand-in for navigator.geolocation. */
function fakeGeolocation() {
  let success: PositionCallback | null = null;
  let failure: PositionErrorCallback | null = null;
  let options: PositionOptions | undefined;
  const cleared: number[] = [];
  return {
    geo: {
      watchPosition(s: PositionCallback, f?: PositionErrorCallback | null, o?: PositionOptions) {
        success = s; failure = f ?? null; options = o;
        return 7;
      },
      clearWatch(id: number) { cleared.push(id); },
    },
    fix(latitude: number, longitude: number, accuracy: number) {
      success?.({ coords: { latitude, longitude, accuracy }, timestamp: Date.now() } as GeolocationPosition);
    },
    fail(code: number) {
      failure?.({ code, message: '' } as GeolocationPositionError);
    },
    get options() { return options; },
    cleared,
  };
}

describe('best-fix sampling over watchPosition', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps the tightest fix seen inside the window, then stops the watch', async () => {
    const g = fakeGeolocation();
    const progress: number[] = [];
    const s = sampleBestFix(g.geo, {}, (f) => progress.push(f.accuracyM ?? -1));
    expect(g.options).toEqual({ enableHighAccuracy: true, maximumAge: 0, timeout: 10_000 });
    g.fix(6.4281, 3.4219, 180);
    vi.advanceTimersByTime(3_000);
    g.fix(6.4282, 3.4218, 24);
    vi.advanceTimersByTime(3_000);
    g.fix(6.4290, 3.4200, 60); // worse: ignored
    expect(g.cleared).toEqual([]);
    vi.advanceTimersByTime(4_000);
    await expect(s.promise).resolves.toEqual({ state: 'ready', fix: { lat: 6.4282, lng: 3.4218, accuracyM: 24 } });
    expect(progress).toEqual([180, 24]);
    expect(g.cleared).toEqual([7]);
  });

  it('stops early once the advisory accuracy target is reached', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo, { accuracyTargetM: 150 });
    g.fix(6.4281, 3.4219, 400);
    expect(g.cleared).toEqual([]);
    g.fix(6.4281, 3.4219, 90);
    await expect(s.promise).resolves.toMatchObject({ state: 'ready', fix: { accuracyM: 90 } });
    expect(g.cleared).toEqual([7]);
  });

  it('never fails for missing the target: the best fix goes with its real accuracy', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo, { accuracyTargetM: 20 });
    g.fix(6.4281, 3.4219, 400);
    vi.advanceTimersByTime(10_000);
    await expect(s.promise).resolves.toMatchObject({ state: 'ready', fix: { accuracyM: 400 } });
  });

  it('opens the window at the first reading, so time on the permission prompt costs nothing', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo, { maxWaitMs: 5_000 });
    vi.advanceTimersByTime(4_000); // the person reading the browser prompt
    g.fix(6.4281, 3.4219, 400); // the first, coarsest reading
    vi.advanceTimersByTime(4_000);
    expect(g.cleared).toEqual([]); // 8 s after the call, still sampling
    g.fix(6.4281, 3.4219, 30);
    vi.advanceTimersByTime(999);
    expect(g.cleared).toEqual([]);
    vi.advanceTimersByTime(1);
    await expect(s.promise).resolves.toMatchObject({ state: 'ready', fix: { accuracyM: 30 } });
    expect(g.cleared).toEqual([7]);
  });

  it('keeps sampling past any number of readings while the target is unmet and time remains', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo, { accuracyTargetM: 20 });
    for (let i = 0; i < 40; i++) {
      g.fix(6.4281, 3.4219, 400 - i);
      vi.advanceTimersByTime(200);
    }
    expect(g.cleared).toEqual([]); // 8 s in, 40 readings, target unmet
    g.fix(6.4281, 3.4219, 18);
    await expect(s.promise).resolves.toMatchObject({ state: 'ready', fix: { accuracyM: 18 } });
  });

  it('settles as a timeout when the browser never calls back (a prompt left unanswered)', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    let settled = false;
    void s.promise.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(LOCATION_PROMPT_WATCHDOG_MS - 1);
    expect(settled).toBe(false);
    expect(g.cleared).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(s.promise).resolves.toEqual({ state: 'timeout', fix: null });
    expect(g.cleared).toEqual([7]);
    expect(canRetryLocation('timeout')).toBe(true);
  });

  it('the watchdog stands down once the browser has answered', async () => {
    expect(LOCATION_PROMPT_WATCHDOG_MS).toBe(45_000);
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    vi.advanceTimersByTime(44_000);
    g.fix(6.4281, 3.4219, 60);
    vi.advanceTimersByTime(9_999); // past the watchdog, inside the window
    expect(g.cleared).toEqual([]);
    vi.advanceTimersByTime(1);
    await expect(s.promise).resolves.toMatchObject({ state: 'ready', fix: { accuracyM: 60 } });
  });

  it('settles as unavailable when watchPosition throws', async () => {
    const cleared: number[] = [];
    const geo = {
      watchPosition(): number { throw new Error('blocked by the embedder'); },
      clearWatch(id: number) { cleared.push(id); },
    };
    const s = sampleBestFix(geo);
    await expect(s.promise).resolves.toEqual({ state: 'unavailable', fix: null });
    expect(cleared).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    s.cancel();
  });

  it('does not let a throwing clearWatch escape', async () => {
    const geo = {
      watchPosition(_s: PositionCallback, f?: PositionErrorCallback | null) {
        setTimeout(() => f?.({ code: 2, message: '' } as GeolocationPositionError), 10);
        return 4;
      },
      clearWatch(): void { throw new Error('gone'); },
    };
    const s = sampleBestFix(geo);
    vi.advanceTimersByTime(10);
    await expect(s.promise).resolves.toEqual({ state: 'unavailable', fix: null });
  });

  it('treats a negative accuracy as no accuracy at all', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo, { accuracyTargetM: 100 });
    g.fix(6.4281, 3.4219, -1); // would "meet" any target if it were believed
    expect(g.cleared).toEqual([]);
    vi.advanceTimersByTime(10_000);
    await expect(s.promise).resolves.toEqual({ state: 'ready', fix: { lat: 6.4281, lng: 3.4219, accuracyM: undefined } });
    expect(isUsableAccuracy(-1)).toBe(false);
    expect(isUsableAccuracy(0)).toBe(true);
    expect(isUsableAccuracy(Number.POSITIVE_INFINITY)).toBe(false);
    expect('accuracy_m' in buildLocationInputs({ fix: { lat: 6.4281, lng: 3.4219, accuracyM: -5 }, descriptors: {} })).toBe(false);
    expect(statusFor('ready', -5).text).toBe('Location found');
  });

  it('maps a denied permission', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    g.fail(1);
    await expect(s.promise).resolves.toEqual({ state: 'denied', fix: null });
    expect(g.cleared).toEqual([7]);
  });

  it('maps a timeout with no fix', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    g.fail(3);
    await expect(s.promise).resolves.toEqual({ state: 'timeout', fix: null });
  });

  it('maps position unavailable', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    g.fail(2);
    await expect(s.promise).resolves.toEqual({ state: 'unavailable', fix: null });
  });

  it('keeps a fix in hand when a later reading errors', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    g.fix(6.4281, 3.4219, 35);
    g.fail(2);
    await expect(s.promise).resolves.toEqual({ state: 'ready', fix: { lat: 6.4281, lng: 3.4219, accuracyM: 35 } });
  });

  it('ends as unavailable when the device only ever reports null island', async () => {
    const g = fakeGeolocation();
    const s = sampleBestFix(g.geo);
    g.fix(0, 0, 10);
    vi.advanceTimersByTime(10_000);
    await expect(s.promise).resolves.toEqual({ state: 'unavailable', fix: null });
    expect(g.cleared).toEqual([7]);
  });

  it('drops a non-finite accuracy and prefers a fix that has one', () => {
    expect(isBetterFix({ lat: 1, lng: 1 }, null)).toBe(true);
    expect(isBetterFix({ lat: 1, lng: 1 }, { lat: 1, lng: 1, accuracyM: 500 })).toBe(false);
    expect(isBetterFix({ lat: 1, lng: 1, accuracyM: 500 }, { lat: 1, lng: 1 })).toBe(true);
    expect(isBetterFix({ lat: 1, lng: 1, accuracyM: 30 }, { lat: 1, lng: 1, accuracyM: 30 })).toBe(false);
  });

  it('clears the watch when the browser answers synchronously', async () => {
    const cleared: number[] = [];
    const geo = {
      watchPosition(_s: PositionCallback, f?: PositionErrorCallback | null) {
        f?.({ code: 1, message: '' } as GeolocationPositionError);
        return 3;
      },
      clearWatch(id: number) { cleared.push(id); },
    };
    await expect(sampleBestFix(geo).promise).resolves.toEqual({ state: 'denied', fix: null });
    expect(cleared).toEqual([3]);
  });

  it('cancel stops the watch and nothing fires afterwards', () => {
    const g = fakeGeolocation();
    const progress: unknown[] = [];
    const s = sampleBestFix(g.geo, {}, (f) => progress.push(f));
    s.cancel();
    g.fix(6.4281, 3.4219, 20);
    expect(progress).toEqual([]);
    expect(g.cleared).toEqual([7]);
  });
});
