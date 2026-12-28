import { useMemo } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadCheckIn, type ThreadCheckIn } from "../thread-detail/thread-info";
import { useSnoozeWakeClock } from "./snooze-wake-clock";

const NO_TIMES: readonly number[] = [];

function localMidnight(at: number, daysAfter: number): number {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + daysAfter).getTime();
}

/**
 * `threadCheckIn`, kept true as time passes. The owner sends nothing when a
 * timer's moment comes, so this renders again when it falls due and at each
 * midnight that renames its day: to a plain time, to "Yesterday", to a date.
 * At most one timer runs, and none for a thread without a timed check-in.
 */
export function useThreadCheckIn(
  thread: Pick<NavigationThreadSummary, "federation" | "scheduledReturn">,
): ThreadCheckIn | undefined {
  const at = thread.scheduledReturn?.at;
  const wakeTimestamps = useMemo(
    () => at === undefined ? NO_TIMES : [localMidnight(at, 0), at, localMidnight(at, 1), localMidnight(at, 2)],
    [at],
  );
  useSnoozeWakeClock({ wakeTimestamps });
  return threadCheckIn(thread, Date.now());
}
