import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { computeSkillBundleHash, type CodingTaskInput, type TrustedCodingProfile } from './protocol.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

describe('coding CLI cross-process closure', () => {
  it('starts, approves, develops, checks and projects one Feishu-like task', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-cli-'));
    roots.push(root);
    const source = path.join(root, 'source');
    await mkdir(path.join(source, 'src'), { recursive: true });
    await writeFile(path.join(source, 'src/value.ts'), 'export const value = 1;\n');
    run('git', ['init', '-q'], source);
    run('git', ['add', '-A'], source);
    run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'], source);
    const head = run('git', ['rev-parse', 'HEAD'], source).trim();
    const agent = path.join(root, 'cursor-agent.mjs');
    await writeFile(agent, "import{writeFile}from'node:fs/promises';import path from'node:path';const w=process.argv[2];await writeFile(path.join(w,'src/value.ts'),'export const value = 2;\\n');await writeFile(path.join(w,'DELIVERY.md'),'done');");
    const skillFile = path.join(root, 'coco-loop.SKILL.md');
    await writeFile(skillFile, '# CLI loop skill\n');
    const skillResources = [{ logicalPath: 'coco-loop/SKILL.md', sourcePath: skillFile }];
    const skillBundleHash = await computeSkillBundleHash(skillResources);
    const profile: TrustedCodingProfile = {
      schemaVersion: 1, profileId: 'local', workspaceId: 'workspace', workspaceRoot: source, skillBundleHash,
      skillResources,
      agent: { executable: process.execPath, args: [agent, '{workspace}'], timeoutMs: 5000 },
      allowedPaths: ['src/*.ts'],
      checks: [{ id: 'unit', argv: [process.execPath, '-e', "process.exit(require('fs').readFileSync('src/value.ts','utf8').includes('2')?0:1)"], timeoutMs: 5000 }],
      maxRepairRounds: 0,
    };
    const task: CodingTaskInput = {
      schemaVersion: 1, runId: 'cli-run', taskId: 'FLOW-CLI-001', inputVersion: 1,
      source: { baseId: 'base', tableId: 'table', recordId: 'record' }, workspaceId: 'workspace', profileId: 'local',
      candidateBaseHash: head, skillBundleHash, requirement: 'Change value to two.', acceptance: ['Unit check passes.'],
      allowedPaths: ['src/*.ts'], checkIds: ['unit'], approvalRequired: true, timeBudgetMs: 20000, maxRepairRounds: 0,
    };
    const taskFile = path.join(root, 'task.json');
    const profileFile = path.join(root, 'profile.json');
    await writeFile(taskFile, JSON.stringify(task));
    await writeFile(profileFile, JSON.stringify(profile));
    const stateRoot = path.join(root, 'state');
    const started = cli(['start', '--task', taskFile, '--profile', profileFile], stateRoot);
    expect(started.status).toBe('awaiting_approval');
    const resumed = cli(['resume', '--run-id', 'cli-run', '--decision', 'approve', '--profile', profileFile], stateRoot);
    expect(resumed.status).toBe('awaiting_review');
    expect(cli(['status', '--run-id', 'cli-run'], stateRoot).status).toBe('awaiting_review');
    expect(cli(['project', '--run-id', 'cli-run'], stateRoot).status).toBe('待审查');
  });

  it('accepts the pnpm argument separator before the command', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-cli-separator-'));
    roots.push(root);
    expect(() => cli(['--', 'status', '--run-id', 'missing-run'], path.join(root, 'state')))
      .toThrowError(/RUN_NOT_FOUND|was not found/);
  });
});

function cli(args: string[], stateRoot: string): any {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const tsx = path.resolve(here, '../../node_modules/tsx/dist/cli.mjs');
  const entry = path.join(here, 'cli.ts');
  return JSON.parse(execFileSync(process.execPath, [tsx, entry, ...args], {
    encoding: 'utf8',
    env: { ...process.env, COCOCLAW_CODING_ROOT: stateRoot },
  }));
}

function run(executable: string, args: string[], cwd: string): string {
  return execFileSync(executable, args, { cwd, encoding: 'utf8' });
}
