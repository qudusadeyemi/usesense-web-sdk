/**
 * ui.tsx: the upload patterns (UPLOAD-v1, SPEC section 3).
 *
 *   UploadInlineCard      one photo or file in a step: preview, name, size,
 *                         bar, "{sent} of {total}", the three-row stage list,
 *                         Cancel while sending, Try again or Retake after.
 *   UploadThumbnailTray   photos taken in a row: each thumbnail draws its own
 *                         state (ring, spin, amber, tick, red) and the line
 *                         under it sums them up.
 *   UploadBar             the bar itself: role="progressbar", indeterminate
 *                         while checking.
 *
 * Colours, radius, fonts, loader style and words come from the theme and the
 * `upload` copy group. Screen readers hear each stage and every 25%. Nothing
 * moves under reduced motion. Every target is at least 44 px.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { LOADER_CSS, Spinner, useCopy, useTheme } from '../flows/ui';
import type { FlowTheme } from '../flows/theme';
import type { UploadHandle, UploadSnapshot } from './queue';
import { formatBytes, itemWord, stageText, summaryLine, uploadText, type UploadCopy } from './copy';

/** Follow one item's snapshot. Null without a handle. */
export function useUploadSnapshot<R>(handle: UploadHandle<R> | null | undefined): UploadSnapshot<R> | null {
  const sub = (fn: () => void) => (handle ? handle.subscribe(fn) : () => {});
  const get = () => (handle ? handle.snapshot() : null);
  return useSyncExternalStore(sub, get, get);
}

/**
 * The words a screen reader hears for an item: each new stage, and each
 * quarter of the bytes (25, 50, 75%) while sending. Same text twice is not
 * repeated.
 */
export function announcementFor(prev: { phase: string; quarter: number } | null, s: UploadSnapshot, copy: UploadCopy | undefined, n?: number): { text: string | null; next: { phase: string; quarter: number } } {
  const phase = s.state.phase === 'retrying' ? 'sending' : s.state.phase;
  const quarter = s.state.phase === 'sending' && s.state.total > 0 ? Math.floor((s.state.sent / s.state.total) * 4) : 0;
  const next = { phase, quarter };
  if (!prev || prev.phase !== phase) return { text: stageText(copy, s, { n }) || null, next };
  if (phase === 'sending' && quarter > prev.quarter && quarter > 0 && quarter < 4) {
    return { text: `${uploadText(copy, 'sending', { item: itemWord(copy, s.kind) })} ${quarter * 25}%`, next };
  }
  return { text: null, next: prev };
}

/** The live region text for an item, as announcementFor decides. */
export function useUploadAnnouncement(s: UploadSnapshot | null, n?: number): string {
  const copy = useCopy()?.upload;
  const prev = useRef<{ phase: string; quarter: number } | null>(null);
  const [text, setText] = useState('');
  useEffect(() => {
    if (!s) return;
    const a = announcementFor(prev.current, s, copy, n);
    prev.current = a.next;
    if (a.text) setText(a.text);
  }, [s, copy, n]);
  return text;
}

/**
 * The bar. `value` 0..1 is determinate; null is indeterminate (checking,
 * or a size the transport cannot tell).
 */
export function UploadBar({ value, color, label, height = 6 }: { value: number | null; color: string; label: string; height?: number }) {
  const t = useTheme();
  const pct = value === null ? null : Math.max(0, Math.min(100, Math.round(value * 100)));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(pct === null ? { 'aria-busy': true } : { 'aria-valuenow': pct, 'aria-valuetext': `${pct}%` })}
      style={{ position: 'relative', width: '100%', height, borderRadius: height / 2, background: t.border, overflow: 'hidden' }}
    >
      <style>{LOADER_CSS}</style>
      {pct === null
        ? <span className="usesense-loader-slide" style={{ position: 'absolute', top: 0, bottom: 0, width: '40%', borderRadius: height / 2, background: color }} />
        : <span style={{ display: 'block', height: '100%', width: `${pct}%`, borderRadius: height / 2, background: color, transition: 'width 0.25s ease-out' }} />}
    </div>
  );
}

