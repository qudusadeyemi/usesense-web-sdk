/**
 * ui.tsx: the runner's shared presentation pieces.
 *
 * The theme and copy contexts, the buttons, the form field row and the small
 * form helpers every surface uses. Moved here unchanged from FlowRunner.tsx so
 * the capture surfaces that live in their own files (address, check-in, door)
 * draw with exactly the same pieces as the rest of the runner.
 */

import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { LIGHT_THEME, type FlowTheme } from './theme';
import type { FlowCopy } from './copy';
import type { FormField } from './types';
import type { PrimerTokens } from '../components/FacePrimer';

// Active theme, provided once at the top of the runner and read by every
// presentational component via useTheme(). Defaults to LIGHT_THEME so any
// component rendered outside the provider (defensive) still has tokens.
export const ThemeCtx = createContext<FlowTheme>(LIGHT_THEME);
export function useTheme(): FlowTheme {
  return useContext(ThemeCtx);
}

// Active white-label copy, resolved once at the top of the runner (SDK-init
// copy over server branding copy) and read by every surface via useCopy().
// Defaults to undefined so each txt() call falls back to its built-in default.
export const CopyCtx = createContext<FlowCopy | undefined>(undefined);
export function useCopy(): FlowCopy | undefined {
  return useContext(CopyCtx);
}

// Normalise a heterogeneous fields array: a plain string becomes a minimal
// FormField (text input with humanised label); a FormField object passes
// through. Mirrors the server-side normaliseFormFields in the watchtower
// repo so client and server agree on the rendered shape.
export function normaliseField(entry: string | FormField): FormField {
  if (typeof entry !== 'string') return entry;
  return { key: entry, type: 'text', label: humanise(entry), required: true };
}

/**
 * Client-side echo of the server's form-validation rules (RE2 pattern, length,
 * numeric/date range). The server is still authoritative — these checks just
 * give the subject inline feedback before a round-trip.
 */
export function validateFieldValue(field: FormField, raw: string | boolean): string | null {
  const required = field.required !== false;
  const isBlank = typeof raw === 'boolean' ? false : raw === undefined || raw === null || String(raw).trim() === '';
  if (isBlank) return required ? `${field.label ?? field.key} is required` : null;
  const v = field.validators ?? {};
  const fail = (msg: string) => v.error_message ?? msg;
  if (typeof raw === 'string') {
    if (v.pattern) {
      try { if (!new RegExp(v.pattern).test(raw)) return fail(`${field.label ?? field.key} is not in the expected format`); } catch { /* trust server */ }
    }
    if (v.min_length !== undefined && raw.length < v.min_length) return fail(`Must be at least ${v.min_length} characters`);
    if (v.max_length !== undefined && raw.length > v.max_length) return fail(`Must be at most ${v.max_length} characters`);
  }
  if (field.type === 'number') {
    const n = Number(raw);
    if (Number.isNaN(n)) return fail(`${field.label ?? field.key} must be a number`);
    if (typeof v.min === 'number' && n < v.min) return fail(`Must be at least ${v.min}`);
    if (typeof v.max === 'number' && n > v.max) return fail(`Must be at most ${v.max}`);
  }
  if (field.type === 'date' && typeof raw === 'string') {
    if (typeof v.min === 'string' && raw < v.min) return fail(`Must be on or after ${v.min}`);
    if (typeof v.max === 'string' && raw > v.max) return fail(`Must be on or before ${v.max}`);
  }
  return null;
}

export function FieldRow({ field, value, error, color, busy, onChange }: {
  field: FormField; value: string | boolean; error: string | undefined;
  color: string; busy: boolean; onChange: (v: string | boolean) => void;
}) {
  const t = useTheme();
  const label = field.label ?? humanise(field.key);
  const required = field.required !== false;
  const [focused, setFocused] = useState(false);
  // An error is tied to its control and announced when it appears.
  const errorId = useId();
  const invalidProps = error ? { 'aria-invalid': true, 'aria-describedby': errorId } as const : {};
  const borderColor = error ? t.destructive : focused ? color : t.border;
  const inputStyle: React.CSSProperties = {
    padding: '12px 14px', border: `1px solid ${borderColor}`, borderRadius: 12, fontSize: 16, width: '100%', boxSizing: 'border-box',
    background: t.card, color: t.fg, fontFamily: t.fontBody, outline: 'none',
    boxShadow: focused && !error ? `0 0 0 3px ${color}33` : 'none', transition: 'border-color 0.15s, box-shadow 0.15s',
  };
  const focusProps = {
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
  };
  const wrap = (input: React.ReactNode) => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 14, fontFamily: t.fontBody }}>
      <span style={{ fontWeight: 600, color: t.fg }}>{label}{required && <span style={{ color: t.destructive }}> *</span>}</span>
      {input}
      {field.hint && !error && <span style={{ color: t.muted, fontSize: 12 }}>{field.hint}</span>}
      {error && <span id={errorId} role="alert" style={{ color: t.destructive, fontSize: 12 }}>{error}</span>}
    </label>
  );

  if (field.type === 'country') {
    return wrap(
      <select disabled={busy} style={inputStyle} value={(value as string) ?? ''} {...focusProps} {...invalidProps} onChange={(e) => onChange(e.target.value)}>
        <option value="">{field.placeholder ?? 'Select a country…'}</option>
        {(field.allowed_countries ?? []).map((iso) => <option key={iso} value={iso}>{iso}</option>)}
      </select>,
    );
  }
  if (field.type === 'select') {
    return wrap(
      <select disabled={busy} style={inputStyle} value={(value as string) ?? ''} {...focusProps} {...invalidProps} onChange={(e) => onChange(e.target.value)}>
        <option value="">{field.placeholder ?? 'Select…'}</option>
        {(field.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>,
    );
  }
  if (field.type === 'checkbox') {
    return (
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 14, fontFamily: t.fontBody, background: t.card, border: `1px solid ${t.border}`, borderRadius: 12, padding: '12px 14px' }}>
        <input type="checkbox" disabled={busy} checked={value === true} style={{ accentColor: color, marginTop: 3, width: 16, height: 16 }}
          {...invalidProps} onChange={(e) => onChange(e.target.checked)} />
        <span style={{ flex: 1, color: t.fg }}>
          {label}{required && <span style={{ color: t.destructive }}> *</span>}
          {field.hint && !error && <span style={{ display: 'block', color: t.muted, fontSize: 12, marginTop: 2 }}>{field.hint}</span>}
          {error && <span id={errorId} role="alert" style={{ display: 'block', color: t.destructive, fontSize: 12, marginTop: 2 }}>{error}</span>}
        </span>
      </label>
    );
  }

  const inputType: React.HTMLInputTypeAttribute = field.type === 'date' ? 'date'
    : field.type === 'email' ? 'email'
    : field.type === 'tel' ? 'tel'
    : field.type === 'number' ? 'number'
    : 'text';
  const inputMode: React.HTMLAttributes<HTMLInputElement>['inputMode'] = field.type === 'tel' ? 'tel' : field.type === 'number' ? 'numeric' : undefined;
  return wrap(
    <input
      style={inputStyle}
      type={inputType}
      inputMode={inputMode}
      maxLength={field.validators?.max_length}
      placeholder={field.placeholder}
      value={(value as string) ?? ''}
      {...focusProps}
      {...invalidProps}
      onChange={(e) => onChange(e.target.value)}
      disabled={busy}
    />,
  );
}

