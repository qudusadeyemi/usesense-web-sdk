/**
 * copy.ts: the words of every upload (UPLOAD-v1, SPEC section 4), the same
 * keys and defaults on iOS, Android and web. Customers override them under
 * `copy.upload`, like every other group.
 */

import type { UploadSnapshot } from './queue';
import type { UploadKind } from './events';

/** The `upload` copy group. `{item}`, `{n}`, `{sent}`, `{total}`, `{added}`, `{sending}`, `{waiting}` placeholders. */
export interface UploadCopy {
  preparing?: string;
  sending?: string;
  sendingSize?: string;
  checking?: string;
  checkingPhoto?: string;
  checkingHint?: string;
  checkingHintLong?: string;
  added?: string;
  documentAdded?: string;
  slow?: string;
  verySlow?: string;
  keepWaiting?: string;
  offline?: string;
  failed?: string;
  retry?: string;
  retake?: string;
  cancel?: string;
  waiting?: string;
  summary?: string;
  itemPhoto?: string;
  itemDocument?: string;
  itemScan?: string;
}

/** The shipped defaults (SPEC section 4). */
export const UPLOAD_COPY_DEFAULTS: Required<UploadCopy> = {
  preparing: 'Getting your photo ready',
  sending: 'Sending your {item}',
  sendingSize: '{sent} of {total}',
  checking: 'Checking it can be read',
  checkingPhoto: 'Checking your photo',
  checkingHint: 'Usually under 10 seconds',
  checkingHintLong: 'This can take up to 20 seconds',
  added: 'Photo {n} added',
  documentAdded: 'Document received',
  slow: 'This is taking longer than usual',
  verySlow: 'Still sending. Keep waiting, or try again on a better connection.',
  keepWaiting: 'Keep waiting',
  offline: "You're offline. Your photos are saved and will send when you're back online.",
  failed: "Couldn't send this {item}. Your {item} is saved.",
  retry: 'Try again',
  retake: 'Retake photo {n}',
  cancel: 'Cancel',
  waiting: 'Finishing your uploads',
  summary: '{added} added · {sending} sending · {waiting} waiting',
  itemPhoto: 'photo',
  itemDocument: 'document',
  itemScan: 'scan',
};

/** One upload string: the override when it is not blank, else the default, placeholders filled. */
export function uploadText(copy: UploadCopy | undefined, key: keyof UploadCopy, vars: Record<string, string | number> = {}): string {
  const o = copy?.[key];
  let s = o != null && o.trim().length > 0 ? o : UPLOAD_COPY_DEFAULTS[key];
  for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** The item word for a kind: photo, document or scan. */
export function itemWord(copy: UploadCopy | undefined, kind: UploadKind): string {
  if (kind === 'document' || kind === 'proof_of_address') return uploadText(copy, 'itemDocument');
  if (kind === 'face_scan' || kind === 'video' || kind === 'door_keyframe') return uploadText(copy, 'itemScan');
  return uploadText(copy, 'itemPhoto');
}

/** Bytes for people: "860 KB", "2.4 MB". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Whole percent of an item's bytes while sending; null when the size is unknown. */
export function sendingPercent(s: Pick<UploadSnapshot, 'state'>): number | null {
  if (s.state.phase !== 'sending' || s.state.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((s.state.sent / s.state.total) * 100)));
}

/**
 * The tray's summary line: "1 added · 1 sending (62%) · 1 waiting". The
 * percent is the bytes of everything sending.
 */
export function summaryLine(copy: UploadCopy | undefined, items: Pick<UploadSnapshot, 'state'>[]): string {
  let added = 0; let sending = 0; let waiting = 0; let sent = 0; let total = 0;
  for (const i of items) {
    const p = i.state.phase;
    if (p === 'done') added++;
    else if (p === 'sending' || p === 'checking' || p === 'retrying') {
      sending++;
      if (i.state.phase === 'sending' && i.state.total > 0) { sent += i.state.sent; total += i.state.total; }
    } else if (p === 'queued' || p === 'preparing' || p === 'paused') waiting++;
  }
  const sendingText = total > 0 ? `${sending} (${Math.round((sent / total) * 100)}%)` : String(sending);
  return uploadText(copy, 'summary', { added, sending: sendingText, waiting });
}

/**
 * What a screen says for an item's state (the stage line). Retries say
 * nothing for the first two tries (SPEC section 2): the stage stays.
 */
export function stageText(copy: UploadCopy | undefined, s: UploadSnapshot, opts: { n?: number; longCheck?: boolean } = {}): string {
  const item = itemWord(copy, s.kind);
  switch (s.state.phase) {
    case 'queued':
    case 'preparing': return uploadText(copy, 'preparing');
    case 'sending':
    case 'retrying': return uploadText(copy, 'sending', { item });
    case 'checking': return uploadText(copy, s.kind === 'document' || s.kind === 'proof_of_address' ? 'checking' : 'checkingPhoto');
    case 'done': return s.kind === 'document' || s.kind === 'proof_of_address' ? uploadText(copy, 'documentAdded') : uploadText(copy, 'added', { n: opts.n ?? 1 });
    case 'paused': return uploadText(copy, 'offline');
    case 'failed': return uploadText(copy, 'failed', { item });
    case 'needsRetake': return s.state.message ?? uploadText(copy, 'failed', { item });
    case 'cancelled': return '';
  }
}
