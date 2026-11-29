import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../event-bus.js';
import type { CaseDefinition, RunResult } from '../types.js';
import { CaseRunner, createPilotCaseRunner } from './case-runner.js';

function caseDefinition(runId: string): CaseDefinition {
  return {
    caseId: `case-${runId}`,
    name: 'P0 executor case',
    description: 'fixture',
    category: 'reliability',
    spec: { runId, userInput: 'fixture' },
    enabled: true,
    tags: ['p0'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

describe('CaseRunner P0 executor injection', () => {
  it('keeps the existing simulated path when no executor is provided', async () => {
    const runner = new CaseRunner(new EventBus());
    runner.registerCase(caseDefinition('simulated-run'));

    const result = await runner.runCase('case-simulated-run');

    expect(result.runId).toBe('simulated-run');
    expect(result.findings).not.toContain('Execution error: Pilot executor missing');
  });

  it('uses the explicitly injected executor', async () => {
    const execution: RunResult = {
      runId: 'real-run',
      status: 'success',
      finalAnswer: 'real result',
      metrics: { latencyMs: 1, toolCalls: 1, toolErrors: 0 },
      traceRef: 'trace-real-run',
    };
    const executor = vi.fn(async () => execution);
    const runner = createPilotCaseRunner(new EventBus(), executor);
    runner.registerCase(caseDefinition('real-run'));

    const result = await runner.runCase('case-real-run');

    expect(executor).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledWith(expect.objectContaining({ runId: 'real-run' }));
    expect(result.runId).toBe('real-run');
  });

  it('refuses a pilot factory without an executor', () => {
    expect(() => createPilotCaseRunner(new EventBus(), undefined as never))
      .toThrow('requires an explicit RunExecutor');
  });

  it('emits run_failed when an injected executor returns a non-success result', async () => {
    const eventBus = new EventBus();
    const runner = createPilotCaseRunner(eventBus, async () => ({
      runId: 'failed-run',
      status: 'blocked',
      error: { code: 'UNKNOWN', message: 'result unknown', stage: 'tool' },
      metrics: { latencyMs: 1, toolCalls: 1, toolErrors: 0 },
      traceRef: 'trace-failed-run',
    }));
    runner.registerCase(caseDefinition('failed-run'));

    await runner.runCase('case-failed-run');

    expect(eventBus.getEventsByRunId('failed-run').map((event) => event.type))
      .toContain('run_failed');
  });
});
