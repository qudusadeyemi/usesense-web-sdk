/**
 * CheckInSurface.tsx: the check-in on the web (spec 8.9, SDK-32 to SDK-34, SDK-44).
 *
 * Our screen comes first (PR-3): what a check-in collects, and, before
 * anything else, that a browser check-in is reviewed by a person (SDK-44), so
 * nobody learns that at the end. "Start check-in" records the
 * `address.check_in` consent, then reads the location with the location
 * kind's sampler (the browser asks here, after our screen), then hands the
 * burst to `onStartFace`, which runs the existing face capture. The caller
 * submits the burst with the face session; this screen never decides a
 * result.
 *
 * A location that cannot be read never traps the person: they can try again,
 * or go on to the selfie without it, and the server decides what that means.
 *
 * Used by the runner for a `check_in` step, and by the check-in opened from a
 * link (check-in-app.tsx).
 */

import { useEffect, useId, useRef, useState } from 'react';
import { CHECK_IN_CONSENT_SCREEN, CHECK_IN_TEXT_VERSION, newBurstId, reviewNotice, sampleCheckInBurst, whoseAddressLine, type CheckInBurst } from './check-in';
import type { SubjectAddress } from '../flows/types';
import { canRetryLocation, initialLocationState, queryLocationPermission, readLocationEnv, statusFor, type LocationEnv, type LocationState } from './location';
import type { AddressRunClient } from './address-client';
import { grantConsent, WhatsCollected } from './consent';
import { txt } from '../flows/copy';
import { PrimaryButton, SecondaryButton, useCopy, useTheme } from '../flows/ui';
import { AddressIllustration } from './illustrations/AddressIllustration';

type Phase = 'explain' | LocationState;

