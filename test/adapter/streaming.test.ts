import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SquadClient } from '../../packages/squad-sdk/src/adapter/client.js';
import type { SquadSession, SquadSessionEvent, SquadSessionEventHandler } from '../../packages/squad-sdk/src/adapter/types.js';

function createStreamingSession(delayMs = 25): SquadSession & {
  _emit: (eventType: string, event: SquadSessionEvent) => void;
  _listenerCount: (eventType: string) => number;
  sendMessage: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
} {
  const listeners = new Map<string, Set<SquadSessionEventHandler>>();

  const session: SquadSession & {
    _emit: (eventType: string, event: SquadSessionEvent) => void;
    _listenerCount: (eventType: string) => number;
    sendMessage: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
  } = {
    sessionId: 'stream-session-1',
    sendMessage: vi.fn(async () => {
      setTimeout(() => {
        session._emit('message_delta', {
          type: 'message_delta',
          messageId: 'msg-1',
          deltaContent: 'hello',
        });
        session._emit('reasoning_delta', {
          type: 'reasoning_delta',
          reasoningId: 'reason-1',
          deltaContent: 'thinking',
        });
        session._emit('usage', {
          type: 'usage',
          model: 'claude-sonnet-4.5',
          inputTokens: 10,
          outputTokens: 5,
        });
        session._emit('idle', {
          type: 'idle',
        });
      }, delayMs);
    }),
    on: vi.fn((eventType: string, handler: SquadSessionEventHandler) => {
      if (!listeners.has(eventType)) {
        listeners.set(eventType, new Set());
      }

      listeners.get(eventType)!.add(handler);
    }),
    off: vi.fn((eventType: string, handler: SquadSessionEventHandler) => {
      listeners.get(eventType)?.delete(handler);
    }),
    close: vi.fn(async () => undefined),
    _emit(eventType: string, event: SquadSessionEvent) {
      for (const handler of listeners.get(eventType) ?? []) {
        handler(event);
      }
    },
    _listenerCount(eventType: string) {
      return listeners.get(eventType)?.size ?? 0;
    },
  };

  return session;
}

describe('adapter streaming completion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('waits for async stream completion before resolving sendMessage()', async () => {
    const client = new SquadClient({ autoStart: false });
    const session = createStreamingSession();

    const startedAt = Date.now();
    await client.sendMessage(session, { prompt: 'stream please' });
    const elapsedMs = Date.now() - startedAt;

    expect(session.sendMessage).toHaveBeenCalledWith({ prompt: 'stream please' });
    expect(elapsedMs).toBeGreaterThanOrEqual(20);
    expect(session._listenerCount('message_delta')).toBe(0);
    expect(session._listenerCount('usage')).toBe(0);
  });

  it('treats assistant_error as a terminal event and still cleans up listeners', async () => {
    const client = new SquadClient({ autoStart: false });
    const session = createStreamingSession(10);

    session.sendMessage = vi.fn(async () => {
      setTimeout(() => {
        session._emit('message_delta', {
          type: 'message_delta',
          messageId: 'msg-err',
          deltaContent: 'partial',
        });
        session._emit('assistant_error', {
          type: 'assistant_error',
          message: 'stream broke mid-flight',
          retryable: true,
        });
      }, 10);
    });

    await client.sendMessage(session, { prompt: 'break the stream please' });

    expect(session.sendMessage).toHaveBeenCalledWith({ prompt: 'break the stream please' });
    expect(session._listenerCount('message_delta')).toBe(0);
    expect(session._listenerCount('assistant_error')).toBe(0);
  });
});