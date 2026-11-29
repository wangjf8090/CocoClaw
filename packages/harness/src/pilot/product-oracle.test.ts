import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  evaluateProductResult,
  loadProductOracleSnapshot,
  type ProductRunResult,
} from './product-oracle.js';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const fixtureRoot = path.join(repositoryRoot, 'packages/harness/src/pilot/__fixtures__');
const oracleRoot = path.join(repositoryRoot, 'examples/cococlaw-pilot/oracle');
const contextInputs = [
  {
    logicalPath: 'context/project.md',
    contentHash: 'fd79848e61b42ec2a0e7eef3e4e47a6e98f78e2c1cd91682ad8ddea926b165d3',
    content: '# Workspace A\nOwner: Alpha Team\nDeployment requires a rollback checklist.\n',
  },
  {
    logicalPath: 'context/requirements.md',
    contentHash: 'a4196b56adf5f750ccdd495b536016610080519e16fe1f53a7b48bafef2e09fd',
    content: '# Requirements\nA release must record an approval receipt.\nAll findings must cite source lines.\n',
  },
];

describe('product oracle', () => {
  it('keeps a deterministic valid result unverified before human review', async () => {
    const result = await fixture('valid-result.json');
    const evaluation = await evaluateProductResult({ result, contextInputs, oracle: await oracle() });
    expect(evaluation.verdict).toBe('unverified');
    expect(evaluation.assertions.every((item) => item.pass)).toBe(true);
  });

  it('rejects a fabricated citation', async () => {
    const evaluation = await evaluateProductResult({
      result: await fixture('fake-citation.json'),
      contextInputs,
      oracle: await oracle(),
    });
    expect(evaluation.verdict).toBe('fail');
    expect(evaluation.assertions.some((item) => item.id.startsWith('citation:') && !item.pass)).toBe(true);
  });

  it('rejects a missing independent obligation', async () => {
    const evaluation = await evaluateProductResult({
      result: await fixture('missing-obligation.json'),
      contextInputs,
      oracle: await oracle(),
    });
    expect(evaluation.verdict).toBe('fail');
    expect(evaluation.assertions.find((item) => item.id === 'obligation:A-APPROVAL')?.pass).toBe(false);
  });

  it('passes only a review bound to the current result and rubric', async () => {
    const result = await fixture('valid-result.json');
    const frozenOracle = await oracle();
    const initial = await evaluateProductResult({ result, contextInputs, oracle: frozenOracle });
    const accepted = await evaluateProductResult({
      result,
      contextInputs,
      oracle: frozenOracle,
      humanReview: {
        runId: result.runId,
        resultHash: initial.resultHash,
        rubricHash: initial.rubricHash,
        reviewer: 'independent-reviewer',
        reviewedAt: new Date().toISOString(),
        items: [
          { id: 'semantic-correctness', verdict: 'pass', evidenceRefs: ['result.json'] },
          { id: 'obligation-coverage', verdict: 'pass', evidenceRefs: ['evaluation.json'] },
          { id: 'delivery-quality', verdict: 'pass', evidenceRefs: ['result.json'] },
        ],
        decision: 'accept',
      },
    });
    expect(accepted.verdict).toBe('pass');

    const mismatched = await evaluateProductResult({
      result,
      contextInputs,
      oracle: frozenOracle,
      humanReview: {
        ...accepted.humanReview,
        resultHash: 'f'.repeat(64),
      },
    });
    expect(mismatched.verdict).toBe('fail');
  });

  it.each([
    {
      label: 'missing item',
      ids: ['semantic-correctness', 'obligation-coverage'],
    },
    {
      label: 'duplicate item',
      ids: ['semantic-correctness', 'obligation-coverage', 'obligation-coverage'],
    },
    {
      label: 'unknown item',
      ids: ['semantic-correctness', 'obligation-coverage', 'not-in-rubric'],
    },
  ])('rejects a $label instead of accepting a partial human review', async ({ ids }) => {
    const result = await fixture('valid-result.json');
    const frozenOracle = await oracle();
    const initial = await evaluateProductResult({ result, contextInputs, oracle: frozenOracle });
    const evaluation = await evaluateProductResult({
      result,
      contextInputs,
      oracle: frozenOracle,
      humanReview: {
        runId: result.runId,
        resultHash: initial.resultHash,
        rubricHash: initial.rubricHash,
        reviewer: 'independent-reviewer',
        reviewedAt: new Date().toISOString(),
        items: ids.map((id) => ({ id, verdict: 'pass', evidenceRefs: ['result.json'] })),
        decision: 'accept',
      },
    });
    expect(evaluation.verdict).toBe('fail');
    expect(evaluation.humanReview).toBeUndefined();
    expect(evaluation.assertions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'human-review-items', pass: false }),
    ]));
  });

  it('uses the Company required sections frozen for that Run', async () => {
    const result = await fixture('valid-result.json');
    const oldOracle = await oracle();
    const changedOracle = await oracle(['Summary', 'Findings', 'Sources', 'Release Notes']);
    expect((await evaluateProductResult({ result, contextInputs, oracle: oldOracle })).verdict)
      .toBe('unverified');
    const changed = await evaluateProductResult({ result, contextInputs, oracle: changedOracle });
    expect(changed.verdict).toBe('fail');
    expect(changed.assertions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'section:Release Notes', pass: false }),
    ]));
  });
});

async function oracle(
  companyRequiredSections = ['Summary', 'Findings', 'Sources']
) {
  return loadProductOracleSnapshot({
    oracleRoot,
    workspaceId: 'workspace-a',
    companyRequiredSections,
  });
}

async function fixture(name: string): Promise<ProductRunResult> {
  return JSON.parse(await readFile(path.join(fixtureRoot, name), 'utf8')) as ProductRunResult;
}
