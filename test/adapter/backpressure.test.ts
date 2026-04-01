import { beforeEach, describe, expect, it } from 'vitest';
import {
  StreamingPipeline,
  type ReasoningDelta,
  type StreamDelta,
  type BackpressureSignal,
} from '../../packages/squad-sdk/src/runtime/streaming.ts';

describe('StreamingPipeline — Backpressure', () => {
  let pipeline: StreamingPipeline;

  beforeEach(() => {
    pipeline = new StreamingPipeline({
      maxQueueSize: 1,
      highWaterMark: 1,
    });
    pipeline.attachToSession('session-1');
  });

  it('applies backpressure when the bounded queue is full instead of dropping events', async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];

    pipeline.onDelta(async (event) => {
      started.push(event.content);
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
    });

    const first = pipeline.processEvent(makeDelta('session-1', 'first'));
    await waitFor(() => started.length === 1);

    const second = pipeline.processEvent(makeDelta('session-1', 'second'));
    const third = pipeline.processEvent(makeDelta('session-1', 'third'));

    let thirdSettled = false;
    void third.finally(() => {
      thirdSettled = true;
    });

    await Promise.resolve();
    expect(started).toEqual(['first']);
    expect(thirdSettled).toBe(false);

    releases.shift()?.();
    await waitFor(() => started.includes('second'));
    expect(thirdSettled).toBe(false);

    releases.shift()?.();
    await waitFor(() => started.includes('third'));

    releases.shift()?.();
    await Promise.all([first, second, third]);
    expect(started).toEqual(['first', 'second', 'third']);
  });

  it('prioritizes queued message deltas ahead of lower-priority reasoning deltas', async () => {
    pipeline = new StreamingPipeline({
      maxQueueSize: 2,
      highWaterMark: 1,
    });
    pipeline.attachToSession('session-1');

    const order: string[] = [];
    let releaseFirstReasoning: (() => void) | undefined;

    pipeline.onReasoning(async (event) => {
      order.push(`reasoning:${event.content}`);
      if (event.content === 'slow') {
        await new Promise<void>((resolve) => {
          releaseFirstReasoning = resolve;
        });
      }
    });

    pipeline.onDelta((event) => {
      order.push(`delta:${event.content}`);
    });

    const first = pipeline.processEvent(makeReasoning('session-1', 'slow'));
    await waitFor(() => order.length === 1);

    const queuedReasoning = pipeline.processEvent(makeReasoning('session-1', 'later'));
    const queuedDelta = pipeline.processEvent(makeDelta('session-1', 'urgent'));

    releaseFirstReasoning?.();

    await Promise.all([first, queuedReasoning, queuedDelta]);
    expect(order).toEqual([
      'reasoning:slow',
      'delta:urgent',
      'reasoning:later',
    ]);
  });

  it('emits backpressure signals while producers are throttled', async () => {
    const signals: BackpressureSignal[] = [];
    const releaseHandlers: Array<() => void> = [];
    pipeline.onBackpressure((signal) => {
      signals.push(signal);
    });

    pipeline.onDelta(async () => {
      await new Promise<void>((resolve) => {
        releaseHandlers.push(resolve);
      });
    });

    const first = pipeline.processEvent(makeDelta('session-1', 'first'));
    await waitFor(() => releaseHandlers.length === 1);

    const second = pipeline.processEvent(makeDelta('session-1', 'second'));
    const third = pipeline.processEvent(makeDelta('session-1', 'third'));

    await waitFor(() => signals.length > 0);
    expect(signals.some((signal) => signal.level === 'critical')).toBe(true);
    expect(signals.at(-1)).toMatchObject({
      capacity: 1,
      pendingProducers: 1,
    });

    releaseHandlers.shift()?.();
    await waitFor(() => releaseHandlers.length === 1);
    releaseHandlers.shift()?.();
    await waitFor(() => releaseHandlers.length === 1);
    releaseHandlers.shift()?.();
    await Promise.all([first, second, third]);
  });
});

function makeDelta(sessionId: string, content: string, index = 0): StreamDelta {
  return {
    type: 'message_delta',
    sessionId,
    content,
    index,
    timestamp: new Date(),
  };
}

function makeReasoning(sessionId: string, content: string, index = 0): ReasoningDelta {
  return {
    type: 'reasoning_delta',
    sessionId,
    content,
    index,
    timestamp: new Date(),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 250): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}