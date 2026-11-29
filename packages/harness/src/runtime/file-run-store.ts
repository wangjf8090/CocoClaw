import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import {
  type PersistedPilotControlEvent,
  type PilotControlEvent,
  type PilotRunState,
} from './pilot-events.js';

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const LOG_FILE = 'events.jsonl';
const LOCK_DIRECTORY = '.writer.lock';
const OWNER_FILE = 'owner.json';

interface WriterOwner {
  schema_version: 1;
  writer_id: string;
  pid: number;
  hostname: string;
  process_started_at: string;
  created_at: string;
}

export interface FileRunStoreOptions {
  rootDir: string;
}

export class FileRunStoreError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'FileRunStoreError';
  }
}

export class FileRunStore {
  private readonly rootDir: string;
  private readonly writerId = randomUUID();
  private readonly owner: WriterOwner;
  private readonly locks = new Map<string, WriterOwner>();
  private readonly queues = new Map<string, Promise<void>>();
  private closed = false;

  constructor(options: FileRunStoreOptions) {
    if (!options.rootDir) {
      throw new FileRunStoreError('INVALID_ROOT', 'A run store root directory is required.');
    }
    this.rootDir = path.resolve(options.rootDir);
    this.owner = {
      schema_version: 1,
      writer_id: this.writerId,
      pid: process.pid,
      hostname: hostname(),
      process_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      created_at: new Date().toISOString(),
    };
  }

