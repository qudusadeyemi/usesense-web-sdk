/**
 * DisputeSurface.tsx: the "This is wrong" picker and what follows it
 * (Human at Address 15.5). One screen: the five explanations, an optional
 * statement, Send. Then the outcome in the contract's words. Used from the
 * run's end screen and from a dispute link (CheckInApp).
 */

import { useEffect, useId, useRef, useState } from 'react';
import { txt } from '../flows/copy';
import {
  DISPUTE_EXPLANATIONS, DISPUTE_STATEMENT_MAX, disputeResultCopy, disputeResultFrom, explanationLabel,
  type DisputeAnswer, type DisputeExplanation, type DisputeResult,
} from './dispute';
import { PrimaryButton, SecondaryButton, useCopy, useTheme } from '../flows/ui';
import { IllustratedResult } from './illustrations/AddressIllustration';

export function DisputeSurface({ color, operator, onSend, onDone, onBack }: {
  color: string;
  /** The operator's name, for "Contact [Operator] for help". */
  operator?: string | null;
  /** Send the dispute; resolves with the 201 answer, rejects with a FlowError. */
  onSend: (body: { explanation: DisputeExplanation; statement?: string }) => Promise<DisputeAnswer>;
  /** Leave after the outcome. */
  onDone: (result: DisputeResult) => void;
  /** Leave the picker without sending. */
  onBack?: () => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const d = copy?.dispute;
  const [choice, setChoice] = useState<DisputeExplanation | ''>('');
  const [statement, setStatement] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DisputeResult | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const groupId = useId();
  const statementId = useId();
  useEffect(() => { headingRef.current?.focus(); }, []);

  if (result && result.kind !== 'failed') {
    const c = disputeResultCopy(result, operator, copy);
    return (
      <IllustratedResult art={result.kind === 'limit' ? 'error' : 'all_set'} color={color} title={c.title} subtitle={c.body}>
        <PrimaryButton color={color} onClick={() => onDone(result)}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
      </IllustratedResult>
    );
  }

  const send = async () => {
    if (!choice) { setError(txt(d?.pick, 'Choose what is wrong.')); return; }
    setSending(true);
    setError(null);
    const text = statement.trim().slice(0, DISPUTE_STATEMENT_MAX);
    try {
      const answer = await onSend({ explanation: choice, ...(text ? { statement: text } : {}) });
      setResult(disputeResultFrom(answer));
    } catch (e) {
      const r = disputeResultFrom(null, e);
      if (r.kind === 'failed') setError(disputeResultCopy(r, operator, copy).body);
      setResult(r);
    } finally {
      setSending(false);
    }
  };

  return (
    <section aria-labelledby={titleId} style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380, textAlign: 'left' }}>
      <div>
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={{ fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' }}>
          {txt(d?.title, 'What is wrong?')}
        </h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>
          {txt(d?.subtitle, 'Tell us and we will look at your address again.')}
        </p>
      </div>
      <fieldset aria-describedby={error ? `${groupId}-err` : undefined} style={{ border: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <legend style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>{txt(d?.title, 'What is wrong?')}</legend>
        {DISPUTE_EXPLANATIONS.map((e) => (
          <label key={e} style={{
            display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', minHeight: 44, boxSizing: 'border-box',
            border: `1px solid ${choice === e ? color : t.border}`, borderRadius: 12, background: t.card, color: t.fg, fontFamily: t.fontBody, fontSize: 15, cursor: 'pointer',
          }}>
            <input type="radio" name={groupId} value={e} checked={choice === e} disabled={sending}
              onChange={() => { setChoice(e); setError(null); }} style={{ accentColor: color, width: 18, height: 18 }} />
            {explanationLabel(e, d)}
          </label>
        ))}
      </fieldset>
      <label htmlFor={statementId} style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: t.fontBody, fontSize: 14 }}>
        <span style={{ fontWeight: 600, color: t.fg }}>{txt(d?.statement, 'Anything else we should know? (optional)')}</span>
        <textarea id={statementId} value={statement} maxLength={DISPUTE_STATEMENT_MAX} rows={4} disabled={sending}
          aria-describedby={`${statementId}-hint`} onChange={(e) => setStatement(e.target.value)}
          style={{ padding: '12px 14px', border: `1px solid ${t.border}`, borderRadius: 12, fontSize: 16, background: t.card, color: t.fg, fontFamily: t.fontBody, resize: 'vertical' }} />
        <span id={`${statementId}-hint`} style={{ color: t.muted, fontSize: 12 }}>
          {txt(d?.statementHint, 'Up to {max} characters.').replace('{max}', String(DISPUTE_STATEMENT_MAX))}
        </span>
      </label>
      {error && <p id={`${groupId}-err`} role="alert" style={{ margin: 0, color: t.destructive, fontFamily: t.fontBody, fontSize: 14 }}>{error}</p>}
      <PrimaryButton color={color} disabled={sending} onClick={() => void send()}>
        {sending ? txt(copy?.buttons?.submitting, 'Sending…') : txt(d?.send, 'Send')}
      </PrimaryButton>
      {onBack && <SecondaryButton disabled={sending} onClick={onBack}>{txt(copy?.buttons?.cancel, 'Cancel')}</SecondaryButton>}
    </section>
  );
}
