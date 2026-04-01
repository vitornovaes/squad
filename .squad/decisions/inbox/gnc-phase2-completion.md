# GNC Phase 2 Completion — Streaming Backpressure + Memory Cleanup

## Scope completed

GNC implemented the Phase 2 runtime hardening work in the SDK adapter/runtime layer:

- bounded streaming queue with producer backpressure
- priority-aware queue ordering for streaming events
- backpressure signaling hooks for observability and adaptive control
- deterministic session listener cleanup with weak handler tracking
- active session tracking and max concurrent session enforcement
- tracked-session teardown on `disconnect()` and `forceDisconnect()`

## Implementation details

### Streaming backpressure

Implemented in `packages/squad-sdk/src/runtime/streaming.ts`.

- Added `StreamingPipelineOptions` with:
  - `maxQueueSize`
  - `highWaterMark`
  - `priorities`
- Added bounded internal queue and pending producer waiters.
- Added `onBackpressure()` hook with `BackpressureSignal` payload:
  - `level`
  - `queueSize`
  - `capacity`
  - `pendingProducers`
  - `eventType`
  - `sessionId`
- Default priority map:
  - `usage` → `critical`
  - `message_delta` → `high`
  - `reasoning_delta` → `normal`
- Queue insertion is stable within equal priority via sequence numbering.
- Behavior is throttling, not dropping: producers wait when queue capacity is exhausted.

### Memory / cleanup hardening

Implemented in `packages/squad-sdk/src/adapter/client.ts`.

- Replaced strong listener tracking map with `WeakMap<SquadSessionEventHandler, Map<string, () => void>>`.
- Added deterministic unsubscribe tracking via `activeUnsubscribers`.
- Added idempotent close semantics to session adapter.
- Added `releaseListeners()` for teardown before session destruction.
- Added `maxConcurrentSessions` client option.
- Added active session registry in `SquadClient`.
- Added capacity guard before create/resume.
- Added automatic removal from registry when wrapped session closes.
- Added tracked-session disposal during `disconnect()` and `forceDisconnect()`.

## Verification completed

Targeted regression coverage added under root `test/adapter/`:

- `backpressure.test.ts`
  - queue fills without dropping events
  - higher-priority queued deltas overtake lower-priority reasoning work
  - backpressure signals emit while producers are throttled
- `cleanup.test.ts`
  - listener unsubs run on session close
  - pool limit enforced and freed on close
  - tracked sessions are destroyed on `disconnect()`
  - tracked sessions are destroyed on `forceDisconnect()`

Targeted new tests passed during implementation.

## Phase 6 benchmark guidance

Phase 6 should measure the runtime under sustained concurrent streaming load with queue pressure.

### Throughput

Measure:

- events/sec processed by `StreamingPipeline`
- message_delta/sec and reasoning_delta/sec independently
- end-to-end session completions/sec under mixed workloads

### Latency

Measure:

- queue wait time before dispatch
- time-to-first-token under load
- full response duration under load
- latency difference between high-priority and lower-priority events once queueing begins

### Memory

Measure:

- steady-state heap under long-lived streaming sessions
- heap growth across repeated create/resume/close/disconnect cycles
- retained listener/subscriber count before and after session teardown
- active session count vs configured `maxConcurrentSessions`

### Load scenarios

Run at minimum:

1. single hot session with reasoning + delta bursts
2. many concurrent sessions near pool capacity
3. disconnect/reconnect churn with active sessions
4. pathological queue pressure where producers outpace consumers

### Success criteria to validate

- no event loss under bounded queue throttling
- priority ordering preserved under contention
- no unbounded queue growth
- no retained listeners after close/disconnect/forceDisconnect
- pool capacity errors happen deterministically instead of leaking resources

## Compatibility note for EECOM / future StreamingPipeline work

This Phase 2 implementation is compatible with future pipeline extraction/refinement as long as the following behaviors are preserved:

- bounded queue semantics remain throttle-based, not drop-based
- `BackpressureSignal` remains available or a compatible replacement is provided
- priority ordering stays stable for equal-priority items
- disconnect paths continue to own teardown of tracked sessions and listeners
