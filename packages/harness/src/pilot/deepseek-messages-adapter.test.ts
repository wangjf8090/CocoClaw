import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDeepSeekMessagesRequest,
  clonePilotDeepSeekContract,
  createDeepSeekMessagesAdapter,
  PILOT_DEEPSEEK_CONTRACT,
} from './deepseek-messages-adapter.js';
import { MAX_TIMER_DELAY_MS } from './model-call-controller.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Pilot DeepSeek Messages adapter', () => {
  it('sends the frozen non-thinking, non-streaming request without tools', async () => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    const adapter = configuredAdapter();
    const response = await adapter.invoke({
      prompt: 'hello',
      systemPrompt: 'system',
      maxTokens: 2_048,
      temperature: 0,
    });

    expect(response).toMatchObject({ content: 'firstsecond', model: 'deepseek-flash' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(PILOT_DEEPSEEK_CONTRACT.baseUrl);
    expect(requestBody(fetchMock)).toEqual({
      model: 'deepseek-flash',
      max_tokens: 2_048,
      temperature: 0,
      thinking: { type: 'disabled' },
      stream: false,
      system: 'system',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(requestBody(fetchMock)).not.toHaveProperty('tools');
    expect(requestHeaders(fetchMock)['x-api-key']).toBe('deepseek-test-key');
  });

  it('omits an undefined system prompt from the actual request body', async () => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    await configuredAdapter().invoke({ prompt: 'hello', maxTokens: 2_048, temperature: 0 });
    expect(requestBody(fetchMock)).not.toHaveProperty('system');
  });

  it('forwards the exact cancellation signal', async () => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await configuredAdapter().invoke(
      { prompt: 'hello', maxTokens: 2_048, temperature: 0 },
      { signal: controller.signal }
    );
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
  });

  it('does not fetch when the key is missing', async () => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    const adapter = createDeepSeekMessagesAdapter({
      apiKey: '',
      contract: clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT),
    });
    const response = await adapter.invoke({ prompt: 'hello', maxTokens: 2_048, temperature: 0 });
    expect(response.error).toContain('DEEPSEEK_API_KEY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not perform a model request for health checks', async () => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    expect(await configuredAdapter().healthCheck()).toBe('unknown');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a model timeout above the Node timer limit before fetch', () => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    const contract = clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT);
    contract.timeoutMs = MAX_TIMER_DELAY_MS + 1;
    expect(() => createDeepSeekMessagesAdapter({
      apiKey: 'deepseek-test-key',
      contract,
    })).toThrow('Invalid frozen DeepSeek Messages contract');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { request: { prompt: 'hello', temperature: 0 }, reason: 'maxTokens' },
    { request: { prompt: 'hello', maxTokens: null, temperature: 0 }, reason: 'maxTokens' },
    { request: { prompt: 'hello', maxTokens: 2_048 }, reason: 'temperature' },
    { request: { prompt: 'hello', maxTokens: 2_048, temperature: null }, reason: 'temperature' },
  ])('rejects an incomplete request before fetch: $reason', async ({ request, reason }) => {
    const fetchMock = successfulFetch();
    vi.stubGlobal('fetch', fetchMock);
    const response = await configuredAdapter().invoke(request as never);
    expect(response.error).toContain(reason);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps usage only when both token counters are present', async () => {
    vi.stubGlobal('fetch', successfulFetch());
    expect((await configuredAdapter().invoke({
      prompt: 'hello',
      maxTokens: 2_048,
      temperature: 0,
    })).usage).toEqual({ inputTokens: 2, outputTokens: 3, totalTokens: 5 });
  });

  it('includes cached input counters in reported usage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      content: [{ type: 'text', text: 'answer' }],
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 7,
        output_tokens: 3,
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));
    expect((await configuredAdapter().invoke({
      prompt: 'hello',
      maxTokens: 2_048,
      temperature: 0,
    })).usage).toEqual({ inputTokens: 14, outputTokens: 3, totalTokens: 17 });
  });

  it('preserves HTTP failures as ModelResponse values', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('denied', { status: 403 })));
    const response = await configuredAdapter().invoke({
      prompt: 'hello',
      maxTokens: 2_048,
      temperature: 0,
    });
    expect(response.error).toContain('DeepSeek API error (403): denied');
  });

  it('builds the same body used by the adapter', () => {
    const request = { prompt: 'hello', maxTokens: 2_048, temperature: 0 };
    expect(buildDeepSeekMessagesRequest(
      request,
      clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT)
    )).toEqual({
      model: 'deepseek-flash',
      max_tokens: 2_048,
      temperature: 0,
      thinking: { type: 'disabled' },
      stream: false,
      messages: [{ role: 'user', content: 'hello' }],
    });
  });
});

function configuredAdapter() {
  return createDeepSeekMessagesAdapter({
    apiKey: 'deepseek-test-key',
    contract: clonePilotDeepSeekContract(PILOT_DEEPSEEK_CONTRACT),
  });
}

function successfulFetch() {
  return vi.fn(async () => new Response(JSON.stringify({
    content: [
      { type: 'thinking', thinking: 'hidden' },
      { type: 'text', text: 'first' },
      { type: 'text', text: 'second' },
    ],
    usage: { input_tokens: 2, output_tokens: 3 },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  }));
}

function requestBody(fetchMock: ReturnType<typeof successfulFetch>): Record<string, unknown> {
  const body = fetchMock.mock.calls[0][1]?.body;
  if (typeof body !== 'string') {
    throw new Error('Expected a JSON request body');
  }
  return JSON.parse(body) as Record<string, unknown>;
}

function requestHeaders(fetchMock: ReturnType<typeof successfulFetch>): Record<string, string> {
  const headers = fetchMock.mock.calls[0][1]?.headers;
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
    throw new Error('Expected object request headers');
  }
  return headers as Record<string, string>;
}
