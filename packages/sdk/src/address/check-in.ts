/**
 * check-in.ts: the contract half of a check-in (spec 8.9, 10.7, 16.3).
 *
 * A check-in is a location burst with trigger `check_in`, then a selfie
 * through the existing face capture. The server decides everything (SDK-34):
 * the client uploads and shows the wording it is given.
 *
 * The burst is the contract's (haa-phase1-contract.md, "Shared: a burst"):
 *
 *   {burst_id, readings: [{lat, lng, accuracy_m, captured_at}]}
 *
 * Readings come from the location kind's own sampler (location.ts), so the
 * check-in reads a position exactly as the here-now step does. The web has no
 * attestation and never sends one (the server sets the tier), and it cannot
 * tell a mocked position from a real one, so `mock` is never sent.
 *
 * SDK-44: web evidence is unattested, and the server's review gate
 * `unattested_or_mock` applies. A web check-in is reviewed, never approved by
 * itself. So nothing on a web check-in ever says it passed: the person is told
 * at the start that a person reviews it, and at the end that it was received.
 */

import { txt, type FlowCopy } from '../flows/copy';
import type { SubjectAddress } from '../flows/types';
import { isUsableAccuracy, isUsableFix, sampleBestFix, type PositionFix } from './location';

/** One reading as the server reads it (`BurstReading`). */
export interface BurstReading {
  lat: number;
  lng: number;
  accuracy_m: number | null;
  captured_at: string;
}

/**
 * A burst as this client holds it. Only `burst_id` and `readings` go on the
 * wire (haa-phase1-contract.md, "Shared: a burst"): `trigger` and
 * `attestation_tier` are kept for the screens and never sent, and `ended_at`
 * is when sampling stopped, against which old readings are dropped.
 */
export interface CheckInBurst {
  burst_id: string;
  /** SDK-12: `check_in` for a check-in, `door` for a door photo's burst. Internal. */
  trigger: 'check_in' | 'door';
  readings: BurstReading[];
  /** The web never attests (SDK-10). Internal: the server sets the tier. */
  attestation_tier: 'none';
  /** When sampling stopped (ISO 8601). Internal. */
  ended_at?: string;
}

/** The burst exactly as the contract sends it. */
export interface WireBurst {
  burst_id: string;
  readings: BurstReading[];
}

/** A reading captured longer than this before the burst ended is dropped (contract). */
export const BURST_MAX_READING_AGE_MS = 60_000;

/**
 * The burst for the wire: `{burst_id, readings}` and nothing else, with
 * lat and lng rounded to 6 decimals and accuracy_m to 1 (contract). Every
 * reading is checked again as the contract asks: finite, in range, not
 * within 0.0001 degrees of 0,0, accuracy a non-negative number or null, and
 * captured no more than 60 s before the burst ended. `mock` is never sent:
 * the web cannot know, and absent means unknown. With no usable reading the
 * burst still goes, with `readings: []`.
 */
export function toWireBurst(burst: CheckInBurst, endedAt?: Date): WireBurst {
  const end = endedAt ?? (burst.ended_at ? new Date(burst.ended_at) : new Date());
  const cutoff = end.getTime() - BURST_MAX_READING_AGE_MS;
  const readings: BurstReading[] = [];
  for (const r of burst.readings) {
    if (!isUsableFix(r.lat, r.lng) || (Math.abs(r.lat) < 0.0001 && Math.abs(r.lng) < 0.0001)) continue;
    const at = Date.parse(r.captured_at);
    if (!Number.isFinite(at) || at < cutoff) continue;
    readings.push({
      lat: roundTo(r.lat, 6), lng: roundTo(r.lng, 6),
      accuracy_m: isUsableAccuracy(r.accuracy_m) ? roundTo(r.accuracy_m, 1) : null,
      captured_at: new Date(at).toISOString(),
    });
  }
  return { burst_id: burst.burst_id, readings };
}

/**
 * A number rounded to `dp` decimals, as every client sends it (contract,
 * "Attestation": lat and lng to 6, accuracy_m to 1), so the values parse back
 * to the same text on every platform. `toFixed` is locale-independent.
 */
