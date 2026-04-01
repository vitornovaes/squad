import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SquadClient } from '../../packages/squad-sdk/src/adapter/client.js';

function createMockCopilotSession(sessionId = 'event-session-1') {
  const typedHandlers = new Map<string, Set<(event: unknown) => void>>();

  return {
    sessionId,
    send: vi.fn().mockResolvedValue('msg-1'),
    sendAndWait: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    getMessages: vi.fn().mockResolvedValue([]),
    on: vi.fn((eventType: string, handler: (event: unknown) => void) => {
      if (!typedHandlers.has(eventType)) {
        typedHandlers.set(eventType, new Set());
      }

      typedHandlers.get(eventType)!.add(handler);
      return () => {
        typedHandlers.get(eventType)?.delete(handler);
      };
    }),
    _emit(eventType: string, event: unknown) {
      typedHandlers.get(eventType)?.forEach((handler) => handler(event));
    },
  };
}

async function createAdaptedSession() {
  const client = new SquadClient({ autoStart: false });
  (client as unknown as { state: string }).state = 'connected';

  const mockSession = createMockCopilotSession();
  (client as unknown as {
    client: { createSession: ReturnType<typeof vi.fn> };
  }).client.createSession = vi.fn().mockResolvedValue(mockSession);

  const session = await client.createSession();
  return { session, mockSession };
}

describe('adapter event completeness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps streaming_delta to assistant.streaming_delta and normalizes the payload', async () => {
    const { session, mockSession } = await createAdaptedSession();

    const handler = vi.fn();
    session.on('streaming_delta', handler);

    expect(mockSession.on).toHaveBeenCalledWith('assistant.streaming_delta', expect.any(Function));

    mockSession._emit('assistant.streaming_delta', {
      type: 'assistant.streaming_delta',
      data: {
        totalResponseSizeBytes: 512,
      },
    });

    expect(handler).toHaveBeenCalledWith({
      type: 'streaming_delta',
      totalResponseSizeBytes: 512,
    });
  });

  it('maps assistant_error to assistant.error and normalizes the payload', async () => {
    const { session, mockSession } = await createAdaptedSession();

    const handler = vi.fn();
    session.on('assistant_error', handler);

    expect(mockSession.on).toHaveBeenCalledWith('assistant.error', expect.any(Function));

    mockSession._emit('assistant.error', {
      type: 'assistant.error',
      data: {
        message: 'model failed',
        code: 'EMODEL',
      },
    });

    expect(handler).toHaveBeenCalledWith({
      type: 'assistant_error',
      message: 'model failed',
      code: 'EMODEL',
    });
  });

  it('preserves extended usage fields required for cost and quota tracking', async () => {
    const { session, mockSession } = await createAdaptedSession();

    const handler = vi.fn();
    session.on('usage', handler);

    mockSession._emit('assistant.usage', {
      type: 'assistant.usage',
      data: {
        model: 'claude-sonnet-4.5',
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        duration: 42,
      },
    });

    expect(handler).toHaveBeenCalledWith({
      type: 'usage',
      model: 'claude-sonnet-4.5',
      inputTokens: 11,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
      duration: 42,
    });
  });
});