import { createHash, randomUUID } from 'node:crypto';
import type {
  ModelAdapter,
  ModelRequest,
  ModelResponse,
} from '../../../model-router/src/types.js';
import type { PilotControlEvent } from '../runtime/pilot-events.js';

export const PILOT_MAX_INPUT_BYTES = 65_536;
export const PILOT_MAX_OUTPUT_TOKENS = 2_048;
export const PILOT_MODEL_TIMEOUT_MS = 60_000;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface ModelRunStore {
  append(event: PilotControlEvent): Promise<void>;
  read(runId: string): Promise<PilotControlEvent[]>;
}

export interface ModelClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface ModelCallControllerOptions {
  store: ModelRunStore;
  adapter?: ModelAdapter;
  modelTimeoutMs: number;
  maxInputBytes: number;
  maxOutputTokens: number;
  clock?: ModelClock;
}

export interface ModelCallIdentity {
  runId: string;
  sessionId: string;
  inputHash: string;
  modelCallId: string;
  requestSnapshotHash: string;
}

export interface ModelCallOutcome {
  status: 'succeeded' | 'failed' | 'unknown';
  response?: ModelResponse;
  reason?: string;
}

export class ModelCallControllerError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ModelCallControllerError';
  }
}

export class ModelCallController {
  private readonly store: ModelRunStore;
  private readonly adapter?: ModelAdapter;
  private readonly modelTimeoutMs: number;
  private readonly maxInputBytes: number;
  private readonly maxOutputTokens: number;
  private readonly clock: ModelClock;

  constructor(options: ModelCallControllerOptions) {
    this.store = options.store;
    this.adapter = options.adapter;
    this.modelTimeoutMs = options.modelTimeoutMs;
    this.maxInputBytes = options.maxInputBytes;
    this.maxOutputTokens = options.maxOutputTokens;
    validateModelTimeoutMs(this.modelTimeoutMs);
    if (!Number.isSafeInteger(this.maxInputBytes) || this.maxInputBytes < 1) {
      throw new ModelCallControllerError('INVALID_INPUT_LIMIT', 'maxInputBytes must be a positive safe integer.');
    }
    if (!Number.isSafeInteger(this.maxOutputTokens) || this.maxOutputTokens < 1) {
      throw new ModelCallControllerError('INVALID_OUTPUT_LIMIT', 'maxOutputTokens must be a positive safe integer.');
    }
    this.clock = options.clock ?? defaultClock;
  }

