import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HealthStatus,
  ModelProvider,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from '../../../model-router/src/types.js';
import type { PilotControlEvent } from '../runtime/pilot-events.js';
import { FileRunStore } from '../runtime/file-run-store.js';
import { hashValue } from '../runtime/run-controller.js';
import {
  MAX_TIMER_DELAY_MS,
  ModelCallController,
  type ModelClock,
  type ModelRunStore,
  validateModelTimeoutMs,
} from './model-call-controller.js';

const INPUT_HASH = 'a'.repeat(64);
const REQUEST_SNAPSHOT_HASH = 'b'.repeat(64);
const REQUEST = { prompt: 'input', maxTokens: 2 };
const REQUEST_HASH = hashValue(REQUEST);
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('ModelCallController', () => {
  it('accepts only the Node timer range', () => {
    expect(() => validateModelTimeoutMs(1)).not.toThrow();
    expect(() => validateModelTimeoutMs(MAX_TIMER_DELAY_MS)).not.toThrow();
    for (const value of [0, MAX_TIMER_DELAY_MS + 1, Number.MAX_SAFE_INTEGER]) {
      expect(() => validateModelTimeoutMs(value)).toThrowError(/modelTimeoutMs/);
    }
  });

  it.each([
    { timeoutMs: 1, persistedMs: 0.25, expectedDelayMs: 1 },
    { timeoutMs: MAX_TIMER_DELAY_MS, persistedMs: 0.25, expectedDelayMs: MAX_TIMER_DELAY_MS },
  ])(
    'rounds the remaining timer budget without overflowing: $timeoutMs',
    async ({ timeoutMs, persistedMs, expectedDelayMs }) => {
      const clock = new ControlledClock();
      const store = new MemoryStore([createdEvent()], async (event) => {
        if (event.type === 'model_call_started') {
          clock.setNow(persistedMs);
        }
      });
      const response = deferred<ModelResponse>();
      const pending = controllerFor(store, fakeAdapter(() => response.promise), {
        modelTimeoutMs: timeoutMs,
        clock,
      }).invoke(identity(), REQUEST);
      await settleMicrotasks();
      expect(clock.scheduledDelays).toEqual([expectedDelayMs]);
      response.resolve(okResponse());
      expect((await pending).status).toBe('succeeded');
    }
  );

  it.each([
    { elapsedMs: 9, expected: 'succeeded' },
    { elapsedMs: 10, expected: 'failed' },
    { elapsedMs: 11, expected: 'failed' },
  ])('compares elapsedMs=$elapsedMs with modelTimeoutMs', async ({ elapsedMs, expected }) => {
    const store = new MemoryStore([createdEvent()]);
    const clock = new ControlledClock();
    const response = deferred<ModelResponse>();
    const adapter = fakeAdapter(() => response.promise);
    const controller = controllerFor(store, adapter, { modelTimeoutMs: 10, clock });
    const pending = controller.invoke(identity(), REQUEST);
    await settleMicrotasks();
    clock.setNow(elapsedMs);
    response.resolve(okResponse());
    expect((await pending).status).toBe(expected);
  });

  it('keeps a response accepted before a slow terminal fsync', async () => {
    const terminalWrite = deferred<void>();
    const store = new MemoryStore([createdEvent()], async (event) => {
      if (event.type === 'model_call_finished') {
        await terminalWrite.promise;
      }
    });
    const clock = new ControlledClock();
    const adapter = fakeAdapter(async () => okResponse());
    const controller = controllerFor(store, adapter, { modelTimeoutMs: 10, clock });
    const pending = controller.invoke(identity(), REQUEST);
    await settleMicrotasks();
    clock.setNow(100);
    clock.runDueTimers();
    terminalWrite.resolve();
    expect((await pending).status).toBe('succeeded');
    expect(store.events.filter((event) => event.type === 'model_call_finished')).toHaveLength(1);
    expect(store.events.filter((event) => event.type === 'model_call_failed')).toHaveLength(0);
  });

  it('records timeout once and observes a late success without changing the terminal', async () => {
    const store = new MemoryStore([createdEvent()]);
    const clock = new ControlledClock();
    const response = deferred<ModelResponse>();
    const controller = controllerFor(store, fakeAdapter(() => response.promise), {
      modelTimeoutMs: 10,
      clock,
    });
    const pending = controller.invoke(identity(), REQUEST);
    await settleMicrotasks();
    clock.setNow(10);
    clock.runDueTimers();
    expect((await pending).reason).toBe('MODEL_TIMEOUT');
    response.resolve(okResponse());
    await settleMicrotasks();
    expect(store.events.filter((event) => event.type === 'model_call_failed')).toHaveLength(1);
    expect(store.events.filter((event) => event.type === 'model_call_finished')).toHaveLength(0);
    expect(store.events.some((event) => event.type === 'model_call_late_observed')).toBe(true);
  });

  it('persists timeout and late evidence in the real append-only store', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-model-controller-'));
    temporaryRoots.push(root);
    const store = new FileRunStore({ rootDir: root });
    const clock = new ControlledClock();
    const response = deferred<ModelResponse>();
    try {
      await store.append(createdEvent());
      const controller = controllerFor(store, fakeAdapter(() => response.promise), {
        modelTimeoutMs: 10,
        clock,
      });
      const pending = controller.invoke(identity(), REQUEST);
      await waitForPersistedEvent(store, 'model_call_started');
      await settleMicrotasks();
      clock.setNow(10);
      clock.runDueTimers();
      expect((await pending).reason).toBe('MODEL_TIMEOUT');
      response.resolve(okResponse());
      await settleMicrotasks();
      const events = await store.read('run-1');
      expect(events.filter((event) => event.type === 'model_call_failed')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'model_call_late_observed')).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it('records cancellation once and observes a late failure', async () => {
    const store = new MemoryStore([createdEvent()]);
    const response = deferred<ModelResponse>();
    const cancellation = new AbortController();
    const controller = controllerFor(store, fakeAdapter(() => response.promise), {
      modelTimeoutMs: 10,
      clock: new ControlledClock(),
    });
    const pending = controller.invoke(identity(), REQUEST, cancellation.signal);
    await settleMicrotasks();
    cancellation.abort();
    expect((await pending).reason).toBe('MODEL_CANCELLED');
    response.reject(new Error('late adapter failure'));
    await settleMicrotasks();
    expect(store.events.filter((event) => event.type === 'model_call_failed')).toHaveLength(1);
    expect(store.events.some((event) =>
      event.type === 'model_call_late_observed' && event.payload.kind === 'error'
    )).toBe(true);
  });

  it('does not invoke the adapter when cancellation is already active', async () => {
    const store = new MemoryStore([createdEvent()]);
    const invoke = vi.fn(async () => okResponse());
    const cancellation = new AbortController();
    cancellation.abort();
    const controller = controllerFor(store, fakeAdapter(invoke), {
      clock: new ControlledClock(),
    });
    const outcome = await controller.invoke(identity(), REQUEST, cancellation.signal);
    expect(outcome.reason).toBe('MODEL_CANCELLED');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not resend after a started-only recovery', async () => {
    const started = startedEvent();
    const store = new MemoryStore([createdEvent(), started]);
    const invoke = vi.fn(async () => okResponse());
    const controller = controllerFor(store, fakeAdapter(invoke));
    const outcome = await controller.invoke(identity(), REQUEST);
    expect(outcome).toEqual({ status: 'unknown', reason: 'MODEL_RESULT_UNKNOWN' });
    expect(invoke).not.toHaveBeenCalled();
    expect(store.events.some((item) => item.type === 'run_blocked')).toBe(true);
  });

  it('returns a persisted success without resending', async () => {
    const store = new MemoryStore([
      createdEvent(),
      startedEvent(),
      event('model_call_finished', { modelCallId: 'model-1', response: okResponse() }),
    ]);
    const invoke = vi.fn(async () => okResponse());
    const controller = controllerFor(store, fakeAdapter(invoke));
    expect((await controller.invoke(identity(), REQUEST)).status).toBe('succeeded');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('enforces UTF-8 input and output limits on the final request', async () => {
    const adapter = fakeAdapter(async () => okResponse());
    const store = new MemoryStore([createdEvent()]);
    const controller = new ModelCallController({
      store,
      adapter,
      modelTimeoutMs: 60_000,
      maxInputBytes: 4,
      maxOutputTokens: 2,
    });
    await expect(controller.invoke(identity(), { prompt: '你好', maxTokens: 2 })).rejects.toMatchObject({
      code: 'MODEL_INPUT_TOO_LARGE',
    });
    await expect(controller.invoke(identity(), { prompt: 'ok', maxTokens: 3 })).rejects.toMatchObject({
      code: 'MODEL_OUTPUT_LIMIT_INVALID',
    });
  });

  it.each([
    { missing: 'modelTimeoutMs', value: undefined },
    { missing: 'modelTimeoutMs', value: null },
    { missing: 'maxInputBytes', value: undefined },
    { missing: 'maxInputBytes', value: null },
    { missing: 'maxOutputTokens', value: undefined },
    { missing: 'maxOutputTokens', value: null },
  ])('rejects an explicit limit when $missing=$value', ({ missing, value }) => {
    const options: Record<string, unknown> = {
      store: new MemoryStore([createdEvent()]),
      adapter: fakeAdapter(async () => okResponse()),
      modelTimeoutMs: 60_000,
      maxInputBytes: 65_536,
      maxOutputTokens: 2_048,
      [missing]: value,
    };
    expect(() => new ModelCallController(options as never)).toThrow();
  });

  it('does not invoke the adapter when start persistence exhausts the deadline', async () => {
    const clock = new ControlledClock();
    const store = new MemoryStore([createdEvent()], async (event) => {
      if (event.type === 'model_call_started') {
        clock.setNow(100);
      }
    });
    const invoke = vi.fn(async () => okResponse());
    const controller = controllerFor(store, fakeAdapter(invoke), {
      modelTimeoutMs: 1,
      clock,
    });
    const outcome = await controller.invoke(identity(), REQUEST);
    expect(outcome).toEqual({ status: 'failed', reason: 'MODEL_TIMEOUT' });
    expect(invoke).not.toHaveBeenCalled();
    expect(store.events.filter((item) => item.type === 'model_call_failed')).toHaveLength(1);
  });

  it('classifies an adapter error at the deadline as a timeout', async () => {
    const clock = new ControlledClock();
    const response = deferred<ModelResponse>();
    const store = new MemoryStore([createdEvent()]);
    const controller = controllerFor(store, fakeAdapter(() => response.promise), {
      modelTimeoutMs: 10,
      clock,
    });
    const pending = controller.invoke(identity(), REQUEST);
    await settleMicrotasks();
    clock.setNow(10);
    response.reject(new Error('deadline error'));
    expect((await pending).reason).toBe('MODEL_TIMEOUT');
    expect(store.events.some((item) =>
      item.type === 'model_call_late_observed' && item.payload.kind === 'error_after_deadline'
    )).toBe(true);
  });

  it('classifies cancellation at the deadline as a timeout', async () => {
    const clock = new ControlledClock();
    const response = deferred<ModelResponse>();
    const cancellation = new AbortController();
    const store = new MemoryStore([createdEvent()]);
    const controller = controllerFor(store, fakeAdapter(() => response.promise), {
      modelTimeoutMs: 10,
      clock,
    });
    const pending = controller.invoke(identity(), REQUEST, cancellation.signal);
    await settleMicrotasks();
    clock.setNow(10);
    cancellation.abort();
    expect((await pending).reason).toBe('MODEL_TIMEOUT');
  });

  it('rejects a changed request snapshot during recovery without resending', async () => {
    const store = new MemoryStore([createdEvent(), startedEvent()]);
    const invoke = vi.fn(async () => okResponse());
    const controller = controllerFor(store, fakeAdapter(invoke));
    await expect(controller.invoke(
      { ...identity(), requestSnapshotHash: 'c'.repeat(64) },
      REQUEST
    )).rejects.toMatchObject({ code: 'MODEL_REQUEST_MISMATCH' });
    expect(invoke).not.toHaveBeenCalled();
  });
});

class MemoryStore implements ModelRunStore {
  events: PilotControlEvent[];

  constructor(
    initial: PilotControlEvent[],
    private readonly beforeAppend?: (event: PilotControlEvent) => Promise<void>
  ) {
    this.events = [...initial];
  }

  async append(value: PilotControlEvent): Promise<void> {
    this.events.push(value);
    await this.beforeAppend?.(value);
  }

  async read(runId: string): Promise<PilotControlEvent[]> {
    return this.events.filter((item) => item.run_id === runId);
  }
}

class ControlledClock implements ModelClock {
  readonly scheduledDelays: number[] = [];
  private current = 0;
  private nextId = 1;
  private timers = new Map<number, { due: number; callback: () => void }>();

  now(): number {
    return this.current;
  }

  setNow(value: number): void {
    this.current = value;
  }

  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    this.scheduledDelays.push(delayMs);
    const id = this.nextId++;
    this.timers.set(id, { due: this.current + delayMs, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    this.timers.delete(timer as unknown as number);
  }

  runDueTimers(): void {
    const due = [...this.timers.entries()]
      .filter(([, timer]) => timer.due <= this.current)
      .sort((left, right) => left[1].due - right[1].due);
    for (const [id, timer] of due) {
      this.timers.delete(id);
      timer.callback();
    }
  }
}

function fakeAdapter(invoke: (request: ModelRequest) => Promise<ModelResponse>): ModelAdapter {
  return {
    name: 'fake-model',
    provider: ModelProvider.DEEPSEEK,
    priority: 1,
    costPerToken: 0,
    maxTokens: 4096,
    supportsStreaming: false,
    healthCheck: async () => HealthStatus.HEALTHY,
    invoke,
  };
}

function identity() {
  return {
    runId: 'run-1',
    sessionId: 'session-1',
    inputHash: INPUT_HASH,
    modelCallId: 'model-1',
    requestSnapshotHash: REQUEST_SNAPSHOT_HASH,
  };
}

function startedEvent(): PilotControlEvent {
  return event('model_call_started', {
    modelCallId: 'model-1',
    requestHash: REQUEST_HASH,
    requestSnapshotHash: REQUEST_SNAPSHOT_HASH,
  });
}

function controllerFor(
  store: ModelRunStore,
  adapter: ModelAdapter,
  overrides: Partial<{
    modelTimeoutMs: number;
    maxInputBytes: number;
    maxOutputTokens: number;
    clock: ModelClock;
  }> = {}
): ModelCallController {
  return new ModelCallController({
    store,
    adapter,
    modelTimeoutMs: overrides.modelTimeoutMs ?? 60_000,
    maxInputBytes: overrides.maxInputBytes ?? 65_536,
    maxOutputTokens: overrides.maxOutputTokens ?? 2_048,
    clock: overrides.clock,
  });
}

function createdEvent(): PilotControlEvent {
  return event('run_created', {});
}

function event(type: PilotControlEvent['type'], payload: Record<string, unknown>): PilotControlEvent {
  return {
    event_id: randomUUID(),
    run_id: 'run-1',
    session_id: 'session-1',
    type,
    ts: new Date().toISOString(),
    input_hash: INPUT_HASH,
    payload,
  };
}

function okResponse(): ModelResponse {
  return { content: 'ok', model: 'fake-model', latencyMs: 1 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function settleMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForPersistedEvent(
  store: FileRunStore,
  type: PilotControlEvent['type']
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.read('run-1')).some((event) => event.type === type)) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${type}`);
}
