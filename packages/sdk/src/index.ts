/**
 * UseSense Web SDK v4.1.0
 *
 * Drop-in biometric verification widget that matches the exact experience
 * of the hosted enrollment and verification flows.
 *
 * @example React Component (recommended)
 * ```tsx
 * import { VerificationCaptureEngine } from '@usesense/web-sdk';
 *
 * <VerificationCaptureEngine
 *   sessionData={sessionData}
 *   environment="production"
 *   onComplete={(result) => console.log(result)}
 *   onError={(error) => console.error(error)}
 * />
 * ```
 *
 * @example Vanilla JavaScript
 * ```js
 * import { UseSenseSDK } from '@usesense/web-sdk';
 *
 * const sdk = new UseSenseSDK({ apiKey: '...', environment: 'production' });
 * sdk.on('complete', (result) => console.log(result));
 * sdk.start();
 * ```
 */

// ── Main React Component ────────────────────────────────────────────────
export { VerificationCaptureEngine } from './components/VerificationCaptureEngine';
/** Design tokens for the capture UI. Supply via the `theme` prop on
 *  VerificationCaptureEngine; Flows pass their FlowAppearance automatically. */
export type { EngineTheme } from './components/styles';
export type { CaptureColors } from './capture/quality-gate';
export { StraightLineCaptureEngine } from './components/StraightLineCaptureEngine';
export type { StraightLineCaptureEngineProps } from './components/StraightLineCaptureEngine';

// ── Mixed-Mode Verification Flow ────────────────────────────────────────
export { VerificationFlow } from './components/VerificationFlow';
export type { VerificationFlowProps } from './components/VerificationFlow';
export type {
  FlowStep,
  FlowStepResult,
  FlowState,
  FlowStatus,
  MixedFlowResult,
} from './flow/types';
export {
  init as initFlowMachine,
  currentStep as currentFlowStep,
  recordResult as recordFlowResult,
  cancel as cancelFlow,
  isComplete as isFlowComplete,
  toResult as flowToResult,
  progress as flowProgress,
  InvalidFlowError,
} from './flow/flow-machine';

// ── LiveSense v4: Zoom Motion UI (X-2) ──────────────────────────────────
export {
  ZoomPrompt,
  ZOOM_PROMPT_TRANSITION_MS,
  ZOOM_PROMPT_ENLARGED_SCALE,
} from './components/ZoomPrompt';
export type {
  ZoomPromptProps,
  ZoomOvalState,
  ZoomGuidanceTone,
} from './components/ZoomPrompt';

// ── LiveSense v4 Capture Engine (X-5 + X-7) ─────────────────────────────
export { V4CaptureEngine } from './components/V4CaptureEngine';
export type {
  V4CaptureEngineProps,
  V4Phase,
  V4Verdict,
} from './components/V4CaptureEngine';

// ── Vanilla JS SDK ──────────────────────────────────────────────────────
export { UseSenseSDK } from './sdk';

// ── Flows ───────────────────────────────────────────────────────────────
// Coexists with Sessions: parallel entry point, not a replacement. See
// guides/flows/sessions-vs-flows in the API docs for when to use which.
export { flows, FlowRunner, createFlowsClient, FlowError } from './flows';
export {
  resolveTheme, mergeAppearance, injectBrandFonts, flowThemeToEngineTheme, LIGHT_THEME, DARK_THEME,
  collectDeviceBinding, deviceBindingFrom, waitForForeground, deviceSignalsNeedsReload,
  DEVICE_SIGNALS_CAPABILITY, FLOW_RUNNER_CAPABILITIES, runnerCapabilities,
} from './flows';
export type {
  FlowTheme, ThemePreference, FlowAppearance, AppearanceColors, AppearanceTypography, AppearanceShape,
  AppearanceIcons, AppearanceLoader, FlowCopy, DeviceBinding, ForegroundEnv, FlowClientContext,
} from './flows';
export type {
  CameraFacing, CaptureHints, CaptureRung,
  FlowsClient, FlowsClientOptions, InitSessionResponse, UploadDocumentResponse,
  FlowErrorCode, FlowOutcome, FlowRunResult, FlowRunState, FlowRunView,
  FormField, FormFieldError, FormFieldType,
  InfoAction, InfoBullet, InfoBulletIcon, InfoCta, InfoSecondaryCta,
  PendingAction, DocumentRetake, RunFlowOptions, AppearanceCapture,
  SubjectAddress, VisitBand, VisitConfig,
  FlowRunnerExtension, FlowRunExtension, FlowRunHost, FlowRenderContext, FlowExtensionScreen, FlowEndAction,
} from './flows';

// ── Silent device check (Your KYC) ──────────────────────────────────────
// Headless: no UI, no camera, no permission prompt. Runs next to the
// customer's own KYC provider; the score is read server-side only.
export {
  deviceCheck, DEVICE_CHECK_TIMEOUT_MS, DEVICE_CHECK_FOREGROUND_TIMEOUT_MS, DEVICE_CHECK_RETRY_DELAY_MS,
} from './device-check';
export type {
  DeviceCheck, DeviceCheckOptions, DeviceCheckResult, DeviceCheckSuccess, DeviceCheckFailure,
  DeviceCheckError, DeviceCheckErrorCode, DeviceCheckPhase,
} from './device-check';

