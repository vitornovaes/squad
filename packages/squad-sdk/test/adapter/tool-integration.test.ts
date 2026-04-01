import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SquadTool } from '../../src/adapter/types.js';
import { ToolExecutor, type ToolExecutionEvent } from '../../src/adapter/tool-executor.js';

describe('ToolExecutor — end-to-end integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T12:30:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('executes the full lifecycle from declaration through permission to result', async () => {
    const events: ToolExecutionEvent[] = [];
    const executor = new ToolExecutor({
      defaultTimeoutMs: 250,
      emitEvent: (event) => events.push(event),
    });
    const permissionHandler = vi.fn().mockReturnValue({ kind: 'approved' });
    const tool: SquadTool<{ message: string }> = {
      name: 'full_lifecycle',
      requiredPermission: 'read',
      timeoutMs: 100,
      handler: async (args) => `done:${args.message}`,
    };

    const resultPromise = executor.executeTool(tool, { message: 'apollo' }, {
      sessionId: 's-e2e-1',
      toolCallId: 'call-e2e-1',
      onPermissionRequest: permissionHandler,
      hooks: {
        onPreToolUse: () => ({ additionalContext: 'pre-checked' }),
        onPostToolUse: () => ({
          modifiedResult: {
            resultType: 'success',
            textResultForLlm: 'done:apollo:post',
          },
        }),
      },
    });

    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result.textResultForLlm).toBe('done:apollo:post');
    expect(permissionHandler).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual(['tool:started', 'tool:completed']);
  });

  it('recovers from a failed tool and lets the next tool proceed in the same session', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 100 });
    const failingTool: SquadTool = {
      name: 'fail_first',
      handler: async () => {
        throw new Error('boom');
      },
    };
    const succeedingTool: SquadTool = {
      name: 'succeed_second',
      handler: async () => 'second-ok',
    };

    const first = await executor.executeTool(failingTool, {}, {
      sessionId: 's-e2e-2',
      toolCallId: 'call-e2e-2a',
    });
    const second = await executor.executeTool(succeedingTool, {}, {
      sessionId: 's-e2e-2',
      toolCallId: 'call-e2e-2b',
    });

    expect(first.resultType).toBe('failure');
    expect(first.error).toContain('boom');
    expect(second.resultType).toBe('success');
    expect(second.textResultForLlm).toBe('second-ok');
  });

  it('handles multiple tools in one session with mixed success, timeout, and denial outcomes', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 60 });
    const permissionHandler = vi.fn().mockReturnValue({ kind: 'approved' });

    const allowedTool: SquadTool = {
      name: 'allowed_tool',
      requiredPermission: 'read',
      handler: async () => 'allowed',
    };
    const timeoutTool: SquadTool = {
      name: 'timeout_tool',
      timeoutMs: 40,
      handler: async () => await new Promise(() => undefined),
    };
    const deniedTool: SquadTool = {
      name: 'denied_tool',
      requiredPermission: 'write',
      handler: async () => 'never',
    };

    const allowedPromise = executor.executeTool(allowedTool, {}, {
      sessionId: 's-e2e-3',
      toolCallId: 'call-e2e-3a',
      onPermissionRequest: permissionHandler,
    });
    const timeoutPromise = executor.executeTool(timeoutTool, {}, {
      sessionId: 's-e2e-3',
      toolCallId: 'call-e2e-3b',
    });
    const deniedPromise = executor.executeTool(deniedTool, {}, {
      sessionId: 's-e2e-3',
      toolCallId: 'call-e2e-3c',
      onPermissionRequest: () => ({ kind: 'denied-by-rules' }),
    });

    await vi.advanceTimersByTimeAsync(40);
    const [allowed, timedOut, denied] = await Promise.all([
      allowedPromise,
      timeoutPromise,
      deniedPromise,
    ]);

    expect(allowed.resultType).toBe('success');
    expect(timedOut.resultType).toBe('failure');
    expect(denied.resultType).toBe('denied');
  });

  it('supports a timeout recovery flow followed by a normal tool in the same session', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 50 });
    let attempts = 0;
    const retryingTool: SquadTool = {
      name: 'retrying_tool',
      timeoutMs: 50,
      retryOnTimeout: 1,
      handler: async () => {
        attempts += 1;
        if (attempts === 1) {
          return await new Promise(() => undefined);
        }
        return 'recovered';
      },
    };
    const nextTool: SquadTool = {
      name: 'next_tool',
      handler: async () => 'next-ok',
    };

    const retryPromise = executor.executeTool(retryingTool, {}, {
      sessionId: 's-e2e-4',
      toolCallId: 'call-e2e-4a',
    });
    await vi.advanceTimersByTimeAsync(50);
    await vi.runAllTimersAsync();
    const retryResult = await retryPromise;
    const nextResult = await executor.executeTool(nextTool, {}, {
      sessionId: 's-e2e-4',
      toolCallId: 'call-e2e-4b',
    });

    expect(retryResult.resultType).toBe('success');
    expect(nextResult.resultType).toBe('success');
    expect(nextResult.textResultForLlm).toBe('next-ok');
  });

  it('applies argument mutation and post-result shaping in one realistic workflow', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 100 });
    const tool: SquadTool<{ repo: string; branch: string }> = {
      name: 'shapeable_tool',
      handler: async (args) => `${args.repo}@${args.branch}`,
    };

    const result = await executor.executeTool(tool, { repo: 'bradygaster/squad', branch: 'dev' }, {
      sessionId: 's-e2e-5',
      toolCallId: 'call-e2e-5',
      hooks: {
        onPreToolUse: () => ({
          modifiedArgs: { repo: 'bradygaster/squad', branch: 'feature/tool-tests' },
        }),
        onPostToolUse: (input) => ({
          modifiedResult: {
            resultType: 'success',
            textResultForLlm: `wrapped:${String(input.toolResult.textResultForLlm)}`,
          },
        }),
      },
    });

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('wrapped:bradygaster/squad@feature/tool-tests');
  });

  it('stringifies non-string plain-object tool returns for the LLM result channel', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 100 });
    const tool: SquadTool = {
      name: 'object_return_tool',
      handler: async () => ({ ok: true, count: 2 }),
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-e2e-6',
      toolCallId: 'call-e2e-6',
    });

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('{"ok":true,"count":2}');
  });

  it('preserves an already-structured tool result object without re-wrapping it', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 100 });
    const tool: SquadTool = {
      name: 'structured_result_tool',
      handler: async () => ({
        resultType: 'success',
        textResultForLlm: 'structured-ok',
        sessionLog: 'done',
      }),
    };

    const result = await executor.executeTool(tool, {}, {
      sessionId: 's-e2e-7',
      toolCallId: 'call-e2e-7',
    });

    expect(result).toEqual({
      resultType: 'success',
      textResultForLlm: 'structured-ok',
      sessionLog: 'done',
    });
  });

  it('normalizes thrown string and non-error failures without crashing the session', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 100 });
    const stringFailureTool: SquadTool = {
      name: 'string_failure_tool',
      handler: async () => {
        throw 'string-failure';
      },
    };
    const objectFailureTool: SquadTool = {
      name: 'object_failure_tool',
      handler: async () => {
        throw { detail: 'opaque' };
      },
    };

    const stringFailure = await executor.executeTool(stringFailureTool, {}, {
      sessionId: 's-e2e-8',
      toolCallId: 'call-e2e-8a',
    });
    const objectFailure = await executor.executeTool(objectFailureTool, {}, {
      sessionId: 's-e2e-8',
      toolCallId: 'call-e2e-8b',
    });

    expect(stringFailure.resultType).toBe('failure');
    expect(stringFailure.error).toBe('string-failure');
    expect(objectFailure.resultType).toBe('failure');
    expect(objectFailure.error).toBe('Unknown tool execution failure.');
  });
});
