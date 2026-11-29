import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ProjectContextInput } from './project-review-executor.js';

const citationSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  quote: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

const productContentSchema = z.object({
  workspaceId: z.string().min(1),
  sections: z.record(z.string().min(1)),
  obligations: z.array(z.object({
    id: z.string().min(1),
    addressed: z.boolean(),
    evidence: z.string().min(1),
  }).strict()),
  citations: z.array(citationSchema).min(1),
}).strict();

const obligationCardSchema = z.object({
  workspaceId: z.string().min(1),
  requiredSections: z.array(z.string().min(1)).min(1),
  obligations: z.array(z.object({
    id: z.string().min(1),
    description: z.string().min(1),
    evidenceTerms: z.array(z.string().min(1)).min(1),
  }).strict()).min(1),
}).strict();

const rubricSchema = z.object({
  version: z.number().int().positive(),
  items: z.array(z.object({
    id: z.string().min(1),
    question: z.string().min(1),
  }).strict()).min(1),
}).strict();

const humanReviewSchema = z.object({
  runId: z.string().min(1),
  resultHash: z.string().regex(/^[a-f0-9]{64}$/),
  rubricHash: z.string().regex(/^[a-f0-9]{64}$/),
  reviewer: z.string().min(1),
  reviewedAt: z.string().datetime(),
  items: z.array(z.object({
    id: z.string().min(1),
    verdict: z.enum(['pass', 'fail']),
    evidenceRefs: z.array(z.string().min(1)).min(1),
  }).strict()).min(1),
  decision: z.enum(['accept', 'reject']),
}).strict();

export type ProductContent = z.infer<typeof productContentSchema>;
export type HumanReviewRecord = z.infer<typeof humanReviewSchema>;
export type ProductObligationCard = z.infer<typeof obligationCardSchema>;
export type ProductSemanticRubric = z.infer<typeof rubricSchema>;

export interface ProductOracleSnapshot {
  schemaVersion: 1;
  workspaceId: string;
  companyRequiredSections: string[];
  obligationCard: ProductObligationCard;
  obligationCardHash: string;
  rubric: ProductSemanticRubric;
  rubricHash: string;
}

export interface ProductRunResult {
  runId: string;
  companyId: string;
  workspaceId: string;
  configHash: string;
  executionHash?: string;
  modelRequestHash: string;
  modelResponseHash: string;
  model: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  content: ProductContent;
}

export interface OracleAssertion {
  id: string;
  pass: boolean;
  detail: string;
}

export interface ProductEvaluation {
  oracleVersion: 'p0-b-v2';
  runId: string;
  resultHash: string;
  rubricHash: string;
  verdict: 'pass' | 'fail' | 'unverified';
  assertions: OracleAssertion[];
  humanReview?: HumanReviewRecord;
}

export interface EvaluateProductOptions {
  result: ProductRunResult;
  contextInputs: ProjectContextInput[];
  oracle: ProductOracleSnapshot;
  humanReview?: unknown;
}

export async function loadProductOracleSnapshot(options: {
  oracleRoot: string;
  workspaceId: string;
  companyRequiredSections: string[];
}): Promise<ProductOracleSnapshot> {
  const oracleRoot = path.resolve(options.oracleRoot);
  const obligationsContent = await readFile(
    path.join(oracleRoot, `${options.workspaceId}-obligations.json`),
    'utf8'
  );
  const rubricContent = await readFile(path.join(oracleRoot, 'semantic-review-rubric.json'), 'utf8');
  const obligationCard = obligationCardSchema.parse(JSON.parse(obligationsContent));
  const rubric = rubricSchema.parse(JSON.parse(rubricContent));
  if (obligationCard.workspaceId !== options.workspaceId) {
    throw new Error('Obligation card does not match the frozen Workspace.');
  }
  const rubricIds = rubric.items.map((item) => item.id);
  if (new Set(rubricIds).size !== rubricIds.length) {
    throw new Error('Semantic rubric item IDs must be unique.');
  }
  return {
    schemaVersion: 1,
    workspaceId: options.workspaceId,
    companyRequiredSections: [...options.companyRequiredSections],
    obligationCard,
    obligationCardHash: sha256(obligationsContent),
    rubric,
    rubricHash: sha256(rubricContent),
  };
}

