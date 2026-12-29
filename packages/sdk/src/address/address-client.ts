/**
 * address-client.ts: the run-scoped Human at Address routes.
 *
 * Server: `registerSdkAddressReferenceRoutes` (modules/address/regions/
 * reference-router.ts) and `registerSdkAddressConsentRoutes`
 * (modules/address/wiring.ts) in usesense-watchtower. Both live under the run:
 *
 *   GET  /v1/sdk/flow-runs/:id/address/profiles/:country
 *   GET  /v1/sdk/flow-runs/:id/address/regions?country=&parent=&q=
 *   POST /v1/sdk/flow-runs/:id/address/consents            (204)
 *   GET  /v1/sdk/flow-runs/:id/address/consents/collected
 *   POST /v1/sdk/flow-runs/:id/address/disputes            (201, Phase 4)
 *   POST /v1/sdk/flow-runs/:id/address/visits/:visitId/availability|cancel
 *
 * They are guarded by the run's own token check, which takes the token as a
 * Bearer header or as `?t=`. The SDK mode sends the Bearer, as every other
 * SDK route does. The hosted mode sends `?t=`, as the hosted page's own calls
 * do, because the hosted page's gateway owns the Authorization header.
 *
 * Kept apart from FlowsClient on purpose: FlowsClient is an exported
 * interface, and adding methods to it would break every host that implements
 * it (test stubs included).
 */

import { FlowError } from '../flows/types';
import { readError, type FlowsClientOptions } from '../flows/client';
import { apiOrigin } from '../utils/api-base';
import type { DisputeAnswer, DisputeBody } from './dispute';
import type { VisitChangeApi } from './visit';

/** One level of a country's address (7.2). `picked` levels are chosen from a list. */
export interface AddressProfileLevel {
  level: number;
  label: string;
  input: 'picked' | 'typed';
  source?: string;
}

/** The typed-address sanity rules (7.6), shipped with the profile. */
export interface AddressSanityRules {
  min_letters: number;
  keyboard_run: { min_token_letters: number; max_adjacent_ratio: number };
  repeated_char_run: number;
  vowel_share: { min_token_letters: number; min_share: number };
  placeholders: string[];
  reject_own_name_as_street: boolean;
  reject_digits_only: boolean;
  landmark_requires_area: boolean;
}

/** The capture screens' projection of a country profile (sdkProfileProjection on the server). */
export interface AddressProfile {
  country: string;
  version: number;
  default_mode: 'typed' | 'map';
  levels: AddressProfileLevel[];
  checkable_depth: number;
  postcode: { label: string; required: boolean; pattern: string | null; example: string | null } | null;
  fields: string[];
  sanity_rules?: AddressSanityRules;
  attributions?: { source: string; text: string; licence: string; url?: string }[];
}

export interface AddressProfileResponse {
  country: string;
  profile: AddressProfile;
  sanity_rules?: AddressSanityRules;
  attributions?: { source: string; text: string; licence: string; url?: string }[];
  data_version?: string;
}

/** One region as the list route returns it (16.2). */
export interface AddressRegion {
  id: string;
  name: string;
  level: number;
  parent: string | null;
  has_children: boolean;
}

export interface AddressRegionListing {
  country: string;
  version: string;
  attribution?: string;
  regions: AddressRegion[];
}

/** A consent purpose this SDK asks for (spec 20.1). */
export type AddressConsentPurpose = 'address.claim' | 'address.check_in' | 'address.door_capture' | 'address.agent_visit';

/** One row of "What's collected and how to stop" (PR-4). */
export interface CollectedItem {
  purpose: string;
  state: 'granted' | 'withdrawn' | 'not_asked';
  copy_key: string;
  text_version: string | null;
  since: string | null;
  can_stop: boolean;
  stop_effects: string[];
}

export interface ConsentBody {
  purpose: AddressConsentPurpose | string;
  action: 'granted' | 'withdrawn';
  text_version: string;
  locale: string;
  /** Required with a grant (PR-3): the explanation screen that was shown. */
  screen_id?: string;
}

export interface AddressRunClient {
  profile(country: string): Promise<AddressProfileResponse>;
  regions(query: { country: string; parent?: string | null; q?: string | null }): Promise<AddressRegionListing>;
  recordConsent(body: ConsentBody): Promise<void>;
  collected(): Promise<CollectedItem[]>;
  /** "This is wrong" on a claim the run wrote (POST .../address/disputes, 201). */
  openDispute(body: DisputeBody): Promise<DisputeAnswer>;
  /** Change a booked visit's times (POST .../address/visits/{id}/availability). 409 visit_already_booked once the provider has it. */
  changeVisit: VisitChangeApi['changeVisit'];
  /** Cancel a booked visit (POST .../address/visits/{id}/cancel). */
  cancelVisit: VisitChangeApi['cancelVisit'];
}

export function createAddressRunClient(opts: Pick<FlowsClientOptions, 'flowRunId' | 'sdkToken' | 'apiBaseUrl' | 'mode' | 'fetcher'>): AddressRunClient {
  const f = opts.fetcher ?? fetch.bind(globalThis);
  const hosted = opts.mode === 'hosted';
  const root = `${apiOrigin(opts.apiBaseUrl)}/v1/sdk/flow-runs/${encodeURIComponent(opts.flowRunId)}/address`;
  const url = (path: string, query: Record<string, string | null | undefined> = {}) => {
    const q = new URLSearchParams();
    if (hosted) q.set('t', opts.sdkToken);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') q.set(k, v);
    const s = q.toString();
    return `${root}${path}${s ? `?${s}` : ''}`;
  };
  const headers = (json: boolean): Record<string, string> => ({
    ...(hosted ? {} : { authorization: `Bearer ${opts.sdkToken}` }),
    ...(json ? { 'content-type': 'application/json' } : {}),
  });

  async function send(method: string, u: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await f(u, { method, headers: headers(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      throw new FlowError('network_unavailable', e instanceof Error ? e.message : 'Network unavailable');
    }
    if (!res.ok) throw await readError(res);
    return res;
  }

  return {
    profile: async (country) => (await send('GET', url(`/profiles/${encodeURIComponent(country.toUpperCase())}`))).json(),
    regions: async ({ country, parent, q }) => (await send('GET', url('/regions', { country: country.toUpperCase(), parent, q }))).json(),
    recordConsent: async (body) => { await send('POST', url('/consents'), body); },
    collected: async () => {
      const r = (await (await send('GET', url('/consents/collected'))).json()) as { purposes?: CollectedItem[] };
      return Array.isArray(r.purposes) ? r.purposes : [];
    },
    openDispute: async (body) => (await send('POST', url('/disputes'), body)).json(),
    changeVisit: async (id, availability) => (await send('POST', url(`/visits/${encodeURIComponent(id)}/availability`), { availability })).json(),
    cancelVisit: async (id) => (await send('POST', url(`/visits/${encodeURIComponent(id)}/cancel`), {})).json(),
  };
}