const TICK = '\u2713';

/** One row of the stage list. */
function StageRow({ state, label, t, color }: { state: 'done' | 'now' | 'next'; label: string; t: FlowTheme; color: string }) {
  return (
    <li style={{ display: 'flex', alignItems: 'center', gap: 8, color: state === 'next' ? t.muted : t.fg, fontSize: 13, fontFamily: t.fontBody }}>
      <span aria-hidden="true" style={{
        flex: '0 0 16px', width: 16, height: 16, borderRadius: '50%', boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 11, fontWeight: 700,
        background: state === 'done' ? t.success : 'transparent',
        color: state === 'done' ? t.primaryFg : color,
        border: state === 'done' ? 'none' : `2px solid ${state === 'now' ? color : t.border}`,
      }}>{state === 'done' ? TICK : ''}</span>
      <span>{label}</span>
    </li>
  );
}

/** A small text button with a 44 px target. */
function LinkButton({ onClick, children, tone, t }: { onClick: () => void; children: React.ReactNode; tone: string; t: FlowTheme }) {
  return (
    <button type="button" onClick={onClick} style={{
      minHeight: 44, minWidth: 44, padding: '0 12px', background: 'none', border: `1px solid ${t.border}`, borderRadius: t.buttonRadius,
      color: tone, fontFamily: t.fontBody, fontSize: 14, fontWeight: 600, cursor: 'pointer',
    }}>{children}</button>
  );
}

export interface UploadInlineCardProps {
  snapshot: UploadSnapshot | null;
  /** Shown as the file's name (a PDF's file name, or "Photo"). */
  name: string;
  /** An object URL of the image; omitted for a PDF. */
  previewUrl?: string | null;
  /** Draw the PDF tile instead of a thumbnail. */
  pdf?: boolean;
  /** Size of the file in bytes (before sending). */
  sizeBytes?: number;
  color: string;
  /** "This can take up to 20 seconds" for a proof of address PDF. */
  longCheck?: boolean;
  /** One line, no stage list: the location step's photo row. */
  compact?: boolean;
  /** Cancel while sending: back to the step, nothing lost. */
  onCancel?: () => void;
  /** Try again after a failure, or while very slow. */
  onRetry?: () => void;
  /** Retake after the server refused the content. */
  onRetake?: () => void;
  retakeLabel?: string;
  /** Keep waiting on a very slow upload. */
  onKeepWaiting?: () => void;
  /** False when the screen has its own live region for this item. */
  announce?: boolean;
}

