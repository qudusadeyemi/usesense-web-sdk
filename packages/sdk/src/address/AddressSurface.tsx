/**
 * AddressSurface.tsx: the `address` capture kind on the web (spec 7.1).
 *
 * Two screens. "Your address": the kind of place (when the step asks), the
 * country, a picker for every picked level of the country's profile, the
 * typed fields with their sanity nudges, the shop's hours, and "Are you at
 * this address now?". Then "Check your address": what was entered, what
 * happens next, and the submit, which records the `address.claim` consent
 * (shown on that screen) and sends the payload address.ts builds.
 *
 * Nothing here needs the person to be at the address (AC-18). Answering yes
 * to "Are you there now?" only adds `here_now: true`; the server then asks
 * for the reading through the existing location step.
 *
 * The runner unmounts this surface while it submits, so the draft is handed
 * up (`onDraft`) and restored when the server sends the same step back with a
 * field error: a rejected region costs the person nothing they typed.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ADDRESS_CONSENT_SCREEN, ADDRESS_TEXT_VERSION, DIRECTIONS_MAX, WEEKDAYS, buildAddressInputs, canCaptureTyped, emptyAddressDraft,
  foldText, pickedLevels, readAddressConfig, resolvedPlaceType, sanityNudges, typedFieldsFor, validateAddressDraft,
  type AddressConfig, type AddressDraft, type PlaceType, type SanityFailure, type TypedKey, type Weekday,
} from './address';
import type { AddressProfile, AddressRegion, AddressRunClient } from './address-client';
import { grantConsent, WhatsCollected } from './consent';
import { txt, type FlowCopy } from '../flows/copy';
import type { PendingAction } from '../flows/types';
import { PrimaryButton, SecondaryButton, useCopy, useTheme } from '../flows/ui';
import { AddressIllustration } from './illustrations/AddressIllustration';

/** The reference and consent routes. `collected` only where a route reads it (a run): out of a run there is none. */
export type AddressApi = Pick<AddressRunClient, 'profile' | 'regions' | 'recordConsent'> & Partial<Pick<AddressRunClient, 'collected'>>;

type AddressAction = Extract<PendingAction, { kind: 'capture'; capture: 'address' }>;

/** The nudge line for a sanity failure, from the white-label copy. */
export function nudgeText(f: SanityFailure, copy?: FlowCopy['address']): string {
  switch (f) {
    case 'too_few_letters': return txt(copy?.nudgeTooFewLetters, 'This looks short. Add the street, area or a landmark.');
    case 'keyboard_run': return txt(copy?.nudgeKeyboardRun, 'This looks like keys pressed in a row. Check the spelling.');
    case 'repeated_characters': return txt(copy?.nudgeRepeated, 'This has the same letter many times in a row. Check the spelling.');
    case 'few_vowels': return txt(copy?.nudgeFewVowels, 'This word looks unusual. Check the spelling.');
    case 'placeholder': return txt(copy?.nudgePlaceholder, 'Write the real address here, not a placeholder.');
    case 'digits_only': return txt(copy?.nudgeDigitsOnly, 'Add the name, not only a number.');
    case 'landmark_without_area': return txt(copy?.nudgeLandmarkWithoutArea, 'Add the area too, so the landmark can be found.');
  }
}

const FIELD_LABELS: Record<TypedKey, [keyof NonNullable<FlowCopy['address']>, string]> = {
  street: ['street', 'Street (optional)'],
  number: ['number', 'House or shop number (optional)'],
  area: ['area', 'Area or neighbourhood (optional)'],
  landmark: ['landmark', 'Nearest landmark (optional)'],
  postcode: ['street', 'Postcode'],
  directions: ['directions', 'How would someone find you?'],
};

const DAY_NAMES: Record<Weekday, string> = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };

/** Country codes the browser can name, for a step open to any country. */
export function allCountryCodes(): string[] {
  const out: string[] = [];
  let names: Intl.DisplayNames | null = null;
  try { names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }); } catch { return out; }
  const skip = new Set(['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ']);
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (!skip.has(code) && names.of(code)) out.push(code);
    }
  }
  return out;
}

function countryName(code: string): string {
  try { return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) ?? code; } catch { return code; }
}

