import type { UploadEvent } from '../upload/events';
/**
 * Public types for the Flows runner.
 *
 * Sessions and Flows coexist: the existing single-step verifyFace /
 * captureDocument / SDK config types stay where they are. This file defines a
 * separate namespace so a host app reading the code knows which engine is in
 * play at the call site.
 */

import type { FlowAppearance } from './theme';
import type { FlowClientContext } from './client';
import type { FlowCopy } from './copy';

/** Mirrors the server's runtime states; SDK consumers usually only see these. */
export type FlowRunState =
  | 'pending'
  | 'in_progress'
  | 'stalled'
  | 'awaiting_review'
  | 'completed'
  | 'errored'
  | 'abandoned'
  | 'cancelled';

export type FlowOutcome = 'APPROVE' | 'REJECT' | 'MANUAL_REVIEW';

/**
 * One typed input on a form-capture step. A plain string `key` is the legacy
 * shorthand (the SDK humanises it into a label and renders a plain text input);
 * a FormField object carries the full per-field metadata so the SDK can render
 * the right input primitive, run the validators, and surface inline errors.
 * Mirrors modules/flows/types.ts in usesense-watchtower — keep both in sync.
 */
export type FormFieldType = 'text' | 'email' | 'tel' | 'number' | 'date' | 'select' | 'checkbox' | 'country';
export interface FormField {
  key: string;
  type: FormFieldType;
  label?: string;
  hint?: string;
  placeholder?: string;
  required?: boolean;
  initial?: string | number | boolean;
  validators?: {
    /** RE2-compatible regex; ignored by clients if it fails to parse. */
    pattern?: string;
    min_length?: number;
    max_length?: number;
    min?: number | string;
    max?: number | string;
    /** Overrides the default copy on any validation failure. */
    error_message?: string;
  };
  /** Required when type === 'select'. */
  options?: { value: string; label: string }[];
  /** ISO 3166-1 alpha-2 codes; required when type === 'country'. */
  allowed_countries?: string[];
}

export type InfoBulletIcon = 'check' | 'shield' | 'camera' | 'warning' | 'info';
export interface InfoBullet { icon?: InfoBulletIcon; text: string }
export interface InfoCta {
  label: string;
  /** When set, the SDK opens this URL in an in-app browser (or new tab on web)
   *  before advancing the run. Used for off-page consent / external steps. */
  open_url?: string;
}
export interface InfoSecondaryCta {
  label: string;
  /** "advance" continues the run; "cancel" calls cancel() on the run. */
  action: 'cancel' | 'advance';
}
/**
 * Server-driven info screen. Subsumes `redirect_to_consent` (still emitted
 * verbatim by the server for legacy SDKs and downgrade-safe info actions —
 * see action-contract.mdx for the rules). Unknown bullet icons SHOULD render
 * as the platform's default info glyph; never block on them.
 */
export interface InfoAction {
  kind: 'info';
  title: string;
  body?: string;
  image_url?: string;
  bullets?: InfoBullet[];
  primary_cta: InfoCta;
  secondary_cta?: InfoSecondaryCta;
}

/**
 * The action the server parked at. The SDK reads it and renders the matching
 * native surface; unknown kinds MUST surface as `FlowError.unsupportedAction`.
 * See guides/flows/action-contract.mdx.
 */
/** Which device camera a capture should use. */
export type CameraFacing = 'front' | 'rear';

/**
 * Capture-quality hints from the server contract. The SDK applies what the
 * browser supports; absent hints fall back to sensible defaults.
 */
export interface CaptureHints {
  /** Request full-resolution video before quality gates. */
  fullResolution?: boolean;
  /** Auto-capture once the document is framed, focused, and glare-free. */
  autoCapture?: boolean;
  /** Require sharp focus before capture. */
  requireFocus?: boolean;
  /** Reject frames with glare on the document. */
  detectGlare?: boolean;
  /** Offer the torch/flash control when the device supports it. */
  allowTorch?: boolean;
}

/**
 * How a position was established, strongest first. Part of the frozen
 * `location` wire contract (docs/sdk-specs/location-capture-contract.md in the
 * watchtower repo), so the values never change.
 */
export type CaptureRung =
  | 'validated_autocomplete'
  | 'at_the_door'
  | 'passive_inference'
  | 'walk_trace'
  | 'spoken_description'
  | 'neighbour_match'
  | 'agent_visit';

