import type { TrustedAgentCommand } from './protocol.js';

export interface CursorAgentCommandOptions {
  executable: string;
  timeoutMs: number;
  model?: string;
}

export function createCursorAgentCommand(options: CursorAgentCommandOptions): TrustedAgentCommand {
  if (!options.executable || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new Error('Cursor executable and a positive timeoutMs are required.');
  }
  return {
    executable: options.executable,
    timeoutMs: options.timeoutMs,
    args: [
      ...(options.model ? ['--model', options.model] : []),
      '--workspace', '{workspace}',
      '--print',
      '--output-format', 'json',
      '--sandbox', 'enabled',
      '--trust', '{prompt}',
    ],
  };
}
