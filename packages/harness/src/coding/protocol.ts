import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const CODING_SCHEMA_VERSION = 1 as const;

export type CodingRunStatus =
  | 'awaiting_approval'
  | 'running'
  | 'checking'
  | 'awaiting_review'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'unknown';

export interface FeishuTaskSource {
  baseId: string;
  tableId: string;
  recordId: string;
}

export interface CodingTaskInput {
  schemaVersion: 1;
  runId?: string;
  taskId: string;
  inputVersion: number;
  inputHash?: string;
  source: FeishuTaskSource;
  workspaceId: string;
  profileId: string;
  candidateBaseHash: string;
  skillBundleHash: string;
  requirement: string;
  acceptance: string[];
  allowedPaths: string[];
  checkIds: string[];
  approvalRequired?: boolean;
  timeBudgetMs: number;
  maxRepairRounds: number;
}

export interface FrozenCodingTask extends Omit<CodingTaskInput, 'runId' | 'inputHash' | 'approvalRequired'> {
  runId: string;
  inputHash: string;
  approvalRequired: boolean;
  identityKey: string;
}

export interface TrustedCheck {
  id: string;
  argv: [string, ...string[]];
  timeoutMs: number;
}

export interface TrustedAgentCommand {
  executable: string;
  args: string[];
  timeoutMs: number;
  environment?: Record<string, string>;
}

export interface TrustedCodingProfile {
  schemaVersion: 1;
  profileId: string;
  workspaceId: string;
  workspaceRoot: string;
  skillBundleHash: string;
  skillResources: TrustedSkillResource[];
  profileHash?: string;
  agent: TrustedAgentCommand;
  allowedPaths: string[];
  prepare?: TrustedCheck[];
  checks: TrustedCheck[];
  maxRepairRounds: number;
}

export interface TrustedSkillResource {
  logicalPath: string;
  sourcePath: string;
}

export interface CommandEvidence {
  id: string;
  argv: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  logPath: string;
}

export interface CodingCandidate {
  candidateHash: string;
  patchPath: string;
  changedFiles: string[];
  preparations?: CommandEvidence[];
  checks: CommandEvidence[];
  attempts: CommandEvidence[];
  deliveryPath?: string;
}

export interface CodingRunRecord {
  schemaVersion: 1;
  runId: string;
  identityKey: string;
  inputHash: string;
  task: FrozenCodingTask;
  profileHash: string;
  status: CodingRunStatus;
  phase: string;
  reason?: string;
  approvalId?: string;
  candidate?: CodingCandidate;
  createdAt: string;
  updatedAt: string;
  activeControllerPid?: number;
  activeChildPid?: number;
}

export class CodingProtocolError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'CodingProtocolError';
  }
}

export function hashCodingValue(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
}

export function freezeCodingTask(input: CodingTaskInput, profile: TrustedCodingProfile): FrozenCodingTask {
  validateProfile(profile);
  if (input.schemaVersion !== CODING_SCHEMA_VERSION) {
    throw new CodingProtocolError('UNSUPPORTED_SCHEMA', 'Only coding schemaVersion 1 is supported.');
  }
  requireToken(input.taskId, 'taskId');
  requireToken(input.workspaceId, 'workspaceId');
  requireToken(input.profileId, 'profileId');
  requireToken(input.source.baseId, 'source.baseId');
  requireToken(input.source.tableId, 'source.tableId');
  requireToken(input.source.recordId, 'source.recordId');
  if (!Number.isSafeInteger(input.inputVersion) || input.inputVersion < 1) {
    throw new CodingProtocolError('INVALID_INPUT_VERSION', 'inputVersion must be a positive safe integer.');
  }
  if (input.workspaceId !== profile.workspaceId || input.profileId !== profile.profileId) {
    throw new CodingProtocolError('PROFILE_MISMATCH', 'Task workspace/profile does not match the trusted local profile.');
  }
  if (input.skillBundleHash !== profile.skillBundleHash) {
    throw new CodingProtocolError('SKILL_BUNDLE_MISMATCH', 'Task skill bundle does not match the trusted local profile.');
  }
  if (!input.requirement.trim() || input.acceptance.length === 0 || input.acceptance.some((item) => !item.trim())) {
    throw new CodingProtocolError('INCOMPLETE_TASK', 'Requirement and at least one acceptance item are required.');
  }
  if (!Number.isSafeInteger(input.timeBudgetMs) || input.timeBudgetMs < 1) {
    throw new CodingProtocolError('INVALID_TIME_BUDGET', 'timeBudgetMs must be a positive integer.');
  }
  if (!Number.isSafeInteger(input.maxRepairRounds) || input.maxRepairRounds < 0) {
    throw new CodingProtocolError('INVALID_REPAIR_BUDGET', 'maxRepairRounds must be a non-negative integer.');
  }
  if (input.maxRepairRounds > profile.maxRepairRounds) {
    throw new CodingProtocolError('REPAIR_BUDGET_EXCEEDED', 'Task repair budget exceeds the trusted profile.');
  }
  const allowedPaths = uniqueSorted(input.allowedPaths.map(normalizeRelativePattern));
  const trustedPaths = new Set(profile.allowedPaths.map(normalizeRelativePattern));
  if (allowedPaths.length === 0 || allowedPaths.some((item) => !trustedPaths.has(item))) {
    throw new CodingProtocolError('PATH_SCOPE_EXCEEDED', 'Task allowedPaths must be a non-empty subset of the trusted profile.');
  }
  const trustedChecks = new Set(profile.checks.map((item) => item.id));
  const checkIds = uniqueSorted(input.checkIds);
  if (checkIds.length === 0 || checkIds.some((item) => !trustedChecks.has(item))) {
    throw new CodingProtocolError('CHECK_SCOPE_EXCEEDED', 'Task checkIds must be a non-empty subset of the trusted profile.');
  }
  const identityKey = [input.source.baseId, input.source.tableId, input.source.recordId, String(input.inputVersion)].join('/');
  const payload = {
    schemaVersion: CODING_SCHEMA_VERSION,
    taskId: input.taskId.trim(),
    inputVersion: input.inputVersion,
    source: input.source,
    workspaceId: input.workspaceId,
    profileId: input.profileId,
    candidateBaseHash: requireCandidateHash(input.candidateBaseHash),
    skillBundleHash: requireHash(input.skillBundleHash, 'skillBundleHash'),
    requirement: input.requirement.trim(),
    acceptance: input.acceptance.map((item) => item.trim()),
    allowedPaths,
    checkIds,
    approvalRequired: input.approvalRequired !== false,
    timeBudgetMs: input.timeBudgetMs,
    maxRepairRounds: input.maxRepairRounds,
    identityKey,
  };
  const inputHash = hashCodingValue(payload);
  if (input.inputHash && input.inputHash !== inputHash) {
    throw new CodingProtocolError('INPUT_HASH_MISMATCH', 'Provided inputHash does not match the frozen task.');
  }
  const runId = input.runId ?? `coding-${input.taskId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48)}-${randomUUID()}`;
  requireToken(runId, 'runId');
  return { ...payload, runId, inputHash };
}

