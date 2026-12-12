#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CodingRunController } from './coding-run-controller.js';
import { FileCodingRunStore } from './file-coding-run-store.js';
import { projectCodingRun } from './feishu-projection.js';
import type { CodingTaskInput, TrustedCodingProfile } from './protocol.js';

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const [command, ...args] = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
  const root = path.resolve(process.env.COCOCLAW_CODING_ROOT ?? '.cococlaw-local');
  const controller = new CodingRunController(new FileCodingRunStore(root));
  let result: unknown;
  if (command === 'start') {
    const task = await jsonFile<CodingTaskInput>(required(args, '--task'));
    const profile = await jsonFile<TrustedCodingProfile>(required(args, '--profile'));
    result = await controller.start(task, profile);
  } else if (command === 'status') {
    result = await controller.status(required(args, '--run-id'));
  } else if (command === 'resume') {
    const profile = await jsonFile<TrustedCodingProfile>(required(args, '--profile'));
    const decision = required(args, '--decision');
    if (decision !== 'approve' && decision !== 'reject') throw new Error('--decision must be approve or reject');
    result = await controller.resume(required(args, '--run-id'), decision, profile);
  } else if (command === 'cancel') {
    result = await controller.cancel(required(args, '--run-id'), optional(args, '--reason') ?? 'CANCELLED_BY_USER');
  } else if (command === 'project') {
    result = projectCodingRun(await controller.status(required(args, '--run-id')));
  } else {
    throw new Error('Usage: coding:local start|status|resume|cancel|project [options]');
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function required(args: string[], name: string): string {
  const value = optional(args, name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optional(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function jsonFile<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(path.resolve(file), 'utf8')) as T;
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