  async invoke(
    identity: ModelCallIdentity,
    request: ModelRequest,
    cancellationSignal?: AbortSignal
  ): Promise<ModelCallOutcome> {
    const events = await this.store.read(identity.runId);
    const created = events.find((item) => item.type === 'run_created');
    if (!created || created.input_hash !== identity.inputHash) {
      throw new ModelCallControllerError('RUN_IDENTITY_MISMATCH', 'Model call does not match a created Run.');
    }
    const finalRequest: ModelRequest = { ...request };
    const inputBytes = modelInputBytes(finalRequest);
    if (inputBytes > this.maxInputBytes) {
      throw new ModelCallControllerError(
        'MODEL_INPUT_TOO_LARGE',
        `Model input is ${inputBytes} bytes; limit is ${this.maxInputBytes}.`
      );
    }
    if (
      !Number.isSafeInteger(finalRequest.maxTokens)
      || (finalRequest.maxTokens as number) < 1
      || (finalRequest.maxTokens as number) > this.maxOutputTokens
    ) {
      throw new ModelCallControllerError(
        'MODEL_OUTPUT_LIMIT_INVALID',
        `maxTokens is required and must be between 1 and ${this.maxOutputTokens}.`
      );
    }
    const requestHash = hashValue(finalRequest);
    const started = events.find((item) =>
      item.type === 'model_call_started' && item.payload.modelCallId === identity.modelCallId
    );
    const terminal = events.find((item) =>
      (item.type === 'model_call_finished' || item.type === 'model_call_failed')
      && item.payload.modelCallId === identity.modelCallId
    );
    if (started) {
      assertStartedRequest(started, requestHash, identity.requestSnapshotHash);
      if (terminal) {
        return terminal.type === 'model_call_finished'
          ? { status: 'succeeded', response: terminal.payload.response as ModelResponse }
          : {
              status: 'failed',
              response: terminal.payload.response as ModelResponse | undefined,
              reason: stringValue(terminal.payload.reason) ?? 'MODEL_CALL_FAILED',
            };
      }
      if (!events.some((item) => item.type === 'run_blocked' && item.payload.modelCallId === identity.modelCallId)) {
        await this.store.append(createEvent(identity, 'run_blocked', {
          reason: 'MODEL_RESULT_UNKNOWN',
          modelCallId: identity.modelCallId,
        }));
      }
      return { status: 'unknown', reason: 'MODEL_RESULT_UNKNOWN' };
    }
    if (terminal) {
      throw new ModelCallControllerError(
        'MODEL_TERMINAL_WITHOUT_START',
        'Persisted model terminal event has no matching start event.'
      );
    }
    const adapter = this.adapter;
    if (!adapter) {
      throw new ModelCallControllerError(
        'MODEL_ADAPTER_REQUIRED',
        'A configured model adapter is required before starting a model call.'
      );
    }
    const startedAt = this.clock.now();
    await this.store.append(createEvent(identity, 'model_call_started', {
      modelCallId: identity.modelCallId,
      requestHash,
      requestSnapshotHash: identity.requestSnapshotHash,
      inputBytes,
      maxTokens: finalRequest.maxTokens,
      timeoutMs: this.modelTimeoutMs,
      adapter: adapter.name,
    }));
    const elapsedAfterPersistence = this.clock.now() - startedAt;
    if (elapsedAfterPersistence >= this.modelTimeoutMs) {
      await this.store.append(createEvent(identity, 'model_call_failed', {
        modelCallId: identity.modelCallId,
        requestHash,
        requestSnapshotHash: identity.requestSnapshotHash,
        elapsedMs: elapsedAfterPersistence,
        reason: 'MODEL_TIMEOUT',
      }));
      return { status: 'failed', reason: 'MODEL_TIMEOUT' };
    }
    const abortController = new AbortController();
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detachCancellation: () => void = () => {};
    let resolveOutcome!: (outcome: ModelCallOutcome) => void;
    let rejectOutcome!: (error: unknown) => void;
    const outcome = new Promise<ModelCallOutcome>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });

    const observeLate = (kind: string, response?: ModelResponse, error?: unknown) => {
      const payload: Record<string, unknown> = {
        modelCallId: identity.modelCallId,
        kind,
      };
      if (response) {
        payload.responseHash = hashValue(response);
      }
      if (error !== undefined) {
        payload.error = error instanceof Error ? error.message : String(error);
      }
      void this.store.append(createEvent(identity, 'model_call_late_observed', payload))
        .catch(() => undefined);
    };

    const settle = (
      kind: 'response' | 'error' | 'timeout' | 'cancelled',
      response?: ModelResponse,
      error?: unknown
    ) => {
      if (!active) {
        observeLate(kind, response, error);
        return;
      }
      const elapsedMs = this.clock.now() - startedAt;
      const effectiveKind = elapsedMs >= this.modelTimeoutMs ? 'timeout' : kind;
      active = false;
      if (timer !== undefined) {
        this.clock.clearTimeout(timer);
      }
      detachCancellation();
      if (effectiveKind === 'timeout' || effectiveKind === 'cancelled') {
        abortController.abort(effectiveKind);
      }
      const formal = async () => {
        if (effectiveKind === 'response' && response && !response.error) {
          await this.store.append(createEvent(identity, 'model_call_finished', {
            modelCallId: identity.modelCallId,
            requestHash,
            requestSnapshotHash: identity.requestSnapshotHash,
            elapsedMs,
            response,
          }));
          return { status: 'succeeded', response } satisfies ModelCallOutcome;
        }
        const reason = effectiveKind === 'timeout'
          ? 'MODEL_TIMEOUT'
          : effectiveKind === 'cancelled'
            ? 'MODEL_CANCELLED'
            : response?.error ?? (error instanceof Error ? error.message : String(error ?? 'MODEL_CALL_FAILED'));
        const failurePayload: Record<string, unknown> = {
          modelCallId: identity.modelCallId,
          requestHash,
          requestSnapshotHash: identity.requestSnapshotHash,
          elapsedMs,
          reason,
        };
        if (response) {
          failurePayload.response = response;
        }
        await this.store.append(createEvent(identity, 'model_call_failed', failurePayload));
        if (effectiveKind === 'timeout' && kind !== 'timeout') {
          const latePayload: Record<string, unknown> = {
            modelCallId: identity.modelCallId,
            kind: `${kind}_after_deadline`,
          };
          if (response) {
            latePayload.responseHash = hashValue(response);
          }
          if (error !== undefined) {
            latePayload.error = error instanceof Error ? error.message : String(error);
          }
          await this.store.append(createEvent(identity, 'model_call_late_observed', latePayload));
        }
        return { status: 'failed', response, reason } satisfies ModelCallOutcome;
      };
      void formal().then(resolveOutcome, rejectOutcome);
    };

    const onTimer = () => {
      const elapsedMs = this.clock.now() - startedAt;
      if (elapsedMs >= this.modelTimeoutMs) {
        settle('timeout');
        return;
      }
      timer = this.clock.setTimeout(onTimer, Math.ceil(this.modelTimeoutMs - elapsedMs));
    };
    timer = this.clock.setTimeout(
      onTimer,
      Math.ceil(this.modelTimeoutMs - elapsedAfterPersistence)
    );
    if (cancellationSignal) {
      const onCancel = () => settle('cancelled');
      if (cancellationSignal.aborted) {
        onCancel();
      } else {
        cancellationSignal.addEventListener('abort', onCancel, { once: true });
        detachCancellation = () => cancellationSignal.removeEventListener('abort', onCancel);
      }
    }

    if (active) {
      void adapter.invoke(finalRequest, { signal: abortController.signal }).then(
        (response) => settle('response', response),
        (error) => settle('error', undefined, error)
      );
    }
    return outcome;
  }
}

