/**
 * extension.ts: the flow runner's extension point.
 *
 * The core runner renders the pending actions every integration needs (face,
 * document, form, id number, info, consent, device). Optional capture kinds
 * live in separate entry points that register a FlowRunnerExtension here, so
 * an app that never uses them never downloads them. The address entry
 * (`@usesense/web-sdk/address`, `registerAddress()`) is the first one.
 *
 * Without a registered extension the runner declares only its own
 * capabilities, so the server never sends it a kind it cannot render, and a
 * kind it does not know still reaches the unsupported-step screen as before.
 *
 * Register before the runner mounts: a run reads the registry once, when it
 * starts (its capabilities do not change mid-run).
 */

import type { ReactNode } from 'react';
import type { FlowsClient } from './client';
import type { FlowCopy } from './copy';
import { FLOW_RUNNER_CAPABILITIES } from './device-signals';
import type { FlowRunView, PendingAction, RunFlowOptions } from './types';

/**
 * What the runner gives an extension's run: the run's client and the
 * runner's own ways to move on, so an extension's screens behave exactly
 * like the core ones (loading screen, field errors, failures, cancel).
 */
export interface FlowRunHost {
  /** The options the run was started with. */
  readonly options: RunFlowOptions;
  /** The run's client (token-scoped routes: get, advance, documents, init-session). */
  readonly client: FlowsClient;
  /** Advance the run with these inputs, as a core screen does (busy screen, inline field errors, failures). */
  advance(inputs?: Record<string, unknown>): Promise<void>;
  /** Cancel the run on the server and show what it answers. Does not call `options.onCancel`. */
  cancelRun(): void;
  /** Show this view (after a re-read). */
  setView(view: FlowRunView): void;
  /** End the run with this error (`onError`). */
  fail(error: unknown): void;
  /** Hand the settled run's result back (`onResult`), as the end screen's Done does. */
  finish(view: FlowRunView): void;
  /**
   * Start a face capture through the core engine. `purpose` is sent to
   * init-session (for example `check_in`); when the capture completes the
   * runner asks each run's `onFaceComplete` first.
   */
  startFace(toolId?: string, purpose?: string): void;
  /** Render again after the extension changed its own state. */
  rerender(): void;
  /** The resolved copy (SDK-init over the dashboard's), as of the last render. */
  copy(): FlowCopy | undefined;
}

/** What a render call gets: the current step and the runner's chrome. */
export interface FlowRenderContext {
  view: FlowRunView;
  /** The run's current step id ('' when none): per-step state is keyed on it. */
  stepKey: string;
  /** The theme's primary colour. */
  primary: string;
  busy: boolean;
  /** Per-field errors from the last advance the server refused. */
  fieldErrors: Record<string, string>;
  copy: FlowCopy | undefined;
  /** The display name the screens show for the operator (code first). */
  operatorName?: string;
  /** Report the pending action as unsupported (`unsupported_action`). */
  onUnsupported(): void;
}

/** A whole screen an extension shows inside the runner's frame. */
export interface FlowExtensionScreen {
  body: ReactNode;
  /** The frame's Cancel. */
  onCancel(): void;
}

/** An extra button on the end screen of a settled run. */
export interface FlowEndAction {
  label: string;
  onSelect(): void;
}

/** One run's side of an extension: created when a FlowRunner mounts. */
export interface FlowRunExtension {
  /** An advance succeeded with this view, just before it is shown. */
  onAdvanced?(next: FlowRunView): void;
  /**
   * An advance failed while `pending` was on screen. Resolve true when the
   * extension handled it (the runner then does nothing more).
   */
  onAdvanceError?(error: unknown, pending: PendingAction | null | undefined): Promise<boolean> | boolean;
  /** A screen shown before anything else (even the end screen), or null. */
  renderInterstitial?(ctx: FlowRenderContext): FlowExtensionScreen | null;
  /** A screen in place of a settled run's end screen, or null. */
  renderSettled?(ctx: FlowRenderContext): FlowExtensionScreen | null;
  /** An extra action on a settled run's end screen, or null. */
  endScreenAction?(ctx: FlowRenderContext): FlowEndAction | null;
  /**
   * The surface for this pending action, or null when it is not the
   * extension's. Asked before the core surfaces.
   */
  renderAction?(action: PendingAction, ctx: FlowRenderContext): ReactNode | null;
  /** A face capture started through `startFace` completed. Return true when handled. */
  onFaceComplete?(sessionId: string, identityId: string | undefined): boolean;
  /** A face capture ended without completing (cancelled, failed, or never started). */
  onFaceEnded?(): void;
}

/** An optional part of the runner, registered by its entry point. */
export interface FlowRunnerExtension {
  /** Unique name; registering the same name again replaces it. */
  name: string;
  /** Capabilities announced to the server while registered (after the core ones). */
  capabilities(): string[];
  /** Create this extension's state for one run. */
  createRun(host: FlowRunHost): FlowRunExtension;
}

/**
 * One registry per page, whatever module format loaded the SDK. The package
 * ships ESM and CJS builds; an app (or a bundler) can end up with the core in
 * one format and the address entry in the other, and a module-level Map would
 * then give each copy its own registry, so `registerAddress()` would not reach
 * the runner. The Map lives on globalThis under a registered symbol instead.
 */
const REGISTRY_KEY = Symbol.for('usesense.web-sdk.flowRunnerExtensions');

function sharedRegistry(): Map<string, FlowRunnerExtension> {
  const g = globalThis as unknown as Record<symbol, Map<string, FlowRunnerExtension> | undefined>;
  let r = g[REGISTRY_KEY];
  if (!(r instanceof Map)) {
    r = new Map<string, FlowRunnerExtension>();
    Object.defineProperty(g, REGISTRY_KEY, { value: r, enumerable: false, configurable: true, writable: false });
  }
  return r;
}

const registry = sharedRegistry();

/** Register a runner extension. Idempotent per name. */
export function registerFlowRunnerExtension(extension: FlowRunnerExtension): void {
  registry.set(extension.name, extension);
}

/** Remove a runner extension (tests, or an app that turns a part off). */
export function unregisterFlowRunnerExtension(name: string): void {
  registry.delete(name);
}

/** The registered extensions, in registration order. */
export function flowRunnerExtensions(): FlowRunnerExtension[] {
  return [...registry.values()];
}

/**
 * Every capability a run declares: the core runner's, then each registered
 * extension's, without duplicates.
 */
export function runnerCapabilities(): string[] {
  const out = [...FLOW_RUNNER_CAPABILITIES];
  for (const ext of registry.values()) {
    for (const c of ext.capabilities()) if (!out.includes(c)) out.push(c);
  }
  return out;
}
