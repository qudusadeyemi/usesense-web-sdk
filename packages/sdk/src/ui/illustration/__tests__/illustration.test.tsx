/**
 * The core page illustrations: every name has art in the five tones, the
 * renderer paints only with the tone variables (never a literal colour), it
 * is decorative, the capture pages and the Flow pages place it above the
 * title, and a customer's own result illustration (appearance.icons) wins.
 */

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { USESENSE_ILLUSTRATIONS } from '../use-sense-illustration-data';
import { ILLUSTRATION_TONE_VARS, Illustration, SOFT_OPACITY, USESENSE_ILLUSTRATION_NAMES, flowIllustrationTones } from '../Illustration';
import { BottomSheet, CaptureBrandContext, END_SCREEN_ART, EndPage, StoryPage, captureIllustrationTones, challengeArt } from '../../../components/ExtraCheck';
import { resolveCaptureTheme } from '../../../capture/capture-theme';
import { DEFAULT_CAPTURE_STRINGS } from '../../../capture/capture-copy';
import type { EndScreen } from '../../../capture/extra-check';
import { TerminalScreen, UnsupportedSurface } from '../../../flows/FlowRunner';
import { ThemeCtx } from '../../../flows/ui';
import { DARK_THEME, LIGHT_THEME } from '../../../flows/theme';
import type { FlowRunView } from '../../../flows/types';

const TONES = ['soft', 'paper', 'ink', 'muted', 'accent'];
/** The data-illustration names in the markup, in order. */
const arts = (html: string) => [...html.matchAll(/data-illustration="([a-z_]+)"/g)].map((m) => m[1]);
/** The art comes before the h1. */
const artAboveTitle = (html: string) => html.indexOf('data-illustration=') > -1 && html.indexOf('data-illustration=') < html.indexOf('<h1');

describe('the core illustration data', () => {
  it('has art for all 24 names', () => {
    expect(USESENSE_ILLUSTRATION_NAMES).toHaveLength(24);
    for (const name of USESENSE_ILLUSTRATION_NAMES) expect(USESENSE_ILLUSTRATIONS[name]?.length, name).toBeGreaterThan(0);
    expect(Object.keys(USESENSE_ILLUSTRATIONS).sort()).toEqual([...USESENSE_ILLUSTRATION_NAMES].sort());
  });
  it('uses only the five tones', () => {
    for (const layers of Object.values(USESENSE_ILLUSTRATIONS)) {
      for (const l of layers) {
        if (l.fill) expect(TONES).toContain(l.fill);
        if (l.stroke) expect(TONES).toContain(l.stroke);
      }
    }
  });
});

describe('Illustration', () => {
  it('draws one path per layer in its tone variable, decorative, with no literal colour', () => {
    const layers = USESENSE_ILLUSTRATIONS.verified;
    const html = renderToStaticMarkup(<Illustration layers={layers} tones={{ accent: '#123456', paper: '#fff', ink: '#000', muted: '#888', dark: false }} name="verified" />);
    expect(html).toContain('viewBox="0 0 240 180"');
    expect(html).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('role="presentation"');
    expect(html.match(/<path /g)).toHaveLength(layers.length);
    // The colours appear once each, as the variables on the svg; every path uses the variables.
    expect(html).toContain(`${ILLUSTRATION_TONE_VARS.accent}:#123456`);
    const paths = html.slice(html.indexOf('<path'));
    expect(paths).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    for (const l of layers) if (l.fill) expect(paths).toContain(`fill:var(${ILLUSTRATION_TONE_VARS[l.fill]})`);
    const soft = layers.filter((l) => l.fill === 'soft').length;
    expect(paths.split(`fill-opacity:${SOFT_OPACITY.light}`).length - 1).toBe(soft);
  });

  it('uses the stronger soft tone in dark mode', () => {
    const html = renderToStaticMarkup(<Illustration layers={USESENSE_ILLUSTRATIONS.offline} tones={flowIllustrationTones(DARK_THEME)} />);
    expect(html).toContain(`fill-opacity:${SOFT_OPACITY.dark}`);
    expect(html).toContain(`${ILLUSTRATION_TONE_VARS.paper}:${DARK_THEME.card}`);
    expect(html).toContain(`${ILLUSTRATION_TONE_VARS.ink}:${DARK_THEME.fg}`);
  });

  it('paints capture pages from the engine page variables', () => {
    const dark = captureIllustrationTones(resolveCaptureTheme());
    expect(dark).toEqual({ accent: 'var(--us-primary)', paper: 'var(--us-page-surface)', ink: 'var(--us-page-fg)', muted: 'var(--us-page-muted)', dark: true });
    expect(captureIllustrationTones(resolveCaptureTheme({ appearance: { mode: 'light' } })).dark).toBe(false);
  });
});