export function roundTo(v: number, dp: number): number {
  const r = Number(v.toFixed(dp));
  return Object.is(r, -0) ? 0 : r;
}

/** A burst holds at most 5 fixes (8.4). */
export const BURST_MAX_FIXES = 5;
/** The web samples for at most 10 seconds, as the location kind does. */
export const CHECK_IN_SAMPLE_MS = 10_000;

/** Version of the check-in screens' wording, recorded with the consent (PR-3). */
export const CHECK_IN_TEXT_VERSION = 'web-check-in-1';
/** The screen the `address.check_in` consent was given on. */
export const CHECK_IN_CONSENT_SCREEN = 'web/check-in/explain';

/** A fresh id for a burst. The server is idempotent per burst id. */
export function newBurstId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A reading from a fix, stamped now. */
export function readingFrom(fix: PositionFix, at: Date = new Date()): BurstReading {
  return { lat: fix.lat, lng: fix.lng, accuracy_m: fix.accuracyM === undefined ? null : Math.round(fix.accuracyM * 10) / 10, captured_at: at.toISOString() };
}

export type BurstOutcome = { state: 'ready' | 'denied' | 'timeout' | 'unavailable'; burst: CheckInBurst };

/**
 * Take a check-in burst with the location kind's sampler: every improving fix
 * inside the window becomes a reading, the last BURST_MAX_FIXES kept. With no
 * fix the burst goes with no readings: the server then answers `no_location`,
 * which is its call to make, not the client's.
 */
export function sampleCheckInBurst(
  geolocation: Pick<Geolocation, 'watchPosition' | 'clearWatch'> | null,
  opts: {
    burstId?: string; maxWaitMs?: number; now?: () => Date; trigger?: CheckInBurst['trigger'];
    /**
     * A hard end, counted from this call: the burst closes then with what it
     * has, whether or not the browser has answered. The sampling window
     * otherwise opens at the first reading, and a prompt left unanswered
     * waits for the 45 s watchdog. A door photo's burst uses it so it closes
     * within 10 s of the shutter (DR-15).
     */
    deadlineMs?: number;
  } = {},
): { promise: Promise<BurstOutcome>; cancel: () => void } {
  const burst: CheckInBurst = { burst_id: opts.burstId ?? newBurstId(), trigger: opts.trigger ?? 'check_in', readings: [], attestation_tier: 'none' };
  const now = opts.now ?? (() => new Date());
  if (!geolocation) {
    burst.ended_at = now().toISOString();
    return { promise: Promise.resolve({ state: 'unavailable', burst }), cancel: () => {} };
  }
  const sampler = sampleBestFix(geolocation, { maxWaitMs: opts.maxWaitMs ?? CHECK_IN_SAMPLE_MS }, (fix) => {
    burst.readings.push(readingFrom(fix, now()));
    if (burst.readings.length > BURST_MAX_FIXES) burst.readings.shift();
  });
  if (opts.deadlineMs === undefined) {
    return {
      promise: sampler.promise.then((r) => { burst.ended_at = now().toISOString(); return { state: r.state, burst }; }),
      cancel: () => { if (!burst.ended_at) burst.ended_at = now().toISOString(); sampler.cancel(); },
    };
  }
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<BurstOutcome>((resolve) => {
    sampler.promise.then((r) => {
      if (deadline !== undefined) clearTimeout(deadline);
      if (!burst.ended_at) burst.ended_at = now().toISOString();
      resolve({ state: r.state, burst });
    });
    deadline = setTimeout(() => {
      sampler.cancel();
      if (!burst.ended_at) burst.ended_at = now().toISOString();
      resolve({ state: burst.readings.length > 0 ? 'ready' : 'timeout', burst });
    }, opts.deadlineMs);
  });
  return {
    promise,
    cancel: () => { if (deadline !== undefined) clearTimeout(deadline); if (!burst.ended_at) burst.ended_at = now().toISOString(); sampler.cancel(); },
  };
}

/**
 * The inputs a check-in sends, exactly `{burst, session_id}` (contract, and
 * the server's CheckInArgs). The kind of check-in (`required`, `top_up` ...)
 * is the server's to decide.
 */
