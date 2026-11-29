import { describe, expect, it, vi } from 'vitest';
import { EventBus } from './event-bus.js';
import { ClawEvent } from './types.js';

describe('EventBus P0 regression', () => {
  it('delivers the generic event exactly once without recursive dispatch', async () => {
    const bus = new EventBus();
    const handler = vi.fn();
    const event: ClawEvent = {
      event_id: 'event-1',
      run_id: 'run-1',
      session_id: 'session-1',
      type: 'run_started',
      ts: new Date().toISOString(),
      payload: {},
    };
    bus.onAll(handler);

    await bus.emit(event);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(event);
    expect(bus.getBuffer()).toEqual([event]);
  });
});
