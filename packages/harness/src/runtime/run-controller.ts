import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ToolRegistry } from '../../../tools/src/registry.js';
import type { ToolCall, ToolResult } from '../../../tools/src/types.js';
import {
  ToolApprovalManager,
  type PersistedApprovalSession,
} from '../tool-approval.js';
import { FileRunStore } from './file-run-store.js';
import {
  createPilotReadFileHandler,
  pilotReadFileDefinition,
} from './pilot-read-file.js';
import { verifyPilotRead, type PilotOracleCard } from './pilot-oracle.js';
import type { PilotControlEvent, PilotRunState } from './pilot-events.js';

const HASH_PATTERN = /^[a-f0-9]{64}$/;

export type ApprovalDecision = 'approve' | 'reject';

export interface PilotRunSpec {
  runId: string;
  userInput: string;
  context: { sessionId: string };
  tools: { allow: string[]; mode: 'prod' | 'mock' | 'replay' };
  expectations?: {
    mustUseTools?: string[];
    maxToolCalls?: number;
  };
}

export interface PilotRequest {
  spec: PilotRunSpec;
  toolCall: ToolCall;
  projectRoot: string;
  artifactRoot: string;
  expectedContentHash: string;
  maxFileBytes: number;
}

interface FrozenPilotRequest {
  runId: string;
  sessionId: string;
  toolCall: ToolCall;
  projectRoot: string;
  artifactRoot: string;
  expectedContentHash: string;
  maxFileBytes: number;
}

export interface PilotRunControllerOptions {
  store: FileRunStore;
  approvalTimeoutMs: number;
  toolTimeoutMs: number;
  approver: string;
}

export class PilotRunControllerError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'PilotRunControllerError';
  }
}

export class PilotRunController {
  private readonly store: FileRunStore;
  private readonly approvalTimeoutMs: number;
  private readonly toolTimeoutMs: number;
  private readonly approver: string;
  private readonly approvals: ToolApprovalManager;
  private readonly activeApprovalIds = new Set<string>();

  constructor(options: PilotRunControllerOptions) {
    if (!Number.isSafeInteger(options.approvalTimeoutMs) || options.approvalTimeoutMs < 1) {
      throw new PilotRunControllerError('INVALID_APPROVAL_TIMEOUT', 'approvalTimeoutMs must be positive.');
    }
    if (!Number.isSafeInteger(options.toolTimeoutMs) || options.toolTimeoutMs < 1) {
      throw new PilotRunControllerError('INVALID_TOOL_TIMEOUT', 'toolTimeoutMs must be positive.');
    }
    this.store = options.store;
    this.approvalTimeoutMs = options.approvalTimeoutMs;
    this.toolTimeoutMs = options.toolTimeoutMs;
    this.approver = options.approver;
    this.approvals = new ToolApprovalManager({
      timeoutMs: options.approvalTimeoutMs,
      customRules: [{
        id: 'pilot-read-file-approval',
        toolPattern: '^read_file$',
        riskLevel: 'high',
        description: 'Pilot read_file requires explicit approval',
        priority: 1000,
      }],
    });
  }

