/**
 * door.ts: the contract half of the door photo (`door` kind, spec 9.6, 9.7, SDK-43).
 *
 * One to three photos of the front door or shop front, taken with the page's
 * own camera (`getUserMedia`). No file input is used: a file picker allows a
 * gallery pick, which DR-15 rules out. Each photo is drawn from the live video
 * into a canvas, scaled to 960 px on the long edge and encoded as JPEG at
 * quality 80 (DR-17). Re-encoding from pixels carries no EXIF at all.
 *
 * Each photo is tied to a location burst started at the shutter and closed
 * within 10 seconds (DR-15), read with the location kind's sampler.
 *
 * Upload. The server has no door endpoint and no door `documentType` yet.
 * The photos go through the run's existing document route as
 * `documentType: "frontage"`, the store-only type the server already checks
 * for the frontage photo of a location step (modules/address/capture/
 * frontage.ts), and the step is advanced with their ids. Both the type and the
 * advance keys are this client's proposal until the server's door adapter
 * lands: see DOOR_DOCUMENT_TYPE and buildDoorInputs.
 */

import { computeResizeTarget } from '../prepare-document-image';
import type { CheckInBurst } from './check-in';
import { FRONTAGE_DOCUMENT_TYPE } from './frontage';

/** Capture capability reported for a web door capture (DR-5): photos only. */
export const DOOR_CAPABILITY_VALUE = 'photo';
/** Long edge of a door photo, pixels (DR-17). */
export const DOOR_MAX_LONG_EDGE = 960;
/** JPEG quality of a door photo (DR-17). */
export const DOOR_JPEG_QUALITY = 0.8;
/** One to three photos (DR-15). */
export const DOOR_MIN_PHOTOS = 1;
export const DOOR_MAX_PHOTOS = 3;
/** A burst tied to a photo closes within this long of the shutter (DR-15). */
export const DOOR_BURST_MS = 10_000;
/**
 * The `documentType` door photos are uploaded under: the server's existing
 * frontage type, the only store-only photo type it has. A dedicated door type
 * is a server gap.
 */
export const DOOR_DOCUMENT_TYPE = FRONTAGE_DOCUMENT_TYPE;

/** Version of the door screens' wording, recorded with the consent (PR-3). */
export const DOOR_TEXT_VERSION = 'web-door-1';
/** The screen the `address.door_capture` consent was given on. */
export const DOOR_CONSENT_SCREEN = 'web/door/explain';

/** The camera request: the rear camera where there is one, no audio. */
export function doorCameraConstraints(): MediaStreamConstraints {
  return { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } };
}

/** The size a frame is drawn at: 960 px on the long edge, never upscaled. */
export function doorFrameSize(width: number, height: number): { width: number; height: number } {
  const t = computeResizeTarget({ width, height, maxLongEdge: DOOR_MAX_LONG_EDGE });
  return { width: t.width, height: t.height };
}

/**
 * Draw the current video frame at door size and encode it. Returns the JPEG
 * as a Blob; the caller turns it into base64 for the upload and drops it once
 * stored, so no copy outlives the step.
 */
export async function captureDoorFrame(video: HTMLVideoElement, doc: Document = document): Promise<Blob> {
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) throw new Error('The camera has no picture yet');
  const size = doorFrameSize(w, h);
  const canvas = doc.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('The photo could not be drawn');
  ctx.drawImage(video, 0, 0, size.width, size.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', DOOR_JPEG_QUALITY));
  // The pixels are in the blob now; release the canvas's own copy.
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error('The photo could not be encoded');
  return blob;
}

/** A Blob as base64 without the data-URL prefix, ready for the document route. */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const b64 = String(reader.result).split(',')[1] ?? '';
      if (b64) resolve(b64);
      else reject(new Error('The photo could not be read'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The photo could not be read'));
    reader.readAsDataURL(blob);
  });
}

/** One stored door photo. */
export interface DoorPhoto {
  documentId: string;
  takenAt: string;
  burst: CheckInBurst | null;
}

/**
 * The inputs a door step advances with. Proposed keys, pending the server's
 * door adapter: `door_capability` (DR-5, always `photo` on the web), and one
 * entry per stored photo with its document id, shutter time and burst. With
 * no photo (the camera could not open) `photos` is empty and `camera_error`
 * names why, so the server can wait or skip as the step's profile says.
 */
export function buildDoorInputs(photos: DoorPhoto[], cameraError?: string | null): Record<string, unknown> {
  return {
    door_capability: DOOR_CAPABILITY_VALUE,
    photos: photos.map((p) => ({
      document_id: p.documentId,
      taken_at: p.takenAt,
      ...(p.burst ? { burst: p.burst } : {}),
    })),
    ...(cameraError ? { camera_error: cameraError } : {}),
  };
}

/** Why the camera did not open, from a getUserMedia rejection. */
export function cameraErrorReason(e: unknown): 'denied' | 'not_found' | 'in_use' | 'blocked' | 'unavailable' {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'denied';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'not_found';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'in_use';
  if (name === 'SecurityError') return 'blocked';
  return 'unavailable';
}
