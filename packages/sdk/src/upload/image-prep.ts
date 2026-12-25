/**
 * image-prep.ts: the one image preparation every upload uses (UPLOAD-v1,
 * SPEC section 6).
 *
 * Upright by EXIF, metadata stripped (the pixels are re-encoded through a
 * canvas, so no EXIF and no location survive), long edge capped by kind,
 * JPEG quality 0.8, stepped down only when the result is over the kind's
 * byte budget.
 *
 *   document          2000 px, MAX_PRE_BASE64_BYTES (3.5 MB raw: the Flow
 *                     document route carries base64 in JSON and the
 *                     provider's 5 MB cap counts the encoded body)
 *   proof_of_address  2000 px
 *   frontage_photo    1600 px
 *   door_photo        960 px
 *   door_keyframe     960 px
 *
 * PDFs are not images: they go as they are (proof of address) or through
 * the first-page render (identity documents), capped at PDF_MAX_BYTES.
 */

import { computeResizeTarget, MAX_PRE_BASE64_BYTES } from '../prepare-document-image';

/** The image kinds and their long edge, in pixels. */
export const IMAGE_MAX_EDGE = {
  document: 2000,
  proof_of_address: 2000,
  frontage_photo: 1600,
  door_photo: 960,
  door_keyframe: 960,
} as const;

export type ImageKind = keyof typeof IMAGE_MAX_EDGE;

/** JPEG quality of every prepared image. */
export const IMAGE_JPEG_QUALITY = 0.8;

/** Lower steps, used only while a result is over its budget. */
const QUALITY_STEPS = [IMAGE_JPEG_QUALITY, 0.7, 0.6, 0.5];

/** Byte budget per kind (raw JPEG bytes). */
export const IMAGE_MAX_BYTES: Record<ImageKind, number> = {
  document: MAX_PRE_BASE64_BYTES,
  proof_of_address: MAX_PRE_BASE64_BYTES,
  frontage_photo: MAX_PRE_BASE64_BYTES,
  door_photo: 4 * 1024 * 1024,
  door_keyframe: 4 * 1024 * 1024,
};

/** A PDF larger than this is refused with the too-large copy. */
export const PDF_MAX_BYTES = 12 * 1024 * 1024;

/** A prepared image. */
export interface PreparedImage {
  blob: Blob;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  byteLength: number;
}

/** The image is over its budget even at the lowest quality. */
export class ImageTooLargeError extends Error {
  constructor(public readonly byteLength: number, public readonly limit: number) {
    super(`The image is ${byteLength} bytes after preparing; the limit is ${limit}`);
    this.name = 'ImageTooLargeError';
  }
}

/** The size an image is drawn at for a kind: long edge capped, never upscaled. */
export function preparedSize(kind: ImageKind, width: number, height: number): { width: number; height: number } {
  const t = computeResizeTarget({ width, height, maxLongEdge: IMAGE_MAX_EDGE[kind] });
  return { width: t.width, height: t.height };
}

/** Anything the browser can draw. A Blob is decoded upright by EXIF. */
export type ImageSource = Blob | ImageBitmap | HTMLImageElement | HTMLCanvasElement | HTMLVideoElement | OffscreenCanvas;

/** Browser seams, for tests. */
export interface ImagePrepEnv {
  decode?: (blob: Blob) => Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }>;
  encode?: (source: CanvasImageSource, width: number, height: number, quality: number) => Promise<Blob>;
}

/**
 * Prepare one image for upload. Rejects when the browser cannot decode it,
 * or with ImageTooLargeError when no quality step fits the budget.
 */
export async function prepareImage(source: ImageSource, kind: ImageKind, env: ImagePrepEnv = {}): Promise<PreparedImage> {
  const decoded = await (isBlob(source) ? (env.decode ?? decodeUpright)(source) : Promise.resolve(fromDrawable(source)));
  try {
    const size = preparedSize(kind, decoded.width, decoded.height);
    const encode = env.encode ?? encodeJpeg;
    const limit = IMAGE_MAX_BYTES[kind];
    let last: Blob | null = null;
    for (const q of QUALITY_STEPS) {
      last = await encode(decoded.source, size.width, size.height, q);
      if (last.size <= limit) return { blob: last, mimeType: 'image/jpeg', width: size.width, height: size.height, byteLength: last.size };
    }
    throw new ImageTooLargeError(last?.size ?? 0, limit);
  } finally {
    decoded.release();
  }
}

function isBlob(s: unknown): s is Blob {
  return typeof Blob !== 'undefined' && s instanceof Blob;
}

function fromDrawable(s: Exclude<ImageSource, Blob>): { source: CanvasImageSource; width: number; height: number; release: () => void } {
  const v = s as { videoWidth?: number; videoHeight?: number; naturalWidth?: number; naturalHeight?: number; width: number; height: number };
  const width = v.videoWidth || v.naturalWidth || v.width;
  const height = v.videoHeight || v.naturalHeight || v.height;
  if (!width || !height) throw new Error('The picture has no size yet');
  return { source: s as CanvasImageSource, width, height, release: () => {} };
}

/**
 * Decode a file upright. `createImageBitmap` is asked to apply the EXIF
 * orientation; an engine that rejects the option gets a plain call, and one
 * without it decodes through an <img>, which applies EXIF orientation by
 * default in current browsers.
 */
export async function decodeUpright(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      bitmap = await createImageBitmap(file);
    }
    return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close?.() };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('The image could not be decoded'));
      img.src = url;
    });
    return { source: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, release: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

async function encodeJpeg(source: CanvasImageSource, width: number, height: number, quality: number): Promise<Blob> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(width, height);
    const ctx = c.getContext('2d');
    if (!ctx) throw new Error('2D canvas context unavailable');
    ctx.drawImage(source, 0, 0, width, height);
    return c.convertToBlob({ type: 'image/jpeg', quality });
  }
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('2D canvas context unavailable');
  ctx.drawImage(source, 0, 0, width, height);
  try {
    return await new Promise<Blob>((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('The image could not be encoded'))), 'image/jpeg', quality));
  } finally {
    c.width = 0;
    c.height = 0;
  }
}

/** A Blob as base64 without the data-URL prefix. */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const b64 = String(reader.result).split(',')[1] ?? '';
      if (b64) resolve(b64);
      else reject(new Error('The file could not be read'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read'));
    reader.readAsDataURL(blob);
  });
}
