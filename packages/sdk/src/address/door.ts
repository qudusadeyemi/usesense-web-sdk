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
 * Upload (haa-phase1-contract.md, "The door kind"): each photo goes through
 * the run's document route with `documentType: "frontage"` and
 * `captureMethod: "camera"` (store only), and the step is advanced with their
 * ids: see DOOR_DOCUMENT_TYPE and buildDoorInputs.
 */

import { IMAGE_JPEG_QUALITY, IMAGE_MAX_EDGE, preparedSize } from '../upload/image-prep';
import { newBurstId, toWireBurst, type CheckInBurst } from './check-in';
import { FRONTAGE_DOCUMENT_TYPE } from './frontage';

/** Capture capability reported for a web door capture (DR-5): photos only. */
export const DOOR_CAPABILITY_VALUE = 'photo';
/** Long edge of a door photo, pixels (DR-17). */
export const DOOR_MAX_LONG_EDGE = IMAGE_MAX_EDGE.door_photo;
/** JPEG quality of a door photo (DR-17). */
export const DOOR_JPEG_QUALITY = IMAGE_JPEG_QUALITY;
/** One to three photos (DR-15). */
export const DOOR_MIN_PHOTOS = 1;
export const DOOR_MAX_PHOTOS = 3;
/** A burst tied to a photo closes within this long of the shutter (DR-15). */
export const DOOR_BURST_MS = 10_000;
/** The `documentType` door photos are uploaded under (contract). */
export const DOOR_DOCUMENT_TYPE = FRONTAGE_DOCUMENT_TYPE;

/**
 * Version of the door screens' wording, recorded with the consent (PR-3).
 * 2: the explanation says the location is read with each photo.
 */
export const DOOR_TEXT_VERSION = 'web-door-2';
/** The screen the `address.door_capture` consent was given on. */
export const DOOR_CONSENT_SCREEN = 'web/door/explain';

/** The camera request: the rear camera where there is one, no audio. */
export function doorCameraConstraints(): MediaStreamConstraints {
  return { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } };
}

/** The size a frame is drawn at: 960 px on the long edge, never upscaled. */
export function doorFrameSize(width: number, height: number): { width: number; height: number } {
  // The shared image prep's size for a door photo (upload/image-prep.ts).
  return preparedSize('door_photo', width, height);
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
  /** Shutter time, ISO 8601 UTC. */
  capturedAt: string;
  /** Its burst; null when none was taken (sent as an empty burst, never omitted). */
  burst: CheckInBurst | null;
}

/** The contract's two camera errors. */
export type DoorCameraError = 'denied' | 'unavailable';

/**
 * The inputs a door step advances with, exactly as the contract has them:
 *
 *   {capability: "photo", photos: [{document_id, captured_at, burst}], camera_error?}
 *
 * Every photo carries a burst (`{burst_id, readings}`), with `readings: []`
 * when nothing usable was read. `camera_error` goes only when no photo could
 * be taken, and then `photos` is `[]`.
 */
export function buildDoorInputs(photos: DoorPhoto[], cameraError?: DoorCameraError | null): Record<string, unknown> {
  if (cameraError && photos.length === 0) return { capability: DOOR_CAPABILITY_VALUE, photos: [], camera_error: cameraError };
  return {
    capability: DOOR_CAPABILITY_VALUE,
    photos: photos.map((p) => ({
      document_id: p.documentId,
      captured_at: new Date(p.capturedAt).toISOString(),
      burst: p.burst ? toWireBurst(p.burst) : { burst_id: newBurstId(), readings: [] },
    })),
  };
}

/** The contract's camera error for a reason this screen shows. */
export function contractCameraError(reason: string): DoorCameraError {
  return reason === 'denied' || reason === 'blocked' ? 'denied' : 'unavailable';
}

/**
 * The photo counts of a step: the action's `min_photos` and `max_photos`,
 * held to 1 to 3 (DR-15) and min never above max.
 */
export function doorPhotoLimits(action: { min_photos?: number; max_photos?: number }): { min: number; max: number } {
  const clamp = (v: unknown, d: number) => (typeof v === 'number' && Number.isInteger(v) ? Math.min(DOOR_MAX_PHOTOS, Math.max(DOOR_MIN_PHOTOS, v)) : d);
  const max = clamp(action.max_photos, DOOR_MAX_PHOTOS);
  return { min: Math.min(clamp(action.min_photos, DOOR_MIN_PHOTOS), max), max };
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
