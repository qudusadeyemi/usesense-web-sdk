/**
 * client.ts: fetch wrapper for the Flow runner endpoints.
 *
 * Two modes, same server handlers:
 *  - 'sdk' (default): /v1/sdk/flow-runs/:id/*, Bearer auth with the sdkToken
 *    minted by POST /v1/flow-runs. Bearer keeps the token out of URLs (which
 *    end up in server logs and browser history).
 *  - 'hosted': /flow-runs/:id/hosted*?t=<token>, the token-gated endpoints
 *    behind a hosted runner link. The link already carries the token in its
 *    URL, so nothing new is exposed. Used by Watchtower's hosted runner page.
 */

import { SDK_CAPABILITIES } from '../capture/step-up-round';
import type { DeviceBinding } from './device-signals';
import { runnerCapabilities } from './extension';
import { FlowError, type FlowRunView, type SubjectAddress } from './types';
import { resolveClientContext } from '../client-context';
import { apiOrigin } from '../utils/api-base';
import { REQUEST_TIMEOUT_MS, UPLOAD_LIMITS, isAbortError, retryAfterMs, sendOnce, transportFor, type TransportResponse } from '../upload/transport';


/** Response shape from POST /flow-runs/init-session (face capture seed). */
export interface InitSessionResponse {
  session_id: string;
  session_token: string;
  nonce: string;
  policy: unknown;
  upload: unknown;
  geometric_coherence: unknown;
  /** EVIDENCE-v1 block (optional; older servers never send it). */
  evidence?: unknown;
  /**
   * The session's environment. Sent by the out-of-run check-in init-session
   * (contract, "Out of a run"), where no run view says it; the in-run route
   * does not send it.
   */
  environment?: 'sandbox' | 'production';
  /**
   * Out of a run only: whose address the check-in is for, in short form
   * (contract, "Progress"), and the operator's display name. Either may be
   * null.
   */
  subject_address?: SubjectAddress | null;
  operator_name?: string | null;
}

export interface UploadDocumentResponse {
  document_id: string;
  status: 'completed' | 'failed';
  reason?: 'unreadable' | 'provider' | 'too_large' | 'incomplete';
  /** The server's instruction for the reasons where our built-in copy would be
   *  wrong ('too_large', 'incomplete'): only the server knows the limit that
   *  was exceeded, or that the bytes arrived cut short. */
  message?: string;
  /**
   * The address vision check's result for a frontage or door photo, when the
   * check is on (haa-vision-contract.md section 4). Read with readVision.
   */
  vision?: unknown;
}

export interface FlowsClient {
  get(): Promise<FlowRunView>;
  advance(inputs: Record<string, unknown>): Promise<FlowRunView>;
  cancel(): Promise<FlowRunView>;
  /** Settle a parked Device Trust step with the device's signals (no camera). */
  submitDeviceSignals(nonce: string, channelIntegrity: Record<string, unknown>): Promise<FlowRunView>;
  /**
   * Start a face capture. `deviceBinding` (the device fingerprint inputs) lets
   * the server reuse a Device Trust check from earlier in the run only when it
   * came from this device. `purpose` marks a face capture made for an
   * extension's step (the address entry's check-in sends `check_in`, spec
   * 8.9, SDK-32); omitted for every other face capture.
   */
  initSession(toolId?: string, deviceBinding?: DeviceBinding | null, purpose?: string): Promise<InitSessionResponse>;
  uploadDocument(payload: {
    data: string;
    mimeType: string;
    side: string;
    documentType?: string;
    /**
     * How the subject supplied the document: 'camera' for a live capture,
     * 'upload' for a file they chose. The server tailors failure guidance to
     * it -- "hold the document still and wait for the camera to focus" is right
     * for a capture and meaningless for someone who picked an existing file.
     * Optional; omitting it makes the server fall back to the step's configured
     * capture methods.
     */
    captureMethod?: 'camera' | 'upload';
    /**
     * Client-reported capture-source evidence for the document camera (G03),
     * from collectCaptureSourceEvidence. The server reads it only when
     * captureMethod is 'camera' and treats it as evidence, never proof.
     */
    captureSource?: unknown;
  }, attempt?: UploadRequestOptions): Promise<UploadDocumentResponse>;
}

