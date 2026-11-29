import { createHash } from 'node:crypto';
import type { ToolResult } from '../../../tools/src/types.js';
import type { PilotControlEvent } from './pilot-events.js';

export type PilotOracleVerdict = 'pass' | 'fail' | 'unverified';

export interface PilotOracleAssertion {
  name: string;
  passed: boolean;
  expected: unknown;
  actual: unknown;
}

export interface PilotOracleCard {
  oracleVersion: 'p0-a-v1';
  verdict: PilotOracleVerdict;
  assertions: PilotOracleAssertion[];
  evidence: {
    approvalId?: string;
    toolCallId: string;
    requestHash: string;
    contentHash?: string;
    toolCallCount: number;
  };
}

export interface PilotOracleInput {
  events: PilotControlEvent[];
  requestHash: string;
  toolCallId: string;
  expectedContentHash: string;
}

export function verifyPilotRead(input: PilotOracleInput): PilotOracleCard {
  const approvalRequest = input.events.find((event) =>
    event.type === 'approval_requested' && event.payload.toolCallId === input.toolCallId
  );
  const approvalDecision = input.events.find((event) =>
    event.type === 'approval_decided' && event.payload.approvalId === approvalRequest?.payload.approvalId
  );
  const starts = input.events.filter((event) =>
    event.type === 'tool_call_started' && event.payload.toolCallId === input.toolCallId
  );
  const finishes = input.events.filter((event) =>
    event.type === 'tool_call_finished' && event.payload.toolCallId === input.toolCallId
  );
  const result = finishes[0]?.payload.result as ToolResult | undefined;
  const data = result?.data as { content?: unknown } | undefined;
  const contentHash = typeof data?.content === 'string'
    ? createHash('sha256').update(data.content, 'utf8').digest('hex')
    : undefined;
  const eventTypes = input.events.map((event) => event.type);
  const orderedTypes: PilotControlEvent['type'][] = [
    'run_created',
    'approval_requested',
    'approval_decided',
    'tool_call_started',
    'tool_call_finished',
  ];
  let lastIndex = -1;
  const ordered = orderedTypes.every((type) => {
    const next = eventTypes.indexOf(type, lastIndex + 1);
    if (next < 0) {
      return false;
    }
    lastIndex = next;
    return true;
  });
  const assertions: PilotOracleAssertion[] = [
    {
      name: 'approval-bound-to-request',
      passed: approvalRequest?.payload.requestHash === input.requestHash
        && approvalDecision?.payload.decision === 'approve'
        && approvalDecision?.payload.requestHash === input.requestHash,
      expected: input.requestHash,
      actual: approvalDecision?.payload.requestHash,
    },
    {
      name: 'single-tool-call',
      passed: starts.length === 1 && finishes.length === 1,
      expected: { starts: 1, finishes: 1 },
      actual: { starts: starts.length, finishes: finishes.length },
    },
    {
      name: 'tool-result-success',
      passed: result?.success === true,
      expected: true,
      actual: result?.success,
    },
    {
      name: 'content-hash',
      passed: contentHash === input.expectedContentHash
        && result?.metadata?.contentHash === input.expectedContentHash,
      expected: input.expectedContentHash,
      actual: { contentHash, receiptHash: result?.metadata?.contentHash },
    },
    {
      name: 'event-order',
      passed: ordered,
      expected: orderedTypes,
      actual: eventTypes,
    },
  ];
  const requiredEvidencePresent = approvalRequest !== undefined
    && approvalDecision !== undefined
    && result !== undefined
    && typeof data?.content === 'string';
  const verdict: PilotOracleVerdict = !requiredEvidencePresent
    ? 'unverified'
    : assertions.every((assertion) => assertion.passed)
      ? 'pass'
      : 'fail';
  return {
    oracleVersion: 'p0-a-v1',
    verdict,
    assertions,
    evidence: {
      approvalId: typeof approvalRequest?.payload.approvalId === 'string'
        ? approvalRequest.payload.approvalId
        : undefined,
      toolCallId: input.toolCallId,
      requestHash: input.requestHash,
      contentHash,
      toolCallCount: starts.length,
    },
  };
}
