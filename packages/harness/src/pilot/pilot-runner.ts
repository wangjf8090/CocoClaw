import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelAdapter, ModelResponse } from '../../../model-router/src/types.js';
import { ToolRegistry } from '../../../tools/src/registry.js';
import type { ToolCall, ToolResult } from '../../../tools/src/types.js';
import {
  ToolApprovalManager,
  type PersistedApprovalSession,
} from '../tool-approval.js';
import { FileRunStore } from '../runtime/file-run-store.js';
import type { PilotControlEvent, PilotRunState } from '../runtime/pilot-events.js';
import {
  createPilotReadFileHandler,
  pilotReadFileDefinition,
} from '../runtime/pilot-read-file.js';
import { hashValue, type ApprovalDecision } from '../runtime/run-controller.js';
import type { ResolvedPilotConfig } from './config.js';
import {
  buildDeepSeekMessagesRequest,
  clonePilotDeepSeekContract,
  type PilotDeepSeekContract,
} from './deepseek-messages-adapter.js';
import {
  ModelCallController,
  type ModelCallOutcome,
} from './model-call-controller.js';
import {
  evaluateProductResult,
  hashJson,
  loadProductOracleSnapshot,
  parseProductContent,
  type ProductEvaluation,
  type ProductOracleSnapshot,
  type ProductRunResult,
} from './product-oracle.js';
import {
  ProjectReviewExecutor,
  type ProjectContextInput,
} from './project-review-executor.js';

interface ProductExecutionContract {
  version: 'p0-b-v2';
  model: PilotDeepSeekContract;
  oracle: ProductOracleSnapshot;
}

interface FrozenProductRun extends ResolvedPilotConfig {
  executionContract: ProductExecutionContract;
  executionHash: string;
}

export interface PilotProductRunnerOptions {
  store: FileRunStore;
  adapter?: ModelAdapter;
  modelContract: PilotDeepSeekContract;
  oracleRoot: string;
  approvalTimeoutMs: number;
  toolTimeoutMs: number;
  approver: string;
}

