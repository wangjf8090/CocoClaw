import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileRunStore } from '../runtime/file-run-store.js';
import { createP0AFixtureRequest, createPilotEntry } from '../runtime/pilot-entry.js';
import type { PilotControlEvent } from '../runtime/pilot-events.js';
import { resolvePilotConfig } from './config.js';
import {
  clonePilotDeepSeekContract,
  createDeepSeekMessagesAdapter,
  PILOT_DEEPSEEK_CONTRACT,
} from './deepseek-messages-adapter.js';
import { PilotProductRunner } from './pilot-runner.js';

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(moduleDirectory, '../../../..');
const rootDir = process.env.COCOCLAW_P0_ROOT
  ? path.resolve(process.env.COCOCLAW_P0_ROOT)
  : path.join(repositoryRoot, '.local.agent', 'COCOCLAW-P0-20261128', 'pilot');
const storeRoot = path.join(rootDir, 'store');
const oracleRoot = path.join(repositoryRoot, 'examples', 'cococlaw-pilot', 'oracle');

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const [command, ...args] = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
  if (command === 'start') {
    await startFixture(args);
    return;
  }
  if (command === 'run') {
    if (optionalOption(args, '--company')) {
      await startProduct(args);
    } else {
      await startFixture(args);
    }
    return;
  }
  if (command === 'status') {
    const store = new FileRunStore({ rootDir: storeRoot });
    try {
      process.stdout.write(`${JSON.stringify(await store.fold(option(args, '--run-id')))}\n`);
    } finally {
      await store.close();
    }
    return;
  }
  if (command === 'resume') {
    const decision = option(args, '--decision');
    if (decision !== 'approve' && decision !== 'reject') {
      throw new Error('--decision must be approve or reject');
    }
    const runId = option(args, '--run-id');
    const productRun = await getProductRunInfo(runId);
    if (productRun.isProduct) {
      const runner = createProductRunner(decision === 'approve' && productRun.nextStepInvokesModel);
      try {
        const state = await runner.resume(
          runId,
          option(args, '--approval-id'),
          decision
        );
        process.stdout.write(`${JSON.stringify(state)}\n`);
      } finally {
        await runner.close();
      }
    } else {
      const entry = createPilotEntry(rootDir);
      try {
        const state = await entry.controller.resume(
          runId,
          option(args, '--approval-id'),
          decision
        );
        process.stdout.write(`${JSON.stringify(state)}\n`);
      } finally {
        await entry.controller.close();
      }
    }
    return;
  }
  if (command === 'continue') {
    const runner = createProductRunner(false);
    try {
      const state = await runner.continue(option(args, '--run-id'));
      process.stdout.write(`${JSON.stringify(state)}\n`);
    } finally {
      await runner.close();
    }
    return;
  }
  if (command === 'review') {
    const runner = createProductRunner(false);
    try {
      const state = await runner.review(
        option(args, '--run-id'),
        option(args, '--record')
      );
      process.stdout.write(`${JSON.stringify(state)}\n`);
    } finally {
      await runner.close();
    }
    return;
  }
  throw new Error('Expected start, run, status, resume, continue, or review');
}

async function startFixture(args: string[]): Promise<void> {
  if (option(args, '--fixture') !== 'p0-a') {
    throw new Error('start requires --fixture p0-a');
  }
  const entry = createPilotEntry(rootDir);
  try {
    const request = await createP0AFixtureRequest(rootDir, optionalOption(args, '--run-id'));
    process.stdout.write(`${JSON.stringify(await entry.controller.start(request))}\n`);
  } finally {
    await entry.controller.close();
  }
}

async function startProduct(args: string[]): Promise<void> {
  const runId = optionalOption(args, '--run-id')
    ?? `p0-b-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const config = await resolvePilotConfig({
    companyPath: option(args, '--company'),
    workspacePath: option(args, '--workspace'),
    runId,
    storageRoot: path.join(rootDir, 'product-artifacts'),
  });
  const runner = createProductRunner(false);
  try {
    process.stdout.write(`${JSON.stringify(await runner.start(config))}\n`);
  } finally {
    await runner.close();
  }
}

function createProductRunner(requireApiKey: boolean): PilotProductRunner {
  const apiKey = process.env.DEEPSEEK_API_KEY ?? '';
  const contract = fixedDeepSeekContract();
  if (requireApiKey && !apiKey.trim()) {
    throw new Error('DEEPSEEK_API_KEY is required before the approved model step');
  }
  const adapter = apiKey.trim()
    ? createDeepSeekMessagesAdapter({ apiKey, contract })
    : undefined;
  return new PilotProductRunner({
    store: new FileRunStore({ rootDir: storeRoot }),
    adapter,
    modelContract: contract,
    oracleRoot,
    approvalTimeoutMs: 30_000,
    toolTimeoutMs: 5_000,
    approver: 'local-owner',
  });
}

async function getProductRunInfo(runId: string): Promise<{
  isProduct: boolean;
  nextStepInvokesModel: boolean;
}> {
  const store = new FileRunStore({ rootDir: storeRoot });
  try {
    const events = await store.read(runId);
    const created = events.find((item: PilotControlEvent) => {
      const version = item.payload.implementationVersion;
      return item.type === 'run_created'
        && (version === 'p0-b-v1' || version === 'p0-b-v2');
    });
    if (!created) {
      return { isProduct: false, nextStepInvokesModel: false };
    }
    const request = created.payload.request as { contextFiles?: unknown[] } | undefined;
    const decided = new Set(events
      .filter((item) => item.type === 'approval_decided')
      .map((item) => item.payload.approvalId));
    const pending = [...events].reverse().find((item) =>
      item.type === 'approval_requested' && !decided.has(item.payload.approvalId)
    );
    const contextIndex = pending?.payload.contextIndex;
    return {
      isProduct: true,
      nextStepInvokesModel: typeof contextIndex === 'number'
        && Array.isArray(request?.contextFiles)
        && contextIndex === request.contextFiles.length - 1,
    };
  } finally {
    await store.close();
  }
}

function fixedDeepSeekContract() {
  const expectedModel = PILOT_DEEPSEEK_CONTRACT.model;
  const expectedBaseUrl = PILOT_DEEPSEEK_CONTRACT.baseUrl;
  const configuredModel = process.env.COCOCLAW_DEEPSEEK_MODEL;
  const configuredBaseUrl = process.env.COCOCLAW_DEEPSEEK_BASE_URL;
  if (configuredModel !== undefined && configuredModel !== expectedModel) {
    throw new Error(`COCOCLAW_DEEPSEEK_MODEL must equal the frozen value ${expectedModel}`);
  }
  if (configuredBaseUrl !== undefined && configuredBaseUrl !== expectedBaseUrl) {
    throw new Error(`COCOCLAW_DEEPSEEK_BASE_URL must equal the frozen value ${expectedBaseUrl}`);
  }
  return clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT);
}

function option(args: string[], name: string): string {
  const value = optionalOption(args, name);
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function optionalOption(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
    code: error instanceof Error && 'code' in error ? error.code : undefined,
  })}\n`);
  process.exitCode = 1;
});