/**
 * One upload attempt's hooks, from the upload queue (upload/queue.ts). All
 * optional: without them an upload is one plain attempt with the idle and
 * total timeouts.
 */
export interface UploadRequestOptions {
  signal?: AbortSignal;
  /** Sent as `Idempotency-Key`, the same on every attempt of one item. */
  idempotencyKey?: string;
  onProgress?: (sent: number, total: number) => void;
  onBodySent?: () => void;
}

/** Client context the hosted runner declares on init-session (schema v1). */
export interface FlowClientContext {
  schema_version: 1;
  sdk: { name: string; version?: string; build?: string };
  app?: { identifier?: string; version?: string; build?: string };
}

export interface FlowsClientOptions {
  flowRunId: string;
  /** The run's token: the sdkToken (mode 'sdk') or the hosted link's `t` (mode 'hosted'). */
  sdkToken: string;
  /**
   * API base. Mode 'sdk' appends /v1/sdk/flow-runs (default
   * https://api.usesense.ai). Mode 'hosted' appends /flow-runs/:id/hosted, so
   * pass the base the hosted endpoints live under.
   */
  apiBaseUrl?: string;
  /** Which endpoints to call. Default 'sdk'. */
  mode?: 'sdk' | 'hosted';
  /**
   * Sent as `client_context` on init-session. Defaults to this SDK's own
   * (`{ schema_version: 1, sdk: { name: 'web', version } }`); the hosted
   * runner passes its own, and a web one without a version gets this SDK's.
   */
  clientContext?: FlowClientContext;
  fetcher?: typeof fetch; // injectable for tests
}

/**
 * Translates the server's HTTP/JSON error envelope into the SDK's FlowError
 * taxonomy. Anything we cannot recognise becomes FlowError('unknown', …).
 */
export async function readError(res: Response): Promise<FlowError> {
  let body: { error?: string; code?: string; field?: string; details?: { errors?: { field_key: string; message: string }[] } } = {};
  try { body = await res.json(); } catch { /* non-JSON body */ }
  return errorFromBody(res.status, body);
}

/** The same translation for an upload attempt's answer (status, header, text). */
export function readTransportError(r: TransportResponse): FlowError {
  let body: Parameters<typeof errorFromBody>[1] = {};
  try { body = JSON.parse(r.text); } catch { /* non-JSON body */ }
  const err = errorFromBody(r.status, body);
  // The upload queue honours the Retry-After of a 429 and of a 409
  // upload_in_progress (the same key still being worked on), clamped to 10 s.
  if (r.status === 429 || r.status === 409) Object.defineProperty(err, 'retryAfterMs', { value: retryAfterMs(r.header('retry-after')), enumerable: false });
  return err;
}

function errorFromBody(st: number, body: { error?: string; code?: string; field?: string; details?: { errors?: { field_key: string; message: string }[] } }): FlowError {
  const code = body.code ?? '';
  const message = body.error ?? `Request failed with status ${st}`;
  if (st === 401 || code === 'token_expired') return new FlowError('token_expired', message, code, undefined, st);
  if (st === 403 || code === 'forbidden') return new FlowError('token_invalid', message, code, undefined, st);
  // 422 invalid_input — preserve details.errors so the runner can highlight
  // each offending field inline instead of failing the whole run.
  if (code === 'invalid_input') return new FlowError('invalid_input', message, code, body.details, st);
  if (st >= 500 || code === 'provider_unavailable' || code === 'internal') return new FlowError('provider_unavailable', message, code, undefined, st);
  return new FlowError('unknown', message, code, undefined, st, typeof body.field === 'string' ? body.field : undefined);
}

