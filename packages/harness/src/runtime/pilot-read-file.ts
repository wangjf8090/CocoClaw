import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readFileDefinition, readFileHandler } from '../../../tools/src/read-file.js';
import type { ToolHandler, ToolResult } from '../../../tools/src/types.js';

export const PILOT_MAX_FILE_BYTES = 65_536;
export const pilotReadFileDefinition = readFileDefinition;

export interface PilotReadFileOptions {
  projectRoot: string;
  maxFileBytes: number;
}

export function createPilotReadFileHandler(options: PilotReadFileOptions): ToolHandler {
  if (!Number.isSafeInteger(options.maxFileBytes) || options.maxFileBytes < 1) {
    throw new Error('maxFileBytes must be a positive safe integer');
  }
  return async (unknownParams: unknown): Promise<ToolResult> => {
    try {
      const params = parseReadFileParams(unknownParams);
      const configuredRoot = path.resolve(options.projectRoot);
      const root = await realpath(configuredRoot);
      const candidate = path.resolve(configuredRoot, params.path);
      const relative = path.relative(configuredRoot, candidate);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return failure('FILE_OUTSIDE_PROJECT', 'File is outside projectRoot');
      }
      const candidateInfo = await lstat(candidate);
      if (candidateInfo.isSymbolicLink()) {
        return failure('SYMLINK_NOT_ALLOWED', 'Symbolic links are not allowed');
      }
      const target = await realpath(candidate);
      const expectedTarget = path.resolve(root, relative);
      if (target !== expectedTarget) {
        return failure('SYMLINK_NOT_ALLOWED', 'Resolved file path differs from the approved path');
      }
      const before = await stat(target);
      if (!before.isFile()) {
        return failure('NOT_REGULAR_FILE', 'Only regular files are allowed');
      }
      if (before.size > options.maxFileBytes) {
        return failure('FILE_TOO_LARGE', `File exceeds ${options.maxFileBytes} bytes`);
      }
      const bytes = await readFile(target);
      if (bytes.byteLength !== before.size || bytes.byteLength > options.maxFileBytes) {
        return failure('FILE_CHANGED', 'File changed during validation');
      }
      let expectedContent: string;
      try {
        expectedContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        return failure('INVALID_UTF8', 'File is not valid UTF-8');
      }
      const result = await readFileHandler({ path: target, encoding: 'utf-8' });
      const after = await stat(target);
      if (
        before.dev !== after.dev
        || before.ino !== after.ino
        || before.size !== after.size
        || before.mtimeMs !== after.mtimeMs
      ) {
        return failure('FILE_CHANGED', 'File changed during execution');
      }
      const data = result.data as { content?: unknown; path?: unknown; size?: unknown } | undefined;
      if (!result.success || typeof data?.content !== 'string' || data.content !== expectedContent) {
        return result.success
          ? failure('CONTENT_MISMATCH', 'Tool output differs from the validated file')
          : result;
      }
      return {
        ...result,
        metadata: {
          ...(result.metadata ?? {}),
          contentHash: createHash('sha256').update(bytes).digest('hex'),
          realPath: target,
          rawSize: bytes.byteLength,
        },
      };
    } catch (error) {
      return failure('READ_VALIDATION_FAILED', error instanceof Error ? error.message : String(error));
    }
  };
}

function parseReadFileParams(value: unknown): { path: string } {
  if (
    typeof value !== 'object'
    || value === null
    || typeof (value as { path?: unknown }).path !== 'string'
    || (value as { path: string }).path.length === 0
  ) {
    throw new Error('read_file requires a non-empty path');
  }
  const encoding = (value as { encoding?: unknown }).encoding;
  if (encoding !== undefined && encoding !== 'utf-8' && encoding !== 'utf8') {
    throw new Error('Pilot read_file only accepts UTF-8');
  }
  return { path: (value as { path: string }).path };
}

function failure(code: string, error: string): ToolResult {
  return { success: false, error, metadata: { code } };
}
