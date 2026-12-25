/**
 * runner-extension.tsx: the Human at Address part of the flow runner.
 *
 * Registered by `registerAddress()` (index.ts) into the core runner's
 * extension point (flows/extension.ts). It renders the address kinds
 * (`location`, `address`, `check_in`, `door`, `visit`), the booked visit's
 * waiting screen, a check-in's result, and "This is wrong" on the end screen,
 * and announces their capabilities. The screens, requests and capabilities
 * are the ones the runner had before the split.
 */

import type { FlowRunnerExtension, FlowRunExtension, FlowRunHost, FlowRenderContext } from '../flows/extension';
import { FlowError, type CheckInOutcome, type FlowRunView, type PendingAction } from '../flows/types';
import { txt } from '../flows/copy';
import { PrimaryButton } from '../flows/ui';
import { IllustratedResult, checkInOutcomeArt } from './illustrations/AddressIllustration';
import { createAddressRunClient, type AddressRunClient } from './address-client';
import type { AddressDraft } from './address';
import { AddressSurface } from './AddressSurface';
import { CheckInSurface } from './CheckInSurface';
import { DoorSurface, type DoorUploadResult } from './DoorSurface';
import { LocationSurface, type LocationDraft } from './LocationSurface';
import { VisitBookedSurface, VisitSurface } from './VisitSurface';
import { DisputeSurface } from './DisputeSurface';
import { disputeClaimFor } from './dispute';
import { readVision, shopFrontRetakeText } from './vision';
import { DOOR_DOCUMENT_TYPE, doorPhotoLimits } from './door';
import { FRONTAGE_DOCUMENT_TYPE } from './frontage';
import { placeWordFor, visitWaitFor, type VisitDraft } from './visit';
import { buildCheckInBody, checkInOutcomeCopy, type CheckInBurst } from './check-in';
import { isStepRefusal, stepRefusedText } from './step-refusal';
import { addressCapabilities } from './capabilities';
import type { UploadAttempt } from '../upload/queue';

/** The registry name of the address extension. */
export const ADDRESS_EXTENSION_NAME = 'address';

/** The pending actions the address extension renders. */
const ADDRESS_CAPTURES: ReadonlySet<string> = new Set(['location', 'address', 'check_in', 'door', 'visit']);

type Drafted<T> = { stepKey: string; draft: T } | null;

/** One run's address state: what the runner held for these kinds before the split. */
class AddressRun implements FlowRunExtension {
  // The run-scoped address routes (reference data, consents).
  private readonly api: AddressRunClient;
  // What the person had entered on a location, address or visit step when it
  // was submitted. The surface unmounts for the loading screen, and a server
  // `invalid_input` brings the same step back: without these the entries
  // would be lost for one bad field. Cleared as soon as an advance succeeds.
  // The visit draft holds the phone number only in memory, and only until
  // the next advance succeeds.
  private locationDraft: Drafted<LocationDraft> = null;
  private addressDraft: Drafted<AddressDraft> = null;
  private visitDraft: Drafted<VisitDraft> = null;
  // The burst of a check-in whose selfie is running: set when the check-in
  // starts its face capture, read when the capture completes.
  private checkInBurst: CheckInBurst | null = null;
  // What the server decided for the check-in just submitted (`check_in` on
  // the advance response): shown once, before whatever comes next.
  private checkInOutcome: CheckInOutcome | null = null;
  // A check-in or door submit the server refused (a bad burst, no session, a
  // busy or ended window): shown on the step it belongs to after a re-read,
  // instead of ending the run.
  private stepNotice: { stepKey: string; text: string } | null = null;
  // "This is wrong" open on the end screen (15.5).
  private disputing = false;

  constructor(private readonly host: FlowRunHost) {
    this.api = createAddressRunClient(host.options);
  }

