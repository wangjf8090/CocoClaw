import {
  HealthStatus,
  ModelProvider,
  type ModelAdapter,
  type ModelInvokeOptions,
  type ModelRequest,
  type ModelResponse,
} from '../../../model-router/src/types.js';
import { MAX_TIMER_DELAY_MS } from './model-call-controller.js';

export const PILOT_DEEPSEEK_CONTRACT = Object.freeze({
  provider: 'deepseek',
  protocol: 'anthropic-messages-v1',
  baseUrl: 'https://api.deepseek.com/anthropic/v1/messages',
  model: 'deepseek-flash',
  thinking: 'disabled',
  stream: false,
  tools: 'none',
  temperature: 0,
  maxInputBytes: 65_536,
  maxOutputTokens: 2_048,
  timeoutMs: 60_000,
} as const);

export interface PilotDeepSeekContract {
  provider: 'deepseek';
  protocol: 'anthropic-messages-v1';
  baseUrl: string;
  model: string;
  thinking: 'disabled';
  stream: false;
  tools: 'none';
  temperature: 0;
  maxInputBytes: number;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface DeepSeekMessagesAdapterConfig {
  apiKey: string;
  contract: PilotDeepSeekContract;
}

export interface DeepSeekMessagesRequestBody {
  model: string;
  max_tokens: number;
  temperature: 0;
  thinking: { type: 'disabled' };
  stream: false;
  system?: string;
  messages: Array<{ role: 'user'; content: string }>;
}

export class DeepSeekMessagesAdapter implements ModelAdapter {
  readonly name: string;
  readonly provider = ModelProvider.DEEPSEEK;
  readonly priority = 1;
  readonly costPerToken = 0;
  readonly maxTokens: number;
  readonly supportsStreaming = false;

  private readonly apiKey: string;
  private readonly contract: PilotDeepSeekContract;

  constructor(config: DeepSeekMessagesAdapterConfig) {
    validatePilotDeepSeekContract(config.contract);
    this.apiKey = config.apiKey;
    this.contract = cloneContract(config.contract);
    this.name = this.contract.model;
    this.maxTokens = this.contract.maxOutputTokens;
  }

  async healthCheck(): Promise<HealthStatus> {
    return HealthStatus.UNKNOWN;
  }

  async invoke(request: ModelRequest, options?: ModelInvokeOptions): Promise<ModelResponse> {
    const start = Date.now();
    if (!this.apiKey.trim()) {
      return this.failure(start, 'DEEPSEEK_API_KEY is required');
    }
    let body: DeepSeekMessagesRequestBody;
    try {
      body = buildDeepSeekMessagesRequest(request, this.contract);
    } catch (error) {
      return this.failure(start, error instanceof Error ? error.message : String(error));
    }
    try {
      const response = await fetch(this.contract.baseUrl, {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: options?.signal,
      });
      if (!response.ok) {
        return this.failure(
          start,
          `DeepSeek API error (${response.status}): ${await response.text()}`
        );
      }
      const data = await response.json() as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: {
          input_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
          output_tokens?: number;
        };
      };
      const content = data.content
        ?.filter((item) => item.type === 'text')
        .map((item) => item.text ?? '')
        .join('') ?? '';
      const inputTokens = data.usage?.input_tokens;
      const cacheReadInputTokens = data.usage?.cache_read_input_tokens ?? 0;
      const cacheCreationInputTokens = data.usage?.cache_creation_input_tokens ?? 0;
      const outputTokens = data.usage?.output_tokens;
      const usage = typeof inputTokens === 'number' && typeof outputTokens === 'number'
        ? {
            inputTokens: inputTokens + cacheReadInputTokens + cacheCreationInputTokens,
            outputTokens,
            totalTokens: inputTokens + cacheReadInputTokens + cacheCreationInputTokens + outputTokens,
          }
        : undefined;
      return {
        content,
        model: this.name,
        usage,
        latencyMs: Date.now() - start,
      };
    } catch (error) {
      return this.failure(
        start,
        `DeepSeek invoke failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private failure(start: number, error: string): ModelResponse {
    return {
      content: '',
      model: this.name,
      latencyMs: Date.now() - start,
      error,
    };
  }
}

export function createDeepSeekMessagesAdapter(
  config: DeepSeekMessagesAdapterConfig
): DeepSeekMessagesAdapter {
  return new DeepSeekMessagesAdapter(config);
}

export function buildDeepSeekMessagesRequest(
  request: ModelRequest,
  contract: PilotDeepSeekContract
): DeepSeekMessagesRequestBody {
  validatePilotDeepSeekContract(contract);
  if (!Number.isSafeInteger(request.maxTokens) || request.maxTokens !== contract.maxOutputTokens) {
    throw new Error(`maxTokens must equal the frozen limit ${contract.maxOutputTokens}`);
  }
  if (request.temperature !== contract.temperature) {
    throw new Error(`temperature must equal the frozen value ${contract.temperature}`);
  }
  const body: DeepSeekMessagesRequestBody = {
    model: contract.model,
    max_tokens: contract.maxOutputTokens,
    temperature: contract.temperature,
    thinking: { type: contract.thinking },
    stream: contract.stream,
    messages: [{ role: 'user', content: request.prompt }],
  };
  if (request.systemPrompt !== undefined) {
    body.system = request.systemPrompt;
  }
  return body;
}

export function validatePilotDeepSeekContract(
  contract: PilotDeepSeekContract
): void {
  if (
    contract.provider !== 'deepseek'
    || contract.protocol !== 'anthropic-messages-v1'
    || !isHttpUrl(contract.baseUrl)
    || !contract.model.trim()
    || contract.thinking !== 'disabled'
    || contract.stream !== false
    || contract.tools !== 'none'
    || contract.temperature !== 0
    || !positiveSafeInteger(contract.maxInputBytes)
    || !positiveSafeInteger(contract.maxOutputTokens)
    || !positiveSafeInteger(contract.timeoutMs)
    || contract.timeoutMs > MAX_TIMER_DELAY_MS
  ) {
    throw new Error('Invalid frozen DeepSeek Messages contract');
  }
}

export function clonePilotDeepSeekContract(
  contract: PilotDeepSeekContract
): PilotDeepSeekContract {
  validatePilotDeepSeekContract(contract);
  return cloneContract(contract);
}

function cloneContract(contract: PilotDeepSeekContract): PilotDeepSeekContract {
  return JSON.parse(JSON.stringify(contract)) as PilotDeepSeekContract;
}

function positiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