/** A document capture asked again: the retake screen's words (server proof of address, rule 13). */
export interface DocumentRetake {
  reason: 'unreadable' | 'wrong_document' | string;
  title: string;
  message: string;
  retriesLeft: number;
}

export type PendingAction =
  | { kind: 'capture'; capture: 'face'; toolId?: string; camera?: CameraFacing }
  | {
      kind: 'capture';
      capture: 'document';
      documentCategory: string;
      documentTypes?: string[];
      /** The one document already chosen (server proof of address): the capture screen's title. */
      documentType?: string;
      issuingCountries?: string[];
      /** Camera the document should be captured with. Defaults to 'rear'. */
      camera?: CameraFacing;
      /**
       * Which methods the subject may use, operator-configurable per step. The
       * subject is offered every allowed method. Absent -> both. Defaults to
       * ['camera', 'upload'].
       */
      captureMethods?: ('camera' | 'upload')[];
      /** Quality hints for a world-class capture. */
      captureHints?: CaptureHints;
      /**
       * Asked again (server proof of address, rule 13): what happened, why and
       * what to do, shown before the camera. `retriesLeft` counts the tries
       * after this one.
       */
      retake?: DocumentRetake;
    }
  | { kind: 'capture'; capture: 'form'; fields: (string | FormField)[] }
  /**
   * One foreground location reading (the "here now" burst). Sent only to a
   * client that declared `location_v1`. Every field but `kind` and `capture`
   * is optional. The shape is frozen: see location-capture-contract.md.
   */
  | {
      kind: 'capture';
      capture: 'location';
      toolId?: string;
      /**
       * Which rung to attempt. The client may achieve a lower one and report
       * it; it must never report a higher one than it performed.
       */
      locationRung?: CaptureRung;
      /**
       * Target horizontal accuracy in metres. Advisory, never a gate: sampling
       * stops early when it is reached, and otherwise the best fix is sent
       * with the accuracy actually achieved.
       */
      locationAccuracyTargetM?: number;
      /** Upper bound on sampling time. The web never samples longer than 10 s. */
      locationMaxWaitMs?: number;
      /**
       * The server may ask for a photo of the building alongside the
       * position. The screen then offers one, uploads it through the document
       * endpoint and sends the id as `frontage_document_id`. It is asked for
       * once and never required: the person can always continue without it.
       */
      requireFrontagePhoto?: boolean;
      /**
       * The server may ask for a hardware-attested position. The web has no
       * attestation, so it always submits `attested: false`.
       */
      requireAttestation?: boolean;
      /** Descriptors collected alongside the position. Same shape as `fields`. */
      descriptorFields?: (string | FormField)[];
    }
  /**
   * The address capture (Human at Address). Sent only to a client that
   * declared `address_capture_v1`; any other client gets plain form screens.
   * The web offers typed entry; map search is not built yet.
   */
  | {
      kind: 'capture';
      capture: 'address';
      toolId?: string;
      /** The step's settings. Absent values take the server's defaults. */
      addressConfig?: {
        place_type?: 'ask' | 'home' | 'shop';
        countries?: string[];
        entry_modes?: ('map' | 'typed')[];
        here_now?: 'offer' | 'require' | 'off';
      };
    }
  /**
   * A check-in at the address: a location reading, then a selfie through the
   * existing face capture. Sent only to a client that declared `check_in_v1`,
   * which the web does only where it can open the camera.
   */
  | {
      kind: 'capture';
      capture: 'check_in';
      toolId?: string;
      /** The residency window the check-in counts for. */
      window_id?: string;
      /**
       * The slot it must fall in, and whether it is unannounced (RE-24).
       * `attestation_nonce` is for native SDKs; a browser cannot attest, so
       * the web accepts it and ignores it (and the server does not send it to
       * web clients).
       */
      checkInConfig?: {
        slot?: { opens_at: string; closes_at: string }; unannounced?: boolean; expires_at?: string;
        attestation_nonce?: string; attestation_nonce_expires_at?: string;
      };
      /**
       * Whose address this check-in is for, in short form: the area typed and
       * the deepest region picked, never the street or a point. Shown on the
       * explanation. Either part may be missing.
       */
      subject_address?: SubjectAddress | null;
      /** The operator's display name, shown on the explanation. */
      operator_name?: string | null;
    }
  /**
   * Photos of the front door or shop front, taken with the in-page camera.
   * Sent only to a client that declared `door_photo_v1`, which the web does
   * only where it can open the camera.
   */
  | {
      kind: 'capture';
      capture: 'door';
      toolId?: string;
      /** Photos needed, 1 by default. */
      min_photos?: number;
      /** Photos allowed, 3 by default. */
      max_photos?: number;
    }
  /**
   * The agent visit screens (Human at Address 12.2, AV-21): when the person
   * is usually at the address, what to expect, then the booking. Sent only to
   * a client that declared `agent_visit_v1`; any other client gets the form
   * fallback. Answered through `/advance` with `visit_days`, `visit_band`,
   * optional `visit_phone`, `visit_directions` and `visit_choice`, after the
   * `address.agent_visit` consent is recorded on the run's consent route.
   */
  | {
      kind: 'capture';
      capture: 'visit';
      toolId?: string;
      visitConfig?: VisitConfig;
    }
  /** Device Trust with no camera: post the device's signals with `nonce`. */
  | { kind: 'capture'; capture: 'device'; toolId?: string; nonce?: string }
  | {
      kind: 'capture';
      capture: 'id_number';
      /**
       * The ID types the subject may pick from. Each carries the input field
       * name the value is submitted under plus optional numeric/length hints.
       * Mirrors the hosted runner's IdTypeOption.
       */
      idTypes: IdTypeOption[];
    }
  | InfoAction
  | { kind: 'redirect_to_consent'; consentUrl: string }
  /**
   * The run is held for a human reviewer (state `awaiting_review`). Nothing
   * is left for the person to do: the runner shows the review screen and
   * resolves with state `awaiting_review`. `instructions` is the reviewer's
   * note, never shown to the person.
   */
  | { kind: 'await_review'; stepId: string; instructions?: string };