  onAdvanced(next: FlowRunView): void {
    if (next.check_in && typeof next.check_in.message_key === 'string') this.checkInOutcome = next.check_in;
    this.locationDraft = null;
    this.addressDraft = null;
    this.visitDraft = null;
    // DR-19: the last photo of a shop did not show the shop front. Nothing
    // counted; the step asks again, with the reason on it.
    const retake = next.door?.outcome === 'retake';
    this.stepNotice = retake ? { stepKey: next.flowRun.cursorStepId ?? '', text: shopFrontRetakeText(this.host.copy()?.door) } : null;
  }

  async onAdvanceError(e: unknown, pending: PendingAction | null | undefined): Promise<boolean> {
    // A refused check-in or door submit is the step's to show, not the
    // run's end: re-read the run and say so on whatever step it is at.
    if (!(pending?.kind === 'capture' && (pending.capture === 'check_in' || pending.capture === 'door') && isStepRefusal(e))) return false;
    try {
      const fresh = await this.host.client.get();
      this.stepNotice = { stepKey: fresh.flowRun.cursorStepId ?? '', text: stepRefusedText(e, this.host.copy()) };
      this.host.setView(fresh);
      this.host.rerender();
    } catch (e2) {
      this.host.fail(e2);
    }
    return true;
  }

  renderInterstitial(ctx: FlowRenderContext) {
    // A check-in just submitted: its result first, in the server's words with
    // the SDK-44 rule (received and reviewed, never passed), then on.
    const outcome = this.checkInOutcome;
    if (!outcome || ctx.busy) return null;
    const seen = () => { this.checkInOutcome = null; this.host.rerender(); };
    const o = checkInOutcomeCopy(outcome.result, outcome.message_key, ctx.copy?.checkIn);
    return {
      // Cancel means what it means on every other screen: cancel the run.
      // Continue is the way on.
      onCancel: () => {
        seen();
        this.host.cancelRun();
        this.host.options.onCancel?.();
      },
      body: (
        <IllustratedResult art={checkInOutcomeArt(outcome.result, o.tone)} color={ctx.primary} title={o.title} subtitle={o.body}>
          <PrimaryButton color={ctx.primary} onClick={seen}>{txt(ctx.copy?.buttons?.continue, 'Continue')}</PrimaryButton>
        </IllustratedResult>
      ),
    };
  }

  renderSettled(ctx: FlowRenderContext) {
    const claimId = disputeClaimFor(ctx.view);
    if (!this.disputing || !claimId) return null;
    const back = () => { this.disputing = false; this.host.rerender(); };
    return {
      onCancel: back,
      body: (
        <DisputeSurface
          color={ctx.primary}
          operator={ctx.operatorName}
          onSend={(body) => this.api.openDispute({ claim_id: claimId, ...body })}
          onDone={() => this.host.finish(ctx.view)}
          onBack={back}
        />
      ),
    };
  }

  endScreenAction(ctx: FlowRenderContext) {
    // Offer "This is wrong" when an address step went to review or was not accepted.
    if (!disputeClaimFor(ctx.view)) return null;
    return {
      label: txt(ctx.copy?.dispute?.action, 'This is wrong'),
      onSelect: () => { this.disputing = true; this.host.rerender(); },
    };
  }

  onFaceComplete(sessionId: string): boolean {
    // A check-in's selfie: submit the burst with the face session (spec 16.3).
    const burst = this.checkInBurst;
    if (!burst) return false;
    this.checkInBurst = null;
    void this.host.advance(buildCheckInBody(burst, sessionId));
    return true;
  }

  onFaceEnded(): void {
    this.checkInBurst = null;
  }

  /** Store a photo through the run's document route; resolves to its id and the vision result. */
  private async uploadPhoto(data: string, documentType: string, captureMethod: 'camera' | 'upload', attempt?: UploadAttempt): Promise<DoorUploadResult> {
    // One attempt of the surface's upload item: its signal, key and progress.
    const r = await this.host.client.uploadDocument({ data, mimeType: 'image/jpeg', side: 'single', documentType, captureMethod },
      attempt ? { signal: attempt.signal, idempotencyKey: attempt.idempotencyKey, onProgress: attempt.onProgress, onBodySent: attempt.onBodySent } : undefined);
    if (r.status === 'failed' || !r.document_id) throw new FlowError('unknown', r.message ?? 'The photo was not stored');
    return { documentId: r.document_id, vision: readVision(r.vision) };
  }

