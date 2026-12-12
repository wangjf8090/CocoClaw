import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  hashCodingValue,
  computeSkillBundleHash,
  normalizeRelativeFile,
  pathMatchesAny,
  type CodingCandidate,
  type CommandEvidence,
  type FrozenCodingTask,
  type TrustedAgentCommand,
  type TrustedCheck,
  type TrustedCodingProfile,
} from './protocol.js';

const EXCLUDED_SEGMENTS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.turbo', '.cache', 'coverage',
  'test-results', 'playwright-report', '__pycache__', '.local-tools',
]);
const EXCLUDED_SUFFIXES = new Set(['.pem', '.key', '.p12', '.docx', '.pdf', '.zip']);
const DELIVERY_FILES = new Set(['CHECKPOINT.md', 'DELIVERY.md']);

export interface CodingExecutionHooks {
  beforeExternal(kind: 'agent' | 'check', childPid: number, detail: string): Promise<void>;
  afterExternal(kind: 'agent' | 'check', evidence: CommandEvidence): Promise<void>;
  isCancelled(): Promise<boolean>;
}

export interface CodingExecutionResult {
  status: 'awaiting_review' | 'failed' | 'blocked' | 'cancelled' | 'unknown';
  reason: string;
  candidate?: CodingCandidate;
}

