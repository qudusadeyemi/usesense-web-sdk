/**
 * FlowRunner.tsx — React component that drives a Flow Run end to end.
 *
 * One state machine, four surfaces (face / document / form / consent), one
 * authoritative outcome. The action loop mirrors the watchtower hosted runner
 * (frontend/src/app/pages/hosted-flow-runner-page.tsx) so the subject UX is
 * identical across the dashboard hosted page and any in-app SDK embedding.
 *
 * Face capture reuses the existing VerificationCaptureEngine — the SDK ships
 * a single liveness engine and Sessions and Flows both call into it.
 *
 * Presentation is driven by a warm-neutral theme (theme.ts) that mirrors the
 * hosted page's design tokens and supports light + dark. Every presentational
 * component reads the active FlowTheme from context.
 */

import { FacePrimerBody, PrimerFrame, FACE_PRIMER_COPY } from '../components/FacePrimer';
import { collectCaptureSourceEvidence, type CaptureSourceEvidence } from '../capture/capture-source';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { VerificationCaptureEngine } from '../components/VerificationCaptureEngine';
import type { CaptureSessionData } from '../types';
import { createFlowsClient } from './client';
import { collectDeviceBinding, deviceSignalsNeedsReload, waitForForeground } from './device-signals';
import { collectWebIntegritySignals } from '../capture/web-integrity';
import {
  buildLocationInputs, canRetryLocation, initialLocationState, queryLocationPermission, readLocationEnv, sampleBestFix, statusFor,
  type LocationEnv, type LocationState, type PositionFix,
} from './location';
import { FRONTAGE_DOCUMENT_TYPE, FRONTAGE_SUBMIT_WAIT_MS, frontageCaptureMethod, prepareFrontagePhoto } from './frontage';
import { FlowError, type CheckInOutcome, type CameraFacing, type CaptureHints, type FlowRunResult, type FlowRunView, type FormField, type IdTypeOption, type InfoAction, type InfoBulletIcon, type PendingAction, type RunFlowOptions } from './types';
import { assessDocumentFrame, DEFAULT_DOCUMENT_THRESHOLDS, guidanceFor, isCaptureReady } from './capture-quality';
import { documentUploadPlan, pdfFirstPageToJpegBase64 } from './pdf';
import { injectBrandFonts, mergeAppearance, useFlowTheme, type FlowAppearance } from './theme';
import { mergeCopy, txt, type FlowCopy } from './copy';
import { codeFirstBranding } from './run-branding';
import { endScreenCopy, endScreenKind, isSettled, isStepRefusal, resultFor, stepRefusedText, unsupportedStepCopy } from './run-state';
import { apiV1Base } from '../utils/api-base';
import { createAddressRunClient, type AddressRunClient } from './address-client';
import type { AddressDraft } from './address';
import { AddressSurface } from './AddressSurface';
import { CheckInSurface } from './CheckInSurface';
import { DoorSurface, type DoorUploadResult } from './DoorSurface';
import { readVision, shopFrontRetakeText, visionBlurredText, visionRefusal, visionRefusalText, visionSeenText } from './vision';
import { DOOR_DOCUMENT_TYPE, doorPhotoLimits } from './door';
import { VisitBookedSurface, VisitSurface } from './VisitSurface';
import { DisputeSurface } from './DisputeSurface';
import { disputeClaimFor } from './dispute';
import { placeWordFor, visitWaitFor, type VisitDraft, type VisitWait } from './visit';
import { buildCheckInBody, checkInOutcomeCopy, type CheckInBurst } from './check-in';
import {
  Centered, CopyCtx, FieldRow, primerTokens, PrimaryButton, ResultFocus, SecondaryButton, Spinner, ThemeCtx, humanise, normaliseField, useCopy, useTheme, validateFieldValue,
} from './ui';


export interface FlowRunnerProps {
  options: RunFlowOptions;
  onResult: (result: FlowRunResult) => void;
  onError: (error: FlowError) => void;
}

export function FlowRunner({ options, onResult, onError }: FlowRunnerProps) {
  const clientRef = useRef(createFlowsClient(options));
  // The run-scoped address routes (reference data, consents).
  const addressApiRef = useRef<AddressRunClient>(createAddressRunClient(options));
  const [view, setView] = useState<FlowRunView | null>(null);
  const [busy, setBusy] = useState(false);
  // Contextual copy shown under the full-page spinner while busy. Set alongside
  // setBusy(true) at the call sites that know what they're waiting on; reset in
  // the matching finally so the next wait starts from the generic default.
  const [busyMessage, setBusyMessage] = useState<string>('Verifying');
  const [busySubtitle, setBusySubtitle] = useState<string | undefined>('This only takes a moment.');
  const [captureSession, setCaptureSession] = useState<CaptureSessionData | null>(null);
  // Per-field server validation errors from the last advance(). Cleared on the
  // next success so a recovered form does not show stale highlights.
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // What the person had entered on a location step when it was submitted.
  // Kept up here, above the busy switch: the surface unmounts for the loading
  // screen, and a server `invalid_input` brings the same step back. Without
  // this the descriptors, the fix and the photo would all be lost for one bad
  // field. Cleared as soon as an advance succeeds.
  const locationDraftRef = useRef<{ stepKey: string; draft: LocationDraft } | null>(null);
  // The same for an address step, for the same reason.
  const addressDraftRef = useRef<{ stepKey: string; draft: AddressDraft } | null>(null);
  // The same for a visit step. It holds the phone number only in memory,
  // and only until the next advance succeeds.
  const visitDraftRef = useRef<{ stepKey: string; draft: VisitDraft } | null>(null);
  // The burst of a check-in whose selfie is running: set when the check-in
  // starts its face capture, read when the capture completes.
  const checkInBurstRef = useRef<CheckInBurst | null>(null);
  // What the server decided for the check-in just submitted (`check_in` on
  // the advance response): shown once, before whatever comes next.
  const [checkInOutcome, setCheckInOutcome] = useState<CheckInOutcome | null>(null);
  // A check-in or door submit the server refused (a bad burst, no session, a
  // busy or ended window): shown on the step it belongs to after a re-read,
  // instead of ending the run.
  const [stepNotice, setStepNotice] = useState<{ stepKey: string; text: string } | null>(null);
  // The view as of the last render, for the advance callback.
  const viewRef = useRef<FlowRunView | null>(null);
  viewRef.current = view;

  // Resolve the active theme from the merged appearance: the developer's SDK-init
  // `appearance` over the operator's dashboard appearance (branding) over the
  // built-in default. Inject the brand fonts once (custom fontCss if supplied).
  // Legacy single primary_color folds in as the lowest-priority colour so
  // existing branding still drives the runner when no full appearance is set.
  const legacyColor: FlowAppearance | undefined = view?.branding?.primary_color
    ? { colors: { primary: view.branding.primary_color } } : undefined;
  const appearance = mergeAppearance(
    options.appearance,
    mergeAppearance(view?.branding?.appearance ?? undefined, legacyColor),
  );
  const theme = useFlowTheme(appearance);
  // Inject from the MERGED appearance (not just SDK-init) so an operator's
  // dashboard fontCss — which arrives with the run — is loaded too.
  useEffect(() => { injectBrandFonts(appearance); }, [appearance?.typography?.fontCss]);

  // Resolve the active copy the same way as appearance: the developer's SDK-init
  // `copy` over the operator's dashboard copy (branding) over the built-in
  // defaults. Provided via CopyCtx; every surface reads it through useCopy().
  const copy = mergeCopy(options.copy, view?.branding?.copy ?? undefined);
  // Stable handle to the latest resolved copy so the busy-message set-sites in
  // the existing callbacks can read overrides without widening their dependency
  // lists (which would otherwise re-run the init effect on every transition).
  const copyRef = useRef<FlowCopy | undefined>(copy);
  copyRef.current = copy;

  const fail = useCallback((err: unknown) => {
    onError(err instanceof FlowError ? err : new FlowError('unknown', err instanceof Error ? err.message : txt(copyRef.current?.errors?.generic, 'Unknown error')));
  }, [onError]);

  const advance = useCallback(async (inputs: Record<string, unknown> = {}) => {
    setBusyMessage(txt(copyRef.current?.loading?.verifying, 'Verifying'));
    setBusySubtitle('This only takes a moment.');
    setBusy(true);
    try {
      const next = await clientRef.current.advance(inputs);
      if (next.check_in && typeof next.check_in.message_key === 'string') setCheckInOutcome(next.check_in);
      locationDraftRef.current = null;
      addressDraftRef.current = null;
      visitDraftRef.current = null;
      // DR-19: the last photo of a shop did not show the shop front. Nothing
      // counted; the step asks again, with the reason on it.
      const retake = next.door?.outcome === 'retake';
      setStepNotice(retake ? { stepKey: next.flowRun.cursorStepId ?? '', text: shopFrontRetakeText(copyRef.current?.door) } : null);
      setView(next);
      setFieldErrors({});
    } catch (e) {
      // A refused check-in or door submit is the step's to show, not the
      // run's end: re-read the run and say so on whatever step it is at.
      const pending = viewRef.current?.flowRun.pendingAction;
      if (pending?.kind === 'capture' && (pending.capture === 'check_in' || pending.capture === 'door') && isStepRefusal(e)) {
        try {
          const fresh = await clientRef.current.get();
          setStepNotice({ stepKey: fresh.flowRun.cursorStepId ?? '', text: stepRefusedText(e, copyRef.current) });
          setView(fresh);
        } catch (e2) {
          fail(e2);
        }
        return;
      }
      // Server form validation: surface per-field errors inline instead of
      // terminating the run via onError. Other FlowErrors propagate.
      if (e instanceof FlowError && e.code === 'invalid_input' && e.details?.errors) {
        const next: Record<string, string> = {};
        for (const item of e.details.errors) next[item.field_key] = item.message;
        setFieldErrors(next);
        return;
      }
      fail(e);
    } finally {
      setBusy(false);
    }
  }, [fail]);

  // Initial state load + auto-start if the run was just created.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const v = await clientRef.current.get();
        if (cancelled) return;
        setView(v);
        if (v.flowRun.state === 'pending' && !v.flowRun.pendingAction) {
          await advance();
        }
      } catch (e) { if (!cancelled) fail(e); }
    })();
    return () => { cancelled = true; };
  }, [advance, fail]);

  // Device Trust: no camera and nothing to ask the subject. Collect the
  // browser's integrity signals and post them with the step's nonce; a stale
  // nonce or an already-settled step re-reads the run. Keyed on the nonce so
  // each parked device step is submitted once (and not cancelled on cleanup,
  // which would leave the runner spinning on a step the server has settled).
  const deviceNonceRef = useRef<string | null>(null);
  const pending = view?.flowRun.pendingAction;
  const deviceNonce = pending?.kind === 'capture' && pending.capture === 'device' ? pending.nonce : undefined;
  useEffect(() => {
    if (!deviceNonce || deviceNonceRef.current === deviceNonce) return;
    deviceNonceRef.current = deviceNonce;
    setBusyMessage('Checking your device');
    setBusySubtitle('This only takes a moment.');
    setBusy(true);
    (async () => {
      try {
        // Collect only once the page is in front of the person: a background
        // tab reads as hidden/unfocused and costs the device up to 40 points.
        await waitForForeground();
        const signals = await collectWebIntegritySignals();
        setView(await clientRef.current.submitDeviceSignals(deviceNonce, signals as unknown as Record<string, unknown>));
      } catch (e) {
        if (e instanceof FlowError && deviceSignalsNeedsReload(e.serverCode)) {
          try { setView(await clientRef.current.get()); } catch (e2) { fail(e2); }
        } else {
          fail(e);
        }
      } finally {
        setBusy(false);
      }
    })();
  }, [deviceNonce, fail]);


  // Wrap the whole rendered tree so every component can read the theme. The
  // render branches below are unchanged in control flow; only chrome differs.
  return (
    <ThemeCtx.Provider value={theme}>
      <CopyCtx.Provider value={copy}>
      <RunnerBody
        view={view}
        busy={busy}
        busyMessage={busyMessage}
        busySubtitle={busySubtitle}
        captureSession={captureSession}
        options={options}
        fieldErrors={fieldErrors}
        locationDraftRef={locationDraftRef}
        addressDraftRef={addressDraftRef}
        visitDraftRef={visitDraftRef}
        checkInBurstRef={checkInBurstRef}
        checkInOutcome={checkInOutcome}
        stepNotice={stepNotice}
        onCheckInOutcomeSeen={() => setCheckInOutcome(null)}
        addressApi={addressApiRef.current}
        clientRef={clientRef}
        advance={advance}
        fail={fail}
        setView={setView}
        setBusy={setBusy}
        setBusyMessage={setBusyMessage}
        setBusySubtitle={setBusySubtitle}
        setCaptureSession={setCaptureSession}
        onResult={onResult}
      />
      </CopyCtx.Provider>
    </ThemeCtx.Provider>
  );
}