export async function evaluateProductResult(
  options: EvaluateProductOptions
): Promise<ProductEvaluation> {
  const obligations = options.oracle.obligationCard;
  const rubricHash = options.oracle.rubricHash;
  const resultHash = hashJson(options.result);
  const assertions: OracleAssertion[] = [];
  assertions.push(assertion(
    'workspace-isolation',
    options.oracle.workspaceId === options.result.workspaceId
      && obligations.workspaceId === options.result.workspaceId
      && options.result.content.workspaceId === options.result.workspaceId,
    'Result and independent obligation card must bind to the same Workspace.'
  ));
  const requiredSections = [...new Set([
    ...options.oracle.companyRequiredSections,
    ...obligations.requiredSections,
  ])];
  for (const section of requiredSections) {
    assertions.push(assertion(
      `section:${section}`,
      typeof options.result.content.sections[section] === 'string'
        && options.result.content.sections[section].trim().length > 0,
      `Required section ${section} must be present.`
    ));
  }
  const modelEvidence = JSON.stringify({
    sections: options.result.content.sections,
    obligations: options.result.content.obligations.filter((item) => item.addressed),
  }).toLowerCase();
  for (const obligation of obligations.obligations) {
    assertions.push(assertion(
      `obligation:${obligation.id}`,
      obligation.evidenceTerms.every((term) => modelEvidence.includes(term.toLowerCase())),
      `Independent obligation ${obligation.id} must be addressed.`
    ));
  }
  const contextByPath = new Map(options.contextInputs.map((source) => [source.logicalPath, source]));
  for (const [index, citation] of options.result.content.citations.entries()) {
    const source = contextByPath.get(citation.path);
    const lines = source?.content.split(/\r?\n/) ?? [];
    assertions.push(assertion(
      `citation:${index}`,
      Boolean(source)
        && citation.sha256 === source?.contentHash
        && lines[citation.line - 1] === citation.quote,
      `Citation ${index + 1} must match a model-visible source path, line, quote, and hash.`
    ));
  }
  const hardPass = assertions.every((item) => item.pass);
  let humanReview: HumanReviewRecord | undefined;
  if (options.humanReview !== undefined) {
    const parsed = humanReviewSchema.safeParse(options.humanReview);
    if (!parsed.success) {
      assertions.push(assertion('human-review-shape', false, parsed.error.message));
    } else {
      const expectedIds = options.oracle.rubric.items.map((item) => item.id);
      const actualIds = parsed.data.items.map((item) => item.id);
      const exactRubricItems = actualIds.length === expectedIds.length
        && new Set(actualIds).size === actualIds.length
        && expectedIds.every((id) => actualIds.includes(id));
      if (!exactRubricItems) {
        assertions.push(assertion(
          'human-review-items',
          false,
          'Human review item IDs must exactly match the frozen semantic rubric.'
        ));
      } else if (
      parsed.data.runId !== options.result.runId
      || parsed.data.resultHash !== resultHash
      || parsed.data.rubricHash !== rubricHash
      ) {
        assertions.push(assertion(
          'human-review-binding',
          false,
          'Human review must bind to the current run, result, and rubric hashes.'
        ));
      } else {
        humanReview = parsed.data;
        assertions.push(assertion(
          'human-review-items',
          humanReview.items.every((item) => item.verdict === 'pass'),
          'Every semantic review item must pass.'
        ));
      }
    }
  }
  const allPass = assertions.every((item) => item.pass);
  const verdict = !hardPass || !allPass || humanReview?.decision === 'reject'
    ? 'fail'
    : humanReview?.decision === 'accept'
      ? 'pass'
      : 'unverified';
  return {
    oracleVersion: 'p0-b-v2',
    runId: options.result.runId,
    resultHash,
    rubricHash,
    verdict,
    assertions,
    humanReview,
  };
}

export function parseProductContent(value: string): ProductContent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error('Model output is not valid JSON.', { cause: error });
  }
  return productContentSchema.parse(parsed);
}

export function parseHumanReview(value: unknown): HumanReviewRecord {
  return humanReviewSchema.parse(value);
}

export function hashJson(value: unknown): string {
  return sha256(`${JSON.stringify(value, null, 2)}\n`);
}

function assertion(id: string, pass: boolean, detail: string): OracleAssertion {
  return { id, pass, detail };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
