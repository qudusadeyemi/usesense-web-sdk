/**
 * vision.ts: what the address vision check answers for a door or frontage
 * photo (haa-vision-contract.md section 4 and its server notes).
 *
 * With the check on, every frontage and door photo goes through it before
 * anything is stored: faces and number plates are blurred, the photo is
 * classed, and any signboard is read. The upload answer then carries
 * `vision: {class, confidence, blurred, faces, plates, signboard?}`, and the
 * route can refuse a photo:
 *
 *   422 not_checked:frontage_blur   the blur could not be done: retake
 *   422 interior_image              taken indoors: retake, from outside
 *   503 vision_unavailable          the check is down: nothing stored, try
 *                                   again shortly; never a failure of the step
 *
 * With the check off nothing of this is sent, and the screens say nothing
 * about blurring (copy may say photos were blurred only when
 * `vision.blurred` is true).
 */

import { txt, type FlowCopy } from '../flows/copy';
import { FlowError } from '../flows/types';

/** The classes the check gives a photo. */
export type VisionClass = 'dwelling_front' | 'shop_front' | 'gate' | 'street' | 'interior' | 'screen' | 'other' | string;

/** The upload answer's `vision` object. */
export interface VisionResult {
  class: VisionClass;
  confidence: number;
  /** True only when the image went through the check and was stored blurred. */
  blurred: boolean;
  faces: number;
  plates: number;
  signboard?: string | null;
}

/** The `vision` object from an upload answer, or null when absent or malformed. */
export function readVision(raw: unknown): VisionResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.class !== 'string') return null;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
  const sign = typeof v.signboard === 'string' && v.signboard.trim() ? v.signboard.trim().slice(0, 80) : null;
  return {
    class: v.class,
    confidence: typeof v.confidence === 'number' && Number.isFinite(v.confidence) ? Math.min(1, Math.max(0, v.confidence)) : 0,
    blurred: v.blurred === true,
    faces: n(v.faces),
    plates: n(v.plates),
    ...(sign ? { signboard: sign } : {}),
  };
}

/** Why the check refused a photo, from the route's error. */
export type VisionRefusal = 'blur_failed' | 'interior' | 'unavailable';

export function visionRefusal(e: unknown): VisionRefusal | null {
  if (!(e instanceof FlowError)) return null;
  if (e.serverCode === 'not_checked:frontage_blur') return 'blur_failed';
  if (e.serverCode === 'interior_image') return 'interior';
  if (e.serverCode === 'vision_unavailable') return 'unavailable';
  return null;
}

/**
 * The words for a refusal (message keys door.retake.blur_failed,
 * door.retake.interior, door.vision_unavailable). One set on every
 * platform: the iOS wording (DoorPhotoCapture.visionRefusal) is the source.
 */
export function visionRefusalText(r: VisionRefusal, d?: FlowCopy['door']): string {
  switch (r) {
    case 'blur_failed': return txt(d?.retakeBlurFailed, "We couldn't check that photo. Please take it again.");
    case 'interior': return txt(d?.retakeInterior, 'That photo looks like it was taken inside. Take it from outside, showing the front of the building.');
    default: return txt(d?.visionUnavailable, "We can't check photos right now. Please try again in a few minutes.");
  }
}

/** The words for door outcome `retake` (message door.retake.shop_front, DR-19). */
export function shopFrontRetakeText(d?: FlowCopy['door']): string {
  return txt(d?.retakeShopFront, 'We could not see the shop front. Take the last photo again, from outside, with the shop front and any signboard in the frame.');
}

/** What the check saw, in plain words (DR-16), or null when nothing to say. */
export function visionSeenText(v: VisionResult | null | undefined, d?: FlowCopy['door']): string | null {
  if (!v) return null;
  const what = (() => {
    switch (v.class) {
      case 'dwelling_front': return txt(d?.sawDwelling, 'the front of a home');
      case 'shop_front': return txt(d?.sawShop, 'a shop front');
      case 'gate': return txt(d?.sawGate, 'a gate');
      case 'street': return txt(d?.sawStreet, 'a street');
      case 'screen': return txt(d?.sawScreen, 'a screen or a printout');
      case 'interior': return txt(d?.sawInterior, 'an indoor space');
      default: return null;
    }
  })();
  const parts: string[] = [];
  if (what) parts.push(txt(d?.sawThis, 'This looks like {what}.').replace('{what}', what));
  if (v.signboard) parts.push(txt(d?.sawSignboard, 'Sign read: "{text}".').replace('{text}', v.signboard));
  return parts.length ? parts.join(' ') : null;
}

/** The line about blurring, only for a photo that went through the check. */
export function visionBlurredText(v: VisionResult | null | undefined, d?: FlowCopy['door']): string | null {
  if (!v || v.blurred !== true) return null;
  return txt(d?.blurred, 'Any faces and number plates in it were blurred before it was stored.');
}