  renderAction(action: PendingAction, ctx: FlowRenderContext) {
    const { stepKey, primary, busy, fieldErrors } = ctx;
    const submit = (values: Record<string, unknown>) => void this.host.advance(values);
    const notice = this.stepNotice?.stepKey === stepKey ? this.stepNotice.text : undefined;
    // The run waits on a booked visit: the booked screen, in place of the
    // server's generic waiting screen. Its button is the same advance.
    if (action.kind === 'info') {
      const wait = visitWaitFor(ctx.view);
      if (!wait) return null;
      return <VisitBookedSurface wait={wait} color={primary} busy={busy} onCheckAgain={() => void this.host.advance()} changeApi={this.api} />;
    }
    if (action.kind !== 'capture' || !ADDRESS_CAPTURES.has(action.capture)) return null;
    switch (action.capture) {
      case 'location':
        return <LocationSurface
          key={stepKey}
          action={action}
          color={primary}
          busy={busy}
          serverErrors={fieldErrors}
          draft={this.locationDraft?.stepKey === stepKey ? this.locationDraft.draft : undefined}
          onDraft={(draft) => { this.locationDraft = { stepKey, draft }; }}
          // The photo of the building on a location step. Deliberately not the
          // document path: no loading screen, no advance, and a failure is the
          // surface's to report, never the run's.
          onUploadFrontage={(data, captureMethod, attempt) => this.uploadPhoto(data, FRONTAGE_DOCUMENT_TYPE, captureMethod, attempt)}
          onSubmit={submit}
        />;
      case 'address':
        return <AddressSurface
          key={stepKey}
          action={action}
          color={primary}
          busy={busy}
          serverErrors={fieldErrors}
          draft={this.addressDraft?.stepKey === stepKey ? this.addressDraft.draft : undefined}
          onDraft={(draft) => { this.addressDraft = { stepKey, draft }; }}
          api={this.api}
          onSubmit={submit}
          onUnsupported={ctx.onUnsupported}
        />;
      case 'check_in':
        return <CheckInSurface
          key={stepKey}
          color={primary}
          busy={busy}
          api={this.api}
          notice={notice}
          subjectAddress={action.subject_address}
          operatorName={action.operator_name}
          onStartFace={(burst) => {
            this.checkInBurst = burst;
            this.host.startFace(action.toolId, 'check_in');
          }}
        />;
      case 'door': {
        const limits = doorPhotoLimits(action);
        return <DoorSurface
          key={stepKey}
          minPhotos={limits.min}
          maxPhotos={limits.max}
          color={primary}
          busy={busy}
          api={this.api}
          notice={notice}
          // A door photo: stored on its own, like the frontage photo, as each
          // shutter is pressed. The step advances once with the stored ids.
          onUpload={(data, attempt) => this.uploadPhoto(data, DOOR_DOCUMENT_TYPE, 'camera', attempt)}
          onSubmit={submit}
        />;
      }
      case 'visit':
        return <VisitSurface
          key={stepKey}
          action={action}
          color={primary}
          busy={busy}
          serverErrors={fieldErrors}
          api={this.api}
          draft={this.visitDraft?.stepKey === stepKey ? this.visitDraft.draft : undefined}
          onDraft={(draft) => { this.visitDraft = { stepKey, draft }; }}
          placeWord={placeWordFor(ctx.view) ?? undefined}
          onSubmit={submit}
        />;
      default:
        return null;
    }
  }
}

/**
 * The address extension. The web does no observation (spec 8.13, SDK-44): an
 * `observation` action, top level or as a capture, is not rendered here and
 * reaches the core unsupported-step screen, as without the entry.
 */
export const addressExtension: FlowRunnerExtension = {
  name: ADDRESS_EXTENSION_NAME,
  capabilities: () => addressCapabilities(),
  createRun: (host) => new AddressRun(host),
};
