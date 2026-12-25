/**
 * LocationSurface.tsx: the location capture kind (the "here now" reading),
 * with the optional photo of the building. Rendered by the address runner
 * extension (runner-extension.tsx) for `capture: 'location'`.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  buildLocationInputs, canRetryLocation, initialLocationState, queryLocationPermission, readLocationEnv, sampleBestFix, statusFor,
  type LocationEnv, type LocationState, type PositionFix,
} from './location';
import { FRONTAGE_SUBMIT_WAIT_MS, frontageCaptureMethod, prepareFrontagePhoto } from './frontage';
import type { PendingAction } from '../flows/types';
import { txt } from '../flows/copy';
import { FieldRow, PrimaryButton, SecondaryButton, normaliseField, useCopy, useTheme, validateFieldValue } from '../flows/ui';
import { AddressIllustration } from './illustrations/AddressIllustration';
import type { DoorUploadResult } from './DoorSurface';
import { visionBlurredText, visionRefusal, visionRefusalText, visionSeenText } from './vision';
import { sharedUploadQueue, UploadRetakeError, type UploadAttempt, type UploadHandle, type UploadSnapshot } from '../upload/queue';
import { stageText, uploadText } from '../upload/copy';
import { UploadInlineCard, useUploadSnapshot } from '../upload/ui';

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
  onUploadFrontage?: (base64: string, captureMethod: 'camera' | 'upload', attempt?: UploadAttempt) => Promise<string | DoorUploadResult>;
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

  // The photo's upload item, drawn as a small inline card while it sends.
  const [frontageHandle, setFrontageHandle] = useState<UploadHandle<DoorUploadResult> | null>(null);
  const frontagePreviewRef = useRef<string | null>(null);
  const [frontagePreview, setFrontagePreview] = useState<string | null>(null);
  useEffect(() => () => {
    if (frontagePreviewRef.current) { try { URL.revokeObjectURL(frontagePreviewRef.current); } catch { /* gone */ } }
  }, []);

  /** Follow one run of the item: done gives the id, anything else null. Again after Try again. */
  const follow = (handle: UploadHandle<DoorUploadResult>, gen: number) => {
    const upload: Promise<string | null> = handle.settled().then((snap) => {
      if (snap.state.phase === 'done') {
        const r = snap.value!;
        noteRef.current = [visionSeenText(r.vision, copyRef.current?.door), visionBlurredText(r.vision, copyRef.current?.door)].filter(Boolean).join(' ') || null;
        return r.documentId || null;
      }
      noteRef.current = snap.state.phase === 'needsRetake' ? snap.state.message ?? null : null;
      return null;
    });
    frontageUploadRef.current = upload;
    setFrontageStatus('uploading');
    setFrontageNote(null);
    void upload.then((id) => {
      if (!mountedRef.current || frontageGenRef.current !== gen) return;
      frontageUploadRef.current = null;
      frontageIdRef.current = id;
      setFrontageStatus(id ? 'done' : 'failed');
      setFrontageNote(noteRef.current);
    });
  };
  // What the vision check said about the photo: what it saw, or why it refused it.
  const noteRef = useRef<string | null>(null);

  const pickFrontage = (file: File, captureSupported: boolean) => {
    if (!onUploadFrontage || frontageUploadRef.current) return;
    const gen = ++frontageGenRef.current;
    const captureMethod = frontageCaptureMethod({
      captureSupported, fileLastModified: file.lastModified, pickerOpenedAt: pickerOpenedAtRef.current,
    });
    frontageIdRef.current = null;
    noteRef.current = null;
    // Uploaded at once, in the background, through the shared queue: real
    // bytes, quiet retries, offline pause. A vision refusal is a retake.
    const handle = sharedUploadQueue().add<string, DoorUploadResult>({
      kind: 'frontage_photo',
      prepare: () => (preparePhoto ?? prepareFrontagePhoto)(file),
      send: async (base64, attempt) => {
        try {
          const r = await onUploadFrontage(base64, captureMethod, attempt);
          return typeof r === 'string' ? { documentId: r } : r;
        } catch (e) {
          const refused = visionRefusal(e);
          if (refused === 'blur_failed' || refused === 'interior') throw new UploadRetakeError(refused, visionRefusalText(refused, copyRef.current?.door));
          throw e;
        }
      },
    });
    if (frontagePreviewRef.current) { try { URL.revokeObjectURL(frontagePreviewRef.current); } catch { /* gone */ } }
    let url: string | null = null;
    try { url = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null; } catch { url = null; }
    frontagePreviewRef.current = url;
    setFrontagePreview(url);
    setFrontageHandle(handle);
    follow(handle, gen);
  };

  const retryFrontage = () => {
    const h = frontageHandle;
    if (!h || h.snapshot().state.phase !== 'failed') return;
    const gen = ++frontageGenRef.current;
    h.retry();
    follow(h, gen);
  };

  const cancelFrontage = () => {
    frontageHandle?.cancel();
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
          frontageHandle?.cancel();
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
        handle: frontageHandle,
        previewUrl: frontagePreview,
        onRetry: retryFrontage,
        onCancel: cancelFrontage,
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
    /** The photo's upload item, for the small inline card (UPLOAD-v1). */
    handle?: UploadHandle<DoorUploadResult> | null;
    previewUrl?: string | null;
    onRetry?: () => void;
    onCancel?: () => void;
  };
  children?: React.ReactNode;
}) {
  const t = useTheme();
  const copy = useCopy();
  const titleId = useId();
  const subtitleId = useId();
  const frontageHintId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const frontageSnap = useUploadSnapshot(frontage?.handle);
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
        <AddressIllustration name="location" color={color} style={{ marginBottom: 14 }} />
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
        // While it sends, the line says the stage in the upload words
        // (location.frontageUploading still overrides).
        const line = frontage.status === 'uploading' ? { text: txt(copy?.location?.frontageUploading, frontageSnap ? stageText(copy?.upload, frontageSnap as UploadSnapshot) : uploadText(copy?.upload, 'preparing')), tone: frontageSnap?.state.phase === 'paused' ? t.warning : t.muted }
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
            {/* The small inline card: the photo, its bar, Cancel, Try again. */}
            {frontageSnap && (frontage.status === 'uploading' || frontageSnap.state.phase === 'failed') && (
              <UploadInlineCard
                compact
                announce={false}
                snapshot={frontageSnap}
                name={txt(copy?.location?.frontageLabel, 'Add a photo of the building')}
                previewUrl={frontage.previewUrl}
                color={color}
                onCancel={frontage.onCancel}
                onRetry={frontage.onRetry}
                onKeepWaiting={() => frontage.handle?.keepWaiting()}
              />
            )}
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
