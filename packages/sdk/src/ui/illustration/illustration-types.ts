/**
 * illustration-types.ts: the shape of the SDK's page illustrations, shared
 * by the core art (use-sense-illustration-data.ts) and the address entry's.
 */

/** A theme tone. The art names tones, never colours (BRAND-v1). */
export type UseSenseIllustrationTone = 'soft' | 'paper' | 'ink' | 'muted' | 'accent';

/** One layer: an absolute M/L/C/Z path on a 240 x 180 canvas, filled and/or stroked in a tone. */
export interface UseSenseIllustrationLayer {
  d: string;
  fill?: UseSenseIllustrationTone;
  stroke?: UseSenseIllustrationTone;
  /** Stroke width in canvas units (default 2.5). */
  w?: number;
}