/** A band of the day a visit can fall in (12.2). */
export type VisitBand = 'morning' | 'afternoon' | 'evening';

/** What the visit screens need (haa-phase3-contract.md, "SDK capture kind `visit`"). */
export interface VisitConfig {
  visit_id?: string;
  /** The next working days, Place dates (YYYY-MM-DD). */
  days?: string[];
  bands?: VisitBand[];
  /** The person may confirm the address another way instead. */
  choice?: boolean;
  /** The run holds no contact number: ask for one. */
  needs_phone?: boolean;
  consent?: { purpose: 'address.agent_visit' | string; text_version: string; screen_id: string };
  /** What to expect: the working days and the description the agent will use. */
  expect?: { working_days?: number; description?: string | null };
  /** A second attempt after one that could not be completed. */
  rebooking?: boolean;
}

/** One selectable ID type on an id_number capture step. */
export interface IdTypeOption {
  /** Stable id_type value submitted to the server. */
  value: string;
  /** Human label shown on the picker chip. */
  label: string;
  /** Optional helper text under the label / input placeholder. */
  hint?: string;
  /** The input key the entered number is submitted under (e.g. "id_number"). */
  field: string;
  /** Expected exact length; used to gate Continue and cap the input. */
  maxLength?: number;
  /** When true, strip non-digits and use a numeric keypad. */
  numeric?: boolean;
}

/** The check-in result an advance returns beside the run view (haa-phase1-contract.md). */
export interface CheckInOutcome {
  result: string;
  unit_date?: string | null;
  message_key: string;
}

/** The door checks an advance returns beside the run view, once the server has them. */
export interface DoorOutcome {
  outcome: string;
  checks?: Record<string, unknown>;
  message_key: string;
  rescan_allowed?: boolean;
}

export interface FlowRunView {
  flowRun: {
    id: string;
    state: FlowRunState;
    outcome: FlowOutcome | null;
    cursorStepId: string | null;
    environment: 'sandbox' | 'production';
    pendingAction: PendingAction | null;
  };
  definitionSteps: Array<{ id: string; type: string; label: string; toolId?: string }>;
  /** Present on the advance that submitted a check-in: what the server decided. */
  check_in?: CheckInOutcome;
  /** Present on the advance that submitted door photos, when the server has checks. */
  door?: DoorOutcome;
  stepRuns: Array<Record<string, unknown>>;
  branding: {
    display_name: string;
    logo_url: string | null;
    primary_color: string;
    redirect_url: string | null;
    /** White-label appearance configured by the operator in the dashboard.
     *  Merged under any SDK-init `appearance` (SDK > server > default). */
    appearance?: FlowAppearance;
    /** White-label copy overrides (org -> flow layered server-side). Merged
     *  under any SDK-init `copy` (SDK > server > default). */
    copy?: FlowCopy;
  } | null;
}

