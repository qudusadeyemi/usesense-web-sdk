'use client';

/**
 * <VerificationFlow/> -- mixed biometric + document orchestrator
 *
 * Drives the pure flow machine and renders the appropriate capture
 * component for each step. For document steps, owns the lifecycle:
 * startDocumentExtraction -> render <DocumentCapture/> -> submitDocumentImage.
 *
 * Strictly forward (v1): no go-back. The machine is shaped to make
 * `goBack` an additive transition.
 *
 * Biometric session data must be supplied per biometric step (host app
 * creates the session on its backend). Document sessions are created
 * automatically when the document step is entered.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { VerificationCaptureEngine } from './VerificationCaptureEngine';
import { DocumentCapture } from '../document-capture';
import {
  startDocumentExtraction,
  submitDocumentImage,
} from '../documents';
import { prepareImage } from '../upload/image-prep';
import { sharedUploadQueue, type UploadHandle, type UploadSnapshot } from '../upload/queue';
import { UploadInlineCard, useUploadSnapshot } from '../upload/ui';
import { PrimaryButton, SecondaryButton, Spinner, ThemeCtx } from '../flows/ui';
import { LIGHT_THEME } from '../flows/theme';
import type { DocumentResult } from '../documents';
import {
  cancel as cancelMachine,
  currentStep,
  init as initMachine,
  isComplete,
  recordResult,
  toResult,
} from '../flow/flow-machine';
import type { FlowState, FlowStep, MixedFlowResult } from '../flow/types';
import type { CaptureSessionData, Environment } from '../types';
import type { DocumentSession } from '../documents';

export interface VerificationFlowProps {
  /** Ordered list of steps to run. Must be non-empty. */
  steps: FlowStep[];

  /** API key (for document step session creation). */
  apiKey: string;

  /** API base URL. Defaults to https://api.usesense.ai/v1 */
  apiBaseUrl?: string;

  /** Environment override; otherwise inferred from apiKey. */
  environment?: Environment;

  /**
   * Resolves biometric session data when a biometric step is entered.
   * The host app should call its own backend to create a session and
   * return the resulting CaptureSessionData.
   */
  resolveBiometricSession: () => Promise<CaptureSessionData>;

  /** Brand colour applied to all child components. */
  primaryColor?: string;

  /** Called when every step has produced a result. */
  onComplete: (result: MixedFlowResult) => void;

  /** Called on unrecoverable error. */
  onError: (message: string) => void;

  /** Called when the user cancels the flow. */
  onCancel?: () => void;
}

type DocumentStepStage =
  | { stage: 'starting' }
  | { stage: 'capturing'; session: DocumentSession }
  | { stage: 'submitting'; session: DocumentSession; handle: UploadHandle<DocumentResult>; previewUrl: string | null }
  | { stage: 'error'; message: string };

