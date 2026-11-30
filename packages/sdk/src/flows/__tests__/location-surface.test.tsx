// @vitest-environment jsdom
/**
 * The location screen (the "here now" reading): each state it can show, the
 * white-label contract (colours from the theme, words from the copy), its
 * accessibility hooks, and the path from each browser condition to what is
 * submitted. No failure state may end the step.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowRunner, LocationSurface, LocationView } from '../FlowRunner';
import { LIGHT_THEME } from '../theme';
import type { LocationEnv, LocationState } from '../location';
import type { FlowRunView, PendingAction } from '../types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type LocationAction = Extract<PendingAction, { kind: 'capture'; capture: 'location' }>;
const ACTION: LocationAction = { kind: 'capture', capture: 'location', toolId: 'address_capture' };
const ALL_STATES: LocationState[] = ['explain', 'acquiring', 'ready', 'denied', 'timeout', 'unavailable', 'unsupported', 'insecure'];
const PRIMARY = '#123456';
const noop = () => {};

function viewHtml(state: LocationState, extra: Partial<Parameters<typeof LocationView>[0]> = {}): string {
  return renderToStaticMarkup(
    <LocationView state={state} hasFix={state === 'ready'} color={PRIMARY} busy={false} onShare={noop} onRetry={noop} onContinue={noop} {...extra} />,
  );
}

/** A controllable navigator.geolocation plus the rest of the browser seam. */
function fakeEnv(over: Partial<LocationEnv> = {}) {
  let success: PositionCallback | null = null;
  let failure: PositionErrorCallback | null = null;
  const calls = { watch: 0, cleared: [] as number[] };
  const env: LocationEnv = {
    geolocation: {
      watchPosition(s, f) { calls.watch++; success = s; failure = f ?? null; return calls.watch; },
      clearWatch(id) { calls.cleared.push(id); },
    },
    secureContext: true,
    permissions: { query: async () => ({ state: 'prompt' }) },
    ...over,
  };
  return {
    env, calls,
    fix: (latitude: number, longitude: number, accuracy: number) =>
      success?.({ coords: { latitude, longitude, accuracy }, timestamp: Date.now() } as GeolocationPosition),
    fail: (code: number) => failure?.({ code, message: '' } as GeolocationPositionError),
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function mount(env: LocationEnv, action: LocationAction = ACTION) {
  const onSubmit = vi.fn();
  await act(async () => {
    root.render(<LocationSurface action={action} color={PRIMARY} busy={false} serverErrors={{}} onSubmit={onSubmit} env={env} />);
  });
  return onSubmit;
}
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => { button(label)!.click(); });
const status = () => host.querySelector('[role="status"]') as HTMLElement;

describe('location screen states', () => {
  it('explains the request before the browser is asked', () => {
    const html = viewHtml('explain');
    expect(html).toContain('Confirm where you are');
    expect(html).toContain('once, now');
    expect(html).toContain('Share my location');
    expect(html).toContain('Continue without location');
    expect(html).not.toContain('Try again');
  });

  it('shows progress while sampling, and still lets the person continue', () => {
    const html = viewHtml('acquiring');
    expect(html).toContain('Finding your location');
    expect(html).toContain('Continue without location');
    expect(html).not.toContain('Share my location');
  });

  it('shows the accuracy achieved once a fix is held', () => {
    const html = viewHtml('ready', { accuracyM: 23.6 });
    expect(html).toContain('accurate to about 24 m');
    expect(html).toContain('>Continue<');
    expect(html).not.toContain('Try again');
  });

  it('offers a retry after a denial, a timeout and an unavailable position', () => {
    expect(viewHtml('denied')).toContain('turned off for this page');
    expect(viewHtml('timeout')).toContain('took too long');
    expect(viewHtml('unavailable')).toContain('could not get your location');
    for (const s of ['denied', 'timeout', 'unavailable'] as const) expect(viewHtml(s)).toContain('Try again');
  });

  it('explains an unsupported browser and an insecure page, with nothing to retry', () => {
    expect(viewHtml('unsupported')).toContain('This browser cannot share a location');
    expect(viewHtml('insecure')).toContain('secure (https) page');
    for (const s of ['unsupported', 'insecure'] as const) expect(viewHtml(s)).not.toContain('Try again');
  });

  it('never disables the way forward because of the location state', () => {
    for (const s of ALL_STATES) {
      const html = viewHtml(s);
      expect(html).toContain('Continue');
      expect(html).not.toContain('disabled');
    }
  });

  it('renders the descriptor fields it is given', () => {
    expect(viewHtml('explain', { children: <label>Nearest landmark<input /></label> })).toContain('Nearest landmark');
  });
});

describe('location screen white-label contract', () => {
  /** Every literal colour in the markup. */
  const colours = (html: string) => (html.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\([^)]*\)/g) ?? []).map((c) => c.toLowerCase());

  it('paints only with theme tokens and the brand colour', () => {
    const allowed = new Set(
      [...Object.values(LIGHT_THEME).filter((v): v is string => typeof v === 'string'), PRIMARY].map((c) => c.toLowerCase()),
    );
    for (const s of ALL_STATES) {
      const used = colours(viewHtml(s, { accuracyM: 20 }));
      expect(used.length).toBeGreaterThan(0);
      expect(used.filter((c) => !allowed.has(c))).toEqual([]);
    }
  });

  it('follows the brand colour it is given', () => {
    expect(viewHtml('explain', { color: '#ab12cd' })).toContain('#ab12cd');
    expect(viewHtml('explain', { color: '#ab12cd' })).not.toContain(PRIMARY);
  });

  it('takes every string from copy.location (code or dashboard)', async () => {
    const view: FlowRunView = {
      flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 's1', environment: 'production', pendingAction: ACTION },
      definitionSteps: [], stepRuns: [],
      branding: {
        display_name: 'Acme', logo_url: null, primary_color: PRIMARY, redirect_url: null,
        copy: { location: { subtitle: 'Dashboard subtitle', allow: 'Dashboard allow' } },
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(view), { status: 200 })));
    // jsdom has no geolocation: give the runner one, so it opens on the explanation.
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: fakeEnv().env.geolocation });
    await act(async () => {
      root.render(<FlowRunner
        options={{ flowRunId: 'fr_1', sdkToken: 't', copy: { location: { title: 'Code title', allow: 'Code allow', skip: 'Code skip' } } }}
        onResult={noop} onError={noop}
      />);
    });
    await act(async () => {});
    vi.unstubAllGlobals();
    delete (navigator as { geolocation?: unknown }).geolocation;
    expect(host.querySelector('h1')!.textContent).toBe('Code title');
    expect(host.textContent).toContain('Dashboard subtitle');
    expect(button('Code allow')).toBeDefined();
    expect(button('Code skip')).toBeDefined();
    expect(host.textContent).not.toContain('Dashboard allow');
  });
});