export function buildCheckInBody(burst: CheckInBurst, sessionId: string | null): { burst: WireBurst; session_id: string | null } {
  return { burst: toWireBurst(burst), session_id: sessionId };
}

/** The check-in result the server returns (`check_in` on the advance response, or the out-of-run route). */
export interface CheckInResultBody {
  result: string;
  unit_date?: string | null;
  message_key: string;
}

/** The server's check-in results (CheckInResult), plus what a refused call means. */
export type CheckInResultName =
  | 'counted' | 'duplicate_date' | 'face_failed' | 'not_at_place' | 'out_of_slot' | 'pending'
  | 'window_ended' | string;

/**
 * Title and body for the end of a check-in on the web. The server's wording
 * key (`message_key`) picks the case; the web adds the SDK-44 rule on top:
 * whatever the server counted, the person is told it was received and will be
 * reviewed, never that it passed.
 */
export function checkInOutcomeCopy(result: CheckInResultName, messageKey: string | null | undefined, copy?: FlowCopy['checkIn']): { title: string; body: string; tone: 'ok' | 'warn' } {
  const key = messageKey ?? `check_in.${result}`;
  if (result === 'counted' || result === 'duplicate_date' || result === 'pending' || key === 'check_in.counted' || key === 'check_in.recorded' || key === 'check_in.already_counted' || key === 'check_in.pending') {
    return {
      title: txt(copy?.recorded, 'Check-in received'),
      body: txt(copy?.recordedBody, 'Thank you. A check-in from a browser is reviewed by a person before it counts. You do not need to do anything else now.'),
      tone: 'ok',
    };
  }
  if (result === 'face_failed') {
    return { title: txt(copy?.faceFailed, 'We could not match your selfie'), body: 'Try again in good light, facing the camera.', tone: 'warn' };
  }
  if (result === 'out_of_slot') {
    return { title: txt(copy?.outOfSlot, 'This is outside your check-in time'), body: 'Check in again during the time you were given.', tone: 'warn' };
  }
  if (result === 'window_ended') {
    return { title: txt(copy?.windowEnded, 'This check is already finished'), body: 'There is nothing more to do here.', tone: 'warn' };
  }
  if (key === 'check_in.no_location' || key === 'check_in.location_too_coarse') {
    return { title: txt(copy?.notAtPlace, 'We could not confirm you were at the address'), body: 'Your location could not be read closely enough. Try again at the address, with location turned on.', tone: 'warn' };
  }
  return { title: txt(copy?.notAtPlace, 'We could not confirm you were at the address'), body: 'Try again when you are at the address.', tone: 'warn' };
}

/** The line that tells a browser user, at the start, that the check-in is reviewed (SDK-44). */
export function reviewNotice(copy?: FlowCopy['checkIn']): string {
  return txt(copy?.reviewNotice, 'Check-ins made in a web browser are reviewed by a person before they count. If you have the app, checking in there avoids that wait.');
}

/** A server text for a screen: a trimmed non-empty string, else null. */
function shortText(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t.slice(0, 120) : null;
}

/**
 * The line saying whose address a check-in is for (contract, "Progress"):
 * "Checking in for your address in <area>, <region>, for <operator>." Built
 * from the action's `subject_address` and `operator_name`; a part that is
 * missing is left out, and with neither there is no line (null).
 */
export function whoseAddressLine(address: SubjectAddress | null | undefined, operator: string | null | undefined, copy?: FlowCopy['checkIn']): string | null {
  const place = address ? [shortText(address.area), shortText(address.region)].filter(Boolean).join(', ') : '';
  const op = shortText(operator);
  if (place && op) return txt(copy?.forPlaceAndOperator, 'Checking in for your address in {place}, for {operator}.').replace('{place}', place).replace('{operator}', op);
  if (place) return txt(copy?.forPlace, 'Checking in for your address in {place}.').replace('{place}', place);
  if (op) return txt(copy?.forOperator, 'Checking in for your address, for {operator}.').replace('{operator}', op);
  return null;
}
