/**
 * address.ts: the contract half of the `address` capture kind (spec 7.1,
 * 8.2, 16.3), kept out of the React surface so it is testable without a DOM.
 *
 * What goes on the wire is fixed by the server's reader,
 * modules/address/capture/inputs.ts (`readSubmission`) in usesense-watchtower:
 *
 *   {country, region_ids, place_type, entry_mode, street?, number?, area?,
 *    landmark?, postcode?, directions, pin?, provider_place_id?,
 *    opening_hours?, here_now?, sdk?}
 *
 * Only typed entry is built here. Map search waits on a map provider (AC-13),
 * so `entry_mode` is always `typed`, and `pin` and `provider_place_id` are
 * never sent. The here-now question sends `here_now: true`; the server then
 * parks the same step at the frozen `location` kind, which the runner already
 * renders, so this file never reads a position itself.
 *
 * The sanity nudges (7.6) are a port of the server's `sanityFailures`
 * (modules/address/capture/typed-tests.ts), driven by the rules the profile
 * ships. They only ever advise: nothing here blocks a submit on them.
 */

import { SDK_VERSION } from '../version';
import type { AddressProfile, AddressSanityRules } from './address-client';

/** Capability string that tells the server this client renders `address`. */
export const ADDRESS_CAPABILITY = 'address_capture_v1';

/** "How would someone find you?": 10 to 280 characters (7.1). */
export const DIRECTIONS_MIN = 10;
export const DIRECTIONS_MAX = 280;
/** The server's cap on every other typed field. */
export const ADDRESS_FIELD_MAX = 200;
/** A shop is open at least 4 hours a day on at least 3 days (7.1). */
export const SHOP_MIN_HOURS = 4;
export const SHOP_MIN_DAYS = 3;

/** The step settings the `address` action carries (`addressConfig`). */
export interface AddressConfig {
  place_type: 'ask' | 'home' | 'shop';
  /** Upper-case ISO codes. Empty: any country. */
  countries: string[];
  entry_modes: ('map' | 'typed')[];
  here_now: 'offer' | 'require' | 'off';
}

/** The config as sent, read defensively with the server's own defaults. */
export function readAddressConfig(raw: Partial<AddressConfig> | null | undefined): AddressConfig {
  const r = raw ?? {};
  const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
    typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  const countries = Array.isArray(r.countries)
    ? [...new Set(r.countries.filter((c): c is string => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c)).map((c) => c.toUpperCase()))]
    : [];
  const modes = Array.isArray(r.entry_modes) ? r.entry_modes.filter((m) => m === 'map' || m === 'typed') : [];
  return {
    place_type: oneOf(r.place_type, ['ask', 'home', 'shop'] as const, 'ask'),
    countries,
    entry_modes: modes.length > 0 ? [...new Set(modes)] : ['map', 'typed'],
    here_now: oneOf(r.here_now, ['offer', 'require', 'off'] as const, 'offer'),
  };
}

/**
 * Whether this client can complete the step. Typed entry is the only mode it
 * has, so a step configured for map search alone cannot be done here.
 */
export function canCaptureTyped(cfg: AddressConfig): boolean {
  return cfg.entry_modes.includes('typed');
}

/** The typed fields the server reads, in the order the screen shows them. */
export type TypedKey = 'street' | 'number' | 'area' | 'landmark' | 'postcode' | 'directions';
const TYPED_ORDER: TypedKey[] = ['street', 'number', 'area', 'landmark', 'postcode', 'directions'];

/**
 * Which typed fields to show for a profile: those of its `fields` the server
 * reads, the postcode only when the profile has one, and always the
 * directions, which the server requires. `building` and `unit` may be in a
 * profile but the address kind has no key for them, so they are not shown.
 */
export function typedFieldsFor(profile: Pick<AddressProfile, 'fields' | 'postcode'> | null): TypedKey[] {
  const listed = new Set(profile?.fields ?? ['street', 'number', 'area', 'landmark', 'directions']);
  return TYPED_ORDER.filter((k) => {
    if (k === 'directions') return true;
    if (k === 'postcode') return profile?.postcode != null;
    return listed.has(k);
  });
}