export function CheckInSurface({ color, busy, api, env, notice, subjectAddress, operatorName, onStartFace }: {
  color: string; busy: boolean;
  /** Whose address this is (the action's `subject_address`), when the server says. */
  subjectAddress?: SubjectAddress | null;
  /** The operator's display name (the action's `operator_name`), when the server says. */
  operatorName?: string | null;
  /** Why the server refused the last try on this step, shown until the next. */
  notice?: string;
  /** Consent routes, when the caller has them; "what's collected" only where a route reads it. */
  api: (Pick<AddressRunClient, 'recordConsent'> & Partial<Pick<AddressRunClient, 'collected'>>) | null;
  env?: LocationEnv;
  /** Run the selfie for this burst. */
  onStartFace: (burst: CheckInBurst) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const c = copy?.checkIn;
  const envRef = useRef<LocationEnv | null>(null);
  if (!envRef.current) envRef.current = env ?? readLocationEnv();
  const [phase, setPhase] = useState<Phase>('explain');
  const [accuracy, setAccuracy] = useState<number | undefined>(undefined);
  const burstRef = useRef<CheckInBurst | null>(null);
  const samplerRef = useRef<{ cancel: () => void } | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const noticeId = useId();
  const whose = whoseAddressLine(subjectAddress, operatorName, c);
  // False once the screen has gone: nothing resolving later may prompt.
  const mountedRef = useRef(true);
  // The grant is recorded once per screen, however often Start is pressed.
  const grantedRef = useRef<Promise<boolean> | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    headingRef.current?.focus();
    return () => { mountedRef.current = false; samplerRef.current?.cancel(); };
  }, []);
  // Each change after the explanation is announced and takes focus, because
  // it follows a press of ours that left the screen.
  useEffect(() => { if (phase !== 'explain') statusRef.current?.focus(); }, [phase]);

  const locate = async () => {
    const e = envRef.current!;
    const start = initialLocationState(e);
    // Reuse the burst id across a retry: the server is idempotent per burst.
    const burstId = burstRef.current?.burst_id;
    if (start !== 'explain') {
      burstRef.current = (await sampleCheckInBurst(null, { burstId }).promise).burst;
      if (mountedRef.current) setPhase(start);
      return;
    }
    const permission = await queryLocationPermission(e);
    if (!mountedRef.current) return;
    if (permission === 'denied') {
      burstRef.current = (await sampleCheckInBurst(null, { burstId }).promise).burst;
      if (mountedRef.current) setPhase('denied');
      return;
    }
    setPhase('acquiring');
    samplerRef.current?.cancel();
    const s = sampleCheckInBurst(e.geolocation, { burstId });
    samplerRef.current = s;
    const r = await s.promise;
    if (samplerRef.current !== s || !mountedRef.current) return;
    burstRef.current = r.burst;
    const best = r.burst.readings.reduce<number | undefined>((m, x) => (x.accuracy_m === null ? m : m === undefined ? x.accuracy_m : Math.min(m, x.accuracy_m)), undefined);
    setAccuracy(best);
    setPhase(r.state);
  };

  const start = async () => {
    if (grantedRef.current) return;
    setStarting(true);
    grantedRef.current = grantConsent(api, 'address.check_in', CHECK_IN_TEXT_VERSION, CHECK_IN_CONSENT_SCREEN);
    await grantedRef.current;
    // Gone while the grant was being written: no location prompt.
    if (!mountedRef.current) return;
    await locate();
  };

  const toFace = () => {
    samplerRef.current?.cancel();
    const burst = burstRef.current ?? { burst_id: newBurstId(), trigger: 'check_in' as const, readings: [], attestation_tier: 'none' as const };
    onStartFace(burst);
  };

  const status = phase === 'explain' ? null
    : phase === 'acquiring' ? { text: txt(c?.locating, 'Reading your location…'), tone: t.muted }
    : phase === 'ready' ? { text: statusFor('ready', accuracy, copy?.location).text, tone: t.success }
    : { text: `${statusFor(phase, undefined, copy?.location).text.replace(/ You can still continue without it\.$/, '')} ${txt(c?.noLocation, 'Without your location, this check-in may not count.')}`, tone: t.warning };

  return (
    <section aria-labelledby={titleId} style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380 }}>
      <div>
        <AddressIllustration name="check_in" color={color} style={{ marginBottom: 14 }} />
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>
          {txt(c?.title, 'Check in at your address')}
        </h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>
          {txt(c?.subtitle, 'We read your location once, then take a selfie. It takes about 10 seconds.')}
        </p>
        {whose && <p style={{ color: t.fg, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>{whose}</p>}
      </div>
      {notice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{notice}</p>}
      <p id={noticeId} role="note" style={{ margin: 0, padding: '10px 12px', border: `1px solid ${t.border}`, borderRadius: t.radius, background: t.card, color: t.fg, fontFamily: t.fontBody, fontSize: 14 }}>
        {reviewNotice(c)}
      </p>

      <div ref={statusRef} role="status" aria-live="polite" tabIndex={-1} style={{ outline: 'none', color: status?.tone ?? t.muted, fontFamily: t.fontBody, fontSize: 14 }}>
        {status?.text ?? ''}
      </div>

      {phase === 'explain' && (
        <>
          {api?.collected && <WhatsCollected api={{ recordConsent: api.recordConsent, collected: api.collected }} textVersion={CHECK_IN_TEXT_VERSION} screenId={CHECK_IN_CONSENT_SCREEN} />}
          <PrimaryButton color={color} disabled={busy || starting} onClick={() => void start()}>{txt(c?.start, 'Start check-in')}</PrimaryButton>
        </>
      )}
      {phase !== 'explain' && phase !== 'acquiring' && (
        <>
          <PrimaryButton color={color} disabled={busy} onClick={toFace}>{txt(c?.continueToSelfie, 'Continue to selfie')}</PrimaryButton>
          {canRetryLocation(phase) && <SecondaryButton disabled={busy} onClick={() => void locate()}>{txt(copy?.location?.retry, txt(copy?.buttons?.tryAgain, 'Try again'))}</SecondaryButton>}
        </>
      )}
    </section>
  );
}
