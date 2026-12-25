/**
 * Every client sends the same precision in check-in and door bursts
 * (haa-phase1-contract.md, "Attestation"): lat and lng rounded to 6
 * decimals, accuracy_m to 1, so the values parse back to the same text on
 * every platform. The web still sends no attestation.
 */

import { describe, expect, it } from 'vitest';
import { buildCheckInBody, roundTo, toWireBurst, type CheckInBurst } from '../check-in';
import { buildDoorInputs } from '../door';

const at = '2026-12-01T19:00:01.000Z';
const end = new Date('2026-12-01T19:00:05.000Z');

function burst(readings: CheckInBurst['readings'], trigger: CheckInBurst['trigger'] = 'check_in'): CheckInBurst {
  return { burst_id: '3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c', trigger, readings, attestation_tier: 'none', ended_at: end.toISOString() };
}

describe('burst precision', () => {
  it('rounds lat and lng to 6 decimals and accuracy_m to 1', () => {
    const w = toWireBurst(burst([{ lat: 6.60123449, lng: -3.35151151, accuracy_m: 12.46, captured_at: at }]), end);
    expect(w.readings[0]).toEqual({ lat: 6.601234, lng: -3.351512, accuracy_m: 12.5, captured_at: at });
  });

  it('formats back to the same text the contract\'s R line uses', () => {
    const w = toWireBurst(burst([
      { lat: 6.6012341234, lng: 3.35151099, accuracy_m: 12.4999, captured_at: at },
      { lat: -0.5, lng: 3.35, accuracy_m: null, captured_at: '2026-12-01T19:00:02.000Z' },
    ]), end);
    for (const r of w.readings) {
      expect(Number(r.lat.toFixed(6))).toBe(r.lat);
      expect(Number(r.lng.toFixed(6))).toBe(r.lng);
      if (r.accuracy_m !== null) expect(Number(r.accuracy_m.toFixed(1))).toBe(r.accuracy_m);
    }
    // The contract's worked example readings pass through unchanged.
    expect(w.readings.map((r) => `${r.lat.toFixed(6)},${r.lng.toFixed(6)},${r.accuracy_m === null ? '' : r.accuracy_m.toFixed(1)}`))
      .toEqual(['6.601234,3.351511,12.5', '-0.500000,3.350000,']);
  });

  it('applies to the check-in body, which never carries attestation', () => {
    const body = buildCheckInBody(burst([{ lat: 6.6000004, lng: 3.3000006, accuracy_m: 7.04, captured_at: at }]), 'ses_1');
    expect(Object.keys(body).sort()).toEqual(['burst', 'session_id']);
    expect(body.burst.readings[0]).toMatchObject({ lat: 6.6, lng: 3.300001, accuracy_m: 7 });
  });

  it('applies to each door photo\'s burst', () => {
    const inputs = buildDoorInputs([{ documentId: 'd1', capturedAt: at, burst: { ...burst([{ lat: 6.12345678, lng: 3.98765432, accuracy_m: 3.25, captured_at: at }], 'door') } }]) as
      { photos: { burst: { readings: { lat: number; lng: number; accuracy_m: number }[] } }[] };
    expect(inputs.photos[0].burst.readings[0]).toMatchObject({ lat: 6.123457, lng: 3.987654, accuracy_m: 3.3 });
  });

  it('never sends a negative zero', () => {
    expect(Object.is(roundTo(-0.0000001, 6), 0)).toBe(true);
  });
});