export function AddressSurface({ action, color, busy, serverErrors, onSubmit, draft, onDraft, api, onUnsupported }: {
  action: AddressAction;
  color: string; busy: boolean;
  serverErrors: Record<string, string>;
  onSubmit: (inputs: Record<string, unknown>) => void;
  draft?: AddressDraft;
  onDraft?: (draft: AddressDraft) => void;
  api: AddressApi | null;
  /** The step needs map search, which this client does not have. */
  onUnsupported?: () => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const a = copy?.address;
  const cfg: AddressConfig = useMemo(() => readAddressConfig(action.addressConfig), [action.addressConfig]);
  const [d, setD] = useState<AddressDraft>(() => draft ?? emptyAddressDraft(cfg));
  const [screen, setScreen] = useState<'details' | 'confirm'>('details');
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const [profile, setProfile] = useState<AddressProfile | null>(null);
  const [profileState, setProfileState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  // Bumped by "Try again" after a failed profile load, to load it again.
  const [profileAttempt, setProfileAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const focusInvalidRef = useRef(false);
  const titleId = useId();
  const countryId = useId();
  const statusId = useId();
  const errors = { ...clientErrors, ...serverErrors };
  const held = busy || submitting;

  // Load the country's profile whenever the country changes.
  useEffect(() => {
    if (!api || !/^[A-Za-z]{2}$/.test(d.country)) { setProfile(null); setProfileState('idle'); return; }
    let cancelled = false;
    setProfileState('loading');
    api.profile(d.country).then(
      (r) => { if (!cancelled) { setProfile(r.profile ? { ...r.profile, sanity_rules: r.profile.sanity_rules ?? r.sanity_rules } : null); setProfileState('ready'); } },
      () => { if (!cancelled) { setProfile(null); setProfileState('failed'); } },
    );
    return () => { cancelled = true; };
  }, [api, d.country, profileAttempt]);

  useEffect(() => { headingRef.current?.focus(); }, [screen]);
  useEffect(() => {
    if (!focusInvalidRef.current) return;
    focusInvalidRef.current = false;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [clientErrors]);
  // A field the server rejected is put in front of the person on arrival.
  useEffect(() => {
    if (Object.keys(serverErrors).length === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [serverErrors]);

  // A step open to any country lists every code the browser can name, once.
  const anyCountry = useMemo(() => (cfg.countries.length > 0 ? [] : allCountryCodes()), [cfg.countries.length]);
  const levels = pickedLevels(profile);
  const fields = typedFieldsFor(profile);
  const nudges = sanityNudges(d.fields, profile?.sanity_rules);
  const placeType = resolvedPlaceType(d, cfg);

  if (!canCaptureTyped(cfg)) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 380 }}>
        <AddressIllustration name="map_search" color={color} />
        <h1 ref={headingRef} tabIndex={-1} style={{ fontSize: 24, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>{txt(a?.title, 'Your address')}</h1>
        <p style={{ color: t.muted, margin: 0, fontFamily: t.fontBody }}>{txt(a?.mapOnly, 'This step needs a map search that this page cannot show yet.')}</p>
        {onUnsupported && <PrimaryButton color={color} onClick={onUnsupported}>{txt(copy?.buttons?.continue, 'Continue')}</PrimaryButton>}
      </div>
    );
  }

  const set = (patch: Partial<AddressDraft>) => setD((p) => ({ ...p, ...patch }));
  const setField = (k: TypedKey, v: string) => {
    setD((p) => ({ ...p, fields: { ...p.fields, [k]: v } }));
    setClientErrors((p) => (p[k] ? { ...p, [k]: '' } : p));
  };
  const clearError = (k: string) => setClientErrors((p) => (p[k] ? { ...p, [k]: '' } : p));

  const review = () => {
    const next = validateAddressDraft(d, cfg, profile);
    if (Object.keys(next).length > 0) { focusInvalidRef.current = true; setClientErrors(next); return; }
    setClientErrors({});
    setScreen('confirm');
  };

  const submit = async () => {
    if (held) return;
    setSubmitting(true);
    // PR-1, PR-3: the grant names the screen it was given on, this one.
    await grantConsent(api, 'address.claim', ADDRESS_TEXT_VERSION, ADDRESS_CONSENT_SCREEN);
    setSubmitting(false);
    onDraft?.(d);
    onSubmit(buildAddressInputs(d, cfg));
  };

  const heading = (text: string, sub?: string, art?: 'address') => (
    <div>
      {art && <AddressIllustration name={art} color={color} style={{ marginBottom: 14 }} />}
      <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>{text}</h1>
      {sub && <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>{sub}</p>}
    </div>
  );
  const errorLine = (key: string) => errors[key]
    ? <span id={`${titleId}-${key}-err`} role="alert" style={{ color: t.destructive, fontSize: 12, fontFamily: t.fontBody }}>{errors[key]}</span>
    : null;
  const invalid = (key: string) => (errors[key] ? { 'aria-invalid': true, 'aria-describedby': `${titleId}-${key}-err` } as const : {});
  const inputStyle = (key: string): React.CSSProperties => ({
    padding: '12px 14px', border: `1px solid ${errors[key] ? t.destructive : t.border}`, borderRadius: 12, fontSize: 16, width: '100%',
    boxSizing: 'border-box', background: t.card, color: t.fg, fontFamily: t.fontBody,
  });
  const labelStyle: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 14, fontFamily: t.fontBody, color: t.fg };
  const legendStyle: React.CSSProperties = { fontWeight: 600, fontSize: 14, fontFamily: t.fontBody, color: t.fg, padding: 0, marginBottom: 6 };
  const fieldsetStyle: React.CSSProperties = { border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 6 };

  if (screen === 'confirm') {
    const lines: [string, string][] = [];
    if (cfg.place_type === 'ask') lines.push([txt(a?.placeTypeQuestion, 'Kind of place'), placeLabel(placeType, a)]);
    lines.push([txt(a?.country, 'Country'), countryName(d.country)]);
    levels.forEach((l, i) => lines.push([l.label, d.regionNames[i] ?? '']));
    for (const k of fields) {
      const v = (d.fields[k] ?? '').trim();
      if (v) lines.push([fieldLabel(k, profile, a).replace(/ \(optional\)$/, ''), v]);
    }
    return (
      <section aria-labelledby={titleId} style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380 }}>
        {heading(txt(a?.confirmTitle, 'Check your address'))}
        <dl style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 8, fontFamily: t.fontBody }}>
          {lines.map(([k, v]) => (
            <div key={k} style={{ display: 'flex', flexDirection: 'column' }}>
              <dt style={{ color: t.muted, fontSize: 12 }}>{k}</dt>
              <dd style={{ margin: 0, color: t.fg, fontSize: 15 }}>{v}</dd>
            </div>
          ))}
        </dl>
        <p style={{ color: t.muted, margin: 0, fontFamily: t.fontBody, fontSize: 14 }}>
          {cfg.here_now === 'require' || (cfg.here_now === 'offer' && d.hereNow)
            ? txt(a?.confirmNextHereNow, 'Next, we will ask to read your location once, to confirm you are there.')
            : txt(a?.confirmNext, 'Next, we check that this address makes sense. You do not need to be there.')}
        </p>
        <p style={{ color: t.muted, margin: 0, fontFamily: t.fontBody, fontSize: 13 }}>
          {txt(a?.consent, 'By submitting, you agree that this address is stored and checked to confirm where you live or trade.')}
        </p>
        {api?.collected && <WhatsCollected api={{ recordConsent: api.recordConsent, collected: api.collected }} textVersion={ADDRESS_TEXT_VERSION} screenId={ADDRESS_CONSENT_SCREEN} />}
        <PrimaryButton color={color} disabled={held} onClick={() => void submit()}>
          {held ? txt(copy?.buttons?.submitting, 'Submitting…') : txt(a?.submit, 'Submit address')}
        </PrimaryButton>
        <SecondaryButton disabled={held} onClick={() => setScreen('details')}>{txt(a?.edit, 'Edit')}</SecondaryButton>
      </section>
    );
  }

  const countries = cfg.countries.length > 0 ? cfg.countries : anyCountry;
  // The region error sits on the first picker still to fill, or the last.
  const firstUnpicked = levels.findIndex((_, i) => !d.regionIds[i]);
  const regionErrorAt = firstUnpicked === -1 ? levels.length - 1 : firstUnpicked;
  return (
    <form
      ref={formRef}
      aria-labelledby={titleId}
      noValidate
      onSubmit={(e) => { e.preventDefault(); review(); }}
      style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380 }}
    >
      {heading(txt(a?.title, 'Your address'), txt(a?.subtitle, 'Tell us where you live or trade. You do not need to be there now.'), 'address')}

      {cfg.place_type === 'ask' && (
        <fieldset style={fieldsetStyle}>
          <legend style={legendStyle}>{txt(a?.placeTypeQuestion, 'Is this where you live, where you trade, or both?')}</legend>
          {(['home', 'shop', 'both'] as PlaceType[]).map((p) => (
            <label key={p} style={{ display: 'flex', gap: 8, alignItems: 'center', fontFamily: t.fontBody, fontSize: 15, color: t.fg }}>
              <input type="radio" name={`${titleId}-place`} value={p} checked={d.placeType === p} disabled={held}
                {...invalid('place_type')} style={{ accentColor: color }} onChange={() => { set({ placeType: p }); clearError('place_type'); }} />
              {placeLabel(p, a)}
            </label>
          ))}
          {errorLine('place_type')}
        </fieldset>
      )}

      {cfg.countries.length === 1 ? (
        <p style={{ margin: 0, fontFamily: t.fontBody, color: t.fg }}>{txt(a?.country, 'Country')}: {countryName(cfg.countries[0])}</p>
      ) : (
        <label style={labelStyle} htmlFor={countryId}>
          <span style={{ fontWeight: 600 }}>{txt(a?.country, 'Country')}</span>
          <select id={countryId} value={d.country} disabled={held} style={inputStyle('country')} {...invalid('country')}
            onChange={(e) => { set({ country: e.target.value, regionIds: [], regionNames: [] }); clearError('country'); }}>
            <option value="">{txt(a?.country, 'Country')}…</option>
            {countries.map((c) => <option key={c} value={c}>{countryName(c)}</option>)}
          </select>
          {errorLine('country')}
        </label>
      )}

      <div id={statusId} role="status" aria-live="polite" style={{ fontFamily: t.fontBody, fontSize: 13, color: t.muted }}>
        {profileState === 'loading' ? txt(a?.regionLoading, 'Loading the list…')
          : profileState === 'failed' ? txt(a?.regionUnavailable, 'The list for this country could not be loaded. Try again in a moment.')
          : ''}
      </div>
      {profileState === 'failed' && (
        <SecondaryButton disabled={held} onClick={() => setProfileAttempt((n) => n + 1)}>{txt(copy?.buttons?.tryAgain, 'Try again')}</SecondaryButton>
      )}
      {/* No pickers to hang it on (the list did not load): the region error stands alone. */}
      {levels.length === 0 && errorLine('region_ids')}

      {levels.map((l, i) => (
        <RegionPicker
          key={`${d.country}:${l.level}`}
          api={api}
          country={d.country}
          level={l.level}
          label={l.label}
          parent={i === 0 ? null : d.regionIds[i - 1] ?? undefined}
          value={d.regionIds[i] ?? ''}
          disabled={held}
          color={color}
          error={i === regionErrorAt ? errors.region_ids : undefined}
          onChange={(id, name) => {
            const ids = d.regionIds.slice(0, i);
            const names = d.regionNames.slice(0, i);
            if (id) { ids[i] = id; names[i] = name; }
            set({ regionIds: ids, regionNames: names });
            clearError('region_ids');
          }}
        />
      ))}

      {fields.map((k) => {
        const id = `${titleId}-${k}`;
        const fieldNudges = nudges.byField[k] ?? [];
        const nudgeId = `${id}-nudge`;
        const describedBy = [errors[k] ? `${titleId}-${k}-err` : '', fieldNudges.length ? nudgeId : '', k === 'directions' ? `${id}-hint` : ''].filter(Boolean).join(' ');
        const isDirections = k === 'directions';
        const common = {
          id, value: d.fields[k] ?? '', disabled: held, style: inputStyle(k),
          'aria-invalid': errors[k] ? true : undefined,
          'aria-describedby': describedBy || undefined,
          'aria-required': isDirections || (k === 'postcode' && profile?.postcode?.required) ? true : undefined,
        };
        return (
          <div key={k} style={labelStyle}>
            <label htmlFor={id} style={{ fontWeight: 600 }}>{fieldLabel(k, profile, a)}</label>
            {isDirections
              ? <textarea {...common} rows={3} maxLength={DIRECTIONS_MAX} onChange={(e) => setField(k, e.target.value)} />
              : <input {...common} type="text" maxLength={200} onChange={(e) => setField(k, e.target.value)} />}
            {isDirections && <span id={`${id}-hint`} style={{ color: t.muted, fontSize: 12 }}>{txt(a?.directionsHint, 'For example: the blue gate opposite the market, second house on the left.')}</span>}
            {errorLine(k)}
            {fieldNudges.length > 0 && (
              <span id={nudgeId} style={{ color: t.warning, fontSize: 12 }}>{fieldNudges.map((f) => nudgeText(f, a)).join(' ')}</span>
            )}
          </div>
        );
      })}
      {nudges.overall.length > 0 && (
        <p style={{ margin: 0, color: t.warning, fontSize: 12, fontFamily: t.fontBody }}>{nudges.overall.map((f) => nudgeText(f, a)).join(' ')}</p>
      )}

      {(placeType === 'shop' || placeType === 'both') && (
        <fieldset style={fieldsetStyle}>
          <legend style={legendStyle}>{txt(a?.hoursTitle, 'Opening hours')}</legend>
          <span style={{ color: t.muted, fontSize: 12, fontFamily: t.fontBody }}>{txt(a?.hoursHint, 'Tick the days you are open. At least 4 hours a day on at least 3 days.')}</span>
          {WEEKDAYS.map((day) => {
            const h = d.hours[day];
            const update = (patch: Partial<typeof h>) => { set({ hours: { ...d.hours, [day]: { ...h, ...patch } } }); clearError('opening_hours'); };
            return (
              <div key={day} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontFamily: t.fontBody, fontSize: 14, color: t.fg }}>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 130 }}>
                  <input type="checkbox" checked={h.open} disabled={held} {...(day === 'mon' ? invalid('opening_hours') : {})} style={{ accentColor: color }} onChange={(e) => update({ open: e.target.checked })} />
                  {txt(a?.openOn, 'Open on {day}').replace('{day}', DAY_NAMES[day])}
                </label>
                {h.open && (
                  <>
                    <input type="time" value={h.from} disabled={held} aria-label={`${txt(a?.opensAt, 'Opens at')} (${DAY_NAMES[day]})`} onChange={(e) => update({ from: e.target.value })} />
                    <input type="time" value={h.to} disabled={held} aria-label={`${txt(a?.closesAt, 'Closes at')} (${DAY_NAMES[day]})`} onChange={(e) => update({ to: e.target.value })} />
                  </>
                )}
              </div>
            );
          })}
          {errorLine('opening_hours')}
        </fieldset>
      )}

      {cfg.here_now === 'offer' && (
        <fieldset style={fieldsetStyle}>
          <legend style={legendStyle}>{txt(a?.hereNowQuestion, 'Are you at this address now?')}</legend>
          {[false, true].map((yes) => (
            <label key={String(yes)} style={{ display: 'flex', gap: 8, alignItems: 'center', fontFamily: t.fontBody, fontSize: 15, color: t.fg }}>
              <input type="radio" name={`${titleId}-herenow`} checked={d.hereNow === yes} disabled={held} style={{ accentColor: color }} onChange={() => set({ hereNow: yes })} />
              {yes ? txt(a?.hereNowYes, 'Yes, I am there now') : txt(a?.hereNowNo, 'No')}
            </label>
          ))}
        </fieldset>
      )}
      {cfg.here_now === 'require' && (
        <p style={{ margin: 0, color: t.muted, fontSize: 13, fontFamily: t.fontBody }}>{txt(a?.hereNowRequired, 'After this, we will ask to read your location once.')}</p>
      )}

      {api?.collected && <WhatsCollected api={{ recordConsent: api.recordConsent, collected: api.collected }} textVersion={ADDRESS_TEXT_VERSION} screenId="web/address/details" />}
      <PrimaryButton color={color} disabled={held}>{txt(a?.review, 'Review address')}</PrimaryButton>
    </form>
  );
}

