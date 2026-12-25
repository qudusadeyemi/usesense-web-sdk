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
 *
 * Phases 4 and 5: a claim's prompt (an address token) is handled here too,
 * on the same exchange and the same screens (link-intent.ts): a monitoring
 * refresh or a reviewer's or dispute's check-in opens the claim's check-in
 * window and runs this check-in on it; the move question posts its answer;
 * "The address was typed wrong" and "I've moved" re-enter the address on
 * the address capture screen (recapture); a dispute update can be disputed
 * again. Nothing passive: a browser never observes in the background.
 */

import { useEffect, useRef, useState } from 'react';
import { PrimerFrame } from '../components/FacePrimer';
import { VerificationCaptureEngine } from '../components/VerificationCaptureEngine';
import type { CaptureSessionData, Environment } from '../types';
import { createAddressTokenClient, newWebBinding, takePromptLink, windowTokenFrom, type BillHomeAnswer, type LinkVisit, type LinkVisitBooking, type AddressToken, type AddressTokenClient, type PromptLink } from './address-token';
import { CheckInSurface } from './CheckInSurface';
import { buildCheckInBody, checkInOutcomeCopy, type CheckInBurst } from './check-in';
import { mergeCopy, txt, type FlowCopy } from '../flows/copy';
import { injectBrandFonts, useFlowTheme, type FlowAppearance } from '../flows/theme';
import { FlowError, type SubjectAddress } from '../flows/types';
import { isStepRefusal, stepRefusedText } from './step-refusal';
import { linkIntent, type LinkStep } from './link-intent';
import { AddressSurface, type AddressApi } from './AddressSurface';
import { DisputeSurface } from './DisputeSurface';
import { ClaimDocumentSurface } from './ClaimDocumentSurface';
import { VisitBookedSurface, VisitSurface } from './VisitSurface';
import { VISIT_CONSENT_SCREEN, VISIT_TEXT_VERSION, nextWorkingDays, type VisitChangeApi, type VisitDraft } from './visit';
import { ADDRESS_CONSENT_SCREEN, ADDRESS_TEXT_VERSION, consentLocale } from './address';
import type { ConsentBody } from './address-client';
import type { DisputeResult } from './dispute';
import { CopyCtx, PrimaryButton, ResultFocus, SecondaryButton, Spinner, ThemeCtx, primerTokens } from '../flows/ui';
import { IllustratedResult, checkInOutcomeArt, type AddressIllustrationName } from './illustrations/AddressIllustration';
import { apiV1Base } from '../utils/api-base';
import { useUploadEvents, type UploadEvent } from '../upload/events';

/** Options for `AddressCheck.open`. */
export interface AddressCheckOptions {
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
  /** Every upload (a proof of address, the selfie), as `onUploadEvent` on `flows.run`. */
  onUploadEvent?: (event: UploadEvent) => void;
  /**
   * For a reviewer's request (`a=requested_step`) or a dispute update
   * (`a=open_result`), whose link does not say what is asked: the step your
   * backend knows was requested (the evidence request's kind, or the
   * dispute's `requested_evidence`). `check_in` for a check-in, `recapture`
   * for re-entering the address, `dispute` for "This is wrong". Left out,
   * the person picks from what the web can do.
   */
  step?: LinkStep;
}

/**
 * What `AddressCheck.open` resolves with, once the person taps Done. Deliberately
 * not the server's raw result: a browser check-in is reviewed by a person
 * before it counts (SDK-44), so whether it counted is for your backend to
 * read from the window, never for the page to decide on.
 */
export interface AddressCheckResult {
  /**
   * True when the server took the check-in in (it will be reviewed); false
   * when it was turned away (not at the address, outside the check-in time,
   * the selfie not matched, or the check already finished).
   */
  received: boolean;
  /** The server's wording key (`check_in.recorded`, `check_in.not_at_place` ...). */
  messageKey: string;
  /**
   * Set when the link was not a check-in: `answer` (the move question),
   * `dispute` ("This is wrong"), `recapture` (the address entered again,
   * with nothing more to do now). Absent for a check-in.
   */
  kind?: 'answer' | 'dispute' | 'recapture';
}

/** What the page holds about the answer, for its own end screen. */
interface CheckInAnswerShown {
  result: string;
  messageKey: string;
}