/** The picked levels of a profile, in order (each gets a region picker). */
export function pickedLevels(profile: Pick<AddressProfile, 'levels'> | null): { level: number; label: string }[] {
  return (profile?.levels ?? [])
    .filter((l) => l.input === 'picked')
    .sort((a, b) => a.level - b.level)
    .map((l) => ({ level: l.level, label: l.label }));
}

// ---------------------------------------------------------------------------
// Sanity nudges (7.6 typed_sanity), the server's rules on the client
// ---------------------------------------------------------------------------

const FOLD_EXTRA: Record<string, string> = {
  'đ': 'd', 'Đ': 'd', 'ł': 'l', 'Ł': 'l', 'ø': 'o', 'Ø': 'o', 'ß': 'ss', 'æ': 'ae', 'Æ': 'ae', 'ı': 'i',
  'ɗ': 'd', 'Ɗ': 'd', 'ɓ': 'b', 'Ɓ': 'b', 'ƙ': 'k', 'Ƙ': 'k', 'ƴ': 'y', 'Ƴ': 'y',
};

/** The server's `foldRegionName`: accents off, apostrophes joined, punctuation to spaces, lower case. */
export function foldText(value: string): string {
  return value
    .replace(/[đĐłŁøØßæÆıɗƊɓƁƙƘƴƳ]/g, (ch) => FOLD_EXTRA[ch] ?? ch)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['‘’ʼ`]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const KEY_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const KEY_POS = new Map<string, [number, number]>();
KEY_ROWS.forEach((row, r) => [...row].forEach((ch, i) => KEY_POS.set(ch, [r, i])));

function adjacentKeys(a: string, b: string): boolean {
  const pa = KEY_POS.get(a);
  const pb = KEY_POS.get(b);
  if (!pa || !pb || a === b) return false;
  if (pa[0] === pb[0]) return Math.abs(pa[1] - pb[1]) === 1;
  if (Math.abs(pa[0] - pb[0]) !== 1) return false;
  const [upper, lower] = pa[0] < pb[0] ? [pa, pb] : [pb, pa];
  return lower[1] === upper[1] || lower[1] === upper[1] - 1;
}

/** Share of consecutive letter pairs that are neighbouring keys (server: adjacentKeyRatio). */
export function adjacentKeyRatio(token: string): number {
  const letters = [...token.toLowerCase()].filter((c) => /[a-z]/.test(c));
  if (letters.length < 2) return 0;
  let n = 0;
  for (let i = 1; i < letters.length; i++) if (adjacentKeys(letters[i - 1], letters[i])) n++;
  return n / (letters.length - 1);
}

const letterCount = (s: string) => [...s].filter((c) => /\p{L}/u.test(c)).length;
const VOWELS = new Set([...'aeiou']);

export type SanityFailure =
  | 'too_few_letters'
  | 'keyboard_run'
  | 'repeated_characters'
  | 'few_vowels'
  | 'placeholder'
  | 'digits_only'
  | 'landmark_without_area';

type Fields = Partial<Record<TypedKey, string>>;

/** The failures that belong to one field's own text. */
function fieldFailures(value: string, rules: AddressSanityRules, digitsRule: boolean): SanityFailure[] {
  const out = new Set<SanityFailure>();
  if (!value.trim()) return [];
  const folded = foldText(value);
  if (rules.placeholders.some((p) => foldText(p) === folded)) out.add('placeholder');
  if (new RegExp(`(.)\\1{${Math.max(1, rules.repeated_char_run - 1)},}`, 'u').test(value.toLowerCase().replace(/\s+/g, ''))) {
    out.add('repeated_characters');
  }
  for (const token of folded.split(' ')) {
    const letters = letterCount(token);
    if (letters >= rules.keyboard_run.min_token_letters && adjacentKeyRatio(token) > rules.keyboard_run.max_adjacent_ratio) out.add('keyboard_run');
    if (letters >= rules.vowel_share.min_token_letters) {
      const vowels = [...token].filter((c) => VOWELS.has(c)).length;
      if (vowels / letters < rules.vowel_share.min_share) out.add('few_vowels');
    }
  }
  if (digitsRule && rules.reject_digits_only && /^[\d\s\p{P}]+$/u.test(value.trim()) && /\d/.test(value)) out.add('digits_only');
  return [...out];
}

/**
 * The nudges to show, per field, and the ones about the address as a whole.
 * `reject_own_name_as_street` is not run: the screen does not know the
 * person's name, and the server runs it at submit.
 */
export function sanityNudges(fields: Fields, rules: AddressSanityRules | null | undefined): {
  byField: Partial<Record<TypedKey, SanityFailure[]>>;
  overall: SanityFailure[];
} {
  const byField: Partial<Record<TypedKey, SanityFailure[]>> = {};
  const overall: SanityFailure[] = [];
  if (!rules) return { byField, overall };
  for (const key of ['street', 'area', 'landmark', 'directions'] as const) {
    const f = fieldFailures(fields[key] ?? '', rules, key !== 'directions');
    if (f.length) byField[key] = f;
  }
  const addressParts = [fields.street, fields.number, fields.area, fields.landmark].filter((v): v is string => !!v && v.trim() !== '');
  // Only once something has been typed: an empty form is not a nudge.
  if (addressParts.length > 0 && addressParts.reduce((n, v) => n + letterCount(v), 0) < rules.min_letters) overall.push('too_few_letters');
  if (rules.landmark_requires_area && fields.landmark?.trim() && !fields.area?.trim()) {
    byField.area = [...(byField.area ?? []), 'landmark_without_area'];
  }
  return { byField, overall };
}

// ---------------------------------------------------------------------------
// Opening hours (shop only)
// ---------------------------------------------------------------------------

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = typeof WEEKDAYS[number];
export type HoursDraft = Record<Weekday, { open: boolean; from: string; to: string }>;

export function emptyHours(): HoursDraft {
  const out = {} as HoursDraft;
  for (const d of WEEKDAYS) out[d] = { open: false, from: '08:00', to: '18:00' };
  return out;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

/** The wire shape the server reads: `{mon: {open, close}}` for each open day. */
export function toOpeningHours(hours: HoursDraft): Record<string, { open: string; close: string }> {
  const out: Record<string, { open: string; close: string }> = {};
  for (const d of WEEKDAYS) {
    const h = hours[d];
    if (h.open) out[d] = { open: h.from, close: h.to };
  }
  return out;
}

/** The server's `openingHoursProblem`, on the draft: null when the hours pass. */
export function hoursProblem(hours: HoursDraft): string | null {
  let days = 0;
  for (const d of WEEKDAYS) {
    const h = hours[d];
    if (!h.open) continue;
    if (!HHMM.test(h.from) || !HHMM.test(h.to)) return 'Give an opening and a closing time for each day you are open.';
    let span = minutes(h.to) - minutes(h.from);
    if (span <= 0) span += 24 * 60;
    if (span / 60 >= SHOP_MIN_HOURS) days++;
  }
  return days >= SHOP_MIN_DAYS ? null : `The shop must be open at least ${SHOP_MIN_HOURS} hours a day on at least ${SHOP_MIN_DAYS} days.`;
}

// ---------------------------------------------------------------------------
// The draft and the payload
// ---------------------------------------------------------------------------

export type PlaceType = 'home' | 'shop' | 'both';

/** Everything the screens hold. Kept by the runner across a rejected submit. */
export interface AddressDraft {
  country: string;
  placeType: PlaceType | '';
  /** Picked region ids, level 1 first. */
  regionIds: string[];
  /** Their names, for the confirm screen. */
  regionNames: string[];
  fields: Fields;
  hours: HoursDraft;
  /** The answer to "Are you there now?". Defaults to no (AC-18). */
  hereNow: boolean;
}

export function emptyAddressDraft(cfg: AddressConfig): AddressDraft {
  return {
    country: cfg.countries.length === 1 ? cfg.countries[0] : '',
    placeType: cfg.place_type === 'ask' ? '' : cfg.place_type,
    regionIds: [],
    regionNames: [],
    fields: {},
    hours: emptyHours(),
    hereNow: false,
  };
}

/** The place type the step resolves to: the config's, or the person's answer. */
export function resolvedPlaceType(draft: AddressDraft, cfg: AddressConfig): PlaceType | '' {
  return cfg.place_type === 'ask' ? draft.placeType : cfg.place_type;
}

/**
 * Field errors before submit, keyed by the server's `field_key`, so they and
 * the server's own sit in the same slots. Every check here is one the server
 * also makes; the nudges are separate and never block.
 */
export function validateAddressDraft(draft: AddressDraft, cfg: AddressConfig, profile: AddressProfile | null): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!/^[A-Za-z]{2}$/.test(draft.country)) errors.country = 'Choose a country.';
  else if (cfg.countries.length > 0 && !cfg.countries.includes(draft.country.toUpperCase())) errors.country = 'This country is not offered here.';
  const pt = resolvedPlaceType(draft, cfg);
  if (!pt) errors.place_type = 'Say whether this is where you live, where you trade, or both.';
  const need = pickedLevels(profile).length;
  if (need > 0 && (draft.regionIds.length !== need || draft.regionIds.some((r) => !r))) {
    errors.region_ids = need === 1 ? 'Pick your region from the list.' : `Pick all ${need} regions from the lists.`;
  }
  const directions = (draft.fields.directions ?? '').trim();
  if (directions.length < DIRECTIONS_MIN || directions.length > DIRECTIONS_MAX) {
    errors.directions = `Tell us how someone would find you, in ${DIRECTIONS_MIN} to ${DIRECTIONS_MAX} characters.`;
  }
  for (const k of ['street', 'number', 'area', 'landmark', 'postcode'] as const) {
    const v = (draft.fields[k] ?? '').trim();
    if (v.length > ADDRESS_FIELD_MAX) errors[k] = `Keep this under ${ADDRESS_FIELD_MAX} characters.`;
  }
  if (profile?.postcode?.required && !(draft.fields.postcode ?? '').trim()) errors.postcode = `${profile.postcode.label} is required.`;
  if (pt === 'shop' || pt === 'both') {
    const problem = hoursProblem(draft.hours);
    if (problem) errors.opening_hours = problem;
  }
  return errors;
}

/**
 * The exact `inputs` for the advance call. Optional fields go only when
 * something was typed, trimmed, so what is stored is what was entered (AC-1).
 * `here_now` goes only when the step asks the question and the answer was
 * yes, or when the step requires the burst.
 */
export function buildAddressInputs(draft: AddressDraft, cfg: AddressConfig): Record<string, unknown> {
  const placeType = resolvedPlaceType(draft, cfg);
  const out: Record<string, unknown> = {
    country: draft.country.toUpperCase(),
    region_ids: [...draft.regionIds],
    place_type: placeType,
    entry_mode: 'typed',
  };
  for (const k of TYPED_ORDER) {
    const v = (draft.fields[k] ?? '').trim();
    if (v) out[k] = v;
  }
  if (placeType === 'shop' || placeType === 'both') out.opening_hours = toOpeningHours(draft.hours);
  if (cfg.here_now === 'require' || (cfg.here_now === 'offer' && draft.hereNow)) out.here_now = true;
  out.sdk = { platform: 'web', version: SDK_VERSION, copy: ADDRESS_TEXT_VERSION };
  return out;
}

/** Version of the address screens' wording, recorded with the consent (PR-3) and the claim (AC-1). */
export const ADDRESS_TEXT_VERSION = 'web-address-1';
/** The screen the `address.claim` consent was given on. */
export const ADDRESS_CONSENT_SCREEN = 'web/address/confirm';

/** The person's language tag, for the consent row. */
export function consentLocale(): string {
  const lang = typeof navigator !== 'undefined' ? navigator.language : undefined;
  return typeof lang === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(lang) ? lang : 'en';
}
