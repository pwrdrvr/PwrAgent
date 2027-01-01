import type { AppServerThreadPlanEntry } from "@pwragent/shared/contracts/normalized-app-server";

const streamingPlanText = Symbol("plan text that is still streaming");

type LivePlanEntry = AppServerThreadPlanEntry & { [streamingPlanText]?: true };

/** Marks a plan assembled from deltas. Copies keep the mark; the item that completes the plan has none. */
export function withStreamingPlanText(entry: AppServerThreadPlanEntry): AppServerThreadPlanEntry {
  return { ...entry, [streamingPlanText]: true } as LivePlanEntry;
}

/** Whether more of the plan's text can arrive. Nothing does once its turn is over, such as after Stop. */
export function isPlanTextStreaming(entry: AppServerThreadPlanEntry): boolean {
  return Boolean((entry as LivePlanEntry)[streamingPlanText])
    && (entry.turn?.status ?? "in_progress") === "in_progress";
}
