// @vitest-environment jsdom
/**
 * The address screens: region pickers fed by the run's reference routes, the
 * sanity nudges that advise and never block, the consent grant before the
 * submit (PR-3), the payload, the draft that survives a rejected field, and
 * the runner's routing of the kind.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddressSurface, type AddressApi } from '../AddressSurface';
import { FlowRunner } from '../../flows/FlowRunner';
import type { AddressDraft } from '../address';
import type { FlowRunView, PendingAction } from '../../flows/types';
import { NG } from './address-fixtures';
import { registerAddress } from '../index';

// The address kinds render only with the address entry registered.
registerAddress();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type AddressAction = Extract<PendingAction, { kind: 'capture'; capture: 'address' }>;
const ACTION: AddressAction = {
  kind: 'capture', capture: 'address', toolId: 'address_capture',
  addressConfig: { place_type: 'ask', countries: ['NG'], entry_modes: ['map', 'typed'], here_now: 'offer' },
};

const STATES = [{ id: 'NG-LA', name: 'Lagos', level: 1, parent: null, has_children: true }, { id: 'NG-OY', name: 'Oyo', level: 1, parent: null, has_children: true }];
const LGAS = [{ id: 'NG-LA:ikeja', name: 'Ikeja', level: 2, parent: 'NG-LA', has_children: false }, { id: 'NG-LA:eti-osa', name: 'Eti-Osa', level: 2, parent: 'NG-LA', has_children: false }];

function fakeApi(): AddressApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    profile: vi.fn(async (c: string) => { calls.push(`profile ${c}`); return { country: c, profile: NG }; }),
    regions: vi.fn(async ({ country, parent, q }: { country: string; parent?: string | null; q?: string | null }) => {
      calls.push(`regions ${country} ${parent ?? '-'} ${q ?? '-'}`);
      if (q) return { country, version: 'v1', regions: q.toLowerCase() === 'eko' ? [STATES[0]] : [] };
      return { country, version: 'v1', regions: parent ? LGAS.filter((l) => l.parent === parent) : STATES };
    }),
    recordConsent: vi.fn(async (b) => { calls.push(`consent ${b.purpose} ${b.action} ${b.screen_id}`); }),
    collected: vi.fn(async () => []),
  };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
const click = (label: string) => act(async () => { button(label).click(); });
const byLabel = (text: string) => {
  const label = [...host.querySelectorAll('label')].find((l) => l.textContent?.startsWith(text));
  const forId = label?.getAttribute('for');
  return (forId ? document.getElementById(forId) : label?.querySelector('input,select,textarea')) as HTMLInputElement;
};
function setValue(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  return act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
const radio = (text: string) => act(async () => {
  [...host.querySelectorAll('label')].find((l) => l.textContent === text)!.querySelector('input')!.click();
});

async function mount(over: Partial<Parameters<typeof AddressSurface>[0]> = {}) {
  const api = fakeApi();
  const onSubmit = vi.fn();
  const onDraft = vi.fn();
  await act(async () => {
    root.render(<AddressSurface action={ACTION} color="#123456" busy={false} serverErrors={{}} onSubmit={onSubmit} onDraft={onDraft} api={api} {...over} />);
  });
  await flush();
  return { api, onSubmit, onDraft };
}

async function fillValid() {
  await radio('Where I live');
  await setValue(byLabel('State') as unknown as HTMLSelectElement, 'NG-LA');
  await flush();
  await setValue(byLabel('LGA') as unknown as HTMLSelectElement, 'NG-LA:ikeja');
  await setValue(byLabel('Street'), 'Allen Avenue');
  await setValue(byLabel('How would someone find you?'), 'Blue gate opposite the filling station');
}

describe('address screens', () => {
  it('loads the profile and the first level, then the second under the pick', async () => {
    const { api } = await mount();
    expect(api.calls).toEqual(['profile NG', 'regions NG - -']);
    const lga = byLabel('LGA') as unknown as HTMLSelectElement;
    expect(lga.disabled).toBe(true);
    await setValue(byLabel('State') as unknown as HTMLSelectElement, 'NG-LA');
    await flush();
    expect(api.calls).toContain('regions NG NG-LA -');
    expect([...(byLabel('LGA') as unknown as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['LGA…', 'Ikeja', 'Eti-Osa']);
  });

  it('offers Try again when the country\'s list fails to load, and loads it again', async () => {
    const api = fakeApi();
    let fails = 1;
    const real = api.profile;
    api.profile = vi.fn(async (c: string) => { if (fails-- > 0) throw new Error('503'); return real(c); });
    await act(async () => { root.render(<AddressSurface action={ACTION} color="#123456" busy={false} serverErrors={{}} onSubmit={() => {}} api={api} />); });
    await flush();
    expect(host.textContent).toMatch(/could not be loaded/);
    expect(byLabel('State')).toBeUndefined();
    await click('Try again');
    await flush();
    expect(api.profile).toHaveBeenCalledTimes(2);
    expect(byLabel('State')).toBeDefined();
    expect(host.textContent).not.toMatch(/could not be loaded/);
  });

  it('shows the server\'s region error even when no picker is shown', async () => {
    const api = fakeApi();
    api.profile = vi.fn(async () => { throw new Error('503'); });
    await act(async () => { root.render(<AddressSurface action={ACTION} color="#123456" busy={false} serverErrors={{ region_ids: 'Pick your region from the list.' }} onSubmit={() => {}} api={api} />); });
    await flush();
    expect([...host.querySelectorAll('[role="alert"]')].map((e) => e.textContent)).toContain('Pick your region from the list.');
  });

  it('narrows a list by name, and asks the server (aliases) when nothing matches', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { api } = await mount();
    const search = host.querySelector('input[type="search"]') as HTMLInputElement;
    await setValue(search, 'oy');
    expect([...(byLabel('State') as unknown as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['State…', 'Oyo']);
    await setValue(search, 'eko');
    await act(async () => { vi.advanceTimersByTime(350); });
    await flush();
    expect(api.calls).toContain('regions NG - eko');
    expect([...(byLabel('State') as unknown as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(['State…', 'Lagos']);
  });

  it('nudges under a field, tied to it, and never blocks', async () => {
    const { onSubmit } = await mount();
    await fillValid();
    await setValue(byLabel('Street'), 'nil');
    const street = byLabel('Street');
    const nudgeId = street.getAttribute('aria-describedby')!;
    expect(document.getElementById(nudgeId)?.textContent).toMatch(/placeholder/);
    expect(street.getAttribute('aria-invalid')).toBeNull();
    await click('Review address');
    await click('Submit address');
    await flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0].street).toBe('nil');
  });

  it('holds the review on a missing required field and focuses it', async () => {
    await mount();
    await click('Review address');
    expect(host.querySelector('h1')?.textContent).toBe('Your address');
    const focused = document.activeElement as HTMLElement;
    expect(focused.getAttribute('aria-invalid')).toBe('true');
  });

  it('records the address.claim consent on the confirm screen before it submits (PR-1, PR-3)', async () => {
    const { api, onSubmit, onDraft } = await mount();
    await fillValid();
    await click('Review address');
    expect(host.querySelector('h1')?.textContent).toBe('Check your address');
    expect(document.activeElement).toBe(host.querySelector('h1'));
    expect(api.recordConsent).not.toHaveBeenCalled();
    await click('Submit address');
    await flush();
    expect(api.calls.filter((c) => c.startsWith('consent'))).toEqual(['consent address.claim granted web/address/confirm']);
    const order = (api.recordConsent as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(order).toBeLessThan(onSubmit.mock.invocationCallOrder[0]);
    expect(onDraft).toHaveBeenCalled();
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      country: 'NG', region_ids: ['NG-LA', 'NG-LA:ikeja'], place_type: 'home', entry_mode: 'typed', street: 'Allen Avenue',
    });
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('here_now');
  });

  it('still submits when the consent cannot be recorded', async () => {
    const api = fakeApi();
    (api.recordConsent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('down'));
    const { onSubmit } = await mount({ api });
    await fillValid();
    await click('Review address');
    await click('Submit address');
    await flush();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('asks "Are you there now?" defaulting to no, and a yes hands over to the location step', async () => {
    const { onSubmit } = await mount();
    await fillValid();
    const no = [...host.querySelectorAll('label')].find((l) => l.textContent === 'No')!.querySelector('input')!;
    expect(no.checked).toBe(true);
    await radio('Yes, I am there now');
    await click('Review address');
    expect(host.textContent).toMatch(/read your location once/);
    await click('Submit address');
    await flush();
    expect(onSubmit.mock.calls[0][0].here_now).toBe(true);
  });

  it('asks for the hours of a shop', async () => {
    await mount();
    await radio('Where I trade');
    expect(host.textContent).toMatch(/Opening hours/);
    await radio('Where I live');
    expect(host.textContent).not.toMatch(/Opening hours/);
  });

  it('restores the draft and shows the field the server rejected', async () => {
    const draft: AddressDraft = {
      country: 'NG', placeType: 'home', regionIds: ['NG-LA', 'NG-LA:ikeja'], regionNames: ['Lagos', 'Ikeja'],
      fields: { street: 'Allen Avenue', directions: 'Blue gate opposite the filling station' },
      hours: (await import('../address')).emptyHours(), hereNow: false,
    };
    await mount({ draft, serverErrors: { region_ids: 'Pick your region from the list.' } });
    expect(byLabel('Street').value).toBe('Allen Avenue');
    const lga = byLabel('LGA') as unknown as HTMLSelectElement;
    expect(lga.value).toBe('NG-LA:ikeja');
    expect(lga.getAttribute('aria-invalid')).toBe('true');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Pick your region from the list.');
  });

  it('says so, and does not offer a form it cannot submit, when the step offers map search alone', async () => {
    const onUnsupported = vi.fn();
    await mount({ action: { ...ACTION, addressConfig: { entry_modes: ['map'] } }, onUnsupported });
    expect(host.textContent).toMatch(/map search/);
    expect(host.querySelector('form')).toBeNull();
  });
});

describe('the runner routes the address kind', () => {
  it('renders the address screens for an address action and calls the run-scoped routes', async () => {
    const view: FlowRunView = {
      flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'sandbox', pendingAction: ACTION },
      definitionSteps: [], stepRuns: [], branding: null,
    };
    const urls: string[] = [];
    const fetcher = vi.fn(async (url: string) => {
      urls.push(url);
      if (url.includes('/address/profiles/')) return new Response(JSON.stringify({ country: 'NG', profile: NG }), { status: 200 });
      if (url.includes('/address/regions')) return new Response(JSON.stringify({ country: 'NG', version: 'v1', regions: STATES }), { status: 200 });
      return new Response(JSON.stringify(view), { status: 200 });
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      await act(async () => {
        root.render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok', apiBaseUrl: 'https://api.example' }} onResult={() => {}} onError={() => {}} />);
      });
      await flush();
      await flush();
      expect(host.querySelector('h1')?.textContent).toBe('Your address');
      expect(urls).toContain('https://api.example/v1/sdk/flow-runs/fr_1/address/profiles/NG');
      expect(urls).toContain('https://api.example/v1/sdk/flow-runs/fr_1/address/regions?country=NG');
      // The token never goes in a URL in SDK mode.
      expect(urls.some((u) => u.includes('tok'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