/** One photo or file in a step, from preview to checked. */
export function UploadInlineCard(p: UploadInlineCardProps) {
  const t = useTheme();
  const copy = useCopy()?.upload;
  const s = p.snapshot;
  const said = useUploadAnnouncement(s);
  const phase = s?.state.phase ?? 'queued';
  const item = s ? itemWord(copy, s.kind) : uploadText(copy, 'itemPhoto');
  const total = s?.total || p.sizeBytes || 0;
  const sending = s?.state.phase === 'sending' ? s.state : null;
  const fraction = sending && sending.total > 0 ? sending.sent / sending.total : null;
  const bad = phase === 'failed' || phase === 'needsRetake';
  const sizeLine = sending && sending.total > 1024 * 1024
    ? uploadText(copy, 'sendingSize', { sent: formatBytes(sending.sent), total: formatBytes(sending.total) })
    : total > 0 ? formatBytes(total) : '';
  const stage = (which: 'ready' | 'sending' | 'checking'): 'done' | 'now' | 'next' => {
    const order = { queued: 0, preparing: 0, paused: 1, retrying: 1, sending: 1, checking: 2, done: 3, failed: 1, needsRetake: 2, cancelled: 0 } as const;
    const at = order[phase];
    const idx = which === 'ready' ? 0 : which === 'sending' ? 1 : 2;
    return at > idx ? 'done' : at === idx ? 'now' : 'next';
  };
  const pctText = fraction !== null ? ` (${Math.round(fraction * 100)}%)` : '';
  const hint = phase === 'checking'
    ? uploadText(copy, p.longCheck ? 'checkingHintLong' : 'checkingHint')
    : phase === 'paused' ? uploadText(copy, 'offline') : null;
  const slowLine = s && (phase === 'sending' || phase === 'checking') && s.slow > 0 ? uploadText(copy, s.slow === 2 && phase === 'sending' ? 'verySlow' : 'slow') : null;
  const showRetrying = s?.state.phase === 'retrying' && s.state.attempt >= 3;
  const message = s && bad ? stageText(copy, s) : null;
  const tile = 56;

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 10, width: '100%', boxSizing: 'border-box', textAlign: 'left',
      padding: 12, border: `1px solid ${bad ? t.destructive : t.border}`, borderRadius: t.radius, background: t.card, fontFamily: t.fontBody,
    }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
        {p.pdf || !p.previewUrl ? (
          <span aria-hidden="true" style={{
            flex: `0 0 ${tile}px`, width: tile, height: tile, borderRadius: Math.min(8, t.radius), background: t.bg, border: `1px solid ${t.border}`,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700, color: t.destructive, fontFamily: t.fontDisplay,
          }}>{p.pdf ? 'PDF' : ''}</span>
        ) : (
          <span style={{ position: 'relative', flex: `0 0 ${tile}px`, width: tile, height: tile }}>
            <img src={p.previewUrl} alt="" style={{ width: tile, height: tile, objectFit: 'cover', borderRadius: Math.min(8, t.radius), border: `1px solid ${t.border}` }} />
            {phase === 'done' && <span aria-hidden="true" style={badge(t.success, t.primaryFg)}>{TICK}</span>}
            {bad && <span aria-hidden="true" style={badge(t.destructive, t.primaryFg)}>!</span>}
          </span>
        )}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: 14, fontWeight: 600, color: t.fg, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.name}</span>
          <span style={{ fontSize: 12, color: t.muted }}>
            {phase === 'done' ? stageText(copy, s!) : sizeLine}
          </span>
          {!bad && phase !== 'done' && phase !== 'cancelled' && (
            <UploadBar
              value={phase === 'checking' || phase === 'preparing' || phase === 'queued' || (sending && fraction === null) ? null : fraction ?? 0}
              color={phase === 'paused' ? t.warning : p.color}
              label={s ? stageText(copy, s) : uploadText(copy, 'preparing')}
            />
          )}
        </div>
      </div>

      {p.compact ? (
        !bad && phase !== 'done' ? (
          <span style={{ fontSize: 13, color: phase === 'paused' ? t.warning : t.muted }}>
            {s ? stageText(copy, s) : uploadText(copy, 'preparing')}{phase === 'sending' ? pctText : ''}
          </span>
        ) : null
      ) : !bad && phase !== 'done' && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <StageRow t={t} color={p.color} state={stage('ready')} label={uploadText(copy, 'preparing')} />
          <StageRow t={t} color={p.color} state={stage('sending')} label={`${uploadText(copy, 'sending', { item })}${phase === 'sending' ? pctText : ''}`} />
          <StageRow t={t} color={p.color} state={stage('checking')} label={uploadText(copy, s && (s.kind === 'document' || s.kind === 'proof_of_address') ? 'checking' : 'checkingPhoto')} />
        </ul>
      )}

      {hint && !p.compact && <span style={{ fontSize: 12, color: phase === 'paused' ? t.warning : t.muted }}>{hint}</span>}
      {showRetrying && <span style={{ fontSize: 12, color: t.muted }}>{uploadText(copy, 'slow')}</span>}
      {slowLine && <span style={{ fontSize: 12, color: t.warning }}>{slowLine}</span>}
      {message && <p role="alert" style={{ margin: 0, fontSize: 14, color: t.fg }}>{message}</p>}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
        {s?.slow === 2 && (phase === 'sending' || phase === 'checking') && p.onKeepWaiting && <LinkButton t={t} tone={t.fg} onClick={p.onKeepWaiting}>{uploadText(copy, 'keepWaiting')}</LinkButton>}
        {/* Try again only while the body is still going out: once checking, the server is working on it. */}
        {s?.slow === 2 && phase === 'sending' && p.onRetry && <LinkButton t={t} tone={p.color} onClick={p.onRetry}>{uploadText(copy, 'retry')}</LinkButton>}
        {phase === 'failed' && p.onRetry && <LinkButton t={t} tone={p.color} onClick={p.onRetry}>{uploadText(copy, 'retry')}</LinkButton>}
        {phase === 'needsRetake' && p.onRetake && <LinkButton t={t} tone={p.color} onClick={p.onRetake}>{p.retakeLabel ?? uploadText(copy, 'retake', { n: 1 })}</LinkButton>}
        {(phase === 'queued' || phase === 'preparing' || phase === 'sending' || phase === 'retrying' || phase === 'paused' || phase === 'checking') && p.onCancel && (
          <LinkButton t={t} tone={t.fg} onClick={p.onCancel}>{uploadText(copy, 'cancel')}</LinkButton>
        )}
      </div>
      {p.announce !== false && <div role="status" aria-live="polite" style={visuallyHidden}>{said}</div>}
    </div>
  );
}

