import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const harnessRoot = path.resolve(scriptDir, '..');
const repositoryRoot = path.resolve(harnessRoot, '../..');
const vitestEntry = path.join(harnessRoot, 'node_modules/vitest/vitest.mjs');
const vitestConfig = path.join(harnessRoot, 'vitest.p0.config.mjs');

const manifests = {
  preflight: [
    'packages/harness/src/tool-approval.test.ts',
    'packages/model-router/src/adapters/kimi-k3.test.ts',
  ],
  a: [
    'packages/harness/src/event-bus.p0.test.ts',
    'packages/harness/src/tool-approval.test.ts',
    'packages/tools/src/registry.p0.test.ts',
    'packages/harness/src/runtime/file-run-store.test.ts',
    'packages/harness/src/runtime/run-controller.test.ts',
    'packages/harness/src/runtime/pilot-a.integration.test.ts',
    'packages/harness/src/test-harness/case-runner.p0.test.ts',
  ],
  b: [
    'packages/harness/src/pilot/config.test.ts',
    'packages/harness/src/pilot/model-call-controller.test.ts',
    'packages/harness/src/pilot/product-oracle.test.ts',
    'packages/harness/src/pilot/pilot-product.test.ts',
    'packages/harness/src/pilot/deepseek-messages-adapter.test.ts',
  ],
};

const group = process.argv[2];
const collectOnly = process.argv.includes('--collect-only');
const expected = manifests[group];

if (!expected) {
  process.stderr.write(`Unknown P0 test group: ${group ?? '<missing>'}\n`);
  process.exit(2);
}

const commonArgs = [
  '--root',
  repositoryRoot,
  '--config',
  vitestConfig,
  ...expected,
];

const collection = spawnSync(
  process.execPath,
  [vitestEntry, 'list', '--filesOnly', ...commonArgs],
  {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    },
  }
);

if (collection.status !== 0) {
  process.stdout.write(collection.stdout ?? '');
  process.stderr.write(collection.stderr ?? '');
  process.exit(collection.status ?? 1);
}

const stripAnsi = (value) => value.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
const toRepositoryPath = (value) => {
  const clean = stripAnsi(value.trim());
  const absolute = path.isAbsolute(clean)
    ? clean
    : path.resolve(repositoryRoot, clean);
  return path.relative(repositoryRoot, absolute).split(path.sep).join('/');
};

const actual = [...new Set(
  collection.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(toRepositoryPath)
    .filter(Boolean)
)].sort();
const wanted = [...new Set(expected)].sort();
const exactMatch = actual.length === wanted.length
  && actual.every((file, index) => file === wanted[index]);

process.stdout.write(
  `${JSON.stringify({ group, expectedCount: wanted.length, actualCount: actual.length, expected: wanted, actual }, null, 2)}\n`
);

if (!exactMatch) {
  process.stderr.write(`P0 test collection mismatch for group ${group}\n`);
  process.exit(1);
}

if (collectOnly) {
  process.exit(0);
}

const run = spawnSync(
  process.execPath,
  [vitestEntry, 'run', ...commonArgs],
  {
    cwd: repositoryRoot,
    stdio: 'inherit',
    env: process.env,
  }
);

process.exit(run.status ?? 1);
