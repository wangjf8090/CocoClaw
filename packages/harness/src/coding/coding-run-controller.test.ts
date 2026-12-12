import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rm } from 'node:fs/promises';
import { CodingRunController } from './coding-run-controller.js';
import { FileCodingRunStore } from './file-coding-run-store.js';
import { projectCodingRun, projectionMatchesCurrentInput } from './feishu-projection.js';
import { computeSkillBundleHash, type CodingTaskInput, type TrustedCodingProfile } from './protocol.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe('CodingRunController', () => {
  it('does not copy project Codex config into a Codex candidate', async () => {
    const fixture = await makeFixture('success', false);
    const source = fixture.profile.workspaceRoot;
    await mkdir(path.join(source, '.codex'));
    await writeFile(path.join(source, '.codex/config.toml'), 'sandbox_mode="danger-full-access"\n');
    git(source, ['add', '.codex']);
    git(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'project config fixture']);
    fixture.task.candidateBaseHash = git(source, ['rev-parse', 'HEAD']).trim();
    const executable = path.join(path.dirname(source), 'fake-codex');
    await symlink(process.execPath, executable);
    fixture.profile.agent.executable = executable;
    const result = await fixture.controller.start(fixture.task, fixture.profile);
    expect(result.status).toBe('awaiting_review');
    const workspace = path.join(path.dirname(result.candidate!.patchPath), 'workspace');
    await expect(readFile(path.join(workspace, '.codex/config.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(result.candidate?.changedFiles).toEqual(['src/value.ts']);
    expect(await readFile(path.join(source, '.codex/config.toml'), 'utf8')).toContain('danger-full-access');
  });

  it('runs an approved local coding task once and projects evidence for review', async () => {
    const fixture = await makeFixture('success');
    const first = await fixture.controller.start(fixture.task, fixture.profile);
    expect(first.status).toBe('awaiting_approval');
    const completed = await fixture.controller.resume(first.runId, 'approve', fixture.profile);
    expect(completed.status).toBe('awaiting_review');
    expect(completed.candidate?.changedFiles).toEqual(['src/value.ts']);
    expect(completed.candidate?.checks[0].exitCode).toBe(0);
    expect(await readFile(completed.candidate!.patchPath, 'utf8')).toContain('value = 2');
    const duplicate = await fixture.controller.start(fixture.task, fixture.profile);
    expect(duplicate.runId).toBe(first.runId);
    expect(duplicate.candidate?.attempts).toHaveLength(1);
    const projected = projectCodingRun(duplicate);
    expect(projected.status).toBe('待审查');
    expect(projectionMatchesCurrentInput(projected, projected)).toBe(true);
    expect(projectionMatchesCurrentInput(projected, { ...projected, inputVersion: 2 })).toBe(false);
  });

  it('does not re-run after an interrupted external result becomes unknown', async () => {
    const fixture = await makeFixture('success');
    const waiting = await fixture.controller.start(fixture.task, fixture.profile);
    await fixture.store.update(waiting.runId, (record) => ({
      ...record,
      status: 'running',
      phase: 'agent_started:agent-0',
      activeControllerPid: 2147483647,
    }));
    const recovered = await fixture.controller.status(waiting.runId);
    expect(recovered.status).toBe('unknown');
    expect((await fixture.controller.resume(waiting.runId, 'approve', fixture.profile)).status).toBe('unknown');
  });

  it('blocks out-of-scope changes before fixed checks', async () => {
    const fixture = await makeFixture('out-of-scope', false);
    const result = await fixture.controller.start(fixture.task, fixture.profile);
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('OUT_OF_SCOPE_CHANGE:package.json');
    expect(result.candidate?.checks ?? []).toHaveLength(0);
  });

  it('uses a bounded repair loop and accepts only after the fixed check passes', async () => {
    const fixture = await makeFixture('repair', false);
    const result = await fixture.controller.start(fixture.task, fixture.profile);
    expect(result.status).toBe('awaiting_review');
    expect(result.candidate?.attempts).toHaveLength(2);
    expect(result.candidate?.checks[0].exitCode).toBe(0);
  });

  it('cancels a pending approval without executing code', async () => {
    const fixture = await makeFixture('success');
    const waiting = await fixture.controller.start(fixture.task, fixture.profile);
    const cancelled = await fixture.controller.cancel(waiting.runId);
    expect(cancelled.status).toBe('cancelled');
    expect((await fixture.controller.resume(waiting.runId, 'approve', fixture.profile)).status).toBe('cancelled');
  });

  it('rejects the same Feishu identity with changed frozen input', async () => {
    const fixture = await makeFixture('success');
    await fixture.controller.start(fixture.task, fixture.profile);
    await expect(fixture.controller.start({ ...fixture.task, requirement: 'changed input' }, fixture.profile))
      .rejects.toMatchObject({ code: 'IDENTITY_MISMATCH' });
  });
});

