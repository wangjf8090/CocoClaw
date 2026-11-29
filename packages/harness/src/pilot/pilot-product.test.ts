import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HealthStatus,
  ModelProvider,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from '../../../model-router/src/types.js';
import { FileRunStore } from '../runtime/file-run-store.js';
import type { PilotControlEvent } from '../runtime/pilot-events.js';
import { hashValue } from '../runtime/run-controller.js';
import { resolvePilotConfig } from './config.js';
import {
  clonePilotDeepSeekContract,
  createDeepSeekMessagesAdapter,
  PILOT_DEEPSEEK_CONTRACT,
} from './deepseek-messages-adapter.js';
import { PilotProductRunner } from './pilot-runner.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const exampleRoot = path.join(repositoryRoot, 'examples/cococlaw-pilot');
const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('P0-B product Pilot', () => {
  it('runs one Company across two isolated Workspaces with per-file approvals', async () => {
    const root = await temporaryRoot();
    const requests: ModelRequest[] = [];
    const adapter = fakeAdapter(async (request) => {
      requests.push(request);
      return responseFor(request);
    });
    const runner = productRunner(root, adapter);
    try {
      const a = await resolvePilotConfig({
        companyPath: path.join(exampleRoot, 'company/project-review.json'),
        workspacePath: path.join(exampleRoot, 'workspace-a/workspace.json'),
        runId: 'product-a',
        storageRoot: path.join(root, 'run-roots'),
      });
      const b = await resolvePilotConfig({
        companyPath: path.join(exampleRoot, 'company/project-review.json'),
        workspacePath: path.join(exampleRoot, 'workspace-b/workspace.json'),
        runId: 'product-b',
        storageRoot: path.join(root, 'run-roots'),
      });
      const stateA = await approveAll(runner, a);
      const stateB = await approveAll(runner, b);

      expect(stateA.status).toBe('unverified');
      expect(stateB.status).toBe('unverified');
      expect(requests).toHaveLength(2);
      expect(requests[0].prompt).toContain('Workspace: workspace-a');
      expect(requests[0].prompt).toContain('rollback checklist');
      expect(requests[0].prompt).not.toContain('data backup');
      expect(requests[1].prompt).toContain('Workspace: workspace-b');
      expect(requests[1].prompt).toContain('data backup');
      expect(requests[1].prompt).not.toContain('rollback checklist');
      expect(requests[0].systemPrompt).toContain('Prioritize rollback');
      expect(requests[1].systemPrompt).toContain('Prioritize backup');
      expect(requests[0].systemPrompt).toContain(
        'Return raw JSON only. Do not wrap the response in Markdown or code fences.'
      );
      expect(requests[0].systemPrompt).toContain(
        'sections must be an object mapping every required section name to a non-empty string.'
      );
      expect(requests[0].systemPrompt).toContain(
        'workspaceId must be the exact non-empty Workspace ID supplied in this request.'
      );
      expect(requests[0].systemPrompt).toContain(
        'obligations must be an array of objects containing exactly id (a non-empty string), addressed (a boolean), and evidence (a non-empty string).'
      );
      expect(requests[0].systemPrompt).not.toContain('semantic-correctness');
      expect(requests[0].systemPrompt).not.toContain('obligation-coverage');

      const evaluationA = JSON.parse(await readFile(
        path.join(root, 'run-roots/runs/product-a/evaluation.json'),
        'utf8'
      )) as { verdict: string };
      const evaluationB = JSON.parse(await readFile(
        path.join(root, 'run-roots/runs/product-b/evaluation.json'),
        'utf8'
      )) as { verdict: string };
      expect(evaluationA.verdict).toBe('unverified');
      expect(evaluationB.verdict).toBe('unverified');
    } finally {
      await runner.close();
    }
  });

  it('requires the current approval ID and does not reuse the first approval', async () => {
    const root = await temporaryRoot();
    const runner = productRunner(root, fakeAdapter(async (request) => responseFor(request)));
    try {
      const config = await resolvePilotConfig({
        companyPath: path.join(exampleRoot, 'company/project-review.json'),
        workspacePath: path.join(exampleRoot, 'workspace-a/workspace.json'),
        runId: 'approval-sequence',
        storageRoot: path.join(root, 'run-roots'),
      });
      const first = await runner.start(config);
      const firstApproval = first.pendingApprovalId!;
      const second = await runner.resume(config.runSpec.runId, firstApproval, 'approve');
      const secondApproval = second.pendingApprovalId!;
      expect(secondApproval).not.toBe(firstApproval);
      await expect(runner.resume(config.runSpec.runId, firstApproval, 'approve')).rejects.toMatchObject({
        code: 'APPROVAL_NOT_PENDING',
      });
      expect((await runner.resume(config.runSpec.runId, secondApproval, 'approve')).status).toBe('unverified');
    } finally {
      await runner.close();
    }
  });

  it('imports an independently bound human review without rerunning the model', async () => {
    const root = await temporaryRoot();
    const invoke = vi.fn(async (request: ModelRequest) => responseFor(request));
    const runner = productRunner(root, fakeAdapter(invoke));
    try {
      const config = await resolvePilotConfig({
        companyPath: path.join(exampleRoot, 'company/project-review.json'),
        workspacePath: path.join(exampleRoot, 'workspace-a/workspace.json'),
        runId: 'human-review',
        storageRoot: path.join(root, 'run-roots'),
      });
      await approveAll(runner, config);
      const evaluationPath = path.join(root, 'run-roots/runs/human-review/evaluation.json');
      const evaluation = JSON.parse(await readFile(evaluationPath, 'utf8')) as {
        resultHash: string;
        rubricHash: string;
      };
      const reviewPath = path.join(root, 'review.json');
      await writeFile(reviewPath, `${JSON.stringify({
        runId: config.runSpec.runId,
        resultHash: evaluation.resultHash,
        rubricHash: evaluation.rubricHash,
        reviewer: 'independent-reviewer',
        reviewedAt: new Date().toISOString(),
        items: [
          { id: 'semantic-correctness', verdict: 'pass', evidenceRefs: ['result.json'] },
          { id: 'obligation-coverage', verdict: 'pass', evidenceRefs: ['evaluation.json'] },
          { id: 'delivery-quality', verdict: 'pass', evidenceRefs: ['result.json'] },
        ],
        decision: 'accept',
      }, null, 2)}\n`);
      expect((await runner.review(config.runSpec.runId, reviewPath)).status).toBe('completed');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(evaluationPath, 'utf8')).verdict).toBe('pass');
    } finally {
      await runner.close();
    }
  });

  it('projects invalid model output as unverified evidence', async () => {
    const root = await temporaryRoot();
    const runner = productRunner(root, fakeAdapter(async () => ({
      content: 'not-json',
      model: 'fake-model',
      latencyMs: 1,
    })));
    try {
      const config = await resolvePilotConfig({
        companyPath: path.join(exampleRoot, 'company/project-review.json'),
        workspacePath: path.join(exampleRoot, 'workspace-a/workspace.json'),
        runId: 'invalid-model-output',
        storageRoot: path.join(root, 'run-roots'),
      });
      expect((await approveAll(runner, config)).status).toBe('unverified');
      const evaluation = JSON.parse(await readFile(
        path.join(root, 'run-roots/runs/invalid-model-output/evaluation.json'),
        'utf8'
      )) as { verdict: string; assertions: Array<{ id: string; pass: boolean }> };
      expect(evaluation.verdict).toBe('unverified');
      expect(evaluation.assertions).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'model-output-or-oracle', pass: false }),
      ]));
    } finally {
      await runner.close();
    }
  });

  it('rejects a runtime model contract that differs from the frozen Run', async () => {
    const root = await temporaryRoot();
    const adapter = fakeAdapter(async (request) => responseFor(request));
    const config = await productConfig(root, 'model-contract-mismatch');
    let runner = productRunner(root, adapter);
    try {
      await runner.start(config);
    } finally {
      await runner.close();
    }
    const changedContract = clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT);
    changedContract.model = 'deepseek-v4-pro';
    runner = productRunner(root, adapter, undefined, changedContract);
    try {
      await expect(runner.continue(config.runSpec.runId)).rejects.toMatchObject({
        code: 'MODEL_CONTRACT_MISMATCH',
      });
    } finally {
      await runner.close();
    }
  });

  it('binds the actual HTTP body to the frozen request snapshot without a health ping', async () => {
    const root = await temporaryRoot();
    const contract = clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT);
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const response = responseFor({
        prompt: body.messages[0].content,
      });
      return new Response(JSON.stringify({
        content: [{ type: 'text', text: response.content }],
        usage: { input_tokens: 20, output_tokens: 30 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const runner = productRunner(
      root,
      createDeepSeekMessagesAdapter({ apiKey: 'test-key', contract })
    );
    const config = await productConfig(root, 'http-request-snapshot');
    try {
      expect((await approveAll(runner, config)).status).toBe('unverified');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as unknown;
      const events = await eventsFor(root, config.runSpec.runId);
      const started = events.find((event) => event.type === 'model_call_started');
      expect(started?.payload.requestSnapshotHash).toBe(hashValue(body));
      const created = events.find((event) => event.type === 'run_created');
      expect((created?.payload.request as { executionContract: { model: unknown } })
        .executionContract.model).toEqual(contract);
    } finally {
      await runner.close();
    }
  });

  it('continues after a persisted approval decision without repeating the decision', async () => {
    const root = await temporaryRoot();
    const invoke = vi.fn(async (request: ModelRequest) => responseFor(request));
    const config = await productConfig(root, 'recover-after-approval');
    let runner = productRunner(
      root,
      fakeAdapter(invoke),
      new InterruptingStore({ rootDir: path.join(root, 'store') }, (event) =>
        event.type === 'approval_decided'
      )
    );
    try {
      const started = await runner.start(config);
      await expect(runner.resume(
        config.runSpec.runId,
        started.pendingApprovalId!,
        'approve'
      )).rejects.toThrow('injected interruption');
    } finally {
      await runner.close();
    }
    runner = productRunner(root, fakeAdapter(invoke));
    try {
      const recovered = await runner.continue(config.runSpec.runId);
      expect(recovered.status).toBe('awaiting_approval');
      expect(invoke).not.toHaveBeenCalled();
      const events = await eventsFor(root, config.runSpec.runId);
      expect(events.filter((event) => event.type === 'approval_decided')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'tool_call_finished')).toHaveLength(1);
    } finally {
      await runner.close();
    }
  });

  it('continues after a persisted file result and requests only the next approval', async () => {
    const root = await temporaryRoot();
    const invoke = vi.fn(async (request: ModelRequest) => responseFor(request));
    const config = await productConfig(root, 'recover-after-file');
    let runner = productRunner(
      root,
      fakeAdapter(invoke),
      new InterruptingStore({ rootDir: path.join(root, 'store') }, (event) =>
        event.type === 'tool_call_finished'
      )
    );
    try {
      const started = await runner.start(config);
      await expect(runner.resume(
        config.runSpec.runId,
        started.pendingApprovalId!,
        'approve'
      )).rejects.toThrow('injected interruption');
    } finally {
      await runner.close();
    }
    runner = productRunner(root, fakeAdapter(invoke));
    try {
      const recovered = await runner.continue(config.runSpec.runId);
      expect(recovered.status).toBe('awaiting_approval');
      expect(invoke).not.toHaveBeenCalled();
      const events = await eventsFor(root, config.runSpec.runId);
      expect(events.filter((event) => event.type === 'tool_call_started')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'tool_call_finished')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'approval_requested')).toHaveLength(2);
    } finally {
      await runner.close();
    }
  });

  it('continues verification after a persisted model result without another invocation', async () => {
    const root = await temporaryRoot();
    const invoke = vi.fn(async (request: ModelRequest) => responseFor(request));
    const config = await productConfig(root, 'recover-after-model');
    let runner = productRunner(
      root,
      fakeAdapter(invoke),
      new InterruptingStore({ rootDir: path.join(root, 'store') }, (event) =>
        event.type === 'model_call_finished'
      )
    );
    try {
      const first = await runner.start(config);
      const second = await runner.resume(config.runSpec.runId, first.pendingApprovalId!, 'approve');
      await expect(runner.resume(
        config.runSpec.runId,
        second.pendingApprovalId!,
        'approve'
      )).rejects.toThrow('injected interruption');
    } finally {
      await runner.close();
    }
    runner = productRunner(root, fakeAdapter(invoke));
    try {
      expect((await runner.continue(config.runSpec.runId)).status).toBe('unverified');
      expect(invoke).toHaveBeenCalledTimes(1);
      const events = await eventsFor(root, config.runSpec.runId);
      expect(events.filter((event) => event.type === 'model_call_started')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'model_call_finished')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'verification_finished')).toHaveLength(1);
    } finally {
      await runner.close();
    }
  });

  it('continues a verified projection after interruption without another model invocation', async () => {
    const root = await temporaryRoot();
    const invoke = vi.fn(async (request: ModelRequest) => responseFor(request));
    const config = await productConfig(root, 'recover-before-projection');
    let runner = productRunner(root, fakeAdapter(invoke));
    try {
      await approveAll(runner, config);
    } finally {
      await runner.close();
    }
    const evaluationPath = path.join(root, 'run-roots/runs/recover-before-projection/evaluation.json');
    const evaluation = JSON.parse(await readFile(evaluationPath, 'utf8')) as {
      resultHash: string;
      rubricHash: string;
    };
    const reviewPath = path.join(root, 'recovery-review.json');
    await writeFile(reviewPath, `${JSON.stringify(humanReview(
      config.runSpec.runId,
      evaluation.resultHash,
      evaluation.rubricHash
    ), null, 2)}\n`);
    runner = productRunner(
      root,
      fakeAdapter(invoke),
      new InterruptingStore({ rootDir: path.join(root, 'store') }, (event) =>
        event.type === 'verification_finished' && event.payload.humanReview === true
      )
    );
    try {
      await expect(runner.review(config.runSpec.runId, reviewPath))
        .rejects.toThrow('injected interruption');
    } finally {
      await runner.close();
    }
    runner = productRunner(root, fakeAdapter(invoke));
    try {
      expect((await runner.continue(config.runSpec.runId)).status).toBe('completed');
      expect(invoke).toHaveBeenCalledTimes(1);
      const events = await eventsFor(root, config.runSpec.runId);
      expect(events.filter((event) => event.type === 'artifact_projected')).toHaveLength(1);
    } finally {
      await runner.close();
    }
  });
});

