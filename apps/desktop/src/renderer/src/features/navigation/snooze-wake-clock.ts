import { useEffect, useMemo, useRef, useState } from "react";
import { earliestNextSnoozeWakeAt } from "@pwragent/shared/contracts/thread-snooze";

/** Browser setTimeout clamps signed 32-bit delays (~24.8 days). */
export const MAX_SNOOZE_TIMER_DELAY_MS = 2_147_483_647;

export type SnoozeWakeTimerHandle = number | ReturnType<typeof setTimeout>;

export type SnoozeWakeTimerHost = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): SnoozeWakeTimerHandle;
  clearTimeout(handle: SnoozeWakeTimerHandle): void;
  subscribeVisibility?(listener: () => void): () => void;
};

const defaultHost: SnoozeWakeTimerHost = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
  subscribeVisibility: (listener) => {
    if (typeof document === "undefined") return () => {};
    const handleVisibility = () => {
      if (document.visibilityState === "visible") listener();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  },
};

/**
 * Pure schedule for the single renderer snooze wake clock.
 * Returns `undefined` when no snoozed thread has a wake time in the future
 * (so zero timers are scheduled), or the exact clamped delay until the
 * earliest future wake time.
 */
export function nextSnoozeWakeSchedule(
  timestamps: Iterable<number | undefined>,
  now: number,
): { wakeAt: number; delayMs: number } | undefined {
  const wakeAt = earliestNextSnoozeWakeAt(timestamps, now);
  if (wakeAt === undefined) return undefined;
  return {
    wakeAt,
    delayMs: Math.min(Math.max(0, wakeAt - now), MAX_SNOOZE_TIMER_DELAY_MS),
  };
}

/**
 * Single renderer wake clock for all snoozed threads in the sidebar.
 *
 * Schedules at most ONE timer for the earliest upcoming `snoozedUntil` (or
 * directory `nextSnoozeWakeAt`). Waking writes nothing: it advances the
 * renderer's `now` snapshot and notifies the caller to refresh read-only
 * projections.
 */
export function useSnoozeWakeClock(params: {
  wakeTimestamps: readonly number[];
  onWake?: (now: number) => void;
  host?: SnoozeWakeTimerHost;
}): number {
  const host = params.host ?? defaultHost;
  const [clockNow, setClockNow] = useState<number>(() => host.now());
  const onWakeRef = useRef(params.onWake);
  onWakeRef.current = params.onWake;

  const schedule = useMemo(
    () => nextSnoozeWakeSchedule(params.wakeTimestamps, clockNow),
    [params.wakeTimestamps, clockNow],
  );
  const nextWakeAt = schedule?.wakeAt;

  // Keep `clockNow` fresh whenever the tracked snooze set changes (e.g. a new
  // snooze is added hours after mount) so relative wake labels and wake
  // scheduling do not lag behind wall-clock time.
  useEffect(() => {
    if (params.wakeTimestamps.length === 0) return;
    const now = host.now();
    setClockNow((prev) => (now > prev ? now : prev));
  }, [host, params.wakeTimestamps]);

  useEffect(() => {
    if (nextWakeAt === undefined) return;
    const now = host.now();
    if (now >= nextWakeAt) {
      setClockNow(now);
      onWakeRef.current?.(now);
      return;
    }
    let handle: SnoozeWakeTimerHandle;
    // A timer can fire before its wake: past the clamp, or after the wall clock
    // moved back. `nextWakeAt` is unchanged then, so this effect would not run
    // again, and the wake would never come unless the timer arms itself.
    const arm = (from: number): void => {
      const delayMs = Math.min(Math.max(0, nextWakeAt - from), MAX_SNOOZE_TIMER_DELAY_MS);
      handle = host.setTimeout(() => {
        const firedAt = host.now();
        setClockNow(firedAt);
        if (firedAt >= nextWakeAt) onWakeRef.current?.(firedAt);
        else arm(firedAt);
      }, delayMs);
    };
    arm(now);
    const unsubscribeVisibility = host.subscribeVisibility?.(() => {
      const resumedAt = host.now();
      setClockNow((prev) => (resumedAt > prev ? resumedAt : prev));
      if (resumedAt >= nextWakeAt) {
        onWakeRef.current?.(resumedAt);
      }
    });
    return () => {
      host.clearTimeout(handle);
      unsubscribeVisibility?.();
    };
  }, [host, nextWakeAt]);

  return clockNow;
}
