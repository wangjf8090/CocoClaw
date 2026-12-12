import { chmod, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hashCodingValue, type CodingRunRecord, type FrozenCodingTask } from './protocol.js';

const LOCK = '.store.lock';
const LOCK_OWNER = 'owner.json';

export class CodingRunStoreError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'CodingRunStoreError';
  }
}

export class FileCodingRunStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    if (!rootDir) throw new CodingRunStoreError('INVALID_ROOT', 'A coding run root is required.');
    this.rootDir = path.resolve(rootDir);
  }

  async createOrGet(task: FrozenCodingTask, profileHash: string): Promise<{ record: CodingRunRecord; created: boolean }> {
    return this.locked(async () => {
      await this.ensureDirectories();
      const identityPath = this.identityPath(task.identityKey);
      const binding = await readJson<{ runId: string; inputHash: string }>(identityPath);
      if (binding) {
        if (binding.inputHash !== task.inputHash) {
          throw new CodingRunStoreError('IDENTITY_MISMATCH', 'Task identity already belongs to different frozen input.');
        }
        const existing = await this.readUnlocked(binding.runId);
        if (!existing) throw new CodingRunStoreError('BROKEN_IDENTITY', 'Task identity points to a missing run.');
        return { record: existing, created: false };
      }
      const runPath = this.runPath(task.runId);
      if (await readJson<CodingRunRecord>(runPath)) {
        throw new CodingRunStoreError('RUN_ID_CONFLICT', 'runId already exists.');
      }
      const now = new Date().toISOString();
      const record: CodingRunRecord = {
        schemaVersion: 1,
        runId: task.runId,
        identityKey: task.identityKey,
        inputHash: task.inputHash,
        task,
        profileHash,
        status: task.approvalRequired ? 'awaiting_approval' : 'running',
        phase: task.approvalRequired ? 'approval_requested' : 'created',
        approvalId: task.approvalRequired ? `approval-${task.runId}` : undefined,
        createdAt: now,
        updatedAt: now,
      };
      await writeJsonAtomic(runPath, record);
      await writeJsonAtomic(identityPath, { runId: task.runId, inputHash: task.inputHash });
      return { record, created: true };
    });
  }

  async get(runId: string): Promise<CodingRunRecord> {
    const record = await this.readUnlocked(runId);
    if (!record) throw new CodingRunStoreError('RUN_NOT_FOUND', `Coding run ${runId} was not found.`);
    return record;
  }

  async update(runId: string, updater: (record: CodingRunRecord) => CodingRunRecord): Promise<CodingRunRecord> {
    return this.locked(async () => {
      const current = await this.readUnlocked(runId);
      if (!current) throw new CodingRunStoreError('RUN_NOT_FOUND', `Coding run ${runId} was not found.`);
      const next = updater(structuredClone(current));
      if (next.runId !== current.runId || next.inputHash !== current.inputHash || next.identityKey !== current.identityKey) {
        throw new CodingRunStoreError('IMMUTABLE_IDENTITY', 'Run identity fields cannot change.');
      }
      next.updatedAt = new Date().toISOString();
      await writeJsonAtomic(this.runPath(runId), next);
      return next;
    });
  }

  runDirectory(runId: string): string {
    assertSafeName(runId);
    return path.join(this.rootDir, 'runs', runId);
  }

  private async readUnlocked(runId: string): Promise<CodingRunRecord | undefined> {
    return readJson<CodingRunRecord>(this.runPath(runId));
  }

  private runPath(runId: string): string {
    return path.join(this.runDirectory(runId), 'run.json');
  }

  private identityPath(identityKey: string): string {
    return path.join(this.rootDir, 'identities', `${hashCodingValue(identityKey)}.json`);
  }

  private async ensureDirectories(): Promise<void> {
    await mkdir(path.join(this.rootDir, 'runs'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(this.rootDir, 'identities'), { recursive: true, mode: 0o700 });
    await chmod(this.rootDir, 0o700);
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const lockPath = path.join(this.rootDir, LOCK);
    const started = Date.now();
    for (;;) {
      try {
        await mkdir(lockPath, { mode: 0o700 });
        await writeFile(path.join(lockPath, LOCK_OWNER), `${JSON.stringify({ pid: process.pid })}\n`, { mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const owner = await readJson<{ pid?: number }>(path.join(lockPath, LOCK_OWNER));
        if (owner?.pid && !isProcessAlive(owner.pid)) {
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
        if (Date.now() - started > 5000) throw new CodingRunStoreError('STORE_BUSY', 'Coding run store is busy.');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try {
      return await work();
    } finally {
      await rm(lockPath, { recursive: true, force: true });
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
  await chmod(file, 0o600);
}

function assertSafeName(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(value)) {
    throw new CodingRunStoreError('INVALID_RUN_ID', 'Unsafe coding run id.');
  }
}
