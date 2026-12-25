// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadInlineCard, UploadThumbnailTray } from '../ui';
import type { UploadSnapshot } from '../queue';
import { PrimaryButton, Spinner, ThemeCtx } from '../../flows/ui';
import { LIGHT_THEME } from '../../flows/theme';
import { FlowRunner } from '../../flows/FlowRunner';
import type { FlowRunView, PendingAction } from '../../flows/types';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const snap = (state: UploadSnapshot['state'], over: Partial<UploadSnapshot> = {}): UploadSnapshot => ({ id: 'u1', kind: 'document', state, slow: 0, sent: 0, total: 0, ...over });
const buttons = () => [...host.querySelectorAll('button')].map((b) => b.textContent);
const render = (el: React.ReactNode) => act(async () => { root.render(el); });

describe('UploadInlineCard', () => {
  it('is a progress bar with the bytes, the stage list and Cancel', async () => {
    const onCancel = vi.fn();
    await render(<UploadInlineCard snapshot={snap({ phase: 'sending', sent: 1.2 * 1024 * 1024, total: 2.4 * 1024 * 1024 })} name="passport.jpg" previewUrl="blob:p" color="#4F46E5" onCancel={onCancel} />);
    const bar = host.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(bar.getAttribute('aria-label')).toBe('Sending your document');
    expect(host.textContent).toContain('1.2 MB of 2.4 MB');
    expect(host.textContent).toContain('Sending your document (50%)');
    expect(host.textContent).toContain('Checking it can be read');
    expect(host.querySelector('[aria-live="polite"]')).not.toBeNull();
    const cancel = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!;
    expect(cancel.style.minHeight).toBe('44px');
    await act(async () => { cancel.click(); });
    expect(onCancel).toHaveBeenCalled();
  });

  it('is indeterminate while checking, with the hint', async () => {
    await render(<UploadInlineCard snapshot={snap({ phase: 'checking' })} name="bill.pdf" pdf longCheck color="#000" />);
    const bar = host.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.getAttribute('aria-busy')).toBe('true');
    expect(host.textContent).toContain('This can take up to 20 seconds');
    expect(host.textContent).toContain('PDF');
  });

  it('offers Keep waiting and Try again when very slow, Try again after a failure, Retake after a refusal', async () => {
    await render(<UploadInlineCard snapshot={snap({ phase: 'sending', sent: 1, total: 10 }, { slow: 2 })} name="x" color="#000" onRetry={() => {}} onKeepWaiting={() => {}} onCancel={() => {}} />);
    expect(host.textContent).toContain('Still sending. Keep waiting, or try again on a better connection.');
    expect(buttons()).toEqual(['Keep waiting', 'Try again', 'Cancel']);
    await render(<UploadInlineCard snapshot={snap({ phase: 'failed', reason: 'network', retryable: true })} name="x" color="#000" onRetry={() => {}} />);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't send this document. Your document is saved.");
    expect(buttons()).toEqual(['Try again']);
    await render(<UploadInlineCard snapshot={snap({ phase: 'needsRetake', reason: 'glare', message: 'Too much glare' })} name="x" color="#000" onRetake={() => {}} retakeLabel="Take it again" />);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('Too much glare');
    expect(buttons()).toEqual(['Take it again']);
  });

  it('offers Keep waiting but never Try again while the server checks', async () => {
    await render(<UploadInlineCard snapshot={snap({ phase: 'checking' }, { slow: 2 })} name="x" color="#000" onRetry={() => {}} onKeepWaiting={() => {}} onCancel={() => {}} />);
    expect(buttons()).toEqual(['Keep waiting', 'Cancel']);
    expect(host.textContent).toContain('This is taking longer than usual');
    expect(host.textContent).not.toContain('try again');
  });

  it('says the offline line while paused', async () => {
    await render(<UploadInlineCard snapshot={snap({ phase: 'paused' })} name="x" color="#000" />);
    expect(host.textContent).toContain("You're offline.");
  });
});

