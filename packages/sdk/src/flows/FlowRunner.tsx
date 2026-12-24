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
 *
 * Optional capture kinds (the Human at Address kinds of
 * `@usesense/web-sdk/address`) are rendered by registered runner extensions
 * (extension.ts), asked before the core surfaces.
 */

import { FacePrimerBody, PrimerFrame, FACE_PRIMER_COPY } from '../components/FacePrimer';
import { collectCaptureSourceEvidence, type CaptureSourceEvidence } from '../capture/capture-source';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VerificationCaptureEngine } from '../components/VerificationCaptureEngine';
import type { CaptureSessionData } from '../types';
import { createFlowsClient } from './client';
import { collectDeviceBinding, deviceSignalsNeedsReload, waitForForeground } from './device-signals';
import { collectWebIntegritySignals } from '../capture/web-integrity';
import { FlowError, type CameraFacing, type CaptureHints, type DocumentRetake, type FlowRunResult, type FlowRunView, type FormField, type IdTypeOption, type InfoAction, type InfoBulletIcon, type PendingAction, type RunFlowOptions } from './types';
import { assessDocumentFrame, DEFAULT_DOCUMENT_THRESHOLDS, guidanceFor, isCaptureReady } from './capture-quality';
import { documentUploadSpec, type DocumentSource } from './document-upload';
import { isPdf } from './pdf';
import { sharedUploadQueue, type UploadHandle } from '../upload/queue';
import type { UploadDocumentResponse } from './client';
import { UploadInlineCard, useUploadSnapshot } from '../upload/ui';
import { useUploadEvents } from '../upload/events';
import { injectBrandFonts, mergeAppearance, useFlowTheme, type FlowAppearance } from './theme';
import { mergeCopy, txt, type FlowCopy } from './copy';
import { codeFirstBranding } from './run-branding';
import { endScreenCopy, endScreenKind, isSettled, resultFor, unsupportedStepCopy } from './run-state';
import { apiV1Base } from '../utils/api-base';
import { FlowArt, FlowResultArt, type UseSenseIllustrationName } from '../ui/illustration/Illustration';
import { flowRunnerExtensions, type FlowEndAction, type FlowExtensionScreen, type FlowRenderContext, type FlowRunExtension, type FlowRunHost } from './extension';
import {
  Centered, CopyCtx, FieldRow, primerTokens, PrimaryButton, SecondaryButton, Spinner, ThemeCtx, humanise, normaliseField, useCopy, useTheme, validateFieldValue,
} from './ui';


export interface FlowRunnerProps {
  options: RunFlowOptions;
  onResult: (result: FlowRunResult) => void;
  onError: (error: FlowError) => void;
}

