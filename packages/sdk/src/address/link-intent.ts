/**
 * link-intent.ts: what a prompt link asks the web to do, from the token the
 * exchange gave and the link's action (`a=`).
 *
 *   observation token (a window prompt)        the window's check-in (Phase 1)
 *   address token, a=check_in (NT-REFRESH)     open the refresh window
 *                                              (POST .../windows), then check in
 *   a=still_here | moved | only_away           NT-MOVE-CHECK: post the answer;
 *     (NT-MOVE-CHECK)                          "moved" then re-enters the address
 *   what was asked (`requested.kind` from the  check_in: the claim's check-in window;
 *   exchange, else `k=` in the link)           re_enter_address: recapture; document:
 *                                              the proof-of-address upload;
 *                                              which_is_right: the bill-and-home answer;
 *                                              agent_visit: the visit screens, booked
 *                                              on the claim (or its booked screen
 *                                              when a visit exists, also for `v=`).
 *                                              A request no longer open: nothing more
 *   a=requested_step (NT-EVIDENCE-REQUEST),    with no kind (an older server): the host
 *   a=open_result (NT-DISPUTE-UPDATE), other   names it (`step`), or the person picks
 *
 * The web never takes a passive window: a refresh or recapture that the
 * server would run passively is run as a check-in, the route every window
 * outside a run allows (spec 8.13, SDK-44).
 */

/** A step the host can name for a link whose action does not say (`AddressCheckOptions.step`). */
export type LinkStep = 'check_in' | 'recapture' | 'dispute';

export type LinkIntent =
  | { kind: 'window_check_in' }
  | { kind: 'claim_check_in'; refresh: boolean }
  | { kind: 'recapture' }
  | { kind: 'dispute' }
  | { kind: 'move_answer'; answer: 'still_here' | 'moved' | 'only_away' }
  | { kind: 'document' }
  | { kind: 'which_is_right' }
  | { kind: 'agent_visit' }
  | { kind: 'visit_booked'; visitId: string | null }
  | { kind: 'nothing_needed' }
  | { kind: 'choose'; options: LinkStep[] };

const MOVE_ANSWERS = new Set(['still_here', 'moved', 'only_away']);

/** What was asked, from the exchange answer, else the link's `k=` (state unknown). */
export interface AskedFor { kind: string; state?: string | null; visit_id?: string | null }

/**
 * `linkVisitId` is the link's `v=`: a visit prompt, whose booked screen is
 * opened from the claim's current visit.
 */
export function linkIntent(token: { tokenType: string; windowId: string | null }, action: string | null, step?: LinkStep, asked?: AskedFor | null, linkVisitId?: string | null): LinkIntent {
  if (token.tokenType === 'observation' || (token.tokenType !== 'address' && token.windowId)) return { kind: 'window_check_in' };
  const refresh = action === 'check_in';
  if (linkVisitId && !(asked?.state && asked.state !== 'open')) return { kind: 'visit_booked', visitId: linkVisitId };
  if (asked && asked.kind) {
    // Fulfilled, lapsed or cancelled: nothing more to do. Unknown (null) is taken as open.
    if (asked.state && asked.state !== 'open') return { kind: 'nothing_needed' };
    switch (asked.kind) {
      case 'check_in': return { kind: 'claim_check_in', refresh: false };
      case 're_enter_address': return { kind: 'recapture' };
      case 'document': return { kind: 'document' };
      case 'which_is_right': return { kind: 'which_is_right' };
      // A visit already made for the ask: its booked screen; else the availability screens.
      case 'agent_visit': return asked.visit_id ? { kind: 'visit_booked', visitId: asked.visit_id } : { kind: 'agent_visit' };
      default: break;
    }
  }
  if (step === 'check_in') return { kind: 'claim_check_in', refresh };
  if (step === 'recapture') return { kind: 'recapture' };
  if (step === 'dispute') return { kind: 'dispute' };
  if (refresh) return { kind: 'claim_check_in', refresh: true };
  if (action && MOVE_ANSWERS.has(action)) return { kind: 'move_answer', answer: action as 'still_here' | 'moved' | 'only_away' };
  // A result (NT-DISPUTE-UPDATE) may be disputed again; a reviewer's request
  // (NT-EVIDENCE-REQUEST) asks for evidence, not a dispute.
  return { kind: 'choose', options: action === 'open_result' ? ['check_in', 'recapture', 'dispute'] : ['check_in', 'recapture'] };
}
