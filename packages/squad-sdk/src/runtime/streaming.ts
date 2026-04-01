/**
 * Streaming Event Pipeline
 *
 * Processes streaming events from Copilot SDK sessions including message deltas,
 * reasoning deltas, and usage/cost tracking.
 *
 * @module runtime/streaming
 */

import type { EventBus } from './event-bus.js';
import {
  recordTokenUsage,
  recordTimeToFirstToken,
  recordResponseDuration,
  recordTokensPerSecond,
} from './otel-metrics.js';

// ============================================================================
// Event Types
// ============================================================================

/** A chunk of assistant message content. */
export interface StreamDelta {
  type: 'message_delta';
  sessionId: string;
  agentName?: string;
  content: string;
  /** Monotonically increasing index within the message. */
  index: number;
  timestamp: Date;
}

/** Token usage and cost data for a completed turn. */
export interface UsageEvent {
  type: 'usage';
  sessionId: string;
  agentName?: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Estimated cost in USD (may be 0 if pricing unavailable). */
  estimatedCost: number;
  timestamp: Date;
}

/** A chunk of model reasoning/thinking content. */
export interface ReasoningDelta {
  type: 'reasoning_delta';
  sessionId: string;
  agentName?: string;
  content: string;
  index: number;
  timestamp: Date;
}

/** Union of all streaming event types. */
export type StreamingEvent = StreamDelta | UsageEvent | ReasoningDelta;

// ============================================================================
// Handler Types
// ============================================================================

export type DeltaHandler = (event: StreamDelta) => void | Promise<void>;
export type UsageHandler = (event: UsageEvent) => void | Promise<void>;
export type ReasoningHandler = (event: ReasoningDelta) => void | Promise<void>;
export type BackpressureHandler = (signal: BackpressureSignal) => void | Promise<void>;

export type StreamingEventPriority = 'critical' | 'high' | 'normal' | 'low';

export interface QueuedEvent {
  event: StreamingEvent;
  priority: StreamingEventPriority;
  enqueuedAt: Date;
}

export interface BackpressureSignal {
  level: 'warning' | 'critical';
  queueSize: number;
  capacity: number;
  pendingProducers: number;
  eventType?: StreamingEvent['type'];
  sessionId?: string;
}

export interface StreamingPipelineOptions {
  maxQueueSize?: number;
  highWaterMark?: number;
  priorities?: Partial<Record<StreamingEvent['type'], StreamingEventPriority>>;
}

// ============================================================================
// Usage Summary
// ============================================================================

export interface UsageSummary {
  totalInputTokens: number;
  totalOutputTokens: number;
  estimatedCost: number;
  byAgent: Map<string, AgentUsage>;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
  model: string;
  turnCount: number;
}

// ============================================================================
// StreamingPipeline
// ============================================================================

/**
 * Processes streaming events from SDK sessions.
 *
 * Allows registration of handlers for message deltas, reasoning deltas,
 * and usage events. Aggregates token counts across all active sessions.
 */
export class StreamingPipeline {
  /** Cap usage history to prevent unbounded memory growth in long sessions. */
  static readonly MAX_USAGE_EVENTS = 1000;
  static readonly DEFAULT_MAX_QUEUE_SIZE = 64;
  static readonly DEFAULT_HIGH_WATER_MARK = 48;
  static readonly DEFAULT_PRIORITIES: Record<StreamingEvent['type'], StreamingEventPriority> = {
    usage: 'critical',
    message_delta: 'high',
    reasoning_delta: 'normal',
  };

