import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileRunStore } from './file-run-store.js';
import {
  PilotRunController,
  PilotRunControllerError,
  type PilotRequest,
} from './run-controller.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(runId = `run-${randomUUID()}`): Promise<{
  root: string;
  store: FileRunStore;
  controller: PilotRunController;
  request: PilotRequest;
  content: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-controller-'));
  roots.push(root);
  const projectRoot = path.join(root, 'project');
  await mkdir(projectRoot);
  const content = 'CocoClaw P0 fixture\n';
  await writeFile(path.join(projectRoot, 'input.txt'), content, 'utf8');
  const store = new FileRunStore({ rootDir: path.join(root, 'store') });
  const controller = new PilotRunController({
    store,
    approvalTimeoutMs: 30_000,
    toolTimeoutMs: 5_000,
    approver: 'local-owner',
  });
  return {
    root,
    store,
    controller,
    content,
    request: {
      spec: {
        runId,
        userInput: 'Read the fixture.',
        context: { sessionId: `session-${runId}` },
        tools: { allow: ['read_file'], mode: 'prod' },
      },
      toolCall: {
        id: `call-${runId}`,
        name: 'read_file',
        arguments: { path: 'input.txt', encoding: 'utf-8' },
      },
      projectRoot,
      artifactRoot: path.join(root, 'artifacts'),
      expectedContentHash: createHash('sha256').update(content).digest('hex'),
      maxFileBytes: 65_536,
    },
  };
}

