import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SquadTool } from '../../src/adapter/types.js';
import { ToolExecutor, type ToolExecutionEvent } from '../../src/adapter/tool-executor.js';

function createExecutor(events: ToolExecutionEvent[] = []) {
  return new ToolExecutor({
    defaultTimeoutMs: 100,
    emitEvent: (event) => {
      events.push(event);
    },
  });
}

describe('ToolExecutor — timeout handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes a fast tool before timeout', async () => {
    const events: ToolExecutionEvent[] = [];
    const executor = createExecutor(events);
    const tool: SquadTool<{ value: string }> = {
      name: 'fast_tool',
      timeoutMs: 100,
      handler: async (args) => `ok:${args.value}`,
    };

    const resultPromise = executor.executeTool(tool, { value: 'ping' }, {
      sessionId: 's-fast',
      toolCallId: 'call-fast',
    });

    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('ok:ping');
    expect(events.map((event) => event.type)).toEqual(['tool:started', 'tool:completed']);
  });

  it('allows a slow tool to finish when timeout budget is sufficient', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 1_000 });
    const tool: SquadTool = {
      name: 'slow_but_ok',
      timeoutMs: 500,
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return 'completed';
      },
    };

    const resultPromise = executor.executeTool(tool, {}, {
      sessionId: 's-slow',
      toolCallId: 'call-slow',
    });

    await vi.advanceTimersByTimeAsync(300);
    const result = await resultPromise;

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('completed');
  });

  it('times out a hanging tool and emits a timeout event', async () => {
    const events: ToolExecutionEvent[] = [];
    const executor = createExecutor(events);
    const tool: SquadTool = {
      name: 'hang_forever',
      timeoutMs: 120,
      handler: async () => await new Promise(() => undefined),
    };

    const resultPromise = executor.executeTool(tool, {}, {
      sessionId: 's-timeout',
      toolCallId: 'call-timeout',
    });

    await vi.advanceTimersByTimeAsync(120);
    const result = await resultPromise;

    expect(result.resultType).toBe('failure');
    expect(result.error).toContain('timed out after 120ms');
    expect(result.toolTelemetry).toMatchObject({
      eventType: 'tool:timeout',
      toolName: 'hang_forever',
      toolCallId: 'call-timeout',
      sessionId: 's-timeout',
      timeoutMs: 120,
      attempt: 1,
    });
    expect(events.map((event) => event.type)).toEqual(['tool:started', 'tool:timeout']);
    const timeoutEvent = events.find((event) => event.type === 'tool:timeout');
    expect(timeoutEvent).toMatchObject({
      toolName: 'hang_forever',
      timeoutMs: 120,
      attempt: 1,
    });
  });

  it('uses the default timeout when the tool does not specify one', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 75 });
    const tool: SquadTool = {
      name: 'default_timeout_tool',
      handler: async () => await new Promise(() => undefined),
    };

    const resultPromise = executor.executeTool(tool, {}, {
      sessionId: 's-default',
      toolCallId: 'call-default',
    });

    await vi.advanceTimersByTimeAsync(75);
    const result = await resultPromise;

    expect(result.resultType).toBe('failure');
    expect(result.error).toContain('timed out after 75ms');
    expect(result.toolTelemetry).toMatchObject({
      eventType: 'tool:timeout',
      toolName: 'default_timeout_tool',
      timeoutMs: 75,
    });
  });

  it('retries once after a timeout and succeeds on the next attempt', async () => {
    const events: ToolExecutionEvent[] = [];
    const executor = new ToolExecutor({
      defaultTimeoutMs: 100,
      emitEvent: (event) => events.push(event),
    });

    let attempt = 0;
    const tool: SquadTool = {
      name: 'retry_tool',
      timeoutMs: 100,
      retryOnTimeout: 1,
      handler: async () => {
        attempt += 1;
        if (attempt === 1) {
          return await new Promise(() => undefined);
        }
        return 'recovered';
      },
    };

    const resultPromise = executor.executeTool(tool, {}, {
      sessionId: 's-retry',
      toolCallId: 'call-retry',
    });

    await vi.advanceTimersByTimeAsync(100);
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toBe('recovered');
    expect(attempt).toBe(2);
    expect(events.map((event) => event.type)).toEqual([
      'tool:started',
      'tool:timeout',
      'tool:started',
      'tool:completed',
    ]);
  });

  it('stops retrying after the configured timeout retry budget is exhausted', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 50 });
    const tool: SquadTool = {
      name: 'retry_exhausted',
      timeoutMs: 50,
      retryOnTimeout: 2,
      handler: async () => await new Promise(() => undefined),
    };

    const resultPromise = executor.executeTool(tool, {}, {
      sessionId: 's-retry-fail',
      toolCallId: 'call-retry-fail',
    });

    await vi.advanceTimersByTimeAsync(150);
    const result = await resultPromise;

    expect(result.resultType).toBe('failure');
    expect(result.error).toContain('timed out after 50ms');
  });

  it('keeps multiple simultaneous tool calls isolated when their timeouts differ', async () => {
    const executor = new ToolExecutor({ defaultTimeoutMs: 1_000 });
    const fastTool: SquadTool = {
      name: 'fast_parallel',
      timeoutMs: 20,
      handler: async () => 'fast-result',
    };
    const hangingTool: SquadTool = {
      name: 'hanging_parallel',
      timeoutMs: 40,
      handler: async () => await new Promise(() => undefined),
    };

    const fastPromise = executor.executeTool(fastTool, {}, {
      sessionId: 's-parallel',
      toolCallId: 'call-fast-parallel',
    });
    const hangingPromise = executor.executeTool(hangingTool, {}, {
      sessionId: 's-parallel',
      toolCallId: 'call-hanging-parallel',
    });

    await vi.advanceTimersByTimeAsync(40);
    const [fastResult, hangingResult] = await Promise.all([fastPromise, hangingPromise]);

    expect(fastResult.resultType).toBe('success');
    expect(hangingResult.resultType).toBe('failure');
    expect(hangingResult.error).toContain('timed out after 40ms');
  });

  it('ignores a late tool resolution after a timeout has already been returned', async () => {
    const events: ToolExecutionEvent[] = [];
    const executor = createExecutor(events);
    let resolveLate: ((value: string) => void) | undefined;

    const tool: SquadTool = {
      name: 'late_resolution',
      timeoutMs: 30,
      handler: async () => await new Promise<string>((resolve) => {
        resolveLate = resolve;
      }),
    };

    const resultPromise = executor.executeTool(tool, {}, {
      sessionId: 's-late',
      toolCallId: 'call-late',
    });

    await vi.advanceTimersByTimeAsync(30);
    const result = await resultPromise;
    resolveLate?.('too-late');
    await vi.runAllTimersAsync();

    expect(result.resultType).toBe('failure');
    expect(events.filter((event) => event.type === 'tool:completed')).toHaveLength(0);
  });
});