  private deltaHandlers: Set<DeltaHandler> = new Set();
  private usageHandlers: Set<UsageHandler> = new Set();
  private reasoningHandlers: Set<ReasoningHandler> = new Set();
  private backpressureHandlers: Set<BackpressureHandler> = new Set();
  private attachedSessions: Set<string> = new Set();
  private usageData: UsageEvent[] = [];
  private readonly options: Required<Pick<StreamingPipelineOptions, 'maxQueueSize' | 'highWaterMark'>> & {
    priorities: Record<StreamingEvent['type'], StreamingEventPriority>;
  };
  private readonly queue: Array<QueuedEvent & {
    sequence: number;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private readonly queueWaiters: Array<() => void> = [];
  private processingLoop: Promise<void> | null = null;
  private nextSequence = 0;

  /** Per-session message start timestamps for latency tracking. */
  private messageStartTimes: Map<string, number> = new Map();
  /** Per-session flag tracking whether first token has been recorded. */
  private firstTokenRecorded: Map<string, boolean> = new Map();

  constructor(options: StreamingPipelineOptions = {}) {
    const maxQueueSize = Math.max(1, options.maxQueueSize ?? StreamingPipeline.DEFAULT_MAX_QUEUE_SIZE);
    const highWaterMark = Math.min(
      maxQueueSize,
      Math.max(1, options.highWaterMark ?? Math.min(StreamingPipeline.DEFAULT_HIGH_WATER_MARK, maxQueueSize)),
    );

    this.options = {
      maxQueueSize,
      highWaterMark,
      priorities: {
        ...StreamingPipeline.DEFAULT_PRIORITIES,
        ...options.priorities,
      },
    };
  }

  /** Register a handler for message deltas. */
  onDelta(handler: DeltaHandler): () => void {
    this.deltaHandlers.add(handler);
    return () => this.deltaHandlers.delete(handler);
  }

  /** Register a handler for token usage/cost data. */
  onUsage(handler: UsageHandler): () => void {
    this.usageHandlers.add(handler);
    return () => this.usageHandlers.delete(handler);
  }

  /** Register a handler for reasoning deltas. */
  onReasoning(handler: ReasoningHandler): () => void {
    this.reasoningHandlers.add(handler);
    return () => this.reasoningHandlers.delete(handler);
  }

  /** Register a handler for queue backpressure signals. */
  onBackpressure(handler: BackpressureHandler): () => void {
    this.backpressureHandlers.add(handler);
    return () => this.backpressureHandlers.delete(handler);
  }

  /**
   * Mark the start of a new message for a session.
   * Call this before sending a message to enable TTFT and duration tracking.
   */
  markMessageStart(sessionId: string): void {
    this.messageStartTimes.set(sessionId, Date.now());
    this.firstTokenRecorded.set(sessionId, false);
  }

  /** Wire up handlers to a session's event stream. */
  attachToSession(sessionId: string): void {
    if (this.attachedSessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} is already attached`);
    }
    this.attachedSessions.add(sessionId);
  }

  /** Clean up handlers for a session. */
  detachFromSession(sessionId: string): void {
    this.attachedSessions.delete(sessionId);
  }

  /** Check whether a session is currently attached. */
  isAttached(sessionId: string): boolean {
    return this.attachedSessions.has(sessionId);
  }

  /** Returns all currently attached session IDs. */
  getAttachedSessions(): ReadonlySet<string> {
    return this.attachedSessions;
  }

  /**
   * Process an incoming streaming event.
   * Dispatches to the correct set of handlers based on event type.
   */
  async processEvent(event: StreamingEvent): Promise<void> {
    if (!this.attachedSessions.has(event.sessionId)) {
      return; // Ignore events from unattached sessions
    }

    const queued = this.enqueue(event);
    this.ensureProcessingLoop();
    await queued;
  }

  /** Aggregate token counts and cost across all sessions. */
  getUsageSummary(): UsageSummary {
    const byAgent = new Map<string, AgentUsage>();
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let estimatedCost = 0;

    for (const event of this.usageData) {
      totalInputTokens += event.inputTokens;
      totalOutputTokens += event.outputTokens;
      estimatedCost += event.estimatedCost;

      const agentKey = event.agentName ?? 'unknown';
      const existing = byAgent.get(agentKey);
      if (existing) {
        existing.inputTokens += event.inputTokens;
        existing.outputTokens += event.outputTokens;
        existing.estimatedCost += event.estimatedCost;
        existing.turnCount += 1;
        existing.model = event.model; // keep latest model
      } else {
        byAgent.set(agentKey, {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          estimatedCost: event.estimatedCost,
          model: event.model,
          turnCount: 1,
        });
      }
    }

    return { totalInputTokens, totalOutputTokens, estimatedCost, byAgent };
  }

  /** Remove all handlers and detach all sessions. */
  clear(): void {
    this.deltaHandlers.clear();
    this.usageHandlers.clear();
    this.reasoningHandlers.clear();
    this.backpressureHandlers.clear();
    this.attachedSessions.clear();
    this.usageData = [];
    this.messageStartTimes.clear();
    this.firstTokenRecorded.clear();
    while (this.queueWaiters.length > 0) {
      this.queueWaiters.shift()?.();
    }
    while (this.queue.length > 0) {
      this.queue.shift()?.reject(new Error('Streaming pipeline cleared before queued event could be processed'));
    }
  }

  // ---------- Private ----------

  private async enqueue(event: StreamingEvent): Promise<void> {
    while (this.queue.length >= this.options.maxQueueSize) {
      await this.emitBackpressure({
        level: 'critical',
        queueSize: this.queue.length,
        capacity: this.options.maxQueueSize,
        pendingProducers: this.queueWaiters.length + 1,
        eventType: event.type,
        sessionId: event.sessionId,
      });

      await new Promise<void>((resolve) => {
        this.queueWaiters.push(resolve);
      });
    }

    const priority = this.resolvePriority(event.type);

    const completion = new Promise<void>((resolve, reject) => {
      const queuedEvent = {
        event,
        priority,
        enqueuedAt: new Date(),
        sequence: this.nextSequence++,
        resolve,
        reject,
      };

      this.insertQueuedEvent(queuedEvent);
    });

    if (this.queue.length >= this.options.highWaterMark) {
      await this.emitBackpressure({
        level: this.queue.length >= this.options.maxQueueSize ? 'critical' : 'warning',
        queueSize: this.queue.length,
        capacity: this.options.maxQueueSize,
        pendingProducers: this.queueWaiters.length,
        eventType: event.type,
        sessionId: event.sessionId,
      });
    }

    return completion;
  }

  private ensureProcessingLoop(): void {
    if (this.processingLoop) {
      return;
    }

    this.processingLoop = this.drainQueue().finally(() => {
      this.processingLoop = null;
      if (this.queue.length > 0) {
        this.ensureProcessingLoop();
      }
    });
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const queued = this.queue.shift();
      if (!queued) {
        return;
      }

      this.queueWaiters.shift()?.();

      try {
        await this.dispatchQueuedEvent(queued.event);
        queued.resolve();
      } catch (error) {
        queued.reject(error);
      }
    }
  }

  private insertQueuedEvent(queuedEvent: QueuedEvent & {
    sequence: number;
    resolve: () => void;
    reject: (error: unknown) => void;
  }): void {
    const insertIndex = this.queue.findIndex((candidate) => {
      const priorityDiff = this.priorityWeight(candidate.priority) - this.priorityWeight(queuedEvent.priority);
      if (priorityDiff > 0) {
        return false;
      }
      if (priorityDiff < 0) {
        return true;
      }
      return candidate.sequence > queuedEvent.sequence;
    });

    if (insertIndex === -1) {
      this.queue.push(queuedEvent);
      return;
    }

    this.queue.splice(insertIndex, 0, queuedEvent);
  }

  private resolvePriority(eventType: StreamingEvent['type']): StreamingEventPriority {
    return this.options.priorities[eventType] ?? 'normal';
  }

  private priorityWeight(priority: StreamingEventPriority): number {
    switch (priority) {
      case 'critical':
        return 4;
      case 'high':
        return 3;
      case 'normal':
        return 2;
      case 'low':
        return 1;
    }
  }

  private async emitBackpressure(signal: BackpressureSignal): Promise<void> {
    for (const handler of this.backpressureHandlers) {
      try {
        const result = handler(signal);
        if (result instanceof Promise) {
          await result;
        }
      } catch {
        // Isolate backpressure handler errors
      }
    }
  }

  private async dispatchQueuedEvent(event: StreamingEvent): Promise<void> {
    switch (event.type) {
      case 'message_delta':
        // Record TTFT on first delta (index === 0) for this message
        if (event.index === 0 && !this.firstTokenRecorded.get(event.sessionId)) {
          this.firstTokenRecorded.set(event.sessionId, true);
          const startTime = this.messageStartTimes.get(event.sessionId);
          if (startTime !== undefined) {
            recordTimeToFirstToken(Date.now() - startTime);
          }
        }
        await this.dispatchDelta(event);
        break;
      case 'usage': {
        this.usageData.push(event);
        // Evict oldest events when history exceeds cap (FIFO)
        if (this.usageData.length > StreamingPipeline.MAX_USAGE_EVENTS) {
          this.usageData = this.usageData.slice(-StreamingPipeline.MAX_USAGE_EVENTS);
        }
        await this.dispatchUsage(event);
        recordTokenUsage(event);
        // Record response duration and tokens/sec when usage arrives
        const msgStart = this.messageStartTimes.get(event.sessionId);
        if (msgStart !== undefined) {
          const durationMs = Date.now() - msgStart;
          recordResponseDuration(durationMs);
          if (durationMs > 0 && event.outputTokens > 0) {
            recordTokensPerSecond((event.outputTokens / durationMs) * 1000);
          }
          this.messageStartTimes.delete(event.sessionId);
          this.firstTokenRecorded.delete(event.sessionId);
        }
        break;
      }
      case 'reasoning_delta':
        await this.dispatchReasoning(event);
        break;
    }
  }

  private async dispatchDelta(event: StreamDelta): Promise<void> {
    for (const handler of this.deltaHandlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) await result;
      } catch {
        // Isolate handler errors
      }
    }
  }

  private async dispatchUsage(event: UsageEvent): Promise<void> {
    for (const handler of this.usageHandlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) await result;
      } catch {
        // Isolate handler errors
      }
    }
  }

  private async dispatchReasoning(event: ReasoningDelta): Promise<void> {
    for (const handler of this.reasoningHandlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) await result;
      } catch {
        // Isolate handler errors
      }
    }
  }
}