export function createFlowsClient(opts: FlowsClientOptions): FlowsClient {
  const { flowRunId, sdkToken, apiBaseUrl, fetcher, clientContext } = opts;
  const hosted = opts.mode === 'hosted';
  const f = fetcher ?? fetch.bind(globalThis);
  const base = apiOrigin(apiBaseUrl);
  const run = encodeURIComponent(flowRunId);
  // `suffix` is the route ('' | '/advance' | ...) plus an optional '?query'.
  const url = (suffix: string) => {
    if (!hosted) return `${base}/v1/sdk/flow-runs/${run}${suffix}`;
    const [path, query] = suffix.split('?');
    const t = `t=${encodeURIComponent(sdkToken)}`;
    return `${base}/flow-runs/${run}/hosted${path}?${t}${query ? `&${query}` : ''}`;
  };
  const headers = (): Record<string, string> => (hosted
    ? { 'content-type': 'application/json' }
    : { authorization: `Bearer ${sdkToken}`, 'content-type': 'application/json' });

  async function send<T>(input: { method: string; suffix: string; body?: unknown }): Promise<T> {
    let res: Response;
    // Every request has a limit: a fetch with none can hang the runner forever.
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), REQUEST_TIMEOUT_MS) : undefined;
    try {
      res = await f(url(input.suffix), {
        method: input.method,
        headers: headers(),
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
        ...(ctl ? { signal: ctl.signal } : {}),
      });
    } catch (e) {
      throw new FlowError('network_unavailable', ctl?.signal.aborted ? 'The request timed out' : e instanceof Error ? e.message : 'Network unavailable');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (!res.ok) throw await readError(res);
    return (await res.json()) as T;
  }

  // Documents go through the upload transport: XHR byte progress (or the
  // injected fetch), the idle timeout, and the queue's signal. The wire
  // format is unchanged: JSON with base64 `data` (SPEC decision 4).
  async function upload<T>(suffix: string, body: unknown, o: UploadRequestOptions = {}): Promise<T> {
    let r: TransportResponse;
    try {
      r = await sendOnce(transportFor(fetcher), {
        url: url(suffix),
        method: 'POST',
        headers: { ...headers(), ...(o.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : {}) },
        body: JSON.stringify(body),
        signal: o.signal,
        onUploadProgress: o.onProgress,
        onBodySent: o.onBodySent,
      }, { idleTimeoutMs: UPLOAD_LIMITS.idleTimeoutMs, timeoutMs: o.signal ? undefined : UPLOAD_LIMITS.totalTimeoutMs });
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw new FlowError('network_unavailable', e instanceof Error ? e.message : 'Network unavailable');
    }
    if (r.status < 200 || r.status >= 300) throw readTransportError(r);
    return JSON.parse(r.text) as T;
  }

  // Read once per run: what this page can complete does not change mid-run.
  const capabilities = runnerCapabilities();
  return {
    // Both declare every capability: device_signals_v1 so a Device Trust step
    // is served as a device capture rather than settled from the network
    // alone, and those of each registered runner extension (extension.ts),
    // such as the Human at Address kinds of the address entry.
    get: () => send<FlowRunView>({ method: 'GET', suffix: `?caps=${capabilities.join(',')}` }),
    advance: (inputs) => send<FlowRunView>({ method: 'POST', suffix: '/advance', body: { inputs, client: { capabilities } } }),
    submitDeviceSignals: (nonce, channelIntegrity) => send<FlowRunView>({
      method: 'POST', suffix: '/device-signals',
      body: { nonce, channel_integrity: channelIntegrity, client: { capabilities } },
    }),
    cancel: () => send<FlowRunView>({ method: 'POST', suffix: '/cancel' }),
    initSession: (toolId, deviceBinding, purpose) => send<InitSessionResponse>({
      method: 'POST', suffix: '/init-session',
      body: {
        ...(toolId ? { toolId } : {}),
        client_context: resolveClientContext(clientContext),
        capabilities: SDK_CAPABILITIES,
        ...(deviceBinding ? { device_binding: deviceBinding } : {}),
        ...(purpose ? { purpose } : {}),
      },
    }),
    uploadDocument: (payload, attempt) => upload<UploadDocumentResponse>('/documents', payload, attempt),
  };
}
