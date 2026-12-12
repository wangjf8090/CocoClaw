import { describe, expect, it } from 'vitest';
import { createCursorAgentCommand } from './cursor-agent-command.js';
import { freezeCodingTask, hashCodingValue, pathMatchesAny, type CodingTaskInput, type TrustedCodingProfile } from './protocol.js';

describe('coding protocol', () => {
  const skillBundleHash = hashCodingValue('skills');
  const profile: TrustedCodingProfile = {
    schemaVersion: 1,
    profileId: 'local',
    workspaceId: 'workspace',
    workspaceRoot: '/tmp/workspace',
    skillBundleHash,
    skillResources: [{ logicalPath: 'coco-loop/SKILL.md', sourcePath: '/tmp/coco-loop.SKILL.md' }],
    agent: { executable: '/usr/bin/false', args: [], timeoutMs: 1000 },
    allowedPaths: ['src/**', 'tests/*.test.ts'],
    checks: [{ id: 'unit', argv: ['/usr/bin/false'], timeoutMs: 1000 }],
    maxRepairRounds: 2,
  };
  const task: CodingTaskInput = {
    schemaVersion: 1,
    runId: 'run-1',
    taskId: 'task-1',
    inputVersion: 1,
    source: { baseId: 'base', tableId: 'table', recordId: 'record' },
    workspaceId: 'workspace',
    profileId: 'local',
    candidateBaseHash: 'a'.repeat(64),
    skillBundleHash,
    requirement: 'Implement one change.',
    acceptance: ['Unit test passes.'],
    allowedPaths: ['src/**'],
    checkIds: ['unit'],
    timeBudgetMs: 1000,
    maxRepairRounds: 1,
  };

  it('freezes stable input and matches scoped paths', () => {
    const one = freezeCodingTask(task, profile);
    const two = freezeCodingTask({ ...task, inputHash: one.inputHash }, profile);
    expect(two.inputHash).toBe(one.inputHash);
    expect(pathMatchesAny('src/nested/value.ts', one.allowedPaths)).toBe(true);
    expect(pathMatchesAny('package.json', one.allowedPaths)).toBe(false);
  });

  it('rejects task-selected paths, checks, skills and repair budget', () => {
    expect(() => freezeCodingTask({ ...task, allowedPaths: ['../secret'] }, profile)).toThrowError(/Unsafe/);
    expect(() => freezeCodingTask({ ...task, checkIds: ['rm-rf'] }, profile)).toThrowError(/checkIds/);
    expect(() => freezeCodingTask({ ...task, skillBundleHash: 'b'.repeat(64) }, profile)).toThrowError(/skill bundle/);
    expect(() => freezeCodingTask({ ...task, maxRepairRounds: 3 }, profile)).toThrowError(/repair budget/);
  });

  it('builds the fixed Cursor sandbox argv without a shell command', () => {
    const command = createCursorAgentCommand({ executable: '/usr/local/bin/cursor-agent', timeoutMs: 1000, model: 'deepseek-local' });
    expect(command.args).toContain('--sandbox');
    expect(command.args).toContain('{workspace}');
    expect(command.args.slice(0, 2)).toEqual(['--model', 'deepseek-local']);
  });

  it('allows trusted local preparation commands without exposing them to task input', () => {
    const prepared = { ...profile, prepare: [{ id: 'offline-install', argv: ['/usr/bin/true'], timeoutMs: 1000 }] };
    expect(freezeCodingTask(task, prepared).checkIds).toEqual(['unit']);
  });
});