export function trustedProfileHash(profile: TrustedCodingProfile): string {
  const { profileHash: _declaredHash, ...content } = profile;
  const resolved = {
    ...content,
    workspaceRoot: path.resolve(profile.workspaceRoot),
  };
  const value = hashCodingValue(resolved);
  if (profile.profileHash && profile.profileHash !== value) {
    throw new CodingProtocolError('PROFILE_HASH_MISMATCH', 'Trusted profileHash does not match profile content.');
  }
  return value;
}

export async function computeSkillBundleHash(resources: TrustedSkillResource[]): Promise<string> {
  const entries = await Promise.all(resources.map(async (resource) => ({
    logicalPath: normalizeRelativeFile(resource.logicalPath),
    contentHash: createHash('sha256').update(await readFile(resource.sourcePath)).digest('hex'),
  })));
  return hashCodingValue(entries.sort((left, right) => left.logicalPath.localeCompare(right.logicalPath)));
}

export function pathMatchesAny(file: string, patterns: string[]): boolean {
  const normalized = normalizeRelativeFile(file);
  return patterns.some((pattern) => globToRegExp(normalizeRelativePattern(pattern)).test(normalized));
}

export function normalizeRelativeFile(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new CodingProtocolError('UNSAFE_PATH', `Unsafe relative path: ${value}`);
  }
  return normalized;
}

function normalizeRelativePattern(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..') || normalized.includes('\0')) {
    throw new CodingProtocolError('UNSAFE_PATH_PATTERN', `Unsafe allowed path pattern: ${value}`);
  }
  return normalized;
}

function validateProfile(profile: TrustedCodingProfile): void {
  if (profile.schemaVersion !== CODING_SCHEMA_VERSION || !path.isAbsolute(profile.workspaceRoot)) {
    throw new CodingProtocolError('INVALID_PROFILE', 'Trusted profile must use schema 1 and an absolute workspaceRoot.');
  }
  requireToken(profile.profileId, 'profile.profileId');
  requireToken(profile.workspaceId, 'profile.workspaceId');
  requireHash(profile.skillBundleHash, 'profile.skillBundleHash');
  if (profile.skillResources.length === 0) {
    throw new CodingProtocolError('INVALID_SKILL_RESOURCES', 'Trusted profile must include at least one Skill resource.');
  }
  const logicalPaths = new Set<string>();
  for (const resource of profile.skillResources) {
    const logicalPath = normalizeRelativeFile(resource.logicalPath);
    if (!path.isAbsolute(resource.sourcePath) || logicalPaths.has(logicalPath)) {
      throw new CodingProtocolError('INVALID_SKILL_RESOURCES', 'Skill resources need unique logical paths and absolute local source paths.');
    }
    logicalPaths.add(logicalPath);
  }
  if (!profile.agent.executable || profile.agent.args.some((arg) => typeof arg !== 'string')) {
    throw new CodingProtocolError('INVALID_AGENT_COMMAND', 'Trusted profile must define an agent executable and argv.');
  }
  if (profile.checks.length === 0 || profile.checks.some((check) => !check.id || check.argv.length === 0)) {
    throw new CodingProtocolError('INVALID_CHECKS', 'Trusted profile must define fixed checks as argv arrays.');
  }
  if ((profile.prepare ?? []).some((check) => !check.id || check.argv.length === 0)) {
    throw new CodingProtocolError('INVALID_PREPARE', 'Trusted profile preparation steps must be argv arrays.');
  }
  trustedProfileHash(profile);
}

function requireToken(value: string, name: string): void {
  if (!value || value.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/.test(value)) {
    throw new CodingProtocolError('INVALID_TOKEN', `${name} contains unsupported characters or length.`);
  }
}

function requireHash(value: string, name: string): string {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new CodingProtocolError('INVALID_HASH', `${name} must be a lowercase sha256 hash.`);
  }
  return value;
}

function requireCandidateHash(value: string): string {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) {
    throw new CodingProtocolError('INVALID_HASH', 'candidateBaseHash must be a lowercase Git sha1 or sha256 hash.');
  }
  return value;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function globToRegExp(pattern: string): RegExp {
  let expression = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        expression += '.*';
        index += 1;
      } else {
        expression += '[^/]*';
      }
    } else if (char === '?') {
      expression += '[^/]';
    } else {
      expression += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${expression}$`);
}
