/**
 * `@usesense/web-sdk/address`: the address check (Human at Address).
 *
 * A separate entry point, so an app that does not verify addresses never
 * downloads it. Register it once, before a Flow runs:
 *
 *   import { flows } from '@usesense/web-sdk';
 *   import { AddressCheck } from '@usesense/web-sdk/address';
 *
 *   AddressCheck.register();          // or registerAddress()
 *   await flows.run({ flowRunId, sdkToken });
 *
 * Registered, the flow runner announces the address capabilities and renders
 * the address kinds (typed address entry, location, check-in, door photos,
 * the agent visit screens) and "This is wrong" on the end screen. Without it
 * the server sends a plain form for the address, and the other address kinds
 * are not announced (an unexpected one reaches the unsupported-step screen).
 *
 * `AddressCheck.open()` runs a check-in or another address prompt from a
 * link sent to the person, outside a Flow run.
 */

import { registerFlowRunnerExtension, unregisterFlowRunnerExtension } from '../flows/extension';
import { addressExtension, ADDRESS_EXTENSION_NAME } from './runner-extension';
import { openAddressCheck } from './open-address-check';

/**
 * Register the address check with the flow runner. Idempotent. Call it once
 * at start-up, before `flows.run` or `<FlowRunner>` mounts: a run reads its
 * capabilities when it starts.
 */
export function registerAddress(): void {
  registerFlowRunnerExtension(addressExtension);
}

/** Remove the address check from the flow runner (mainly for tests). */
export function unregisterAddress(): void {
  unregisterFlowRunnerExtension(ADDRESS_EXTENSION_NAME);
}

/**
 * The address check's public entry, named as on iOS (`UseSenseAddress`) and
 * Android (`ai.usesense:sdk-address`).
 */
export const AddressCheck = {
  /** Register with the flow runner: see `registerAddress`. */
  register: registerAddress,
  /** Unregister from the flow runner: see `unregisterAddress`. */
  unregister: unregisterAddress,
  /**
   * Open an address prompt from its link (a check-in, a recapture, a
   * document, a visit, "This is wrong"), outside a Flow run. Needs no
   * registration. See `openAddressCheck`.
   */
  open: openAddressCheck,
} as const;

export { openAddressCheck };
export { addressCapabilities, CHECK_IN_CAPABILITY, DOOR_PHOTO_CAPABILITY } from './capabilities';
export type { CameraEnv } from './capabilities';
export { LOCATION_CAPABILITY } from './location';
export { ADDRESS_CAPABILITY } from './address';
export { VISIT_CAPABILITY } from './visit';
export type { VisionResult, VisionClass } from './vision';
export type { AddressCheckOptions, AddressCheckResult } from './CheckInApp';
export type { CaptureRung, SubjectAddress, VisitBand, VisitConfig, CheckInOutcome, DoorOutcome } from '../flows/types';