// ── API Client ──────────────────────────────────────────────────────────
export { createSession, uploadSignals, completeSession, exchangeToken, UPLOAD_RETRY, requestChallengeFallback, ChallengeFallbackError } from './api-client';
export type {
  SdkVersion,
  ChallengeFallbackParams,
  ChallengeFallbackResponse,
  ChallengeFallbackErrorCode,
  ChallengeFallbackReason,
} from './api-client';
export { webClientContext, resolveClientContext } from './client-context';
export type { ClientContext } from './client-context';
export {
  EXTRA_CHECK_COLORS,
  EXTRA_CHECK_COPY,
  endScreenCopy,
  resultScreen,
} from './capture/extra-check';
export type { EndScreen, EndScreenCopy, ExtraCheckType } from './capture/extra-check';

// ── Capture brand (BRAND-v1) ────────────────────────────────────────────
export {
  resolveCaptureTheme, captureThemeVars, captureThemeTrace, lightenUntilPasses, passesOnCamera, contrast,
  SENSE_PAGE_DEFAULTS, SENSE_ACCENT_DEFAULTS, CAPTURE_FIXED_COLORS, CAMERA_CONTRAST_REFERENCE, CAMERA_MIN_CONTRAST,
} from './capture/capture-theme';
export type {
  CaptureTheme, CaptureThemeInput, CaptureServerBranding, CaptureLegacyBrand, CaptureBrandSource,
} from './capture/capture-theme';
export { CaptureStrings, CAPTURE_COPY_DEFAULTS, mergeCaptureCopy, fillPlaceholders } from './capture/capture-copy';
export type { CaptureCopy } from './capture/capture-copy';
export { CapturePreview, CAPTURE_PREVIEW_SCREENS } from './components/CapturePreview';
export type { CapturePreviewProps, CapturePreviewScreen } from './components/CapturePreview';

// ── Capture Utilities ───────────────────────────────────────────────────
export { collectWebIntegritySignals } from './capture/web-integrity';
// Capture-source evidence (G03): what the browser reports about the camera.
// The hosted runner uses collectCaptureSourceEvidence for document captures.
export {
  collectCameraInventory, collectCaptureSourceEvidence, matchVirtualCameraLabel, VIRTUAL_CAMERA_DRIVERS,
} from './capture/capture-source';
export type {
  CameraInventory, CaptureSourceEvidence, VirtualCameraDriver, VirtualCameraMatch,
} from './capture/capture-source';
export {
  initFaceMesh,
  isFaceMeshReady,
  disposeFaceMesh,
  preloadMediaPipeAssets,
  evaluateFaceGuide,
  extractFrameSignal,
  fitOnDevice3DMM,
  computeCrossFrameConsistency,
  computePreliminaryGCScore,
} from './capture/media-pipe';

// ── MediaPipe Model Info (canonical sha256, version, CDN URL) ──────────
// Generated/synced by the mediapipe-sdk-sync workflow in usesense-watchtower.
export { MediaPipeModelInfo } from './mediapipe-model-info';

// ── Covered-face change watch (COVER-v1.md section 2) ──────────────────
export { CoverWatch, COVER_WATCH, measureFaceRegions } from './capture/face-cover';

// ── Suspicion Engine ────────────────────────────────────────────────────
export { SuspicionEngine } from './capture/suspicion-engine';

// ── LiveSense v4: Zoom Motion Controller (X-3) ──────────────────────────
export { ZoomMotionController } from './capture/zoom-motion';
export type {
  ZoomObservation,
  ZoomState,
  ZoomFailureReason,
  ZoomMotionStats,
  ZoomMotionConfig,
  ZoomTransitionListener,
  FaceBoundingBox,
  HeadPoseDegrees,
} from './capture/zoom-motion';

// ── LiveSense v4: High-rate frame capture (X-4) ─────────────────────────
export {
  V4FrameCapture,
  V4_JPEG_QUALITY,
  V4_TARGET_FRAME_INTERVAL_MS,
  V4_MAX_FRAMES,
  V4_MIN_FRAMES,
} from './capture/v4-capture';
export type {
  V4CapturedFrame,
  V4CaptureConfig,
  V4CaptureStats,
  V4FrameListener,
} from './capture/v4-capture';

// ── Screen Detection ────────────────────────────────────────────────────
export { computeScreenDetectionSignals } from './capture/screen-detection';

// SNR Phase 1 client code removed in X-9. Server-side revert predates this.

// ── Inline Step-Up ──────────────────────────────────────────────────────
export { runFlashReflection } from './capture/flash-reflection';
export { runRMAS } from './capture/rmas';
export { runStepUp } from './capture/step-up-orchestrator';

// ── Crypto Utilities ────────────────────────────────────────────────────
export {
  hashFrame,
  computeMeshDigest,
  computeBindingProof,
  hexToBytes,
  bytesToHex,
} from './utils/crypto';