describe('UploadThumbnailTray', () => {
  it('shows each photo with its own state and the summary', async () => {
    const onRetake = vi.fn();
    const onRetry = vi.fn();
    const items = [
      { key: 1, url: 'blob:1', alt: 'Photo 1', snapshot: snap({ phase: 'done' }, { kind: 'door_photo' }) },
      { key: 2, url: 'blob:2', alt: 'Photo 2', snapshot: snap({ phase: 'sending', sent: 30, total: 100 }, { kind: 'door_photo' }) },
      { key: 3, url: 'blob:3', alt: 'Photo 3', snapshot: snap({ phase: 'needsRetake', reason: 'interior', message: 'Taken inside' }, { kind: 'door_photo' }) },
      { key: 4, url: 'blob:4', alt: 'Photo 4', snapshot: snap({ phase: 'failed', reason: 'network', retryable: true }, { kind: 'door_photo' }) },
    ];
    await render(<UploadThumbnailTray items={items} color="#000" onRetake={onRetake} onRetry={onRetry} onRemove={() => {}} removeLabel="Remove" />);
    expect(host.querySelectorAll('img').length).toBe(4);
    expect(host.querySelector('[data-state="done"]')).not.toBeNull();
    expect(host.querySelector('[data-state="sending"]')).not.toBeNull();
    expect(host.textContent).toContain('1 added');
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retake photo 3')!.click(); });
    expect(onRetake).toHaveBeenCalledWith(3);
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!.click(); });
    expect(onRetry).toHaveBeenCalledWith(4);
  });
});

describe('loader and buttons', () => {
  it('honours loader.style and loader.imageUrl', async () => {
    for (const style of ['spinner', 'dots', 'bar'] as const) {
      await render(<ThemeCtx.Provider value={{ ...LIGHT_THEME, loader: { style } }}><Spinner color="#000" /></ThemeCtx.Provider>);
      expect(host.querySelector(`[data-loader="${style}"]`)).not.toBeNull();
    }
    await render(<ThemeCtx.Provider value={{ ...LIGHT_THEME, loader: { imageUrl: 'https://cdn.example/loader.gif' } }}><Spinner color="#000" /></ThemeCtx.Provider>);
    expect(host.querySelector('img')!.getAttribute('src')).toBe('https://cdn.example/loader.gif');
  });

  it('a loading button is busy and cannot be pressed twice', async () => {
    const onClick = vi.fn();
    await render(<PrimaryButton color="#000" loading onClick={onClick}>Use these photos</PrimaryButton>);
    const b = host.querySelector('button')!;
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.disabled).toBe(true);
  });
});

describe('a Flow document the server refuses', () => {
  const doc: PendingAction = { kind: 'capture', capture: 'document', documentCategory: 'proof_of_address', documentTypes: ['Utility bill'], captureMethods: ['upload'] };
  const view: FlowRunView = {
    flowRun: { id: 'fr_1', state: 'in_progress', outcome: null, cursorStepId: 'poa', environment: 'production', pendingAction: doc },
    definitionSteps: [], stepRuns: [], branding: null,
  };
  const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
  const pick = async () => {
    const input = host.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['%PDF-1.7'], 'bill.pdf', { type: 'application/pdf' })] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  };

  it('asks for a retake in the flow instead of ending the run', async () => {
    const advance = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/documents')) return new Response(JSON.stringify({ document_id: 'd1', status: 'failed', reason: 'unreadable' }));
      if (url.includes('/advance')) { advance(); return new Response('{}'); }
      return new Response(JSON.stringify(view));
    }));
    const onError = vi.fn();
    await render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={onError} />);
    await settle();
    await pick();
    await settle();
    expect(onError).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/couldn't read that document/i);
    expect(host.textContent).toContain("We couldn't use that document");
    expect(buttons()).toContain('Choose a file');
  });

  it('a server error is retried quietly and never ends the run', async () => {
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/documents')) return ++n < 3 ? new Response(JSON.stringify({ error: 'boom', code: 'internal' }), { status: 500 }) : new Response(JSON.stringify({ document_id: 'd2', status: 'completed' }));
      if (url.includes('/advance')) return new Response(JSON.stringify({ ...view, flowRun: { ...view.flowRun, state: 'completed', outcome: 'APPROVE', pendingAction: null } }));
      return new Response(JSON.stringify(view));
    }));
    const onError = vi.fn();
    await render(<FlowRunner options={{ flowRunId: 'fr_1', sdkToken: 'tok' }} onResult={() => {}} onError={onError} />);
    await settle();
    await pick();
    await settle();
    expect(n).toBe(3);
    expect(onError).not.toHaveBeenCalled();
  });
});