function badge(bg: string, fg: string): React.CSSProperties {
  return {
    position: 'absolute', right: -4, bottom: -4, width: 20, height: 20, borderRadius: '50%', background: bg, color: fg,
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 700,
  };
}

const visuallyHidden: React.CSSProperties = {
  position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0,
};

/** One thumbnail of the tray. */
export interface TrayItem {
  key: string | number;
  url: string;
  alt: string;
  snapshot: UploadSnapshot | null;
}

/** The ring around a thumbnail while sending: the bytes as an arc. */
function Ring({ fraction, color, track, size }: { fraction: number; color: string; track: string; size: number }) {
  const r = size / 2 - 3;
  const c = 2 * Math.PI * r;
  return (
    <svg aria-hidden="true" width={size} height={size} style={{ position: 'absolute', inset: 0 }}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={track} strokeWidth={3} />
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={3} strokeLinecap="round"
        strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0, Math.min(1, fraction)))} transform={`rotate(-90 ${size / 2} ${size / 2})`} style={{ transition: 'stroke-dashoffset 0.25s ease-out' }} />
    </svg>
  );
}

/**
 * Photos taken in a row. Each keeps its own state; the person can keep
 * shooting while others send. `onRetake` removes a refused or failed photo
 * so it can be taken again; `onRetry` sends a failed one again.
 */