/** The first non-null answer of the run extensions. */
function firstOf<T>(runs: FlowRunExtension[], pick: (r: FlowRunExtension) => T | null | undefined): T | null {
  for (const r of runs) {
    const v = pick(r);
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

export function FlowRunner({ options, onResult, onError }: FlowRunnerProps) {
  const clientRef = useRef(createFlowsClient(options));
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
  // Bumped by an extension that changed its own state (FlowRunHost.rerender).
  const [, setTick] = useState(0);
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
  // UPLOAD-v1 events of this run's uploads, to the integrator.
  useUploadEvents(options.onUploadEvent);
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

  // The registered extensions' side of this run, created once with a host
  // that always reaches the latest callbacks.
  const extRunsRef = useRef<FlowRunExtension[] | null>(null);
  const hostImplRef = useRef<{ advance: FlowRunHost['advance']; fail: FlowRunHost['fail']; startFace: FlowRunHost['startFace'] } | null>(null);
  if (!extRunsRef.current) {
    const host: FlowRunHost = {
      options,
      client: clientRef.current,
      advance: (inputs) => hostImplRef.current!.advance(inputs),
      cancelRun: () => { void clientRef.current.cancel().then(setView).catch((e) => hostImplRef.current!.fail(e)); },
      setView: (v) => setView(v),
      fail: (e) => hostImplRef.current!.fail(e),
      finish: (v) => onResult(resultFor(v)),
      startFace: (toolId, purpose) => hostImplRef.current!.startFace(toolId, purpose),
      rerender: () => setTick((n) => n + 1),
      copy: () => copyRef.current,
    };
    extRunsRef.current = flowRunnerExtensions().map((ext) => ext.createRun(host));
  }
  const extRuns = extRunsRef.current;

  const advance = useCallback(async (inputs: Record<string, unknown> = {}) => {
    setBusyMessage(txt(copyRef.current?.loading?.verifying, 'Verifying'));
    setBusySubtitle('This only takes a moment.');
    setBusy(true);
    try {
      const next = await clientRef.current.advance(inputs);
      for (const r of extRuns) r.onAdvanced?.(next);
      setView(next);
      setFieldErrors({});
    } catch (e) {
      // An extension may own the failure of its own step (a refused check-in
      // is shown on the step after a re-read, not as the run's end).
      const pending = viewRef.current?.flowRun.pendingAction;
      for (const r of extRuns) {
        if (r.onAdvanceError && await r.onAdvanceError(e, pending)) return;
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
  }, [fail, extRuns]);

  // Start a face capture: init-session, then the engine. `purpose` is an
  // extension's (the address entry's check-in sends `check_in`).
  const startFace = useCallback(async (toolId?: string, purpose?: string) => {
    setBusy(true);
    try {
      // Same-device proof for a Device Trust check earlier in the run (never blocks).
      const deviceBinding = await collectDeviceBinding(collectWebIntegritySignals);
      const s = purpose
        ? await clientRef.current.initSession(toolId, deviceBinding, purpose)
        : await clientRef.current.initSession(toolId, deviceBinding);
      setCaptureSession({
        session_id: s.session_id, session_token: s.session_token, nonce: s.nonce,
        policy: s.policy as CaptureSessionData['policy'],
        upload: s.upload as CaptureSessionData['upload'],
        geometric_coherence: (s.geometric_coherence as CaptureSessionData['geometric_coherence']) ?? null,
        // Passed through as sent; the capture engine decodes it.
        evidence: (s.evidence as CaptureSessionData['evidence']) ?? null,
      });
    } catch (e) {
      for (const r of extRuns) r.onFaceEnded?.();
      fail(e);
    } finally { setBusy(false); }
  }, [fail, extRuns]);
  hostImplRef.current = { advance, fail, startFace: (toolId, purpose) => void startFace(toolId, purpose) };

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
        extRuns={extRuns}
        clientRef={clientRef}
        advance={advance}
        startFace={startFace}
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
  view, busy, busyMessage, busySubtitle, captureSession, options, fieldErrors, extRuns,
  clientRef, advance, startFace, fail, setView, setCaptureSession, onResult,
}: {
  view: FlowRunView | null;
  busy: boolean;
  busyMessage: string;
  busySubtitle: string | undefined;
  captureSession: CaptureSessionData | null;
  options: RunFlowOptions;
  fieldErrors: Record<string, string>;
  extRuns: FlowRunExtension[];
  clientRef: React.MutableRefObject<ReturnType<typeof createFlowsClient>>;
  advance: (inputs?: Record<string, unknown>) => Promise<void>;
  startFace: (toolId?: string, purpose?: string) => Promise<void>;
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
  if (!view) return <LoadingScreen primary={t.primary} title={txt(copy?.loading?.default, 'Loading')} />;

  // Code first (BRAND-v1): the developer's logo and name over the dashboard's.
  const brand = codeFirstBranding(view.branding, options);
  const primary = t.primary;
  // A draft belongs to the step it was entered on, and to no other.
  const stepKey = view.flowRun.cursorStepId ?? '';
  const ctx: FlowRenderContext = {
    view, stepKey, primary, busy, fieldErrors, copy, operatorName: brand?.display_name,
    onUnsupported: () => fail(new FlowError('unsupported_action', `Unsupported pendingAction.kind: ${view.flowRun.pendingAction?.kind}`)),
  };
  const framed = (screen: FlowExtensionScreen) => <Frame brand={brand} onCancel={screen.onCancel}>{screen.body}</Frame>;

  // An extension's screen that comes first (the address entry shows a
  // check-in's result here before whatever comes next).
  const interstitial = firstOf(extRuns, (r) => r.renderInterstitial?.(ctx));
  if (interstitial) return framed(interstitial);

  // A settled run (terminal, or held for review) shows its end screen, and
  // the result goes back when the person taps Done, as on iOS and Android.
  // It used to go back the moment the run settled, which unmounted the
  // runner before "Under review" or "You're verified" could be seen.
  if (isSettled(view)) {
    const settled = firstOf(extRuns, (r) => r.renderSettled?.(ctx));
    if (settled) return framed(settled);
    const extra = firstOf(extRuns, (r) => r.endScreenAction?.(ctx));
    return <TerminalScreen view={view} brand={brand} primary={primary} onDone={() => onResult(resultFor(view))} extraAction={extra ?? undefined} />;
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
          for (const r of extRuns) r.onFaceEnded?.();
          void clientRef.current.cancel().then(setView).catch(fail);
          options.onCancel?.();
        }}
        onComplete={(result) => {
          const identityId = (result as { identity_id?: string }).identity_id;
          setCaptureSession(null);
          // An extension's face capture (a check-in's selfie) submits its own
          // body. Every other face capture advances as before.
          for (const r of extRuns) {
            if (r.onFaceComplete?.(captureSession.session_id, identityId)) return;
          }
          void advance({ sessionId: captureSession.session_id, identityId });
        }}
        onError={(msg) => {
          setCaptureSession(null);
          for (const r of extRuns) r.onFaceEnded?.();
          fail(new FlowError('provider_unavailable', msg));
        }}
      />
    );
  }

  const action = view.flowRun.pendingAction;
  if (busy || !action) return <LoadingScreen primary={primary} brand={brand} title={busyMessage} subtitle={busySubtitle} />;
  // Device Trust has no surface: the effect in FlowRunner posts the signals.
  if (action.kind === 'capture' && action.capture === 'device') {
    return <LoadingScreen primary={primary} brand={brand} title="Checking your device" subtitle="This only takes a moment." />;
  }
  // A registered extension renders its own kinds (and may take over a core
  // one, as the address entry does for the waiting screen of a booked visit).
  const extSurface = firstOf(extRuns, (r) => r.renderAction?.(action, ctx));

  return (
    <Frame brand={brand} onCancel={() => {
      void clientRef.current.cancel().then(setView).catch(fail);
      options.onCancel?.();
    }}>
      {extSurface ?? <Surface
        action={action}
        primary={primary}
        busy={busy}
        fieldErrors={fieldErrors}
        onCancel={() => void clientRef.current.cancel().then(setView).catch(fail)}
        onStartFace={(toolId) => void startFace(toolId)}
        onSubmitForm={(values) => void advance(values)}
        onSubmitConsent={() => void advance()}
        documentCaptureSurface={options.mode === 'hosted' ? 'hosted_flow_document_camera' : 'sdk_flow_document_camera'}
        // The document surface owns its upload (an inline card, retries,
        // retake): the step advances only once the document is stored, and
        // a network or server error never ends the run.
        uploadClient={clientRef.current}
        onDocumentStored={(documentId) => void advance({ document_id: documentId })}
        onRunStateChanged={() => void clientRef.current.get().then(setView).catch(fail)}
        onUnsupported={ctx.onUnsupported}
        onRetry={() => void clientRef.current.get().then(setView).catch(fail)}
      />}
    </Frame>
  );
}

// ─── Surfaces ────────────────────────────────────────────────────────────────

interface SurfaceProps {
  action: PendingAction;
  primary: string;
  busy: boolean;
  fieldErrors: Record<string, string>;
  onStartFace: (toolId?: string) => void;
  onSubmitForm: (values: Record<string, unknown>) => void;
  onSubmitConsent: () => void;
  /** The run's client: the document surface sends through it. */
  uploadClient: Pick<ReturnType<typeof createFlowsClient>, 'uploadDocument'>;
  /** A document was stored: advance the step with its id. */
  onDocumentStored: (documentId: string) => void;
  /** The run moved on under an upload (409): read it again. */
  onRunStateChanged: () => void;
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
  if (action.kind === 'capture' && action.capture === 'id_number') {
    return <IdNumberSurface idTypes={action.idTypes ?? []} color={props.primary} busy={props.busy} onSubmit={props.onSubmitForm} />;
  }
  if (action.kind === 'capture' && action.capture === 'document') {
    return <DocumentSurface
      documentCategory={action.documentCategory}
      documentTypes={action.documentTypes?.length ? action.documentTypes : action.documentType ? [action.documentType] : []}
      camera={action.camera}
      captureMethods={action.captureMethods}
      captureHints={action.captureHints}
      retake={usableRetake(action.retake)}
      color={props.primary}
      busy={props.busy}
      captureSurface={props.documentCaptureSurface}
      client={props.uploadClient}
      onStored={props.onDocumentStored}
      onRunStateChanged={props.onRunStateChanged}
    />;
  }
  if (action.kind === 'info') {
    return <InfoSurface action={action} color={props.primary} busy={props.busy} onAdvance={props.onSubmitConsent} onCancel={props.onCancel} />;
  }
  if (action.kind === 'redirect_to_consent') {
    return <ConsentSurface consentUrl={action.consentUrl} color={props.primary} busy={props.busy} onConfirm={props.onSubmitConsent} />;
  }
  // A kind this SDK version does not know, or an optional kind (location,
  // address, check-in, door, visit, observation) whose entry point is not
  // registered: report it once (per the spec) and show a retry screen rather
  // than nothing.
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
    <Centered illustration={<FlowArt name="try_again" color={color} />} title={c.title} subtitle={c.body}>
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
      illustration={<FlowArt name="face_intro" color={color} />}
      onStart={onStart}
    />
  );
}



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
        <FlowArt name="details" color={color} style={{ marginBottom: 14 }} />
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
        <FlowArt name="id_number" color={color} style={{ marginBottom: 14 }} />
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
    <Centered illustration={action.image_url ? undefined : <FlowArt name="welcome" color={color} />} title={action.title} subtitle={action.body}>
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
/** A retake with words to show, or undefined (a malformed one is ignored, never a blank screen). */
export function usableRetake(r: DocumentRetake | undefined): DocumentRetake | undefined {
  return r && typeof r.title === 'string' && r.title.trim() && typeof r.message === 'string' && r.message.trim() ? r : undefined;
}

