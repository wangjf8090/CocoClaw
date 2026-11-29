export type PilotControlEventType =
  | 'run_created'
  | 'approval_requested'
  | 'approval_decided'
  | 'tool_call_started'
  | 'tool_call_finished'
  | 'tool_call_failed'
  | 'verification_finished'
  | 'artifact_projected'
  | 'model_call_started'
  | 'model_call_finished'
  | 'model_call_failed'
  | 'model_call_late_observed'
  | 'run_blocked'
  | 'run_cancelled';

export interface PendingApprovalSummary {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  requestHash: string;
  createdAt: number;
  expiresAt: number;
}

export interface PilotControlEvent {
  event_id: string;
  run_id: string;
  session_id: string;
  type: PilotControlEventType;
  ts: string;
  input_hash: string;
  payload: Record<string, unknown>;
}

export type PilotRunStatus =
  | 'empty'
  | 'created'
  | 'awaiting_approval'
  | 'approved'
  | 'rejected'
  | 'running'
  | 'tool_succeeded'
  | 'failed'
  | 'unverified'
  | 'verified'
  | 'completed'
  | 'blocked';

export interface PilotRunState {
  runId: string;
  sequence: number;
  status: PilotRunStatus;
  inputHash?: string;
  pendingApprovalId?: string;
  pendingApproval?: PendingApprovalSummary;
  lastEvent?: PilotControlEvent;
  blockedReason?: string;
}

export interface PersistedPilotControlEvent {
  schema_version: 1;
  sequence: number;
  previous_hash: string | null;
  event: PilotControlEvent;
  record_hash: string;
}
