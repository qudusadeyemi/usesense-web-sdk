/**
 * frontage.ts: the optional photo of the building on a `location` step.
 *
 * The photo is supporting evidence and nothing more. The server stores it and
 * returns a document id, which goes out as `frontage_document_id`; it is not
 * read as an ID document and it never drives or fails the run. So everything
 * here is built to stay out of the way: a photo that cannot be prepared or
 * uploaded costs the person nothing but the photo.
 */

import { prepareDocumentImage } from '../prepare-document-image';

/** `documentType` the photo is uploaded under. */
export const FRONTAGE_DOCUMENT_TYPE = 'frontage';

/** Longest edge of the uploaded photo, in pixels. A phone photo is far larger. */
export const FRONTAGE_MAX_LONG_EDGE = 1600;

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
  const decoded = await decodeUpright(file);
  try {
    const image = await prepareDocumentImage({ source: decoded.source, maxLongEdge: FRONTAGE_MAX_LONG_EDGE });
    return await blobToBase64(image.blob);
  } finally {
    decoded.release();
  }
}

async function decodeUpright(file: Blob): Promise<{ source: ImageBitmap | HTMLImageElement; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      // Older engines throw on the options bag: take the browser's default.
      bitmap = await createImageBitmap(file);
    }
    return { source: bitmap, release: () => bitmap.close?.() };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('The photo could not be decoded'));
      img.src = url;
    });
    // Held until the pixels are drawn, then revoked by the caller's finally.
    return { source: img, release: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

function blobToBase64(blob: Blob): Promise<string> {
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