describe('location screen accessibility', () => {
  it('labels the form by its heading and describes it by the explanation', () => {
    const doc = new DOMParser().parseFromString(viewHtml('explain'), 'text/html');
    const form = doc.querySelector('form')!;
    const h1 = doc.querySelector('h1')!;
    expect(form.getAttribute('aria-labelledby')).toBe(h1.id);
    expect(doc.getElementById(form.getAttribute('aria-describedby')!)!.textContent).toContain('once, now');
  });

  it('keeps a polite live region in the tree in every state', () => {
    for (const s of ALL_STATES) {
      const doc = new DOMParser().parseFromString(viewHtml(s), 'text/html');
      const live = doc.querySelector('[role="status"]')!;
      expect(live.getAttribute('aria-live')).toBe('polite');
      expect(live.getAttribute('tabindex')).toBe('-1');
    }
  });

  it('hides the decorative glyph from assistive tech and names every button', () => {
    for (const s of ALL_STATES) {
      const doc = new DOMParser().parseFromString(viewHtml(s), 'text/html');
      for (const b of doc.querySelectorAll('button')) expect(b.textContent!.trim().length).toBeGreaterThan(0);
      const glyph = doc.querySelector('[role="status"] > span');
      if (glyph) expect(glyph.getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('stills the locating indicator under reduced motion', () => {
    const html = viewHtml('acquiring');
    expect(html).toMatch(/@media \(prefers-reduced-motion: reduce\)\{\.usesense-flow-locating\{animation:none\}\}/);
    // No other state animates anything.
    for (const s of ALL_STATES.filter((x) => x !== 'acquiring')) expect(viewHtml(s)).not.toContain('animation');
  });

  it('focuses the heading on entry, then the status line when the pressed button leaves', async () => {
    const f = fakeEnv();
    await mount(f.env);
    expect(document.activeElement).toBe(host.querySelector('h1'));
    await click('Share my location');
    expect(status().textContent).toContain('Finding your location');
    expect(document.activeElement).toBe(status());
  });

  it('does not pull focus out of a field when the fix arrives in the background', async () => {
    const f = fakeEnv({ permissions: { query: async () => ({ state: 'granted' }) } });
    await mount(f.env, { ...ACTION, descriptorFields: [{ key: 'landmark', type: 'text', label: 'Nearest landmark', required: false }] });
    const input = host.querySelector('input')!;
    await act(async () => { input.focus(); });
    await act(async () => { f.fix(6.4281, 3.4219, 20); f.fail(3); });
    expect(status().textContent).toContain('Location found');
    expect(document.activeElement).toBe(input);
  });
});

describe('location screen: from browser condition to what is submitted', () => {
  it('does not touch geolocation until the person chooses to share', async () => {
    const f = fakeEnv();
    await mount(f.env);
    expect(f.calls.watch).toBe(0);
    await click('Share my location');
    expect(f.calls.watch).toBe(1);
  });

  it('submits the best fix in the frozen shape', async () => {
    vi.useFakeTimers();
    const f = fakeEnv();
    const onSubmit = await mount(f.env, { ...ACTION, locationRung: 'at_the_door' });
    await click('Share my location');
    await act(async () => { f.fix(6.4281, 3.4219, 180); f.fix(6.4282, 3.4218, 23.7); });
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(status().textContent).toContain('accurate to about 24 m');
    expect(f.calls.cleared).toEqual([1]);
    await click('Continue');
    expect(onSubmit).toHaveBeenCalledWith({ latitude: 6.4282, longitude: 3.4218, accuracy_m: 24, attested: false, rung: 'at_the_door' });
  });

  it('sends the best fix so far when the person continues mid-sample', async () => {
    const f = fakeEnv();
    const onSubmit = await mount(f.env);
    await click('Share my location');
    await act(async () => { f.fix(6.4281, 3.4219, 90); });
    await click('Continue');
    expect(onSubmit).toHaveBeenCalledWith({ latitude: 6.4281, longitude: 3.4219, accuracy_m: 90, attested: false, rung: 'at_the_door' });
    expect(f.calls.cleared).toEqual([1]);
  });

  it('skipping from the explanation submits without coordinates', async () => {
    const f = fakeEnv();
    const onSubmit = await mount(f.env);
    await click('Continue without location');
    expect(f.calls.watch).toBe(0);
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  const failures: Array<[string, number, string]> = [
    ['a denied permission', 1, 'turned off for this page'],
    ['position unavailable', 2, 'could not get your location'],
    ['a timeout', 3, 'took too long'],
  ];
  for (const [name, code, words] of failures) {
    it(`${name} shows its own message and still submits, without coordinates`, async () => {
      const f = fakeEnv();
      const onSubmit = await mount(f.env);
      await click('Share my location');
      await act(async () => { f.fail(code); });
      expect(status().textContent).toContain(words);
      await click('Continue without location');
      expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
    });
  }

  it('try again samples afresh and can recover', async () => {
    const f = fakeEnv();
    const onSubmit = await mount(f.env);
    await click('Share my location');
    await act(async () => { f.fail(3); });
    await click('Try again');
    expect(f.calls.watch).toBe(2);
    expect(document.activeElement).toBe(status());
    await act(async () => { f.fix(6.4281, 3.4219, 30); f.fail(3); });
    await click('Continue');
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ latitude: 6.4281, rung: 'at_the_door' }));
  });

  it('a permission already denied is not asked for again', async () => {
    const f = fakeEnv({ permissions: { query: async () => ({ state: 'denied' }) } });
    const onSubmit = await mount(f.env);
    expect(f.calls.watch).toBe(0);
    expect(status().textContent).toContain('turned off for this page');
    expect(button('Share my location')).toBeUndefined();
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  it('a permission already granted starts sampling without a second ask', async () => {
    const f = fakeEnv({ permissions: { query: async () => ({ state: 'granted' }) } });
    await mount(f.env);
    expect(f.calls.watch).toBe(1);
    expect(status().textContent).toContain('Finding your location');
  });

  it('an insecure page says so and submits without coordinates', async () => {
    const f = fakeEnv({ secureContext: false });
    const onSubmit = await mount(f.env);
    expect(status().textContent).toContain('secure (https) page');
    expect(button('Share my location')).toBeUndefined();
    await click('Continue without location');
    expect(f.calls.watch).toBe(0);
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  it('a browser without geolocation says so and submits without coordinates', async () => {
    const onSubmit = await mount({ geolocation: null, secureContext: true, permissions: null });
    expect(status().textContent).toContain('This browser cannot share a location');
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ rung: 'spoken_description' });
  });

  it('sends descriptors with the reading, and holds the step only on their validation', async () => {
    const f = fakeEnv();
    const onSubmit = await mount(f.env, {
      ...ACTION,
      descriptorFields: [{ key: 'landmark', type: 'text', label: 'Nearest landmark', required: true }],
    });
    await click('Continue without location');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Nearest landmark is required');
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'behind the market');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Continue without location');
    expect(onSubmit).toHaveBeenCalledWith({ landmark: 'behind the market', rung: 'spoken_description' });
  });

  it('never renders a file input, so a gallery photo cannot stand in for a frontage photo', async () => {
    await mount(fakeEnv().env, { ...ACTION, requireFrontagePhoto: true });
    expect(host.querySelector('input[type="file"]')).toBeNull();
  });

  it('stops the watch when the screen goes away', async () => {
    const f = fakeEnv();
    await mount(f.env);
    await click('Share my location');
    act(() => root.unmount());
    expect(f.calls.cleared).toEqual([1]);
    root = createRoot(host);
  });
});
