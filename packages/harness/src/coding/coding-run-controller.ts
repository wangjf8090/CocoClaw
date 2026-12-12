import { mkdir } from 'node:fs/promises';
import { FileCodingRunStore } from './file-coding-run-store.js';
import { LocalCodingExecutor, type CodingExecutionHooks } from './local-coding-executor.js';
import {
  freezeCodingTask,
  trustedProfileHash,
  type CodingRunRecord,
  type CodingTaskInput,
  type CommandEvidence,
  type TrustedCodingProfile,
} from './protocol.js';

export type CodingApprovalDecision = 'approve' | 'reject';

export class CodingRunControllerError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'CodingRunControllerError';
  }
}

export class CodingRunController {
  constructor(
    private readonly store: FileCodingRunStore,
    private readonly executor = new LocalCodingExecutor()
  ) {}

  async start(input: CodingTaskInput, profile: TrustedCodingProfile): Promise<CodingRunRecord> {
    const task = freezeCodingTask(input, profile);
    const profileHash = trustedProfileHash(profile);
    const created = await this.store.createOrGet(task, profileHash);
    if (!created.created) return this.status(created.record.runId);
    if (created.record.status === 'awaiting_approval') return created.record;
    return this.execute(created.record.runId, profile);
  }

  async status(runId: string): Promise<CodingRunRecord> {
    const record = await this.store.get(runId);
    if ((record.status === 'running' || record.status === 'checking')
      && (!record.activeControllerPid || !isProcessAlive(record.activeControllerPid))) {
      return this.store.update(runId, (current) => ({
        ...current,
        status: 'unknown',
        phase: 'external_result_unknown',
        reason: 'CONTROLLER_EXITED_WITHOUT_TERMINAL_RESULT',
        activeControllerPid: undefined,
        activeChildPid: undefined,
      }));
    }
    return record;
  }

  async resume(
    runId: string,
    decision: CodingApprovalDecision,
    profile: TrustedCodingProfile
  ): Promise<CodingRunRecord> {
    const record = await this.status(runId);
    if (record.profileHash !== trustedProfileHash(profile)) {
      throw new CodingRunControllerError('PROFILE_CHANGED', 'Run cannot resume with a different trusted profile.');
    }
    if (record.status !== 'awaiting_approval') {
      if (record.status === 'awaiting_review' || record.status === 'cancelled' || record.status === 'blocked' || record.status === 'unknown') {
        return record;
      }
      throw new CodingRunControllerError('NOT_AWAITING_APPROVAL', 'Run is not waiting for approval.');
    }
    if (decision === 'reject') {
      return this.store.update(runId, (current) => ({
        ...current,
        status: 'cancelled',
        phase: 'approval_rejected',
        reason: 'APPROVAL_REJECTED',
      }));
    }
    if (decision !== 'approve') {
      throw new CodingRunControllerError('INVALID_DECISION', 'Decision must be approve or reject.');
    }
    await this.store.update(runId, (current) => ({
      ...current,
      status: 'running',
      phase: 'approval_granted',
      reason: undefined,
    }));
    return this.execute(runId, profile);
  }

  async cancel(runId: string, reason = 'CANCELLED_BY_USER'): Promise<CodingRunRecord> {
    const record = await this.store.get(runId);
    if (record.status === 'awaiting_review' || record.status === 'failed' || record.status === 'blocked'
      || record.status === 'cancelled' || record.status === 'unknown') {
      return record;
    }
    const cancelled = await this.store.update(runId, (current) => ({
      ...current,
      status: 'cancelled',
      phase: 'cancelled',
      reason,
    }));
    if (record.activeChildPid) {
      try { process.kill(-record.activeChildPid, 'SIGTERM'); } catch { /* already exited */ }
    }
    return cancelled;
  }

  private async execute(runId: string, profile: TrustedCodingProfile): Promise<CodingRunRecord> {
    const initial = await this.store.get(runId);
    if (initial.profileHash !== trustedProfileHash(profile)) {
      throw new CodingRunControllerError('PROFILE_CHANGED', 'Run profile changed before execution.');
    }
    if (!['created', 'approval_granted'].includes(initial.phase)) return this.status(runId);
    await mkdir(this.store.runDirectory(runId), { recursive: true, mode: 0o700 });
    await this.store.update(runId, (current) => ({
      ...current,
      status: 'running',
      phase: 'executor_started',
      activeControllerPid: process.pid,
    }));
    const hooks: CodingExecutionHooks = {
      beforeExternal: async (kind, childPid, detail) => {
        await this.store.update(runId, (current) => {
          if (current.status === 'cancelled') return current;
          return {
            ...current,
            status: kind === 'check' ? 'checking' : 'running',
            phase: `${kind}_started:${detail}`,
            activeControllerPid: process.pid,
            activeChildPid: childPid,
          };
        });
      },
      afterExternal: async (kind, evidence) => {
        await this.store.update(runId, (current) => ({
          ...current,
          phase: current.status === 'cancelled' ? current.phase : `${kind}_finished:${evidence.id}`,
          activeChildPid: undefined,
        }));
      },
      isCancelled: async () => (await this.store.get(runId)).status === 'cancelled',
    };
    try {
      const outcome = await this.executor.execute(initial.task, profile, this.store.runDirectory(runId), hooks);
      return this.store.update(runId, (current) => {
        if (current.status === 'cancelled') {
          return { ...current, activeControllerPid: undefined, activeChildPid: undefined };
        }
        return {
          ...current,
          status: outcome.status,
          phase: `terminal:${outcome.status}`,
          reason: outcome.reason,
          candidate: outcome.candidate,
          activeControllerPid: undefined,
          activeChildPid: undefined,
        };
      });
    } catch (error) {
      return this.store.update(runId, (current) => {
        if (current.status === 'cancelled') return { ...current, activeControllerPid: undefined, activeChildPid: undefined };
        return {
          ...current,
          status: 'failed',
          phase: 'terminal:failed',
          reason: `EXECUTOR_ERROR:${error instanceof Error ? error.message : String(error)}`,
          activeControllerPid: undefined,
          activeChildPid: undefined,
        };
      });
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