async function makeFixture(mode: 'success' | 'out-of-scope' | 'repair', approvalRequired = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-coding-'));
  roots.push(root);
  const source = path.join(root, 'source');
  await mkdir(path.join(source, 'src'), { recursive: true });
  await writeFile(path.join(source, 'src/value.ts'), 'export const value = 1;\n');
  await writeFile(path.join(source, 'package.json'), '{"private":true}\n');
  git(source, ['init', '-q']);
  git(source, ['add', '-A']);
  git(source, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  const head = git(source, ['rev-parse', 'HEAD']).trim();
  const agent = path.join(root, 'fake-cursor-agent.mjs');
  await writeFile(agent, `
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const [workspace, attempt, mode] = process.argv.slice(2);
const value = mode === 'repair' && attempt === '0' ? 1 : 2;
await writeFile(path.join(workspace, 'src/value.ts'), 'export const value = ' + value + ';\\n');
if (mode === 'out-of-scope') await writeFile(path.join(workspace, 'package.json'), '{"changed":true}\\n');
if (mode === 'out-of-scope') execFileSync('git', ['add', 'package.json'], {cwd: workspace});
await writeFile(path.join(workspace, 'DELIVERY.md'), 'local candidate');
`);
  const skillFile = path.join(root, 'coco-engineering-loop.SKILL.md');
  await writeFile(skillFile, '# Fixture loop skill\n');
  const skillResources = [{ logicalPath: 'coco-engineering-loop/SKILL.md', sourcePath: skillFile }];
  const skillBundleHash = await computeSkillBundleHash(skillResources);
  const profile: TrustedCodingProfile = {
    schemaVersion: 1,
    profileId: 'example-local',
    workspaceId: 'example',
    workspaceRoot: source,
    skillBundleHash,
    skillResources,
    agent: {
      executable: process.execPath,
      args: [agent, '{workspace}', '{attempt}', mode],
      timeoutMs: 5000,
    },
    allowedPaths: ['src/*.ts'],
    checks: [{
      id: 'unit',
      argv: [process.execPath, '-e', "import('node:fs').then(fs=>process.exit(fs.readFileSync('src/value.ts','utf8').includes('value = 2')?0:1))"],
      timeoutMs: 5000,
    }],
    maxRepairRounds: 2,
  };
  const task: CodingTaskInput = {
    schemaVersion: 1,
    taskId: 'FLOW-AUTO-001',
    inputVersion: 1,
    source: { baseId: 'base', tableId: 'table', recordId: 'record' },
    workspaceId: profile.workspaceId,
    profileId: profile.profileId,
    candidateBaseHash: head,
    skillBundleHash,
    requirement: 'Change the value to two.',
    acceptance: ['The fixed unit check passes.'],
    allowedPaths: ['src/*.ts'],
    checkIds: ['unit'],
    approvalRequired,
    timeBudgetMs: 20000,
    maxRepairRounds: mode === 'repair' ? 1 : 0,
  };
  const store = new FileCodingRunStore(path.join(root, 'state'));
  return { root, source, task, profile, store, controller: new CodingRunController(store) };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}