export class LocalCodingExecutor {
  async execute(
    task: FrozenCodingTask,
    profile: TrustedCodingProfile,
    runDirectory: string,
    hooks: CodingExecutionHooks
  ): Promise<CodingExecutionResult> {
    const workspace = path.join(runDirectory, 'workspace');
    if (await computeSkillBundleHash(profile.skillResources) !== task.skillBundleHash) {
      return { status: 'blocked', reason: 'SKILL_BUNDLE_CHANGED' };
    }
    const sourceHead = (await runCaptured(['git', '-C', profile.workspaceRoot, 'rev-parse', 'HEAD'])).trim();
    if (sourceHead !== task.candidateBaseHash) {
      return { status: 'blocked', reason: 'CANDIDATE_BASE_CHANGED' };
    }
    const trackedStatus = await runCaptured(['git', '-C', profile.workspaceRoot, 'status', '--porcelain', '--untracked-files=no']);
    if (trackedStatus.trim()) {
      return { status: 'blocked', reason: 'SOURCE_WORKSPACE_HAS_TRACKED_CHANGES' };
    }
    if (!(await exists(workspace))) {
      await snapshotGitWorkspace(profile.workspaceRoot, workspace, isCodexCommand(profile.agent));
      if (isCursorCommand(profile.agent)) await writeCursorPolicy(workspace, task.allowedPaths);
      await initializeCandidateRepository(workspace);
      await writeTaskFiles(workspace, task);
      await materializeSkills(workspace, profile);
    }

    const preparations: CommandEvidence[] = [];
    for (const preparation of profile.prepare ?? []) {
      const evidence = await runExternal(
        preparation.argv,
        workspace,
        path.join(runDirectory, `prepare-${preparation.id}.log`),
        preparation.timeoutMs,
        cleanEnvironment(),
        `prepare-${preparation.id}`,
        hooks,
        'check'
      );
      preparations.push(evidence);
      if (evidence.exitCode !== 0) {
        return { status: 'blocked', reason: `PREPARE_FAILED:${preparation.id}`, candidate: await candidateEvidence(workspace, runDirectory, task, [], [], preparations) };
      }
    }

    const attempts: CommandEvidence[] = [];
    let checks: CommandEvidence[] = [];
    let repairContext = '';
    const startedAt = Date.now();
    for (let attempt = 0; attempt <= task.maxRepairRounds; attempt += 1) {
      if (await hooks.isCancelled()) return { status: 'cancelled', reason: 'CANCELLED_BY_USER' };
      if (Date.now() - startedAt >= task.timeBudgetMs) {
        return { status: 'blocked', reason: 'TIME_BUDGET_EXHAUSTED' };
      }
      const prompt = buildPrompt(task, repairContext);
      const agent = await runExternal(
        commandFromAgent(profile.agent, { workspace, runDirectory, attempt, prompt, taskFile: path.join(workspace, 'TASK.md') }),
        workspace,
        path.join(runDirectory, `agent-${attempt}.log`),
        Math.min(profile.agent.timeoutMs, remaining(task.timeBudgetMs, startedAt)),
        cleanEnvironment(profile.agent.environment),
        `agent-${attempt}`,
        hooks,
        'agent'
      );
      attempts.push(agent);
      if (agent.exitCode === null) {
        return { status: 'unknown', reason: agent.timedOut ? 'AGENT_TIMEOUT_RESULT_UNKNOWN' : 'AGENT_RESULT_UNKNOWN' };
      }
      if (agent.exitCode !== 0) {
        return { status: 'failed', reason: `AGENT_EXIT_${agent.exitCode}`, candidate: await candidateEvidence(workspace, runDirectory, task, attempts, checks, preparations) };
      }
      const scope = await inspectScope(workspace, task.allowedPaths);
      if (scope.invalid.length > 0) {
        return { status: 'blocked', reason: `OUT_OF_SCOPE_CHANGE:${scope.invalid.join(',')}`, candidate: await candidateEvidence(workspace, runDirectory, task, attempts, checks, preparations) };
      }

      checks = [];
      const trustedChecks = new Map(profile.checks.map((check) => [check.id, check]));
      for (const checkId of task.checkIds) {
        const check = trustedChecks.get(checkId);
        if (!check) return { status: 'blocked', reason: `TRUSTED_CHECK_MISSING:${checkId}` };
        if (await hooks.isCancelled()) return { status: 'cancelled', reason: 'CANCELLED_BY_USER' };
        const evidence = await runExternal(
          check.argv,
          workspace,
          path.join(runDirectory, `check-${attempt}-${checkId}.log`),
          Math.min(check.timeoutMs, remaining(task.timeBudgetMs, startedAt)),
          cleanEnvironment(),
          checkId,
          hooks,
          'check'
        );
        checks.push(evidence);
        if (evidence.exitCode === null) {
          return { status: 'unknown', reason: evidence.timedOut ? 'CHECK_TIMEOUT_RESULT_UNKNOWN' : 'CHECK_RESULT_UNKNOWN' };
        }
      }
      const postCheckScope = await inspectScope(workspace, task.allowedPaths);
      if (postCheckScope.invalid.length > 0) {
        return { status: 'blocked', reason: `CHECK_CHANGED_OUT_OF_SCOPE:${postCheckScope.invalid.join(',')}`, candidate: await candidateEvidence(workspace, runDirectory, task, attempts, checks, preparations) };
      }
      const candidate = await candidateEvidence(workspace, runDirectory, task, attempts, checks, preparations);
      const deliveryExists = await exists(path.join(workspace, 'DELIVERY.md'));
      const sourceChanges = candidate.changedFiles.filter((file) => !DELIVERY_FILES.has(file));
      if (checks.every((check) => check.exitCode === 0) && sourceChanges.length > 0 && deliveryExists) {
        return { status: 'awaiting_review', reason: 'FIXED_CHECKS_PASSED', candidate };
      }
      if (attempt === task.maxRepairRounds) {
        return { status: 'blocked', reason: 'REPAIR_BUDGET_EXHAUSTED', candidate };
      }
      repairContext = await failureContext(checks, sourceChanges.length === 0, !deliveryExists);
    }
    return { status: 'blocked', reason: 'UNREACHABLE_EXECUTION_STATE' };
  }
}

async function runExternal(
  argv: readonly string[],
  cwd: string,
  logPath: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  id: string,
  hooks: CodingExecutionHooks,
  kind: 'agent' | 'check'
): Promise<CommandEvidence> {
  if (argv.length === 0 || timeoutMs < 1) {
    throw new Error('External argv and positive timeout are required.');
  }
  await mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const log = await open(logPath, 'w', 0o600);
  const started = Date.now();
  try {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
      shell: false,
    });
    if (!child.pid) throw new Error(`Unable to start ${id}.`);
    await hooks.beforeExternal(kind, child.pid, id);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already exited */ }
    }, timeoutMs);
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    }).finally(() => clearTimeout(timer));
    const evidence: CommandEvidence = {
      id,
      argv: [...argv],
      exitCode: timedOut ? null : outcome.code,
      signal: outcome.signal,
      timedOut,
      durationMs: Date.now() - started,
      logPath,
    };
    await hooks.afterExternal(kind, evidence);
    return evidence;
  } finally {
    await log.close();
    await chmod(logPath, 0o600);
  }
}