function assertStartedRequest(
  event: PilotControlEvent,
  requestHash: string,
  requestSnapshotHash: string
): void {
  if (
    event.payload.requestHash !== requestHash
    || event.payload.requestSnapshotHash !== requestSnapshotHash
  ) {
    throw new ModelCallControllerError(
      'MODEL_REQUEST_MISMATCH',
      'Current model request does not match the persisted request snapshot.'
    );
  }
}

export function validateModelTimeoutMs(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new ModelCallControllerError(
      'INVALID_MODEL_TIMEOUT',
      `modelTimeoutMs must be between 1 and ${MAX_TIMER_DELAY_MS}.`
    );
  }
}

export function modelInputBytes(request: Pick<ModelRequest, 'prompt' | 'systemPrompt'>): number {
  return Buffer.byteLength(request.systemPrompt ?? '', 'utf8')
    + Buffer.byteLength(request.prompt, 'utf8');
}

function createEvent(
  identity: ModelCallIdentity,
  type: PilotControlEvent['type'],
  payload: Record<string, unknown>
): PilotControlEvent {
  return {
    event_id: randomUUID(),
    run_id: identity.runId,
    session_id: identity.sessionId,
    type,
    ts: new Date().toISOString(),
    input_hash: identity.inputHash,
    payload,
  };
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

function canonicalize(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ModelCallControllerError('INVALID_MODEL_REQUEST', 'Model request contains a non-finite number.');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`;
  }
  throw new ModelCallControllerError('INVALID_MODEL_REQUEST', 'Model request must contain JSON values only.');
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const defaultClock: ModelClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
};