// ── LiveSense v4: Hash Chain + Signer (X-6) ─────────────────────────────
export {
  HashChainBuilder,
  WebAuthnSigner,
  EphemeralKeySigner,
  createChainSigner,
  isWebAuthnPlatformAvailable,
  buildChainUploadPayload,
} from './capture/hash-chain';
export type {
  ChainSigner,
  ChainAssuranceLevel,
  ChainUploadPayload,
  ChainSignerFactoryOptions,
  WebAuthnCredentialLike,
} from './capture/hash-chain';

// ── Error Utilities ─────────────────────────────────────────────────────
export { createError, getCameraErrorMessage, getUserMessage } from './utils/errors';

// ── Environment Utilities ────────────────────────────────────────────────
export { detectEnvironmentFromKey } from './utils/env';

// ── Document Extraction ─────────────────────────────────────────────────
export {
  startDocumentExtraction,
  submitDocumentImage,
  getDocument,
} from './documents';
export type {
  DocumentType,
  IdSubtype,
  DocumentSide,
  DocumentStatus,
  DocumentSession,
  DocumentImage,
  DocumentExtraction,
  DocumentResult,
  StartDocumentExtractionParams,
  SubmitDocumentImageParams,
  GetDocumentParams,
} from './documents';
export {
  prepareDocumentImage,
  computeResizeTarget,
  MAX_PRE_BASE64_BYTES,
  DocumentImageTooLargeError,
} from './prepare-document-image';
export type {
  PrepareDocumentImageParams,
  ResizeInput,
  ResizeTarget,
} from './prepare-document-image';
export { DocumentCapture } from './document-capture';
export type { DocumentCaptureProps } from './document-capture';
export {
  aspectRatioForDocument,
  computeFrameRect,
  STABILITY_THRESHOLDS,
} from './document-capture-helpers';
export type {
  StabilityMetrics,
  StabilityThresholds,
  FrameRect,
} from './document-capture-helpers';

// ── Types ───────────────────────────────────────────────────────────────
export type {
  // Core
  SessionType,
  Environment,
  ChallengeType,
  Decision,
  CapturePhase,

  // Session data
  CaptureSessionData,
  SessionBranding,
  EvidenceSessionBlock,
  PolicyData,
  UploadConfig,
  GeometricCoherenceConfig,
  InlineStepUpPolicy,

  // Server-side init
  CreateTokenResponse,
  ExchangeTokenResponse,

  // Challenge specs
  FollowDotChallenge,
  FollowDotWaypoint,
  HeadTurnChallenge,
  HeadTurnStep,
  SpeakPhraseChallenge,

  // Results
  PillarVerdict,
  CaptureResult,

  // Face guide
  FaceGuideStatus,

  // MediaPipe / Mesh
  FrameSignal,
  OnDevice3DMMFit,
  VerificationFrame,
  VerificationPackage,
  FaceMeshFrameSignal,
  FaceMeshSignals,

  // Web integrity
  WebIntegritySignals,
  ScreenDetectionSignals,

  // Suspicion
  SuspicionSignal,
  SuspicionSnapshot,
  SuspicionData,

  // Inline Step-Up
  FlashResult,
  FlashReflectionEvidence,
  RMASAction,
  RMASEvidence,
  InlineStepUpEvidence,

  // Challenge responses
  ChallengeResponse,
  FollowDotChallengeResponse,
  HeadTurnChallengeResponse,
  SpeakPhraseChallengeResponse,
  NoneChallengeResponse,

  // Metadata
  SignalMetadata,
  FramesManifestEntry,

  // API
  CreateSessionResponse,
  UploadSignalsResponse,
  CompleteSessionResponse,

  // Component props
  VerificationCaptureEngineProps,

  // SDK config
  UseSenseSDKConfig,

  // Errors
  ErrorCode,
  UseSenseError,
} from './types';

// ── Uploads (UPLOAD-v1) ──
// One upload experience for every file the SDK sends: a queue with real
// byte progress, quiet retries, offline pause and retake, the upload copy
// group, the shared image prep, and the components the SDK screens use.
export { subscribeUploadEvents } from './upload/events';
export type { UploadEvent, UploadEventName, UploadEventListener, UploadKind, UploadProgressData, UploadFailedData } from './upload/events';
export { UPLOAD_COPY_DEFAULTS } from './upload/copy';
export type { UploadCopy } from './upload/copy';
export { UploadQueue, sharedUploadQueue, UploadRetakeError } from './upload/queue';
export type { UploadState, UploadPhase, UploadSnapshot, UploadAttempt, UploadSpec, UploadHandle, UploadQueueOptions, Connectivity } from './upload/queue';
export { prepareImage, IMAGE_MAX_EDGE, IMAGE_JPEG_QUALITY, ImageTooLargeError } from './upload/image-prep';
export type { PreparedImage, ImageKind, ImagePrepEnv } from './upload/image-prep';
export { setDefaultTransport, UPLOAD_LIMITS } from './upload/transport';
export type { Transport, TransportRequest, TransportResponse } from './upload/transport';
export { UploadInlineCard, UploadThumbnailTray, UploadBar, useUploadSnapshot } from './upload/ui';
export type { UploadInlineCardProps, TrayItem } from './upload/ui';
