import type {
  SquadSession,
  SquadSessionEvent,
  SquadSessionEventHandler,
  SquadSessionEventType,
} from './types.js';

export interface StreamingPipelineObserver {
  onEvent?: (event: SquadSessionEvent) => void | Promise<void>;
}

export interface StreamingPipelineOptions {
  completionEvents?: SquadSessionEventType[];
  timeoutMs?: number;
  noEventGraceMs?: number;
}

const DEFAULT_COMPLETION_EVENTS: SquadSessionEventType[] = ['turn_end', 'idle', 'error', 'assistant_error'];
const DEFAULT_NO_EVENT_GRACE_MS = 100;

/**
 * Buffers streamed session events behind a single async queue and waits for the
 * stream to finish before returning control to the caller.
 */
export class StreamingPipeline {
  private readonly listeners = new Map<SquadSessionEventType, SquadSessionEventHandler>();
  private readonly completionEvents: Set<SquadSessionEventType>;
  private readonly timeoutMs: number;
  private readonly noEventGraceMs: number;
  private readonly queue: Array<() => Promise<void>> = [];
  private drainPromise: Promise<void> | null = null;
  private completed = false;
  private observedEvent = false;
  private readonly completionPromise: Promise<void>;
  private readonly resolveCompletion: () => void;
  private readonly firstEventPromise: Promise<void>;
  private readonly resolveFirstEvent: () => void;

  constructor(
    private readonly session: SquadSession,
    private readonly observer: StreamingPipelineObserver = {},
    options: StreamingPipelineOptions = {},
  ) {
    this.completionEvents = new Set(options.completionEvents ?? DEFAULT_COMPLETION_EVENTS);
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.noEventGraceMs = options.noEventGraceMs ?? DEFAULT_NO_EVENT_GRACE_MS;

    let resolveCompletion: () => void = () => undefined;
    this.completionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    this.resolveCompletion = resolveCompletion;

    let resolveFirstEvent: () => void = () => undefined;
    this.firstEventPromise = new Promise<void>((resolve) => {
      resolveFirstEvent = resolve;
    });
    this.resolveFirstEvent = resolveFirstEvent;
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    this.attach();

    try {
      const result = await operation();
      await this.waitForCompletion();
      await this.flush();
      return result;
    } finally {
      this.dispose();
    }
  }

  private attach(): void {
    const eventTypes: SquadSessionEventType[] = [
      'message_delta',
      'reasoning_delta',
      'usage',
      'turn_end',
      'idle',
      'error',
      'assistant_error',
      'streaming_delta',
    ];

    for (const eventType of eventTypes) {
      const handler: SquadSessionEventHandler = (event) => {
        this.markObservedEvent();

        this.enqueue(async () => {
          await this.observer.onEvent?.(event);
        });

        if (this.completionEvents.has(event.type)) {
          this.markCompleted();
        }
      };

      this.listeners.set(eventType, handler);
      this.session.on(eventType, handler);
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue.push(task);

    if (!this.drainPromise) {
      this.drainPromise = this.drainQueue();
    }
  }

  private async drainQueue(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        if (!task) {
          continue;
        }

        try {
          await task();
        } catch {
          // Downstream observer errors must not break the stream.
        }
      }
    } finally {
      this.drainPromise = null;
      if (this.queue.length > 0) {
        this.drainPromise = this.drainQueue();
      }
    }
  }

  private async waitForCompletion(): Promise<void> {
    if (this.completed) {
      return;
    }

    if (!this.observedEvent) {
      await Promise.race([
        this.firstEventPromise,
        new Promise<void>((resolve) => {
          setTimeout(resolve, this.noEventGraceMs);
        }),
      ]);

      if (!this.observedEvent) {
        this.markCompleted();
        return;
      }

      if (this.completed) {
        return;
      }
    }

    await Promise.race([
      this.completionPromise,
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Timed out after ${this.timeoutMs}ms waiting for streamed completion events.`));
        }, this.timeoutMs);
      }),
    ]);
  }

  private async flush(): Promise<void> {
    while (this.drainPromise) {
      await this.drainPromise;
    }
  }

  private markCompleted(): void {
    if (this.completed) {
      return;
    }

    this.completed = true;
    this.resolveCompletion();
  }

  private markObservedEvent(): void {
    if (this.observedEvent) {
      return;
    }

    this.observedEvent = true;
    this.resolveFirstEvent();
  }

  private dispose(): void {
    for (const [eventType, handler] of this.listeners) {
      try {
        this.session.off(eventType, handler);
      } catch {
        // Best-effort listener cleanup only.
      }
    }

    this.listeners.clear();
    this.markCompleted();
  }
}