export function Centered({ title, subtitle, illustration, children }: {
  title: string; subtitle?: string;
  /** Page art above the title (decorative; see ui/illustration). */
  illustration?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const t = useTheme();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, maxWidth: 380, textAlign: 'center', ...(illustration ? { width: '100%' } : {}) }}>
      {illustration}
      <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, letterSpacing: '-0.01em' }}>{title}</h1>
      {subtitle && <p style={{ color: t.muted, margin: 0, fontFamily: t.fontBody, fontSize: 15 }}>{subtitle}</p>}
      {children && <div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%' }}>{children}</div>}
    </div>
  );
}

/**
 * An outcome screen whose heading takes focus when it appears or changes, so
 * a screen reader reads the outcome out instead of losing its place.
 */
export function ResultFocus({ title, subtitle, illustration, children }: {
  title: string; subtitle: string;
  /** Page art above the title, outside the live region (only the words are read out). */
  illustration?: React.ReactNode;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = ref.current?.querySelector<HTMLElement>('h1');
    h?.setAttribute('tabindex', '-1');
    h?.focus();
  }, [title]);
  const focus = <div ref={ref} role="status" aria-live="polite"><Centered title={title} subtitle={subtitle}>{children}</Centered></div>;
  if (!illustration) return focus;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 380 }}>
      {illustration}
      {focus}
    </div>
  );
}

export function PrimaryButton({ color, disabled, onClick, children }: { color: string; disabled?: boolean; onClick?: () => void; children: React.ReactNode }) {
  const t = useTheme();
  return (
    <button onClick={onClick} disabled={disabled} type={onClick ? 'button' : 'submit'} style={{
      background: t.buttonStyle === 'outline' ? 'transparent' : color,
      color: t.buttonStyle === 'outline' ? color : t.primaryFg,
      border: t.buttonStyle === 'outline' ? `1.5px solid ${color}` : 'none',
      borderRadius: t.buttonRadius, padding: '14px 16px',
      fontSize: 16, fontWeight: 600, fontFamily: t.fontBody, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1, width: '100%',
    }}>{children}</button>
  );
}

export function SecondaryButton({ onClick, disabled, children }: { onClick?: () => void; disabled?: boolean; children: React.ReactNode }) {
  const t = useTheme();
  return (
    <button onClick={onClick} disabled={disabled} type="button" style={{
      background: t.card, color: t.fg, border: `1px solid ${t.border}`, borderRadius: t.buttonRadius, padding: '14px 16px',
      fontSize: 16, fontWeight: 600, fontFamily: t.fontBody, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1, width: '100%',
    }}>{children}</button>
  );
}

export function Spinner({ color }: { color: string }) {
  const t = useTheme();
  // A custom loader asset (GIF / animated SVG) overrides the built-in spinner.
  if (t.loader?.imageUrl) {
    return <img src={t.loader.imageUrl} alt="Loading" style={{ width: 48, height: 48, objectFit: 'contain' }} />;
  }
  return (
    <div style={{
      width: 32, height: 32, border: `3px solid ${color}20`, borderTopColor: color,
      borderRadius: '50%', animation: 'usesense-flow-spin 0.9s linear infinite',
    }}>
      <style>{`@keyframes usesense-flow-spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

export function humanise(s: string): string {
  return s.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** FlowTheme -> the shared primer's tokens. */
export function primerTokens(t: FlowTheme, primary: string): PrimerTokens {
  return {
    bg: t.bg, fg: t.fg, muted: t.muted, border: t.border, primary, primaryFg: t.primaryFg,
    fontDisplay: t.fontDisplay, fontBody: t.fontBody, buttonRadius: t.buttonRadius, buttonStyle: t.buttonStyle,
    backgroundImage: t.backgroundImage,
  };
}
