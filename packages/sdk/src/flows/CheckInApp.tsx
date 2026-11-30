/**
 * CheckInApp.tsx: a check-in opened from a prompt's link, outside a Flow run
 * (spec 8.9 SDK-33, 16.9, 17). The web half of WP 15: no background work and
 * no local notifications on the web, but a check-in prompted by the
 * operator's relay must work when its link is opened in a browser.
 *
 * It reads the exchange code from the link and removes it from the address
 * bar first, swaps it for an address token, then runs the same check-in
 * screen the runner uses, the existing face capture, and the check-in route.
 * The token is held in a ref for the page's life: never in a URL, never in
 * browser storage. The result is shown with the SDK-44 rule (a browser
 * check-in is received and reviewed, never "passed").
 */

import { useEffect, useRef, useState } from 'react';
import { PrimerFrame } from '../components/FacePrimer';
import { VerificationCaptureEngine } from '../components/VerificationCaptureEngine';
import type { CaptureSessionData, Environment } from '../types';
import { createAddressTokenClient, newWebBinding, takePromptLink, type AddressToken, type AddressTokenClient, type PromptLink } from './address-token';
import { CheckInSurface } from './CheckInSurface';
import { buildCheckInBody, checkInOutcomeCopy, type CheckInBurst } from './check-in';
import type { InitSessionResponse } from './client';
import { mergeCopy, txt, type FlowCopy } from './copy';
import { injectBrandFonts, useFlowTheme, type FlowAppearance } from './theme';
import { FlowError, type SubjectAddress } from './types';
import { isStepRefusal, stepRefusedText } from './run-state';
import { CopyCtx, PrimaryButton, ResultFocus, Spinner, ThemeCtx, primerTokens } from './ui';
import { apiV1Base } from '../utils/api-base';

/** Options for `flows.checkIn`. */
export interface CheckInLinkOptions {
  /**
   * The prompt link the page was opened with. Default: the page's own
   * address. When it is the page's own address (left out, or equal to
   * `location.href`), the exchange code is removed from the address bar at
   * once, before anything is painted.
   */
  link?: string;
  /** Override the API base URL. Default: https://api.usesense.ai */
  apiBaseUrl?: string;
  /** Mount target. Default: a full-screen overlay appended to document.body. */
  container?: HTMLElement;
  /** White-label appearance, as for `flows.run`. */
  appearance?: FlowAppearance;
  /** White-label copy, as for `flows.run` (the `checkIn` group). */
  copy?: FlowCopy;
  /** Brand name for the header and footer. */
  displayName?: string;
  /** Brand logo for the header. */
  logoUrl?: string;
  /** Fired when the person cancels. */
  onCancel?: () => void;
}

/**
 * What `flows.checkIn` resolves with, once the person taps Done. Deliberately
 * not the server's raw result: a browser check-in is reviewed by a person
 * before it counts (SDK-44), so whether it counted is for your backend to
 * read from the window, never for the page to decide on.
 */
export interface CheckInLinkResult {
  /**
   * True when the server took the check-in in (it will be reviewed); false
   * when it was turned away (not at the address, outside the check-in time,
   * the selfie not matched, or the check already finished).
   */
  received: boolean;
  /** The server's wording key (`check_in.recorded`, `check_in.not_at_place` ...). */
  messageKey: string;
}

/** What the page holds about the answer, for its own end screen. */
interface CheckInAnswerShown {
  result: string;
  messageKey: string;
}

/** A held face session is used only while younger than this (the server allows 30 minutes). */
const HELD_SESSION_MAX_MS = 20 * 60_000;

type Phase =
  | { kind: 'opening' }
  | { kind: 'check_in'; notice?: string }
  | { kind: 'face'; session: CaptureSessionData; burst: CheckInBurst }
  | { kind: 'submitting' }
  | { kind: 'done'; result: CheckInAnswerShown }
  | { kind: 'failed'; error: FlowError };

