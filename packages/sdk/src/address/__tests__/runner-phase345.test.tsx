// @vitest-environment jsdom
/**
 * The runner end to end for Human at Address Phases 3 to 5 on the web: a
 * `visit` step records the consent on the run's route before the advance,
 * the server's waiting screen becomes the booked screen while the run waits
 * on the visit, and "This is wrong" on the end screen of a run whose address
 * step went to review sends the dispute on the run's token.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowRunner } from '../../flows/FlowRunner';
import { disputeClaimFor, disputeResultCopy, disputeResultFrom, explanationLabel, DISPUTE_EXPLANATIONS } from '../dispute';
import { createAddressRunClient } from '../address-client';
import { FlowError, type FlowRunView, type PendingAction } from '../../flows/types';
import { registerAddress } from '../index';

// The address kinds render only with the address entry registered.
registerAddress();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VISIT: PendingAction = {
  kind: 'capture', capture: 'visit', toolId: 'residency_agent_visit',
  visitConfig: {
    days: ['2026-12-07', '2026-12-08'], bands: ['morning', 'afternoon', 'evening'], choice: false, needs_phone: false,
    consent: { purpose: 'address.agent_visit', text_version: 'visit_consent_v1', screen_id: 'visit.availability' },
    expect: { working_days: 2, description: null },
  },
};
const WAITING: PendingAction = { kind: 'info', title: 'We are still checking your details', body: 'x', primary_cta: { label: 'Check again' } };

function view(over: Partial<FlowRunView['flowRun']>, stepRuns: Record<string, unknown>[] = []): FlowRunView {
  return {
    flowRun: { id: 'fr_1', state: 'stalled', outcome: null, cursorStepId: 'visit', environment: 'production', pendingAction: null, ...over },
    definitionSteps: [], stepRuns,
    branding: { display_name: 'Kolomoni', logo_url: null, primary_color: '#123456', redirect_url: null },
  };
}

describe('dispute helpers', () => {
  const run = (verdict: string, toolId = 'residency_digital', claim: unknown = 'cl_1') => ({ stepId: 's', toolId, verdict, signals: { address: { claim_id: claim } } });
  it('offers the dispute only when an address step went to review or was not accepted', () => {
    expect(disputeClaimFor(view({}, [run('review')]))).toBe('cl_1');
    expect(disputeClaimFor(view({}, [run('reject', 'proof_of_address', 'cl_2')]))).toBe('cl_2');
    expect(disputeClaimFor(view({}, [run('pass')]))).toBeNull();
    expect(disputeClaimFor(view({}, [run('review', 'face_liveness')]))).toBeNull();
    expect(disputeClaimFor(view({}, [run('review', 'residency_digital', null)]))).toBeNull();
    expect(disputeClaimFor(view({}, [run('review', 'address_capture', 'old'), run('reject', 'residency_digital', 'new')]))).toBe('new');
  });
  it('words the five explanations and the outcomes as the contract does', () => {
    expect(DISPUTE_EXPLANATIONS.map((e) => explanationLabel(e))).toEqual(['I do live there', 'That bill is mine', 'I was travelling', 'The address was typed wrong', 'Something else']);
    expect(disputeResultFrom({ requested_evidence: ['check_in'] })).toEqual({ kind: 'sent', nextStepByMessage: true });
    expect(disputeResultFrom({ requested_evidence: [] })).toEqual({ kind: 'sent', nextStepByMessage: false });
    expect(disputeResultFrom(null, new FlowError('unknown', 'x', 'dispute_open'))).toEqual({ kind: 'already_open' });
    expect(disputeResultFrom(null, new FlowError('unknown', 'x', 'dispute_limit_reached'))).toEqual({ kind: 'limit' });
    expect(disputeResultCopy({ kind: 'sent', nextStepByMessage: false }, null).title).toBe("We're looking at it again.");
    expect(disputeResultCopy({ kind: 'already_open' }, null).title).toBe("We're already looking at this.");
    expect(disputeResultCopy({ kind: 'limit' }, 'Kolomoni').title).toBe("You've asked us to look again 3 times. Contact Kolomoni for help.");
    expect(disputeResultCopy({ kind: 'limit' }, null, { dispute: { limit: 'Call {operator}' } }).title).toBe('Call the company that asked you to verify');
  });
  it('sends the run-token dispute on the run route, Bearer in SDK mode and ?t= in hosted mode', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ dispute_id: 'd1', status: 'open', requested_evidence: [] }), { status: 201 }));
    await createAddressRunClient({ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example', fetcher: fetcher as unknown as typeof fetch })
      .openDispute({ claim_id: 'cl_1', explanation: 'i_live_there', statement: 'Ten years' });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example/v1/sdk/flow-runs/fr_1/address/disputes');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual({ claim_id: 'cl_1', explanation: 'i_live_there', statement: 'Ten years' });
    await createAddressRunClient({ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example', mode: 'hosted', fetcher: fetcher as unknown as typeof fetch })
      .openDispute({ claim_id: 'cl_1', explanation: 'other' });
    expect((fetcher.mock.calls[1] as unknown as [string])[0]).toBe('https://api.example/v1/sdk/flow-runs/fr_1/address/disputes?t=tok');
  });
});

describe('the runner', () => {
  let host: HTMLDivElement;
  let root: Root;
  let calls: { url: string; method: string; body: unknown }[];
  beforeEach(() => {
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    calls = [];
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const click = (label: string) => act(async () => {
    const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.startsWith(label));
    if (!b) throw new Error(`no button ${label}: ${host.textContent}`);
    b.click();
  });
  const check = (text: string) => act(async () => {
    [...host.querySelectorAll('label')].find((x) => x.textContent?.includes(text))!.querySelector('input')!.click();
  });

  function serve(routes: { get: FlowRunView[]; advance?: FlowRunView[]; dispute?: Response }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body as string) : undefined });
      if (url.includes('/address/consents')) return new Response(null, { status: 204 });
      if (url.includes('/address/disputes')) return routes.dispute ?? new Response('{}', { status: 201 });
      if (url.includes('/address/visits/')) return new Response(JSON.stringify({ visit_id: 'v_1', status: 'cancelled' }), { status: 200 });
      if (url.includes('/advance')) return new Response(JSON.stringify(routes.advance!.shift()), { status: 200 });
      return new Response(JSON.stringify(routes.get.length > 1 ? routes.get.shift() : routes.get[0]), { status: 200 });
    }));
  }

  it('books a visit (consent first) and then shows the booked screen in place of the waiting screen', async () => {
    const booked = view({ pendingAction: WAITING }, [{ stepId: 'visit', toolId: 'residency_agent_visit', verdict: 'pending', signals: { address: { visit: { id: 'v_1', status: 'requested' } } } }]);
    serve({ get: [view({ pendingAction: VISIT })], advance: [booked, booked, booked] });
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={(e) => { throw e; }} />); });
    await flush();
    expect(calls[0].url).toContain('agent_visit_v1');
    await check('Monday');
    await check('Afternoon');
    await click('Continue');
    await click('Book the visit');
    await flush();
    const posts = calls.filter((c) => c.method === 'POST').map((c) => c.url.replace('https://api.example', ''));
    expect(posts).toEqual(['/v1/sdk/flow-runs/fr_1/address/consents', '/v1/sdk/flow-runs/fr_1/advance']);
    expect((calls.find((c) => c.url.endsWith('/advance'))!.body as { inputs: unknown }).inputs).toEqual({ visit_days: ['2026-12-07'], visit_band: 'afternoon' });
    expect(host.querySelector('h1')?.textContent).toBe('Your visit is booked');
    expect(host.textContent).not.toMatch(/still checking your details/);
    await click('Check again');
    await flush();
    expect(calls.filter((c) => c.url.endsWith('/advance')).length).toBe(2);
    // Change or cancel on the run's own route.
    await click('Cancel the visit');
    await click('Yes, cancel the visit');
    await flush();
    expect(calls.some((c) => c.url === 'https://api.example/v1/sdk/flow-runs/fr_1/address/visits/v_1/cancel' && c.method === 'POST')).toBe(true);
  });

  it('keeps the plain waiting screen for any other wait', async () => {
    serve({ get: [view({ pendingAction: WAITING, cursorStepId: 'join' })] });
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/still checking your details/);
  });

  it('offers "This is wrong" on the end screen and sends the dispute on the run token', async () => {
    const settled = view({ state: 'awaiting_review', pendingAction: { kind: 'await_review', stepId: 'res' }, cursorStepId: 'res' },
      [{ stepId: 'res', toolId: 'residency_digital', verdict: 'review', signals: { address: { claim_id: 'cl_9' } } }]);
    serve({ get: [settled], dispute: new Response(JSON.stringify({ dispute_id: 'd1', status: 'awaiting_customer', requested_evidence: ['check_in'] }), { status: 201 }) });
    const onResult = vi.fn();
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={onResult} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/Under review/);
    await click('This is wrong');
    expect(host.querySelector('h1')?.textContent).toBe('What is wrong?');
    // Nothing picked: told so, nothing sent.
    await click('Send');
    expect(host.textContent).toMatch(/Choose what is wrong/);
    expect(calls.some((c) => c.url.includes('/disputes'))).toBe(false);
    await check('I was travelling');
    await click('Send');
    await flush();
    const sent = calls.find((c) => c.url.includes('/disputes'))!;
    expect(sent.url).toBe('https://api.example/v1/sdk/flow-runs/fr_1/address/disputes');
    expect(sent.body).toEqual({ claim_id: 'cl_9', explanation: 'i_was_travelling' });
    expect(host.textContent).toMatch(/We're looking at it again\./);
    expect(host.textContent).toMatch(/send you a message with the next step/);
    await click('Done');
    expect(onResult).toHaveBeenCalledWith({ flowRunId: 'fr_1', state: 'awaiting_review', outcome: null });
  });

  it('says so when a dispute is already open or the limit is reached', async () => {
    const settled = view({ state: 'completed', outcome: 'REJECT', cursorStepId: null },
      [{ stepId: 'res', toolId: 'residency_digital', verdict: 'reject', signals: { address: { claim_id: 'cl_9' } } }]);
    serve({ get: [settled], dispute: new Response(JSON.stringify({ error: 'x', code: 'dispute_limit_reached' }), { status: 409 }) });
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    await click('This is wrong');
    await check('Something else');
    await click('Send');
    await flush();
    expect(host.textContent).toMatch(/look again 3 times\. Contact Kolomoni for help\./);
  });

  it('does not offer the dispute when no address step went to review', async () => {
    serve({ get: [view({ state: 'completed', outcome: 'APPROVE', cursorStepId: null }, [{ stepId: 'res', toolId: 'residency_digital', verdict: 'pass', signals: { address: { claim_id: 'cl_9' } } }])] });
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).not.toMatch(/This is wrong/);
  });

  it('uploads a proof of address PDF as the original bytes, not a JPEG', async () => {
    const doc: PendingAction = { kind: 'capture', capture: 'document', documentCategory: 'proof_of_address', documentTypes: ['Utility bill'], captureMethods: ['upload'] };
    const uploads: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes('/documents')) { uploads.push(JSON.parse(init.body as string)); return new Response(JSON.stringify({ document_id: 'doc_1', status: 'completed' })); }
      if (url.includes('/advance')) return new Response(JSON.stringify(view({ state: 'completed', outcome: 'APPROVE', cursorStepId: null })));
      return new Response(JSON.stringify(view({ pendingAction: doc, cursorStepId: 'poa' })));
    }));
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    const input = host.querySelector('input[type="file"]') as HTMLInputElement;
    const bytes = new TextEncoder().encode('%PDF-1.7 original');
    const file = new File([bytes], 'bill.pdf', { type: 'application/pdf' });
    Object.defineProperty(input, 'files', { value: [file] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ mimeType: 'application/pdf', documentType: 'proof_of_address', captureMethod: 'upload' });
    expect(atob(uploads[0].data as string)).toBe('%PDF-1.7 original');
  });

  it('shows the retake screen (what happened, why, what to do) before the camera when a document is asked again', async () => {
    const doc: PendingAction = {
      kind: 'capture', capture: 'document', documentCategory: 'proof_of_address', documentType: 'Bank statement', captureMethods: ['camera', 'upload'],
      retake: { reason: 'wrong_document', title: "That doesn't look like a bank statement", message: 'It looks like an electricity bill. Take a photo of your bank statement.', retriesLeft: 1 },
    };
    const gum = vi.fn(async () => { throw new Error('no camera in tests'); });
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: gum } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(view({ pendingAction: doc, cursorStepId: 'poa' })))));
    await act(async () => { root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    expect(host.textContent).toMatch(/That doesn't look like a bank statement/);
    expect(host.textContent).toMatch(/It looks like an electricity bill\./);
    expect(host.textContent).toMatch(/Take the photo again/);
    expect(host.textContent).toMatch(/Upload a file instead/);
    expect(gum).not.toHaveBeenCalled();
    await click('Take the photo again');
    expect(gum).toHaveBeenCalled();
  });
});