async function approveAll(
  runner: PilotProductRunner,
  config: Awaited<ReturnType<typeof resolvePilotConfig>>
) {
  const first = await runner.start(config);
  expect(first.status).toBe('awaiting_approval');
  const second = await runner.resume(config.runSpec.runId, first.pendingApprovalId!, 'approve');
  expect(second.status).toBe('awaiting_approval');
  expect(second.pendingApprovalId).not.toBe(first.pendingApprovalId);
  return runner.resume(config.runSpec.runId, second.pendingApprovalId!, 'approve');
}

function productRunner(
  root: string,
  adapter: ModelAdapter,
  store: FileRunStore = new FileRunStore({ rootDir: path.join(root, 'store') }),
  modelContract = clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT)
): PilotProductRunner {
  return new PilotProductRunner({
    store,
    adapter,
    modelContract,
    oracleRoot: path.join(exampleRoot, 'oracle'),
    approvalTimeoutMs: 30_000,
    toolTimeoutMs: 5_000,
    approver: 'test-owner',
  });
}

async function productConfig(root: string, runId: string) {
  return resolvePilotConfig({
    companyPath: path.join(exampleRoot, 'company/project-review.json'),
    workspacePath: path.join(exampleRoot, 'workspace-a/workspace.json'),
    runId,
    storageRoot: path.join(root, 'run-roots'),
  });
}

