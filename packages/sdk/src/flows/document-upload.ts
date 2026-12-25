/**
 * document-upload.ts: a Flow document as an upload item (UPLOAD-v1).
 *
 * Prepare once (camera frame or picked image through the shared image prep,
 * an identity PDF through the first-page render, a proof of address PDF as
 * it is), then send through the run's document route, JSON with base64
 * `data` as before (SPEC decision 4).
 *
 * The server's answer decides the state:
 *   completed                     done (its document_id advances the step)
 *   failed: unreadable, too_large needsRetake, in the server's words
 *   failed: provider, incomplete  retried like a 5xx (the photo was fine)
 *   409 upload_in_progress        the same key is still being checked: wait, ask again
 *   409 / "not awaiting a document"  the run moved on: refresh it
 *
 * The documents route honours Idempotency-Key: a repeat with the same key
 * replays the first answer. The queue re-sends, same key, only when no
 * response came (also after the whole body was sent) or on a 5xx or 429.
 */

import { txt, type FlowCopy } from './copy';
import type { FlowsClient, UploadDocumentResponse } from './client';
import { documentUploadPlan, pdfFirstPageToJpegBase64 } from './pdf';
import { blobToBase64, ImageTooLargeError, PDF_MAX_BYTES, prepareImage, type ImagePrepEnv } from '../upload/image-prep';
import { UploadRetakeError, type UploadAttempt, type UploadSpec } from '../upload/queue';
import { FlowError } from './types';

/** What is being sent: a camera frame, or a picked file. */
export type DocumentSource =
  | { from: 'camera'; frame: HTMLCanvasElement | HTMLVideoElement | ImageBitmap | Blob }
  | { from: 'file'; file: File | Blob; name?: string };

/** The run state changed under the upload (409, or the step no longer wants a document). */
export class RunStateChangedError extends Error {
  /** The reason the upload queue reports (UPLOAD_FAILED). */
  readonly serverCode = 'run_state';
  constructor(message: string) {
    super(message);
    this.name = 'RunStateChangedError';
  }
}

/** The prepared body: base64 data and its type. */
export interface PreparedDocument {
  data: string;
  mimeType: string;
}

/** The words for a refused document, as the runner has always said them. */
export function documentRefusalText(r: Pick<UploadDocumentResponse, 'reason' | 'message'>, copy?: FlowCopy): string {
  if (r.reason === 'too_large') return r.message ?? txt(copy?.errors?.documentUnreadable, 'That image is too large. Please use a smaller file.');
  return txt(copy?.errors?.documentUnreadable, "We couldn't read that document. Please retake it.");
}

/** A 409 or a "not awaiting a document" answer: the run is elsewhere now. */
export function isRunStateError(e: unknown): boolean {
  if (!(e instanceof FlowError)) return false;
  // The same upload still being worked on is not a run-state change: the queue waits and asks again.
  if (e.serverCode === 'upload_in_progress') return false;
  if (e.status === 409) return true;
  return /not[_ ]awaiting/i.test(`${e.serverCode ?? ''} ${e.message}`);
}

export interface DocumentUploadOptions {
  client: Pick<FlowsClient, 'uploadDocument'>;
  source: DocumentSource;
  documentCategory: string;
  captureSource?: unknown;
  copy?: FlowCopy;
  /** Image seams, for tests. */
  imageEnv?: ImagePrepEnv;
  /** PDF render seam, for tests. */
  renderPdf?: (data: ArrayBuffer) => Promise<string>;
}

/** The upload spec for one Flow document. */
export function documentUploadSpec(o: DocumentUploadOptions): UploadSpec<PreparedDocument, UploadDocumentResponse> {
  const kind = o.documentCategory === 'proof_of_address' ? 'proof_of_address' : 'document';
  const captureMethod: 'camera' | 'upload' = o.source.from === 'camera' ? 'camera' : 'upload';
  const tooLarge = () => new UploadRetakeError('too_large', txt(o.copy?.errors?.documentUnreadable, 'That image is too large. Please use a smaller file.'));
  return {
    kind,
    prepare: async () => {
      const src = o.source;
      if (src.from === 'file') {
        const plan = documentUploadPlan({ type: src.file.type, name: src.name ?? (src.file as File).name }, o.documentCategory);
        if (plan === 'original_pdf') {
          // A proof of address keeps its PDF: the original bytes (pdf.ts).
          if (src.file.size > PDF_MAX_BYTES) throw tooLarge();
          return { data: await blobToBase64(src.file), mimeType: 'application/pdf' };
        }
        if (plan === 'pdf_to_jpeg') {
          if (src.file.size > PDF_MAX_BYTES) throw tooLarge();
          try {
            return { data: await (o.renderPdf ?? pdfFirstPageToJpegBase64)(await src.file.arrayBuffer()), mimeType: 'image/jpeg' };
          } catch {
            throw new UploadRetakeError('unreadable_pdf', 'We could not read that PDF. Please upload a clear photo of your document instead.');
          }
        }
      }
      try {
        const img = await prepareImage(src.from === 'file' ? src.file : src.frame, kind, o.imageEnv);
        return { data: await blobToBase64(img.blob), mimeType: img.mimeType };
      } catch (e) {
        if (e instanceof ImageTooLargeError) throw tooLarge();
        throw new UploadRetakeError('unreadable', txt(o.copy?.errors?.documentUnreadable, "We couldn't read that document. Please retake it."));
      }
    },
    send: async (p: PreparedDocument, a: UploadAttempt) => {
      let r: UploadDocumentResponse;
      try {
        r = await o.client.uploadDocument({
          data: p.data, mimeType: p.mimeType, side: 'single', documentType: o.documentCategory, captureMethod,
          // Camera captures carry the camera's capture-source evidence (G03).
          ...(captureMethod === 'camera' && o.captureSource ? { captureSource: o.captureSource } : {}),
        }, { signal: a.signal, idempotencyKey: a.idempotencyKey, onProgress: a.onProgress, onBodySent: a.onBodySent });
      } catch (e) {
        if (isRunStateError(e)) throw new RunStateChangedError(e instanceof Error ? e.message : 'The run moved on');
        throw e;
      }
      if (r.status === 'failed') {
        // 'provider' is an outage and 'incomplete' bytes cut short: neither
        // is the photo's fault, so send it again, like a 5xx.
        if (r.reason === 'provider' || r.reason === 'incomplete') {
          throw Object.assign(new Error(r.message ?? (r.reason === 'provider'
            ? txt(o.copy?.errors?.providerUnavailable, 'Verification is temporarily unavailable.')
            : txt(o.copy?.errors?.documentIncomplete, 'That image did not upload completely. Check your connection and send it again.'))), { status: 503, serverCode: r.reason });
        }
        throw new UploadRetakeError(r.reason ?? 'unreadable', documentRefusalText(r, o.copy));
      }
      return r;
    },
  };
}
