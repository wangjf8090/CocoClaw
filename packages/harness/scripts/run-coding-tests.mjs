import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const harnessRoot = path.resolve(scriptDir, '..');
const repositoryRoot = path.resolve(harnessRoot, '../..');
const vitestEntry = path.join(harnessRoot, 'node_modules/vitest/vitest.mjs');
const files = [
  'packages/harness/src/coding/protocol.test.ts',
  'packages/harness/src/coding/coding-run-controller.test.ts',
  'packages/harness/src/coding/coding-cli.integration.test.ts',
];
const result = spawnSync(process.execPath, [
  vitestEntry, 'run', '--root', repositoryRoot,
  '--config', path.join(harnessRoot, 'vitest.coding.config.mjs'),
  ...files,
], { cwd: repositoryRoot, stdio: 'inherit', env: process.env });
process.exit(result.status ?? 1);
