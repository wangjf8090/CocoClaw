import type { CodingRunRecord } from './protocol.js';

export interface FeishuCodingProjection {
  recordId: string;
  inputVersion: number;
  inputHash: string;
  runId: string;
  status: '开发中' | '阻塞' | '待审查';
  result: string;
}

export function projectCodingRun(record: CodingRunRecord): FeishuCodingProjection {
  const status = record.status === 'awaiting_review'
    ? '待审查'
    : record.status === 'running' || record.status === 'checking'
      ? '开发中'
      : '阻塞';
  const checks = record.candidate?.checks.map((item) => `${item.id}: exit ${item.exitCode ?? 'unknown'}`).join('；') ?? '未完成';
  const changed = record.candidate?.changedFiles.join('、') || '无已确认改动';
  return {
    recordId: record.task.source.recordId,
    inputVersion: record.task.inputVersion,
    inputHash: record.inputHash,
    runId: record.runId,
    status,
    result: [
      `运行 ${record.runId}｜输入版本 ${record.task.inputVersion}`,
      `状态 ${record.status}｜${record.reason ?? record.phase}`,
      `修改：${changed}`,
      `检查：${checks}`,
      '候选仅在本机隔离区，尚未合入或发布。',
    ].join('\n'),
  };
}

export function projectionMatchesCurrentInput(
  projection: FeishuCodingProjection,
  current: { recordId: string; inputVersion: number; inputHash: string; runId: string }
): boolean {
  return projection.recordId === current.recordId
    && projection.inputVersion === current.inputVersion
    && projection.inputHash === current.inputHash
    && projection.runId === current.runId;
}