// Render body split out so the ThemeCtx.Provider wraps every branch (including
// the early returns). Pure presentation + the existing handler wiring; no
// control-flow changes from the original FlowRunner.
function RunnerBody({
  view, busy, busyMessage, busySubtitle, captureSession, options, fieldErrors, locationDraftRef, addressDraftRef, visitDraftRef, addressApi, checkInBurstRef, checkInOutcome, stepNotice, onCheckInOutcomeSeen,
  clientRef, advance, fail, setView, setBusy, setBusyMessage, setBusySubtitle, setCaptureSession, onResult,
}: {
  view: FlowRunView | null;
  busy: boolean;
  busyMessage: string;
  busySubtitle: string | undefined;
  captureSession: CaptureSessionData | null;
  options: RunFlowOptions;
  fieldErrors: Record<string, string>;
  locationDraftRef: React.MutableRefObject<{ stepKey: string; draft: LocationDraft } | null>;
  addressDraftRef: React.MutableRefObject<{ stepKey: string; draft: AddressDraft } | null>;
  visitDraftRef: React.MutableRefObject<{ stepKey: string; draft: VisitDraft } | null>;
  addressApi: AddressRunClient;
  checkInBurstRef: React.MutableRefObject<CheckInBurst | null>;
  checkInOutcome: CheckInOutcome | null;
  stepNotice: { stepKey: string; text: string } | null;
  onCheckInOutcomeSeen: () => void;
  clientRef: React.MutableRefObject<ReturnType<typeof createFlowsClient>>;
  advance: (inputs?: Record<string, unknown>) => Promise<void>;
  fail: (err: unknown) => void;
  setView: React.Dispatch<React.SetStateAction<FlowRunView | null>>;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setBusyMessage: React.Dispatch<React.SetStateAction<string>>;
  setBusySubtitle: React.Dispatch<React.SetStateAction<string | undefined>>;
  setCaptureSession: React.Dispatch<React.SetStateAction<CaptureSessionData | null>>;
  onResult: (result: FlowRunResult) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  // "This is wrong" open on the end screen (15.5).
  const [disputing, setDisputing] = useState(false);
  if (!view) return <LoadingScreen primary={t.primary} title={txt(copy?.loading?.default, 'Loading')} />;

  // Code first (BRAND-v1): the developer's logo and name over the dashboard's.
  const brand = codeFirstBranding(view.branding, options);
  const primary = t.primary;

  // A check-in just submitted: its result first, in the server's words with
  // the SDK-44 rule (received and reviewed, never passed), then on.
  if (checkInOutcome && !busy) {
    const o = checkInOutcomeCopy(checkInOutcome.result, checkInOutcome.message_key, copy?.checkIn);
    return (
      // Cancel means what it means on every other screen: cancel the run.
      // Continue is the way on.
      <Frame brand={brand} onCancel={() => {
        onCheckInOutcomeSeen();
        void clientRef.current.cancel().then(setView).catch(fail);
        options.onCancel?.();
      }}>
        <ResultFocus title={o.title} subtitle={o.body}>
          <PrimaryButton color={primary} onClick={onCheckInOutcomeSeen}>{txt(copy?.buttons?.continue, 'Continue')}</PrimaryButton>
        </ResultFocus>
      </Frame>
    );
  }

  // A settled run (terminal, or held for review) shows its end screen, and
  // the result goes back when the person taps Done, as on iOS and Android.
  // It used to go back the moment the run settled, which unmounted the
  // runner before "Under review" or "You're verified" could be seen.
  if (isSettled(view)) {
    const claimId = disputeClaimFor(view);
    if (disputing && claimId) {
      return (
        <Frame brand={brand} onCancel={() => setDisputing(false)}>
          <DisputeSurface
            color={primary}
            operator={brand?.display_name}
            onSend={(body) => addressApi.openDispute({ claim_id: claimId, ...body })}
            onDone={() => onResult(resultFor(view))}
            onBack={() => setDisputing(false)}
          />
        </Frame>
      );
    }
    return <TerminalScreen view={view} brand={brand} primary={primary} onDone={() => onResult(resultFor(view))} onDispute={claimId ? () => setDisputing(true) : undefined} />;
  }

  // Face capture: hand off to the existing engine; advance with the produced refs.
  if (captureSession) {
    return (
      <VerificationCaptureEngine
        sessionData={captureSession}
        environment={view.flowRun.environment === 'sandbox' ? 'sandbox' : 'production'}
        apiBaseUrl={options.apiBaseUrl ? apiV1Base(options.apiBaseUrl) : undefined}
        // BRAND-v1: the engine resolves the capture theme itself from the
        // code appearance/copy and the run view's branding (dashboard).
        appearance={options.appearance}
        copy={options.copy}
        branding={brand}
        // The face primer was the step before this: go straight to the camera
        // (native does primer -> camera, never a second intro).
        showIntro={false}
        // Back on the capture screen cancels the run, as on iOS and Android
        // (their capture screen reports userCancelled and the runner cancels).
        onCancel={() => {
          setCaptureSession(null);
          checkInBurstRef.current = null;
          void clientRef.current.cancel().then(setView).catch(fail);
          options.onCancel?.();
        }}
        onComplete={(result) => {
          const identityId = (result as { identity_id?: string }).identity_id;
          setCaptureSession(null);
          // A check-in's selfie: submit the burst with the face session
          // (spec 16.3). Every other face capture advances as before.
          const burst = checkInBurstRef.current;
          if (burst) {
            checkInBurstRef.current = null;
            void advance(buildCheckInBody(burst, captureSession.session_id));
            return;
          }
          void advance({ sessionId: captureSession.session_id, identityId });
        }}
        onError={(msg) => { setCaptureSession(null); checkInBurstRef.current = null; fail(new FlowError('provider_unavailable', msg)); }}
      />
    );
  }

  const action = view.flowRun.pendingAction;
  if (busy || !action) return <LoadingScreen primary={primary} brand={brand} title={busyMessage} subtitle={busySubtitle} />;
  // Device Trust has no surface: the effect in FlowRunner posts the signals.
  if (action.kind === 'capture' && action.capture === 'device') {
    return <LoadingScreen primary={primary} brand={brand} title="Checking your device" subtitle="This only takes a moment." />;
  }
  // A draft belongs to the step it was entered on, and to no other.
  const stepKey = view.flowRun.cursorStepId ?? '';

  return (
    <Frame brand={brand} onCancel={() => {
      void clientRef.current.cancel().then(setView).catch(fail);
      options.onCancel?.();
    }}>
      <Surface
        action={action}
        primary={primary}
        busy={busy}
        fieldErrors={fieldErrors}
        stepKey={stepKey}
        notice={stepNotice?.stepKey === stepKey ? stepNotice.text : undefined}
        locationDraft={locationDraftRef.current?.stepKey === stepKey ? locationDraftRef.current.draft : undefined}
        onLocationDraft={(draft) => { locationDraftRef.current = { stepKey, draft }; }}
        addressDraft={addressDraftRef.current?.stepKey === stepKey ? addressDraftRef.current.draft : undefined}
        onAddressDraft={(draft) => { addressDraftRef.current = { stepKey, draft }; }}
        visitDraft={visitDraftRef.current?.stepKey === stepKey ? visitDraftRef.current.draft : undefined}
        onVisitDraft={(draft) => { visitDraftRef.current = { stepKey, draft }; }}
        visitWait={visitWaitFor(view)}
        placeWord={placeWordFor(view) ?? undefined}
        addressApi={addressApi}
        // The photo of the building on a location step. Deliberately not the
        // document path below: no loading screen, no advance, and a failure
        // is the surface's to report, never the run's.
        onUploadFrontage={async (data, captureMethod) => {
          const r = await clientRef.current.uploadDocument({
            data, mimeType: 'image/jpeg', side: 'single', documentType: FRONTAGE_DOCUMENT_TYPE, captureMethod,
          });
          if (r.status === 'failed' || !r.document_id) throw new FlowError('unknown', r.message ?? 'The photo was not stored');
          return { documentId: r.document_id, vision: readVision(r.vision) };
        }}
        // A door photo: stored on its own, like the frontage photo, as each
        // shutter is pressed. The step advances once with the stored ids.
        onUploadDoor={async (data) => {
          const r = await clientRef.current.uploadDocument({
            data, mimeType: 'image/jpeg', side: 'single', documentType: DOOR_DOCUMENT_TYPE, captureMethod: 'camera',
          });
          if (r.status === 'failed' || !r.document_id) throw new FlowError('unknown', r.message ?? 'The photo was not stored');
          return { documentId: r.document_id, vision: readVision(r.vision) };
        }}
        onCancel={() => void clientRef.current.cancel().then(setView).catch(fail)}
        onStartFace={async (toolId, checkInBurst) => {
          setBusy(true);
          checkInBurstRef.current = checkInBurst ?? null;
          try {
            // Same-device proof for a Device Trust check earlier in the run (never blocks).
            const deviceBinding = await collectDeviceBinding(collectWebIntegritySignals);
            const s = checkInBurst
              ? await clientRef.current.initSession(toolId, deviceBinding, 'check_in')
              : await clientRef.current.initSession(toolId, deviceBinding);
            setCaptureSession({
              session_id: s.session_id, session_token: s.session_token, nonce: s.nonce,
              policy: s.policy as CaptureSessionData['policy'],
              upload: s.upload as CaptureSessionData['upload'],
              geometric_coherence: (s.geometric_coherence as CaptureSessionData['geometric_coherence']) ?? null,
              // Passed through as sent; the capture engine decodes it.
              evidence: (s.evidence as CaptureSessionData['evidence']) ?? null,
            });
          } catch (e) { checkInBurstRef.current = null; fail(e); } finally { setBusy(false); }
        }}
        onSubmitForm={(values) => void advance(values)}
        onSubmitConsent={() => void advance()}
        documentCaptureSurface={options.mode === 'hosted' ? 'hosted_flow_document_camera' : 'sdk_flow_document_camera'}
        onUploadDocument={async (data, mimeType, documentType, captureMethod, captureSource) => {
          setBusyMessage(txt(copy?.loading?.submittingDocument, 'Submitting your document…'));
          setBusySubtitle(undefined);
          setBusy(true);
          try {
            const r = await clientRef.current.uploadDocument({
              data, mimeType, side: 'single', documentType, captureMethod,
              // Camera captures carry the camera's capture-source evidence (G03).
              ...(captureMethod === 'camera' && captureSource ? { captureSource } : {}),
            });
            if (r.status === 'failed') {
              // 'incomplete' is neither a provider outage nor an unreadable
              // document: the bytes arrived cut short, so nothing upstream is
              // wrong and the photo was never the problem. Sending the same
              // file again is the remedy; a retake is not.
              const message = r.reason === 'provider'
                ? txt(copy?.errors?.providerUnavailable, 'Verification is temporarily unavailable.')
                : r.reason === 'incomplete'
                ? (r.message ?? txt(copy?.errors?.documentIncomplete,
                    'That image did not upload completely. Check your connection and send it again.'))
                : r.reason === 'too_large'
                ? (r.message ?? txt(copy?.errors?.documentUnreadable, 'That image is too large. Please use a smaller file.'))
                : txt(copy?.errors?.documentUnreadable, "We couldn't read that document. Please retake it.");
              fail(new FlowError(r.reason === 'provider' ? 'provider_unavailable' : 'unknown', message));
              return;
            }
            await advance({ document_id: r.document_id });
          } catch (e) { fail(e); } finally { setBusy(false); }
        }}
        onUnsupported={() => fail(new FlowError('unsupported_action', `Unsupported pendingAction.kind: ${action.kind}`))}
        onRetry={() => void clientRef.current.get().then(setView).catch(fail)}
      />
    </Frame>
  );
}

// ─── Surfaces ────────────────────────────────────────────────────────────────

interface SurfaceProps {
  action: PendingAction;
  primary: string;
  busy: boolean;
  fieldErrors: Record<string, string>;
  /** The run's current step, so per-step state never leaks into the next one. */
  stepKey: string;
  /** Why the server refused the last check-in or door submit on this step. */
  notice?: string;
  /** What was entered on this location step before a rejected submit. */
  locationDraft?: LocationDraft;
  onLocationDraft: (draft: LocationDraft) => void;
  /** What was entered on this address step before a rejected submit. */
  addressDraft?: AddressDraft;
  onAddressDraft: (draft: AddressDraft) => void;
  /** What was entered on this visit step before a rejected submit. */
  visitDraft?: VisitDraft;
  onVisitDraft: (draft: VisitDraft) => void;
  /** The visit the run waits on, when the server serves its waiting screen for one. */
  visitWait: VisitWait | null;
  /** "home" or "shop", from the run's address step. */
  placeWord?: string;
  /** The run-scoped address routes. */
  addressApi: AddressRunClient;
  /** Store a location step's frontage photo (base64 JPEG); resolves to its document id. */
  onUploadFrontage: (base64: string, captureMethod: 'camera' | 'upload') => Promise<string | DoorUploadResult>;
  /** Store one door photo (base64 JPEG, from the live camera); resolves to its document id and the vision result. */
  onUploadDoor: (base64: string) => Promise<DoorUploadResult>;
  /** Start a face capture; with a burst, it is a check-in's selfie. */
  onStartFace: (toolId?: string, checkInBurst?: CheckInBurst) => void;
  onSubmitForm: (values: Record<string, unknown>) => void;
  onSubmitConsent: () => void;
  onUploadDocument: (base64: string, mimeType: string, documentType?: string, captureMethod?: 'camera' | 'upload', captureSource?: CaptureSourceEvidence | null) => void;
  /** Surface name for the document camera's capture-source evidence. */
  documentCaptureSurface: string;
  onCancel: () => void;
  onUnsupported: () => void;
  /** Re-read the run (the unsupported-step screen's Try again). */
  onRetry: () => void;
}

function Surface(props: SurfaceProps) {
  const { action } = props;
  if (action.kind === 'capture' && action.capture === 'face') {
    return <FacePrimer color={props.primary} busy={props.busy} onStart={() => props.onStartFace(action.toolId)} />;
  }
  if (action.kind === 'capture' && action.capture === 'form') {
    return <FormSurface fields={action.fields} color={props.primary} busy={props.busy} serverErrors={props.fieldErrors} onSubmit={props.onSubmitForm} />;
  }
  if (action.kind === 'capture' && action.capture === 'location') {
    return <LocationSurface
      key={props.stepKey}
      action={action}
      color={props.primary}
      busy={props.busy}
      serverErrors={props.fieldErrors}
      draft={props.locationDraft}
      onDraft={props.onLocationDraft}
      onUploadFrontage={props.onUploadFrontage}
      onSubmit={props.onSubmitForm}
    />;
  }
  if (action.kind === 'capture' && action.capture === 'address') {
    return <AddressSurface
      key={props.stepKey}
      action={action}
      color={props.primary}
      busy={props.busy}
      serverErrors={props.fieldErrors}
      draft={props.addressDraft}
      onDraft={props.onAddressDraft}
      api={props.addressApi}
      onSubmit={props.onSubmitForm}
      onUnsupported={props.onUnsupported}
    />;
  }
  if (action.kind === 'capture' && action.capture === 'check_in') {
    return <CheckInSurface
      key={props.stepKey}
      color={props.primary}
      busy={props.busy}
      api={props.addressApi}
      notice={props.notice}
      subjectAddress={action.subject_address}
      operatorName={action.operator_name}
      onStartFace={(burst) => props.onStartFace(action.toolId, burst)}
    />;
  }
  if (action.kind === 'capture' && action.capture === 'door') {
    const limits = doorPhotoLimits(action);
    return <DoorSurface
      key={props.stepKey}
      minPhotos={limits.min}
      maxPhotos={limits.max}
      color={props.primary}
      busy={props.busy}
      api={props.addressApi}
      notice={props.notice}
      onUpload={props.onUploadDoor}
      onSubmit={props.onSubmitForm}
    />;
  }
  if (action.kind === 'capture' && action.capture === 'visit') {
    return <VisitSurface
      key={props.stepKey}
      action={action}
      color={props.primary}
      busy={props.busy}
      serverErrors={props.fieldErrors}
      api={props.addressApi}
      draft={props.visitDraft}
      onDraft={props.onVisitDraft}
      placeWord={props.placeWord}
      onSubmit={props.onSubmitForm}
    />;
  }
  if (action.kind === 'capture' && action.capture === 'id_number') {
    return <IdNumberSurface idTypes={action.idTypes ?? []} color={props.primary} busy={props.busy} onSubmit={props.onSubmitForm} />;
  }
  if (action.kind === 'capture' && action.capture === 'document') {
    return <DocumentSurface
      documentCategory={action.documentCategory}
      documentTypes={action.documentTypes ?? []}
      camera={action.camera}
      captureMethods={action.captureMethods}
      captureHints={action.captureHints}
      color={props.primary}
      busy={props.busy}
      captureSurface={props.documentCaptureSurface}
      onUpload={props.onUploadDocument}
    />;
  }
  // The run waits on a booked visit: the booked screen, in place of the
  // server's generic waiting screen. Its button is the same advance.
  if (action.kind === 'info' && props.visitWait) {
    return <VisitBookedSurface wait={props.visitWait} color={props.primary} busy={props.busy} onCheckAgain={props.onSubmitConsent} changeApi={props.addressApi} />;
  }
  if (action.kind === 'info') {
    return <InfoSurface action={action} color={props.primary} busy={props.busy} onAdvance={props.onSubmitConsent} onCancel={props.onCancel} />;
  }
  if (action.kind === 'redirect_to_consent') {
    return <ConsentSurface consentUrl={action.consentUrl} color={props.primary} busy={props.busy} onConfirm={props.onSubmitConsent} />;
  }
  // A kind this SDK version does not know: report it once (per the spec) and
  // show a retry screen rather than nothing.
  return <UnsupportedSurface kind={(action as { kind?: string }).kind} color={props.primary} onReport={props.onUnsupported} onRetry={props.onRetry} />;
}

/**
 * Shown for a pending action this SDK version cannot render. Reports
 * `unsupported_action` once per kind (never during render) and offers a
 * retry that re-reads the run, so the person never sees a blank screen.
 */
export function UnsupportedSurface({ kind, color, onReport, onRetry }: { kind?: string; color: string; onReport: () => void; onRetry: () => void }) {
  const copy = useCopy();
  const reportRef = useRef(onReport);
  reportRef.current = onReport;
  useEffect(() => { reportRef.current(); }, [kind]);
  const c = unsupportedStepCopy(copy);
  return (
    <Centered title={c.title} subtitle={c.body}>
      <PrimaryButton color={color} onClick={onRetry}>{c.retry}</PrimaryButton>
    </Centered>
  );
}

function FacePrimer({ color, busy, onStart }: { color: string; busy: boolean; onStart: () => void }) {
  const t = useTheme();
  const copy = useCopy();
  return (
    <FacePrimerBody
      tokens={primerTokens(t, color)}
      busy={busy}
      title={txt(copy?.face?.title, FACE_PRIMER_COPY.title)}
      body={txt(copy?.face?.body, FACE_PRIMER_COPY.body)}
      start={txt(copy?.face?.start, FACE_PRIMER_COPY.start)}
      onStart={onStart}
    />
  );
}


/** What a location step holds when it is submitted: see LocationSurface. */
export interface LocationDraft {
  /** Descriptor values, as typed. */
  values: Record<string, string | boolean>;
  /** The best fix held, whether or not it was sent. */
  fix: PositionFix | null;
  /** The state the screen was in. */
  state: LocationState;
  /** Id of the frontage photo, once it has uploaded. */
  frontageDocumentId?: string | null;
  /** Whether Continue has already asked for the frontage photo once. */
  frontageAsked?: boolean;
}

/** Where the frontage photo is: not added, on its way, stored, or not stored. */
export type FrontageStatus = 'idle' | 'uploading' | 'done' | 'failed';

/**
 * Location capture: one foreground reading (the "here now" burst).
 *
 * The governing rule is that this surface NEVER traps the person. A denied
 * permission, a device that cannot get a fix, a browser with no geolocation,
 * a page that is not secure: every one of those still submits and continues,
 * without coordinates. So the continue button is never disabled by the
 * location state.
 *
 * The browser's permission prompt is never the first thing the person sees,
 * and the Geolocation API is never called before they press "Share my
 * location": not even when the permission is already granted. A permission
 * already denied says so and does not ask again. Once a fix is held, sending
 * it is still a choice: "Continue without location" stays on offer.
 *
 * Pressing Enter in a descriptor field never shares, skips or cuts a sample
 * short. Before the person has chosen, and while sampling, only the buttons
 * move the step on.
 *
 * The runner swaps this surface for the loading screen while it submits, so
 * the surface hands over a `draft` of what was entered (`onDraft`) just
 * before `onSubmit`. If the server rejects a field the same step comes back
 * and the draft is restored: the descriptors, the fix and the state it was
 * in, so one bad field never costs the person their location.
 *
 * When the step asks for a frontage photo (`requireFrontagePhoto`) the screen
 * offers one row for it. The photo is downscaled, uploaded on its own through
 * `onUploadFrontage` and its id sent as `frontage_document_id`. It has its
 * own status line and never touches the location's. Continue asks for it
 * once and then lets the person through without it; a Continue pressed while
 * the upload is in flight waits for it, up to FRONTAGE_SUBMIT_WAIT_MS.
 *
 * `env` is the browser seam (geolocation, secure context, permissions) and
 * `preparePhoto` the image seam (decode, downscale, encode), for tests.
 */
export function LocationSurface({ action, color, busy, serverErrors, onSubmit, draft, onDraft, onUploadFrontage, preparePhoto, env }: {
  action: Extract<PendingAction, { kind: 'capture'; capture: 'location' }>;
  color: string; busy: boolean;
  serverErrors: Record<string, string>;
  onSubmit: (values: Record<string, string | number | boolean>) => void;
  draft?: LocationDraft;
  onDraft?: (draft: LocationDraft) => void;
  /** Store the photo (base64 JPEG) and resolve to its document id. Without it no photo is offered. */
  onUploadFrontage?: (base64: string, captureMethod: 'camera' | 'upload') => Promise<string | DoorUploadResult>;
  preparePhoto?: (file: Blob) => Promise<string>;
  env?: LocationEnv;
}) {
  const envRef = useRef<LocationEnv | null>(null);
  if (!envRef.current) envRef.current = env ?? readLocationEnv();
  const normalised = useMemo(() => (action.descriptorFields ?? []).map(normaliseField), [action.descriptorFields]);
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const out: Record<string, string | boolean> = {};
    for (const f of normalised) {
      if (f.initial !== undefined) out[f.key] = typeof f.initial === 'boolean' ? f.initial : String(f.initial);
      else out[f.key] = f.type === 'checkbox' ? false : '';
    }
    return draft ? { ...out, ...draft.values } : out;
  });
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const [state, setState] = useState<LocationState>(() => {
    const initial = initialLocationState(envRef.current!);
    if (!draft) return initial;
    // A fix that came back is held. A sample that was still running was
    // stopped by the submit, so without a fix the person is asked afresh.
    if (draft.fix) return 'ready';
    return draft.state === 'acquiring' || draft.state === 'ready' ? initial : draft.state;
  });
  const [fix, setFix] = useState<PositionFix | null>(draft?.fix ?? null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const samplerRef = useRef<{ cancel: () => void } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  // Set when a failed validation should move focus to the first invalid field.
  const focusInvalidRef = useRef(false);
  // Set when the person pressed a button that is about to leave the screen
  // (share, try again), so focus moves to the status line instead of being
  // dropped. Never set by a background change: that would pull focus out of
  // a field they are typing in.
  const focusStatusRef = useRef(false);
  const actionRef = useRef(action);
  actionRef.current = action;
  const fixRef = useRef(fix);
  fixRef.current = fix;

  // The frontage photo. The id and the upload in flight live in refs because
  // Continue reads them after an await; the status is what the row shows.
  const offerFrontage = action.requireFrontagePhoto === true && onUploadFrontage !== undefined;
  const [frontageStatus, setFrontageStatus] = useState<FrontageStatus>(draft?.frontageDocumentId ? 'done' : 'idle');
  const [frontageAsked, setFrontageAsked] = useState(draft?.frontageAsked === true);
  // The vision check's line for the photo: what it saw, or why it refused it.
  const [frontageNote, setFrontageNote] = useState<string | null>(null);
  const visionCopy = useCopy();
  const copyRef = useRef(visionCopy);
  copyRef.current = visionCopy;
  const frontageAskedRef = useRef(frontageAsked);
  const frontageIdRef = useRef<string | null>(draft?.frontageDocumentId ?? null);
  // Resolves to the document id, or null when the photo could not be stored.
  const frontageUploadRef = useRef<Promise<string | null> | null>(null);
  const frontageGenRef = useRef(0);
  const frontageButtonRef = useRef<HTMLButtonElement>(null);
  const pickerOpenedAtRef = useRef<number | undefined>(undefined);
  // True while Continue is waiting on an upload: the screen is held like a submit.
  const [waiting, setWaiting] = useState(false);
  const waitingRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    // After this the step has changed: a late upload must not touch anything.
    return () => { mountedRef.current = false; };
  }, []);

  const askForFrontage = () => {
    frontageAskedRef.current = true;
    setFrontageAsked(true);
    // The button is described by its hint, so focusing it reads the ask out.
    frontageButtonRef.current?.focus();
  };

  const pickFrontage = (file: File, captureSupported: boolean) => {
    if (!onUploadFrontage || frontageUploadRef.current) return;
    const gen = ++frontageGenRef.current;
    const captureMethod = frontageCaptureMethod({
      captureSupported, fileLastModified: file.lastModified, pickerOpenedAt: pickerOpenedAtRef.current,
    });
    frontageIdRef.current = null;
    setFrontageStatus('uploading');
    setFrontageNote(null);
    // What the vision check said about this photo: what it saw, or why it refused it.
    let note: string | null = null;
    const upload: Promise<string | null> = (async () => {
      try {
        const base64 = await (preparePhoto ?? prepareFrontagePhoto)(file);
        const r = await onUploadFrontage(base64, captureMethod);
        if (typeof r === 'string') return r || null;
        note = [visionSeenText(r.vision, copyRef.current?.door), visionBlurredText(r.vision, copyRef.current?.door)].filter(Boolean).join(' ') || null;
        return r.documentId || null;
      } catch (e) {
        // A refusal of the vision check is said in words; the photo can be taken again.
        const refused = visionRefusal(e);
        note = refused ? visionRefusalText(refused, copyRef.current?.door) : null;
        return null;
      }
    })();
    frontageUploadRef.current = upload;
    void upload.then((id) => {
      if (!mountedRef.current || frontageGenRef.current !== gen) return;
      frontageUploadRef.current = null;
      frontageIdRef.current = id;
      setFrontageStatus(id ? 'done' : 'failed');
      setFrontageNote(note);
    });
  };

  const acquire = useCallback((fromUser: boolean) => {
    const geo = envRef.current?.geolocation;
    if (!geo) return;
    samplerRef.current?.cancel();
    focusStatusRef.current = fromUser;
    setFix(null);
    setState('acquiring');
    const { locationMaxWaitMs, locationAccuracyTargetM } = actionRef.current;
    const sampler = sampleBestFix(geo, { maxWaitMs: locationMaxWaitMs, accuracyTargetM: locationAccuracyTargetM }, setFix);
    samplerRef.current = sampler;
    void sampler.promise.then((r) => {
      if (samplerRef.current !== sampler) return;
      setFix(r.fix);
      setState(r.state);
    });
  }, []);

  // On entry: focus the heading so the new step is announced, or, when the
  // step came back with a field the server rejected, that field. Then read
  // the permission the browser already holds (it never prompts). Only a
  // denial changes anything: a permission already granted still waits for
  // the tap.
  useEffect(() => {
    const rejected = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (rejected) rejected.focus();
    else headingRef.current?.focus();
    let cancelled = false;
    if (stateRef.current === 'explain') {
      void queryLocationPermission(envRef.current!).then((permission) => {
        if (cancelled || stateRef.current !== 'explain') return;
        if (permission === 'denied') setState('denied');
      });
    }
    return () => { cancelled = true; samplerRef.current?.cancel(); samplerRef.current = null; };
  }, []);

  // After a failed validation, put the person on the first field to fix.
  useEffect(() => {
    if (!focusInvalidRef.current) return;
    focusInvalidRef.current = false;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [clientErrors]);

  useEffect(() => {
    if (!focusStatusRef.current || state === 'explain') return;
    focusStatusRef.current = false;
    statusRef.current?.focus();
  }, [state]);

  // `withFix` false is "Continue without location": the fix in hand stays here.
  const submit = async (withFix: boolean) => {
    if (waitingRef.current) return;
    const next: Record<string, string> = {};
    for (const f of normalised) {
      const err = validateFieldValue(f, values[f.key] ?? '');
      if (err) next[f.key] = err;
    }
    if (Object.keys(next).length > 0) { focusInvalidRef.current = true; setClientErrors(next); return; }
    const descriptors: Record<string, string | number | boolean> = {};
    for (const f of normalised) {
      const raw = values[f.key];
      if (f.type === 'checkbox') descriptors[f.key] = raw === true || raw === 'true';
      else if (f.type === 'number' && raw !== '' && raw !== undefined) descriptors[f.key] = Number(raw);
      else descriptors[f.key] = raw as string;
    }

    if (offerFrontage) {
      const upload = frontageUploadRef.current;
      if (upload) {
        // The photo is on its way: give it a bounded moment to land.
        waitingRef.current = true;
        setWaiting(true);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          upload.then((id) => ({ id, timedOut: false })),
          new Promise<{ id: null; timedOut: true }>((resolve) => {
            timer = setTimeout(() => resolve({ id: null, timedOut: true }), FRONTAGE_SUBMIT_WAIT_MS);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (!mountedRef.current) return;
        waitingRef.current = false;
        setWaiting(false);
        if (outcome.timedOut) {
          // Too slow to wait for. Whatever it does now is ignored.
          frontageGenRef.current++;
          frontageUploadRef.current = null;
          frontageIdRef.current = null;
          setFrontageStatus('failed');
        } else if (!outcome.id && !frontageAskedRef.current) {
          // It failed while they waited: say so once, on the row, and let the
          // next press through.
          askForFrontage();
          return;
        }
      } else if (!frontageIdRef.current && !frontageAskedRef.current) {
        // Asked for once. The next press continues without it.
        askForFrontage();
        return;
      }
    }

    samplerRef.current?.cancel();
    samplerRef.current = null;
    // The best reading so far, so continuing mid-sample still sends it.
    const held = fixRef.current;
    const frontageDocumentId = offerFrontage ? frontageIdRef.current : null;
    // Left with the runner first: it unmounts this surface to show progress.
    onDraft?.({ values, fix: held, state: stateRef.current, frontageDocumentId, frontageAsked: frontageAskedRef.current });
    onSubmit(buildLocationInputs({ fix: withFix ? held : null, descriptors, requestedRung: action.locationRung, frontageDocumentId }));
  };

  return (
    <LocationView
      state={state}
      accuracyM={fix?.accuracyM}
      hasFix={fix !== null}
      color={color}
      busy={busy || waiting}
      headingRef={headingRef}
      statusRef={statusRef}
      formRef={formRef}
      onShare={() => acquire(true)}
      onRetry={() => acquire(true)}
      onContinue={() => void submit(true)}
      onSkip={() => void submit(false)}
      frontage={offerFrontage ? {
        status: frontageStatus,
        note: frontageNote,
        asked: frontageAsked,
        buttonRef: frontageButtonRef,
        onOpen: () => { pickerOpenedAtRef.current = Date.now(); },
        onPick: pickFrontage,
      } : undefined}
    >
      {normalised.map((f) => (
        <FieldRow
          key={f.key}
          field={f}
          value={values[f.key] ?? (f.type === 'checkbox' ? false : '')}
          error={serverErrors[f.key] ?? clientErrors[f.key]}
          color={color}
          busy={busy || waiting}
          onChange={(v) => {
            setValues((p) => ({ ...p, [f.key]: v }));
            setClientErrors((p) => p[f.key] ? { ...p, [f.key]: '' } : p);
          }}
        />
      ))}
    </LocationView>
  );
}

/**
 * The location screen for one state: pure presentation, so every state can be
 * rendered and checked on its own. Colours and fonts come from the theme and
 * every string from `copy.location` (white-label), never from literals.
 * `children` are the descriptor fields, when the step asks for any.
 */
export function LocationView({ state, accuracyM, hasFix, color, busy, headingRef, statusRef, formRef, onShare, onRetry, onContinue, onSkip, frontage, children }: {
  state: LocationState;
  accuracyM?: number;
  hasFix: boolean;
  color: string; busy: boolean;
  headingRef?: React.Ref<HTMLHeadingElement>;
  statusRef?: React.Ref<HTMLDivElement>;
  formRef?: React.Ref<HTMLFormElement>;
  onShare: () => void;
  onRetry: () => void;
  /** Continue with whatever fix is held (none, when there is none). */
  onContinue: () => void;
  /** Continue without a location even when a fix is held. Defaults to onContinue. */
  onSkip?: () => void;
  /** The frontage photo row. Omitted when the step does not ask for a photo. */
  frontage?: {
    status: FrontageStatus;
    /** The vision check's line: what it saw (done), or the retake reason (failed). */
    note?: string | null;
    /** Continue has asked for the photo: the hint stands out. */
    asked?: boolean;
    buttonRef?: React.Ref<HTMLButtonElement>;
    /** The picker is about to open. */
    onOpen?: () => void;
    /** A file was chosen. `captureSupported`: the input implements `capture`. */
    onPick: (file: File, captureSupported: boolean) => void;
  };
  children?: React.ReactNode;
}) {
  const t = useTheme();
  const copy = useCopy();
  const titleId = useId();
  const subtitleId = useId();
  const frontageHintId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const status = statusFor(state, accuracyM, copy?.location);
  const toneColor = status.tone === 'ok' ? t.success : status.tone === 'warn' ? t.warning : t.muted;
  const skipLabel = txt(copy?.location?.skip, 'Continue without location');
  const continueLabel = busy ? txt(copy?.buttons?.submitting, 'Submitting…') : hasFix ? txt(copy?.buttons?.continue, 'Continue') : skipLabel;
  const skip = onSkip ?? onContinue;
  // Enter in a descriptor field is an implicit submit. It must not skip the
  // location before the person has chosen, nor cut a sample short: in those
  // two states only the buttons act.
  const buttonsOnly = state === 'explain' || state === 'acquiring';

  return (
    <form
      ref={formRef}
      aria-labelledby={titleId}
      aria-describedby={subtitleId}
      noValidate
      style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380 }}
      onSubmit={(e) => { e.preventDefault(); if (!buttonsOnly) onContinue(); }}
    >
      <div style={{ marginBottom: 2 }}>
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, letterSpacing: '-0.01em', outline: 'none' }}>
          {txt(copy?.location?.title, 'Confirm where you are')}
        </h1>
        <p id={subtitleId} style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>
          {txt(copy?.location?.subtitle, 'We read your location once, now, to confirm you are at this address. Nothing is tracked after this step.')}
        </p>
      </div>

      {/* Always in the tree, so a screen reader hears each change of state. */}
      <div
        ref={statusRef}
        role="status"
        aria-live="polite"
        tabIndex={-1}
        style={status.text ? {
          display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px',
          border: `1px solid ${t.border}`, borderRadius: t.radius, background: t.card,
          color: t.fg, fontFamily: t.fontBody, fontSize: 14, outline: 'none',
        } : { outline: 'none' }}
      >
        {status.text && (
          <>
            {state === 'acquiring' ? (
              <span aria-hidden="true" className="usesense-flow-locating" style={{
                flex: '0 0 16px', width: 16, height: 16, boxSizing: 'border-box', borderRadius: '50%',
                border: `2px solid ${t.border}`, borderTopColor: color,
              }}>
                <style>{LOCATING_CSS}</style>
              </span>
            ) : (
              <span aria-hidden="true" style={{ flex: '0 0 16px', textAlign: 'center', fontWeight: 700, color: toneColor }}>{state === 'ready' ? '✓' : '!'}</span>
            )}
            <span style={{ flex: 1 }}>{status.text}</span>
          </>
        )}
      </div>

      {canRetryLocation(state) && (
        <button
          type="button"
          onClick={onRetry}
          disabled={busy}
          style={{
            alignSelf: 'flex-start', background: 'none', border: 'none', padding: '6px 0', cursor: busy ? 'default' : 'pointer',
            color, fontFamily: t.fontBody, fontSize: 14, fontWeight: 600, textDecoration: 'underline',
          }}
        >
          {txt(copy?.location?.retry, txt(copy?.buttons?.tryAgain, 'Try again'))}
        </button>
      )}

      {children}

      {frontage && (() => {
        // Held while a photo uploads (one at a time) and while submitting.
        const held = busy || frontage.status === 'uploading';
        const line = frontage.status === 'uploading' ? { text: txt(copy?.location?.frontageUploading, 'Adding your photo…'), tone: t.muted }
          : frontage.status === 'done' ? { text: [txt(copy?.location?.frontageDone, 'Photo added.'), frontage.note].filter(Boolean).join(' '), tone: t.success }
          : frontage.status === 'failed' ? { text: frontage.note || txt(copy?.location?.frontageFailed, 'That photo did not upload. You can try again, or continue without it.'), tone: t.warning }
          : null;
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              tabIndex={-1}
              aria-hidden="true"
              disabled={held}
              onChange={(e) => {
                const input = e.currentTarget;
                const file = input.files?.[0];
                const captureSupported = 'capture' in input;
                // Cleared so choosing the same file again still fires.
                input.value = '';
                if (file) frontage.onPick(file, captureSupported);
              }}
            />
            <button
              ref={frontage.buttonRef}
              type="button"
              disabled={held}
              aria-describedby={frontageHintId}
              onClick={() => { frontage.onOpen?.(); fileRef.current?.click(); }}
              style={{
                background: t.card, color: t.fg, border: `1px solid ${t.border}`, borderRadius: t.buttonRadius, padding: '12px 16px',
                fontSize: 15, fontWeight: 600, fontFamily: t.fontBody, cursor: held ? 'default' : 'pointer', opacity: held ? 0.5 : 1, width: '100%',
              }}
            >
              {txt(copy?.location?.frontageLabel, 'Add a photo of the building')}
            </button>
            <span id={frontageHintId} style={{ color: frontage.asked && frontage.status !== 'done' ? t.warning : t.muted, fontWeight: frontage.asked && frontage.status !== 'done' ? 600 : 400, fontFamily: t.fontBody, fontSize: 12 }}>
              {txt(copy?.location?.frontageHint, 'A photo of the building is needed for this step. If you cannot take one, you can still continue.')}
            </span>
            {/* Its own live region: the photo never speaks through the location's. */}
            <div role="status" aria-live="polite" style={{ color: line?.tone ?? t.muted, fontFamily: t.fontBody, fontSize: 13, minHeight: line ? undefined : 0 }}>
              {line?.text ?? ''}
            </div>
          </div>
        );
      })()}

      {/* Never disabled by the location state: only an in-flight submit holds
          these, so nobody is stuck on a permission or a slow fix. */}
      {state === 'explain' ? (
        <>
          <PrimaryButton color={color} disabled={busy} onClick={onShare}>{txt(copy?.location?.allow, 'Share my location')}</PrimaryButton>
          <SecondaryButton disabled={busy} onClick={skip}>{skipLabel}</SecondaryButton>
        </>
      ) : (
        <>
          {/* While sampling this is a plain button, so only a press continues.
              Afterwards it is the form's submit button and Enter works too. */}
          <PrimaryButton color={color} disabled={busy} onClick={buttonsOnly ? onContinue : undefined}>{continueLabel}</PrimaryButton>
          {/* A fix in hand is offered, never imposed. */}
          {hasFix && <SecondaryButton disabled={busy} onClick={skip}>{skipLabel}</SecondaryButton>}
        </>
      )}
    </form>
  );
}