type Phase =
  | { kind: 'opening' }
  | { kind: 'check_in'; notice?: string }
  | { kind: 'face'; session: CaptureSessionData; burst: CheckInBurst }
  | { kind: 'submitting' }
  | { kind: 'done'; result: CheckInAnswerShown }
  | { kind: 'choose'; options: LinkStep[] }
  | { kind: 'dispute' }
  | { kind: 'recapture'; errors: Record<string, string> }
  | { kind: 'document' }
  | { kind: 'which_is_right'; notice?: string }
  | { kind: 'visit'; errors: Record<string, string>; needsPhone: boolean; notice?: string }
  | { kind: 'visit_booked'; visit: LinkVisit }
  | { kind: 'message'; title: string; body: string; result: AddressCheckResult; art: AddressIllustrationName }
  | { kind: 'failed'; error: FlowError };

export function CheckInApp({ options, onResult, onError, client, promptLink }: {
  options: AddressCheckOptions;
  onResult: (r: AddressCheckResult) => void;
  onError: (e: FlowError) => void;
  /** For tests. */
  client?: AddressTokenClient;
  /** The link as `AddressCheck.open` already read it (and scrubbed) before mounting. */
  promptLink?: PromptLink;
}) {
  const theme = useFlowTheme(options.appearance);
  useEffect(() => { injectBrandFonts(options.appearance); }, [options.appearance?.typography?.fontCss]);
  useUploadEvents(options.onUploadEvent);
  const copy = mergeCopy(options.copy, undefined);
  const c = copy?.checkIn;
  const clientRef = useRef<AddressTokenClient>(client ?? createAddressTokenClient({ apiBaseUrl: options.apiBaseUrl }));
  // The token the screens use: here, and only here, for the page's life.
  // For a claim's prompt it becomes the opened window's observation token,
  // and the claim's address token is kept beside it.
  const tokenRef = useRef<AddressToken | null>(null);
  const addressTokenRef = useRef<AddressToken | null>(null);
  // The address.claim grant given on the recapture's confirm screen, sent with the recapture.
  const recaptureConsentRef = useRef<ConsentBody | null>(null);
  // The address.agent_visit grant from the visit screen, and the booking's Idempotency-Key per answer.
  const visitConsentRef = useRef<ConsentBody | null>(null);
  const visitKeyRef = useRef<{ answer: string; key: string } | null>(null);
  // What the visit screen held, so a refused answer comes back with it (memory only).
  const visitDraftRef = useRef<VisitDraft | null>(null);
  const startedRef = useRef(false);
  // The exchange's binding for this page, in memory beside the token.
  const bindingRef = useRef<string>(newWebBinding());
  const [phase, setPhase] = useState<Phase>({ kind: 'opening' });
  // Whose address this is, from the exchange (contract), so the explanation
  // says so before anything is asked and no face session is started for it.
  const [whose, setWhose] = useState<{ address: SubjectAddress | null; operator: string | null }>({ address: null, operator: null });
  // Read during the first render, before anything is painted, and the code
  // taken out of the address bar then (AddressCheck.open does it before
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
        // A claim's token never takes the link's window: only a window
        // prompt's code opens a window (contract).
        const address = t.tokenType === 'address';
        tokenRef.current = { ...t, windowId: address ? null : t.windowId ?? link.windowId, claimId: t.claimId ?? link.claimId };
        setWhose({ address: t.subjectAddress ?? null, operator: t.operatorName ?? null });
        // What was asked: the exchange's answer first, else the link's `k=`.
        const asked = t.requested ?? (link.requestedKind ? { kind: link.requestedKind } : null);
        void follow(linkIntent(tokenRef.current, link.action, options.step, asked, link.visitId));
      },
      (e) => setPhase({ kind: 'failed', error: e instanceof FlowError ? e : new FlowError('unknown', String(e)) }),
    );
  }, [link]);

  const failWith = (e: unknown) => setPhase({ kind: 'failed', error: e instanceof FlowError ? e : new FlowError('unknown', String(e)) });

  /** Open the claim's check-in window and run the check-in on it. */
  const claimCheckIn = async (refresh: boolean) => {
    const token = tokenRef.current;
    if (!token) return;
    setPhase({ kind: 'submitting' });
    try {
      tokenRef.current = await clientRef.current.openClaimWindow(token, refresh ? 'refresh' : 'check_in');
      addressTokenRef.current = token;
      setPhase({ kind: 'check_in' });
    } catch (e) { failWith(e); }
  };

  const follow = async (intent: ReturnType<typeof linkIntent>) => {
    const token = tokenRef.current;
    if (!token) return;
    switch (intent.kind) {
      case 'window_check_in':
        if (!token.windowId) { setPhase({ kind: 'failed', error: new FlowError('token_invalid', 'This link is not for a check-in', 'not_a_check_in') }); return; }
        setPhase({ kind: 'check_in' });
        return;
      case 'claim_check_in':
        await claimCheckIn(intent.refresh);
        return;
      case 'recapture':
        setPhase({ kind: 'recapture', errors: {} });
        return;
      case 'dispute':
        setPhase({ kind: 'dispute' });
        return;
      case 'choose':
        setPhase({ kind: 'choose', options: intent.options });
        return;
      case 'document':
        setPhase({ kind: 'document' });
        return;
      case 'which_is_right':
        setPhase({ kind: 'which_is_right' });
        return;
      case 'nothing_needed':
        setPhase({
          kind: 'message',
          art: 'ended',
          title: txt(copy?.link?.nothingNeeded, 'Nothing more is needed'),
          body: txt(copy?.link?.nothingNeededBody, 'This request is already closed. You do not need to do anything.'),
          result: { received: false, messageKey: 'request.closed', kind: 'answer' },
        });
        return;
      case 'agent_visit':
        setPhase({ kind: 'visit', errors: {}, needsPhone: false });
        return;
      case 'visit_booked':
        await showCurrentVisit();
        return;
      case 'move_answer': {
        setPhase({ kind: 'submitting' });
        try {
          await clientRef.current.answerMoveCheck(token, intent.answer);
        } catch (e) {
          // Already answered (422 question_not_open): the answer stands; for
          // "I've moved" the new address is still wanted.
          if (!(e instanceof FlowError && e.serverCode === 'question_not_open')) { failWith(e); return; }
        }
        if (intent.answer === 'moved') { setPhase({ kind: 'recapture', errors: {} }); return; }
        setPhase({
          kind: 'message',
          art: 'all_set',
          title: txt(copy?.link?.answered, 'Thank you'),
          body: txt(copy?.link?.answeredBody, 'Your answer was sent. You do not need to do anything else now.'),
          result: { received: true, messageKey: 'move_check.recorded', kind: 'answer' },
        });
        return;
      }
    }
  };

  const nothingNeeded = () => setPhase({
    kind: 'message',
    art: 'ended',
    title: txt(copy?.link?.nothingNeeded, 'Nothing more is needed'),
    body: txt(copy?.link?.nothingNeededBody, 'This request is already closed. You do not need to do anything.'),
    result: { received: false, messageKey: 'request.closed', kind: 'answer' },
  });

  /** The booked screen, from the claim's current visit; a finished one is said in words. */
  const showCurrentVisit = async () => {
    const token = addressTokenRef.current ?? tokenRef.current;
    if (!token) return;
    setPhase({ kind: 'submitting' });
    try {
      const v = await clientRef.current.currentVisit(token);
      if (v.status === 'cancelled') {
        setPhase({
          kind: 'message', art: 'ended', title: txt(copy?.visit?.cancelledTitle, 'Your visit was cancelled'),
          body: txt(copy?.visit?.cancelledBody, 'The agent will not come. You do not need to do anything else now.'),
          result: { received: true, messageKey: 'agent_visit.cancelled', kind: 'answer' },
        });
        return;
      }
      if (['completed', 'declined', 'failed'].includes(v.status)) { nothingNeeded(); return; }
      setPhase({ kind: 'visit_booked', visit: v });
    } catch (e) {
      if (e instanceof FlowError && e.serverCode === 'not_found') { nothingNeeded(); return; }
      failWith(e);
    }
  };

  /** Book the asked-for visit (POST /v1/address/claims/{id}/visits). */
  const bookVisit = async (inputs: Record<string, unknown>) => {
    const token = addressTokenRef.current ?? tokenRef.current;
    if (!token) return;
    const g = visitConsentRef.current;
    const body: LinkVisitBooking = {
      availability: { days: (inputs.visit_days as string[]) ?? [], band: String(inputs.visit_band ?? '') },
      ...(typeof inputs.visit_phone === 'string' ? { contact_phone: inputs.visit_phone } : {}),
      ...(typeof inputs.visit_directions === 'string' ? { directions: inputs.visit_directions } : {}),
      consent: {
        purpose: 'address.agent_visit',
        text_version: g?.text_version ?? VISIT_TEXT_VERSION,
        locale: g?.locale ?? consentLocale(),
        screen_id: g?.screen_id ?? VISIT_CONSENT_SCREEN,
      },
    };
    // One key per answer: the same answer sent again (a retry) reuses it.
    const answer = JSON.stringify({ a: body.availability, p: body.contact_phone ?? null, d: body.directions ?? null });
    if (!visitKeyRef.current || visitKeyRef.current.answer !== answer) visitKeyRef.current = { answer, key: newWebBinding().replace(/^web_/, 'visit_') };
    const needsPhone = phase.kind === 'visit' && phase.needsPhone;
    setPhase({ kind: 'submitting' });
    try {
      const v = await clientRef.current.bookVisit(token, body, visitKeyRef.current.key);
      setPhase({ kind: 'visit_booked', visit: v });
    } catch (e) {
      const err = e instanceof FlowError ? e : new FlowError('unknown', String(e));
      const field = err.field;
      if (err.serverCode === 'visit_not_requested') { nothingNeeded(); return; }
      // A visit of the claim is already open: show that one.
      if (err.serverCode === 'conflict') { await showCurrentVisit(); return; }
      if (err.status === 400 && (field === 'contact_phone' || /contact_phone|phone/i.test(err.message))) {
        setPhase({ kind: 'visit', needsPhone: true, errors: { visit_phone: txt(copy?.visit?.badPhone, 'Enter a phone number the agent can call, with only digits and an optional +.') } });
        return;
      }
      if (err.status === 400 && (field === 'availability' || /availability/i.test(err.message))) {
        setPhase({ kind: 'visit', needsPhone, errors: { visit_days: err.message } });
        return;
      }
      // Nothing known to be booked (the network, or the server unavailable):
      // back to the screen with the answer kept; the same answer sent again
      // carries the same Idempotency-Key, so it books at most once.
      if (err.code === 'network_unavailable' || err.code === 'provider_unavailable') {
        setPhase({ kind: 'visit', needsPhone, errors: {}, notice: stepRefusedText(err, copy) });
        return;
      }
      failWith(err);
    }
  };

  /** Send the address entered again (API-11), then run what comes next. */
  const sendRecapture = async (inputs: Record<string, unknown>) => {
    const token = addressTokenRef.current ?? tokenRef.current;
    if (!token) return;
    setPhase({ kind: 'submitting' });
    try {
      // 20.1: a new claim outside the run needs its own `address.claim`
      // grant, sent with it: the one recorded on the confirm screen.
      const g = recaptureConsentRef.current;
      const consent = {
        purpose: 'address.claim',
        text_version: g?.text_version ?? ADDRESS_TEXT_VERSION,
        locale: g?.locale ?? consentLocale(),
        screen_id: g?.screen_id ?? ADDRESS_CONSENT_SCREEN,
      };
      const r = await clientRef.current.recapture(token, { ...inputs, consent });
      const next = r.next;
      if (next && (next.kind === 'check_in' || next.kind === 'window')) {
        const w = windowTokenFrom(next.setup ?? null, { ...token, claimId: r.claim_id });
        if (w) {
          addressTokenRef.current = token;
          tokenRef.current = w;
          setPhase({ kind: 'check_in' });
          return;
        }
      }
      setPhase({
        kind: 'message',
        art: 'all_set',
        title: txt(copy?.link?.recaptureSaved, 'Your address was sent'),
        body: txt(copy?.link?.recaptureSavedBody, 'We will look at it and let you know. You do not need to do anything else now.'),
        result: { received: true, messageKey: 'recapture.saved', kind: 'recapture' },
      });
    } catch (e) {
      if (e instanceof FlowError && e.code === 'invalid_input' && e.details?.errors?.length) {
        const errors: Record<string, string> = {};
        for (const item of e.details.errors) errors[item.field_key] = item.message;
        setPhase({ kind: 'recapture', errors });
        return;
      }
      failWith(e);
    }
  };

  const startFace = async (burst: CheckInBurst) => {
    const token = tokenRef.current;
    if (!token) return;
    setPhase({ kind: 'submitting' });
    try {
      const s = await clientRef.current.initCheckInSession(token);
      // Fallback only: an exchange from an older server without the fields.
      // The init-session carries them too, and a refused try shows them.
      if (token.subjectAddress === undefined && token.operatorName === undefined) {
        setWhose({ address: s.subject_address ?? null, operator: s.operator_name ?? null });
      }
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
  } else if (phase.kind === 'choose') {
    const l = copy?.link;
    const label = (o: LinkStep) => o === 'check_in' ? txt(l?.chooseCheckIn, 'Check in at my address')
      : o === 'recapture' ? txt(l?.chooseRecapture, 'Enter my address again') : txt(copy?.dispute?.action, 'This is wrong');
    body = (
      <ResultFocus title={txt(l?.chooseTitle, 'What were you asked to do?')} subtitle={txt(l?.chooseSubtitle, 'Choose the step from the message you were sent.')}>
        {phase.options.map((o, i) => (
          i === 0
            ? <PrimaryButton key={o} color={theme.primary} onClick={() => void follow(o === 'check_in' ? { kind: 'claim_check_in', refresh: false } : { kind: o })}>{label(o)}</PrimaryButton>
            : <SecondaryButton key={o} onClick={() => void follow(o === 'check_in' ? { kind: 'claim_check_in', refresh: false } : { kind: o })}>{label(o)}</SecondaryButton>
        ))}
      </ResultFocus>
    );
  } else if (phase.kind === 'dispute') {
    const token = tokenRef.current;
    body = (
      <DisputeSurface
        color={theme.primary}
        operator={whose.operator ?? options.displayName}
        onSend={(b) => clientRef.current.openDispute(token!, b)}
        onDone={(r: DisputeResult) => onResult({ received: r.kind === 'sent' || r.kind === 'already_open', messageKey: `dispute.${r.kind}`, kind: 'dispute' })}
      />
    );
  } else if (phase.kind === 'recapture') {
    const token = addressTokenRef.current ?? tokenRef.current!;
    const api: AddressApi = {
      profile: (country) => clientRef.current.profile(token, country),
      regions: (q) => clientRef.current.regions(token, q),
      // No consent route for a claim token: the grant goes with the recapture (20.1).
      recordConsent: async (b) => { recaptureConsentRef.current = b; },
    };
    body = (
      <AddressSurface
        action={{ kind: 'capture', capture: 'address', addressConfig: { place_type: 'ask', here_now: 'off' } }}
        color={theme.primary}
        busy={false}
        serverErrors={phase.errors}
        api={api}
        onSubmit={(inputs) => void sendRecapture(inputs)}
      />
    );
  } else if (phase.kind === 'document') {
    const token = addressTokenRef.current ?? tokenRef.current!;
    body = (
      <ClaimDocumentSurface
        color={theme.primary}
        onUpload={(u, attempt) => clientRef.current.uploadDocument(token, u, attempt)}
        onDone={(messageKey) => onResult({ received: true, messageKey, kind: 'answer' })}
      />
    );
  } else if (phase.kind === 'which_is_right') {
    const token = addressTokenRef.current ?? tokenRef.current!;
    const l = copy?.link;
    const answer = async (a: BillHomeAnswer) => {
      setPhase({ kind: 'submitting' });
      try {
        await clientRef.current.answerBillHome(token, a);
        setPhase({
          kind: 'message',
          art: 'all_set',
          title: txt(l?.answered, 'Thank you'),
          body: txt(l?.answeredBody, 'Your answer was sent. You do not need to do anything else now.'),
          result: { received: true, messageKey: 'bill_home.recorded', kind: 'answer' },
        });
      } catch (e) {
        if (e instanceof FlowError && e.serverCode === 'question_not_open') {
          setPhase({ kind: 'message', art: 'ended', title: txt(l?.nothingNeeded, 'Nothing more is needed'), body: txt(l?.nothingNeededBody, 'This request is already closed. You do not need to do anything.'), result: { received: false, messageKey: 'request.closed', kind: 'answer' } });
        } else {
          setPhase({ kind: 'which_is_right', notice: stepRefusedText(e, copy) });
        }
      }
    };
    body = (
      <IllustratedResult art="bill" color={theme.primary} title={txt(l?.billHomeTitle, 'Your bill and your home are in different places. Which is right?')} subtitle={phase.notice ?? txt(l?.billHomeSubtitle, 'Choose the answer that fits.')}>
        <SecondaryButton onClick={() => void answer('live_at_bill_address')}>{txt(l?.billHomeLiveThere, "I live at the bill's address")}</SecondaryButton>
        <SecondaryButton onClick={() => void answer('bill_for_another_place')}>{txt(l?.billHomeAnotherPlace, 'The bill is for another place')}</SecondaryButton>
        <SecondaryButton onClick={() => void answer('both_mine')}>{txt(l?.billHomeBoth, 'Both are mine')}</SecondaryButton>
      </IllustratedResult>
    );
  } else if (phase.kind === 'visit') {
    body = (
      <VisitSurface
        key={phase.needsPhone ? 'phone' : 'plain'}
        action={{ kind: 'capture', capture: 'visit', toolId: 'residency_agent_visit', visitConfig: { days: nextWorkingDays(), choice: false, needs_phone: phase.needsPhone, expect: { working_days: 2, description: null } } }}
        color={theme.primary}
        busy={false}
        serverErrors={phase.errors}
        notice={phase.notice}
        // No consent route for a claim token: the grant goes with the booking.
        api={{ recordConsent: async (b) => { visitConsentRef.current = b; } }}
        draft={visitDraftRef.current ?? undefined}
        onDraft={(d) => { visitDraftRef.current = d; }}
        onSubmit={(inputs) => void bookVisit(inputs)}
      />
    );
  } else if (phase.kind === 'visit_booked') {
    const token = addressTokenRef.current ?? tokenRef.current!;
    const v = phase.visit;
    body = (
      <VisitBookedSurface
        wait={{ status: v.status, visitId: v.visit_id, awaitingApproval: v.status === 'awaiting_authorisation' }}
        allowChange={v.can_change === true}
        color={theme.primary}
        busy={false}
        onCheckAgain={() => void showCurrentVisit()}
        changeApi={{
          changeVisit: (id, a) => clientRef.current.changeVisit(token, id, a) as unknown as ReturnType<VisitChangeApi['changeVisit']>,
          cancelVisit: (id) => clientRef.current.cancelVisit(token, id) as unknown as ReturnType<VisitChangeApi['cancelVisit']>,
        }}
        onDone={() => onResult({ received: true, messageKey: 'agent_visit.booked', kind: 'answer' })}
      />
    );
  } else if (phase.kind === 'message') {
    const m = phase;
    body = (
      <IllustratedResult art={m.art} color={theme.primary} title={m.title} subtitle={m.body}>
        <PrimaryButton color={theme.primary} onClick={() => onResult(m.result)}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
      </IllustratedResult>
    );
  } else if (phase.kind === 'done') {
    const o = checkInOutcomeCopy(phase.result.result, phase.result.messageKey, c);
    body = (
      <IllustratedResult art={checkInOutcomeArt(phase.result.result, o.tone)} color={theme.primary} title={o.title} subtitle={o.body}>
        <PrimaryButton color={theme.primary} onClick={() => onResult({ received: o.tone === 'ok', messageKey: phase.result.messageKey })}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
      </IllustratedResult>
    );
  } else {
    const code = phase.error.serverCode;
    const notCheckIn = code === 'not_a_check_in';
    if (code === 'recapture_not_requested' || code === 'recapture_limit_reached' || code === 'monitoring_not_active' || code === 'conflict') {
      const l = copy?.link;
      const title = code === 'recapture_not_requested' ? txt(l?.notRequested, 'This is not what was asked for')
        : code === 'recapture_limit_reached' ? txt(l?.recaptureLimit, 'Your address cannot be changed again from this link')
        : code === 'conflict' ? txt(l?.addressGone, 'This address is no longer in use')
        : txt(c?.windowEnded, 'This check is already finished');
      body = (
        <IllustratedResult art={code === 'monitoring_not_active' || code === 'conflict' ? 'ended' : 'error'} color={theme.primary} title={title} subtitle="Open the latest message you were sent, or contact the company that asked you to verify.">
          <PrimaryButton color={theme.primary} onClick={() => onError(phase.error)}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
        </IllustratedResult>
      );
    } else {
      // 429 rate_limited: the window's check-in sessions for today are used up.
      const limited = phase.error.serverCode === 'rate_limited';
      const invalid = !notCheckIn && !limited && (phase.error.code === 'token_invalid' || phase.error.code === 'token_expired');
      body = (
        <IllustratedResult
          art="error"
          color={theme.primary}
          title={notCheckIn ? txt(c?.notACheckIn, 'This link is not for a check-in')
            : limited ? txt(c?.rateLimited, 'No more check-ins can be started today')
            : invalid ? txt(c?.linkInvalid, 'This link has expired or was already used') : txt(copy?.errors?.generic, 'Something went wrong')}
          subtitle={notCheckIn ? 'Open it in the app it came from.'
            : limited ? 'Try again tomorrow.'
            : invalid ? 'Open the latest message you were sent, or ask for a new link.' : phase.error.message}
        >
          <PrimaryButton color={theme.primary} onClick={() => onError(phase.error)}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
        </IllustratedResult>
      );
    }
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

