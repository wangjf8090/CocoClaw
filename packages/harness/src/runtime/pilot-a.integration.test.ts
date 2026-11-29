import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createP0AFixtureRequest,
  createPilotEntry,
  P0_A_FIXTURE_CONTENT,
} from './pilot-entry.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-pilot-a-'));
  roots.push(root);
  return root;
}

async function completeRun(root: string, runId: string): Promise<{
  eventTypes: string[];
  result: Record<string, unknown>;
  verification: Record<string, unknown>;
}> {
  const entry = createPilotEntry(root);
  try {
    const request = await createP0AFixtureRequest(root, runId);
    const pending = await entry.controller.start(request);
    const completed = await entry.controller.resume(
      runId,
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(completed.status).toBe('completed');
  } finally {
    await entry.controller.close();
  }
  const result = JSON.parse(await readFile(path.join(root, 'artifacts', runId, 'result.json'), 'utf8'));
  const verification = JSON.parse(await readFile(
    path.join(root, 'artifacts', runId, 'verification.json'),
    'utf8'
  ));
  const log = await readFile(path.join(root, 'store', 'runs', runId, 'events.jsonl'), 'utf8');
  const eventTypes = log.trim().split('\n').map((line) => JSON.parse(line).event.type as string);
  return { eventTypes, result, verification };
}

describe('P0-A integration', () => {
  it('produces equivalent independent evidence for two A/A runs', async () => {
    const root = await createRoot();
    const first = await completeRun(root, 'run-aa-1');
    const second = await completeRun(root, 'run-aa-2');

    expect(first.result.content).toBe(P0_A_FIXTURE_CONTENT);
    expect(second.result.content).toBe(P0_A_FIXTURE_CONTENT);
    expect(first.result.contentHash).toBe(second.result.contentHash);
    expect(first.verification.verdict).toBe('pass');
    expect(second.verification.verdict).toBe('pass');
    expect(first.eventTypes).toEqual(second.eventTypes);
  });

  it('preserves one approval ID across separate start, status, and resume processes', async () => {
    const root = await createRoot();
    const started = await cli(root, ['--', 'start', '--fixture', 'p0-a', '--run-id', 'run-cross-process']);
    expect(started.status).toBe('awaiting_approval');
    const approvalId = (started.pendingApproval as { approvalId: string }).approvalId;

    const status = await cli(root, ['status', '--run-id', 'run-cross-process']);
    expect((status.pendingApproval as { approvalId: string }).approvalId).toBe(approvalId);

    const completed = await cli(root, [
      'resume',
      '--run-id',
      'run-cross-process',
      '--approval-id',
      approvalId,
      '--decision',
      'approve',
    ]);
    expect(completed.status).toBe('completed');
    const projected = JSON.parse(await readFile(
      path.join(root, 'artifacts', 'run-cross-process', 'result.json'),
      'utf8'
    ));
    expect(projected.content).toBe(P0_A_FIXTURE_CONTENT);
  });

  it('records a deterministic failure and publishes no result for a wrong expected hash', async () => {
    const root = await createRoot();
    const entry = createPilotEntry(root);
    try {
      const request = await createP0AFixtureRequest(root, 'run-wrong-hash');
      request.expectedContentHash = '0'.repeat(64);
      const pending = await entry.controller.start(request);
      const state = await entry.controller.resume(
        'run-wrong-hash',
        pending.pendingApproval!.approvalId,
        'approve'
      );
      expect(state.status).toBe('failed');
      await expect(readFile(path.join(root, 'artifacts', 'run-wrong-hash', 'result.json'), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await entry.controller.close();
    }
  });
});

async function cli(root: string, args: string[]): Promise<Record<string, unknown>> {
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const tsx = path.join(repositoryRoot, 'packages', 'harness', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const cliPath = path.join(repositoryRoot, 'packages', 'harness', 'src', 'pilot', 'cli.ts');
  const { stdout } = await execFileAsync(process.execPath, [tsx, cliPath, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, COCOCLAW_P0_ROOT: root },
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}
