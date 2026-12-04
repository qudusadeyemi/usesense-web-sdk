/**
 * The address kind's contract half: the payload the server's readSubmission
 * (modules/address/capture/inputs.ts) reads, the pre-submit checks it shares
 * with the server, and the sanity nudges (7.6) ported from typed-tests.ts.
 */

import { describe, expect, it } from 'vitest';
import {
  ADDRESS_CAPABILITY, buildAddressInputs, canCaptureTyped, emptyAddressDraft, emptyHours, hoursProblem, pickedLevels,
  readAddressConfig, sanityNudges, toOpeningHours, typedFieldsFor, validateAddressDraft, type AddressDraft,
} from '../address';
import { FLOW_RUNNER_CAPABILITIES } from '../../flows/device-signals';
import { addressCapabilities } from '../capabilities';
import { NG, RULES } from './address-fixtures';

/** The keys readSubmission reads for the address kind (inputs.ts), and nothing else. */
const SERVER_KEYS = new Set([
  'country', 'region_ids', 'place_type', 'entry_mode', 'street', 'number', 'area', 'landmark', 'postcode', 'directions',
  'pin', 'provider_place_id', 'opening_hours', 'here_now', 'started_location', 'sdk',
]);

const CFG = readAddressConfig({ place_type: 'ask', countries: ['NG'], entry_modes: ['map', 'typed'], here_now: 'offer' });

function draft(over: Partial<AddressDraft> = {}): AddressDraft {
  return {
    ...emptyAddressDraft(CFG),
    placeType: 'home',
    regionIds: ['NG-LA', 'NG-LA:ikeja'],
    regionNames: ['Lagos', 'Ikeja'],
    fields: { street: ' Allen Avenue ', number: '12', area: '', directions: 'Blue gate opposite the filling station' },
    ...over,
  };
}

describe('capability', () => {
  it('declares address_capture_v1 on every page: typed entry needs nothing from the device', () => {
    expect(ADDRESS_CAPABILITY).toBe('address_capture_v1');
    expect(FLOW_RUNNER_CAPABILITIES).not.toContain('address_capture_v1');
    expect(addressCapabilities({ hasGetUserMedia: false })).toContain('address_capture_v1');
  });
});

describe('readAddressConfig', () => {
  it('takes the server defaults for anything missing or unknown', () => {
    expect(readAddressConfig(undefined)).toEqual({ place_type: 'ask', countries: [], entry_modes: ['map', 'typed'], here_now: 'offer' });
    expect(readAddressConfig({ place_type: 'castle' as never, countries: ['ng', 'xx1' as never], here_now: 'maybe' as never }).countries).toEqual(['NG']);
  });
  it('cannot capture a step that offers map search alone', () => {
    expect(canCaptureTyped(readAddressConfig({ entry_modes: ['map'] }))).toBe(false);
    expect(canCaptureTyped(readAddressConfig({ entry_modes: ['typed'] }))).toBe(true);
  });
});

describe('buildAddressInputs', () => {
  it('sends only keys the server reads, typed, trimmed, without empty optional fields', () => {
    const inputs = buildAddressInputs(draft(), CFG);
    for (const k of Object.keys(inputs)) expect(SERVER_KEYS.has(k)).toBe(true);
    expect(inputs).toMatchObject({
      country: 'NG', region_ids: ['NG-LA', 'NG-LA:ikeja'], place_type: 'home', entry_mode: 'typed',
      street: 'Allen Avenue', number: '12', directions: 'Blue gate opposite the filling station',
    });
    expect(inputs).not.toHaveProperty('area');
    expect(inputs).not.toHaveProperty('pin');
    expect(inputs).not.toHaveProperty('provider_place_id');
    expect(inputs).not.toHaveProperty('opening_hours');
    expect(inputs).not.toHaveProperty('here_now');
    expect(inputs.sdk).toMatchObject({ platform: 'web' });
  });

  it('sends the configured place type when the step fixes it', () => {
    const cfg = readAddressConfig({ place_type: 'shop', countries: ['NG'] });
    const hours = emptyHours();
    for (const d of ['mon', 'tue', 'wed'] as const) hours[d] = { open: true, from: '09:00', to: '17:00' };
    const inputs = buildAddressInputs(draft({ placeType: '', hours }), cfg);
    expect(inputs.place_type).toBe('shop');
    expect(inputs.opening_hours).toEqual({ mon: { open: '09:00', close: '17:00' }, tue: { open: '09:00', close: '17:00' }, wed: { open: '09:00', close: '17:00' } });
  });

  it('asks for the here-now burst only on a yes, or when the step requires it (AC-18)', () => {
    expect(buildAddressInputs(draft({ hereNow: false }), CFG)).not.toHaveProperty('here_now');
    expect(buildAddressInputs(draft({ hereNow: true }), CFG).here_now).toBe(true);
    expect(buildAddressInputs(draft({ hereNow: false }), { ...CFG, here_now: 'require' }).here_now).toBe(true);
    expect(buildAddressInputs(draft({ hereNow: true }), { ...CFG, here_now: 'off' })).not.toHaveProperty('here_now');
  });

  it('defaults "Are you there now?" to no', () => {
    expect(emptyAddressDraft(CFG).hereNow).toBe(false);
  });
});