async function eventsFor(root: string, runId: string): Promise<PilotControlEvent[]> {
  const store = new FileRunStore({ rootDir: path.join(root, 'store') });
  try {
    return await store.read(runId);
  } finally {
    await store.close();
  }
}

function humanReview(runId: string, resultHash: string, rubricHash: string) {
  return {
    runId,
    resultHash,
    rubricHash,
    reviewer: 'independent-reviewer',
    reviewedAt: new Date().toISOString(),
    items: [
      { id: 'semantic-correctness', verdict: 'pass', evidenceRefs: ['result.json'] },
      { id: 'obligation-coverage', verdict: 'pass', evidenceRefs: ['evaluation.json'] },
      { id: 'delivery-quality', verdict: 'pass', evidenceRefs: ['result.json'] },
    ],
    decision: 'accept',
  };
}

class InterruptingStore extends FileRunStore {
  private interrupted = false;

  constructor(
    options: ConstructorParameters<typeof FileRunStore>[0],
    private readonly shouldInterrupt: (event: PilotControlEvent) => boolean
  ) {
    super(options);
  }

  override async append(event: PilotControlEvent): Promise<void> {
    await super.append(event);
    if (!this.interrupted && this.shouldInterrupt(event)) {
      this.interrupted = true;
      throw new Error('injected interruption after persisted event');
    }
  }
}