/**
 * Final state the host app receives when run() resolves. `state` is
 * `awaiting_review` when the run is held for a human reviewer: the person is
 * done, and the final decision arrives later by webhook
 * (`flow_run.completed`).
 */
export interface FlowRunResult {
  flowRunId: string;
  state: FlowRunState;
  outcome: FlowOutcome | null;
}

/** Uniform error taxonomy across every SDK. See guides/flows/errors.mdx. */
export type FlowErrorCode =
  | 'token_expired'
  | 'token_invalid'
  | 'network_unavailable'
  | 'permission_denied'
  | 'provider_unavailable'
  | 'cancelled'
  | 'unsupported_action'
  /** Server form validation failed; `details.errors` carries the per-field
   *  messages. The runner surfaces these inline rather than terminating. */
  | 'invalid_input'
  | 'unknown';

/** One per-field error returned by the server on a 422 invalid_input response. */
export interface FormFieldError { field_key: string; message: string }

/** The short form of a subject's claimed address (contract, "Progress"). */
export interface SubjectAddress {
  area?: string | null;
  region: string;
}

export class FlowError extends Error {
  readonly code: FlowErrorCode;
  /** Optional server-side error code passed through verbatim. */
  readonly serverCode?: string;
  /** Populated when code === 'invalid_input'. Mirrors the server's
   *  `details.errors` array so the SDK can highlight each offending field. */
  readonly details?: { errors?: FormFieldError[] };
  /** The HTTP status of the refused request, when there was one. */
  readonly status?: number;
  /** The field a 400 names (`field` on the server's error), when it names one. */
  readonly field?: string;
  constructor(code: FlowErrorCode, message: string, serverCode?: string, details?: { errors?: FormFieldError[] }, status?: number, field?: string) {
    super(message);
    if (field) this.field = field;
    this.name = 'FlowError';
    this.code = code;
    this.serverCode = serverCode;
    this.details = details;
    this.status = status;
  }
}

export interface RunFlowOptions {
  /** From `POST /v1/flow-runs`. */
  flowRunId: string;
  /** Per-run bearer minted alongside flowRunId. */
  sdkToken: string;
  /** Override the API base URL (testing / on-prem). Default: https://api.usesense.ai */
  apiBaseUrl?: string;
  /**
   * 'hosted' runs the Flow through a hosted runner link
   * (/flow-runs/:id/hosted*?t=<token>) instead of the SDK endpoints; pass the
   * link's token as `sdkToken` and the API base the hosted endpoints live
   * under as `apiBaseUrl`. Default 'sdk'.
   */
  mode?: 'sdk' | 'hosted';
  /** Sent as `client_context` on face init-session (hosted runner identity). */
  clientContext?: FlowClientContext;
  /** Mount target. Default: a fresh full-screen overlay appended to document.body. */
  container?: HTMLElement;
  /**
   * White-label appearance (colors, typography, shape, logo, background, mode).
   * Developer-supplied at SDK init; merged OVER the operator's dashboard
   * appearance (SDK > server > built-in default). `appearance.mode` ('light' |
   * 'dark' | 'auto', default 'auto') controls the colour scheme. Everything is
   * optional — omit to inherit the hosted-page look.
   */
  appearance?: FlowAppearance;
  /**
   * White-label copy overrides (welcome, per-surface titles/bodies, button
   * labels, errors, privacy disclosures). Developer-supplied at SDK init; merged
   * OVER the operator's dashboard copy (SDK > server > built-in default). Omit a
   * key to keep the default string.
   */
  copy?: FlowCopy;
  /**
   * The brand name shown in the runner's header, primer and "Secured by"
   * footer. Developer-supplied; wins over the operator's dashboard display
   * name, as `appearance` does over the dashboard appearance. Omit to use the
   * dashboard name.
   */
  displayName?: string;
  /** Fired when the subject (or the SDK) cancels mid-run. */
  onCancel?: () => void;
  /**
   * Every upload of the run (documents, photos, the face scan), with the
   * names the native SDKs and the wrappers use: UPLOAD_STARTED,
   * UPLOAD_PROGRESS, UPLOAD_COMPLETED (`{ item_id, kind, bytes_sent,
   * bytes_total, percent }`) and UPLOAD_FAILED (`{ item_id, kind, reason,
   * retryable }`).
   */
  onUploadEvent?: (event: UploadEvent) => void;
}
