/**
 * ClaimDocumentSurface.tsx: a proof of address sent from a link, outside a
 * run (haa-phase45-contract.md, "Proof of address outside a run"): a
 * reviewer's request of kind `document`, or a dispute explained "That bill is
 * mine". One screen: what is collected (the consent words, recorded with the
 * upload), whose name is on it (optional), and the file. The file goes as it
 * is, a PDF included: the original bytes, so the file's own history can be
 * checked. No score or verdict comes back, so the screen only says it was
 * received, or asks for a clearer one.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { consentLocale } from './address';
import type { ClaimDocumentAnswer, ClaimDocumentUpload } from './address-token';
import { txt } from '../flows/copy';
import { FlowError } from '../flows/types';
import { PrimaryButton, useCopy, useTheme } from '../flows/ui';
import { AddressIllustration } from './illustrations/AddressIllustration';

/** The wording version and screen recorded with the `address.document` consent. */
export const CLAIM_DOCUMENT_TEXT_VERSION = 'web-document-1';
export const CLAIM_DOCUMENT_SCREEN = 'web/address/document';
/** The server's limit. */
export const CLAIM_DOCUMENT_MAX_BYTES = 12 * 1024 * 1024;
const TYPES = ['image/jpeg', 'image/png', 'application/pdf'];

const RELATIONS: [string, string][] = [
  ['self', 'Me'], ['spouse', 'My husband or wife'], ['parent', 'My parent'], ['landlord', 'My landlord'],
  ['employer', 'My employer'], ['association', 'An estate or residents\' association'], ['other', 'Someone else'],
];

/** The type a picked file is sent as, or null when the server would refuse it. */
export function claimDocumentType(file: { type?: string; name?: string }): string | null {
  if (file.type && TYPES.includes(file.type)) return file.type;
  const n = (file.name ?? '').toLowerCase();
  if (n.endsWith('.pdf')) return 'application/pdf';
  if (n.endsWith('.png')) return 'image/png';
  if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg';
  return null;
}

export function ClaimDocumentSurface({ color, onUpload, onDone }: {
  color: string;
  onUpload: (u: ClaimDocumentUpload) => Promise<ClaimDocumentAnswer>;
  /** Leave after it was received: `messageKey` for the host. */
  onDone: (messageKey: string) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const l = copy?.link;
  const [relation, setRelation] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [received, setReceived] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const relationId = useId();
  useEffect(() => { headingRef.current?.focus(); }, [received]);

  const pick = async (file: File) => {
    const type = claimDocumentType(file);
    if (!type) { setNotice(txt(l?.documentWrongType, 'Choose a photo (JPEG or PNG) or a PDF.')); return; }
    if (file.size > CLAIM_DOCUMENT_MAX_BYTES) { setNotice(txt(l?.documentTooLarge, 'That file is larger than 12 MB. Choose a smaller one.')); return; }
    setSending(true);
    setNotice(null);
    try {
      const r = await onUpload({
        file: file.type === type ? file : new Blob([file], { type }), fileName: file.name || 'document', captureMethod: 'upload',
        ...(relation ? { holderRelation: relation } : {}),
        consent: { textVersion: CLAIM_DOCUMENT_TEXT_VERSION, locale: consentLocale(), screenId: CLAIM_DOCUMENT_SCREEN },
      });
      if (r.status === 'received') setReceived(true);
      else setNotice(r.reason === 'incomplete'
        ? txt(copy?.errors?.documentIncomplete, 'That file did not upload completely. Check your connection and send it again.')
        : txt(l?.documentRetake, 'We could not read that document. Choose a clearer photo or the original PDF.'));
    } catch (e) {
      const code = e instanceof FlowError ? e.serverCode : undefined;
      setNotice(code === 'too_many_uploads' ? txt(l?.documentTooMany, 'No more documents can be sent for this request.')
        : code === 'document_not_requested' ? txt(l?.notRequested, 'This is not what was asked for')
        : code === 'payload_too_large' ? txt(l?.documentTooLarge, 'That file is larger than 12 MB. Choose a smaller one.')
        : txt(copy?.errors?.stepRefused, 'That did not go through. Please try again.'));
    } finally {
      setSending(false);
    }
  };

  const h1 = { fontSize: 24, fontWeight: 700, margin: 0, color: t.fg, fontFamily: t.fontDisplay, outline: 'none' } as const;
  if (received) {
    return (
      <section aria-labelledby={titleId} role="status" aria-live="polite" style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380 }}>
        <AddressIllustration name="all_set" color={color} />
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={h1}>{txt(l?.documentReceived, 'Document received')}</h1>
        <p style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 15 }}>{txt(l?.documentReceivedBody, 'We will look at it and let you know. You do not need to do anything else now.')}</p>
        <PrimaryButton color={color} onClick={() => onDone('document.received')}>{txt(copy?.buttons?.done, 'Done')}</PrimaryButton>
      </section>
    );
  }
  return (
    <section aria-labelledby={titleId} style={{ display: 'flex', flexDirection: 'column', gap: 14, width: '100%', maxWidth: 380, textAlign: 'left' }}>
      <div>
        <AddressIllustration name="bill" color={color} style={{ marginBottom: 14 }} />
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={h1}>{txt(l?.documentTitle, 'Send a proof of address')}</h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>
          {txt(l?.documentSubtitle, 'A recent bill or letter with your address on it. A PDF is best, as you received it.')}
        </p>
      </div>
      <label htmlFor={relationId} style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: t.fontBody, fontSize: 14 }}>
        <span style={{ fontWeight: 600, color: t.fg }}>{txt(l?.documentWhose, 'Whose name is on it? (optional)')}</span>
        <select id={relationId} value={relation} disabled={sending} onChange={(e) => setRelation(e.target.value)}
          style={{ padding: '12px 14px', border: `1px solid ${t.border}`, borderRadius: 12, fontSize: 16, background: t.card, color: t.fg, fontFamily: t.fontBody }}>
          <option value="">{txt(l?.documentWhoseUnset, 'Choose…')}</option>
          {RELATIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </label>
      <p role="note" style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 13 }}>
        {txt(l?.documentConsent, 'Sending it lets us store and check the document to confirm your address.')}
      </p>
      {notice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{notice}</p>}
      <input ref={fileRef} type="file" accept="image/jpeg,image/png,application/pdf" aria-label={txt(l?.documentChoose, 'Choose the document')} style={{ display: 'none' }}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) void pick(f); e.target.value = ''; }} />
      <PrimaryButton color={color} disabled={sending} onClick={() => fileRef.current?.click()}>
        {sending ? txt(copy?.buttons?.submitting, 'Sending…') : txt(l?.documentChoose, 'Choose the document')}
      </PrimaryButton>
    </section>
  );
}