function commandFromAgent(
  command: TrustedAgentCommand,
  values: { workspace: string; runDirectory: string; attempt: number; prompt: string; taskFile: string }
): string[] {
  const replace = (value: string) => value
    .replaceAll('{workspace}', values.workspace)
    .replaceAll('{runDirectory}', values.runDirectory)
    .replaceAll('{attempt}', String(values.attempt))
    .replaceAll('{prompt}', values.prompt)
    .replaceAll('{taskFile}', values.taskFile);
  return [command.executable, ...command.args.map(replace)];
}

function buildPrompt(task: FrozenCodingTask, repairContext: string): string {
  const base = [
    'Read TASK.md and complete only the frozen task.',
    'Read the required resources under .cococlaw/skills before working.',
    'Modify only allowedPaths plus CHECKPOINT.md and DELIVERY.md.',
    'Do not change tests, permissions, dependencies, task input, or publish anything.',
    'The outer executor runs fixed checks independently. Finish with DELIVERY.md.',
  ].join(' ');
  return repairContext ? `${base}\nRepair evidence:\n${repairContext}` : base;
}

async function snapshotGitWorkspace(source: string, destination: string, excludeCodexConfig = false): Promise<void> {
  const raw = await runCaptured(['git', '-C', source, 'ls-files', '--cached', '-z']);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  for (const relative of raw.split('\0').filter(Boolean)) {
    const normalized = normalizeRelativeFile(relative);
    if (isExcluded(normalized)) continue;
    // The trusted local profile owns Codex permissions, not repository config/MCP/hooks.
    if (excludeCodexConfig && normalized.split('/').includes('.codex')) continue;
    const from = path.join(source, normalized);
    const target = path.join(destination, normalized);
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error(`SOURCE_SYMLINK_REJECTED:${normalized}`);
    if (!info.isFile()) continue;
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(from, target);
  }
}

async function initializeCandidateRepository(workspace: string): Promise<void> {
  await runCaptured(['git', 'init', '-q'], workspace);
  await runCaptured(['git', 'add', '-A'], workspace);
  await runCaptured(['git', '-c', 'user.name=CocoClaw', '-c', 'user.email=local@cococlaw.invalid', 'commit', '-qm', 'frozen baseline'], workspace);
  const exclude = path.join(workspace, '.git', 'info', 'exclude');
  await writeFile(exclude, '\nTASK.md\nCHECKPOINT.md\nDELIVERY.md\n.cococlaw/\n', { flag: 'a' });
}

async function writeTaskFiles(workspace: string, task: FrozenCodingTask): Promise<void> {
  const body = `# Frozen local coding task\n\n${JSON.stringify(task, null, 2)}\n`;
  await writeFile(path.join(workspace, 'TASK.md'), body, { mode: 0o600 });
}

