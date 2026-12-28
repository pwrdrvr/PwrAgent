import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isThreadSnoozed, isThreadWoken } from "@pwragent/shared/contracts/thread-snooze";
import {
  MAX_SNOOZE_TIMER_DELAY_MS,
  nextSnoozeWakeSchedule,
  useSnoozeWakeClock,
  type SnoozeWakeTimerHost,
} from "../snooze-wake-clock";

afterEach(cleanup);

function createFakeTimerHost(initialNow: number) {
  let currentNow = initialNow;
  let nextHandle = 1;
  const active = new Map<number, { callback: () => void; delayMs: number; fireAt: number }>();
  const visibilityListeners = new Set<() => void>();
  let peakActiveTimers = 0;

  const host: SnoozeWakeTimerHost = {
    now: () => currentNow,
    setTimeout: (callback, delayMs) => {
      const handle = nextHandle++;
      active.set(handle, { callback, delayMs, fireAt: currentNow + delayMs });
      peakActiveTimers = Math.max(peakActiveTimers, active.size);
      return handle;
    },
    clearTimeout: (handle) => {
      active.delete(handle as number);
    },
    subscribeVisibility: (listener) => {
      visibilityListeners.add(listener);
      return () => {
        visibilityListeners.delete(listener);
      };
    },
  };

  return {
    host,
    activeCount: () => active.size,
    peakActiveTimers: () => peakActiveTimers,
    currentTimer: () => [...active.values()][0],
    advanceTo: (nextNow: number) => {
      currentNow = nextNow;
      for (const [handle, entry] of [...active]) {
        if (entry.fireAt <= currentNow) {
          active.delete(handle);
          entry.callback();
        }
      }
    },
    /** The pending timer fires while the wall clock reads `wallNow`. */
    fireAt: (wallNow: number) => {
      currentNow = wallNow;
      const [handle, entry] = [...active][0]!;
      active.delete(handle);
      entry.callback();
    },
    triggerVisibility: (nextNow: number) => {
      currentNow = nextNow;
      for (const listener of [...visibilityListeners]) listener();
    },
  };
}