  async start(request: PilotRequest): Promise<PilotRunState> {
    const frozen = freezeRequest(request);
    const requestHash = hashValue(frozen);
    const existing = await this.store.read(frozen.runId);
    if (existing.length > 0) {
      if (existing[0].input_hash !== requestHash) {
        throw new PilotRunControllerError('RUN_IDENTITY_MISMATCH', 'runId already belongs to another request.');
      }
      return this.store.fold(frozen.runId);
    }
    await this.store.append(event(frozen, requestHash, 'run_created', {
      requestHash,
      request: frozen,
      implementationVersion: 'p0-a-v1',
    }));
    const check = this.approvals.checkTool(frozen.toolCall.name, frozen.toolCall.arguments);
    if (!check.needsApproval || !check.session) {
      throw new PilotRunControllerError('APPROVAL_NOT_CREATED', 'Pilot read_file approval was not created.');
    }
    this.activeApprovalIds.add(check.session.sessionId);
    const snapshot = this.approvals.exportPendingSession(check.session.sessionId);
    if (!snapshot?.expiresAt) {
      throw new PilotRunControllerError('APPROVAL_EXPIRY_MISSING', 'Approval expiry was not captured.');
    }
    await this.store.append(event(frozen, requestHash, 'approval_requested', {
      approvalId: snapshot.sessionId,
      toolCallId: frozen.toolCall.id,
      toolName: frozen.toolCall.name,
      requestHash,
      createdAt: snapshot.createdAt,
      expiresAt: snapshot.expiresAt,
      approvalSnapshot: snapshot,
    }));
    return this.store.fold(frozen.runId);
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
      throw new PilotRunControllerError('APPROVAL_ID_REQUIRED', 'approvalId is required.');
    }
    if (decision !== 'approve' && decision !== 'reject') {
      throw new PilotRunControllerError('INVALID_DECISION', 'decision must be approve or reject.');
    }
    let events = await this.store.read(runId);
    const frozen = frozenRequestFromEvents(events);
    const requestHash = hashValue(frozen);
    if (events[0]?.input_hash !== requestHash) {
      throw new PilotRunControllerError('REQUEST_HASH_MISMATCH', 'Persisted request hash does not match the frozen request.');
    }
    const requested = events.find((item) =>
      item.type === 'approval_requested' && item.payload.approvalId === approvalId
    );
    if (!requested) {
      throw new PilotRunControllerError('APPROVAL_NOT_FOUND', 'approvalId does not belong to this run.');
    }
    if (
      requested.payload.requestHash !== requestHash
      || requested.payload.toolCallId !== frozen.toolCall.id
    ) {
      throw new PilotRunControllerError('APPROVAL_REQUEST_MISMATCH', 'Approval does not match the frozen request.');
    }
    const priorDecision = events.find((item) =>
      item.type === 'approval_decided' && item.payload.approvalId === approvalId
    );
    if (priorDecision) {
      if (priorDecision.payload.decision !== decision) {
        throw new PilotRunControllerError('APPROVAL_ALREADY_DECIDED', 'Approval already has another decision.');
      }
      if (decision === 'reject') {
        return this.store.fold(runId);
      }
    } else {
      const snapshot = requested.payload.approvalSnapshot as PersistedApprovalSession;
      const restored = this.approvals.getSession(approvalId)
        ?? this.approvals.restorePendingSession(snapshot);
      if (restored.status === 'timeout') {
        await this.store.append(event(frozen, requestHash, 'approval_decided', {
          approvalId,
          toolCallId: frozen.toolCall.id,
          requestHash,
          decision: 'timeout',
          decidedAt: Date.now(),
        }));
        await this.store.append(event(frozen, requestHash, 'run_blocked', {
          reason: 'APPROVAL_EXPIRED',
        }));
        throw new PilotRunControllerError('APPROVAL_EXPIRED', 'Approval expired at its original deadline.');
      }
      this.activeApprovalIds.add(approvalId);
      const accepted = decision === 'approve'
        ? this.approvals.approve(approvalId, this.approver)
        : this.approvals.reject(approvalId, this.approver);
      this.activeApprovalIds.delete(approvalId);
      if (!accepted) {
        throw new PilotRunControllerError('APPROVAL_DECISION_FAILED', 'Approval decision was not accepted.');
      }
      await this.store.append(event(frozen, requestHash, 'approval_decided', {
        approvalId,
        toolCallId: frozen.toolCall.id,
        requestHash,
        decision,
        approver: this.approver,
        decidedAt: Date.now(),
      }));
      if (decision === 'reject') {
        return this.store.fold(runId);
      }
      events = await this.store.read(runId);
    }
    return this.executeApproved(frozen, requestHash, events);
  }

  async close(): Promise<void> {
    for (const approvalId of this.activeApprovalIds) {
      this.approvals.suspendPendingSession(approvalId);
    }
    this.activeApprovalIds.clear();
    await this.store.close();
  }

  private async executeApproved(
    frozen: FrozenPilotRequest,
    requestHash: string,
    events: PilotControlEvent[]
  ): Promise<PilotRunState> {
    const started = events.find((item) =>
      item.type === 'tool_call_started' && item.payload.toolCallId === frozen.toolCall.id
    );
    const terminal = events.find((item) =>
      (item.type === 'tool_call_finished' || item.type === 'tool_call_failed')
      && item.payload.toolCallId === frozen.toolCall.id
    );
    if (started && !terminal) {
      if (!events.some((item) => item.type === 'run_blocked')) {
        await this.store.append(event(frozen, requestHash, 'run_blocked', {
          reason: 'TOOL_RESULT_UNKNOWN',
          toolCallId: frozen.toolCall.id,
        }));
      }
      return this.store.fold(frozen.runId);
    }
    if (terminal?.type === 'tool_call_failed') {
      return this.store.fold(frozen.runId);
    }
    if (!terminal) {
      await this.store.append(event(frozen, requestHash, 'tool_call_started', {
        toolCallId: frozen.toolCall.id,
        toolName: frozen.toolCall.name,
        requestHash,
      }));
      const registry = new ToolRegistry({ maxRetries: 0, timeout: this.toolTimeoutMs });
      registry.register(
        pilotReadFileDefinition,
        createPilotReadFileHandler({
          projectRoot: frozen.projectRoot,
          maxFileBytes: frozen.maxFileBytes,
        })
      );
      const result = await registry.execute(frozen.toolCall, {
        sessionId: frozen.sessionId,
        traceId: `pilot-${frozen.runId}`,
        metadata: { runId: frozen.runId },
      });
      await this.store.append(event(
        frozen,
        requestHash,
        result.success ? 'tool_call_finished' : 'tool_call_failed',
        {
          toolCallId: frozen.toolCall.id,
          toolName: frozen.toolCall.name,
          requestHash,
          result,
        }
      ));
      if (!result.success) {
        return this.store.fold(frozen.runId);
      }
    }
    return this.verifyAndProject(frozen, requestHash);
  }

  private async verifyAndProject(
    frozen: FrozenPilotRequest,
    requestHash: string
  ): Promise<PilotRunState> {
    let events = await this.store.read(frozen.runId);
    let verification = events.find((item) => item.type === 'verification_finished');
    let card: PilotOracleCard;
    if (verification) {
      card = verification.payload.card as PilotOracleCard;
    } else {
      try {
        card = verifyPilotRead({
          events,
          requestHash,
          toolCallId: frozen.toolCall.id,
          expectedContentHash: frozen.expectedContentHash,
        });
      } catch (error) {
        card = {
          oracleVersion: 'p0-a-v1',
          verdict: 'unverified',
          assertions: [],
          evidence: {
            toolCallId: frozen.toolCall.id,
            requestHash,
            toolCallCount: 0,
          },
        };
        (card as PilotOracleCard & { error?: string }).error = error instanceof Error
          ? error.message
          : String(error);
      }
      await this.store.append(event(frozen, requestHash, 'verification_finished', {
        verdict: card.verdict,
        card,
      }));
      events = await this.store.read(frozen.runId);
      verification = events.find((item) => item.type === 'verification_finished');
    }
    if (card.verdict !== 'pass') {
      return this.store.fold(frozen.runId);
    }
    if (events.some((item) => item.type === 'artifact_projected')) {
      return this.store.fold(frozen.runId);
    }
    const finished = events.find((item) =>
      item.type === 'tool_call_finished' && item.payload.toolCallId === frozen.toolCall.id
    );
    const result = finished?.payload.result as ToolResult | undefined;
    const data = result?.data as { content?: unknown; path?: unknown } | undefined;
    if (!result || typeof data?.content !== 'string') {
      throw new PilotRunControllerError('RESULT_EVIDENCE_MISSING', 'Tool content is missing.');
    }
    const runArtifactRoot = path.join(frozen.artifactRoot, frozen.runId);
    await mkdir(runArtifactRoot, { recursive: true, mode: 0o700 });
    await chmod(runArtifactRoot, 0o700);
    const resultPath = path.join(runArtifactRoot, 'result.json');
    const cardPath = path.join(runArtifactRoot, 'verification.json');
    const projectedResult = {
      runId: frozen.runId,
      toolCallId: frozen.toolCall.id,
      sourcePath: data.path,
      content: data.content,
      contentHash: result.metadata?.contentHash,
      requestHash,
    };
    const resultContent = `${JSON.stringify(projectedResult, null, 2)}\n`;
    const cardContent = `${JSON.stringify(card, null, 2)}\n`;
    await writeProjection(resultPath, resultContent);
    await writeProjection(cardPath, cardContent);
    await this.store.append(event(frozen, requestHash, 'artifact_projected', {
      resultPath,
      resultHash: createHash('sha256').update(resultContent).digest('hex'),
      verificationPath: cardPath,
      verificationHash: createHash('sha256').update(cardContent).digest('hex'),
    }));
    return this.store.fold(frozen.runId);
  }
}

