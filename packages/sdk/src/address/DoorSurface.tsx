/**
 * DoorSurface.tsx: the door photo on the web (spec 9.6, 9.7, SDK-43).
 *
 * Our explanation first (PR-3): what is taken and why, the location read
 * with each photo included; "Open the camera" records the
 * `address.door_capture` consent, then lets the browser ask for the location
 * (never over the live camera), and only then asks for the camera. The live view frames the shot ("step back so the door and
 * signboard fit") and shows the location accuracy (DR-16). There is no
 * gallery: photos come only from the live camera (DR-15).
 *
 * Each press takes one photo: drawn at 960 px, JPEG 80 (DR-17), uploaded at
 * once through the run's document route, and tied to a burst started at the
 * shutter (DR-15). Up to three. "Use these photos" waits for uploads and
 * bursts in flight, stops the camera, drops every local copy and advances
 * with the stored ids. A camera that will not open never traps the person:
 * they can try again or continue without photos, and the server decides.
 */

import { useEffect, useId, useRef, useState } from 'react';
import {
  DOOR_BURST_MS, DOOR_CONSENT_SCREEN, DOOR_MAX_PHOTOS, DOOR_MIN_PHOTOS, DOOR_TEXT_VERSION, blobToBase64, buildDoorInputs,
  cameraErrorReason, captureDoorFrame, contractCameraError, doorCameraConstraints, type DoorPhoto,
} from './door';
import { sampleCheckInBurst, type CheckInBurst } from './check-in';
import { initialLocationState, queryLocationPermission, readLocationEnv, sampleBestFix, type LocationEnv } from './location';
import type { AddressRunClient } from './address-client';
import { grantConsent, WhatsCollected } from './consent';
import { txt, type FlowCopy } from '../flows/copy';
import { PrimaryButton, SecondaryButton, useCopy, useTheme } from '../flows/ui';
import { AddressIllustration } from './illustrations/AddressIllustration';
import { visionBlurredText, visionRefusal, visionRefusalText, visionSeenText, type VisionResult } from './vision';

/** What storing one door photo answers: its id, and what the vision check saw when it is on. */
export interface DoorUploadResult {
  documentId: string;
  vision?: VisionResult | null;
}

/** The camera seam (navigator.mediaDevices in a browser). */
export interface DoorMedia {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
}

interface Shot {
  key: number;
  url: string;
  capturedAt: string;
  status: 'uploading' | 'done' | 'failed';
  documentId?: string;
  burst?: Promise<CheckInBurst | null>;
  /** What the vision check saw (DR-16), when it is on. */
  vision?: VisionResult | null;
}

export function cameraErrorText(reason: string, d?: FlowCopy['door']): string {
  if (reason === 'denied' || reason === 'blocked') {
    return txt(d?.cameraBlocked, 'The camera is turned off for this page. Allow it in your browser settings and try again, or continue without photos.');
  }
  return txt(d?.cameraFailed, 'The camera could not be opened. Try again, or continue without photos.');
}