// The locating indicator turns; with reduced motion it stays a still ring.
const LOCATING_CSS = '.usesense-flow-locating{animation:usesense-flow-locating 0.9s linear infinite}'
  + '@keyframes usesense-flow-locating{to{transform:rotate(360deg)}}'
  + '@media (prefers-reduced-motion: reduce){.usesense-flow-locating{animation:none}}';

function FormSurface({ fields, color, busy, serverErrors, onSubmit }: {
  fields: (string | FormField)[]; color: string; busy: boolean;
  serverErrors: Record<string, string>;
  onSubmit: (values: Record<string, string | number | boolean>) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const normalised = useMemo(() => fields.map(normaliseField), [fields]);
  const initial = useMemo(() => {
    const out: Record<string, string | boolean> = {};
    for (const f of normalised) {
      if (f.initial !== undefined) out[f.key] = typeof f.initial === 'boolean' ? f.initial : String(f.initial);
      else if (f.type === 'checkbox') out[f.key] = false;
      else out[f.key] = '';
    }
    return out;
  }, [normalised]);
  const [values, setValues] = useState<Record<string, string | boolean>>(initial);
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const set = (k: string, v: string | boolean) => {
    setValues((p) => ({ ...p, [k]: v }));
    setClientErrors((p) => p[k] ? { ...p, [k]: '' } : p);
  };

  const submit = () => {
    const next: Record<string, string> = {};
    for (const f of normalised) {
      const err = validateFieldValue(f, values[f.key] ?? '');
      if (err) next[f.key] = err;
    }
    if (Object.keys(next).length > 0) { setClientErrors(next); return; }
    // Coerce by type so the server receives the right primitive.
    const out: Record<string, string | number | boolean> = {};
    for (const f of normalised) {
      const raw = values[f.key];
      if (f.type === 'checkbox') out[f.key] = raw === true || raw === 'true';
      else if (f.type === 'number' && raw !== '' && raw !== undefined) out[f.key] = Number(raw);
      else out[f.key] = raw as string;
    }
    onSubmit(out);
  };

  return (
    <form
      style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380 }}
      onSubmit={(e) => { e.preventDefault(); submit(); }}
    >
      <div style={{ marginBottom: 2 }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, letterSpacing: '-0.01em' }}>{txt(copy?.form?.title, 'A few details')}</h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>Please enter the information below to continue.</p>
      </div>
      {normalised.map((f) => (
        <FieldRow
          key={f.key}
          field={f}
          value={values[f.key] ?? (f.type === 'checkbox' ? false : '')}
          error={serverErrors[f.key] ?? clientErrors[f.key]}
          color={color}
          busy={busy}
          onChange={(v) => set(f.key, v)}
        />
      ))}
      <PrimaryButton color={color} disabled={busy}>{busy ? txt(copy?.buttons?.submitting, 'Submitting…') : txt(copy?.buttons?.continue, 'Continue')}</PrimaryButton>
    </form>
  );
}


