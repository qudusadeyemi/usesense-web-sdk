/**
 * The check-in's contract half: the burst the server's submitCheckIn reads
 * (CheckInBurst), taken with the location kind's sampler, the body that goes
 * with the face session, and the SDK-44 wording rule.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BURST_MAX_FIXES, buildCheckInBody, checkInOutcomeCopy, newBurstId, reviewNotice, sampleCheckInBurst } from '../check-in';

function fakeGeo() {
  let success: PositionCallback | null = null;
  let failure: PositionErrorCallback | null = null;
  const geo = {
    watchPosition: vi.fn((s: PositionCallback, f?: PositionErrorCallback | null) => { success = s; failure = f ?? null; return 7; }),
    clearWatch: vi.fn(),
  };
  return {
    geo,
    fix: (latitude: number, longitude: number, accuracy: number) => success?.({ coords: { latitude, longitude, accuracy }, timestamp: 0 } as GeolocationPosition),
    fail: (code: number) => failure?.({ code, message: '' } as GeolocationPositionError),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('sampleCheckInBurst', () => {
  it('turns each improving fix into a reading, keeps the last 5, and never attests', async () => {
    vi.useFakeTimers();
    const g = fakeGeo();
    const at = new Date('2026-12-02T22:14:03Z');
    const s = sampleCheckInBurst(g.geo, { burstId: 'b1', now: () => at });
    for (let i = 0; i < 7; i++) g.fix(6.6 + i / 1000, 3.37, 100 - i * 10);
    g.fix(6.7, 3.4, 500); // worse: not a reading
    vi.advanceTimersByTime(10_000);
    const r = await s.promise;
    expect(r.state).toBe('ready');
    expect(r.burst.burst_id).toBe('b1');
    expect(r.burst.trigger).toBe('check_in');
    expect(r.burst.attestation_tier).toBe('none');
    expect(r.burst.readings).toHaveLength(BURST_MAX_FIXES);
    expect(r.burst.readings[4]).toEqual({ lat: 6.606, lng: 3.37, accuracy_m: 40, captured_at: '2026-12-02T22:14:03.000Z' });
    for (const reading of r.burst.readings) expect(reading).not.toHaveProperty('mock');
    expect(g.geo.clearWatch).toHaveBeenCalledWith(7);
  });

  it('sends no readings, not a refusal, when the permission is denied', async () => {
    const g = fakeGeo();
    const s = sampleCheckInBurst(g.geo, { burstId: 'b2' });
    g.fail(1);
    expect(await s.promise).toEqual({ state: 'denied', burst: { burst_id: 'b2', trigger: 'check_in', readings: [], attestation_tier: 'none' } });
  });

  it('never sends null island', async () => {
    vi.useFakeTimers();
    const g = fakeGeo();
    const s = sampleCheckInBurst(g.geo);
    g.fix(0, 0, 5);
    vi.advanceTimersByTime(46_000);
    expect((await s.promise).burst.readings).toEqual([]);
  });

  it('goes without readings in a browser with no geolocation', async () => {
    expect((await sampleCheckInBurst(null).promise).state).toBe('unavailable');
  });
});

describe('the body', () => {
  it('is {burst, session_id}', () => {
    const burst = { burst_id: 'b', trigger: 'check_in' as const, readings: [], attestation_tier: 'none' as const };
    expect(buildCheckInBody(burst, 'sess_1')).toEqual({ burst, session_id: 'sess_1' });
  });
  it('mints a v4 uuid', () => {
    expect(newBurstId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('SDK-44: a web check-in is never said to have passed', () => {
  it('says received and reviewed for every result the server counts', () => {
    for (const [result, key] of [['counted', 'check_in.counted'], ['duplicate_date', 'check_in.recorded'], ['duplicate_date', 'check_in.already_counted'], ['pending', 'check_in.pending']]) {
      const c = checkInOutcomeCopy(result, key);
      expect(c.title).toBe('Check-in received');
      expect(`${c.title} ${c.body}`).toMatch(/reviewed by a person/);
      expect(`${c.title} ${c.body}`).not.toMatch(/passed|verified|confirmed|counted|approved/i);
    }
  });
  it('names the problem for the others', () => {
    expect(checkInOutcomeCopy('face_failed', 'check_in.face_failed').tone).toBe('warn');
    expect(checkInOutcomeCopy('not_at_place', 'check_in.no_location').body).toMatch(/location/);
    expect(checkInOutcomeCopy('out_of_slot', 'check_in.out_of_slot').title).toMatch(/check-in time/);
  });
  it('tells the person at the start', () => {
    expect(reviewNotice()).toMatch(/reviewed by a person/);
  });
});