function fakeAdapter(invoke: (request: ModelRequest) => Promise<ModelResponse>): ModelAdapter {
  return {
    name: 'deepseek-flash',
    provider: ModelProvider.DEEPSEEK,
    priority: 1,
    costPerToken: 0,
    maxTokens: 2_048,
    supportsStreaming: false,
    healthCheck: async () => HealthStatus.HEALTHY,
    invoke,
  };
}

function responseFor(request: ModelRequest): ModelResponse {
  const workspaceA = request.prompt.includes('Workspace: workspace-a');
  const content = workspaceA ? {
    workspaceId: 'workspace-a',
    sections: {
      Summary: 'Workspace A delivery review.',
      Findings: 'Prepare a rollback checklist and retain the approval receipt.',
      Sources: 'The checklist uses both supplied Workspace sources.',
    },
    obligations: [
      { id: 'rollback', addressed: true, evidence: 'Prepare the rollback checklist.' },
      { id: 'approval', addressed: true, evidence: 'Retain the approval receipt.' },
    ],
    citations: [
      {
        path: 'context/project.md',
        line: 3,
        quote: 'Deployment requires a rollback checklist.',
        sha256: 'fd79848e61b42ec2a0e7eef3e4e47a6e98f78e2c1cd91682ad8ddea926b165d3',
      },
      {
        path: 'context/requirements.md',
        line: 2,
        quote: 'A release must record an approval receipt.',
        sha256: 'a4196b56adf5f750ccdd495b536016610080519e16fe1f53a7b48bafef2e09fd',
      },
    ],
  } : {
    workspaceId: 'workspace-b',
    sections: {
      Summary: 'Workspace B delivery review.',
      Findings: 'Prepare a data backup and retain the change ticket.',
      Sources: 'The checklist uses both supplied Workspace sources.',
    },
    obligations: [
      { id: 'backup', addressed: true, evidence: 'Prepare the data backup.' },
      { id: 'change-ticket', addressed: true, evidence: 'Retain the change ticket.' },
    ],
    citations: [
      {
        path: 'context/project.md',
        line: 3,
        quote: 'Deployment requires a data backup.',
        sha256: '04039602dcbd996c7ca52cf3c0edb79e3fb83a2e73d43a6ce49b1345f6c31539',
      },
      {
        path: 'context/requirements.md',
        line: 2,
        quote: 'A release must record a change ticket.',
        sha256: '549b62277c883b98cce3d17837945e1ccace97a512f1983c49c77f80bda72d8b',
      },
    ],
  };
  return {
    content: JSON.stringify(content),
    model: 'deepseek-flash',
    latencyMs: 1,
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'cococlaw-product-'));
  temporaryRoots.push(root);
  return root;
}
