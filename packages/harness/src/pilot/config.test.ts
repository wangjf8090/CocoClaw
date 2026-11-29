import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolvePilotConfig } from './config.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('resolvePilotConfig', () => {
  it('freezes one Company across isolated Workspaces', async () => {
    const root = await fixtureRoot();
    const companyPath = path.join(root, 'company.json');
    await writeJson(companyPath, company(['review']));
    const workspaceA = await createWorkspace(root, 'workspace-a', 'A context', 'A skill');
    const workspaceB = await createWorkspace(root, 'workspace-b', 'B context', 'B skill');

    const first = await resolvePilotConfig({
      companyPath,
      workspacePath: workspaceA,
      runId: 'run-a',
      storageRoot: path.join(root, 'state'),
    });
    const second = await resolvePilotConfig({
      companyPath,
      workspacePath: workspaceB,
      runId: 'run-b',
      storageRoot: path.join(root, 'state'),
    });

    expect(first.company).toEqual(second.company);
    expect(first.workspace.id).toBe('workspace-a');
    expect(second.workspace.id).toBe('workspace-b');
    expect(first.skills[0].content).toContain('A skill');
    expect(second.skills[0].content).toContain('B skill');
    expect(first.contextFiles[0].contentHash).not.toBe(second.contextFiles[0].contentHash);
    expect(first.runRoot).not.toBe(second.runRoot);
    expect(first.configHash).not.toBe(second.configHash);
  });

  it('rejects missing, null, empty, unknown, and unresolved skill values', async () => {
    const root = await fixtureRoot();
    const workspacePath = await createWorkspace(root, 'workspace', 'context', 'skill');
    const companyPath = path.join(root, 'company.json');
    const invalid: unknown[] = [
      { ...company(['review']), instructions: '' },
      { ...company(['review']), task: null },
      { ...company(['review']), unexpected: true },
      company(['missing']),
    ];
    for (const value of invalid) {
      await writeJson(companyPath, value);
      await expect(resolvePilotConfig({
        companyPath,
        workspacePath,
        runId: `invalid-${invalid.indexOf(value)}`,
        storageRoot: path.join(root, 'state'),
      })).rejects.toThrow();
    }
  });

  it('supports an explicit empty skill list without changing runtime code', async () => {
    const root = await fixtureRoot();
    const companyPath = path.join(root, 'company.json');
    await writeJson(companyPath, company([]));
    const workspacePath = await createWorkspace(root, 'workspace', 'context', 'skill');
    const result = await resolvePilotConfig({
      companyPath,
      workspacePath,
      runId: 'no-skills',
      storageRoot: path.join(root, 'state'),
    });
    expect(result.skills).toEqual([]);
  });

  it('rejects an escaping context path before reading it', async () => {
    const root = await fixtureRoot();
    const workspaceRoot = path.join(root, 'workspace');
    await mkdir(workspaceRoot, { recursive: true });
    const outside = path.join(root, 'outside.md');
    await writeFile(outside, 'outside');
    const workspacePath = path.join(workspaceRoot, 'workspace.json');
    await writeJson(workspacePath, {
      id: 'workspace',
      version: 1,
      contextFiles: [{ path: '../outside.md', sha256: hash('outside') }],
      skills: [],
    });
    const companyPath = path.join(root, 'company.json');
    await writeJson(companyPath, company([]));
    await expect(resolvePilotConfig({
      companyPath,
      workspacePath,
      runId: 'escape',
      storageRoot: path.join(root, 'state'),
    })).rejects.toMatchObject({ code: 'PATH_OUTSIDE_WORKSPACE' });
  });

  it('keeps a resolved run frozen after the source config changes', async () => {
    const root = await fixtureRoot();
    const companyPath = path.join(root, 'company.json');
    await writeJson(companyPath, company(['review']));
    const workspacePath = await createWorkspace(root, 'workspace', 'context', 'skill');
    const first = await resolvePilotConfig({
      companyPath,
      workspacePath,
      runId: 'first',
      storageRoot: path.join(root, 'state'),
    });
    await writeJson(companyPath, { ...company([]), requiredSections: ['Changed'] });
    const second = await resolvePilotConfig({
      companyPath,
      workspacePath,
      runId: 'second',
      storageRoot: path.join(root, 'state'),
    });
    expect(first.company.requiredSections).toEqual(['Summary', 'Findings', 'Sources']);
    expect(first.skills).toHaveLength(1);
    expect(second.company.requiredSections).toEqual(['Changed']);
    expect(second.skills).toHaveLength(0);
    expect(first.configHash).not.toBe(second.configHash);
  });
});

function company(skillRefs: string[]) {
  return {
    id: 'project-review',
    version: 1,
    instructions: 'Produce a grounded project review.',
    task: 'Review the project context.',
    skillRefs,
    requiredSections: ['Summary', 'Findings', 'Sources'],
  };
}

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-config-'));
  temporaryRoots.push(root);
  return root;
}

async function createWorkspace(
  root: string,
  id: string,
  contextContent: string,
  skillInstruction: string
): Promise<string> {
  const workspaceRoot = path.join(root, id);
  await mkdir(path.join(workspaceRoot, 'context'), { recursive: true });
  await mkdir(path.join(workspaceRoot, 'skills', 'review'), { recursive: true });
  const contextPath = path.join(workspaceRoot, 'context', 'project.md');
  const skillPath = path.join(workspaceRoot, 'skills', 'review', 'SKILL.md');
  const skillContent = `---\nname: review\ndescription: Review context\nversion: 1.0.0\n---\n\n## Instructions\n\n${skillInstruction}\n`;
  await writeFile(contextPath, contextContent);
  await writeFile(skillPath, skillContent);
  const workspacePath = path.join(workspaceRoot, 'workspace.json');
  await writeJson(workspacePath, {
    id,
    version: 1,
    contextFiles: [{ path: 'context/project.md', sha256: hash(contextContent) }],
    skills: [{ name: 'review', path: 'skills/review/SKILL.md', sha256: hash(skillContent) }],
  });
  expect(await readFile(contextPath, 'utf8')).toBe(contextContent);
  return workspacePath;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
