import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FileRunStore } from './file-run-store.js';
import { PILOT_MAX_FILE_BYTES } from './pilot-read-file.js';
import {
  PilotRunController,
  type PilotRequest,
  type PilotRunControllerOptions,
} from './run-controller.js';

export const P0_A_FIXTURE_CONTENT = 'CocoClaw P0-A controlled fixture\n';
export const P0_APPROVAL_TIMEOUT_MS = 30_000;
export const P0_TOOL_TIMEOUT_MS = 5_000;

export interface PilotEntry {
  controller: PilotRunController;
  artifactRoot: string;
}

export function createPilotEntry(rootDir: string): PilotEntry {
  const resolvedRoot = path.resolve(rootDir);
  const options: PilotRunControllerOptions = {
    store: new FileRunStore({ rootDir: path.join(resolvedRoot, 'store') }),
    approvalTimeoutMs: P0_APPROVAL_TIMEOUT_MS,
    toolTimeoutMs: P0_TOOL_TIMEOUT_MS,
    approver: 'local-owner',
  };
  return {
    controller: new PilotRunController(options),
    artifactRoot: path.join(resolvedRoot, 'artifacts'),
  };
}

export async function createP0AFixtureRequest(
  rootDir: string,
  runId = `p0-a-${Date.now()}-${randomUUID().slice(0, 8)}`
): Promise<PilotRequest> {
  const resolvedRoot = path.resolve(rootDir);
  const projectRoot = path.join(resolvedRoot, 'fixtures', 'p0-a', 'project');
  await mkdir(projectRoot, { recursive: true, mode: 0o700 });
  const fixturePath = path.join(projectRoot, 'input.txt');
  try {
    await writeFile(fixturePath, P0_A_FIXTURE_CONTENT, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
    const existing = await readFile(fixturePath, 'utf8');
    if (existing !== P0_A_FIXTURE_CONTENT) {
      throw new Error('P0-A fixture content conflicts with the frozen fixture');
    }
  }
  return {
    spec: {
      runId,
      userInput: 'Read the controlled fixture and preserve its evidence.',
      context: { sessionId: `session-${runId}` },
      tools: { allow: ['read_file'], mode: 'prod' },
      expectations: { mustUseTools: ['read_file'], maxToolCalls: 1 },
    },
    toolCall: {
      id: `read-${runId}`,
      name: 'read_file',
      arguments: { path: 'input.txt', encoding: 'utf-8' },
    },
    projectRoot,
    artifactRoot: path.join(resolvedRoot, 'artifacts'),
    expectedContentHash: createHash('sha256').update(P0_A_FIXTURE_CONTENT).digest('hex'),
    maxFileBytes: PILOT_MAX_FILE_BYTES,
  };
}
