/**
 * VisitSurface.tsx: the agent visit screens on the web (Human at Address
 * 12.2, AV-3, AV-21).
 *
 *   choose        only when the step lets the person pick (customer_choice,
 *                 and always on the rebooking screen): "Have someone visit"
 *                 or "Another way". Another way answers at once: one tap,
 *                 cheap to change, so no confirm.
 *   availability  "When are you usually at your home?": days (the next
 *                 working days the server offers) and a band. Not an
 *                 appointment. A phone number only when the run holds none,
 *                 and directions, optional.
 *   expect        what to expect (within about N working days, the agent
 *                 carries ID, never asks for money, a PIN or a code, and the
 *                 stored description they will use), the consent words, and
 *                 "Book the visit", which records `address.agent_visit` on
 *                 the run's consent route and then sends the answer.
 *
 * The third screen, "Booked", is VisitBookedSurface, shown while the run
 * waits on the visit.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AddressRunClient } from './address-client';
import { grantConsent } from './consent';
import { txt } from '../flows/copy';
import type { PendingAction } from '../flows/types';
import { PrimaryButton, SecondaryButton, useCopy, useTheme } from '../flows/ui';
import { AddressIllustration } from './illustrations/AddressIllustration';
import {
  VISIT_DIRECTIONS_MAX, anotherWayInputs, bandLabel, buildVisitInputs, dayLabel, emptyVisitDraft, nextWorkingDays, readVisitConfig, validateVisitDraft,
  type VisitChangeApi, type VisitDraft, type VisitWait,
} from './visit';
import { FlowError, type VisitBand } from '../flows/types';

type VisitAction = Extract<PendingAction, { kind: 'capture'; capture: 'visit' }>;

/** The consent words shown on the expect screen (the server's form shows the same). */
export const VISIT_CONSENT_TEXT = 'I agree that my name, phone number, address, directions, photo and the times above are shared with the visiting agent. The agent will carry ID and will never ask for money, a PIN or a code.';

