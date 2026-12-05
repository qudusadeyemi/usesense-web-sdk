/**
 * step-refusal.ts: a check-in or door submit the server refused in a way the
 * person can recover from. The runner extension re-reads the run and says so
 * on the step, instead of ending the whole run.
 */

import { txt, type FlowCopy } from '../flows/copy';
import { FlowError } from '../flows/types';

/** Server codes that refuse one check-in or door submit without ending the run. */
const STEP_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'bad_burst', 'session_required', 'session_invalid', 'session_used', 'consent_required',
  'conflict', 'window_not_ready', 'window_ended', 'check_in_not_pending', 'door_not_pending',
]);

/**
 * True when the server refused a check-in or door submit in a way the person
 * can recover from: a malformed burst, a missing, stale or used face session
 * (`session_invalid`, `session_used`), no consent on record (403
 * `consent_required`: the step's own screen records it again), a 422
 * `invalid_input` with no field to point at, a 409 (the window is busy, or the
 * run moved on) or a 410 (the window ended). The runner re-reads the run and
 * says so on the step, instead of ending the whole run.
 */
export function isStepRefusal(e: unknown): boolean {
  if (!(e instanceof FlowError)) return false;
  if (e.code === 'invalid_input') return !(e.details?.errors?.length);
  if (e.serverCode && STEP_REFUSAL_CODES.has(e.serverCode)) return true;
  return e.status === 409 || e.status === 410;
}

/** The inline line for a refused check-in or door submit. */
export function stepRefusedText(e: unknown, copy?: FlowCopy): string {
  if (e instanceof FlowError && (e.serverCode === 'window_ended' || e.status === 410)) {
    return txt(copy?.checkIn?.windowEnded, 'This check is already finished');
  }
  return txt(copy?.errors?.stepRefused, 'That did not go through. Please try again.');
}