export class PilotProductRunnerError extends Error {
  constructor(public readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PilotProductRunnerError';
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class PilotProductRunner {
  private readonly store: FileRunStore;
  private readonly adapter?: ModelAdapter;
  private readonly modelContract: PilotDeepSeekContract;
  private readonly oracleRoot: string;
  private readonly toolTimeoutMs: number;
  private readonly approver: string;
  private readonly approvals: ToolApprovalManager;
  private readonly activeApprovalIds = new Set<string>();

  constructor(options: PilotProductRunnerOptions) {
    this.store = options.store;
    this.adapter = options.adapter;
    this.modelContract = clonePilotDeepSeekContract(options.modelContract);
    this.oracleRoot = path.resolve(options.oracleRoot);
    this.toolTimeoutMs = options.toolTimeoutMs;
    this.approver = options.approver;
    this.approvals = new ToolApprovalManager({
      timeoutMs: options.approvalTimeoutMs,
      customRules: [{
        id: 'pilot-product-read-file',
        toolPattern: '^read_file$',
        riskLevel: 'high',
        description: 'Product Pilot context reads require explicit approval',
        priority: 1000,
      }],
    });
  }

  async start(config: ResolvedPilotConfig): Promise<PilotRunState> {
    const existing = await this.store.read(config.runSpec.runId);
    if (existing.length > 0) {
      const frozen = frozenFromEvents(existing);
      this.assertRuntimeContract(frozen);
      if (frozen.configHash !== config.configHash) {
        throw new PilotProductRunnerError('RUN_IDENTITY_MISMATCH', 'runId already belongs to another config.');
      }
      return this.store.fold(config.runSpec.runId);
    }
    const oracle = await loadProductOracleSnapshot({
      oracleRoot: this.oracleRoot,
      workspaceId: config.workspace.id,
      companyRequiredSections: config.company.requiredSections,
    });
    const frozen = freezeConfig(config, {
      version: 'p0-b-v2',
      model: clonePilotDeepSeekContract(this.modelContract),
      oracle,
    });
    await this.store.append(event(frozen, 'run_created', {
      implementationVersion: 'p0-b-v2',
      request: frozen,
      configHash: frozen.configHash,
      executionHash: frozen.executionHash,
    }));
    await this.requestContextApproval(frozen, 0);
    return this.store.fold(frozen.runSpec.runId);
  }

  async status(runId: string): Promise<PilotRunState> {
    return this.store.fold(runId);
  }

  async resume(
    runId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<PilotRunState> {
    if (!approvalId) {
      throw new PilotProductRunnerError('APPROVAL_ID_REQUIRED', 'approvalId is required.');
    }
    if (decision !== 'approve' && decision !== 'reject') {
      throw new PilotProductRunnerError('INVALID_DECISION', 'decision must be approve or reject.');
    }
    const events = await this.store.read(runId);
    const frozen = frozenFromEvents(events);
    this.assertRuntimeContract(frozen);
    const pending = latestPendingApproval(events);
    if (!pending || pending.payload.approvalId !== approvalId) {
      throw new PilotProductRunnerError('APPROVAL_NOT_PENDING', 'approvalId is not the current pending approval.');
    }
    const contextIndex = numberPayload(pending, 'contextIndex');
    const source = frozen.contextFiles[contextIndex];
    if (!source || pending.payload.requestHash !== frozen.executionHash) {
      throw new PilotProductRunnerError('APPROVAL_REQUEST_MISMATCH', 'Approval does not match the frozen context request.');
    }
    const snapshot = pending.payload.approvalSnapshot as PersistedApprovalSession;
    const restored = this.approvals.getSession(approvalId)
      ?? this.approvals.restorePendingSession(snapshot);
    if (restored.status === 'timeout') {
      await this.store.append(event(frozen, 'approval_decided', {
        approvalId,
        toolCallId: pending.payload.toolCallId,
        requestHash: frozen.executionHash,
        decision: 'timeout',
        decidedAt: Date.now(),
      }));
      await this.store.append(event(frozen, 'run_blocked', {
        reason: 'APPROVAL_EXPIRED',
        approvalId,
      }));
      throw new PilotProductRunnerError('APPROVAL_EXPIRED', 'Approval expired at its original deadline.');
    }
    this.activeApprovalIds.add(approvalId);
    const accepted = decision === 'approve'
      ? this.approvals.approve(approvalId, this.approver)
      : this.approvals.reject(approvalId, this.approver);
    this.activeApprovalIds.delete(approvalId);
    if (!accepted) {
      throw new PilotProductRunnerError('APPROVAL_DECISION_FAILED', 'Approval decision was not accepted.');
    }
    await this.store.append(event(frozen, 'approval_decided', {
      approvalId,
      toolCallId: pending.payload.toolCallId,
      requestHash: frozen.executionHash,
      decision,
      approver: this.approver,
      decidedAt: Date.now(),
      contextIndex,
    }));
    if (decision === 'reject') {
      return this.store.fold(runId);
    }
    return this.continue(runId);
  }

  async continue(runId: string): Promise<PilotRunState> {
    let events = await this.store.read(runId);
    const frozen = frozenFromEvents(events);
    this.assertRuntimeContract(frozen);
    if (await this.resumeVerifiedProjection(frozen, events)) {
      return this.store.fold(runId);
    }
    if (events.some((item) => item.type === 'run_blocked')) {
      return this.store.fold(runId);
    }
    if (latestPendingApproval(events)) {
      return this.store.fold(runId);
    }
    for (let contextIndex = 0; contextIndex < frozen.contextFiles.length; contextIndex += 1) {
      const toolCall = contextToolCall(frozen, contextIndex);
      const terminal = events.find((item) =>
        (item.type === 'tool_call_finished' || item.type === 'tool_call_failed')
        && item.payload.toolCallId === toolCall.id
      );
      if (terminal?.type === 'tool_call_failed') {
        return this.store.fold(runId);
      }
      if (terminal?.type === 'tool_call_finished') {
        continue;
      }
      const started = events.some((item) =>
        item.type === 'tool_call_started' && item.payload.toolCallId === toolCall.id
      );
      if (started) {
        await this.store.append(event(frozen, 'run_blocked', {
          reason: 'TOOL_RESULT_UNKNOWN',
          toolCallId: toolCall.id,
        }));
        return this.store.fold(runId);
      }
      const approved = events.some((item) =>
        item.type === 'approval_decided'
        && item.payload.toolCallId === toolCall.id
        && item.payload.decision === 'approve'
      );
      if (approved) {
        await this.executeContext(frozen, contextIndex);
        events = await this.store.read(runId);
        if (events.some((item) =>
          item.type === 'run_blocked' || item.type === 'tool_call_failed'
        )) {
          return this.store.fold(runId);
        }
        continue;
      }
      const rejected = events.some((item) =>
        item.type === 'approval_decided'
        && item.payload.toolCallId === toolCall.id
        && item.payload.decision !== 'approve'
      );
      if (rejected) {
        return this.store.fold(runId);
      }
      await this.requestContextApproval(frozen, contextIndex);
      return this.store.fold(runId);
    }
    await this.executeProduct(frozen);
    return this.store.fold(runId);
  }

  async review(runId: string, recordPath: string): Promise<PilotRunState> {
    const events = await this.store.read(runId);
    const frozen = frozenFromEvents(events);
    this.assertRuntimeContract(frozen);
    const runArtifactRoot = this.productArtifactRoot(frozen);
    const result = JSON.parse(await readFile(path.join(runArtifactRoot, 'result.json'), 'utf8')) as ProductRunResult;
    const record = JSON.parse(await readFile(path.resolve(recordPath), 'utf8')) as unknown;
    const contextInputs = contextInputsFromEvents(frozen, events);
    const evaluation = await evaluateProductResult({
      result,
      contextInputs,
      oracle: frozen.executionContract.oracle,
      humanReview: record,
    });
    if (!evaluation.humanReview) {
      throw new PilotProductRunnerError('HUMAN_REVIEW_INVALID', 'Human review does not bind to this result.');
    }
    await writeImmutableJson(path.join(runArtifactRoot, 'human-review.json'), evaluation.humanReview);
    await writeReplaceJson(path.join(runArtifactRoot, 'evaluation.json'), evaluation);
    await this.store.append(event(frozen, 'verification_finished', {
      verdict: evaluation.verdict,
      resultHash: evaluation.resultHash,
      rubricHash: evaluation.rubricHash,
      humanReview: true,
      resultPath: path.join(runArtifactRoot, 'result.json'),
      evaluationPath: path.join(runArtifactRoot, 'evaluation.json'),
      humanReviewPath: path.join(runArtifactRoot, 'human-review.json'),
    }));
    if (evaluation.verdict === 'pass') {
      await this.projectVerifiedArtifact(frozen, evaluation);
    }
    return this.store.fold(runId);
  }

  async close(): Promise<void> {
    for (const approvalId of this.activeApprovalIds) {
      this.approvals.suspendPendingSession(approvalId);
    }
    this.activeApprovalIds.clear();
    await this.store.close();
  }

  private assertRuntimeContract(frozen: FrozenProductRun): void {
    if (hashValue(frozen.executionContract.model) !== hashValue(this.modelContract)) {
      throw new PilotProductRunnerError(
        'MODEL_CONTRACT_MISMATCH',
        'Runtime model configuration does not match the frozen Run contract.'
      );
    }
    if (this.adapter && this.adapter.name !== frozen.executionContract.model.model) {
      throw new PilotProductRunnerError(
        'MODEL_ADAPTER_MISMATCH',
        'Runtime model adapter does not match the frozen model name.'
      );
    }
  }

  private async requestContextApproval(
    frozen: FrozenProductRun,
    contextIndex: number
  ): Promise<void> {
    const source = frozen.contextFiles[contextIndex];
    const toolCall = contextToolCall(frozen, contextIndex);
    const check = this.approvals.checkTool(toolCall.name, toolCall.arguments);
    if (!source || !check.needsApproval || !check.session) {
      throw new PilotProductRunnerError('APPROVAL_NOT_CREATED', 'Context approval was not created.');
    }
    this.activeApprovalIds.add(check.session.sessionId);
    const snapshot = this.approvals.exportPendingSession(check.session.sessionId);
    if (!snapshot?.expiresAt) {
      throw new PilotProductRunnerError('APPROVAL_EXPIRY_MISSING', 'Approval expiry was not captured.');
    }
    await this.store.append(event(frozen, 'approval_requested', {
      approvalId: snapshot.sessionId,
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      requestHash: frozen.executionHash,
      contextIndex,
      sourcePath: source.logicalPath,
      expectedContentHash: source.contentHash,
      createdAt: snapshot.createdAt,
      expiresAt: snapshot.expiresAt,
      approvalSnapshot: snapshot,
    }));
  }

  private async executeContext(frozen: FrozenProductRun, contextIndex: number): Promise<void> {
    const toolCall = contextToolCall(frozen, contextIndex);
    const events = await this.store.read(frozen.runSpec.runId);
    const terminal = events.find((item) =>
      (item.type === 'tool_call_finished' || item.type === 'tool_call_failed')
      && item.payload.toolCallId === toolCall.id
    );
    if (terminal) {
      return;
    }
    if (events.some((item) =>
      item.type === 'tool_call_started' && item.payload.toolCallId === toolCall.id
    )) {
      await this.store.append(event(frozen, 'run_blocked', {
        reason: 'TOOL_RESULT_UNKNOWN',
        toolCallId: toolCall.id,
      }));
      return;
    }
    await this.store.append(event(frozen, 'tool_call_started', {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      requestHash: frozen.executionHash,
      contextIndex,
    }));
    const registry = new ToolRegistry({ maxRetries: 0, timeout: this.toolTimeoutMs });
    registry.register(
      pilotReadFileDefinition,
      createPilotReadFileHandler({ projectRoot: frozen.workspaceRoot, maxFileBytes: 65_536 })
    );
    let result = await registry.execute(toolCall, {
      sessionId: frozen.runSpec.context.sessionId,
      traceId: `pilot-${frozen.runSpec.runId}`,
      metadata: { runId: frozen.runSpec.runId, contextIndex },
    });
    if (result.success && result.metadata?.contentHash !== frozen.contextFiles[contextIndex].contentHash) {
      result = {
        success: false,
        error: 'Context content does not match the frozen Workspace hash.',
        metadata: {
          code: 'CONTEXT_HASH_MISMATCH',
          actualContentHash: result.metadata?.contentHash,
          expectedContentHash: frozen.contextFiles[contextIndex].contentHash,
        },
      };
    }
    await this.store.append(event(
      frozen,
      result.success ? 'tool_call_finished' : 'tool_call_failed',
      {
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        requestHash: frozen.executionHash,
        contextIndex,
        result,
      }
    ));
  }

  private async executeProduct(frozen: FrozenProductRun): Promise<void> {
    let events = await this.store.read(frozen.runSpec.runId);
    if (events.some((item) => item.type === 'verification_finished')) {
      return;
    }
    const contextInputs = contextInputsFromEvents(frozen, events);
    if (contextInputs.length !== frozen.contextFiles.length) {
      throw new PilotProductRunnerError('CONTEXT_EVIDENCE_MISSING', 'Every context file must finish before model execution.');
    }
    const executor = new ProjectReviewExecutor();
    const modelInput = await executor.buildRequest(
      frozen,
      contextInputs,
      frozen.executionContract.model
    );
    const requestSnapshot = buildDeepSeekMessagesRequest(
      modelInput.request,
      frozen.executionContract.model
    );
    const requestSnapshotHash = hashValue(requestSnapshot);
    const modelController = new ModelCallController({
      store: this.store,
      adapter: this.adapter,
      modelTimeoutMs: frozen.executionContract.model.timeoutMs,
      maxInputBytes: frozen.executionContract.model.maxInputBytes,
      maxOutputTokens: frozen.executionContract.model.maxOutputTokens,
    });
    const outcome = await modelController.invoke({
      runId: frozen.runSpec.runId,
      sessionId: frozen.runSpec.context.sessionId,
      inputHash: frozen.executionHash,
      modelCallId: `model-${frozen.runSpec.runId}`,
      requestSnapshotHash,
    }, modelInput.request);
    if (outcome.status !== 'succeeded' || !outcome.response) {
      if (outcome.status === 'failed') {
        await this.projectUnverifiedFailure(frozen, outcome);
      }
      return;
    }
    let result: ProductRunResult;
    let evaluation: ProductEvaluation;
    try {
      result = productResult(frozen, modelInput.requestHash, outcome.response);
      evaluation = await evaluateProductResult({
        result,
        contextInputs,
        oracle: frozen.executionContract.oracle,
      });
    } catch (error) {
      await this.projectUnverifiedModelOutput(
        frozen,
        modelInput.requestHash,
        outcome.response,
        error
      );
      return;
    }
    const runArtifactRoot = this.productArtifactRoot(frozen);
    await mkdir(runArtifactRoot, { recursive: true, mode: 0o700 });
    await chmod(runArtifactRoot, 0o700);
    await writeImmutableJson(path.join(runArtifactRoot, 'result.json'), result);
    await writeImmutableJson(path.join(runArtifactRoot, 'evaluation.json'), evaluation);
    await this.store.append(event(frozen, 'verification_finished', {
      verdict: evaluation.verdict,
      resultHash: evaluation.resultHash,
      rubricHash: evaluation.rubricHash,
      humanReview: false,
      resultPath: path.join(runArtifactRoot, 'result.json'),
      evaluationPath: path.join(runArtifactRoot, 'evaluation.json'),
    }));
    events = await this.store.read(frozen.runSpec.runId);
    if (events.filter((item) => item.type === 'model_call_started').length !== 1) {
      throw new PilotProductRunnerError('MODEL_CALL_COUNT_INVALID', 'Product Run must contain exactly one model call.');
    }
  }

  private async projectUnverifiedFailure(
    frozen: FrozenProductRun,
    outcome: ModelCallOutcome
  ): Promise<void> {
    const runArtifactRoot = this.productArtifactRoot(frozen);
    await mkdir(runArtifactRoot, { recursive: true, mode: 0o700 });
    const evaluation: ProductEvaluation = {
      oracleVersion: 'p0-b-v2',
      runId: frozen.runSpec.runId,
      resultHash: '0'.repeat(64),
      rubricHash: frozen.executionContract.oracle.rubricHash,
      verdict: 'unverified',
      assertions: [{
        id: 'model-result',
        pass: false,
        detail: outcome.reason ?? 'Model result is unavailable.',
      }],
    };
    await writeImmutableJson(path.join(runArtifactRoot, 'evaluation.json'), evaluation);
    await this.store.append(event(frozen, 'verification_finished', {
      verdict: 'unverified',
      reason: outcome.reason ?? 'MODEL_RESULT_UNAVAILABLE',
      humanReview: false,
    }));
  }

  private async projectUnverifiedModelOutput(
    frozen: FrozenProductRun,
    modelRequestHash: string,
    response: ModelResponse,
    error: unknown
  ): Promise<void> {
    const runArtifactRoot = this.productArtifactRoot(frozen);
    await mkdir(runArtifactRoot, { recursive: true, mode: 0o700 });
    const rawResult = {
      runId: frozen.runSpec.runId,
      companyId: frozen.company.id,
      workspaceId: frozen.workspace.id,
      configHash: frozen.configHash,
      executionHash: frozen.executionHash,
      modelRequestHash,
      modelResponseHash: hashJson(response),
      model: response.model,
      usage: response.usage,
      rawContent: response.content,
    };
    const evaluation: ProductEvaluation = {
      oracleVersion: 'p0-b-v2',
      runId: frozen.runSpec.runId,
      resultHash: hashJson(rawResult),
      rubricHash: frozen.executionContract.oracle.rubricHash,
      verdict: 'unverified',
      assertions: [{
        id: 'model-output-or-oracle',
        pass: false,
        detail: error instanceof Error ? error.message : String(error),
      }],
    };
    await writeImmutableJson(path.join(runArtifactRoot, 'result.json'), rawResult);
    await writeImmutableJson(path.join(runArtifactRoot, 'evaluation.json'), evaluation);
    await this.store.append(event(frozen, 'verification_finished', {
      verdict: 'unverified',
      reason: 'MODEL_OUTPUT_OR_ORACLE_INVALID',
      resultHash: evaluation.resultHash,
      humanReview: false,
    }));
  }

  private productArtifactRoot(frozen: FrozenProductRun): string {
    return frozen.runRoot;
  }

  private async resumeVerifiedProjection(
    frozen: FrozenProductRun,
    events: PilotControlEvent[]
  ): Promise<boolean> {
    if (events.some((item) => item.type === 'artifact_projected')) {
      return true;
    }
    const verified = [...events].reverse().find((item) =>
      item.type === 'verification_finished'
      && item.payload.verdict === 'pass'
      && item.payload.humanReview === true
    );
    if (!verified) {
      return false;
    }
    const evaluation = JSON.parse(await readFile(
      path.join(this.productArtifactRoot(frozen), 'evaluation.json'),
      'utf8'
    )) as ProductEvaluation;
    await this.projectVerifiedArtifact(frozen, evaluation);
    return true;
  }

  private async projectVerifiedArtifact(
    frozen: FrozenProductRun,
    evaluation: ProductEvaluation
  ): Promise<void> {
    const events = await this.store.read(frozen.runSpec.runId);
    if (events.some((item) => item.type === 'artifact_projected')) {
      return;
    }
    const runArtifactRoot = this.productArtifactRoot(frozen);
    const result = JSON.parse(await readFile(
      path.join(runArtifactRoot, 'result.json'),
      'utf8'
    )) as ProductRunResult;
    const humanReview = JSON.parse(await readFile(
      path.join(runArtifactRoot, 'human-review.json'),
      'utf8'
    )) as unknown;
    if (
      evaluation.verdict !== 'pass'
      || !evaluation.humanReview
      || evaluation.rubricHash !== frozen.executionContract.oracle.rubricHash
      || evaluation.resultHash !== hashJson(result)
      || JSON.stringify(evaluation.humanReview) !== JSON.stringify(humanReview)
    ) {
      throw new PilotProductRunnerError(
        'VERIFIED_PROJECTION_INVALID',
        'Verified projection artifacts do not match the frozen evaluation contract.'
      );
    }
    await this.store.append(event(frozen, 'artifact_projected', {
      resultPath: path.join(runArtifactRoot, 'result.json'),
      evaluationPath: path.join(runArtifactRoot, 'evaluation.json'),
      humanReviewPath: path.join(runArtifactRoot, 'human-review.json'),
      resultHash: evaluation.resultHash,
    }));
  }
}

function freezeConfig(
  config: ResolvedPilotConfig,
  executionContract: ProductExecutionContract
): FrozenProductRun {
  const clonedConfig = JSON.parse(JSON.stringify(config)) as ResolvedPilotConfig;
  const clonedContract = JSON.parse(JSON.stringify(executionContract)) as ProductExecutionContract;
  return {
    ...clonedConfig,
    executionContract: clonedContract,
    executionHash: hashValue({
      configHash: clonedConfig.configHash,
      executionContract: clonedContract,
    }),
  };
}

function frozenFromEvents(events: PilotControlEvent[]): FrozenProductRun {
  const created = events.find((item) => item.type === 'run_created');
  if (created?.payload.implementationVersion === 'p0-b-v1') {
    throw new PilotProductRunnerError(
      'PRODUCT_RUN_VERSION_UNSUPPORTED',
      'p0-b-v1 Runs do not contain a frozen model and oracle contract.'
    );
  }
  if (
    !created
    || created.payload.implementationVersion !== 'p0-b-v2'
    || typeof created.payload.request !== 'object'
    || created.payload.request === null
  ) {
    throw new PilotProductRunnerError('PRODUCT_RUN_NOT_FOUND', 'Run is not a P0-B product Run.');
  }
  const frozen = created.payload.request as unknown as FrozenProductRun;
  const executionHash = hashValue({
    configHash: frozen.configHash,
    executionContract: frozen.executionContract,
  });
  if (frozen.executionHash !== executionHash || created.input_hash !== executionHash) {
    throw new PilotProductRunnerError(
      'RUN_CONTRACT_HASH_MISMATCH',
      'Persisted product Run contract does not match its execution hash.'
    );
  }
  return frozen;
}

function latestPendingApproval(events: PilotControlEvent[]): PilotControlEvent | undefined {
  const decided = new Set(events
    .filter((item) => item.type === 'approval_decided')
    .map((item) => item.payload.approvalId));
  return [...events].reverse().find((item) =>
    item.type === 'approval_requested' && !decided.has(item.payload.approvalId)
  );
}

function contextToolCall(frozen: FrozenProductRun, contextIndex: number): ToolCall {
  const source = frozen.contextFiles[contextIndex];
  return {
    id: `read-${frozen.runSpec.runId}-${contextIndex + 1}`,
    name: 'read_file',
    arguments: { path: source.logicalPath, encoding: 'utf-8' },
  };
}

function contextInputsFromEvents(
  frozen: FrozenProductRun,
  events: PilotControlEvent[]
): ProjectContextInput[] {
  return frozen.contextFiles.map((source, contextIndex) => {
    const toolCall = contextToolCall(frozen, contextIndex);
    const finished = events.find((item) =>
      item.type === 'tool_call_finished' && item.payload.toolCallId === toolCall.id
    );
    const result = finished?.payload.result as ToolResult | undefined;
    const data = result?.data as { content?: unknown } | undefined;
    if (!result?.success || typeof data?.content !== 'string') {
      return undefined;
    }
    return {
      logicalPath: source.logicalPath,
      contentHash: source.contentHash,
      content: data.content,
    };
  }).filter((value): value is ProjectContextInput => value !== undefined);
}

function productResult(
  frozen: FrozenProductRun,
  modelRequestHash: string,
  response: ModelResponse
): ProductRunResult {
  if (response.model !== frozen.executionContract.model.model) {
    throw new PilotProductRunnerError(
      'MODEL_RESPONSE_MISMATCH',
      'Model response does not match the frozen model contract.'
    );
  }
  const content = parseProductContent(response.content);
  return {
    runId: frozen.runSpec.runId,
    companyId: frozen.company.id,
    workspaceId: frozen.workspace.id,
    configHash: frozen.configHash,
    executionHash: frozen.executionHash,
    modelRequestHash,
    modelResponseHash: hashJson(response),
    model: response.model,
    usage: response.usage,
    content,
  };
}

function event(
  frozen: FrozenProductRun,
  type: PilotControlEvent['type'],
  payload: Record<string, unknown>
): PilotControlEvent {
  return {
    event_id: randomUUID(),
    run_id: frozen.runSpec.runId,
    session_id: frozen.runSpec.context.sessionId,
    type,
    ts: new Date().toISOString(),
    input_hash: frozen.executionHash,
    payload,
  };
}

function numberPayload(eventValue: PilotControlEvent, key: string): number {
  const value = eventValue.payload[key];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new PilotProductRunnerError('EVENT_INVALID', `${eventValue.type} requires ${key}.`);
  }
  return value as number;
}

async function writeImmutableJson(filePath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  try {
    const existing = await readFile(filePath, 'utf8');
    if (existing !== content) {
      throw new PilotProductRunnerError('PROJECTION_CONFLICT', `Projection differs at ${filePath}.`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  await writeAtomic(filePath, content);
}

async function writeReplaceJson(filePath: string, value: unknown): Promise<void> {
  await writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await rename(temporary, filePath);
  await chmod(filePath, 0o600);
}
