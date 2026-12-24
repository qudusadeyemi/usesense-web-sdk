/**
 * frontage.ts: the optional photo of the building on a `location` step.
 *
 * The photo is supporting evidence and nothing more. The server stores it and
 * returns a document id, which goes out as `frontage_document_id`; it is not
 * read as an ID document and it never drives or fails the run. So everything
 * here is built to stay out of the way: a photo that cannot be prepared or
 * uploaded costs the person nothing but the photo.
 */

import { blobToBase64, IMAGE_MAX_EDGE, prepareImage } from '../upload/image-prep';

/** `documentType` the photo is uploaded under. */
export const FRONTAGE_DOCUMENT_TYPE = 'frontage';

/** Longest edge of the uploaded photo, in pixels. A phone photo is far larger. */
export const FRONTAGE_MAX_LONG_EDGE = IMAGE_MAX_EDGE.frontage_photo;

/** How long Continue waits for an upload that is still in flight. */
export const FRONTAGE_SUBMIT_WAIT_MS = 10_000;

/**
 * A camera writes its file after the person opened the picker. This much
 * slack covers a device clock that ticks between the two reads.
 */
const FRESH_CAPTURE_SLACK_MS = 2_000;

/**
 * How the photo was supplied, reported truthfully to the server.
 *
 * The file input asks for the rear camera (`capture="environment"`), but a
 * browser is free to ignore that: desktop browsers open a file picker, and so
 * do some mobile ones. `camera` is claimed only when both hold: the browser
 * implements the capture attribute, and the file was written after the picker
 * was opened, which is what a fresh shot looks like and an old gallery file
 * does not. Anything else is an `upload`.
 */
export function frontageCaptureMethod(input: {
  /** Whether the file input implements the `capture` attribute. */
  captureSupported: boolean;
  /** `File.lastModified` of the chosen file. */
  fileLastModified?: number;
  /** When the picker was opened (epoch ms). */
  pickerOpenedAt?: number;
}): 'camera' | 'upload' {
  const { captureSupported, fileLastModified, pickerOpenedAt } = input;
  if (!captureSupported) return 'upload';
  if (typeof fileLastModified !== 'number' || !Number.isFinite(fileLastModified)) return 'upload';
  if (typeof pickerOpenedAt !== 'number' || !Number.isFinite(pickerOpenedAt)) return 'upload';
  return fileLastModified >= pickerOpenedAt - FRESH_CAPTURE_SLACK_MS ? 'camera' : 'upload';
}

/**
 * Downscale a chosen photo to at most FRONTAGE_MAX_LONG_EDGE on its long edge
 * and re-encode it as JPEG, the right way up. Returns the JPEG as base64
 * (no data-URL prefix), ready for the document endpoint.
 *
 * Orientation: `createImageBitmap` is asked to apply the EXIF orientation
 * (`imageOrientation: 'from-image'`). A browser that rejects the option gets
 * a plain call, and one without `createImageBitmap` decodes through an
 * `<img>`, which applies EXIF orientation by default in current browsers.
 *
 * Rejects when the browser cannot decode the file (a format it does not
 * know); the caller reports that as a failed photo, never a failed step.
 */
export async function prepareFrontagePhoto(file: Blob): Promise<string> {
  // The one image prep every upload uses (upload/image-prep.ts): upright,
  // no metadata, 1600 px, JPEG 0.8.
  const image = await prepareImage(file, 'frontage_photo');
  return blobToBase64(image.blob);
}