  async append(event: PilotControlEvent): Promise<void> {
    this.assertOpen();
    validateEvent(event);
    const previous = this.queues.get(event.run_id) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => this.appendNow(event));
    this.queues.set(event.run_id, pending);
    try {
      await pending;
    } finally {
      if (this.queues.get(event.run_id) === pending) {
        this.queues.delete(event.run_id);
      }
    }
  }

  async read(runId: string): Promise<PilotControlEvent[]> {
    validateRunId(runId);
    const pending = this.queues.get(runId);
    if (pending) {
      await pending;
    }
    return (await this.readRecords(runId)).map((record) => record.event);
  }

  async fold(runId: string): Promise<PilotRunState> {
    const events = await this.read(runId);
    return foldPilotRun(runId, events);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    await Promise.all([...this.queues.values()].map((queue) => queue.catch(() => undefined)));
    this.closed = true;
    const runIds = [...this.locks.keys()];
    for (const runId of runIds) {
      await this.releaseLock(runId);
    }
  }

  private async appendNow(event: PilotControlEvent): Promise<void> {
    await this.acquireLock(event.run_id);
    const records = await this.readRecords(event.run_id);
    assertAppendAllowed(records.map((record) => record.event), event);
    const previousHash = records.at(-1)?.record_hash ?? null;
    const unsigned = {
      schema_version: 1 as const,
      sequence: records.length + 1,
      previous_hash: previousHash,
      event,
    };
    const record: PersistedPilotControlEvent = {
      ...unsigned,
      record_hash: hashValue(unsigned),
    };
    const runDirectory = await this.ensureRunDirectory(event.run_id);
    const logPath = path.join(runDirectory, LOG_FILE);
    await this.assertFileModeIfPresent(logPath, 0o600, 'event log');
    const handle = await open(logPath, 'a', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(logPath, 0o600);
  }

  private async readRecords(runId: string): Promise<PersistedPilotControlEvent[]> {
    const logPath = path.join(this.runDirectory(runId), LOG_FILE);
    try {
      await this.assertFileModeIfPresent(logPath, 0o600, 'event log');
      const content = await readFile(logPath, 'utf8');
      if (!content.endsWith('\n')) {
        throw new FileRunStoreError('LOG_TRUNCATED', `Run ${runId} has a truncated event log.`);
      }
      const lines = content.slice(0, -1).split('\n');
      if (lines.length === 1 && lines[0] === '') {
        return [];
      }
      const records = lines.map((line, index) => parseRecord(line, runId, index + 1));
      validateRecordChain(records, runId);
      return records;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      if (error instanceof FileRunStoreError) {
        throw error;
      }
      throw new FileRunStoreError('LOG_READ_FAILED', `Unable to read run ${runId}.`, { cause: error });
    }
  }

  private async acquireLock(runId: string): Promise<void> {
    if (this.locks.has(runId)) {
      return;
    }
    const runDirectory = await this.ensureRunDirectory(runId);
    const lockPath = path.join(runDirectory, LOCK_DIRECTORY);
    for (;;) {
      try {
        await mkdir(lockPath, { mode: 0o700 });
        await chmod(lockPath, 0o700);
        const ownerPath = path.join(lockPath, OWNER_FILE);
        const ownerHandle = await open(ownerPath, 'wx', 0o600);
        try {
          await ownerHandle.writeFile(`${JSON.stringify(this.owner)}\n`, 'utf8');
          await ownerHandle.sync();
        } finally {
          await ownerHandle.close();
        }
        this.locks.set(runId, this.owner);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new FileRunStoreError('LOCK_ACQUIRE_FAILED', `Unable to acquire writer lock for ${runId}.`, { cause: error });
        }
      }

      const existingOwner = await this.readLockOwner(lockPath);
      if (!existingOwner || existingOwner.hostname !== hostname()) {
        throw new FileRunStoreError('LOCK_OWNER_UNKNOWN', `Writer ownership for ${runId} cannot be verified.`);
      }
      if (isProcessAlive(existingOwner.pid)) {
        throw new FileRunStoreError('RUN_BUSY', `Run ${runId} already has an active writer.`);
      }

      const recoveryPath = `${lockPath}.recovered-${this.writerId}-${randomUUID()}`;
      try {
        await rename(lockPath, recoveryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw new FileRunStoreError('LOCK_RECOVERY_FAILED', `Unable to recover the exited writer lock for ${runId}.`, { cause: error });
      }
      await rm(recoveryPath, { recursive: true });
    }
  }

  private async releaseLock(runId: string): Promise<void> {
    const lockPath = path.join(this.runDirectory(runId), LOCK_DIRECTORY);
    const existingOwner = await this.readLockOwner(lockPath);
    if (!existingOwner) {
      throw new FileRunStoreError('LOCK_OWNER_UNKNOWN', `Writer lock for ${runId} disappeared before release.`);
    }
    if (existingOwner.writer_id !== this.writerId) {
      throw new FileRunStoreError('LOCK_NOT_OWNED', `Writer lock for ${runId} belongs to another writer.`);
    }
    await rm(lockPath, { recursive: true });
    this.locks.delete(runId);
  }

  private async readLockOwner(lockPath: string): Promise<WriterOwner | undefined> {
    try {
      const ownerPath = path.join(lockPath, OWNER_FILE);
      await this.assertFileModeIfPresent(ownerPath, 0o600, 'writer owner');
      const parsed = JSON.parse(await readFile(ownerPath, 'utf8')) as unknown;
      if (!isWriterOwner(parsed)) {
        return undefined;
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      if (error instanceof FileRunStoreError) {
        throw error;
      }
      return undefined;
    }
  }

  private async ensureRunDirectory(runId: string): Promise<string> {
    validateRunId(runId);
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await chmod(this.rootDir, 0o700);
    const runsDirectory = path.join(this.rootDir, 'runs');
    await mkdir(runsDirectory, { recursive: true, mode: 0o700 });
    await chmod(runsDirectory, 0o700);
    const runDirectory = this.runDirectory(runId);
    await mkdir(runDirectory, { recursive: true, mode: 0o700 });
    await chmod(runDirectory, 0o700);
    return runDirectory;
  }

  private runDirectory(runId: string): string {
    validateRunId(runId);
    return path.join(this.rootDir, 'runs', runId);
  }

  private async assertFileModeIfPresent(filePath: string, expected: number, label: string): Promise<void> {
    try {
      const fileStat = await stat(filePath);
      if ((fileStat.mode & 0o777) !== expected) {
        throw new FileRunStoreError('UNSAFE_FILE_MODE', `${label} must use mode ${expected.toString(8)}.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new FileRunStoreError('STORE_CLOSED', 'The run store is closed.');
    }
  }
}

function parseRecord(line: string, runId: string, expectedSequence: number): PersistedPilotControlEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    throw new FileRunStoreError('LOG_CORRUPT', `Run ${runId} contains invalid JSON at sequence ${expectedSequence}.`, { cause: error });
  }
  if (!isPersistedRecord(parsed)) {
    throw new FileRunStoreError('LOG_CORRUPT', `Run ${runId} contains an invalid record at sequence ${expectedSequence}.`);
  }
  return parsed;
}

function validateRecordChain(records: PersistedPilotControlEvent[], runId: string): void {
  let previousHash: string | null = null;
  const events: PilotControlEvent[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const sequence = index + 1;
    if (record.sequence !== sequence || record.previous_hash !== previousHash) {
      throw new FileRunStoreError('LOG_CHAIN_INVALID', `Run ${runId} has an invalid chain at sequence ${sequence}.`);
    }
    const unsigned = {
      schema_version: record.schema_version,
      sequence: record.sequence,
      previous_hash: record.previous_hash,
      event: record.event,
    };
    if (record.record_hash !== hashValue(unsigned)) {
      throw new FileRunStoreError('LOG_HASH_MISMATCH', `Run ${runId} has a hash mismatch at sequence ${sequence}.`);
    }
    assertAppendAllowed(events, record.event);
    events.push(record.event);
    previousHash = record.record_hash;
  }
}

function assertAppendAllowed(existing: PilotControlEvent[], event: PilotControlEvent): void {
  if (existing.length === 0 && event.type !== 'run_created') {
    throw new FileRunStoreError('RUN_NOT_CREATED', 'The first event must be run_created.');
  }
  if (existing.length > 0) {
    const first = existing[0];
    if (event.run_id !== first.run_id || event.input_hash !== first.input_hash) {
      throw new FileRunStoreError('RUN_IDENTITY_MISMATCH', 'Run ID and input hash are immutable.');
    }
    if (event.type === 'run_created') {
      throw new FileRunStoreError('RUN_ALREADY_CREATED', `Run ${event.run_id} is already created.`);
    }
  }
  assertNoTerminalConflict(existing, event, 'tool_call_finished', 'tool_call_failed', 'toolCallId');
  assertNoTerminalConflict(existing, event, 'model_call_finished', 'model_call_failed', 'modelCallId');
}

function assertNoTerminalConflict(
  existing: PilotControlEvent[],
  event: PilotControlEvent,
  successType: PilotControlEvent['type'],
  failureType: PilotControlEvent['type'],
  idKey: string
): void {
  if (event.type !== successType && event.type !== failureType) {
    return;
  }
  const id = event.payload[idKey];
  if (typeof id !== 'string' || id.length === 0) {
    throw new FileRunStoreError('TERMINAL_ID_MISSING', `${event.type} requires ${idKey}.`);
  }
  const conflict = existing.find((candidate) =>
    (candidate.type === successType || candidate.type === failureType)
    && candidate.payload[idKey] === id
  );
  if (conflict) {
    throw new FileRunStoreError('CONFLICTING_TERMINAL', `${idKey} ${id} already has a formal terminal event.`);
  }
}

function foldPilotRun(runId: string, events: PilotControlEvent[]): PilotRunState {
  const state: PilotRunState = {
    runId,
    sequence: 0,
    status: 'empty',
  };
  for (const event of events) {
    state.sequence += 1;
    state.inputHash = event.input_hash;
    state.lastEvent = event;
    switch (event.type) {
      case 'run_created':
        state.status = 'created';
        break;
      case 'approval_requested':
        state.status = 'awaiting_approval';
        state.pendingApprovalId = stringPayload(event, 'approvalId');
        state.pendingApproval = {
          approvalId: requiredStringPayload(event, 'approvalId'),
          toolCallId: requiredStringPayload(event, 'toolCallId'),
          toolName: requiredStringPayload(event, 'toolName'),
          requestHash: requiredStringPayload(event, 'requestHash'),
          createdAt: requiredNumberPayload(event, 'createdAt'),
          expiresAt: requiredNumberPayload(event, 'expiresAt'),
        };
        break;
      case 'approval_decided':
        state.pendingApprovalId = undefined;
        state.pendingApproval = undefined;
        state.status = event.payload.decision === 'approve' ? 'approved' : 'rejected';
        break;
      case 'tool_call_started':
      case 'model_call_started':
        state.status = 'running';
        break;
      case 'tool_call_finished':
      case 'model_call_finished':
        state.status = 'tool_succeeded';
        break;
      case 'tool_call_failed':
      case 'model_call_failed':
        state.status = 'failed';
        break;
      case 'verification_finished':
        state.status = event.payload.verdict === 'pass'
          ? 'verified'
          : event.payload.verdict === 'fail'
            ? 'failed'
            : 'unverified';
        break;
      case 'artifact_projected':
        state.status = 'completed';
        break;
      case 'run_cancelled':
      case 'run_blocked':
        state.status = 'blocked';
        state.blockedReason = stringPayload(event, 'reason') ?? event.type.toUpperCase();
        break;
      case 'model_call_late_observed':
        break;
    }
  }
  return state;
}

function stringPayload(event: PilotControlEvent, key: string): string | undefined {
  const value = event.payload[key];
  return typeof value === 'string' ? value : undefined;
}

function requiredStringPayload(event: PilotControlEvent, key: string): string {
  const value = stringPayload(event, key);
  if (!value) {
    throw new FileRunStoreError('LOG_CORRUPT', `${event.type} requires ${key}.`);
  }
  return value;
}

function requiredNumberPayload(event: PilotControlEvent, key: string): number {
  const value = event.payload[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new FileRunStoreError('LOG_CORRUPT', `${event.type} requires ${key}.`);
  }
  return value;
}

function validateRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new FileRunStoreError('INVALID_RUN_ID', 'Run ID contains unsupported characters.');
  }
}

function validateEvent(event: PilotControlEvent): void {
  validateRunId(event.run_id);
  if (!event.event_id || !event.session_id || !HASH_PATTERN.test(event.input_hash)) {
    throw new FileRunStoreError('INVALID_EVENT', 'Event identity or input hash is invalid.');
  }
  if (!Number.isFinite(Date.parse(event.ts)) || !isPlainRecord(event.payload)) {
    throw new FileRunStoreError('INVALID_EVENT', 'Event timestamp or payload is invalid.');
  }
  canonicalize(event);
}

function isPersistedRecord(value: unknown): value is PersistedPilotControlEvent {
  if (!isPlainRecord(value)) {
    return false;
  }
  const keys = Object.keys(value).sort();
  if (keys.join(',') !== 'event,previous_hash,record_hash,schema_version,sequence') {
    return false;
  }
  if (value.schema_version !== 1 || !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1) {
    return false;
  }
  if (value.previous_hash !== null && (typeof value.previous_hash !== 'string' || !HASH_PATTERN.test(value.previous_hash))) {
    return false;
  }
  if (typeof value.record_hash !== 'string' || !HASH_PATTERN.test(value.record_hash)) {
    return false;
  }
  try {
    validateEvent(value.event as PilotControlEvent);
  } catch {
    return false;
  }
  return true;
}

function isWriterOwner(value: unknown): value is WriterOwner {
  if (!isPlainRecord(value)) {
    return false;
  }
  return value.schema_version === 1
    && typeof value.writer_id === 'string'
    && Number.isSafeInteger(value.pid)
    && (value.pid as number) > 0
    && typeof value.hostname === 'string'
    && typeof value.process_started_at === 'string'
    && typeof value.created_at === 'string';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new FileRunStoreError('INVALID_JSON_VALUE', 'Non-finite numbers cannot be persisted.');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  throw new FileRunStoreError('INVALID_JSON_VALUE', 'Only JSON values can be persisted.');
}
