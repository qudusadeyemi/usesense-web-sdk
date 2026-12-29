// @vitest-environment jsdom
/**
 * The agent visit kind (agent_visit_v1, Human at Address 12.2, AV-3, AV-21): the
 * availability and what-to-expect screens, the consent recorded before the
 * answer, "Another way", the rebooking screen, and the booked screen shown
 * while the run waits on the visit.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  nextWorkingDays, VISIT_CAPABILITY, anotherWayInputs, bandLabel, buildVisitInputs, dayLabel, normaliseVisitPhone, placeWordFor, readVisitConfig, validateVisitDraft, visitWaitFor,
} from '../visit';
import { VisitBookedSurface, VisitSurface } from '../VisitSurface';
import { addressCapabilities } from '../capabilities';
import { FlowError, type FlowRunView, type PendingAction, type VisitConfig } from '../../flows/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CFG: VisitConfig = {
  days: ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'],
  bands: ['morning', 'afternoon', 'evening'],
  choice: false,
  needs_phone: true,
  consent: { purpose: 'address.agent_visit', text_version: 'visit_consent_v1', screen_id: 'visit.availability' },
  expect: { working_days: 2, description: 'Blue gate opposite the mosque' },
};
const action = (c: Partial<VisitConfig> = {}): Extract<PendingAction, { capture: 'visit' }> =>
  ({ kind: 'capture', capture: 'visit', toolId: 'residency_agent_visit', visitConfig: { ...CFG, ...c } });

function view(stepRuns: Record<string, unknown>[], cursor = 'visit'): FlowRunView {
  return {
    flowRun: { id: 'fr_1', state: 'stalled', outcome: null, cursorStepId: cursor, environment: 'production', pendingAction: null },
    definitionSteps: [], stepRuns, branding: null,
  };
}

describe('visit helpers', () => {
  it('announces agent_visit_v1 on every page: the screens need no camera', () => {
    expect(VISIT_CAPABILITY).toBe('agent_visit_v1');
    expect(addressCapabilities({ hasGetUserMedia: false })).toContain('agent_visit_v1');
    expect(addressCapabilities({ hasGetUserMedia: true })).toContain('agent_visit_v1');
    // Not visit_v1: that is the Phase 2 visit-monitoring capability.
    expect(addressCapabilities({ hasGetUserMedia: true })).not.toContain('visit_v1');
    // Never a background kind on the web.
    expect(addressCapabilities({ hasGetUserMedia: true }).some((c) => /observation|door_scan|radio|activity/.test(c))).toBe(false);
  });

  it('reads the config with the contract defaults', () => {
    const c = readVisitConfig({ days: ['2026-12-07', 'bad'], bands: ['morning', 'night' as never] });
    expect(c.days).toEqual(['2026-12-07']);
    expect(c.bands).toEqual(['morning']);
    expect(c.consent).toEqual({ textVersion: 'visit_consent_v1', screenId: 'visit.availability' });
    expect(c.workingDays).toBe(2);
    expect(c.choice).toBe(false);
    expect(readVisitConfig(undefined).bands).toEqual(['morning', 'afternoon', 'evening']);
  });

  it('names days and bands in plain words', () => {
    expect(dayLabel('2026-12-07', 'en-GB')).toMatch(/Monday/);
    expect(bandLabel('afternoon')).toBe('Afternoon, 12 to 4');
    expect(bandLabel('evening', { bandEvening: 'Late' })).toBe('Late');
  });

  it('checks the phone as the server does', () => {
    expect(normaliseVisitPhone('+234 (803) 123-4567')).toBe('+2348031234567');
    expect(normaliseVisitPhone('12')).toBeNull();
    const cfg = readVisitConfig(CFG);
    expect(validateVisitDraft({ days: [], band: '', phone: 'x', directions: '' }, cfg)).toEqual({
      visit_days: expect.any(String), visit_band: expect.any(String), visit_phone: expect.any(String),
    });
    expect(validateVisitDraft({ days: ['2026-12-07'], band: 'morning', phone: '', directions: '' }, readVisitConfig({ ...CFG, needs_phone: false }))).toEqual({});
  });

  it('builds the answer: offered days in order, the normalised phone, directions, and the consent tick only when the route failed', () => {
    const cfg = readVisitConfig({ ...CFG, choice: true });
    const d = { days: ['2026-12-09', '2026-12-07'], band: 'evening' as const, phone: '0803 123 4567', directions: ' Blue gate ' };
    expect(buildVisitInputs(d, cfg, true)).toEqual({
      visit_days: ['2026-12-07', '2026-12-09'], visit_band: 'evening', visit_choice: 'visit', visit_phone: '08031234567', visit_directions: 'Blue gate',
    });
    expect(buildVisitInputs(d, cfg, false).visit_consent).toBe(true);
    expect(anotherWayInputs()).toEqual({ visit_choice: 'other' });
  });

  it('knows when the run waits on a booked visit, and on an approval', () => {
    const run = (status: string, verdict = 'pending', toolId = 'residency_agent_visit') => ({ stepId: 'visit', toolId, verdict, signals: { visit: { status } } });
    expect(visitWaitFor(view([run('requested')]))).toEqual({ status: 'requested', visitId: null, awaitingApproval: false });
    expect(visitWaitFor(view([{ stepId: 'visit', toolId: 'residency_agent_visit', verdict: 'pending', signals: { address: { visit: { id: 'v_1', status: 'requested' } } } }]))?.visitId).toBe('v_1');
    expect(visitWaitFor(view([run('awaiting_authorisation')]))?.awaitingApproval).toBe(true);
    expect(visitWaitFor(view([{ stepId: 'visit', toolId: 'residency_agent_visit', verdict: 'pending', signals: { address: { visit: { status: 'accepted' } } } }]))?.status).toBe('accepted');
    expect(visitWaitFor(view([run('completed')]))).toBeNull();
    expect(visitWaitFor(view([run('requested', 'review')]))).toBeNull();
    expect(visitWaitFor(view([run('requested', 'pending', 'residency_digital')]))).toBeNull();
    expect(visitWaitFor(view([run('requested')], 'other'))).toBeNull();
    expect(visitWaitFor(view([{ stepId: 'visit', toolId: 'residency_agent_visit', verdict: 'pending', signals: {} }]))).toBeNull();
  });

  it('reads the kind of place from the address step', () => {
    expect(placeWordFor(view([{ stepId: 'address', signals: { address: { place_type: 'shop' } } }]))).toBe('shop');
    expect(placeWordFor(view([]))).toBeNull();
  });
});

describe('visit screens', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const click = (label: string) => act(async () => {
    const b = [...host.querySelectorAll('button')].find((x) => x.textContent?.startsWith(label));
    if (!b) throw new Error(`no button ${label}: ${host.textContent}`);
    b.click();
  });
  const check = (text: string) => act(async () => {
    const l = [...host.querySelectorAll('label')].find((x) => x.textContent?.includes(text))!;
    l.querySelector('input')!.click();
  });
  const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });

  it('asks when, says what to expect, records the consent, then answers', async () => {
    const order: string[] = [];
    const recordConsent = vi.fn(async () => { order.push('consent'); });
    const onSubmit = vi.fn(() => { order.push('submit'); });
    await act(async () => { root.render(<VisitSurface action={action()} color="#123" busy={false} serverErrors={{}} api={{ recordConsent }} onSubmit={onSubmit} placeWord="home" />); });
    expect(host.querySelector('h1')?.textContent).toBe('When are you usually at your home?');
    expect(document.activeElement?.tagName).toBe('H1');
    expect(host.textContent).toMatch(/not an appointment/i);
    // Nothing chosen: the errors show and focus moves to the first.
    await click('Continue');
    expect(host.querySelectorAll('[role="alert"]').length).toBe(3);
    expect(document.activeElement?.getAttribute('aria-invalid')).toBe('true');
    await check('Monday');
    await check('Wednesday');
    await check('Morning');
    await type(host.querySelector('input[type="tel"]')!, '0803 123 4567');
    await type(host.querySelector('textarea')!, 'Blue gate');
    // Every control has a name.
    for (const el of host.querySelectorAll('input, textarea')) expect(el.closest('label')).not.toBeNull();
    await click('Continue');
    expect(host.querySelector('h1')?.textContent).toBe('What to expect');
    expect(host.textContent).toMatch(/within about 2 working days/);
    expect(host.textContent).toMatch(/never ask for money, a PIN or a code/);
    expect(host.textContent).toMatch(/Blue gate opposite the mosque/);
    expect(host.textContent).toMatch(/I agree that my name, phone number/);
    expect(recordConsent).not.toHaveBeenCalled();
    await click('Book the visit');
    await flush();
    expect(order).toEqual(['consent', 'submit']);
    expect(recordConsent).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'address.agent_visit', action: 'granted', text_version: 'visit_consent_v1', screen_id: 'visit.availability' }));
    expect(onSubmit).toHaveBeenCalledWith({ visit_days: ['2026-12-07', '2026-12-09'], visit_band: 'morning', visit_phone: '08031234567', visit_directions: 'Blue gate' });
  });

  it('still books when the consent route fails: the server records the tick instead', async () => {
    const onSubmit = vi.fn();
    await act(async () => { root.render(<VisitSurface action={action({ needs_phone: false })} color="#123" busy={false} serverErrors={{}} api={{ recordConsent: async () => { throw new Error('down'); } }} onSubmit={onSubmit} />); });
    await check('Monday');
    await check('Evening');
    await click('Continue');
    await click('Book the visit');
    await flush();
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ visit_consent: true, visit_band: 'evening' }));
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('visit_phone');
  });

  it('offers another way under customer_choice, in one tap', async () => {
    const onSubmit = vi.fn();
    const recordConsent = vi.fn();
    await act(async () => { root.render(<VisitSurface action={action({ choice: true })} color="#123" busy={false} serverErrors={{}} api={{ recordConsent }} onSubmit={onSubmit} />); });
    expect(host.textContent).toMatch(/How would you like to confirm your address/);
    await click('Another way');
    expect(onSubmit).toHaveBeenCalledWith({ visit_choice: 'other' });
    expect(recordConsent).not.toHaveBeenCalled();
  });

  it('heads the rebooking screen as a second visit', async () => {
    await act(async () => { root.render(<VisitSurface action={action({ choice: true, rebooking: true })} color="#123" busy={false} serverErrors={{}} api={null} onSubmit={() => {}} />); });
    expect(host.querySelector('h1')?.textContent).toBe('Book another visit');
    expect(host.textContent).toMatch(/could not complete the last visit/);
    await click('Have someone visit');
    expect(host.querySelector('h1')?.textContent).toBe('Book another visit');
  });

  it('shows a field the server refused, and keeps what was entered', async () => {
    await act(async () => {
      root.render(<VisitSurface action={action()} color="#123" busy={false} serverErrors={{ visit_phone: 'Not a number we can call' }} api={null} onSubmit={() => {}}
        draft={{ days: ['2026-12-08'], band: 'afternoon', phone: '123', directions: '' }} />);
    });
    expect(host.textContent).toMatch(/Not a number we can call/);
    expect((host.querySelector('input[type="tel"]') as HTMLInputElement).value).toBe('123');
  });

  it('uses none of the forbidden wording', async () => {
    await act(async () => { root.render(<VisitSurface action={action()} color="#123" busy={false} serverErrors={{}} api={null} onSubmit={() => {}} />); });
    expect(host.textContent).not.toMatch(/blurred|vision|wallet/i);
  });

  it('shows the booked screen, and the approval wait', async () => {
    const onCheckAgain = vi.fn();
    await act(async () => { root.render(<VisitBookedSurface wait={{ status: 'requested', visitId: null, awaitingApproval: false }} color="#123" busy={false} onCheckAgain={onCheckAgain} />); });
    expect(host.querySelector('h1')?.textContent).toBe('Your visit is booked');
    expect(host.textContent).toMatch(/ID card or NIN slip/);
    await click('Check again');
    expect(onCheckAgain).toHaveBeenCalled();
    await act(async () => { root.render(<VisitBookedSurface wait={{ status: 'awaiting_authorisation', visitId: null, awaitingApproval: true }} color="#123" busy={false} onCheckAgain={() => {}} />); });
    expect(host.querySelector('h1')?.textContent).toBe('We are arranging your visit');
  });

  it('changes the times before the provider has the visit, and says so when it already has it', async () => {
    const changeVisit = vi.fn()
      .mockResolvedValueOnce({ visit_id: 'v_1', status: 'awaiting_authorisation' })
      .mockRejectedValueOnce(new FlowError('unknown', 'x', 'visit_already_booked', undefined, 409));
    const cancelVisit = vi.fn();
    const wait = { status: 'awaiting_authorisation', visitId: 'v_1', awaitingApproval: true };
    await act(async () => { root.render(<VisitBookedSurface wait={wait} color="#123" busy={false} onCheckAgain={() => {}} changeApi={{ changeVisit, cancelVisit }} now={new Date(2026, 11, 4)} />); });
    await click('Change the times');
    expect(host.querySelector('h1')?.textContent).toBe('Change the times');
    await check('Monday');
    await check('Evening');
    await click('Save the new times');
    await flush();
    expect(changeVisit).toHaveBeenCalledWith('v_1', { days: ['2026-12-07'], band: 'evening' });
    expect(host.textContent).toMatch(/Your times were changed/);
    await click('Change the times');
    await check('Tuesday');
    await check('Morning');
    await click('Save the new times');
    await flush();
    expect(host.textContent).toMatch(/already has your visit/);
    // Change is no longer offered; cancel still is.
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Change the times')).toBe(false);
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Cancel the visit')).toBe(true);
    expect(cancelVisit).not.toHaveBeenCalled();
  });

  it('cancels after asking once on the screen, then re-reads the run', async () => {
    const cancelVisit = vi.fn(async () => ({ visit_id: 'v_1', status: 'cancelled' }));
    const onCheckAgain = vi.fn();
    await act(async () => { root.render(<VisitBookedSurface wait={{ status: 'requested', visitId: 'v_1', awaitingApproval: false }} color="#123" busy={false} onCheckAgain={onCheckAgain} changeApi={{ changeVisit: vi.fn(), cancelVisit }} />); });
    await click('Cancel the visit');
    expect(host.querySelector('h1')?.textContent).toBe('Cancel the visit?');
    expect(cancelVisit).not.toHaveBeenCalled();
    await click('Yes, cancel the visit');
    await flush();
    expect(cancelVisit).toHaveBeenCalledWith('v_1');
    expect(onCheckAgain).toHaveBeenCalled();
  });

  it('offers no change or cancel without the visit id', async () => {
    await act(async () => { root.render(<VisitBookedSurface wait={{ status: 'requested', visitId: null, awaitingApproval: false }} color="#123" busy={false} onCheckAgain={() => {}} changeApi={{ changeVisit: vi.fn(), cancelVisit: vi.fn() }} />); });
    expect(host.textContent).not.toMatch(/Cancel the visit|Change the times/);
  });
});

describe('next working days', () => {
  it('skips the weekend and starts tomorrow', () => {
    // Friday 4 December 2026.
    expect(nextWorkingDays(new Date(2026, 11, 4))).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']);
  });
});
