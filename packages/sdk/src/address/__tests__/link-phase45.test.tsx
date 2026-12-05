// @vitest-environment jsdom
/**
 * Claim prompts opened in a browser (Phases 4 and 5): the same exchange and
 * the same check-in, on the window a claim route opens. A monitoring
 * refresh (NT-REFRESH) opens the refresh window; a reviewer's or a dispute's
 * check-in opens the claim's check-in window; the move question posts its
 * answer, and "I've moved" re-enters the address (recapture); a dispute
 * update can be disputed on the address token. Nothing passive.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_WINDOW_BODY, claimBase, createAddressTokenClient, parsePromptLink, windowTokenFrom } from '../address-token';
import { claimDocumentType } from '../ClaimDocumentSurface';
import { linkIntent } from '../link-intent';
import { NG } from './address-fixtures';

vi.mock('../../components/VerificationCaptureEngine', () => ({
  VerificationCaptureEngine: (p: { sessionData: { session_id: string }; onComplete: (r: unknown) => void }) =>
    <button type="button" onClick={() => p.onComplete({})}>engine {p.sessionData.session_id}</button>,
}));
const { CheckInApp } = await import('../CheckInApp');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADT = 'adt_secret';
const OBS = 'obs_refresh';

describe('what a link asks for', () => {
  const addr = { tokenType: 'address', windowId: null };
  it('routes by token and action', () => {
    expect(linkIntent({ tokenType: 'observation', windowId: 'w' }, 'check_in')).toEqual({ kind: 'window_check_in' });
    expect(linkIntent(addr, 'check_in')).toEqual({ kind: 'claim_check_in', refresh: true });
    expect(linkIntent(addr, 'moved')).toEqual({ kind: 'move_answer', answer: 'moved' });
    expect(linkIntent(addr, 'requested_step')).toEqual({ kind: 'choose', options: ['check_in', 'recapture'] });
    expect(linkIntent(addr, 'open_result')).toEqual({ kind: 'choose', options: ['check_in', 'recapture', 'dispute'] });
    expect(linkIntent(addr, 'requested_step', 'recapture')).toEqual({ kind: 'recapture' });
    expect(linkIntent(addr, 'requested_step', 'check_in')).toEqual({ kind: 'claim_check_in', refresh: false });
    expect(linkIntent(addr, 'open_result', 'dispute')).toEqual({ kind: 'dispute' });
  });
  it('follows what was asked when the server or the link says, with no picker', () => {
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 'check_in', state: 'open' })).toEqual({ kind: 'claim_check_in', refresh: false });
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 're_enter_address' })).toEqual({ kind: 'recapture' });
    expect(linkIntent(addr, 'open_result', undefined, { kind: 'document', state: null })).toEqual({ kind: 'document' });
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 'which_is_right', state: 'open' })).toEqual({ kind: 'which_is_right' });
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 'agent_visit', state: 'open' })).toEqual({ kind: 'agent_visit' });
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 'agent_visit', state: 'open', visit_id: 'v_1' })).toEqual({ kind: 'visit_booked', visitId: 'v_1' });
    expect(linkIntent(addr, 'view_details', undefined, null, 'v_2')).toEqual({ kind: 'visit_booked', visitId: 'v_2' });
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 'agent_visit', state: 'lapsed' }, 'v_2')).toEqual({ kind: 'nothing_needed' });
    for (const state of ['fulfilled', 'lapsed', 'cancelled']) expect(linkIntent(addr, 'requested_step', undefined, { kind: 'document', state })).toEqual({ kind: 'nothing_needed' });
    // An unknown kind falls back to the picker.
    expect(linkIntent(addr, 'requested_step', undefined, { kind: 'future' }).kind).toBe('choose');
  });
  it('reads k= and r= from the link', () => {
    expect(parsePromptLink('acme://prompt?n=1&a=requested_step&c=cl_1&code=xc&k=document&r=req_1')).toMatchObject({ requestedKind: 'document', requestId: 'req_1' });
    expect(parsePromptLink('acme://prompt?n=1&a=view_details&c=cl_1&code=xc&v=v_9').visitId).toBe('v_9');
  });
  it('turns a claim route\'s setup answer into the window\'s token', () => {
    const from = { token: ADT, tokenType: 'address', expiresAt: null, windowId: null, claimId: 'cl_1', operatorName: 'Kolomoni' };
    expect(windowTokenFrom({ window_id: 'w_9', observation_token: OBS, token_expires_at: 'e' }, from))
      .toEqual({ token: OBS, tokenType: 'observation', expiresAt: 'e', windowId: 'w_9', claimId: 'cl_1', operatorName: 'Kolomoni' });
    expect(windowTokenFrom({ window_id: 'w_9' }, from)).toBeNull();
    expect(claimBase({ claimId: 'c 1' })).toBe('/v1/address/claims/c%201');
    expect(() => claimBase({ claimId: null })).toThrow();
    // Only what the web can complete: never a device block (a web platform is refused).
    expect(CLAIM_WINDOW_BODY).toEqual({ capabilities: ['check_in_v1'] });
  });
  it('sends every claim call with the address token as a Bearer, never in the URL', async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('/windows') || url.includes('/check-ins')) return new Response(JSON.stringify({ window_id: 'w_1', observation_token: OBS }), { status: 200 });
      if (url.includes('/answers')) return new Response(null, { status: 204 });
      return new Response('{}', { status: 200 });
    });
    const c = createAddressTokenClient({ apiBaseUrl: 'https://api.example', fetcher: fetcher as unknown as typeof fetch });
    const t = { token: ADT, tokenType: 'address', expiresAt: null, windowId: null, claimId: 'cl_1' };
    await c.openClaimWindow(t, 'refresh');
    await c.openClaimWindow(t, 'check_in');
    await c.answerMoveCheck(t, 'still_here');
    await c.openDispute(t, { explanation: 'bill_is_mine' });
    await c.recapture(t, { country: 'NG' });
    await c.profile(t, 'ng');
    await c.regions(t, { country: 'ng', parent: 'NG-LA' });
    const seen = fetcher.mock.calls.map((x) => {
      const [url, init] = x as unknown as [string, RequestInit];
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${ADT}`);
      expect(url).not.toContain(ADT);
      return `${init.method} ${url.replace('https://api.example', '')} ${init.body ?? ''}`;
    });
    expect(seen).toEqual([
      'POST /v1/address/claims/cl_1/windows {"capabilities":["check_in_v1"]}',
      'POST /v1/address/claims/cl_1/check-ins {"capabilities":["check_in_v1"]}',
      'POST /v1/address/claims/cl_1/answers {"question":"move_check","answer":"still_here"}',
      'POST /v1/address/claims/cl_1/disputes {"explanation":"bill_is_mine"}',
      'POST /v1/address/claims/cl_1/recapture {"country":"NG"}',
      'GET /v1/address/claims/cl_1/profiles/NG ',
      'GET /v1/address/claims/cl_1/regions?country=NG&parent=NG-LA ',
    ]);
  });
});

describe('the claim routes added for Phases 3 to 5', () => {
  it('reads purpose and requested from the exchange', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ token: ADT, token_type: 'address', claim_id: 'cl_1', purpose: 'evidence_request', requested: { kind: 'document', request_id: 'r1', state: 'open', due_at: null, dispute_id: null } })));
    const t = await createAddressTokenClient({ fetcher: fetcher as unknown as typeof fetch }).exchange('xc', 'web_0123456789');
    expect(t).toMatchObject({ purpose: 'evidence_request', requested: { kind: 'document', state: 'open' } });
  });
  it('sends a document as multipart with the original bytes and the consent parts, and the other new calls', async () => {
    const fetcher = vi.fn(async (url: string) => (url.endsWith('/answers') ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ status: 'received' }), { status: 201 })));
    const c = createAddressTokenClient({ apiBaseUrl: 'https://api.example', fetcher: fetcher as unknown as typeof fetch });
    const t = { token: ADT, tokenType: 'address', expiresAt: null, windowId: null, claimId: 'cl_1' };
    const pdf = new Blob(['%PDF-1.7 bill'], { type: 'application/pdf' });
    await c.uploadDocument(t, { file: pdf, fileName: 'bill.pdf', captureMethod: 'upload', holderRelation: 'landlord', consent: { textVersion: 'web-document-1', locale: 'en', screenId: 'web/address/document' } });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example/v1/address/claims/cl_1/documents');
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${ADT}`);
    // The browser sets the multipart boundary itself.
    expect(headers).not.toHaveProperty('content-type');
    const fd = init.body as FormData;
    const read = (b: Blob) => new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsText(b); });
    expect(await read(fd.get('file') as Blob)).toBe('%PDF-1.7 bill');
    expect((fd.get('file') as Blob).type).toBe('application/pdf');
    expect(Object.fromEntries([...fd.entries()].filter(([k]) => k !== 'file'))).toEqual({
      captureMethod: 'upload', holder_relation: 'landlord', consent_purpose: 'address.document', consent_text_version: 'web-document-1', consent_locale: 'en', consent_screen_id: 'web/address/document',
    });
    await c.answerBillHome(t, 'both_mine');
    expect(JSON.parse((fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ question: 'bill_home', answer: 'both_mine' });
    await c.changeVisit(t, 'v_1', { days: ['2026-12-07'], band: 'morning' });
    await c.cancelVisit(t, 'v_1');
    expect(fetcher.mock.calls.slice(2).map((x) => (x as unknown as [string])[0])).toEqual([
      'https://api.example/v1/address/claims/cl_1/visits/v_1/availability',
      'https://api.example/v1/address/claims/cl_1/visits/v_1/cancel',
    ]);
    expect(JSON.parse((fetcher.mock.calls[2] as unknown as [string, RequestInit])[1].body as string)).toEqual({ availability: { days: ['2026-12-07'], band: 'morning' } });
  });
  it('books a visit with the Idempotency-Key header and reads the current visit', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ visit_id: 'v_1', status: 'requested', can_change: true }), { status: 201 }));
    const c = createAddressTokenClient({ apiBaseUrl: 'https://api.example', fetcher: fetcher as unknown as typeof fetch });
    const t = { token: ADT, tokenType: 'address', expiresAt: null, windowId: null, claimId: 'cl_1' };
    const body = { availability: { days: ['2026-12-07'], band: 'morning' }, consent: { purpose: 'address.agent_visit' as const, text_version: 'visit_consent_v1', locale: 'en', screen_id: 'visit.availability' } };
    await c.bookVisit(t, body, 'visit_k1');
    await c.currentVisit(t);
    const [u0, i0] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(u0).toBe('https://api.example/v1/address/claims/cl_1/visits');
    expect((i0.headers as Record<string, string>)['idempotency-key']).toBe('visit_k1');
    expect(JSON.parse(i0.body as string)).toEqual(body);
    const [u1, i1] = fetcher.mock.calls[1] as unknown as [string, RequestInit];
    expect(u1).toBe('https://api.example/v1/address/claims/cl_1/visits/current');
    expect(i1.method).toBe('GET');
  });
  it('accepts JPEG, PNG and PDF only', () => {
    expect(claimDocumentType({ type: 'application/pdf' })).toBe('application/pdf');
    expect(claimDocumentType({ type: '', name: 'Scan.PNG' })).toBe('image/png');
    expect(claimDocumentType({ type: 'image/heic', name: 'x.heic' })).toBeNull();
  });
});

describe('claim links in the browser', () => {
  let host: HTMLDivElement;
  let root: Root;
  let calls: { url: string; auth?: string; body: Record<string, unknown> | null }[];
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); calls = []; });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const click = (label: string) => act(async () => {
    const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.startsWith(label));
    if (!b) throw new Error(`no button ${label}: ${host.textContent}`);
    b.click();
  });

  function serve(path: string, over: Record<string, Response> = {}) {
    window.history.replaceState(null, '', path);
    vi.stubGlobal('navigator', { ...navigator, geolocation: undefined, permissions: undefined });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: url.replace('https://api.example', ''), auth: (init.headers as Record<string, string>).authorization, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
      for (const [k, r] of Object.entries(over)) if (url.includes(k)) return r;
      if (url.endsWith('/tokens/exchange')) return new Response(JSON.stringify({ token: ADT, token_type: 'address', claim_id: 'cl_1', operator_name: 'Kolomoni' }), { status: 200 });
      if (url.endsWith('/claims/cl_1/windows') || url.endsWith('/claims/cl_1/check-ins')) return new Response(JSON.stringify({ window_id: 'w_9', observation_token: OBS, route: 'check_in' }), { status: 200 });
      if (url.endsWith('/check-ins/init-session')) return new Response(JSON.stringify({ session_id: 'sess_1', session_token: 'st', nonce: 'n', policy: {}, upload: {}, geometric_coherence: null }), { status: 200 });
      if (url.endsWith('/windows/w_9/check-ins')) return new Response(JSON.stringify({ result: 'counted', message_key: 'check_in.counted' }), { status: 200 });
      if (url.endsWith('/consents') || url.endsWith('/answers')) return new Response(null, { status: 204 });
      return new Response('{}', { status: 404 });
    }));
  }

  const checkIn = async () => {
    await click('Start check-in');
    await flush();
    await click('Continue to selfie');
    await flush();
    await click('engine sess_1');
    await flush();
  };

  it('a monitoring refresh opens the refresh window and checks in on it with that window\'s token', async () => {
    serve('/p?n=nt_1&a=check_in&c=cl_1&code=xc_1');
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/reviewed by a person/);
    await checkIn();
    expect(calls.map((c) => c.url)).toEqual([
      '/v1/address/tokens/exchange',
      '/v1/address/claims/cl_1/windows',
      '/v1/address/windows/w_9/consents',
      '/v1/address/windows/w_9/check-ins/init-session',
      '/v1/address/windows/w_9/check-ins',
    ]);
    expect(calls[1].auth).toBe(`Bearer ${ADT}`);
    for (const c of calls.slice(2)) expect(c.auth).toBe(`Bearer ${OBS}`);
    expect(host.textContent).toMatch(/Check-in received/);
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'check_in.counted' });
  });

  it('a reviewer\'s request named by the host as a check-in opens the claim\'s check-in window', async () => {
    serve('/p?n=nt_2&a=requested_step&c=cl_1&code=xc_2');
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', step: 'check_in' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await checkIn();
    expect(calls[1].url).toBe('/v1/address/claims/cl_1/check-ins');
    expect(calls.at(-1)!.url).toBe('/v1/address/windows/w_9/check-ins');
  });

  it('without the host\'s word the person picks the step, and a dispute update can be disputed again', async () => {
    serve('/p?n=nt_3&a=open_result&c=cl_1&code=xc_3', {
      '/claims/cl_1/disputes': new Response(JSON.stringify({ error: 'x', code: 'dispute_open' }), { status: 409 }),
    });
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/What were you asked to do/);
    expect(calls.length).toBe(1);
    await click('This is wrong');
    await act(async () => { [...host.querySelectorAll('label')].find((l) => l.textContent?.includes('That bill is mine'))!.querySelector('input')!.click(); });
    await click('Send');
    await flush();
    expect(calls.at(-1)).toMatchObject({ url: '/v1/address/claims/cl_1/disputes', auth: `Bearer ${ADT}`, body: { explanation: 'bill_is_mine' } });
    expect(host.textContent).toMatch(/We're already looking at this\./);
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'dispute.already_open', kind: 'dispute' });
  });

  it('"Yes, still here" posts the answer and is done', async () => {
    serve('/p?n=nt_4&a=still_here&c=cl_1&code=xc_4');
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(calls[1]).toMatchObject({ url: '/v1/address/claims/cl_1/answers', body: { question: 'move_check', answer: 'still_here' } });
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'move_check.recorded', kind: 'answer' });
  });

  const pick = async (labelStart: string, value: string) => {
    const label = [...host.querySelectorAll('label')].find((l) => l.textContent?.startsWith(labelStart))!;
    const forId = label.getAttribute('for');
    const el = (forId ? document.getElementById(forId) : label.querySelector('input,select,textarea')) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
    await flush();
  };
  const reference = () => ({
    '/claims/cl_1/profiles/NG': new Response(JSON.stringify({ country: 'NG', profile: NG })),
    '/claims/cl_1/regions?country=NG&parent=NG-LA': new Response(JSON.stringify({ country: 'NG', version: 'v1', regions: [{ id: 'NG-LA:ikeja', name: 'Ikeja', level: 2, parent: 'NG-LA', has_children: false }] })),
    '/claims/cl_1/regions?country=NG': new Response(JSON.stringify({ country: 'NG', version: 'v1', regions: [{ id: 'NG-LA', name: 'Lagos', level: 1, parent: null, has_children: true }] })),
  });
  async function enterAddress() {
    await act(async () => { [...host.querySelectorAll('label')].find((l) => l.textContent === 'Where I live')!.querySelector('input')!.click(); });
    await pick('Country', 'NG');
    await pick('State', 'NG-LA');
    await pick('LGA', 'NG-LA:ikeja');
    await pick('Street', 'Allen Avenue');
    await pick('How would someone find you?', 'Blue gate opposite the filling station');
    await click('Review address');
    await click('Submit address');
    await flush();
  }

  it('"I\'ve moved" posts the answer, takes the new address on the address capture screen, sends it to recapture and checks in on the new window', async () => {
    serve('/p?n=nt_5&a=moved&c=cl_1&code=xc_5', {
      ...reference(),
      '/claims/cl_1/recapture': new Response(JSON.stringify({
        claim_id: 'cl_2', previous_claim_id: 'cl_1', source: 'monitoring', status: 'open', replayed: false,
        capture: { result: 'saved', reasons: [] }, address_token: { token: 'adt_new' },
        next: { kind: 'check_in', reason: null, setup: { window_id: 'w_9', observation_token: OBS } },
      }), { status: 201 }),
    });
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(calls[1]).toMatchObject({ url: '/v1/address/claims/cl_1/answers', body: { answer: 'moved' } });
    await enterAddress();
    const sent = calls.find((c) => c.url.endsWith('/recapture'))!;
    expect(sent.auth).toBe(`Bearer ${ADT}`);
    expect(sent.body).toMatchObject({ country: 'NG', region_ids: ['NG-LA', 'NG-LA:ikeja'], place_type: 'home', entry_mode: 'typed', street: 'Allen Avenue' });
    expect(sent.body).not.toHaveProperty('here_now');
    // 20.1: the address.claim grant from the confirm screen goes with it.
    expect(sent.body!.consent).toMatchObject({ purpose: 'address.claim', text_version: 'web-address-1', screen_id: 'web/address/confirm' });
    expect(typeof (sent.body!.consent as { locale: string }).locale).toBe('string');
    // The reference reads went with the address token too.
    const reads = calls.filter((x) => x.url.includes('/profiles/') || x.url.includes('/regions?'));
    expect(reads.length).toBeGreaterThan(0);
    for (const c of reads) { expect(c.url).toMatch(/^\/v1\/address\/claims\/cl_1\//); expect(c.auth).toBe(`Bearer ${ADT}`); }
    // next: check_in, on the window the recapture opened, with its token.
    await checkIn();
    expect(calls.at(-1)).toMatchObject({ url: '/v1/address/windows/w_9/check-ins', auth: `Bearer ${OBS}` });
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'check_in.counted' });
  });

  it('ends with the saved message when nothing more is asked now (next: done)', async () => {
    serve('/p?n=nt_6&a=requested_step&c=cl_1&code=xc_6', {
      ...reference(),
      '/claims/cl_1/recapture': new Response(JSON.stringify({ claim_id: 'cl_2', capture: { result: 'review' }, next: { kind: 'done', reason: 'residency_off', setup: null } }), { status: 201 }),
    });
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', step: 'recapture' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    await enterAddress();
    expect(host.textContent).toMatch(/Your address was sent/);
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'recapture.saved', kind: 'recapture' });
  });

  it('says so when the claim was not asked to be re-entered', async () => {
    serve('/p?n=nt_7&a=requested_step&c=cl_1&code=xc_7', {
      ...reference(),
      '/claims/cl_1/recapture': new Response(JSON.stringify({ error: 'x', code: 'recapture_not_requested' }), { status: 409 }),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', step: 'recapture' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await enterAddress();
    expect(host.textContent).toMatch(/This is not what was asked for/);
  });

  it('puts a field the recapture refused back on the address screen', async () => {
    serve('/p?n=nt_8&a=requested_step&c=cl_1&code=xc_8', {
      ...reference(),
      '/claims/cl_1/recapture': new Response(JSON.stringify({ error: 'x', code: 'invalid_input', details: { errors: [{ field_key: 'street', message: 'Check the street' }] } }), { status: 422 }),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', step: 'recapture' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await enterAddress();
    expect(host.textContent).toMatch(/Check the street/);
  });

  const exchangeWith = (requested: Record<string, unknown> | null) => ({
    '/tokens/exchange': new Response(JSON.stringify({ token: ADT, token_type: 'address', claim_id: 'cl_1', operator_name: 'Kolomoni', purpose: 'evidence_request', requested })),
  });

  it('a request for a check-in goes straight to the claim\'s check-in window', async () => {
    serve('/p?n=nt_9&a=requested_step&c=cl_1&code=xc_9', exchangeWith({ kind: 'check_in', request_id: 'r1', state: 'open' }));
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).not.toMatch(/What were you asked to do/);
    expect(calls[1].url).toBe('/v1/address/claims/cl_1/check-ins');
  });

  it('takes the kind from k= when the exchange does not say', async () => {
    serve('/p?n=nt_9&a=requested_step&c=cl_1&code=xc_9&k=which_is_right&r=r1');
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(window.location.href).not.toContain('xc_9');
    expect(host.textContent).toMatch(/Which is right/);
    await click('Both are mine');
    await flush();
    expect(calls.at(-1)).toMatchObject({ url: '/v1/address/claims/cl_1/answers', body: { question: 'bill_home', answer: 'both_mine' } });
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'bill_home.recorded', kind: 'answer' });
  });

  it('a request for a document uploads the picked file as it is', async () => {
    serve('/p?n=nt_10&a=requested_step&c=cl_1&code=xc_10', {
      ...exchangeWith({ kind: 'document', request_id: 'r1', state: 'open' }),
      '/claims/cl_1/documents': new Response(JSON.stringify({ document_id: 'd1', status: 'received', request_id: 'r1', charged: true }), { status: 201 }),
    });
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(host.querySelector('h1')?.textContent).toBe('Send a proof of address');
    const input = host.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { value: [new File(['%PDF-1.7'], 'bill.pdf', { type: 'application/pdf' })] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await flush();
    expect(calls.at(-1)!.url).toBe('/v1/address/claims/cl_1/documents');
    expect(calls.at(-1)!.auth).toBe(`Bearer ${ADT}`);
    expect(host.textContent).toMatch(/Document received/);
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'document.received', kind: 'answer' });
  });

  it('says nothing more is needed when the request is no longer open', async () => {
    serve('/p?n=nt_11&a=requested_step&c=cl_1&code=xc_11', exchangeWith({ kind: 'document', request_id: 'r1', state: 'fulfilled' }));
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/Nothing more is needed/);
    expect(calls.length).toBe(1);
  });

  const check = (text: string) => act(async () => {
    [...host.querySelectorAll('label')].find((x) => x.textContent?.includes(text))!.querySelector('input')!.click();
  });
  const bookingCalls = () => calls.filter((c) => c.url === '/v1/address/claims/cl_1/visits');

  it('an agent visit request shows the visit screens and books on the claim, consent and one key per answer', async () => {
    const keys: string[] = [];
    let n = 0;
    serve('/p?n=nt_12&a=requested_step&c=cl_1&code=xc_12', exchangeWith({ kind: 'agent_visit', request_id: 'r1', state: 'open', visit_id: null }));
    const realFetch = globalThis.fetch as unknown as (u: string, i: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/claims/cl_1/visits')) {
        keys.push((init.headers as Record<string, string>)['idempotency-key']);
        calls.push({ url: url.replace('https://api.example', ''), auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(init.body as string) });
        // The first try fails on the network; the retry of the same answer must reuse the key.
        if (n++ === 0) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ visit_id: 'v_1', status: 'awaiting_authorisation', can_change: true }), { status: 201 });
      }
      return realFetch(url, init);
    }));
    const onResult = vi.fn();
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(host.querySelector('h1')?.textContent).toMatch(/When are you usually at your/);
    await check('Morning');
    await act(async () => { (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); });
    await click('Continue');
    await click('Book the visit');
    await flush();
    // The network failed: the person is told, nothing booked.
    expect(bookingCalls()).toHaveLength(1);
    const first = bookingCalls()[0].body!;
    expect(first).toMatchObject({ availability: { band: 'morning' }, consent: { purpose: 'address.agent_visit', text_version: 'visit_consent_v1', screen_id: 'visit.availability' } });
    expect((first.availability as { days: string[] }).days).toHaveLength(1);
    expect(first).not.toHaveProperty('contact_phone');
    expect(bookingCalls()[0].auth).toBe(`Bearer ${ADT}`);
    expect(keys[0]).toMatch(/^visit_[0-9a-f]+$/);
    expect(host.textContent).toMatch(/did not go through/);
    // Back on the screen with the answer kept: the same answer again reuses the key.
    await click('Continue');
    await click('Book the visit');
    await flush();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(host.querySelector('h1')?.textContent).toBe('We are arranging your visit');
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ received: true, messageKey: 'agent_visit.booked', kind: 'answer' });
  });

  it('makes a new Idempotency-Key when the answer changes', async () => {
    const keys: string[] = [];
    serve('/p?n=nt_12&a=requested_step&c=cl_1&code=xc_12', exchangeWith({ kind: 'agent_visit', request_id: 'r1', state: 'open' }));
    const realFetch = globalThis.fetch as unknown as (u: string, i: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/claims/cl_1/visits')) { keys.push((init.headers as Record<string, string>)['idempotency-key']); throw new TypeError('Failed to fetch'); }
      return realFetch(url, init);
    }));
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await check('Morning');
    await act(async () => { (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); });
    await click('Continue');
    await click('Book the visit');
    await flush();
    await check('Evening');
    await click('Continue');
    await click('Book the visit');
    await flush();
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('asks for a phone number when the server holds none (400 contact_phone), keeping the times', async () => {
    serve('/p?n=nt_12&a=requested_step&c=cl_1&code=xc_12', {
      ...exchangeWith({ kind: 'agent_visit', request_id: 'r1', state: 'open' }),
      '/claims/cl_1/visits': new Response(JSON.stringify({ error: 'Give a phone number', code: 'invalid_request', field: 'contact_phone' }), { status: 400 }),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await check('Evening');
    await act(async () => { (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); });
    await click('Continue');
    await click('Book the visit');
    await flush();
    // 400 on contact_phone: the screen comes back asking for a number, with the times kept.
    const tel = host.querySelector('input[type="tel"]') as HTMLInputElement;
    expect(tel).not.toBeNull();
    expect((host.querySelector('input[type="radio"]:checked') as HTMLInputElement | null)?.value).toBe('evening');
    expect(host.textContent).toMatch(/phone number the agent can call/i);
  });

  it('says nothing more is needed on 409 visit_not_requested', async () => {
    serve('/p?n=nt_13&a=requested_step&c=cl_1&code=xc_13', {
      ...exchangeWith({ kind: 'agent_visit', request_id: 'r1', state: 'open' }),
      '/claims/cl_1/visits': new Response(JSON.stringify({ error: 'x', code: 'visit_not_requested' }), { status: 409 }),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await check('Afternoon');
    await act(async () => { (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); });
    await click('Continue');
    await click('Book the visit');
    await flush();
    expect(host.textContent).toMatch(/Nothing more is needed/);
  });

  it('opens the booked screen from the current visit when one exists, with change only when can_change', async () => {
    serve('/p?n=nt_14&a=requested_step&c=cl_1&code=xc_14', {
      ...exchangeWith({ kind: 'agent_visit', request_id: 'r1', state: 'open', visit_id: 'v_1', visit_status: 'requested' }),
      '/claims/cl_1/visits/current': new Response(JSON.stringify({ visit_id: 'v_1', status: 'requested', availability: { days: ['2026-12-07'], band: 'morning' }, can_change: false })),
      '/claims/cl_1/visits/v_1/cancel': new Response(JSON.stringify({ visit_id: 'v_1', status: 'cancelled' })),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(calls[1]).toMatchObject({ url: '/v1/address/claims/cl_1/visits/current', auth: `Bearer ${ADT}` });
    expect(host.querySelector('h1')?.textContent).toBe('Your visit is booked');
    expect(host.textContent).not.toMatch(/Change the times/);
    await click('Cancel the visit');
    await click('Yes, cancel the visit');
    await flush();
    expect(calls.some((c) => c.url === '/v1/address/claims/cl_1/visits/v_1/cancel')).toBe(true);
  });

  it('a visit prompt with v= opens the booked screen, and offers change when can_change', async () => {
    serve('/p?n=nt_15&a=view_details&c=cl_1&v=v_1&code=xc_15', {
      ...exchangeWith(null),
      '/claims/cl_1/visits/current': new Response(JSON.stringify({ visit_id: 'v_1', status: 'awaiting_authorisation', can_change: true })),
      '/claims/cl_1/visits/v_1/availability': new Response(JSON.stringify({ visit_id: 'v_1', status: 'awaiting_authorisation' })),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.querySelector('h1')?.textContent).toBe('We are arranging your visit');
    await click('Change the times');
    await act(async () => { (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); });
    await check('Morning');
    await click('Save the new times');
    await flush();
    expect(calls.at(-1)).toMatchObject({ url: '/v1/address/claims/cl_1/visits/v_1/availability', body: { availability: { band: 'morning' } } });
    expect(host.textContent).toMatch(/Your times were changed/);
  });

  it('a visit already done or none at all says nothing more is needed', async () => {
    serve('/p?n=nt_16&a=view_details&c=cl_1&v=v_1&code=xc_16', {
      ...exchangeWith(null),
      '/claims/cl_1/visits/current': new Response(JSON.stringify({ error: 'x', code: 'not_found' }), { status: 404 }),
    });
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/Nothing more is needed/);
  });
});
