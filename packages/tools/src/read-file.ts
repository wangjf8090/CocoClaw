import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import type { ToolDefinition, ToolResult } from './types.js';

export const readFileDefinition: ToolDefinition = {
  name: 'read_file',
  description: '读取文件内容',
  category: 'file',
  parameters: z.object({
    path: z.string().describe('文件路径'),
    encoding: z.string().optional().default('utf-8').describe('文件编码'),
  }),
};

export async function readFileHandler(params: {
  path: string;
  encoding?: string;
}): Promise<ToolResult> {
  try {
    const normalizedPath = path.normalize(params.path);
    if (normalizedPath.includes('..')) {
      return {
        success: false,
        error: 'Access denied: Parent directory traversal not allowed',
      };
    }

    const encoding = (params.encoding || 'utf-8') as BufferEncoding;
    const content = await fs.readFile(normalizedPath, encoding);
    return {
      success: true,
      data: {
        content,
        path: normalizedPath,
        size: Buffer.byteLength(content, encoding),
      },
    };
  } catch (error) {
    return {
      success: false,
      error: (error as Error).message,
    };
  }
}
