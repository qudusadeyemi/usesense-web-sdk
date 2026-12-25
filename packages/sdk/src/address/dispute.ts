/**
 * dispute.ts: "This is wrong" (Human at Address 15.5; haa-phase45-contract.md,
 * Phase 4 "SDK change needed").
 *
 * No new capture kind. On the end screen of a run where an address step went
 * to review or was not accepted, the person can say the result is wrong:
 * one screen with the five explanations and an optional statement (at most
 * 500 characters, no images). From a run the SDK sends it on the run's token
 * (`POST /v1/sdk/flow-runs/{runId}/address/disputes`); from a dispute link,
 * on the address token (`POST /v1/address/claims/{id}/disputes`).
 */

import { txt, type FlowCopy } from '../flows/copy';
import { FlowError, type FlowRunView } from '../flows/types';

/** The five explanations, in the order the screen lists them. */
export const DISPUTE_EXPLANATIONS = ['i_live_there', 'bill_is_mine', 'i_was_travelling', 'address_typed_wrong', 'other'] as const;
export type DisputeExplanation = typeof DISPUTE_EXPLANATIONS[number];
/** The statement's limit (server: 500). */
export const DISPUTE_STATEMENT_MAX = 500;

/** The body both routes take. `claim_id` only on the run route. */
export interface DisputeBody {
  claim_id?: string;
  explanation: DisputeExplanation;
  statement?: string;
}

/** What 201 answers. */
export interface DisputeAnswer {
  dispute_id?: string;
  status?: string;
  requested_evidence?: string[];
  due_at?: string | null;
}

/** The words for each explanation (copy keys address.dispute.option.<explanation>). */
export function explanationLabel(e: DisputeExplanation, copy?: FlowCopy['dispute']): string {
  switch (e) {
    case 'i_live_there': return txt(copy?.optionILiveThere, 'I do live there');
    case 'bill_is_mine': return txt(copy?.optionBillIsMine, 'That bill is mine');
    case 'i_was_travelling': return txt(copy?.optionTravelling, 'I was travelling');
    case 'address_typed_wrong': return txt(copy?.optionTypedWrong, 'The address was typed wrong');
    default: return txt(copy?.optionOther, 'Something else');
  }
}

/** The address step tools whose result the person may dispute. */
const ADDRESS_TOOLS: ReadonlySet<string> = new Set([
  'address_capture', 'residency_digital', 'proof_of_address', 'residency_agent_visit', 'address_monitoring',
]);

/**
 * The claim to dispute, when the run has one: the latest address step that
 * resolved `review` or `reject` and names its claim (`signals.address.claim_id`).
 * Null when no address step went that way.
 */
export function disputeClaimFor(view: FlowRunView | null | undefined): string | null {
  const runs = [...(view?.stepRuns ?? [])].reverse();
  for (const s of runs) {
    const r = s as { toolId?: unknown; verdict?: unknown; signals?: { address?: { claim_id?: unknown } } };
    const claim = r.signals?.address?.claim_id;
    if (typeof claim !== 'string' || !claim) continue;
    if (typeof r.toolId === 'string' && !ADDRESS_TOOLS.has(r.toolId)) continue;
    if (r.verdict === 'review' || r.verdict === 'reject') return claim;
  }
  return null;
}

/** What the person is told after sending. */
export type DisputeResult =
  | { kind: 'sent'; nextStepByMessage: boolean }
  | { kind: 'already_open' }
  | { kind: 'limit' }
  | { kind: 'failed'; message: string };

export function disputeResultFrom(answer: DisputeAnswer | null, error?: unknown): DisputeResult {
  if (!error) return { kind: 'sent', nextStepByMessage: Array.isArray(answer?.requested_evidence) && answer!.requested_evidence!.length > 0 };
  const code = error instanceof FlowError ? error.serverCode : undefined;
  if (code === 'dispute_open') return { kind: 'already_open' };
  if (code === 'dispute_limit_reached') return { kind: 'limit' };
  return { kind: 'failed', message: error instanceof Error ? error.message : 'Unknown error' };
}

/** Title and body for a result. `operator` fills "Contact [Operator] for help". */
export function disputeResultCopy(r: DisputeResult, operator: string | null | undefined, copy?: FlowCopy): { title: string; body: string } {
  const d = copy?.dispute;
  switch (r.kind) {
    case 'sent':
      return {
        title: txt(d?.sent, "We're looking at it again."),
        body: r.nextStepByMessage
          ? txt(d?.sentNextStep, 'We will send you a message with the next step.')
          : txt(d?.sentBody, 'You do not need to do anything else now.'),
      };
    case 'already_open':
      return { title: txt(d?.alreadyOpen, "We're already looking at this."), body: txt(d?.sentBody, 'You do not need to do anything else now.') };
    case 'limit':
      return {
        title: txt(d?.limit, "You've asked us to look again 3 times. Contact {operator} for help.").replace('{operator}', operator?.trim() || 'the company that asked you to verify'),
        body: '',
      };
    default:
      return { title: txt(d?.failed, 'That did not go through'), body: txt(copy?.errors?.stepRefused, 'That did not go through. Please try again.') };
  }
}