async function writeCursorPolicy(workspace: string, allowedPaths: string[]): Promise<void> {
  const cursorRoot = path.join(workspace, '.cursor');
  await mkdir(cursorRoot, { recursive: true, mode: 0o700 });
  const allow = [
    'Read(**)',
    'Shell(ls)',
    'Shell(rg)',
    'Shell(cat)',
    ...allowedPaths.map((item) => `Write(${item})`),
    'Write(CHECKPOINT.md)',
    'Write(DELIVERY.md)',
  ];
  const deny = [
    'Mcp(*:*)', 'WebFetch(*)', 'Read(**/.env*)', 'Write(.cursor/**)',
    'Write(TASK.md)', 'Write(.cococlaw/**)', 'Shell(git:push*)',
    'Shell(curl)', 'Shell(ssh)',
  ];
  await writeFile(path.join(cursorRoot, 'mcp.json'), `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, { mode: 0o600 });
  await writeFile(path.join(cursorRoot, 'cli.json'), `${JSON.stringify({ permissions: { allow, deny } }, null, 2)}\n`, { mode: 0o600 });
}

function isCursorCommand(command: TrustedAgentCommand): boolean {
  return path.basename(command.executable).toLowerCase().includes('cursor');
}

function isCodexCommand(command: TrustedAgentCommand): boolean {
  return path.basename(command.executable).toLowerCase().includes('codex');
}

async function materializeSkills(workspace: string, profile: TrustedCodingProfile): Promise<void> {
  const root = path.join(workspace, '.cococlaw', 'skills');
  for (const resource of profile.skillResources) {
    const target = path.join(root, resource.logicalPath);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(resource.sourcePath, target);
    await chmod(target, 0o400);
  }
}

async function inspectScope(workspace: string, allowedPaths: string[]): Promise<{ changed: string[]; invalid: string[] }> {
  await runCaptured(['git', 'add', '-N', '--', '.'], workspace);
  const output = await runCaptured(['git', 'diff', '--name-only', '--no-renames', '-z', 'HEAD', '--', '.'], workspace);
  const changed = output.split('\0').filter(Boolean).sort();
  // Include staged edits and both sides of renames. Symlink candidates cannot be reviewed as ordinary files.
  const invalid = changed.filter((file) => !DELIVERY_FILES.has(file) && !pathMatchesAny(file, allowedPaths));
  for (const file of changed) {
    const info = await lstat(path.join(workspace, file)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (info?.isSymbolicLink()) invalid.push(file);
  }
  return { changed, invalid };
}

async function candidateEvidence(
  workspace: string,
  runDirectory: string,
  task: FrozenCodingTask,
  attempts: CommandEvidence[],
  checks: CommandEvidence[],
  preparations: CommandEvidence[] = []
): Promise<CodingCandidate> {
  const scope = await inspectScope(workspace, task.allowedPaths);
  const patch = await runCaptured(['git', 'diff', '--binary', '--no-renames', '--no-ext-diff', 'HEAD', '--', '.'], workspace);
  const patchPath = path.join(runDirectory, 'candidate.patch');
  await writeFile(patchPath, patch, { mode: 0o600 });
  return {
    candidateHash: hashCodingValue({ inputHash: task.inputHash, patch }),
    patchPath,
    changedFiles: scope.changed,
    preparations,
    checks,
    attempts,
    deliveryPath: await exists(path.join(workspace, 'DELIVERY.md')) ? path.join(workspace, 'DELIVERY.md') : undefined,
  };
}

async function failureContext(checks: CommandEvidence[], noChanges: boolean, noDelivery: boolean): Promise<string> {
  const fragments: string[] = [];
  if (noChanges) fragments.push('No source change was produced.');
  if (noDelivery) fragments.push('DELIVERY.md is missing.');
  for (const check of checks.filter((item) => item.exitCode !== 0)) {
    const log = (await readFile(check.logPath, 'utf8')).slice(-5000);
    fragments.push(`${check.id} exit ${check.exitCode}:\n${log}`);
  }
  return fragments.join('\n\n');
}

function cleanEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'PATH']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra, CI: 'true', NO_COLOR: '1' };
}

function isExcluded(relative: string): boolean {
  const normalized = relative.replaceAll('\\', '/');
  const segments = normalized.split('/');
  const name = segments.at(-1) ?? '';
  return segments.some((segment) => EXCLUDED_SEGMENTS.has(segment))
    || name.startsWith('.env')
    || EXCLUDED_SUFFIXES.has(path.extname(name).toLowerCase());
}

async function runCaptured(argv: readonly string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else reject(new Error(`${argv[0]} exited ${code}: ${Buffer.concat(stderr).toString('utf8').slice(-2000)}`));
    });
  });
}

function remaining(budgetMs: number, startedAt: number): number {
  return Math.max(1, budgetMs - (Date.now() - startedAt));
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