describe("Single renderer snooze wake clock", () => {
  // The timer is monotonic and the wake is wall time, so a timer can fire
  // early. Nothing else runs then: the wake came only if the window was hidden
  // and shown again.
  it.each([
    ["a wake past the browser's longest delay", MAX_SNOOZE_TIMER_DELAY_MS + 5_000, 0],
    ["the wall clock moving back", 60_000, 10_000],
  ])("still wakes after %s", (_, wakeAt, movedBack) => {
    const fake = createFakeTimerHost(0);
    const onWake = vi.fn();
    const wakeTimestamps = [wakeAt];
    const { result } = renderHook(() => useSnoozeWakeClock({ wakeTimestamps, onWake, host: fake.host }));
    act(() => { fake.fireAt(fake.currentTimer()!.delayMs - movedBack); });
    expect(onWake).not.toHaveBeenCalled();
    expect(fake.activeCount()).toBe(1);
    act(() => { fake.advanceTo(wakeAt); });
    expect(onWake).toHaveBeenCalledExactlyOnceWith(wakeAt);
    expect(result.current).toBe(wakeAt);
    expect(fake.activeCount()).toBe(0);
  });

  it("always schedules the exact earliest future wake clamped to browser max delay", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 0, max: 5_000_000_000 }), { maxLength: 40 }),
      fc.integer({ min: 0, max: 5_000_000_000 }),
      (timestamps, now) => {
        const future = timestamps.filter((t) => t > now);
        const schedule = nextSnoozeWakeSchedule(timestamps, now);
        if (future.length === 0) {
          expect(schedule).toBeUndefined();
        } else {
          const earliest = Math.min(...future);
          expect(schedule).toEqual({
            wakeAt: earliest,
            delayMs: Math.min(earliest - now, MAX_SNOOZE_TIMER_DELAY_MS),
          });
        }
      },
    ), {
      numRuns: 5,
      examples: [
        [[], 1_000],
        [[500, 1_000], 1_000],
        [[5_000, 2_000, 3_000], 1_000],
        [[1_000 + MAX_SNOOZE_TIMER_DELAY_MS + 99_999], 1_000],
      ],
    });
  });

  it("maintains at most one active timer across arbitrary snooze schedules, wakes in order with zero writes, and derives Woke from seenAt", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1_100, max: 100_000 }), { minLength: 1, maxLength: 8 }),
      (wakeTimes) => {
        const sorted = [...wakeTimes].sort((a, b) => a - b);
        const fake = createFakeTimerHost(1_000);
        const onWake = vi.fn();
        const writes = vi.fn();

        const { result, unmount } = renderHook(() =>
          useSnoozeWakeClock({ wakeTimestamps: wakeTimes, onWake, host: fake.host }),
        );

        for (let index = 0; index < sorted.length; index += 1) {
          const targetWake = sorted[index]!;
          expect(fake.activeCount()).toBe(1);
          expect(fake.peakActiveTimers()).toBe(1);
          expect(fake.currentTimer()?.fireAt).toBe(targetWake);

          // Before firing: still snoozed, not woken.
          expect(isThreadSnoozed({ snoozedUntil: targetWake }, result.current)).toBe(true);
          expect(isThreadWoken({ snoozedUntil: targetWake, inbox: { inInbox: false, lastSeenAt: 900 } }, result.current)).toBe(false);

          act(() => {
            fake.advanceTo(targetWake);
          });

          expect(result.current).toBe(targetWake);
          expect(onWake).toHaveBeenCalledTimes(index + 1);
          expect(writes).not.toHaveBeenCalled();

          // At wake: no longer snoozed; Woke marker shown while seenAt < snoozedUntil and cleared once seenAt >= snoozedUntil.
          expect(isThreadSnoozed({ snoozedUntil: targetWake }, result.current)).toBe(false);
          expect(isThreadWoken({ snoozedUntil: targetWake, inbox: { inInbox: false, lastSeenAt: targetWake - 1 } }, result.current)).toBe(true);
          expect(isThreadWoken({ snoozedUntil: targetWake, inbox: { inInbox: false, lastSeenAt: targetWake } }, result.current)).toBe(false);
        }

        // All threads awake: zero timers remain scheduled.
        expect(fake.activeCount()).toBe(0);
        expect(fake.peakActiveTimers()).toBe(1);
        unmount();
      },
    ), {
      numRuns: 5,
      examples: [
        [[2_000]],
        [[5_000, 2_000, 3_500]],
        [[1_100, 1_101, 10_000]],
      ],
    });
  });

  it("schedules zero timers when no threads are snoozed in the future", () => {
    const fake = createFakeTimerHost(5_000);
    const onWake = vi.fn();
    const { unmount } = renderHook(() =>
      useSnoozeWakeClock({ wakeTimestamps: [1_000, 5_000], onWake, host: fake.host }),
    );
    expect(fake.activeCount()).toBe(0);
    expect(fake.peakActiveTimers()).toBe(0);
    expect(onWake).not.toHaveBeenCalled();
    unmount();
  });

  it("wakes immediately on visibilitychange after host sleep", () => {
    const fake = createFakeTimerHost(1_000);
    const onWake = vi.fn();
    const { result, unmount } = renderHook(() =>
      useSnoozeWakeClock({ wakeTimestamps: [10_000], onWake, host: fake.host }),
    );
    expect(fake.activeCount()).toBe(1);
    act(() => {
      fake.triggerVisibility(12_000);
    });
    expect(result.current).toBe(12_000);
    expect(onWake).toHaveBeenCalledWith(12_000);
    expect(fake.activeCount()).toBe(0);
    unmount();
  });

  // Finding #1: clockNow catches up when new snoozes arrive hours later or on visibility resume before wake.
  it("advances clockNow when wakeTimestamps changes after idle time and on visibility resume before wake", () => {
    const fake = createFakeTimerHost(1_000);
    const onWake = vi.fn();
    const { result, rerender, unmount } = renderHook(
      ({ wakeTimestamps }: { wakeTimestamps: readonly number[] }) =>
        useSnoozeWakeClock({ wakeTimestamps, onWake, host: fake.host }),
      { initialProps: { wakeTimestamps: [] as readonly number[] } },
    );
    expect(result.current).toBe(1_000);
    expect(fake.activeCount()).toBe(0);

    // Two hours pass with no snoozed threads, then a new thread is snoozed for 1 hour ahead.
    act(() => {
      fake.advanceTo(7_201_000);
    });
    rerender({ wakeTimestamps: [10_801_000] });
    expect(result.current).toBe(7_201_000);
    expect(onWake).not.toHaveBeenCalled();
    expect(fake.activeCount()).toBe(1);

    // Visibility resumes 30 minutes later (still before wake): clockNow advances without firing onWake.
    act(() => {
      fake.triggerVisibility(9_001_000);
    });
    expect(result.current).toBe(9_001_000);
    expect(onWake).not.toHaveBeenCalled();
    unmount();
  });
});
