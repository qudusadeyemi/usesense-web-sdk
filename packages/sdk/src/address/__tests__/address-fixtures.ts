/** Shared fixtures for the address tests: Nigeria's profile as the SDK route projects it. */

import type { AddressProfile, AddressSanityRules } from '../address-client';

/** Nigeria's sanity rules as the profile ships them (profiles/nigeria.ts). */
export const RULES: AddressSanityRules = {
  min_letters: 5,
  keyboard_run: { min_token_letters: 6, max_adjacent_ratio: 0.6 },
  repeated_char_run: 4,
  vowel_share: { min_token_letters: 7, min_share: 0.15 },
  placeholders: ['nil', 'none', 'n/a', 'same as above', 'no address', 'test', 'xxx'],
  reject_own_name_as_street: true,
  reject_digits_only: true,
  landmark_requires_area: true,
};

export const NG: AddressProfile = {
  country: 'NG', version: 3, default_mode: 'typed', checkable_depth: 2, postcode: null,
  levels: [
    { level: 1, label: 'State', input: 'picked', source: 'iso3166_2' },
    { level: 2, label: 'LGA', input: 'picked', source: 'address_regions' },
    { level: 3, label: 'Area or neighbourhood', input: 'typed' },
  ],
  fields: ['street', 'number', 'area', 'landmark', 'directions'],
  sanity_rules: RULES,
};

