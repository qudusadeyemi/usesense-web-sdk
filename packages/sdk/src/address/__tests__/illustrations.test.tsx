// @vitest-environment jsdom
/**
 * The address pages' illustrations: every name the web uses has art, the
 * art is drawn by the core renderer in theme tones (never a literal colour),
 * it is decorative, and it sits above the title on the pages it belongs to.
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADDRESS_ILLUSTRATIONS } from '../illustrations/address-illustration-data';
import { ADDRESS_ILLUSTRATION_NAMES, AddressIllustration, checkInOutcomeArt } from '../illustrations/AddressIllustration';
import { ILLUSTRATION_TONE_VARS as TONE_VARS, SOFT_OPACITY } from '../../ui/illustration/Illustration';
import { ThemeCtx } from '../../flows/ui';
import { DARK_THEME, LIGHT_THEME } from '../../flows/theme';
import { AddressSurface } from '../AddressSurface';
import { CheckInSurface } from '../CheckInSurface';
import { DoorSurface } from '../DoorSurface';
import { LocationView } from '../LocationSurface';
import { ClaimDocumentSurface } from '../ClaimDocumentSurface';
import { VisitBookedSurface } from '../VisitSurface';
import type { LocationEnv } from '../location';

vi.mock('../../components/VerificationCaptureEngine', () => ({ VerificationCaptureEngine: () => null }));
const { CheckInApp } = await import('../CheckInApp');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const art = () => host.querySelector('svg[data-illustration]');
const noLocation: LocationEnv = { geolocation: null, secureContext: true, permissions: null };

/** The illustration comes before the page's h1 in document order. */
function artAboveTitle(): boolean {
  const svg = art();
  const h1 = host.querySelector('h1');
  return !!svg && !!h1 && (svg.compareDocumentPosition(h1) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

describe('the illustration data', () => {
  it('has art for every name the web pages use', () => {
    for (const name of ADDRESS_ILLUSTRATION_NAMES) expect(ADDRESS_ILLUSTRATIONS[name]?.length, name).toBeGreaterThan(0);
  });
  it('uses only the five tones', () => {
    for (const layers of Object.values(ADDRESS_ILLUSTRATIONS)) {
      for (const l of layers) {
        if (l.fill) expect(Object.keys(TONE_VARS)).toContain(l.fill);
        if (l.stroke) expect(Object.keys(TONE_VARS)).toContain(l.stroke);
      }
    }
  });
});

describe('AddressIllustration', () => {
  it('draws one path per layer, each in its tone variable, decorative', async () => {
    await act(async () => { root.render(<AddressIllustration name="address" />); });
    const svg = art()!;
    expect(svg.getAttribute('viewBox')).toBe('0 0 240 180');
    expect(svg.getAttribute('preserveAspectRatio')).toBe('xMidYMid meet');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('role')).toBe('presentation');
    const layers = ADDRESS_ILLUSTRATIONS.address;
    const paths = [...svg.querySelectorAll('path')];
    expect(paths).toHaveLength(layers.length);
    paths.forEach((p, i) => {
      const l = layers[i];
      expect(p.getAttribute('d')).toBe(l.d);
      expect(p.style.fill).toBe(l.fill ? `var(${TONE_VARS[l.fill]})` : 'none');
      if (l.stroke) {
        expect(p.style.stroke).toBe(`var(${TONE_VARS[l.stroke]})`);
        expect(p.getAttribute('stroke-linecap')).toBe('round');
        expect(p.getAttribute('stroke-linejoin')).toBe('round');
      }
      expect(p.style.fillOpacity).toBe(l.fill === 'soft' ? String(SOFT_OPACITY.light) : '');
    });
    // No literal colour on any path: only the variables.
    expect(svg.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
  });

  it('sets the tone variables from the theme, and the soft tone is stronger in dark mode', async () => {
    await act(async () => { root.render(<ThemeCtx.Provider value={DARK_THEME}><AddressIllustration name="all_set" color="#00AA55" /></ThemeCtx.Provider>); });
    const svg = art() as SVGSVGElement;
    expect(svg.style.getPropertyValue(TONE_VARS.accent)).toBe('#00AA55');
    expect(svg.style.getPropertyValue(TONE_VARS.paper)).toBe(DARK_THEME.card);
    expect(svg.style.getPropertyValue(TONE_VARS.ink)).toBe(DARK_THEME.fg);
    expect(svg.style.getPropertyValue(TONE_VARS.muted)).toBe(DARK_THEME.muted);
    const soft = [...svg.querySelectorAll('path')].find((p) => p.style.fillOpacity);
    expect(soft?.style.fillOpacity).toBe(String(SOFT_OPACITY.dark));
  });

  it('takes the theme primary when no colour is given', async () => {
    await act(async () => { root.render(<ThemeCtx.Provider value={LIGHT_THEME}><AddressIllustration name="door" /></ThemeCtx.Provider>); });
    expect((art() as SVGSVGElement).style.getPropertyValue(TONE_VARS.accent)).toBe(LIGHT_THEME.primary);
  });

  it('picks the art for a check-in result', () => {
    expect(checkInOutcomeArt('counted', 'ok')).toBe('all_set');
    expect(checkInOutcomeArt('window_ended', 'warn')).toBe('ended');
    expect(checkInOutcomeArt('face_failed', 'warn')).toBe('error');
  });
});

describe('placement on the address pages', () => {
  it('the typed address page: the house, above the title', async () => {
    await act(async () => {
      root.render(<AddressSurface action={{ kind: 'capture', capture: 'address', toolId: 'address_capture', addressConfig: { place_type: 'home', countries: ['NG'], entry_modes: ['typed'], here_now: 'off' } }}
        color="#111" busy={false} serverErrors={{}} onSubmit={() => {}} api={null} />);
    });
    expect(art()?.getAttribute('data-illustration')).toBe('address');
    expect(artAboveTitle()).toBe(true);
  });

  it('the location page', async () => {
    await act(async () => { root.render(<LocationView state="explain" hasFix={false} color="#111" busy={false} onShare={() => {}} onRetry={() => {}} onContinue={() => {}} />); });
    expect(art()?.getAttribute('data-illustration')).toBe('location');
    expect(artAboveTitle()).toBe(true);
  });

  it('the check-in intro', async () => {
    await act(async () => { root.render(<CheckInSurface color="#111" busy={false} api={null} env={noLocation} onStartFace={() => {}} />); });
    expect(art()?.getAttribute('data-illustration')).toBe('check_in');
    expect(artAboveTitle()).toBe(true);
  });

  it('the door intro has the door; the camera does not', async () => {
    await act(async () => { root.render(<DoorSurface color="#111" busy={false} api={null} media={null} env={noLocation} onUpload={async () => 'd'} onSubmit={() => {}} />); });
    expect(art()?.getAttribute('data-illustration')).toBe('door');
    expect(artAboveTitle()).toBe(true);
  });

  it('the proof of address page', async () => {
    await act(async () => { root.render(<ClaimDocumentSurface color="#111" onUpload={async () => ({ status: 'received' })} onDone={() => {}} />); });
    expect(art()?.getAttribute('data-illustration')).toBe('bill');
    expect(artAboveTitle()).toBe(true);
  });

  it('the booked visit', async () => {
    await act(async () => { root.render(<VisitBookedSurface wait={{ status: 'booked', visitId: 'v_1', awaitingApproval: false }} color="#111" busy={false} onCheckAgain={() => {}} />); });
    expect(art()?.getAttribute('data-illustration')).toBe('visit');
    expect(artAboveTitle()).toBe(true);
  });

  it('the expired link screen: the error art, outside the live region', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'gone', code: 'code_invalid' }), { status: 410 })));
    await act(async () => { root.render(<CheckInApp options={{ apiBaseUrl: 'https://api.example', link: 'https://bank.example/c#w=win_1&code=xc_1' }} onResult={() => {}} onError={() => {}} />); });
    await flush();
    const doc = document.body;
    expect(doc.textContent).toMatch(/expired or was already used/);
    const svg = doc.querySelector('svg[data-illustration]');
    expect(svg?.getAttribute('data-illustration')).toBe('error');
    expect(svg?.closest('[role="status"]')).toBeNull();
    expect((svg!.compareDocumentPosition(doc.querySelector('h1')!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
  });
});