describe('validateAddressDraft (the checks the server also makes)', () => {
  it('passes a complete draft', () => {
    expect(validateAddressDraft(draft(), CFG, NG)).toEqual({});
  });
  it('needs every picked level', () => {
    expect(validateAddressDraft(draft({ regionIds: ['NG-LA'] }), CFG, NG).region_ids).toMatch(/all 2 regions/);
  });
  it('needs directions of 10 to 280 characters', () => {
    expect(validateAddressDraft(draft({ fields: { directions: 'short' } }), CFG, NG).directions).toBeTruthy();
    expect(validateAddressDraft(draft({ fields: { directions: 'x'.repeat(281) } }), CFG, NG).directions).toBeTruthy();
  });
  it('needs the kind of place when the step asks', () => {
    expect(validateAddressDraft(draft({ placeType: '' }), CFG, NG).place_type).toBeTruthy();
  });
  it('needs a shop open 4 hours a day on 3 days', () => {
    const hours = emptyHours();
    hours.mon = { open: true, from: '09:00', to: '17:00' };
    hours.tue = { open: true, from: '09:00', to: '11:00' };
    expect(validateAddressDraft(draft({ placeType: 'shop', hours }), CFG, NG).opening_hours).toMatch(/4 hours a day on at least 3 days/);
    hours.tue = { open: true, from: '22:00', to: '04:00' }; // past midnight counts
    hours.wed = { open: true, from: '08:00', to: '12:00' };
    expect(hoursProblem(hours)).toBeNull();
    expect(toOpeningHours(hours)).not.toHaveProperty('thu');
  });
});

describe('profile reading', () => {
  it('has a picker for each picked level, in order', () => {
    expect(pickedLevels(NG)).toEqual([{ level: 1, label: 'State' }, { level: 2, label: 'LGA' }]);
  });
  it('shows only the typed fields the server reads, the postcode only when the profile has one', () => {
    expect(typedFieldsFor({ ...NG, fields: ['street', 'building', 'unit', 'area', 'directions'] })).toEqual(['street', 'area', 'directions']);
    expect(typedFieldsFor({ ...NG, postcode: { label: 'Postcode', required: true, pattern: null, example: null } })).toContain('postcode');
  });
});

describe('sanity nudges (7.6, the server rules on the client)', () => {
  const failures = (fields: Record<string, string>) => sanityNudges(fields, RULES);
  it('flags a placeholder', () => expect(failures({ street: 'N/A' }).byField.street).toContain('placeholder'));
  it('flags a keyboard run', () => expect(failures({ area: 'qwerty' }).byField.area).toContain('keyboard_run'));
  it('flags repeated characters', () => expect(failures({ street: 'Aaaaa road' }).byField.street).toContain('repeated_characters'));
  it('flags a word with too few vowels', () => expect(failures({ area: 'Bstrkln' }).byField.area).toContain('few_vowels'));
  it('flags digits only', () => expect(failures({ street: '12345' }).byField.street).toContain('digits_only'));
  it('flags a landmark with no area', () => expect(failures({ landmark: 'Berger bus stop' }).byField.area).toContain('landmark_without_area'));
  it('flags too few letters across the address once something is typed', () => {
    expect(failures({ street: 'Ab' }).overall).toContain('too_few_letters');
    expect(failures({}).overall).toEqual([]);
  });
  it('passes a real address', () => {
    const r = failures({ street: 'Ogunnusi Road', area: 'Ojodu', landmark: 'Berger bus terminal', directions: 'Second gate after the church' });
    expect(r.byField).toEqual({});
    expect(r.overall).toEqual([]);
  });
  it('says nothing without rules', () => {
    expect(sanityNudges({ street: 'nil' }, undefined)).toEqual({ byField: {}, overall: [] });
  });
});