export function DoorSurface({ color, busy, api, notice, onUpload, onSubmit, media, env, capture, toBase64, minPhotos = DOOR_MIN_PHOTOS, maxPhotos = DOOR_MAX_PHOTOS }: {
  color: string; busy: boolean;
  /**
   * Why the server refused the last submit on this step. The explanation and
   * consent were already given on this step, so the screen goes straight
   * back to the live camera, with this line.
   */
  notice?: string;
  /** The step's photo counts (doorPhotoLimits). */
  minPhotos?: number; maxPhotos?: number;
  api: Pick<AddressRunClient, 'recordConsent' | 'collected'> | null;
  /**
   * Store one photo (base64 JPEG); resolves to its document id, or to the id
   * with the vision result. Rejects with the route's FlowError: a vision
   * refusal (`not_checked:frontage_blur`, `interior_image`,
   * `vision_unavailable`) is said in words and the photo is taken again.
   */
  onUpload: (base64: string) => Promise<string | DoorUploadResult>;
  onSubmit: (inputs: Record<string, unknown>) => void;
  media?: DoorMedia | null;
  env?: LocationEnv;
  capture?: (video: HTMLVideoElement) => Promise<Blob>;
  toBase64?: (blob: Blob) => Promise<string>;
}) {
  const t = useTheme();
  const copy = useCopy();
  const d = copy?.door;
  const mediaRef = useRef<DoorMedia | null>(null);
  if (mediaRef.current === null) {
    mediaRef.current = media !== undefined ? media
      : typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function' ? navigator.mediaDevices : null;
  }
  const envRef = useRef<LocationEnv | null>(null);
  if (!envRef.current) envRef.current = env ?? readLocationEnv();
  const [phase, setPhase] = useState<'explain' | 'locating' | 'opening' | 'live' | 'error' | 'submitting'>('explain');
  const [errorReason, setErrorReason] = useState<string>('');
  const [shots, setShots] = useState<Shot[]>([]);
  // The list as of the last change, read after an await (state lags a render).
  const shotsRef = useRef<Shot[]>([]);
  const updateShots = (fn: (prev: Shot[]) => Shot[]) => {
    shotsRef.current = fn(shotsRef.current);
    setShots(shotsRef.current);
  };
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [status, setStatus] = useState('');
  // Why the vision check refused the last photo; cleared by the next one.
  const [visionNotice, setVisionNotice] = useState<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const cancelsRef = useRef<(() => void)[]>([]);
  const keyRef = useRef(0);
  // Photo bursts still reading (each closes within 10 s of its shutter).
  const pendingBurstsRef = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shutterRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const framingId = useId();
  // False once the step has gone: nothing that resolves later may open the
  // camera, prompt, or set state.
  const mountedRef = useRef(true);

  const stopCamera = () => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };
  const dropLocalCopies = () => {
    for (const s of shotsRef.current) { try { URL.revokeObjectURL(s.url); } catch { /* already gone */ } }
  };

  useEffect(() => {
    mountedRef.current = true;
    headingRef.current?.focus();
    // A refused submit: back to the live camera, not the explanation.
    if (notice) void openCamera();
    return () => {
      mountedRef.current = false;
      stopCamera();
      cancelsRef.current.forEach((c) => c());
      dropLocalCopies();
    };
  }, []);

  // Attach the stream once the video element exists.
  useEffect(() => {
    if (phase !== 'live' || !videoRef.current || !streamRef.current) return;
    const v = videoRef.current;
    v.srcObject = streamRef.current;
    try {
      void v.play?.()?.catch?.(() => { /* autoplay refused: muted inline video normally plays; nothing to do */ });
    } catch { /* an engine without play(): the srcObject still renders */ }
    shutterRef.current?.focus();
  }, [phase]);

  const openCamera = async () => {
    if (!mediaRef.current) { setErrorReason('unavailable'); setPhase('error'); return; }
    setPhase('opening');
    setStatus(txt(d?.opening, 'Opening the camera…'));
    try {
      const stream = await mediaRef.current.getUserMedia(doorCameraConstraints());
      // The step left while the browser was asking: stop the stream it gave
      // late, so the camera light goes off and nothing is shown.
      if (!mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      setPhase('live');
      setStatus('');
    } catch (e) {
      if (!mountedRef.current) return;
      setStatus('');
      setErrorReason(cameraErrorReason(e));
      setPhase('error');
    }
  };

  const start = async () => {
    await grantConsent(api, 'address.door_capture', DOOR_TEXT_VERSION, DOOR_CONSENT_SCREEN);
    // The consent write was in flight when the step left: no prompt at all.
    if (!mountedRef.current) return;
    await askLocation();
    if (!mountedRef.current) return;
    await openCamera();
  };

  /**
   * The location question, after our explanation and before the camera, so
   * the browser never asks over the live view. Starts the accuracy line's
   * reading, and waits only while the browser is asking: an answer, an error
   * or its watchdog moves on to the camera. Nothing to wait for when the
   * permission is already known, or when the page cannot read a location.
   */
  const askLocation = async () => {
    const e = envRef.current;
    if (!e?.geolocation || initialLocationState(e) !== 'explain') return;
    const permission = await queryLocationPermission(e);
    if (!mountedRef.current || permission === 'denied') return;
    let answered: () => void = () => {};
    const answer = new Promise<void>((r) => { answered = r; });
    const s = sampleBestFix(e.geolocation, { maxWaitMs: DOOR_BURST_MS }, (fix) => {
      answered();
      if (mountedRef.current && fix.accuracyM !== undefined) setAccuracy((m) => (m === null ? fix.accuracyM! : Math.min(m, fix.accuracyM!)));
    });
    cancelsRef.current.push(s.cancel);
    void s.promise.then(() => answered());
    if (permission === 'granted') return;
    setPhase('locating');
    setStatus(txt(d?.locationAsk, 'Your browser will ask to share your location. The camera opens after you answer.'));
    await answer;
  };

  const shoot = async () => {
    const video = videoRef.current;
    if (!video || shotsRef.current.length >= maxPhotos) return;
    let blob: Blob;
    try {
      blob = await (capture ?? captureDoorFrame)(video);
    } catch {
      if (!mountedRef.current) return;
      setStatus(txt(d?.cameraFailed, 'The camera could not be opened. Try again, or continue without photos.'));
      return;
    }
    if (!mountedRef.current) return;
    const key = ++keyRef.current;
    const capturedAt = new Date().toISOString();
    // DR-15: a burst from the shutter, closed within 10 seconds of it,
    // counted from the shutter and not from the first reading.
    const sampler = sampleCheckInBurst(envRef.current?.geolocation ?? null, { trigger: 'door', maxWaitMs: DOOR_BURST_MS, deadlineMs: DOOR_BURST_MS });
    cancelsRef.current.push(sampler.cancel);
    pendingBurstsRef.current += 1;
    const burst = sampler.promise.then((r) => r.burst, () => null).finally(() => { pendingBurstsRef.current -= 1; });
    void burst.then((b) => {
      if (!mountedRef.current) return;
      const acc = b?.readings.reduce<number | null>((m, x) => (x.accuracy_m === null ? m : m === null ? x.accuracy_m : Math.min(m, x.accuracy_m)), null);
      if (acc != null) setAccuracy(acc);
    });
    const url = URL.createObjectURL(blob);
    updateShots((prev) => [...prev, { key, url, capturedAt, status: 'uploading', burst }]);
    setStatus(txt(d?.uploading, 'Adding your photo…'));
    setVisionNotice(null);
    let documentId: string | null = null;
    let vision: VisionResult | null = null;
    let refused: ReturnType<typeof visionRefusal> = null;
    try {
      const b64 = await (toBase64 ?? blobToBase64)(blob);
      const r = await onUpload(b64);
      if (typeof r === 'string') documentId = r || null;
      else { documentId = r.documentId || null; vision = r.vision ?? null; }
    } catch (e) {
      documentId = null;
      refused = visionRefusal(e);
    }
    // Gone while uploading: the unmount already dropped the local copies.
    if (!mountedRef.current) { try { URL.revokeObjectURL(url); } catch { /* already gone */ } return; }
    if (refused) {
      // Nothing was stored: the photo leaves the list and is taken again.
      // The check being down is never a failure: no "continue without".
      try { URL.revokeObjectURL(url); } catch { /* already gone */ }
      updateShots((prev) => prev.filter((s) => s.key !== key));
      setVisionNotice(visionRefusalText(refused, d));
      setStatus('');
      shutterRef.current?.focus();
      return;
    }
    updateShots((prev) => prev.map((s) => (s.key === key ? { ...s, status: documentId ? 'done' : 'failed', documentId: documentId ?? undefined, vision } : s)));
    const count = shotsRef.current.findIndex((s) => s.key === key) + 1;
    setStatus(documentId
      ? txt(d?.photoCount, 'Photo {n} of up to {max} added.').replace('{n}', String(count)).replace('{max}', String(maxPhotos))
      : txt(d?.uploadFailed, 'That photo did not upload. Take it again.'));
  };

  const remove = (key: number) => {
    const gone = shotsRef.current.find((s) => s.key === key);
    if (gone) URL.revokeObjectURL(gone.url);
    updateShots((prev) => prev.filter((s) => s.key !== key));
    shutterRef.current?.focus();
  };

  const finish = async () => {
    const done = shotsRef.current.filter((s) => s.status === 'done' && s.documentId);
    if (done.length < minPhotos) return;
    setPhase('submitting');
    stopCamera();
    if (pendingBurstsRef.current > 0) setStatus(txt(d?.finishingLocation, 'Finishing the location reading for your photos…'));
    const photos: DoorPhoto[] = [];
    for (const s of done) photos.push({ documentId: s.documentId!, capturedAt: s.capturedAt, burst: (await s.burst) ?? null });
    if (!mountedRef.current) return;
    dropLocalCopies();
    updateShots(() => []);
    onSubmit(buildDoorInputs(photos));
  };

  /**
   * Continue without photos. After a camera that would not open, with the
   * contract's reason for it; after uploads that failed, as `unavailable`
   * (the contract allows `camera_error` only with `photos: []`, and a photo
   * that cannot be stored is a camera that cannot give one).
   */
  const skip = (reason: string = errorReason) => {
    stopCamera();
    cancelsRef.current.forEach((c) => c());
    dropLocalCopies();
    updateShots(() => []);
    onSubmit(buildDoorInputs([], contractCameraError(reason)));
  };

  const uploading = shots.some((s) => s.status === 'uploading');
  const ready = shots.filter((s) => s.status === 'done').length >= minPhotos && !uploading;
  // An upload failed and the photos stored are not enough to go on: a way out.
  const stuck = shots.some((s) => s.status === 'failed') && !ready && !uploading;
  const held = busy || phase === 'submitting';

  return (
    <section aria-labelledby={titleId} style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 420 }}>
      <div>
        {/* The intro only: once the camera is open, the camera is the picture. */}
        {phase === 'explain' && <AddressIllustration name="door" color={color} style={{ marginBottom: 14 }} />}
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>
          {txt(d?.title, 'Show us your front door')}
        </h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>
          {txt(d?.subtitle, 'Take one to three photos of the front of your home or shop, from outside. Photos are taken here with your camera; you cannot upload one. Your location is read as each photo is taken, to check the photos were taken at the address.')}
        </p>
      </div>

      {notice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{notice}</p>}
      {visionNotice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{visionNotice}</p>}

      {phase === 'explain' && (
        <>
          {api && <WhatsCollected api={api} textVersion={DOOR_TEXT_VERSION} screenId={DOOR_CONSENT_SCREEN} />}
          <PrimaryButton color={color} disabled={held} onClick={() => void start()}>{txt(d?.start, 'Open the camera')}</PrimaryButton>
        </>
      )}

      {(phase === 'live' || phase === 'opening' || phase === 'submitting') && (
        <>
          <div style={{ position: 'relative', width: '100%', aspectRatio: '3 / 4', background: '#000', borderRadius: t.radius, overflow: 'hidden' }}>
            <video ref={videoRef} autoPlay playsInline muted aria-label={txt(d?.title, 'Camera view')} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            <p id={framingId} style={{ position: 'absolute', left: 8, right: 8, top: 8, margin: 0, padding: '6px 10px', borderRadius: 8, background: 'rgba(0,0,0,0.55)', color: '#fff', fontFamily: t.fontBody, fontSize: 14, textAlign: 'center' }}>
              {txt(d?.framing, 'Step back so the door and any signboard or number fit in the frame.')}
            </p>
          </div>
          <p style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 13 }}>
            {accuracy !== null
              ? txt(d?.accuracy, 'Location accurate to about {accuracy} m').replace('{accuracy}', String(Math.round(accuracy)))
              : txt(d?.noLocation, 'Location not read yet.')}
          </p>
          {shots.length > 0 && (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', gap: 8 }}>
              {shots.map((s, i) => (
                <li key={s.key} style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center' }}>
                  <img src={s.url} alt={txt(d?.photoAlt, 'Photo {n}').replace('{n}', String(i + 1))} style={{ width: 72, height: 96, objectFit: 'cover', borderRadius: 8, border: `1px solid ${s.status === 'failed' ? t.destructive : t.border}` }} />
                  <button type="button" disabled={held} onClick={() => remove(s.key)} aria-label={`${txt(d?.retake, 'Remove')} ${i + 1}`}
                    style={{ background: 'none', border: 'none', color: t.fg, textDecoration: 'underline', cursor: 'pointer', fontFamily: t.fontBody, fontSize: 12 }}>
                    {txt(d?.retake, 'Remove')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {shots.some((s) => s.vision) && (
            <ul aria-label={txt(d?.sawTitle, 'What the check saw')} style={{ margin: 0, paddingLeft: 18, color: t.fg, fontFamily: t.fontBody, fontSize: 13 }}>
              {shots.map((s, i) => {
                const seen = [visionSeenText(s.vision, d), visionBlurredText(s.vision, d)].filter(Boolean).join(' ');
                return seen ? <li key={s.key}>{txt(d?.photoAlt, 'Photo {n}').replace('{n}', String(i + 1))}: {seen}</li> : null;
              })}
            </ul>
          )}
          {(() => {
            const off = held || phase !== 'live' || shots.length >= maxPhotos;
            return (
              <button ref={shutterRef} type="button" disabled={off} aria-describedby={framingId} onClick={() => void shoot()} style={{
                background: t.buttonStyle === 'outline' ? 'transparent' : color, color: t.buttonStyle === 'outline' ? color : t.primaryFg,
                border: t.buttonStyle === 'outline' ? `1.5px solid ${color}` : 'none', borderRadius: t.buttonRadius, padding: '14px 16px',
                fontSize: 16, fontWeight: 600, fontFamily: t.fontBody, cursor: off ? 'default' : 'pointer', opacity: off ? 0.5 : 1, width: '100%',
              }}>
                {shots.length === 0 ? txt(d?.shutter, 'Take photo') : txt(d?.takeAnother, 'Take another photo')}
              </button>
            );
          })()}
          <SecondaryButton disabled={held || !ready} onClick={() => void finish()}>{txt(d?.usePhotos, 'Use these photos')}</SecondaryButton>
          {stuck && <SecondaryButton disabled={held} onClick={() => skip('unavailable')}>{txt(d?.skip, 'Continue without photos')}</SecondaryButton>}
        </>
      )}

      {phase === 'error' && (
        <>
          <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{cameraErrorText(errorReason, d)}</p>
          <PrimaryButton color={color} disabled={held} onClick={() => void openCamera()}>{txt(copy?.buttons?.tryAgain, 'Try again')}</PrimaryButton>
          <SecondaryButton disabled={held} onClick={() => skip()}>{txt(d?.skip, 'Continue without photos')}</SecondaryButton>
        </>
      )}

      <div role="status" aria-live="polite" style={{ color: t.muted, fontFamily: t.fontBody, fontSize: 13 }}>{status}</div>
    </section>
  );
}