export function CheckInApp({ options, onResult, onError, client, promptLink }: {
  options: CheckInLinkOptions;
  onResult: (r: CheckInLinkResult) => void;
  onError: (e: FlowError) => void;
  /** For tests. */
  client?: AddressTokenClient;
  /** The link as `flows.checkIn` already read it (and scrubbed) before mounting. */
  promptLink?: PromptLink;
}) {
  const theme = useFlowTheme(options.appearance);
  useEffect(() => { injectBrandFonts(options.appearance); }, [options.appearance?.typography?.fontCss]);
  const copy = mergeCopy(options.copy, undefined);
  const c = copy?.checkIn;
  const clientRef = useRef<AddressTokenClient>(client ?? createAddressTokenClient({ apiBaseUrl: options.apiBaseUrl }));
  // The address token: here, and only here, for the page's life.
  const tokenRef = useRef<AddressToken | null>(null);
  const startedRef = useRef(false);
  // The exchange's binding for this page, in memory beside the token.
  const bindingRef = useRef<string>(newWebBinding());
  const [phase, setPhase] = useState<Phase>({ kind: 'opening' });
  // The face session the opening started, and whose address it said this is.
  const heldSessionRef = useRef<{ s: InitSessionResponse; at: number } | null>(null);
  const [whose, setWhose] = useState<{ address: SubjectAddress | null; operator: string | null }>({ address: null, operator: null });
  // Read during the first render, before anything is painted, and the code
  // taken out of the address bar then (flows.checkIn does it before
  // mounting): never left showing while the page draws.
  const [link] = useState<PromptLink>(() => promptLink ?? takePromptLink(options.link));

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    if (!link.code) {
      setPhase({ kind: 'failed', error: new FlowError('token_invalid', 'The link has no code', 'code_invalid') });
      return;
    }
    clientRef.current.exchange(link.code, bindingRef.current).then(
      (t) => {
        tokenRef.current = { ...t, windowId: t.windowId ?? link.windowId, claimId: t.claimId ?? link.claimId };
        // A check-in needs a window (contract); a claim-only prompt is not one.
        if (!tokenRef.current.windowId) {
          setPhase({ kind: 'failed', error: new FlowError('token_invalid', 'This link is not for a check-in', 'not_a_check_in') });
          return;
        }
        // The face session first (contract, out of a run, step 1): its answer
        // says whose address this is, which the explanation shows before
        // anything is asked. The session is kept for this check-in's selfie.
        return clientRef.current.initCheckInSession(tokenRef.current).then((sess) => {
          heldSessionRef.current = { s: sess, at: Date.now() };
          setWhose({ address: sess.subject_address ?? null, operator: sess.operator_name ?? null });
          setPhase({ kind: 'check_in' });
        });
      },
    ).catch((e) => setPhase({ kind: 'failed', error: e instanceof FlowError ? e : new FlowError('unknown', String(e)) }));
  }, [link]);

  const startFace = async (burst: CheckInBurst) => {
    const token = tokenRef.current;
    if (!token) return;
    setPhase({ kind: 'submitting' });
    try {
      // The session started on opening, used once and while still fresh (the
      // server refuses one started over 30 minutes before the check-in);
      // otherwise, and after a refused try, a new one.
      const held = heldSessionRef.current;
      heldSessionRef.current = null;
      const s = held && Date.now() - held.at < HELD_SESSION_MAX_MS ? held.s : await clientRef.current.initCheckInSession(token);
      setPhase({
        kind: 'face', burst,
        session: {
          session_id: s.session_id, session_token: s.session_token, nonce: s.nonce,
          // Out of a run no run view names the environment: the init-session
          // does (contract). Without it a sandbox window's selfie would upload
          // to production and never resolve.
          environment: sessionEnvironment(s.environment),
          policy: s.policy as CaptureSessionData['policy'],
          upload: s.upload as CaptureSessionData['upload'],
          geometric_coherence: (s.geometric_coherence as CaptureSessionData['geometric_coherence']) ?? null,
          evidence: (s.evidence as CaptureSessionData['evidence']) ?? null,
        },
      });
    } catch (e) {
      setPhase({ kind: 'failed', error: e instanceof FlowError ? e : new FlowError('unknown', String(e)) });
    }
  };

  const submit = async (burst: CheckInBurst, sessionId: string) => {
    const token = tokenRef.current;
    if (!token) return;
    setPhase({ kind: 'submitting' });
    try {
      const r = await clientRef.current.submitCheckIn(token, buildCheckInBody(burst, sessionId));
      setPhase({ kind: 'done', result: { result: r.result, messageKey: r.message_key } });
    } catch (e) {
      const err = e instanceof FlowError ? e : new FlowError('unknown', String(e));
      if (err.serverCode === 'window_ended') {
        setPhase({ kind: 'done', result: { result: 'window_ended', messageKey: 'check_in.window_ended' } });
      } else if (isStepRefusal(err)) {
        // Nothing was recorded and the check-in may be taken again (contract,
        // refusals): back to the explanation, which records the consent again
        // and starts a new face session.
        setPhase({ kind: 'check_in', notice: stepRefusedText(err, copy) });
      } else {
        setPhase({ kind: 'failed', error: err });
      }
    }
  };

  const cancel = () => {
    options.onCancel?.();
    onError(new FlowError('cancelled', 'The check-in was cancelled'));
  };

  if (phase.kind === 'face') {
    return (
      <VerificationCaptureEngine
        sessionData={phase.session}
        environment={phase.session.environment}
        apiBaseUrl={options.apiBaseUrl ? apiV1Base(options.apiBaseUrl) : undefined}
        appearance={options.appearance}
        copy={options.copy}
        branding={options.displayName || options.logoUrl ? { display_name: options.displayName ?? '', logo_url: options.logoUrl ?? null, primary_color: theme.primary, redirect_url: null } : undefined}
        showIntro={false}
        onCancel={cancel}
        onComplete={() => void submit(phase.burst, phase.session.session_id)}
        onError={(msg) => setPhase({ kind: 'failed', error: new FlowError('provider_unavailable', msg) })}
      />
    );
  }

  let body: React.ReactNode;
  if (phase.kind === 'opening' || phase.kind === 'submitting') {
    body = (
      <div role="status" aria-live="polite" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
        <Spinner color={theme.primary} />
        <span style={{ fontFamily: theme.fontBody, color: theme.fg }}>
          {phase.kind === 'opening' ? txt(c?.opening, 'Opening your check-in…') : txt(copy?.loading?.verifying, 'Verifying')}
        </span>
      </div>
    );
  } else if (phase.kind === 'check_in') {
    const token = tokenRef.current;
    body = (
      <CheckInSurface
        color={theme.primary}
        busy={false}
        api={token?.windowId ? { recordConsent: (b) => clientRef.current.recordConsent(token, b) } : null}
        notice={phase.notice}
        subjectAddress={whose.address}
        operatorName={whose.operator}
        onStartFace={(burst) => void startFace(burst)}
      />
    );
  } else if (phase.kind === 'done') {
    const o = checkInOutcomeCopy(phase.result.result, phase.result.messageKey, c);
    body = (
      <ResultFocus title={o.title} subtitle={o.body}>
        <PrimaryButton color={theme.primary} onClick={() => onResult({ received: o.tone === 'ok', messageKey: phase.result.messageKey })}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
      </ResultFocus>
    );
  } else {
    const notCheckIn = phase.error.serverCode === 'not_a_check_in';
    // 429 rate_limited: the window's check-in sessions for today are used up.
    const limited = phase.error.serverCode === 'rate_limited';
    const invalid = !notCheckIn && !limited && (phase.error.code === 'token_invalid' || phase.error.code === 'token_expired');
    body = (
      <ResultFocus
        title={notCheckIn ? txt(c?.notACheckIn, 'This link is not for a check-in')
          : limited ? txt(c?.rateLimited, 'No more check-ins can be started today')
          : invalid ? txt(c?.linkInvalid, 'This link has expired or was already used') : txt(copy?.errors?.generic, 'Something went wrong')}
        subtitle={notCheckIn ? 'Open it in the app it came from.'
          : limited ? 'Try again tomorrow.'
          : invalid ? 'Open the latest message you were sent, or ask for a new link.' : phase.error.message}
      >
        <PrimaryButton color={theme.primary} onClick={() => onError(phase.error)}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
      </ResultFocus>
    );
  }

  return (
    <ThemeCtx.Provider value={theme}>
      <CopyCtx.Provider value={copy}>
        <PrimerFrame
          tokens={primerTokens(theme, theme.primary)}
          brandName={options.displayName}
          logoUrl={options.logoUrl}
          onCancel={cancel}
          cancelLabel={txt(copy?.buttons?.cancel, 'Cancel')}
          fixed
        >{body}</PrimerFrame>
      </CopyCtx.Provider>
    </ThemeCtx.Provider>
  );
}

/** The environment the init-session named, when it named a known one. */
export function sessionEnvironment(v: unknown): Environment | undefined {
  return v === 'sandbox' || v === 'production' ? v : undefined;
}
