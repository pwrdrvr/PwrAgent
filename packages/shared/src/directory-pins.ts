import type { NavigationDirectorySummary } from "./contracts/navigation";
import {
  comparePinRanks,
  isPinnedThread,
  moveThreadKey,
} from "./thread-pins";

/**
 * Directory-shaped adapters around the pin helpers in `thread-pins.ts`.
 * For equal ranks a directory sorts by activity and key.
 */
export function isPinnedDirectory(
  directory: Pick<NavigationDirectorySummary, "pinnedRank">,
): boolean {
  return isPinnedThread({ id: "", pinnedRank: directory.pinnedRank });
}

export function comparePinnedDirectories(
  left: Pick<NavigationDirectorySummary, "key" | "pinnedRank" | "latestUpdatedAt">,
  right: Pick<NavigationDirectorySummary, "key" | "pinnedRank" | "latestUpdatedAt">,
): number {
  return comparePinRanks(left.pinnedRank, right.pinnedRank)
    || (right.latestUpdatedAt ?? 0) - (left.latestUpdatedAt ?? 0)
    || left.key.localeCompare(right.key);
}

export const moveDirectoryKey = moveThreadKey;