export function UploadThumbnailTray({ items, color, onRetake, onRetry, onRemove, removeLabel, disabled, announce = true }: {
  items: TrayItem[];
  /** False when the screen has its own live region for the outcomes. */
  announce?: boolean;
  color: string;
  onRetake?: (key: TrayItem['key']) => void;
  onRetry?: (key: TrayItem['key']) => void;
  onRemove?: (key: TrayItem['key']) => void;
  removeLabel?: string;
  disabled?: boolean;
}) {
  const t = useTheme();
  const copy = useCopy()?.upload;
  const snaps = items.map((i) => i.snapshot).filter((s): s is UploadSnapshot => s !== null);
  const [said, setSaid] = useState('');
  const prev = useRef(new Map<string | number, { phase: string; quarter: number }>());
  useEffect(() => {
    items.forEach((i, idx) => {
      if (!i.snapshot) return;
      const a = announcementFor(prev.current.get(i.key) ?? null, i.snapshot, copy, idx + 1);
      prev.current.set(i.key, a.next);
      // In a set, only the outcomes and the offline pause are read out.
      const p = i.snapshot.state.phase;
      if (a.text && (p === 'done' || p === 'failed' || p === 'needsRetake' || p === 'paused')) setSaid(a.text);
    });
  }, [items, copy]);
  if (items.length === 0) return null;
  const size = 72;
  const offline = snaps.some((s) => s.state.phase === 'paused');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%' }}>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {items.map((i, idx) => {
          const s = i.snapshot;
          const p = s?.state.phase ?? 'queued';
          const bad = p === 'failed' || p === 'needsRetake';
          const frac = s?.state.phase === 'sending' && s.state.total > 0 ? s.state.sent / s.state.total : null;
          const n = idx + 1;
          return (
            <li key={i.key} style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center', width: size + 8 }}>
              <span style={{ position: 'relative', width: size, height: size, display: 'inline-block' }} data-state={p}>
                <img src={i.url} alt={i.alt} style={{ position: 'absolute', inset: 4, width: size - 8, height: size - 8, objectFit: 'cover', borderRadius: Math.min(10, t.radius) }} />
                {p === 'sending' && frac !== null && <Ring fraction={frac} color={color} track={`${t.border}`} size={size} />}
                {(p === 'queued' || p === 'preparing' || p === 'checking' || p === 'retrying' || (p === 'sending' && frac === null)) && (
                  <span style={{ position: 'absolute', right: -2, bottom: -2, background: t.bg, borderRadius: '50%', padding: 2, lineHeight: 0 }}><Spinner color={color} size={18} /></span>
                )}
                {p === 'paused' && <span aria-hidden="true" style={{ position: 'absolute', inset: 0, borderRadius: Math.min(12, t.radius + 2), border: `3px solid ${t.warning}` }} />}
                {p === 'done' && <span aria-hidden="true" style={badge(t.success, t.primaryFg)}>{TICK}</span>}
                {bad && <span aria-hidden="true" style={{ ...badge(t.destructive, t.primaryFg), border: 'none' }}>!</span>}
                {bad && <span aria-hidden="true" style={{ position: 'absolute', inset: 0, borderRadius: Math.min(12, t.radius + 2), border: `3px solid ${t.destructive}` }} />}
              </span>
              {p === 'needsRetake' && onRetake && (
                <button type="button" disabled={disabled} onClick={() => onRetake(i.key)} style={smallBtn(t, color)}>{uploadText(copy, 'retake', { n })}</button>
              )}
              {p === 'failed' && onRetry && (
                <button type="button" disabled={disabled} onClick={() => onRetry(i.key)} style={smallBtn(t, color)}>{uploadText(copy, 'retry')}</button>
              )}
              {p !== 'needsRetake' && onRemove && (
                <button type="button" disabled={disabled} onClick={() => onRemove(i.key)} aria-label={`${removeLabel ?? 'Remove'} ${n}`} style={smallBtn(t, t.fg)}>{removeLabel ?? 'Remove'}</button>
              )}
            </li>
          );
        })}
      </ul>
      {items.some((i) => i.snapshot?.state.phase === 'needsRetake' || i.snapshot?.state.phase === 'failed') && (
        <ul style={{ margin: 0, paddingLeft: 18, color: t.fg, fontFamily: t.fontBody, fontSize: 13 }}>
          {items.map((i, idx) => (i.snapshot && (i.snapshot.state.phase === 'needsRetake' || i.snapshot.state.phase === 'failed'))
            ? <li key={i.key} role="alert">{i.alt}: {stageText(copy, i.snapshot, { n: idx + 1 })}</li> : null)}
        </ul>
      )}
      <span style={{ fontSize: 13, color: offline ? t.warning : t.muted, fontFamily: t.fontBody }}>
        {offline ? uploadText(copy, 'offline') : summaryLine(copy, snaps)}
      </span>
      {announce && <div role="status" aria-live="polite" style={visuallyHidden}>{said}</div>}
    </div>
  );
}

function smallBtn(t: FlowTheme, tone: string): React.CSSProperties {
  return {
    minHeight: 44, padding: '0 6px', background: 'none', border: 'none', color: tone, textDecoration: 'underline',
    cursor: 'pointer', fontFamily: t.fontBody, fontSize: 12, fontWeight: 600,
  };
}
