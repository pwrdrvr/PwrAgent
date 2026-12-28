import { useMemo } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadCheckIn, type ThreadCheckIn } from "../thread-detail/thread-info";
import { useSnoozeWakeClock } from "./snooze-wake-clock";

const NO_TIMES: readonly number[] = [];

/**
 * `threadCheckIn`, kept true as time passes. The owner sends nothing when a
 * timer's moment comes, so this renders again at the midnight that turns its
 * date into a plain time, and when it falls due. At most one timer runs, and
 * none for a thread without a timed check-in.
 */
export function useThreadCheckIn(
  thread: Pick<NavigationThreadSummary, "federation" | "scheduledReturn">,
): ThreadCheckIn | undefined {
  const at = thread.scheduledReturn?.at;
  const wakeTimestamps = useMemo(
    () => at === undefined ? NO_TIMES : [new Date(at).setHours(0, 0, 0, 0), at],
    [at],
  );
  useSnoozeWakeClock({ wakeTimestamps });
  return threadCheckIn(thread, Date.now());
}
