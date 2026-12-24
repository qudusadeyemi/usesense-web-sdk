/**
 * events.ts: upload events (UPLOAD-v1, SPEC section 5).
 *
 * The native SDKs emit UPLOAD_STARTED / UPLOAD_PROGRESS / UPLOAD_COMPLETED
 * for the face scan, and the Flutter and React Native wrappers forward them
 * by name. The web emits the same names for every upload item, with
 * `{ item_id, kind, bytes_sent, bytes_total, percent }`, and UPLOAD_FAILED
 * with `{ item_id, kind, reason, retryable }`.
 *
 * Listen with `subscribeUploadEvents` (every upload on the page), or pass
 * `onUploadEvent` to runFlow / AddressCheck.open for one run.
 */

/** What is being uploaded. */
export type UploadKind = 'face_scan' | 'document' | 'proof_of_address' | 'frontage_photo' | 'door_photo' | 'door_keyframe' | 'video';

/** The four upload event names, as the native SDKs and the wrappers spell them. */
export type UploadEventName = 'UPLOAD_STARTED' | 'UPLOAD_PROGRESS' | 'UPLOAD_COMPLETED' | 'UPLOAD_FAILED';

/** Data of UPLOAD_STARTED, UPLOAD_PROGRESS and UPLOAD_COMPLETED. */
export interface UploadProgressData {
  item_id: string;
  kind: UploadKind;
  bytes_sent: number;
  bytes_total: number;
  percent: number;
}

/** Data of UPLOAD_FAILED. `retryable`: sending the same item again can succeed. */
export interface UploadFailedData {
  item_id: string;
  kind: UploadKind;
  reason: string;
  retryable: boolean;
}

/** One upload event. */
export type UploadEvent =
  | { type: 'UPLOAD_STARTED' | 'UPLOAD_PROGRESS' | 'UPLOAD_COMPLETED'; data: UploadProgressData }
  | { type: 'UPLOAD_FAILED'; data: UploadFailedData };

export type UploadEventListener = (event: UploadEvent) => void;

const listeners = new Set<UploadEventListener>();

/**
 * Listen to every upload event on the page (all runs, all upload points).
 * Returns the function that stops listening.
 */
export function subscribeUploadEvents(listener: UploadEventListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Deliver an event to every listener; a throwing listener never breaks an upload. */
export function emitUploadEvent(event: UploadEvent, extra?: UploadEventListener | null): void {
  for (const l of [...listeners, ...(extra ? [extra] : [])]) {
    try { l(event); } catch { /* a host listener's error is the host's */ }
  }
}

/** Whole percent of a byte count, 0 when the size is unknown. */
export function percentOf(sent: number, total: number): number {
  return total > 0 ? Math.max(0, Math.min(100, Math.round((sent / total) * 100))) : 0;
}