function DocumentSurface({ documentCategory, documentTypes, camera, captureMethods, captureHints, retake, color, busy, captureSurface, client, onStored, onRunStateChanged }: {
  documentCategory: string; documentTypes: string[]; camera?: CameraFacing; captureMethods?: ('camera' | 'upload')[]; captureHints?: CaptureHints; retake?: DocumentRetake;
  color: string; busy: boolean; captureSurface: string;
  client: Pick<ReturnType<typeof createFlowsClient>, 'uploadDocument'>;
  onStored: (documentId: string) => void;
  onRunStateChanged: () => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  // The subject is offered every allowed method; default both. Operator can narrow.
  const allowCamera = !captureMethods || captureMethods.includes('camera');
  const allowUpload = !captureMethods || captureMethods.includes('upload');
  const fileRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // The captured frame at full resolution, kept until it is prepared for upload.
  const frameRef = useRef<HTMLCanvasElement | null>(null);
  // Client-reported capture-source evidence for the document camera (G03).
  const captureSourceRef = useRef<CaptureSourceEvidence | null>(null);
  // Asked again: the retake screen first (what happened, why, what to do), the camera after.
  const [mode, setMode] = useState<'retake' | 'camera' | 'upload' | 'review' | 'sending'>(retake ? 'retake' : allowCamera ? 'camera' : 'upload');
  const [preview, setPreview] = useState<string | null>(null);
  const [guidance, setGuidance] = useState<string | null>(null);
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  // The upload in flight: what it is (for the card) and where it came from (Cancel returns there).
  const [upload, setUpload] = useState<{ handle: UploadHandle<UploadDocumentResponse>; name: string; previewUrl: string | null; pdf: boolean; size?: number; from: 'review' | 'upload' } | null>(null);
  const snap = useUploadSnapshot(upload?.handle);
  const onStoredRef = useRef(onStored);
  onStoredRef.current = onStored;
  const onRunStateRef = useRef(onRunStateChanged);
  onRunStateRef.current = onRunStateChanged;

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

  // Leaving the step: stop any upload still going and drop the object URLs.
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  useEffect(() => () => {
    const u = uploadRef.current;
    if (u) {
      if (u.handle.snapshot().state.phase !== 'done') u.handle.cancel();
      if (u.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(u.previewUrl);
    }
  }, []);

  // Done: the step advances. The run moved on under it: read it again.
  useEffect(() => {
    if (!snap || !upload) return;
    if (snap.state.phase === 'done' && snap.value?.document_id) onStoredRef.current(snap.value.document_id);
    if (snap.state.phase === 'failed' && snap.state.reason === 'run_state') onRunStateRef.current();
  }, [snap?.state.phase]);

  const startUpload = useCallback((source: DocumentSource, card: { name: string; previewUrl: string | null; pdf: boolean; size?: number; from: 'review' | 'upload' }) => {
    const handle = sharedUploadQueue().add(documentUploadSpec({
      client, source, documentCategory, copy,
      captureSource: source.from === 'camera' ? captureSourceRef.current : undefined,
    }));
    setUpload((prev) => {
      if (prev?.previewUrl?.startsWith('blob:') && prev.previewUrl !== card.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return { handle, ...card };
    });
    setMode('sending');
  }, [client, documentCategory, copy]);

  const doCapture = useCallback(() => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(v, 0, 0);
    frameRef.current = c;
    // The review shows a light copy; the upload is prepared from the frame.
    setPreview(c.toDataURL('image/jpeg', 0.7));
    stopStream();
    setMode('review');
  }, [stopStream]);

  const onFile = useCallback((file: File) => {
    // Uploads start the moment a file is picked. A PDF of an identity
    // document goes as its first page (a JPEG), a proof of address as the
    // original PDF (pdf.ts); an image through the shared image prep.
    const pdf = isPdf(file);
    startUpload({ from: 'file', file, name: file.name }, {
      name: file.name || txt(copy?.upload?.itemDocument, 'document'),
      previewUrl: pdf || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' ? null : URL.createObjectURL(file),
      pdf, size: file.size, from: 'upload',
    });
  }, [startUpload, copy]);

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

  // Take or choose it again: the camera when allowed, else the file picker.
  const retakeNow = () => {
    upload?.handle.cancel();
    setPreview(null);
    frameRef.current = null;
    if (allowCamera) setMode('camera');
    else { setMode('upload'); fileRef.current?.click(); }
  };

  if (mode === 'sending' && upload) {
    const phase = snap?.state.phase;
    const refused = phase === 'needsRetake';
    // In-flow retake: what was wrong, in the server's words, and one tap to try again.
    const title = refused
      ? txt(copy?.document?.confirmTitle, "We couldn't use that document")
      : phase === 'done' ? txt(copy?.upload?.documentAdded, 'Document received')
      : txt(copy?.loading?.submittingDocument, 'Sending your document');
    return (
      <Centered title={title}>
        {hiddenInput}
        <UploadInlineCard
          snapshot={snap}
          name={upload.name}
          previewUrl={upload.previewUrl}
          pdf={upload.pdf}
          sizeBytes={upload.size}
          color={color}
          longCheck={documentCategory === 'proof_of_address' && upload.pdf}
          onCancel={() => { upload.handle.cancel(); setMode(upload.from === 'review' && preview ? 'review' : allowCamera && upload.from === 'review' ? 'camera' : 'upload'); }}
          onRetry={() => upload.handle.retry()}
          onKeepWaiting={() => upload.handle.keepWaiting()}
          onRetake={retakeNow}
          retakeLabel={allowCamera ? txt(copy?.buttons?.retake, 'Take the photo again') : txt(copy?.buttons?.upload, 'Choose a file')}
        />
        {(refused || phase === 'failed') && allowCamera && allowUpload && (
          <SecondaryButton onClick={() => { upload.handle.cancel(); setMode('upload'); fileRef.current?.click(); }}>{txt(copy?.buttons?.uploadInstead, 'Upload a file instead')}</SecondaryButton>
        )}
      </Centered>
    );
  }

  if (mode === 'retake' && retake) {
    return (
      <Centered illustration={<FlowArt name="try_again" color={color} />} title={retake.title} subtitle={retake.message}>
        {hiddenInput}
        <PrimaryButton color={color} disabled={busy} onClick={() => (allowCamera ? setMode('camera') : (setMode('upload'), fileRef.current?.click()))}>
          {allowCamera ? txt(copy?.buttons?.retake, 'Take the photo again') : 'Upload another file'}
        </PrimaryButton>
        {allowCamera && allowUpload && (
          <SecondaryButton disabled={busy} onClick={() => { setMode('upload'); fileRef.current?.click(); }}>{txt(copy?.buttons?.uploadInstead, 'Upload a file instead')}</SecondaryButton>
        )}
      </Centered>
    );
  }

  if (mode === 'review' && preview) {
    return (
      <Centered title={txt(copy?.document?.confirmTitle, 'Does this look clear?')} subtitle={txt(copy?.document?.confirmBody, 'All four corners visible, no glare, text readable.')}>
        <img src={preview} alt="Captured document" style={{ maxWidth: '100%', maxHeight: '50vh', borderRadius: 12, marginBottom: 16, border: `1px solid ${t.border}` }} />
        <PrimaryButton color={color} disabled={busy} onClick={() => {
          const frame = frameRef.current;
          if (!frame) return;
          startUpload({ from: 'camera', frame }, { name: label, previewUrl: preview, pdf: false, from: 'review' });
        }}>
          {txt(copy?.buttons?.useThisPhoto, 'Use this photo')}
        </PrimaryButton>
        <SecondaryButton disabled={busy} onClick={() => { setPreview(null); frameRef.current = null; setMode(allowCamera ? 'camera' : 'upload'); }}>{txt(copy?.buttons?.retake, 'Retake')}</SecondaryButton>
      </Centered>
    );
  }

  if (mode === 'upload') {
    return (
      <Centered illustration={<FlowArt name="upload" color={color} />} title={txt(copy?.document?.uploadTitle, `Upload your ${label.toLowerCase()}`)} subtitle={txt(copy?.document?.uploadBody, 'A clear photo of the document, with all four corners visible.')}>
        {hiddenInput}
        <PrimaryButton color={color} disabled={busy} onClick={() => fileRef.current?.click()}>{txt(copy?.buttons?.upload, 'Choose a file')}</PrimaryButton>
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
        <FlowArt name="getting_ready" color={primary} />
        {title && <p style={{ margin: 0, fontSize: 18, fontWeight: 600, color: t.fg, fontFamily: t.fontDisplay }}>{title}</p>}
        {subtitle && <p style={{ margin: 0, fontSize: 14, color: t.muted, fontFamily: t.fontBody, maxWidth: 280 }}>{subtitle}</p>}
        {/* The spinner still moves under the words, so the wait never looks stuck. */}
        <Spinner color={primary} />
      </main>
      {brand && <Footer brand={brand} />}
    </div>
  );
}

/** The art on each end screen. Cancelled: the person can try again when ready. */
const TERMINAL_ART: Record<ReturnType<typeof endScreenKind>, UseSenseIllustrationName> = {
  success: 'verified', review: 'in_review', notVerified: 'not_verified', cancelled: 'try_again',
};

/** The end screen for a settled run (terminal, or held for review). */
export function TerminalScreen({ view, brand, primary, onDone, extraAction }: {
  view: FlowRunView; brand: FlowRunView['branding']; primary: string; onDone?: () => void;
  /** A registered extension's extra action (the address entry's "This is wrong"). */
  extraAction?: FlowEndAction;
}) {
  const t = useTheme();
  const copy = useCopy();
  const kind = endScreenKind(view);
  const approved = kind === 'success';
  const { title, body: subtitle } = endScreenCopy(kind, copy);
  // A customer's own result illustration (appearance.icons) wins over ours.
  const art = TERMINAL_ART[kind];
  const override = kind === 'success' ? t.icons?.success : kind === 'review' ? t.icons?.review : kind === 'notVerified' ? t.icons?.notVerified : undefined;
  return (
    <div style={{ position: 'fixed', inset: 0, background: t.bg, color: t.fg, display: 'flex', flexDirection: 'column', zIndex: 2147483600, fontFamily: t.fontBody }}>
      <Header brand={brand} />
      <main style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <Centered illustration={<FlowResultArt name={art} override={override} color={primary} />} title={title} subtitle={subtitle}>
          {approved && brand?.redirect_url ? (
            <a href={brand.redirect_url} onClick={onDone} style={{ textDecoration: 'none', width: '100%' }}>
              <PrimaryButton color={primary}>{txt(copy?.buttons?.continue, 'Continue')}</PrimaryButton>
            </a>
          ) : onDone ? (
            <PrimaryButton color={primary} onClick={onDone}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
          ) : null}
          {extraAction && <SecondaryButton onClick={extraAction.onSelect}>{extraAction.label}</SecondaryButton>}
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