function freezeRequest(request: PilotRequest): FrozenPilotRequest {
  if (request.toolCall.name !== 'read_file') {
    throw new PilotRunControllerError('TOOL_NOT_ALLOWED', 'P0-A only allows read_file.');
  }
  if (!request.spec.context?.sessionId) {
    throw new PilotRunControllerError('SESSION_ID_REQUIRED', 'Pilot runs require an explicit sessionId.');
  }
  if (!request.spec.tools?.allow.includes('read_file')) {
    throw new PilotRunControllerError('TOOL_NOT_ALLOWED', 'RunSpec must explicitly allow read_file.');
  }
  if (!HASH_PATTERN.test(request.expectedContentHash)) {
    throw new PilotRunControllerError('EXPECTED_HASH_INVALID', 'expectedContentHash must be SHA-256.');
  }
  if (!Number.isSafeInteger(request.maxFileBytes) || request.maxFileBytes < 1) {
    throw new PilotRunControllerError('FILE_LIMIT_INVALID', 'maxFileBytes must be positive.');
  }
  return {
    runId: request.spec.runId,
    sessionId: request.spec.context.sessionId,
    toolCall: JSON.parse(JSON.stringify(request.toolCall)) as ToolCall,
    projectRoot: path.resolve(request.projectRoot),
    artifactRoot: path.resolve(request.artifactRoot),
    expectedContentHash: request.expectedContentHash,
    maxFileBytes: request.maxFileBytes,
  };
}

