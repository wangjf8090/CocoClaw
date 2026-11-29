import { createHash, randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileRunStore, FileRunStoreError } from './file-run-store.js';
import { PilotControlEvent, PilotControlEventType } from './pilot-events.js';

const roots: string[] = [];
const inputHash = createHash('sha256').update('fixture').digest('hex');

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-run-store-'));
  roots.push(root);
  return root;
}

function event(
  runId: string,
  type: PilotControlEventType,
  payload: Record<string, unknown> = {}
): PilotControlEvent {
  return {
    event_id: randomUUID(),
    run_id: runId,
    session_id: `session-${runId}`,
    type,
    ts: new Date().toISOString(),
    input_hash: inputHash,
    payload,
  };
}

describe('FileRunStore', () => {
  it('appends, validates, replays, and folds a run', async () => {
    const store = new FileRunStore({ rootDir: await createRoot() });
    await store.append(event('run-a', 'run_created'));
    await store.append(event('run-a', 'approval_requested', {
      approvalId: 'approval-a',
      toolCallId: 'call-a',
      toolName: 'read_file',
      requestHash: inputHash,
      createdAt: 1,
      expiresAt: 2,
    }));

    const events = await store.read('run-a');
    const state = await store.fold('run-a');

    expect(events.map((item) => item.type)).toEqual(['run_created', 'approval_requested']);
    expect(state).toMatchObject({
      runId: 'run-a',
      sequence: 2,
      status: 'awaiting_approval',
      pendingApprovalId: 'approval-a',
      inputHash,
    });
    await store.close();
  });

  it('rejects a second active writer and allows a writer after normal release', async () => {
    const root = await createRoot();
    const first = new FileRunStore({ rootDir: root });
    const second = new FileRunStore({ rootDir: root });
    await first.append(event('run-lock', 'run_created'));

    await expect(second.append(event('run-lock', 'approval_requested', {
      approvalId: 'approval-lock',
      toolCallId: 'call-lock',
      toolName: 'read_file',
      requestHash: inputHash,
      createdAt: 1,
      expiresAt: 2,
    })))
      .rejects.toMatchObject({ code: 'RUN_BUSY' });

    await first.close();
    await second.append(event('run-lock', 'approval_requested', {
      approvalId: 'approval-lock',
      toolCallId: 'call-lock',
      toolName: 'read_file',
      requestHash: inputHash,
      createdAt: 1,
      expiresAt: 2,
    }));
    await second.close();
  });

  it('does not reclaim a lock with unknown ownership', async () => {
    const root = await createRoot();
    const lockPath = path.join(root, 'runs', 'run-unknown', '.writer.lock');
    await mkdir(lockPath, { recursive: true, mode: 0o700 });
    await chmod(lockPath, 0o700);
    const store = new FileRunStore({ rootDir: root });

    await expect(store.append(event('run-unknown', 'run_created')))
      .rejects.toMatchObject({ code: 'LOCK_OWNER_UNKNOWN' });
    await store.close();
  });

  it('recovers a same-host lock only after its process is confirmed exited', async () => {
    const root = await createRoot();
    const lockPath = path.join(root, 'runs', 'run-exited', '.writer.lock');
    await mkdir(lockPath, { recursive: true, mode: 0o700 });
    await writeFile(path.join(lockPath, 'owner.json'), `${JSON.stringify({
      schema_version: 1,
      writer_id: 'exited-writer',
      pid: 2147483647,
      hostname: hostname(),
      process_started_at: new Date(0).toISOString(),
      created_at: new Date(0).toISOString(),
    })}\n`, { mode: 0o600 });
    const store = new FileRunStore({ rootDir: root });

    await store.append(event('run-exited', 'run_created'));
    expect(await store.read('run-exited')).toHaveLength(1);
    await store.close();
  });

  it('fails closed on a truncated log and preserves the file', async () => {
    const root = await createRoot();
    const store = new FileRunStore({ rootDir: root });
    await store.append(event('run-truncated', 'run_created'));
    await store.close();
    const logPath = path.join(root, 'runs', 'run-truncated', 'events.jsonl');
    await appendFile(logPath, '{"partial":');
    const reader = new FileRunStore({ rootDir: root });

    await expect(reader.read('run-truncated')).rejects.toMatchObject({ code: 'LOG_TRUNCATED' });
    expect(await readFile(logPath, 'utf8')).toContain('{"partial":');
    await reader.close();
  });

  it('fails closed when a persisted record hash is changed', async () => {
    const root = await createRoot();
    const store = new FileRunStore({ rootDir: root });
    await store.append(event('run-tampered', 'run_created'));
    await store.close();
    const logPath = path.join(root, 'runs', 'run-tampered', 'events.jsonl');
    const record = JSON.parse((await readFile(logPath, 'utf8')).trim());
    record.event.payload.changed = true;
    await writeFile(logPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    const reader = new FileRunStore({ rootDir: root });

    await expect(reader.read('run-tampered')).rejects.toMatchObject({ code: 'LOG_HASH_MISMATCH' });
    await reader.close();
  });

  it('rejects conflicting formal terminal events', async () => {
    const store = new FileRunStore({ rootDir: await createRoot() });
    await store.append(event('run-terminal', 'run_created'));
    await store.append(event('run-terminal', 'tool_call_started', { toolCallId: 'call-1' }));
    await store.append(event('run-terminal', 'tool_call_finished', { toolCallId: 'call-1' }));

    await expect(store.append(event('run-terminal', 'tool_call_failed', { toolCallId: 'call-1' })))
      .rejects.toBeInstanceOf(FileRunStoreError);
    expect(await store.read('run-terminal')).toHaveLength(3);
    await store.close();
  });
});
