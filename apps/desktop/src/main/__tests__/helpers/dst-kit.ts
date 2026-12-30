import type fc from "fast-check";
import { vi } from "vitest";

/**
 * Deterministic virtual clock backed by a `Date.now` spy.
 * Supports both forward advancement and backward clock jumps (e.g. NTP/sleep
 * adjustments like #5053) while keeping simulation runs reproducible by seed.
 *
 * `monotonic` stands in for `performance.now()`: elapsed time moves it, wall
 * clock changes (`jump`, `set`) do not. Pass it to any seam that production
 * feeds from `performance.now()`, such as a PWF3 `Session`. It does not spy on
 * `performance.now` itself.
 */
export interface SimulatedClock {
  now: () => number;
  monotonic: () => number;
  advance: (deltaMs: number) => number;
  jump: (deltaMs: number) => number;
  set: (timestampMs: number) => number;
  restore: () => void;
}

export function createSimulatedClock(initialMs = 1_700_000_000_000): SimulatedClock {
  let currentMs = initialMs;
  let monotonicMs = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => currentMs);
  return {
    now: () => currentMs,
    monotonic: () => monotonicMs,
    advance: (deltaMs: number) => {
      const elapsed = Math.max(0, deltaMs);
      currentMs += elapsed;
      monotonicMs += elapsed;
      return currentMs;
    },
    jump: (deltaMs: number) => {
      currentMs += deltaMs;
      return currentMs;
    },
    set: (timestampMs: number) => {
      currentMs = timestampMs;
      return currentMs;
    },
    restore: () => {
      spy.mockRestore();
    },
  };
}

/**
 * Deterministic fault-injecting channel for single-process DST over in-memory
 * transports (Federation peers, IPC links, provider streams).
 *
 * Callers drive arbitrary reordering (`take(pick)`), duplication (`peek(pick)`),
 * and packet loss (`drop(pick)`) purely from generated fast-check inputs.
 */
export class SimulatedEnvelopeQueue<T> {
  private readonly items: T[] = [];

  get size(): number {
    return this.items.length;
  }

  enqueue(item: T): void {
    this.items.push(item);
  }

  take(pick: number): T | undefined {
    if (this.items.length === 0) return undefined;
    const index = Math.abs(Math.trunc(pick)) % this.items.length;
    return this.items.splice(index, 1)[0];
  }

  peek(pick: number): T | undefined {
    if (this.items.length === 0) return undefined;
    const index = Math.abs(Math.trunc(pick)) % this.items.length;
    return this.items[index];
  }

  drop(pick: number): T | undefined {
    return this.take(pick);
  }

  clear(): void {
    this.items.length = 0;
  }
}

/**
 * Drain `fc.scheduler` leaf tasks interleaved with macrotask turns until
 * `done()` holds. Avoids `scheduler.waitFor` deadlocks when a scheduled
 * function awaits another scheduled task.
 */
export async function drainSchedulerUntil(
  scheduler: fc.Scheduler,
  done: () => boolean,
  maxSteps = 400,
): Promise<void> {
  for (let step = 0; step < maxSteps && !done(); step += 1) {
    if (scheduler.count() > 0) {
      await scheduler.waitOne();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (!done()) {
    throw new Error(`DST scheduler timed out draining tasks after ${maxSteps} steps`);
  }
}

/**
 * Resolve fast-check `numRuns` for DST suites: defaults to a cheap CI-safe
 * budget (`<= 100` and `< 200 ms`/file) while allowing wider local or scheduled
 * sweeps via `MBT_RUNS=500` without editing test files.
 */
export function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}