function frozenRequestFromEvents(events: PilotControlEvent[]): FrozenPilotRequest {
  const created = events.find((item) => item.type === 'run_created');
  if (!created || typeof created.payload.request !== 'object' || created.payload.request === null) {
    throw new PilotRunControllerError('RUN_NOT_FOUND', 'Run does not have a frozen request.');
  }
  return created.payload.request as unknown as FrozenPilotRequest;
}

function event(
  request: FrozenPilotRequest,
  inputHash: string,
  type: PilotControlEvent['type'],
  payload: Record<string, unknown>
): PilotControlEvent {
  return {
    event_id: randomUUID(),
    run_id: request.runId,
    session_id: request.sessionId,
    type,
    ts: new Date().toISOString(),
    input_hash: inputHash,
    payload,
  };
}

export function hashValue(value: unknown): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PilotRunControllerError('INVALID_JSON', 'Non-finite values are not supported.');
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
  throw new PilotRunControllerError('INVALID_JSON', 'Only JSON values are supported.');
}

async function writeProjection(filePath: string, content: string): Promise<void> {
  try {
    const existing = await readFile(filePath, 'utf8');
    if (existing !== content) {
      throw new PilotRunControllerError('PROJECTION_CONFLICT', `Projection differs at ${filePath}.`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const temporary = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  await rename(temporary, filePath);
  await chmod(filePath, 0o600);
}
