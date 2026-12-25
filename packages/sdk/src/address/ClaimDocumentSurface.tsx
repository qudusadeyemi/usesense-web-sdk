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
import type { UploadRequestOptions } from '../flows/client';
import { sharedUploadQueue, UploadRetakeError, type UploadHandle } from '../upload/queue';
import { UploadInlineCard, useUploadSnapshot } from '../upload/ui';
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

/** Server codes after which sending the same file again cannot help. */
const FINAL_CODES = new Set(['too_many_uploads', 'document_not_requested']);

export function ClaimDocumentSurface({ color, onUpload, onDone }: {
  color: string;
  /** One attempt; `attempt` carries the upload queue's signal, key and progress. */
  onUpload: (u: ClaimDocumentUpload, attempt?: UploadRequestOptions) => Promise<ClaimDocumentAnswer>;
  /** Leave after it was received: `messageKey` for the host. */
  onDone: (messageKey: string) => void;
}) {
  const t = useTheme();
  const copy = useCopy();
  const l = copy?.link;
  const [relation, setRelation] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [received, setReceived] = useState(false);
  // The file on its way: the card shows it (a preview, its name and size) from the moment it is picked.
  const [upload, setUpload] = useState<{ handle: UploadHandle<ClaimDocumentAnswer>; name: string; size: number; previewUrl: string | null; pdf: boolean } | null>(null);
  const snap = useUploadSnapshot(upload?.handle);
  const fileRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const relationId = useId();
  useEffect(() => { headingRef.current?.focus(); }, [received]);
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  useEffect(() => () => {
    const u = uploadRef.current;
    if (u?.previewUrl) { try { URL.revokeObjectURL(u.previewUrl); } catch { /* gone */ } }
    if (u && u.handle.snapshot().state.phase !== 'done') u.handle.cancel();
  }, []);

  // Received: the done screen. A refusal that sending again cannot fix: back, with why.
  useEffect(() => {
    if (!snap) return;
    if (snap.state.phase === 'done') setReceived(true);
    if (snap.state.phase === 'failed') {
      const code = (snap.error as FlowError | undefined)?.serverCode;
      if (code && FINAL_CODES.has(code)) {
        setNotice(code === 'too_many_uploads' ? txt(l?.documentTooMany, 'No more documents can be sent for this request.') : txt(l?.notRequested, 'This is not what was asked for'));
        clear();
      }
    }
  }, [snap?.state.phase]);

  const clear = () => {
    const u = uploadRef.current;
    if (u?.previewUrl) { try { URL.revokeObjectURL(u.previewUrl); } catch { /* gone */ } }
    setUpload(null);
  };

  const pick = (file: File) => {
    const type = claimDocumentType(file);
    if (!type) { setNotice(txt(l?.documentWrongType, 'Choose a photo (JPEG or PNG) or a PDF.')); return; }
    if (file.size > CLAIM_DOCUMENT_MAX_BYTES) { setNotice(txt(l?.documentTooLarge, 'That file is larger than 12 MB. Choose a smaller one.')); return; }
    setNotice(null);
    const pdf = type === 'application/pdf';
    const body: ClaimDocumentUpload = {
      // The original bytes, a PDF included, so the file's own history can be checked.
      file: file.type === type ? file : new Blob([file], { type }), fileName: file.name || 'document', captureMethod: 'upload',
      ...(relation ? { holderRelation: relation } : {}),
      consent: { textVersion: CLAIM_DOCUMENT_TEXT_VERSION, locale: consentLocale(), screenId: CLAIM_DOCUMENT_SCREEN },
    };
    const handle = sharedUploadQueue().add<undefined, ClaimDocumentAnswer>({
      kind: 'proof_of_address',
      send: async (_p, a) => {
        let r: ClaimDocumentAnswer;
        try {
          r = await onUpload(body, { signal: a.signal, idempotencyKey: a.idempotencyKey, onProgress: a.onProgress, onBodySent: a.onBodySent });
        } catch (e) {
          if (e instanceof FlowError && e.serverCode === 'payload_too_large') throw new UploadRetakeError('too_large', txt(l?.documentTooLarge, 'That file is larger than 12 MB. Choose a smaller one.'));
          throw e;
        }
        if (r.status === 'received') return r;
        // Cut short in transit: the file was fine, send it again (the route honours Idempotency-Key).
        if (r.reason === 'incomplete') throw Object.assign(new Error(txt(copy?.errors?.documentIncomplete, 'That file did not upload completely. Check your connection and send it again.')), { status: 503, serverCode: 'incomplete' });
        throw new UploadRetakeError(r.reason ?? 'unreadable', txt(l?.documentRetake, 'We could not read that document. Choose a clearer photo or the original PDF.'));
      },
    });
    const previous = uploadRef.current;
    if (previous?.previewUrl) { try { URL.revokeObjectURL(previous.previewUrl); } catch { /* gone */ } }
    let previewUrl: string | null = null;
    if (!pdf) { try { previewUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null; } catch { previewUrl = null; } }
    setUpload({ handle, name: file.name || 'document', size: file.size, previewUrl, pdf });
  };

  const phase = snap?.state.phase;
  const sending = upload !== null && phase !== 'cancelled';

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
        {!sending && <AddressIllustration name="bill" color={color} style={{ marginBottom: 14 }} />}
        <h1 id={titleId} ref={headingRef} tabIndex={-1} style={h1}>{txt(l?.documentTitle, 'Send a proof of address')}</h1>
        <p style={{ color: t.muted, margin: '6px 0 0', fontFamily: t.fontBody, fontSize: 15 }}>
          {txt(l?.documentSubtitle, 'A recent bill or letter with your address on it. A PDF is best, as you received it.')}
        </p>
      </div>
      <label htmlFor={relationId} style={{ display: 'flex', flexDirection: 'column', gap: 6, fontFamily: t.fontBody, fontSize: 14 }}>
        <span style={{ fontWeight: 600, color: t.fg }}>{txt(l?.documentWhose, 'Whose name is on it? (optional)')}</span>
        <select id={relationId} value={relation} disabled={sending} onChange={(e) => setRelation(e.target.value)}
          style={{ padding: '12px 14px', minHeight: 48, border: `1px solid ${t.border}`, borderRadius: 12, fontSize: 16, background: t.card, color: t.fg, fontFamily: t.fontBody }}>
          <option value="">{txt(l?.documentWhoseUnset, 'Choose…')}</option>
          {RELATIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </label>
      <p role="note" style={{ margin: 0, color: t.muted, fontFamily: t.fontBody, fontSize: 13 }}>
        {txt(l?.documentConsent, 'Sending it lets us store and check the document to confirm your address.')}
      </p>
      {notice && <p role="alert" style={{ margin: 0, color: t.warning, fontFamily: t.fontBody, fontSize: 14 }}>{notice}</p>}
      {sending && upload && (
        // The preview and its progress, from the moment the file is picked.
        <UploadInlineCard
          snapshot={snap}
          name={upload.name}
          previewUrl={upload.previewUrl}
          pdf={upload.pdf}
          sizeBytes={upload.size}
          color={color}
          longCheck={upload.pdf}
          onCancel={() => { upload.handle.cancel(); clear(); }}
          onRetry={() => upload.handle.retry()}
          onKeepWaiting={() => upload.handle.keepWaiting()}
          onRetake={() => { clear(); fileRef.current?.click(); }}
          retakeLabel={txt(l?.documentChoose, 'Choose the document')}
        />
      )}
      <input ref={fileRef} type="file" accept="image/jpeg,image/png,application/pdf" aria-label={txt(l?.documentChoose, 'Choose the document')} style={{ display: 'none' }}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = ''; }} />
      {!sending && (
        <PrimaryButton color={color} onClick={() => fileRef.current?.click()}>
          {txt(l?.documentChoose, 'Choose the document')}
        </PrimaryButton>
      )}
    </section>
  );
}