function placeLabel(p: PlaceType | '', a?: FlowCopy['address']): string {
  if (p === 'home') return txt(a?.placeHome, 'Where I live');
  if (p === 'shop') return txt(a?.placeShop, 'Where I trade');
  if (p === 'both') return txt(a?.placeBoth, 'Both');
  return '';
}

function fieldLabel(k: TypedKey, profile: AddressProfile | null, a?: FlowCopy['address']): string {
  if (k === 'postcode') return profile?.postcode?.label ?? 'Postcode';
  const [key, fallback] = FIELD_LABELS[k];
  return txt(a?.[key], fallback);
}

/**
 * One picked level: a search box that narrows the list, and the list. The
 * list is the region route's children of `parent` (level 1 has none). A
 * search that matches nothing locally asks the server, which also matches
 * aliases (AC-6, 16.2).
 */
export function RegionPicker({ api, country, level, label, parent, value, disabled, color, error, onChange }: {
  api: Pick<AddressRunClient, 'regions'> | null;
  country: string; level: number; label: string;
  /** The picked region one level up; undefined while that is not picked yet. */
  parent: string | null | undefined;
  value: string; disabled: boolean; color: string; error?: string;
  onChange: (id: string, name: string) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const a = copy?.address;
  const [regions, setRegions] = useState<AddressRegion[]>([]);
  const [remote, setRemote] = useState<AddressRegion[]>([]);
  const [filter, setFilter] = useState('');
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const id = useId();
  const ready = parent !== undefined && /^[A-Za-z]{2}$/.test(country);

  useEffect(() => {
    if (!api || !ready) { setRegions([]); setState('idle'); return; }
    let cancelled = false;
    setState('loading');
    api.regions({ country, parent }).then(
      (r) => { if (!cancelled) { setRegions((r.regions ?? []).filter((x) => x.level === level)); setState('ready'); } },
      () => { if (!cancelled) setState('failed'); },
    );
    return () => { cancelled = true; };
  }, [api, ready, country, parent, level]);

  const folded = foldText(filter);
  const local = folded ? regions.filter((r) => foldText(r.name).includes(folded)) : regions;

  // Nothing matched by name: ask the server, which knows the aliases.
  useEffect(() => {
    setRemote([]);
    if (!api || !ready || folded.length < 2 || local.length > 0) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      api.regions({ country, parent, q: filter.trim() }).then(
        (r) => { if (!cancelled) setRemote((r.regions ?? []).filter((x) => x.level === level && (parent === null || x.parent === parent))); },
        () => { /* the local list stands */ },
      );
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
    // `local` is derived from the list and `folded`, both listed.
  }, [api, ready, country, parent, level, folded, regions]);

  const shown = local.length > 0 ? local : remote;
  const selected = regions.find((r) => r.id === value) ?? remote.find((r) => r.id === value);
  const options = selected && !shown.some((r) => r.id === selected.id) ? [selected, ...shown] : shown;
  const errId = `${id}-err`;
  const inputStyle: React.CSSProperties = {
    padding: '12px 14px', border: `1px solid ${error ? t.destructive : t.border}`, borderRadius: 12, fontSize: 16, width: '100%',
    boxSizing: 'border-box', background: t.card, color: t.fg, fontFamily: t.fontBody,
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: t.fontBody, fontSize: 14, color: t.fg }}>
      <label htmlFor={id} style={{ fontWeight: 600 }}>{label}</label>
      <input
        type="search"
        aria-label={`${txt(a?.regionSearch, 'Search')} ${label}`}
        aria-controls={id}
        value={filter}
        disabled={disabled || !ready}
        placeholder={`${txt(a?.regionSearch, 'Search')} ${label}`}
        onChange={(e) => setFilter(e.target.value)}
        style={inputStyle}
      />
      <select
        id={id}
        value={value}
        disabled={disabled || !ready || state === 'loading'}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errId : undefined}
        onChange={(e) => {
          const r = options.find((x) => x.id === e.target.value);
          onChange(r?.id ?? '', r?.name ?? '');
        }}
        style={{ ...inputStyle, accentColor: color }}
      >
        <option value="">{state === 'loading' ? txt(a?.regionLoading, 'Loading the list…') : `${label}…`}</option>
        {options.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
      </select>
      {state === 'failed' && <span role="alert" style={{ color: t.warning, fontSize: 12 }}>{txt(a?.regionUnavailable, 'The list for this country could not be loaded. Try again in a moment.')}</span>}
      {error && <span id={errId} role="alert" style={{ color: t.destructive, fontSize: 12 }}>{error}</span>}
    </div>
  );
}