export function VisitSurface({ action, color, busy, serverErrors, api, draft, onDraft, onSubmit, placeWord, notice }: {
  /** Why the last answer did not go through, shown until the next. */
  notice?: string;
  action: VisitAction;
  color: string; busy: boolean;
  serverErrors: Record<string, string>;
  api: Pick<AddressRunClient, 'recordConsent'> | null;
  draft?: VisitDraft;
  onDraft?: (d: VisitDraft) => void;
  onSubmit: (inputs: Record<string, unknown>) => void;
  /** "home" or "shop", when known; "address" otherwise. */
  placeWord?: string;
}) {
  const t = useTheme();
  const copy = useCopy();
  const v = copy?.visit;
  const cfg = useMemo(() => readVisitConfig(action.visitConfig), [action.visitConfig]);
  const [screen, setScreen] = useState<'choose' | 'availability' | 'expect'>(() => (draft ? 'availability' : cfg.choice ? 'choose' : 'availability'));
  const [d, setD] = useState<VisitDraft>(() => draft ?? emptyVisitDraft());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const titleId = useId();
  const daysId = useId();
  const bandId = useId();
  const phoneId = useId();
  const directionsId = useId();
  const allErrors = { ...errors, ...serverErrors };
  const held = busy || sending;
  const place = placeWord ?? 'address';

  useEffect(() => { headingRef.current?.focus(); }, [screen]);
  useEffect(() => {
    if (Object.keys(errors).length === 0 && Object.keys(serverErrors).length === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors, serverErrors]);

  const title = cfg.rebooking ? txt(v?.rebookTitle, 'Book another visit') : txt(v?.title, 'When are you usually at your {place}?').replace('{place}', place);
  const subtitle = cfg.rebooking
    ? txt(v?.rebookSubtitle, 'The agent could not complete the last visit. Choose new times, or confirm your address another way.')
    : txt(v?.subtitle, 'This is not an appointment. It helps the agent find you in.');

  const heading = (text: string, sub?: string) => (
    <div>
      <AddressIllustration name="visit" color={color} style={{ marginBottom: 14 }} />
      <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>{text}</h1>
      {sub && <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>{sub}</p>}
    </div>
  );
  const sectionStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380, textAlign: 'left' };
  const legendStyle: React.CSSProperties = { fontWeight: 600, color: t.fg, fontFamily: t.fontBody, fontSize: 14, padding: 0, marginBottom: 6 };
  const optionStyle = (on: boolean): React.CSSProperties => ({
    display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', minHeight: 44, boxSizing: 'border-box',
    border: `1px solid ${on ? color : t.border}`, borderRadius: 12, background: t.card, color: t.fg, fontFamily: t.fontBody, fontSize: 15, cursor: 'pointer',
  });
  const errorLine = (key: string, id: string) => allErrors[key]
    ? <span id={id} role="alert" style={{ color: t.destructive, fontSize: 12, fontFamily: t.fontBody }}>{allErrors[key]}</span>
    : null;
  const inputStyle = (bad: boolean): React.CSSProperties => ({
    padding: '12px 14px', border: `1px solid ${bad ? t.destructive : t.border}`, borderRadius: 12, fontSize: 16, width: '100%', boxSizing: 'border-box',
    background: t.card, color: t.fg, fontFamily: t.fontBody,
  });

  if (screen === 'choose') {
    return (
      <section aria-labelledby={titleId} style={sectionStyle}>
        {heading(cfg.rebooking ? title : txt(v?.chooseTitle, 'How would you like to confirm your address?'), cfg.rebooking ? subtitle : undefined)}
        <PrimaryButton color={color} disabled={held} onClick={() => setScreen('availability')}>{txt(v?.chooseVisit, 'Have someone visit')}</PrimaryButton>
        <SecondaryButton disabled={held} onClick={() => onSubmit(anotherWayInputs())}>{txt(v?.chooseOther, 'Another way')}</SecondaryButton>
      </section>
    );
  }

  if (screen === 'availability') {
    const toggleDay = (day: string) => setD((p) => ({ ...p, days: p.days.includes(day) ? p.days.filter((x) => x !== day) : [...p.days, day] }));
    const next = () => {
      const errs = validateVisitDraft(d, cfg, v);
      setErrors(errs);
      if (Object.keys(errs).length === 0) setScreen('expect');
    };
    const daysErr = `${daysId}-err`;
    const bandErr = `${bandId}-err`;
    const phoneErr = `${phoneId}-err`;
    return (
      <form ref={formRef} aria-labelledby={titleId} style={sectionStyle} noValidate onSubmit={(e) => { e.preventDefault(); next(); }}>
        {heading(title, subtitle)}
        {notice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{notice}</p>}
        <fieldset aria-describedby={allErrors.visit_days ? daysErr : undefined} style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <legend style={legendStyle}>{txt(v?.days, 'Days you are usually there')}</legend>
          <span style={{ color: t.muted, fontSize: 12, fontFamily: t.fontBody }}>{txt(v?.daysHint, 'Choose every day that suits you.')}</span>
          {cfg.days.map((day) => (
            <label key={day} style={optionStyle(d.days.includes(day))}>
              <input type="checkbox" checked={d.days.includes(day)} disabled={held} onChange={() => toggleDay(day)}
                aria-invalid={allErrors.visit_days ? true : undefined} style={{ accentColor: color, width: 18, height: 18 }} />
              {dayLabel(day)}
            </label>
          ))}
          {errorLine('visit_days', daysErr)}
        </fieldset>
        <fieldset aria-describedby={allErrors.visit_band ? bandErr : undefined} style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <legend style={legendStyle}>{txt(v?.band, 'Time of day')}</legend>
          {cfg.bands.map((b) => (
            <label key={b} style={optionStyle(d.band === b)}>
              <input type="radio" name={bandId} value={b} checked={d.band === b} disabled={held} onChange={() => setD((p) => ({ ...p, band: b }))}
                aria-invalid={allErrors.visit_band ? true : undefined} style={{ accentColor: color, width: 18, height: 18 }} />
              {bandLabel(b, v)}
            </label>
          ))}
          {errorLine('visit_band', bandErr)}
        </fieldset>
        {cfg.needsPhone && (
          <label htmlFor={phoneId} style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: t.fontBody, fontSize: 14 }}>
            <span style={{ fontWeight: 600, color: t.fg }}>{txt(v?.phone, 'Phone number the agent can call')}</span>
            <input id={phoneId} type="tel" inputMode="tel" autoComplete="tel" value={d.phone} disabled={held}
              aria-invalid={allErrors.visit_phone ? true : undefined} aria-describedby={allErrors.visit_phone ? phoneErr : `${phoneId}-hint`}
              onChange={(e) => setD((p) => ({ ...p, phone: e.target.value }))} style={inputStyle(!!allErrors.visit_phone)} />
            {!allErrors.visit_phone && <span id={`${phoneId}-hint`} style={{ color: t.muted, fontSize: 12 }}>{txt(v?.phoneHint, 'Used only by the agent, to find you.')}</span>}
            {errorLine('visit_phone', phoneErr)}
          </label>
        )}
        <label htmlFor={directionsId} style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: t.fontBody, fontSize: 14 }}>
          <span style={{ fontWeight: 600, color: t.fg }}>{txt(v?.directions, 'How would someone find you? (optional)')}</span>
          <textarea id={directionsId} value={d.directions} maxLength={VISIT_DIRECTIONS_MAX} rows={3} disabled={held}
            aria-describedby={`${directionsId}-hint`}
            onChange={(e) => setD((p) => ({ ...p, directions: e.target.value }))} style={{ ...inputStyle(!!allErrors.visit_directions), resize: 'vertical' }} />
          <span id={`${directionsId}-hint`} style={{ color: t.muted, fontSize: 12 }}>{txt(v?.directionsHint, 'For example the gate colour, or what is next door.')}</span>
          {errorLine('visit_directions', `${directionsId}-err`)}
        </label>
        <PrimaryButton color={color} disabled={held}>{txt(v?.next, txt(copy?.buttons?.continue, 'Continue'))}</PrimaryButton>
        {cfg.choice && <SecondaryButton disabled={held} onClick={() => onSubmit(anotherWayInputs())}>{txt(v?.chooseOther, 'Another way')}</SecondaryButton>}
      </form>
    );
  }

  const book = async () => {
    if (sending) return;
    setSending(true);
    const recorded = await grantConsent(api, 'address.agent_visit', cfg.consent.textVersion, cfg.consent.screenId);
    onDraft?.(d);
    onSubmit(buildVisitInputs(d, cfg, recorded));
    setSending(false);
  };
  const bullet = (text: string) => <li style={{ margin: '0 0 6px' }}>{text}</li>;
  return (
    <section aria-labelledby={titleId} style={sectionStyle}>
      {heading(txt(v?.expectTitle, 'What to expect'))}
      <ul style={{ margin: 0, paddingLeft: 20, color: t.fg, fontFamily: t.fontBody, fontSize: 15 }}>
        {bullet(txt(v?.expectWithin, 'An agent will come within about {days} working days, in the times you gave.').replace('{days}', String(cfg.workingDays)))}
        {bullet(txt(v?.expectId, 'The agent will carry ID.'))}
        {bullet(txt(v?.expectNever, 'The agent will never ask for money, a PIN or a code.'))}
      </ul>
      {cfg.description && (
        <div style={{ padding: '10px 12px', border: `1px solid ${t.border}`, borderRadius: t.radius, background: t.card, fontFamily: t.fontBody, fontSize: 14, color: t.fg }}>
          <span style={{ display: 'block', color: t.muted, fontSize: 12, marginBottom: 4 }}>{txt(v?.expectFind, 'What the agent will use to find the place')}</span>
          {cfg.description}
        </div>
      )}
      <p role="note" style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 13 }}>{txt(v?.consent, VISIT_CONSENT_TEXT)}</p>
      <PrimaryButton color={color} disabled={held} onClick={() => void book()}>{txt(v?.book, 'Book the visit')}</PrimaryButton>
      <SecondaryButton disabled={held} onClick={() => setScreen('availability')}>{txt(v?.back, 'Change the times')}</SecondaryButton>
    </section>
  );
}

