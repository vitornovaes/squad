import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SquadClient } from '../../packages/squad-sdk/src/adapter/client.ts';

vi.mock('@github/copilot-sdk', () => {
  return {
    CopilotClient: vi.fn().mockImplementation(() => {
      let nextSessionId = 1;
      return {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue([]),
        forceStop: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockImplementation(() => Promise.resolve(createMockSession(`session-${nextSessionId++}`))),
        resumeSession: vi.fn().mockImplementation((sessionId: string) => Promise.resolve(createMockSession(sessionId))),
        listSessions: vi.fn().mockResolvedValue([]),
        deleteSession: vi.fn().mockResolvedValue(undefined),
        getLastSessionId: vi.fn().mockResolvedValue(undefined),
        ping: vi.fn().mockResolvedValue({ message: 'pong', timestamp: Date.now() }),
        getStatus: vi.fn().mockResolvedValue({ version: '1.0.0', protocolVersion: 1 }),
        getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
        listModels: vi.fn().mockResolvedValue([]),
        on: vi.fn().mockReturnValue(() => {}),
      };
    }),
  };
});

describe('SquadClient — Cleanup & Pool Limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('releases registered event listeners when a wrapped session closes', async () => {
    const client = new SquadClient();
    await client.connect();

    const session = await client.createSession();
    const messageHandler = vi.fn();
    const usageHandler = vi.fn();

    session.on('message_delta', messageHandler);
    session.on('usage', usageHandler);

    const inner = getInnerSession(session.sessionId);
    const unsubscribers = inner.__unsubscribers as Array<ReturnType<typeof vi.fn>>;
    expect(unsubscribers).toHaveLength(2);

    await session.close();

    expect(inner.destroy).toHaveBeenCalledTimes(1);
    expect(unsubscribers[0]).toHaveBeenCalledTimes(1);
    expect(unsubscribers[1]).toHaveBeenCalledTimes(1);
  });

  it('enforces a maximum active session pool size and frees capacity on close', async () => {
    const client = new SquadClient({ maxConcurrentSessions: 1 });
    await client.connect();

    const first = await client.createSession();
    await expect(client.createSession()).rejects.toThrow(/at capacity/i);

    await first.close();

    const second = await client.createSession();
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it('destroys active sessions during disconnect so repeated connect/disconnect cycles do not leak capacity', async () => {
    const client = new SquadClient({ maxConcurrentSessions: 1 });
    await client.connect();

    const first = await client.createSession();
    const firstInner = getInnerSession(first.sessionId);

    await client.disconnect();
    expect(firstInner.destroy).toHaveBeenCalledTimes(1);

    await client.connect();
    const second = await client.createSession();
    expect(second.sessionId).not.toBe(first.sessionId);
  });

  it('destroys active sessions during forceDisconnect', async () => {
    const client = new SquadClient({ maxConcurrentSessions: 2 });
    await client.connect();

    const sessionA = await client.createSession();
    const sessionB = await client.createSession();

    const innerA = getInnerSession(sessionA.sessionId);
    const innerB = getInnerSession(sessionB.sessionId);

    await client.forceDisconnect();

    expect(innerA.destroy).toHaveBeenCalledTimes(1);
    expect(innerB.destroy).toHaveBeenCalledTimes(1);
  });
});

type MockSession = ReturnType<typeof createMockSession>;

const sessionRegistry = new Map<string, MockSession>();

function createMockSession(sessionId: string) {
  const unsubscribers: Array<ReturnType<typeof vi.fn>> = [];
  const session = {
    sessionId,
    send: vi.fn().mockResolvedValue(undefined),
    sendAndWait: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    getMessages: vi.fn().mockResolvedValue([]),
    on: vi.fn().mockImplementation(() => {
      const unsubscribe = vi.fn();
      unsubscribers.push(unsubscribe);
      return unsubscribe;
    }),
    destroy: vi.fn().mockResolvedValue(undefined),
    __unsubscribers: unsubscribers,
  };
  sessionRegistry.set(sessionId, session);
  return session;
}

function getInnerSession(sessionId: string): MockSession {
  const session = sessionRegistry.get(sessionId);
  if (!session) {
    throw new Error(`Missing mock session ${sessionId}`);
  }
  return session;
}