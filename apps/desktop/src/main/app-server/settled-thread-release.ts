import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

type ThreadRef = { backend: AppServerBackendKind; threadId: string };

type SettledThreadsReleaser = (threads: readonly ThreadRef[]) => Promise<void>;

let settledThreadsReleaser: SettledThreadsReleaser | undefined;

/**
 * Main's app-server service stops a settled tray's wakes and ends the waits
 * that named one of its threads as a `marked_done` prerequisite; tests leave
 * it unset.
 */
export function setSettledThreadsReleaser(releaser: SettledThreadsReleaser | undefined): void {
  settledThreadsReleaser = releaser;
}

/**
 * Every path that settles a thread on this owner calls this once the
 * settle has committed: Settle, Settle Unpinned… and Undo of an Unsettle.
 * It runs after the caller answers; a failure is the releaser's to log.
 */
export function releaseSettledThreads(threads: readonly ThreadRef[]): void {
  if (!settledThreadsReleaser || !threads.length) return;
  void settledThreadsReleaser(threads).catch(() => undefined);
}