/**
 * The booked screen (12.2, "Booked"): shown in place of the server's
 * generic waiting screen while the run waits on the visit. "Check again"
 * is the waiting screen's own advance, which re-reads the visit.
 *
 * "Change or cancel" (contract section 5), when the visit's id is known:
 * new times only before the provider has the visit (409
 * visit_already_booked after, said in words, with cancel still on offer);
 * cancelling asks once on the screen itself, since it ends the visit, then
 * re-reads the run.
 */
export function VisitBookedSurface({ wait, color, busy, onCheckAgain, changeApi, now, allowChange = true, onDone }: {
  wait: VisitWait; color: string; busy: boolean; onCheckAgain: () => void;
  /** False when the server says the times can no longer change (`can_change`). Cancel stays. */
  allowChange?: boolean;
  /** Out of a run: leave the screen. */
  onDone?: () => void;
  /** The run's (or the claim's) change and cancel routes. Without it, or without the visit id, nothing is offered. */
  changeApi?: VisitChangeApi | null;
  /** For tests: today, for the days offered when changing the times. */
  now?: Date;
}) {
  const t = useTheme();
  const copy = useCopy();
  const v = copy?.visit;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const bandName = useId();
  const [mode, setMode] = useState<'view' | 'change' | 'cancel'>('view');
  const [days, setDays] = useState<string[]>([]);
  const [band, setBand] = useState<VisitBand | ''>('');
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const offered = useMemo(() => nextWorkingDays(now), [now]);
  useEffect(() => { headingRef.current?.focus(); }, [wait.awaitingApproval, mode]);
  const canChange = !!changeApi && !!wait.visitId;
  const held = busy || working;

  const title = mode === 'change' ? txt(v?.changeTitle, 'Change the times')
    : mode === 'cancel' ? txt(v?.cancelTitle, 'Cancel the visit?')
    : wait.awaitingApproval ? txt(v?.arrangingTitle, 'We are arranging your visit') : txt(v?.bookedTitle, 'Your visit is booked');
  const h1 = <>
    <AddressIllustration name="visit" color={color} />
    <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>{title}</h1>
  </>;
  const noticeLine = notice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{notice}</p>;
  const section = (children: React.ReactNode) => <section aria-labelledby={titleId} style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380, textAlign: 'left' }}>{children}</section>;
  const optionStyle = (on: boolean): React.CSSProperties => ({
    display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', minHeight: 44, boxSizing: 'border-box',
    border: `1px solid ${on ? color : t.border}`, borderRadius: 12, background: t.card, color: t.fg, fontFamily: t.fontBody, fontSize: 15, cursor: 'pointer',
  });

  const save = async () => {
    if (!changeApi || !wait.visitId) return;
    if (days.length === 0 || !band) { setNotice(days.length === 0 ? txt(v?.pickDay, 'Choose at least one day.') : txt(v?.pickBand, 'Choose a time of day.')); return; }
    setWorking(true);
    try {
      await changeApi.changeVisit(wait.visitId, { days: offered.filter((d) => days.includes(d)), band });
      setNotice(txt(v?.changed, 'Your times were changed.'));
      setMode('view');
    } catch (e) {
      if (e instanceof FlowError && e.serverCode === 'visit_already_booked') {
        setLocked(true);
        setNotice(txt(v?.alreadyBooked, 'The agent already has your visit, so the times can no longer be changed here. You can still cancel it.'));
        setMode('view');
      } else {
        setNotice(txt(copy?.errors?.stepRefused, 'That did not go through. Please try again.'));
      }
    } finally {
      setWorking(false);
    }
  };
  const cancelVisit = async () => {
    if (!changeApi || !wait.visitId) return;
    setWorking(true);
    try {
      await changeApi.cancelVisit(wait.visitId);
      setWorking(false);
      onCheckAgain();
    } catch {
      setWorking(false);
      setNotice(txt(copy?.errors?.stepRefused, 'That did not go through. Please try again.'));
      setMode('view');
    }
  };

  if (mode === 'change') {
    return section(<>
      {h1}
      <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <legend style={{ fontWeight: 600, color: t.fg, fontFamily: t.fontBody, fontSize: 14, padding: 0, marginBottom: 6 }}>{txt(v?.days, 'Days you are usually there')}</legend>
        {offered.map((d) => (
          <label key={d} style={optionStyle(days.includes(d))}>
            <input type="checkbox" checked={days.includes(d)} disabled={held} style={{ accentColor: color, width: 18, height: 18 }}
              onChange={() => setDays((p) => (p.includes(d) ? p.filter((x) => x !== d) : [...p, d]))} />
            {dayLabel(d)}
          </label>
        ))}
      </fieldset>
      <fieldset style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <legend style={{ fontWeight: 600, color: t.fg, fontFamily: t.fontBody, fontSize: 14, padding: 0, marginBottom: 6 }}>{txt(v?.band, 'Time of day')}</legend>
        {(['morning', 'afternoon', 'evening'] as VisitBand[]).map((b) => (
          <label key={b} style={optionStyle(band === b)}>
            <input type="radio" name={bandName} checked={band === b} disabled={held} style={{ accentColor: color, width: 18, height: 18 }} onChange={() => setBand(b)} />
            {bandLabel(b, v)}
          </label>
        ))}
      </fieldset>
      {noticeLine}
      <PrimaryButton color={color} disabled={held} onClick={() => void save()}>{txt(v?.saveTimes, 'Save the new times')}</PrimaryButton>
      <SecondaryButton disabled={held} onClick={() => { setNotice(null); setMode('view'); }}>{txt(v?.keep, 'Keep the visit as it is')}</SecondaryButton>
    </>);
  }
  if (mode === 'cancel') {
    return section(<>
      {h1}
      <p style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 15 }}>{txt(v?.cancelBody, 'The agent will not come. You may be asked to confirm your address another way.')}</p>
      {noticeLine}
      <PrimaryButton color={color} disabled={held} onClick={() => void cancelVisit()}>{txt(v?.cancelConfirm, 'Yes, cancel the visit')}</PrimaryButton>
      <SecondaryButton disabled={held} onClick={() => setMode('view')}>{txt(v?.keep, 'Keep the visit as it is')}</SecondaryButton>
    </>);
  }
  const body = wait.awaitingApproval
    ? txt(v?.arrangingBody, 'We will send you a message when the visit is booked. You do not need to stay on this screen.')
    : txt(v?.bookedBody, 'An agent will come in the times you gave. You do not need to stay on this screen.');
  return section(<>
    {h1}
    <p style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 15 }}>{body}</p>
    <ul style={{ margin: 0, paddingLeft: 20, color: t.fg, fontFamily: t.fontBody, fontSize: 15 }}>
      <li style={{ marginBottom: 6 }}>{txt(v?.bring, 'Have your ID card or NIN slip ready.')}</li>
      <li>{txt(v?.expectNever, 'The agent will never ask for money, a PIN or a code.')}</li>
    </ul>
    {noticeLine}
    <PrimaryButton color={color} disabled={held} onClick={onCheckAgain}>{txt(v?.checkAgain, 'Check again')}</PrimaryButton>
    {canChange && allowChange && !locked && <SecondaryButton disabled={held} onClick={() => { setNotice(null); setDays([]); setBand(''); setMode('change'); }}>{txt(v?.change, 'Change the times')}</SecondaryButton>}
    {canChange && <SecondaryButton disabled={held} onClick={() => { setNotice(null); setMode('cancel'); }}>{txt(v?.cancel, 'Cancel the visit')}</SecondaryButton>}
    {onDone && <SecondaryButton disabled={held} onClick={onDone}>{txt(copy?.buttons?.done, 'Done')}</SecondaryButton>}
  </>);
}