export function VerificationFlow({
  steps,
  apiKey,
  apiBaseUrl,
  environment,
  resolveBiometricSession,
  primaryColor,
  onComplete,
  onError,
  onCancel,
}: VerificationFlowProps): JSX.Element | null {
  const [state, setState] = useState<FlowState>(() => initMachine(steps));
  const [biometricSession, setBiometricSession] = useState<CaptureSessionData | null>(null);
  const [docStage, setDocStage] = useState<DocumentStepStage | null>(null);
  // Bumped by Try again on the error screen: starts the document session again.
  const [docAttempt, setDocAttempt] = useState(0);
  const cancelledRef = useRef(false);

  const step = currentStep(state);

  // Notify on completion exactly once.
  useEffect(() => {
    if (isComplete(state)) {
      onComplete(toResult(state));
    }
  }, [state, onComplete]);

  // Resolve biometric session whenever we enter a biometric step.
  useEffect(() => {
    if (!step || step.kind !== 'biometric') {
      setBiometricSession(null);
      return;
    }
    let cancelled = false;
    setBiometricSession(null);
    resolveBiometricSession()
      .then((session) => {
        if (!cancelled) setBiometricSession(session);
      })
      .catch((err) => {
        if (!cancelled) onError(`Biometric session failed: ${err?.message ?? err}`);
      });
    return () => {
      cancelled = true;
    };
  }, [step, resolveBiometricSession, onError]);

  // Start a document session whenever we enter a document step.
  useEffect(() => {
    if (!step || step.kind !== 'document') {
      setDocStage(null);
      return;
    }
    if (!environment) {
      onError('VerificationFlow: environment is required for document steps');
      return;
    }
    let cancelled = false;
    setDocStage({ stage: 'starting' });
    startDocumentExtraction({
      apiKey,
      apiBaseUrl,
      environment,
      documentType: step.documentType,
      idSubtype: step.idSubtype,
    })
      .then((session) => {
        if (!cancelled) setDocStage({ stage: 'capturing', session });
      })
      .catch((err) => {
        const message = `Document session failed: ${err?.message ?? err}`;
        if (!cancelled) {
          setDocStage({ stage: 'error', message });
          onError(message);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [step, apiKey, apiBaseUrl, environment, onError, docAttempt]);

  const handleBiometricComplete = useCallback(
    (result: Parameters<NonNullable<Parameters<typeof VerificationCaptureEngine>[0]['onComplete']>>[0]) => {
      setState((prev) => recordResult(prev, { kind: 'biometric', result }));
    },
    [],
  );

  // The document goes through the shared upload queue: the shared image
  // prep, real byte progress on an inline card, quiet retries. A network or
  // server error never ends the flow: the card offers Try again.
  const handleDocumentCapture = useCallback(
    (blob: Blob) => {
      if (!step || step.kind !== 'document') return;
      if (!docStage || docStage.stage !== 'capturing') return;
      if (!environment) {
        onError('VerificationFlow: environment is required for document submit');
        return;
      }
      const { session } = docStage;
      const handle = sharedUploadQueue().add({
        kind: step.documentType === 'proof_of_address' ? 'proof_of_address' : 'document',
        prepare: () => prepareImage(blob, 'document'),
        send: (image, a) => submitDocumentImage({
          apiKey,
          apiBaseUrl,
          environment,
          session,
          image: { blob: image.blob, width: image.width, height: image.height, byteLength: image.byteLength },
          side: step.side,
          signal: a.signal,
          idempotencyKey: a.idempotencyKey,
          onProgress: a.onProgress,
          onBodySent: a.onBodySent,
        }),
      });
      let previewUrl: string | null = null;
      try { previewUrl = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : null; } catch { previewUrl = null; }
      setDocStage({ stage: 'submitting', session, handle, previewUrl });
      const un = handle.subscribe((snap: UploadSnapshot<DocumentResult>) => {
        if (snap.state.phase !== 'done') return;
        un();
        setState((prev) =>
          recordResult(prev, {
            kind: 'document',
            documentType: step.documentType,
            idSubtype: step.idSubtype,
            side: step.side,
            result: snap.value!,
          }),
        );
      });
    },
    [step, docStage, apiKey, apiBaseUrl, environment, onError],
  );

  const handleCancel = useCallback(() => {
    if (cancelledRef.current) return;
    cancelledRef.current = true;
    setState((prev) => cancelMachine(prev));
    onCancel?.();
  }, [onCancel]);

  const inferredEnv = useMemo(() => environment, [environment]);

  if (!step) return null; // complete or cancelled
  const theme = primaryColor ? { ...LIGHT_THEME, primary: primaryColor } : LIGHT_THEME;

  if (step.kind === 'biometric') {
    if (!biometricSession) {
      return <ThemeCtx.Provider value={theme}><FlowLoading message="Preparing biometric session…" /></ThemeCtx.Provider>;
    }
    return (
      <VerificationCaptureEngine
        sessionData={biometricSession}
        environment={inferredEnv}
        apiBaseUrl={apiBaseUrl}
        primaryColor={primaryColor}
        onComplete={handleBiometricComplete}
        onError={onError}
        onCancel={handleCancel}
      />
    );
  }

  // document step
  if (!docStage || docStage.stage === 'starting') {
    return <ThemeCtx.Provider value={theme}><FlowLoading message="Preparing document session…" /></ThemeCtx.Provider>;
  }
  if (docStage.stage === 'submitting') {
    const { session, handle, previewUrl } = docStage;
    const back = () => {
      handle.cancel();
      if (previewUrl) { try { URL.revokeObjectURL(previewUrl); } catch { /* gone */ } }
      setDocStage({ stage: 'capturing', session });
    };
    return (
      <ThemeCtx.Provider value={theme}>
        <DocumentSending handle={handle} previewUrl={previewUrl} color={theme.primary} onBack={back} />
      </ThemeCtx.Provider>
    );
  }
  if (docStage.stage === 'error') {
    // An error screen, never the loader: what went wrong, and a way on.
    return (
      <ThemeCtx.Provider value={theme}>
        <FlowError message={docStage.message} color={theme.primary} onRetry={() => setDocAttempt((n) => n + 1)} onCancel={handleCancel} />
      </ThemeCtx.Provider>
    );
  }
  return (
    <DocumentCapture
      documentType={step.documentType}
      idSubtype={step.idSubtype}
      side={step.side}
      primaryColor={primaryColor}
      onCapture={(blob) => {
        void handleDocumentCapture(blob);
      }}
      onCancel={handleCancel}
      onError={onError}
    />
  );
}

const OVERLAY: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: LIGHT_THEME.bg,
  color: LIGHT_THEME.fg,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 16,
  padding: 24,
  boxSizing: 'border-box',
  fontFamily: LIGHT_THEME.fontBody,
  fontSize: '0.95rem',
  zIndex: 9999,
};

function FlowLoading({ message }: { message: string }): JSX.Element {
  return (
    <div style={OVERLAY} role="status" aria-live="polite">
      <Spinner color={LIGHT_THEME.primary} />
      <span>{message}</span>
    </div>
  );
}

/** The document on its way: the inline card, with Cancel (back to the camera) and Try again. */
function DocumentSending({ handle, previewUrl, color, onBack }: { handle: UploadHandle<DocumentResult>; previewUrl: string | null; color: string; onBack: () => void }): JSX.Element {
  const snap = useUploadSnapshot(handle);
  return (
    <div style={OVERLAY}>
      <div style={{ width: '100%', maxWidth: 380, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <UploadInlineCard
          snapshot={snap}
          name="Document"
          previewUrl={previewUrl}
          color={color}
          onCancel={onBack}
          onRetry={() => handle.retry()}
          onKeepWaiting={() => handle.keepWaiting()}
          onRetake={onBack}
          retakeLabel="Take the photo again"
        />
      </div>
    </div>
  );
}

/** What went wrong, with Try again and Cancel. */
function FlowError({ message, color, onRetry, onCancel }: { message: string; color: string; onRetry: () => void; onCancel: () => void }): JSX.Element {
  return (
    <div style={OVERLAY}>
      <div role="alert" style={{ maxWidth: 380, textAlign: 'center', fontSize: 15 }}>{message}</div>
      <div style={{ width: '100%', maxWidth: 380, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <PrimaryButton color={color} onClick={onRetry}>Try again</PrimaryButton>
        <SecondaryButton onClick={onCancel}>Cancel</SecondaryButton>
      </div>
    </div>
  );
}
