/**
 * capabilities.ts: which capture kinds this page announces (spec 8.2).
 *
 * The server sends a Human at Address kind only to a client that declared its
 * capability string, and sends a fallback to any other. So a kind is declared
 * only where it can actually be completed: a page that cannot open the camera
 * must not announce the check-in or the door photo, or the person would be
 * handed a step they cannot do instead of the fallback.
 *
 * The camera is usable when the page is a secure context, the browser has
 * `navigator.mediaDevices.getUserMedia`, and the document's permissions policy
 * does not forbid `camera` (a cross-origin iframe needs `allow="camera"`).
 * A policy the browser cannot read counts as allowed: the prompt then decides.
 */

import { VISIT_CAPABILITY } from './visit';
import { LOCATION_CAPABILITY } from './location';
import { ADDRESS_CAPABILITY } from './address';

/** Capability string for the `check_in` kind. */
export const CHECK_IN_CAPABILITY = 'check_in_v1';
/** Capability string for the `door` kind, photos only (no AR scan on the web). */
export const DOOR_PHOTO_CAPABILITY = 'door_photo_v1';

/** The bits of the browser the camera kinds need (injectable for tests). */
export interface CameraEnv {
  /** Whether `navigator.mediaDevices.getUserMedia` is a function. */
  hasGetUserMedia: boolean;
  /** `window.isSecureContext`; undefined is treated as secure. */
  secureContext?: boolean;
  /** The permissions policy on `camera`: false forbids, undefined unknown. */
  policyAllowsCamera?: boolean;
}

/** What a document's permissions policy says about `feature`, or undefined when it cannot say. */
export function featureAllowedByPolicy(doc: unknown, feature: string): boolean | undefined {
  type Policy = { allowsFeature?: (feature: string) => unknown };
  const d = doc as { permissionsPolicy?: Policy; featurePolicy?: Policy } | null | undefined;
  try {
    const policy = d?.permissionsPolicy ?? d?.featurePolicy;
    if (!policy || typeof policy.allowsFeature !== 'function') return undefined;
    const allowed = policy.allowsFeature(feature);
    return typeof allowed === 'boolean' ? allowed : undefined;
  } catch {
    return undefined;
  }
}

/** Read the camera environment from the browser globals. Safe without a DOM. */
export function readCameraEnv(): CameraEnv {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  return {
    hasGetUserMedia: typeof nav?.mediaDevices?.getUserMedia === 'function',
    secureContext: typeof window === 'undefined' ? undefined : window.isSecureContext,
    policyAllowsCamera: featureAllowedByPolicy(typeof document === 'undefined' ? undefined : document, 'camera'),
  };
}

/** Whether a live camera can be asked for on this page. */
export function cameraUsable(env: CameraEnv): boolean {
  return env.secureContext !== false && env.hasGetUserMedia && env.policyAllowsCamera !== false;
}

/**
 * The Human at Address capabilities this page declares, once the address
 * entry is registered: the ones every browser can complete (location, the
 * typed address, the agent visit screens, which need no camera), plus the
 * camera kinds where the camera can open. Never a background kind: the web
 * does no observation and no door scan (spec 8.13, SDK-44). The core runner
 * puts its own (`device_signals_v1`) first.
 */
export function addressCapabilities(env: CameraEnv = readCameraEnv()): string[] {
  const always = [LOCATION_CAPABILITY, ADDRESS_CAPABILITY, VISIT_CAPABILITY];
  return cameraUsable(env) ? [...always, CHECK_IN_CAPABILITY, DOOR_PHOTO_CAPABILITY] : always;
}
