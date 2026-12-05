/**
 * The run-scoped address routes: the SDK paths of the server's
 * registerSdkAddressReferenceRoutes and registerSdkAddressConsentRoutes, the
 * token as a Bearer in SDK mode and as `?t=` in hosted mode.
 */

import { describe, expect, it, vi } from 'vitest';
import { createAddressRunClient } from '../address-client';

function client(mode: 'sdk' | 'hosted', status = 200, body: unknown = {}) {
  const fetcher = vi.fn(async () => new Response(status === 204 ? null : JSON.stringify(body), { status }));
  const c = createAddressRunClient({ flowRunId: 'fr 1', sdkToken: 'tok/+', apiBaseUrl: 'https://api.example/v1', mode, fetcher: fetcher as unknown as typeof fetch });
  const call = (i: number) => {
    const [url, init] = fetcher.mock.calls[i] as unknown as [string, RequestInit];
    return { url, method: init.method, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined };
  };
  return { c, call };
}

describe('address run client', () => {
  it('reads the profile and regions under the run, with a Bearer token', async () => {
    const { c, call } = client('sdk', 200, { regions: [] });
    await c.profile('ng');
    await c.regions({ country: 'ng', parent: 'NG-LA', q: 'ike' });
    expect(call(0).url).toBe('https://api.example/v1/sdk/flow-runs/fr%201/address/profiles/NG');
    expect(call(1).url).toBe('https://api.example/v1/sdk/flow-runs/fr%201/address/regions?country=NG&parent=NG-LA&q=ike');
    expect(call(0).headers.authorization).toBe('Bearer tok/+');
  });

  it('records a consent with the route\'s body and reads "what is collected"', async () => {
    const { c, call } = client('sdk', 204);
    await c.recordConsent({ purpose: 'address.claim', action: 'granted', text_version: 'web-address-1', locale: 'en', screen_id: 'web/address/confirm' });
    expect(call(0).method).toBe('POST');
    expect(call(0).url).toBe('https://api.example/v1/sdk/flow-runs/fr%201/address/consents');
    expect(call(0).body).toEqual({ purpose: 'address.claim', action: 'granted', text_version: 'web-address-1', locale: 'en', screen_id: 'web/address/confirm' });
    const { c: c2, call: call2 } = client('sdk', 200, { purposes: [{ purpose: 'address.claim' }] });
    expect(await c2.collected()).toEqual([{ purpose: 'address.claim' }]);
    expect(call2(0).url).toBe('https://api.example/v1/sdk/flow-runs/fr%201/address/consents/collected');
  });

  it('sends ?t= and no Authorization header in hosted mode', async () => {
    const { c, call } = client('hosted', 200, {});
    await c.profile('NG');
    expect(call(0).url).toBe('https://api.example/v1/sdk/flow-runs/fr%201/address/profiles/NG?t=tok%2F%2B');
    expect(call(0).headers).not.toHaveProperty('authorization');
  });

  it('maps the server error envelope', async () => {
    const { c } = client('sdk', 503, { error: 'not active', code: 'region_data_unavailable' });
    await expect(c.regions({ country: 'NG' })).rejects.toMatchObject({ code: 'provider_unavailable' });
  });
});