/**
 * ID-number capture surface: an ID-type picker (one chip per allowed type, with
 * an optional hint) plus a single numeric/text input. Continue submits
 * `{ id_type, [field]: value }` through the same advance() path the form uses.
 * Mirrors the hosted IdNumberFlow copy + layout.
 */
function IdNumberSurface({ idTypes, color, busy, onSubmit }: {
  idTypes: IdTypeOption[]; color: string; busy: boolean;
  onSubmit: (values: Record<string, string | number | boolean>) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const [chosen, setChosen] = useState<string | null>(idTypes.length === 1 ? idTypes[0].value : null);
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);
  const selected = idTypes.find((it) => it.value === chosen) ?? null;
  const tooShort = selected?.maxLength ? value.trim().length < selected.maxLength : value.trim().length === 0;
  const submit = () => {
    if (selected && !tooShort) onSubmit({ id_type: selected.value, [selected.field]: value.trim() });
  };

  const inputBorder = focused ? color : t.border;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 380 }}>
      <div style={{ marginBottom: 2 }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, letterSpacing: '-0.01em' }}>{txt(copy?.idNumber?.title, 'Select an option')}</h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>{txt(copy?.idNumber?.body, 'Choose the type of ID to validate.')}</p>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {idTypes.map((it) => {
          const isSel = it.value === chosen;
          return (
            <button
              key={it.value}
              type="button"
              disabled={busy}
              onClick={() => { setChosen(it.value); setValue(''); }}
              style={{
                display: 'flex', alignItems: 'center', gap: 12, width: '100%', textAlign: 'left',
                borderRadius: 12, padding: '14px 16px', cursor: busy ? 'default' : 'pointer',
                border: `${isSel ? 2 : 1}px solid ${isSel ? color : t.border}`,
                background: isSel ? `${color}14` : t.card, color: t.fg, fontFamily: t.fontBody,
              }}
            >
              <span aria-hidden style={{ flex: '0 0 36px', height: 36, borderRadius: 10, background: t.bg, border: `1px solid ${t.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16, color: t.muted, fontFamily: t.fontDisplay }}>#</span>
              <span style={{ flex: 1 }}>
                <span style={{ display: 'block', fontWeight: 600, color: t.fg }}>{it.label}</span>
                {it.hint && <span style={{ display: 'block', fontSize: 12, color: t.muted, marginTop: 2 }}>{it.hint}</span>}
              </span>
              <span style={{ width: 20, height: 20, borderRadius: '50%', border: `2px solid ${isSel ? color : t.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {isSel && <span style={{ width: 10, height: 10, borderRadius: '50%', background: color }} />}
              </span>
            </button>
          );
        })}
      </div>

      {selected && (
        <form onSubmit={(e) => { e.preventDefault(); submit(); }} style={{ marginTop: 4 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 14, fontFamily: t.fontBody }}>
            <span style={{ fontWeight: 600, color: t.fg }}>Enter your {selected.label}</span>
            <input
              autoFocus
              value={value}
              disabled={busy}
              inputMode={selected.numeric ? 'numeric' : undefined}
              maxLength={selected.maxLength}
              placeholder={selected.hint}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onChange={(e) => setValue(selected.numeric ? e.target.value.replace(/\D/g, '') : e.target.value)}
              style={{
                padding: '12px 14px', border: `1px solid ${inputBorder}`, borderRadius: 12, fontSize: 16, width: '100%', boxSizing: 'border-box',
                background: t.card, color: t.fg, fontFamily: t.fontBody, outline: 'none',
                boxShadow: focused ? `0 0 0 3px ${color}33` : 'none', transition: 'border-color 0.15s, box-shadow 0.15s',
              }}
            />
          </label>
        </form>
      )}

      <PrimaryButton color={color} disabled={busy || !selected || tooShort} onClick={submit}>
        {busy ? 'Please wait…' : txt(copy?.buttons?.continue, 'Continue')}
      </PrimaryButton>
    </div>
  );
}

function InfoSurface({ action, color, busy, onAdvance, onCancel }: {
  action: InfoAction; color: string; busy: boolean;
  onAdvance: () => void; onCancel: () => void;
}) {
  const t = useTheme();
  const openedRef = useRef(false);
  const onPrimary = () => {
    // Open the external URL in a new tab as an in-app-browser approximation,
    // then wait for the subject to return before advancing. Matches the
    // legacy redirect_to_consent UX.
    if (action.primary_cta.open_url && !openedRef.current) {
      window.open(action.primary_cta.open_url, '_blank', 'noopener,noreferrer');
      openedRef.current = true;
      return;
    }
    onAdvance();
  };
  return (
    <Centered title={action.title} subtitle={action.body}>
      {action.image_url && (
        <img src={action.image_url} alt="" style={{ width: '100%', maxHeight: 192, objectFit: 'contain', borderRadius: 12, marginBottom: 8 }} />
      )}
      {action.bullets && action.bullets.length > 0 && (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 12, textAlign: 'left' }}>
          {action.bullets.map((b, i) => (
            <li key={i} style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
              <span aria-hidden style={{ flex: '0 0 24px', height: 24, borderRadius: '50%', background: t.card, border: `1px solid ${t.border}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, color: t.muted }}>
                {bulletGlyph(b.icon)}
              </span>
              <span style={{ fontSize: 14, color: t.fg, fontFamily: t.fontBody }}>{b.text}</span>
            </li>
          ))}
        </ul>
      )}
      <PrimaryButton color={color} disabled={busy} onClick={onPrimary}>
        {busy ? 'Please wait…' : openedRef.current && action.primary_cta.open_url ? "I'm back, continue" : action.primary_cta.label}
      </PrimaryButton>
      {action.secondary_cta && (
        <SecondaryButton disabled={busy}
          onClick={action.secondary_cta.action === 'cancel' ? onCancel : onAdvance}>
          {action.secondary_cta.label}
        </SecondaryButton>
      )}
    </Centered>
  );
}

// Single-char fallback glyphs so the SDK stays icon-library-free. Unknown
// icons render as the info dot (per spec — never block).
function bulletGlyph(icon: InfoBulletIcon | undefined): string {
  switch (icon) {
    case 'check': return '✓';
    case 'shield': return '⛨';
    case 'camera': return '📷';
    case 'warning': return '!';
    default: return 'i';
  }
}

interface TorchCapabilities { torch?: boolean }

/**
 * Document capture surface. Camera-first: opens the contract-specified camera
 * (rear for documents) at full resolution, runs the pure quality gates
 * (brightness/focus/glare) on a downscaled preview, guides the subject, and
 * auto-captures a good frame. Falls back to file upload if the camera is
 * unavailable or the subject prefers it. Shows a retake/confirm step.
 */
function DocumentSurface({ documentCategory, documentTypes, camera, captureMethods, captureHints, color, busy, captureSurface, onUpload }: {
  documentCategory: string; documentTypes: string[]; camera?: CameraFacing; captureMethods?: ('camera' | 'upload')[]; captureHints?: CaptureHints;
  color: string; busy: boolean; captureSurface: string;
  onUpload: (base64: string, mimeType: string, documentType?: string, captureMethod?: 'camera' | 'upload', captureSource?: CaptureSourceEvidence | null) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  // The subject is offered every allowed method; default both. Operator can narrow.
  const allowCamera = !captureMethods || captureMethods.includes('camera');
  const allowUpload = !captureMethods || captureMethods.includes('upload');
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Client-reported capture-source evidence for the document camera (G03).
  const captureSourceRef = useRef<CaptureSourceEvidence | null>(null);
  const [mode, setMode] = useState<'camera' | 'upload' | 'review'>(allowCamera ? 'camera' : 'upload');
  const [preview, setPreview] = useState<string | null>(null);
  const [guidance, setGuidance] = useState<string | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const label = documentTypes[0] ?? humanise(documentCategory);
  const facing: 'user' | 'environment' = camera === 'front' ? 'user' : 'environment';
  const autoCapture = captureHints?.autoCapture !== false;
  const fullRes = captureHints?.fullResolution !== false;
  const allowTorch = captureHints?.allowTorch === true;
  const reqFocus = captureHints?.requireFocus;
  const detGlare = captureHints?.detectGlare;

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const doCapture = useCallback(() => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(v, 0, 0);
    setPreview(c.toDataURL('image/jpeg', 0.92));
    stopStream();
    setMode('review');
  }, [stopStream]);

  const onFile = useCallback((file: File) => {
    // A PDF can't be displayed on the dashboard or used for face matching, so
    // render its first page to a JPEG and upload that. Images upload as-is.
    // A proof of address keeps its PDF: the original bytes, so the server
    // can read the file's own history (keepsPdfOriginal in pdf.ts).
    const plan = documentUploadPlan(file, documentCategory);
    if (plan === 'original_pdf') {
      const reader = new FileReader();
      reader.onload = () => onUpload(String(reader.result).split(',')[1] ?? '', 'application/pdf', documentCategory, 'upload');
      reader.readAsDataURL(file);
      return;
    }
    if (plan === 'pdf_to_jpeg') {
      setGuidance('Preparing your document…');
      void file.arrayBuffer()
        .then(pdfFirstPageToJpegBase64)
        .then((b64) => { setGuidance(null); onUpload(b64, 'image/jpeg', documentCategory, 'upload'); })
        .catch(() => setGuidance('We could not read that PDF. Please upload a clear photo of your document instead.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => onUpload(String(reader.result).split(',')[1] ?? '', file.type || 'image/jpeg', documentCategory, 'upload');
    reader.readAsDataURL(file);
  }, [onUpload, documentCategory]);

  useEffect(() => {
    if (mode !== 'camera') return;
    let cancelled = false;
    let raf = 0;
    let streak = 0;
    (async () => {
      try {
        const video: MediaTrackConstraints = { facingMode: { ideal: facing } };
        if (fullRes) { video.width = { ideal: 3840 }; video.height = { ideal: 2160 }; }
        const stream = await navigator.mediaDevices.getUserMedia({ video });
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        const track = stream.getVideoTracks()[0];
        const caps = track?.getCapabilities?.() as TorchCapabilities | undefined;
        setTorchAvailable(allowTorch && Boolean(caps?.torch));
        if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play().catch(() => {}); }
        collectCaptureSourceEvidence(stream, captureSurface)
          .then((ev) => { if (!cancelled) captureSourceRef.current = ev; })
          .catch(() => { captureSourceRef.current = null; });

        const probe = document.createElement('canvas');
        const tick = () => {
          if (cancelled) return;
          const v = videoRef.current;
          if (v && v.videoWidth) {
            const w = 320;
            const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
            probe.width = w; probe.height = h;
            const ctx = probe.getContext('2d');
            if (ctx) {
              ctx.drawImage(v, 0, 0, w, h);
              const q = assessDocumentFrame(ctx.getImageData(0, 0, w, h), DEFAULT_DOCUMENT_THRESHOLDS);
              setGuidance(guidanceFor(q.issues));
              if (autoCapture && isCaptureReady(q, { requireFocus: reqFocus, detectGlare: detGlare })) {
                if (++streak >= 5) { doCapture(); return; }
              } else { streak = 0; }
            }
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch {
        if (!cancelled) setMode('upload');
      }
    })();
    return () => { cancelled = true; cancelAnimationFrame(raf); stopStream(); };
  }, [mode, facing, fullRes, autoCapture, allowTorch, reqFocus, detGlare, doCapture, stopStream, captureSurface]);

  const toggleTorch = useCallback(async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] } as unknown as MediaTrackConstraints);
      setTorchOn(next);
    } catch { /* torch unsupported on this device */ }
  }, [torchOn]);

  const hiddenInput = (
    <input ref={fileRef} type="file" accept="image/jpeg,image/png,application/pdf" style={{ display: 'none' }}
      onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
  );

  if (mode === 'review' && preview) {
    return (
      <Centered title={txt(copy?.document?.confirmTitle, 'Does this look clear?')} subtitle={txt(copy?.document?.confirmBody, 'All four corners visible, no glare, text readable.')}>
        <img src={preview} alt="Captured document" style={{ maxWidth: '100%', maxHeight: '50vh', borderRadius: 12, marginBottom: 16, border: `1px solid ${t.border}` }} />
        <PrimaryButton color={color} disabled={busy} onClick={() => { const b = preview.split(',')[1] ?? ''; onUpload(b, 'image/jpeg', documentCategory, 'camera', captureSourceRef.current); }}>
          {busy ? 'Uploading…' : txt(copy?.buttons?.useThisPhoto, 'Use this photo')}
        </PrimaryButton>
        <SecondaryButton disabled={busy} onClick={() => { setPreview(null); setMode(allowCamera ? 'camera' : 'upload'); }}>{txt(copy?.buttons?.retake, 'Retake')}</SecondaryButton>
      </Centered>
    );
  }

  if (mode === 'upload') {
    return (
      <Centered title={txt(copy?.document?.uploadTitle, `Upload your ${label.toLowerCase()}`)} subtitle={txt(copy?.document?.uploadBody, 'A clear photo of the document, with all four corners visible.')}>
        {hiddenInput}
        <PrimaryButton color={color} disabled={busy} onClick={() => fileRef.current?.click()}>{busy ? 'Uploading…' : txt(copy?.buttons?.upload, 'Choose a file')}</PrimaryButton>
      </Centered>
    );
  }

  return (
    <Centered title={txt(copy?.document?.scanTitle, `Scan your ${label.toLowerCase()}`)} subtitle={txt(copy?.document?.scanBody, autoCapture ? 'Hold the document inside the frame; we capture it automatically.' : 'Hold the document inside the frame and tap to capture.')}>
      <div style={{ position: 'relative', width: '100%', maxWidth: 480, marginBottom: 16 }}>
        <video ref={videoRef} playsInline muted style={{ width: '100%', borderRadius: 16, background: '#000', aspectRatio: '3 / 2', objectFit: 'cover' }} />
        <div style={{ position: 'absolute', inset: '8%', border: '2px solid rgba(255,255,255,0.85)', borderRadius: 12, pointerEvents: 'none' }} />
        {guidance && (
          <div style={{ position: 'absolute', bottom: 8, left: 0, right: 0, textAlign: 'center', color: '#fff', background: 'rgba(0,0,0,0.5)', padding: '6px 0', fontSize: 14, fontFamily: t.fontBody }}>{guidance}</div>
        )}
      </div>
      {hiddenInput}
      {!autoCapture && <PrimaryButton color={color} disabled={busy} onClick={doCapture}>{txt(copy?.buttons?.scan, 'Capture')}</PrimaryButton>}
      {torchAvailable && <SecondaryButton onClick={toggleTorch}>{torchOn ? 'Turn off light' : 'Turn on light'}</SecondaryButton>}
      {allowUpload && <SecondaryButton disabled={busy} onClick={() => { stopStream(); setMode('upload'); }}>{txt(copy?.buttons?.uploadInstead, 'Upload a file instead')}</SecondaryButton>}
    </Centered>
  );
}

function ConsentSurface({ consentUrl, color, busy, onConfirm }: { consentUrl: string; color: string; busy: boolean; onConfirm: () => void }) {
  const copy = useCopy();
  return (
    <Centered title={txt(copy?.privacy?.consentTitle, 'Consent required')} subtitle={txt(copy?.privacy?.consentBody, 'Open the secure consent page, grant consent, then come back and continue.')}>
      <a href={consentUrl} target="_blank" rel="noreferrer" style={{ textDecoration: 'none', width: '100%' }}>
        <PrimaryButton color={color}>Open consent page</PrimaryButton>
      </a>
      <SecondaryButton onClick={onConfirm} disabled={busy}>I've granted consent</SecondaryButton>
    </Centered>
  );
}

// ─── Layout primitives ───────────────────────────────────────────────────────

function Frame({ brand, onCancel, children }: { brand: FlowRunView['branding']; onCancel: () => void; children: React.ReactNode }) {
  const t = useTheme();
  const copy = useCopy();
  // The same frame the capture engine's primer uses (header, centred body,
  // "Secured by" footer), so every pre-camera screen looks alike.
  return (
    <PrimerFrame
      tokens={primerTokens(t, t.primary)}
      brandName={brand?.display_name}
      logoUrl={brand?.logo_url}
      onCancel={onCancel}
      cancelLabel={txt(copy?.buttons?.cancel, 'Cancel')}
      fixed
    >{children}</PrimerFrame>
  );
}


function LoadingScreen({ primary, brand, title, subtitle }: { primary: string; brand?: FlowRunView['branding']; title?: string; subtitle?: string }) {
  const t = useTheme();
  return (
    <div style={{ position: 'fixed', inset: 0, background: t.bg, color: t.fg, display: 'flex', flexDirection: 'column', zIndex: 2147483600, fontFamily: t.fontBody }}>
      {brand && <Header brand={brand} />}
      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24, textAlign: 'center' }}>
        <Spinner color={primary} />
        {title && <p style={{ margin: 0, fontSize: 18, fontWeight: 600, color: t.fg, fontFamily: t.fontDisplay }}>{title}</p>}
        {subtitle && <p style={{ margin: 0, fontSize: 14, color: t.muted, fontFamily: t.fontBody, maxWidth: 280 }}>{subtitle}</p>}
      </main>
      {brand && <Footer brand={brand} />}
    </div>
  );
}

/** The end screen for a settled run (terminal, or held for review). */
export function TerminalScreen({ view, brand, primary, onDone, onDispute }: {
  view: FlowRunView; brand: FlowRunView['branding']; primary: string; onDone?: () => void;
  /** Offer "This is wrong" (an address step went to review or was not accepted). */
  onDispute?: () => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const kind = endScreenKind(view);
  const approved = kind === 'success';
  const { title, body: subtitle } = endScreenCopy(kind, copy);
  return (
    <div style={{ position: 'fixed', inset: 0, background: t.bg, color: t.fg, display: 'flex', flexDirection: 'column', zIndex: 2147483600, fontFamily: t.fontBody }}>
      <Header brand={brand} />
      <main style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <Centered title={title} subtitle={subtitle}>
          {approved && brand?.redirect_url ? (
            <a href={brand.redirect_url} onClick={onDone} style={{ textDecoration: 'none', width: '100%' }}>
              <PrimaryButton color={primary}>{txt(copy?.buttons?.continue, 'Continue')}</PrimaryButton>
            </a>
          ) : onDone ? (
            <PrimaryButton color={primary} onClick={onDone}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
          ) : null}
          {onDispute && <SecondaryButton onClick={onDispute}>{txt(copy?.dispute?.action, 'This is wrong')}</SecondaryButton>}
        </Centered>
      </main>
      <Footer brand={brand} />
    </div>
  );
}

function Header({ brand, onCancel }: { brand: FlowRunView['branding']; onCancel?: () => void }) {
  const t = useTheme();
  const copy = useCopy();
  const name = brand?.display_name || 'Sense';
  const cancelLabel = txt(copy?.buttons?.cancel, 'Cancel');
  return (
    <div style={{ height: 56, display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', borderBottom: `1px solid ${t.border}` }}>
      {brand?.logo_url
        ? <img src={brand.logo_url} alt={name} style={{ height: 28, maxWidth: 160, objectFit: 'contain' }} />
        : <span style={{ fontWeight: 600, color: t.fg, fontFamily: t.fontDisplay }}>{name}</span>}
      {onCancel && (
        <button onClick={onCancel} aria-label={cancelLabel} style={{ position: 'absolute', right: 16, background: 'none', border: 'none', color: t.muted, cursor: 'pointer', fontSize: 14, fontFamily: t.fontBody }}>{cancelLabel}</button>
      )}
    </div>
  );
}

function Footer({ brand }: { brand: FlowRunView['branding'] }) {
  const t = useTheme();
  const co = brand?.display_name && brand.display_name !== 'Sense' ? `${brand.display_name} · Sense` : 'Sense';
  return <div style={{ padding: 12, textAlign: 'center', fontSize: 11, color: t.muted, fontFamily: t.fontBody }}>Secured by {co}</div>;
}