describe('PilotRunController', () => {
  it('persists approval, executes one real read, verifies, and projects artifacts', async () => {
    const setup = await fixture('run-success');
    const pending = await setup.controller.start(setup.request);
    expect(pending.status).toBe('awaiting_approval');
    expect(pending.pendingApproval?.toolCallId).toBe('call-run-success');

    const completed = await setup.controller.resume(
      setup.request.spec.runId,
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(completed.status).toBe('completed');
    const events = await setup.store.read(setup.request.spec.runId);
    expect(events.filter((item) => item.type === 'tool_call_started')).toHaveLength(1);
    expect(events.filter((item) => item.type === 'tool_call_finished')).toHaveLength(1);
    const projected = JSON.parse(await readFile(
      path.join(setup.root, 'artifacts', 'run-success', 'result.json'),
      'utf8'
    ));
    expect(projected.content).toBe(setup.content);
    expect(projected.contentHash).toBe(setup.request.expectedContentHash);
    await setup.controller.close();
  });

  it('requires the exact approval ID and does not call the tool for a forgery', async () => {
    const setup = await fixture('run-forged');
    await setup.controller.start(setup.request);
    await expect(setup.controller.resume('run-forged', 'approval-forged', 'approve'))
      .rejects.toMatchObject({ code: 'APPROVAL_NOT_FOUND' });
    expect((await setup.store.read('run-forged')).filter((item) => item.type === 'tool_call_started'))
      .toHaveLength(0);
    await setup.controller.close();
  });

  it('keeps a repeated approved resume idempotent after completion', async () => {
    const setup = await fixture('run-repeat');
    const pending = await setup.controller.start(setup.request);
    await setup.controller.resume('run-repeat', pending.pendingApproval!.approvalId, 'approve');
    const repeated = await setup.controller.resume(
      'run-repeat',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(repeated.status).toBe('completed');
    const events = await setup.store.read('run-repeat');
    expect(events.filter((item) => item.type === 'tool_call_started')).toHaveLength(1);
    await setup.controller.close();
  });

  it('blocks rather than re-reading when a prior process persisted started without a terminal', async () => {
    const setup = await fixture('run-unknown');
    const pending = await setup.controller.start(setup.request);
    const events = await setup.store.read('run-unknown');
    const created = events[0];
    await setup.store.append({
      event_id: randomUUID(),
      run_id: 'run-unknown',
      session_id: 'session-run-unknown',
      type: 'approval_decided',
      ts: new Date().toISOString(),
      input_hash: created.input_hash,
      payload: {
        approvalId: pending.pendingApproval!.approvalId,
        toolCallId: 'call-run-unknown',
        requestHash: created.input_hash,
        decision: 'approve',
      },
    });
    await setup.store.append({
      event_id: randomUUID(),
      run_id: 'run-unknown',
      session_id: 'session-run-unknown',
      type: 'tool_call_started',
      ts: new Date().toISOString(),
      input_hash: created.input_hash,
      payload: { toolCallId: 'call-run-unknown', requestHash: created.input_hash },
    });

    const blocked = await setup.controller.resume(
      'run-unknown',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(blocked).toMatchObject({ status: 'blocked', blockedReason: 'TOOL_RESULT_UNKNOWN' });
    const after = await setup.store.read('run-unknown');
    expect(after.filter((item) => item.type === 'tool_call_started')).toHaveLength(1);
    expect(after.filter((item) => item.type === 'tool_call_finished')).toHaveLength(0);
    await setup.controller.close();
  });

  it('rejects a symlink before the built-in handler can return content', async () => {
    const setup = await fixture('run-symlink');
    await symlink(path.join(setup.request.projectRoot, 'input.txt'), path.join(setup.request.projectRoot, 'link.txt'));
    setup.request.toolCall.arguments.path = 'link.txt';
    const pending = await setup.controller.start(setup.request);
    const failed = await setup.controller.resume(
      'run-symlink',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(failed.status).toBe('failed');
    const terminal = (await setup.store.read('run-symlink')).find((item) => item.type === 'tool_call_failed');
    expect(terminal?.payload.result).toMatchObject({
      success: false,
      metadata: { code: 'SYMLINK_NOT_ALLOWED' },
    });
    await setup.controller.close();
  });

  it('rejects a path outside projectRoot', async () => {
    const setup = await fixture('run-outside');
    await writeFile(path.join(setup.root, 'outside.txt'), setup.content, 'utf8');
    setup.request.toolCall.arguments.path = '../outside.txt';
    const pending = await setup.controller.start(setup.request);
    const state = await setup.controller.resume(
      'run-outside',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(state.status).toBe('failed');
    const terminal = (await setup.store.read('run-outside')).find((item) => item.type === 'tool_call_failed');
    expect(terminal?.payload.result).toMatchObject({ metadata: { code: 'FILE_OUTSIDE_PROJECT' } });
    await setup.controller.close();
  });

  it('rejects a non-regular file', async () => {
    const setup = await fixture('run-directory');
    await mkdir(path.join(setup.request.projectRoot, 'folder'));
    setup.request.toolCall.arguments.path = 'folder';
    const pending = await setup.controller.start(setup.request);
    const state = await setup.controller.resume(
      'run-directory',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(state.status).toBe('failed');
    const terminal = (await setup.store.read('run-directory')).find((item) => item.type === 'tool_call_failed');
    expect(terminal?.payload.result).toMatchObject({ metadata: { code: 'NOT_REGULAR_FILE' } });
    await setup.controller.close();
  });

  it('rejects a file over the explicit raw byte limit', async () => {
    const setup = await fixture('run-too-large');
    setup.request.maxFileBytes = 1;
    const pending = await setup.controller.start(setup.request);
    const state = await setup.controller.resume(
      'run-too-large',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(state.status).toBe('failed');
    const terminal = (await setup.store.read('run-too-large')).find((item) => item.type === 'tool_call_failed');
    expect(terminal?.payload.result).toMatchObject({ metadata: { code: 'FILE_TOO_LARGE' } });
    await setup.controller.close();
  });

  it('rejects invalid UTF-8 input', async () => {
    const setup = await fixture('run-invalid-utf8');
    const invalid = Buffer.from([0xc3, 0x28]);
    await writeFile(path.join(setup.request.projectRoot, 'invalid.txt'), invalid);
    setup.request.toolCall.arguments.path = 'invalid.txt';
    setup.request.expectedContentHash = createHash('sha256').update(invalid).digest('hex');
    const pending = await setup.controller.start(setup.request);
    const state = await setup.controller.resume(
      'run-invalid-utf8',
      pending.pendingApproval!.approvalId,
      'approve'
    );
    expect(state.status).toBe('failed');
    const terminal = (await setup.store.read('run-invalid-utf8')).find((item) => item.type === 'tool_call_failed');
    expect(terminal?.payload.result).toMatchObject({ metadata: { code: 'INVALID_UTF8' } });
    await setup.controller.close();
  });

  it('preserves a rejected decision without executing the tool', async () => {
    const setup = await fixture('run-reject');
    const pending = await setup.controller.start(setup.request);
    const rejected = await setup.controller.resume(
      'run-reject',
      pending.pendingApproval!.approvalId,
      'reject'
    );
    expect(rejected.status).toBe('rejected');
    expect((await setup.store.read('run-reject')).some((item) => item.type === 'tool_call_started'))
      .toBe(false);
    await setup.controller.close();
  });

  it('refuses a second decision that conflicts with the persisted decision', async () => {
    const setup = await fixture('run-decision');
    const pending = await setup.controller.start(setup.request);
    await setup.controller.resume('run-decision', pending.pendingApproval!.approvalId, 'reject');
    await expect(setup.controller.resume(
      'run-decision',
      pending.pendingApproval!.approvalId,
      'approve'
    )).rejects.toBeInstanceOf(PilotRunControllerError);
    await setup.controller.close();
  });
});
