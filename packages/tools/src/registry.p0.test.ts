import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from './registry.js';

const context = {
  sessionId: 'session-1',
  traceId: 'trace-1',
  metadata: {},
};

describe('ToolRegistry P0 behavior', () => {
  it('clears the attempt timer after a successful handler result', async () => {
    vi.useFakeTimers();
    try {
      const registry = new ToolRegistry({ timeout: 1000, maxRetries: 0 });
      registry.register({
        name: 'read_once',
        description: 'fixture',
        parameters: z.object({}),
      }, async () => ({ success: true, data: 'ok' }));

      await expect(registry.execute({ id: 'call-1', name: 'read_once', arguments: {} }, context))
        .resolves.toMatchObject({ success: true, data: 'ok' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the existing retry default and permits an explicit zero retry pilot', async () => {
    const defaultHandler = vi.fn(async () => {
      throw new Error('failed');
    });
    const defaultRegistry = new ToolRegistry({ timeout: 100 });
    defaultRegistry.register({
      name: 'default_retry',
      description: 'fixture',
      parameters: z.object({}),
    }, defaultHandler);
    await defaultRegistry.execute({ id: 'call-default', name: 'default_retry', arguments: {} }, context);
    expect(defaultHandler).toHaveBeenCalledTimes(3);

    const pilotHandler = vi.fn(async () => {
      throw new Error('failed');
    });
    const pilotRegistry = new ToolRegistry({ timeout: 100, maxRetries: 0 });
    pilotRegistry.register({
      name: 'pilot_no_retry',
      description: 'fixture',
      parameters: z.object({}),
    }, pilotHandler);
    await pilotRegistry.execute({ id: 'call-pilot', name: 'pilot_no_retry', arguments: {} }, context);
    expect(pilotHandler).toHaveBeenCalledTimes(1);
  });
});
