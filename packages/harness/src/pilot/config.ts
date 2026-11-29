import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { PilotRunSpec } from '../runtime/run-controller.js';

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const identifier = z.string().trim().min(1).max(128);
const relativeFile = z.string().trim().min(1).refine((value) => !path.isAbsolute(value), {
  message: 'path must be relative',
});

const companySchema = z.object({
  id: identifier,
  version: z.number().int().positive(),
  instructions: z.string().trim().min(1),
  task: z.string().trim().min(1),
  skillRefs: z.array(identifier),
  requiredSections: z.array(z.string().trim().min(1)).min(1),
}).strict();

const sourceSchema = z.object({
  path: relativeFile,
  sha256: z.string().regex(SHA256_PATTERN),
}).strict();

const workspaceSchema = z.object({
  id: identifier,
  version: z.number().int().positive(),
  contextFiles: z.array(sourceSchema).min(1),
  skills: z.array(sourceSchema.extend({ name: identifier })).default([]),
}).strict();

export type CompanyConfig = z.infer<typeof companySchema>;
export type WorkspaceConfig = z.infer<typeof workspaceSchema>;

export interface FrozenPilotSource {
  logicalPath: string;
  absolutePath: string;
  contentHash: string;
  size: number;
}

export interface FrozenPilotSkill extends FrozenPilotSource {
  name: string;
  content: string;
}

export interface ResolvedPilotConfig {
  runSpec: PilotRunSpec;
  company: CompanyConfig;
  workspace: WorkspaceConfig;
  companyPath: string;
  workspacePath: string;
  workspaceRoot: string;
  runRoot: string;
  contextFiles: FrozenPilotSource[];
  skills: FrozenPilotSkill[];
  configHash: string;
}

export interface ResolvePilotConfigOptions {
  companyPath: string;
  workspacePath: string;
  runId: string;
  storageRoot: string;
}

export class PilotConfigError extends Error {
  constructor(public readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PilotConfigError';
  }
}

export async function resolvePilotConfig(
  options: ResolvePilotConfigOptions
): Promise<ResolvedPilotConfig> {
  const companyPath = path.resolve(options.companyPath);
  const workspacePath = path.resolve(options.workspacePath);
  const company = await parseJsonFile(companyPath, companySchema, 'company');
  const workspace = await parseJsonFile(workspacePath, workspaceSchema, 'workspace');
  const workspaceRoot = path.dirname(await realpath(workspacePath));
  const contextFiles = await Promise.all(workspace.contextFiles.map(async (entry) => {
    const source = await resolveWorkspaceFile(workspaceRoot, entry.path);
    return {
      logicalPath: entry.path,
      absolutePath: source.absolutePath,
      contentHash: entry.sha256,
      size: source.size,
    };
  }));
  const skillByName = new Map(workspace.skills.map((skill) => [skill.name, skill]));
  const unknownSkills = company.skillRefs.filter((name) => !skillByName.has(name));
  if (unknownSkills.length > 0) {
    throw new PilotConfigError(
      'UNKNOWN_SKILL',
      `Workspace ${workspace.id} does not provide: ${unknownSkills.join(', ')}`
    );
  }
  const skills = await Promise.all(company.skillRefs.map(async (name) => {
    const declared = skillByName.get(name)!;
    const source = await resolveWorkspaceFile(workspaceRoot, declared.path);
    const content = await readFile(source.absolutePath, 'utf8');
    const actualHash = sha256(content);
    if (actualHash !== declared.sha256) {
      throw new PilotConfigError('SKILL_HASH_MISMATCH', `Skill ${name} does not match its declared hash.`);
    }
    return {
      name,
      logicalPath: declared.path,
      absolutePath: source.absolutePath,
      contentHash: actualHash,
      size: source.size,
      content,
    };
  }));
  const runSpec: PilotRunSpec = {
    runId: options.runId,
    userInput: company.task,
    context: { sessionId: `session-${options.runId}` },
    tools: { allow: ['read_file'], mode: 'prod' },
    expectations: {
      mustUseTools: ['read_file'],
      maxToolCalls: contextFiles.length,
    },
  };
  const configHash = sha256(canonicalize({
    company,
    workspace,
    companyPath,
    workspacePath,
    workspaceRoot,
    contextFiles: contextFiles.map(({ logicalPath, absolutePath, contentHash, size }) => ({
      logicalPath,
      absolutePath,
      contentHash,
      size,
    })),
    skills: skills.map(({ name, logicalPath, absolutePath, contentHash, size }) => ({
      name,
      logicalPath,
      absolutePath,
      contentHash,
      size,
    })),
  }));
  return {
    runSpec,
    company,
    workspace,
    companyPath,
    workspacePath,
    workspaceRoot,
    runRoot: path.join(path.resolve(options.storageRoot), 'runs', options.runId),
    contextFiles,
    skills,
    configHash,
  };
}

async function parseJsonFile<T extends z.ZodTypeAny>(
  filePath: string,
  schema: T,
  label: string
): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
  } catch (error) {
    throw new PilotConfigError('CONFIG_READ_FAILED', `Unable to read ${label} config.`, { cause: error });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new PilotConfigError('CONFIG_INVALID', `${label} config is invalid: ${parsed.error.message}`);
  }
  return parsed.data;
}

async function resolveWorkspaceFile(
  workspaceRoot: string,
  logicalPath: string
): Promise<{ absolutePath: string; size: number }> {
  const candidate = path.resolve(workspaceRoot, logicalPath);
  const relative = path.relative(workspaceRoot, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PilotConfigError('PATH_OUTSIDE_WORKSPACE', `${logicalPath} is outside the Workspace.`);
  }
  const fileInfo = await lstat(candidate);
  if (fileInfo.isSymbolicLink()) {
    throw new PilotConfigError('SYMLINK_NOT_ALLOWED', `${logicalPath} must not be a symbolic link.`);
  }
  const actual = await realpath(candidate);
  if (actual !== candidate) {
    throw new PilotConfigError('PATH_OUTSIDE_WORKSPACE', `${logicalPath} resolves outside the Workspace.`);
  }
  const actualInfo = await stat(actual);
  if (!actualInfo.isFile()) {
    throw new PilotConfigError('NOT_REGULAR_FILE', `${logicalPath} is not a regular file.`);
  }
  return { absolutePath: actual, size: actualInfo.size };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PilotConfigError('CONFIG_INVALID', 'Config cannot contain non-finite numbers.');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`;
  }
  throw new PilotConfigError('CONFIG_INVALID', 'Config must contain JSON values only.');
}
