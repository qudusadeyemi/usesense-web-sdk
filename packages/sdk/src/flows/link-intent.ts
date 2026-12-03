/**
 * link-intent.ts: what a prompt link asks the web to do, from the token the
 * exchange gave and the link's action (`a=`).
 *
 *   observation token (a window prompt)        the window's check-in (Phase 1)
 *   address token, a=check_in (NT-REFRESH)     open the refresh window
 *                                              (POST .../windows), then check in
 *   a=still_here | moved | only_away           NT-MOVE-CHECK: post the answer;
 *     (NT-MOVE-CHECK)                          "moved" then re-enters the address
 *   a=requested_step (NT-EVIDENCE-REQUEST),    the link does not say which step:
 *   a=open_result (NT-DISPUTE-UPDATE), other   the host names it (`step`), or the
 *                                              person picks from what the web can do
 *
 * The web never takes a passive window: a refresh or recapture that the
 * server would run passively is run as a check-in, the route every window
 * outside a run allows (spec 8.13, SDK-44).
 */

/** A step the host can name for a link whose action does not say (`CheckInLinkOptions.step`). */
export type LinkStep = 'check_in' | 'recapture' | 'dispute';

export type LinkIntent =
  | { kind: 'window_check_in' }
  | { kind: 'claim_check_in'; refresh: boolean }
  | { kind: 'recapture' }
  | { kind: 'dispute' }
  | { kind: 'move_answer'; answer: 'still_here' | 'moved' | 'only_away' }
  | { kind: 'choose'; options: LinkStep[] };

const MOVE_ANSWERS = new Set(['still_here', 'moved', 'only_away']);

export function linkIntent(token: { tokenType: string; windowId: string | null }, action: string | null, step?: LinkStep): LinkIntent {
  if (token.tokenType === 'observation' || (token.tokenType !== 'address' && token.windowId)) return { kind: 'window_check_in' };
  const refresh = action === 'check_in';
  if (step === 'check_in') return { kind: 'claim_check_in', refresh };
  if (step === 'recapture') return { kind: 'recapture' };
  if (step === 'dispute') return { kind: 'dispute' };
  if (refresh) return { kind: 'claim_check_in', refresh: true };
  if (action && MOVE_ANSWERS.has(action)) return { kind: 'move_answer', answer: action as 'still_here' | 'moved' | 'only_away' };
  // A result (NT-DISPUTE-UPDATE) may be disputed again; a reviewer's request
  // (NT-EVIDENCE-REQUEST) asks for evidence, not a dispute.
  return { kind: 'choose', options: action === 'open_result' ? ['check_in', 'recapture', 'dispute'] : ['check_in', 'recapture'] };
}
