/**
 * The upload sheet's progress bar (display only; spec v1.3, as iOS ee69907).
 *
 * The server's check after an upload has no progress to report, and on a
 * phone it took 6.7 s after a 2.3 s upload: a bar that jumped to 95% and sat
 * there looked stuck. Instead each stage eases toward a cap it never reaches,
 * starting from wherever the bar is, so it keeps moving until the result:
 *
 *   v(t) = cap - (cap - from) * e^(-t / tau)
 *
 *   start    0.04
 *   sending  real bytes mapped onto 0.04..0.85 (UPLOAD-v1, SPEC section 3);
 *            until the first byte count arrives (or where the transport
 *            cannot tell), eased by time toward 0.60, tau 1.5 s
 *   checking cap 0.97, tau 5 s   (upload accepted, or /complete in flight)
 *   done     1.0
 *
 * Stages only move forward and the bar never jumps back: a retry that
 * starts its bytes again at 0 holds the bar where it was.
 */

export type UploadStage = 'idle' | 'sending' | 'checking' | 'done';

export const UPLOAD_PROGRESS = {
  start: 0.04,
  sending: { cap: 0.6, tauMs: 1500 },
  /** Where all the bytes sent puts the bar. */
  sendingBytesEnd: 0.85,
  checking: { cap: 0.97, tauMs: 5000 },
} as const;

/** Bar value for a fraction of bytes sent (0..1): 0.04..0.85. */
export function bytesToBar(fraction: number): number {
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
  return UPLOAD_PROGRESS.start + (UPLOAD_PROGRESS.sendingBytesEnd - UPLOAD_PROGRESS.start) * f;
}

const ORDER: Record<UploadStage, number> = { idle: 0, sending: 1, checking: 2, done: 3 };

/** Eased progress across the upload and checking stages. */
export class UploadProgress {
  private stage: UploadStage = 'idle';
  private since = 0;
  private from = 0;
  // Real bytes while sending (null until the first count).
  private bytes: number | null = null;
  // The eased value when the first byte count came, so the bar never goes back.
  private bytesFloor = 0;

  /** Current stage. */
  get current(): UploadStage {
    return this.stage;
  }

  /**
   * Move to `stage` at time `now` (ms). Ignored unless it is further on than
   * the current stage. The new stage starts from the bar's current value.
   */
  advance(stage: UploadStage, now: number): void {
    if (ORDER[stage] <= ORDER[this.stage]) return;
    const v = this.value(now);
    this.from = stage === 'sending' && this.stage === 'idle' ? UPLOAD_PROGRESS.start : v;
    this.stage = stage;
    this.since = now;
  }

  /**
   * Bytes of the body sent so far (XHR upload.onprogress). While sending,
   * the bar follows them; `total` 0 (unknown) is ignored.
   */
  sent(sent: number, total: number, now: number = typeof performance !== 'undefined' ? performance.now() : Date.now()): void {
    if (this.stage !== 'sending' || total <= 0) return;
    if (this.bytes === null) this.bytesFloor = this.eased(now);
    this.bytes = Math.max(this.bytes ?? 0, bytesToBar(sent / total));
  }

  private eased(now: number): number {
    if (this.stage !== 'sending' && this.stage !== 'checking') return 0;
    const { cap, tauMs } = UPLOAD_PROGRESS[this.stage];
    const from = Math.min(this.from, cap);
    const t = Math.max(0, now - this.since);
    // Clamped just under the cap: after minutes the exponent underflows,
    // and the bar must never claim a stage has finished.
    return Math.min(cap - 0.001, cap - (cap - from) * Math.exp(-t / tauMs));
  }

  /** Back to the start (the user returned to the align screen). */
  reset(): void {
    this.stage = 'idle';
    this.since = 0;
    this.from = 0;
    this.bytes = null;
    this.bytesFloor = 0;
  }

  /** Bar value (0-1) at time `now` (ms). */
  value(now: number): number {
    switch (this.stage) {
      case 'idle': return 0;
      case 'done': return 1;
      default:
        if (this.stage === 'sending' && this.bytes !== null) return Math.max(this.bytesFloor, this.bytes);
        return this.eased(now);
    }
  }
}

/** aria-valuenow for a bar value: whole percent, floored to 10% steps. */
export function ariaPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.floor(value * 10) * 10));
}
