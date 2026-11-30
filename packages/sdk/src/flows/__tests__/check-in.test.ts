/**
 * The check-in's contract half: the burst the server's submitCheckIn reads
 * (CheckInBurst), taken with the location kind's sampler, the body that goes
 * with the face session, and the SDK-44 wording rule.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BURST_MAX_FIXES, buildCheckInBody, checkInOutcomeCopy, newBurstId, reviewNotice, sampleCheckInBurst, toWireBurst, type CheckInBurst } from '../check-in';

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
  it('with a deadline, closes that long after the call, not after the first reading (DR-15)', async () => {
    vi.useFakeTimers();
    const g = fakeGeo();
    let settled = false;
    const s = sampleCheckInBurst(g.geo, { trigger: 'door', maxWaitMs: 10_000, deadlineMs: 10_000 });
    void s.promise.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);
    g.fix(6.6, 3.3, 20);
    await vi.advanceTimersByTimeAsync(7_001);
    expect(settled).toBe(true);
    const r = await s.promise;
    expect(r.state).toBe('ready');
    expect(r.burst.readings).toHaveLength(1);
    expect(g.geo.clearWatch).toHaveBeenCalled();
  });

  it('with a deadline, does not wait for a location prompt left unanswered', async () => {
    vi.useFakeTimers();
    const g = fakeGeo();
    const s = sampleCheckInBurst(g.geo, { trigger: 'door', maxWaitMs: 10_000, deadlineMs: 10_000 });
    let settled = false;
    void s.promise.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(10_001);
    expect(settled).toBe(true);
    expect((await s.promise).burst.readings).toEqual([]);
  });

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
    const r = await s.promise;
    expect(r.state).toBe('denied');
    expect(toWireBurst(r.burst)).toEqual({ burst_id: 'b2', readings: [] });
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

describe('the wire burst (contract: Shared, a burst)', () => {
  const END = new Date('2026-12-02T22:15:00Z');
  const burst = (readings: CheckInBurst['readings']): CheckInBurst => ({ burst_id: 'b', trigger: 'check_in', readings, attestation_tier: 'none', ended_at: END.toISOString() });
  const at = (sAgo: number) => new Date(END.getTime() - sAgo * 1000).toISOString();

  it('carries burst_id and readings only: no trigger, no attestation, no mock', () => {
    const w = toWireBurst(burst([{ lat: 6.6, lng: 3.3, accuracy_m: 12, captured_at: at(5) }]));
    expect(Object.keys(w).sort()).toEqual(['burst_id', 'readings']);
    expect(Object.keys(w.readings[0]).sort()).toEqual(['accuracy_m', 'captured_at', 'lat', 'lng']);
    expect(w).toEqual({ burst_id: 'b', readings: [{ lat: 6.6, lng: 3.3, accuracy_m: 12, captured_at: at(5) }] });
  });
  it('drops a reading captured more than 60 s before the burst ended', () => {
    const w = toWireBurst(burst([{ lat: 6.6, lng: 3.3, accuracy_m: 5, captured_at: at(61) }, { lat: 6.7, lng: 3.3, accuracy_m: 5, captured_at: at(60) }]));
    expect(w.readings.map((r) => r.lat)).toEqual([6.7]);
  });
  it('drops near 0,0, out-of-range and non-finite coordinates', () => {
    const w = toWireBurst(burst([
      { lat: 0.00005, lng: -0.00005, accuracy_m: 5, captured_at: at(1) },
      { lat: 91, lng: 3, accuracy_m: 5, captured_at: at(1) },
      { lat: Number.NaN, lng: 3, accuracy_m: 5, captured_at: at(1) },
    ]));
    expect(w.readings).toEqual([]);
  });
  it('sends null, never a negative or missing accuracy', () => {
    const w = toWireBurst(burst([{ lat: 6.6, lng: 3.3, accuracy_m: -1, captured_at: at(1) }, { lat: 6.6, lng: 3.3, accuracy_m: null, captured_at: at(1) }]));
    expect(w.readings.map((r) => r.accuracy_m)).toEqual([null, null]);
  });
  it('keeps the burst with empty readings when nothing is usable', () => {
    expect(toWireBurst(burst([]))).toEqual({ burst_id: 'b', readings: [] });
  });
});

describe('the body', () => {
  it('is exactly {burst, session_id}', () => {
    const b: CheckInBurst = { burst_id: 'b', trigger: 'check_in', readings: [], attestation_tier: 'none' };
    const body = buildCheckInBody(b, 'sess_1');
    expect(Object.keys(body).sort()).toEqual(['burst', 'session_id']);
    expect(body).toEqual({ burst: { burst_id: 'b', readings: [] }, session_id: 'sess_1' });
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