describe('capture pages', () => {
  const brand = (appearance = {}) => ({ theme: resolveCaptureTheme({ appearance }), strings: DEFAULT_CAPTURE_STRINGS });
  const page = (screen: EndScreen, appearance = {}) => renderToStaticMarkup(
    <CaptureBrandContext.Provider value={brand(appearance)}><EndPage screen={screen} /></CaptureBrandContext.Provider>,
  );

  it('puts each end screen\'s art above its title', () => {
    expect(END_SCREEN_ART).toEqual({
      approved: 'verified', review: 'in_review', rejected_retry: 'not_verified', rejected: 'not_verified',
      camera_denied: 'camera_access', camera_stopped: 'camera_stopped', offline: 'offline', expired: 'timed_out',
      mic_denied: 'microphone', error: 'try_again',
    });
    for (const [screen, art] of Object.entries(END_SCREEN_ART)) {
      const html = page(screen as EndScreen);
      expect(arts(html), screen).toEqual([art]);
      expect(artAboveTitle(html), screen).toBe(true);
      expect(html).not.toContain('usesense-xc-badge');
    }
  });

  it('lets a customer\'s result illustration win', () => {
    const html = page('approved', { icons: { success: 'https://brand.example/ok.png' } });
    expect(html).toContain('src="https://brand.example/ok.png"');
    expect(arts(html)).toEqual([]);
    // Screens with no override keep our art.
    expect(arts(page('offline', { icons: { success: 'https://brand.example/ok.png' } }))).toEqual(['offline']);
  });

  it('draws the primer\'s art, and keeps the icon tile when a page has none', () => {
    const withArt = renderToStaticMarkup(<StoryPage art="face_intro" icon="face" tone="info" title="Take a quick selfie" body="b" />);
    expect(arts(withArt)).toEqual(['face_intro']);
    expect(withArt).toContain('usesense-xc-page--art');
    expect(renderToStaticMarkup(<StoryPage icon="face" tone="info" title="t" body="b" />)).toContain('usesense-xc-badge');
  });

  it('draws the challenge art on the extra-check sheet, smaller', () => {
    expect(challengeArt('head_turn')).toBe('head_turn');
    expect(challengeArt('follow_dot')).toBe('follow_dot');
    expect(challengeArt('speak_phrase')).toBe('speak_phrase');
    const html = renderToStaticMarkup(<BottomSheet art="follow_dot" icon="dot" title="One more quick check" />);
    expect(arts(html)).toEqual(['follow_dot']);
    expect(html).toContain('96px');
  });
});

describe('Flow pages', () => {
  const view = (flowRun: Partial<FlowRunView['flowRun']>): FlowRunView => ({
    flowRun: { id: 'fr_1', state: 'completed', outcome: null, cursorStepId: null, environment: 'production', pendingAction: null, ...flowRun },
    definitionSteps: [], stepRuns: [],
    branding: { display_name: 'Acme', logo_url: null, primary_color: '#123456', redirect_url: null },
  });
  const end = (v: FlowRunView, theme = LIGHT_THEME) => renderToStaticMarkup(
    <ThemeCtx.Provider value={theme}><TerminalScreen view={v} brand={v.branding} primary="#123456" onDone={() => {}} /></ThemeCtx.Provider>,
  );

  it('puts the result art above the end screen\'s title', () => {
    expect(arts(end(view({ outcome: 'APPROVE' })))).toEqual(['verified']);
    expect(arts(end(view({ outcome: 'MANUAL_REVIEW' })))).toEqual(['in_review']);
    expect(arts(end(view({ outcome: 'REJECT' })))).toEqual(['not_verified']);
    expect(arts(end(view({ state: 'cancelled' })))).toEqual(['try_again']);
    expect(artAboveTitle(end(view({ outcome: 'APPROVE' })))).toBe(true);
  });

  it('lets a customer\'s result illustration win on the end screen', () => {
    const html = end(view({ outcome: 'REJECT' }), { ...LIGHT_THEME, icons: { notVerified: 'https://brand.example/no.png' } });
    expect(html).toContain('src="https://brand.example/no.png"');
    expect(arts(html)).toEqual([]);
  });

  it('shows try again on the unsupported-step page', () => {
    const html = renderToStaticMarkup(<UnsupportedSurface kind="x" color="#123456" onReport={() => {}} onRetry={() => {}} />);
    expect(arts(html)).toEqual(['try_again']);
    expect(artAboveTitle(html)).toBe(true);
  });
});
