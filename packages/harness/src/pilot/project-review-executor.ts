import type { ModelRequest } from '../../../model-router/src/types.js';
import { parseSkillMarkdown } from '../../../skills/src/skill-standard.js';
import { hashValue } from '../runtime/run-controller.js';
import type { ResolvedPilotConfig } from './config.js';
import type { PilotDeepSeekContract } from './deepseek-messages-adapter.js';

export interface ProjectContextInput {
  logicalPath: string;
  contentHash: string;
  content: string;
}

export interface FrozenProjectReviewRequest {
  request: ModelRequest;
  requestHash: string;
  contextInputs: ProjectContextInput[];
  skillHashes: Array<{ name: string; contentHash: string }>;
}

export class ProjectReviewExecutor {
  async buildRequest(
    config: ResolvedPilotConfig,
    contextInputs: ProjectContextInput[],
    modelContract: PilotDeepSeekContract
  ): Promise<FrozenProjectReviewRequest> {
    const instructions: string[] = [];
    for (const skill of config.skills) {
      const standard = parseSkillMarkdown(skill.content);
      if (standard.name !== skill.name) {
        throw new Error(`Skill ${skill.name} declares the name ${standard.name}.`);
      }
      instructions.push(standard.instructions);
    }
    const systemPrompt = [
      config.company.instructions,
      ...instructions,
      'Return raw JSON only. Do not wrap the response in Markdown or code fences.',
      'The JSON object must contain exactly these top-level fields: workspaceId, sections, obligations, and citations.',
      'workspaceId must be the exact non-empty Workspace ID supplied in this request.',
      'sections must be an object mapping every required section name to a non-empty string.',
      'obligations must be an array of objects containing exactly id (a non-empty string), addressed (a boolean), and evidence (a non-empty string).',
      'citations must be a non-empty array of objects containing exactly path (a supplied source path), line (a positive integer), quote (the exact source line), and sha256 (the supplied 64-character source hash).',
      'Do not claim access to files, tools, or sources that are not in this request.',
    ].filter(Boolean).join('\n\n');
    const prompt = [
      `Workspace: ${config.workspace.id}`,
      `Task: ${config.company.task}`,
      `Required sections: ${config.company.requiredSections.join(', ')}`,
      '',
      ...contextInputs.flatMap((source) => [
        `SOURCE ${source.logicalPath} sha256=${source.contentHash}`,
        numberLines(source.content),
        '',
      ]),
    ].join('\n');
    const request: ModelRequest = {
      prompt,
      systemPrompt,
      maxTokens: modelContract.maxOutputTokens,
      temperature: modelContract.temperature,
      metadata: {
        companyId: config.company.id,
        workspaceId: config.workspace.id,
        configHash: config.configHash,
      },
    };
    return {
      request,
      requestHash: hashValue(request),
      contextInputs,
      skillHashes: config.skills.map(({ name, contentHash }) => ({ name, contentHash })),
    };
  }
}

function numberLines(content: string): string {
  return content.split(/\r?\n/).map((line, index) => `${index + 1}: ${line}`).join('\n');
}
