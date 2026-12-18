import type {
  ThreadMaintenanceProblem,
  ThreadMaintenanceRunItem,
  ThreadMaintenanceRunStage,
} from "@pwragent/shared/thread-maintenance";
import type { RemoveLockedThreadWorktreeResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { formatBytes } from "./thread-maintenance-selection";

/** A run's items by where they are. Every item appears in exactly one
 * list. Rows never reorder as later work starts or ends:
 * - active rows keep the order they started in;
 * - finished rows keep the order they finished in, so a new result appends
 *   and an earlier success stays where it was;
 * - waiting rows keep the order main sent them. */
export type RunItemView = {
  active: ThreadMaintenanceRunItem[];
  waiting: ThreadMaintenanceRunItem[];
  failed: ThreadMaintenanceRunItem[];
  kept: ThreadMaintenanceRunItem[];
  done: ThreadMaintenanceRunItem[];
};

export type RunItemCounts = Record<keyof RunItemView, number> & { total: number; finished: number };

/** Each item id once: the first row main sent for it. */
function unique(items: readonly ThreadMaintenanceRunItem[]): { item: ThreadMaintenanceRunItem; index: number }[] {
  const seen = new Set<string>();
  const rows: { item: ThreadMaintenanceRunItem; index: number }[] = [];
  items.forEach((item, index) => {
    if (seen.has(item.itemId)) return;
    seen.add(item.itemId);
    rows.push({ item, index });
  });
  return rows;
}

/** Earlier time first; a missing time sorts after every known one; ties
 * keep main's order. */
function byTime(time: (item: ThreadMaintenanceRunItem) => number | undefined) {
  return (a: { item: ThreadMaintenanceRunItem; index: number }, b: { item: ThreadMaintenanceRunItem; index: number }) => {
    const ta = time(a.item);
    const tb = time(b.item);
    if (ta === undefined || tb === undefined) {
      if (ta !== tb) return ta === undefined ? 1 : -1;
      return a.index - b.index;
    }
    return ta - tb || a.index - b.index;
  };
}

export function runItemView(items: readonly ThreadMaintenanceRunItem[] | undefined): RunItemView {
  const rows = unique(items ?? []);
  const pick = (status: ThreadMaintenanceRunItem["status"], order: (a: typeof rows[number], b: typeof rows[number]) => number) =>
    rows.filter(({ item }) => item.status === status).sort(order).map(({ item }) => item);
  const sent = (a: typeof rows[number], b: typeof rows[number]) => a.index - b.index;
  const finishedTime = byTime((item) => item.finishedAt);
  const finished = (a: typeof rows[number], b: typeof rows[number]) =>
    a.item.finishedOrder !== undefined && b.item.finishedOrder !== undefined
      ? a.item.finishedOrder - b.item.finishedOrder || a.index - b.index
      : finishedTime(a, b);
  return {
    active: pick("running", byTime((item) => item.startedAt)),
    waiting: pick("queued", sent),
    failed: pick("failed", finished),
    kept: pick("kept", finished),
    done: pick("done", finished),
  };
}

export function runItemCounts(view: RunItemView): RunItemCounts {
  const counts = {
    active: view.active.length,
    waiting: view.waiting.length,
    failed: view.failed.length,
    kept: view.kept.length,
    done: view.done.length,
  };
  const finished = counts.failed + counts.kept + counts.done;
  return { ...counts, finished, total: finished + counts.active + counts.waiting };
}

/** Whether this run reports per-item rows. An older owner sends none. */
export function hasRunItems(items: readonly ThreadMaintenanceRunItem[] | undefined): items is ThreadMaintenanceRunItem[] {
  return (items?.length ?? 0) > 0;
}

/** What an active item is doing now, in its own words. An accepted item
 * may first wait for one of the cleanup workers it shares with background
 * work. Waiting means it is held by its checkout's scope or its
 * repository's removal lock. Only removing deletes anything. */
export function stageText(item: Pick<ThreadMaintenanceRunItem, "action" | "stage">): string {
  const stage: ThreadMaintenanceRunStage | undefined = item.stage;
  switch (stage) {
    case "waitingForWorker":
      return "Waiting for a cleanup worker";
    case "checking":
      return "Checking";
    case "archiving":
      return "Archiving thread";
    case "snapshotting":
      return "Saving snapshot";
    case "verifying":
      return "Verifying snapshot";
    case "waiting":
      return "Waiting for its repository";
    case "removing":
      return item.action === "trashCheckout"
        ? "Moving to the Trash"
        : item.action === "removeBuildOutput"
          ? "Deleting build output"
          : item.action === "removeEmptyFolders"
            ? "Removing folders"
            : "Removing worktree";
    case "recording":
      return "Recording";
    default:
      return "Starting";
  }
}

const DONE_TEXT: Record<ThreadMaintenanceRunItem["action"], string> = {
  archive: "Archived",
  hibernate: "Hibernated",
  removeCheckout: "Removed",
  trashCheckout: "Moved to the Trash",
  removeBuildOutput: "Build output deleted",
  removeEmptyFolders: "Folders removed",
};

/** A finished item's outcome. Allocation removed is what a deletion
 * removed, not volume space recovered; a Trash move sends no figure. */
export function outcomeText(item: ThreadMaintenanceRunItem): string {
  if (item.status === "done") {
    return `${DONE_TEXT[item.action]}${item.allocatedBytesRemoved ? ` · ${formatBytes(item.allocatedBytesRemoved)} allocation removed` : ""}`;
  }
  if (item.status === "kept") return item.reason ?? "Kept";
  if (item.status === "failed") return item.reason ?? "Failed";
  return item.status === "running" ? stageText(item) : "Waiting";
}

/** Whether `problem` is the same outcome as a kept or failed item, so the
 * finished view says it once. */
export function problemMatchesItem(problem: ThreadMaintenanceProblem, item: ThreadMaintenanceRunItem): boolean {
  if (item.status !== problem.kind || item.step !== problem.step) return false;
  if (problem.threadId && item.threadId) return problem.threadId === item.threadId && problem.backend === item.backend;
  if (problem.path && item.path) return problem.path === item.path;
  return problem.object === item.object;
}

/** Problems no item already reports, such as step-level notes or rows an
 * owner sent before it had items. */
export function problemsWithoutItems(
  problems: readonly ThreadMaintenanceProblem[],
  items: readonly ThreadMaintenanceRunItem[] | undefined,
): ThreadMaintenanceProblem[] {
  if (!hasRunItems(items)) return [...problems];
  return problems.filter((problem) => !items.some((item) => problemMatchesItem(problem, item)));
}

/**
 * Whether a run row offers Unlock and Remove: an archived checkout, kept only
 * because someone else's Git lock holds it. That is a checkout the operator
 * chose to remove, or one the archive step kept when it archived its thread.
 * Never a hibernation row: hibernation keeps a locked checkout and never
 * unlocks it, and a sleeping thread is still in use.
 */
export function offersUnlockAndRemove(item: ThreadMaintenanceRunItem): item is ThreadMaintenanceRunItem & {
  lockReason: string; backend: string; threadId: string; path: string;
} {
  return (item.step === "checkouts" || item.step === "threads")
    && item.action === "removeCheckout"
    && item.status === "kept"
    && item.lockReason !== undefined
    && Boolean(item.backend && item.threadId && item.path);
}

/**
 * The row after Unlock and Remove answered. `finishedOrder` puts a changed
 * result after every earlier one, as main orders results. A lock that changed
 * since the operator saw it comes back kept with its new text, so the row
 * offers the action again for that text.
 */
export function itemAfterUnlockAndRemove(
  item: ThreadMaintenanceRunItem,
  outcome: RemoveLockedThreadWorktreeResponse | { status: "error"; message: string },
  finishedOrder: number,
  now: number,
): ThreadMaintenanceRunItem {
  // The earlier attempt's time and detail no longer describe this result.
  const { lockReason: _lockReason, detail: _detail, allocatedBytesRemoved: _allocatedBytesRemoved,
    startedAt: _startedAt, ...rest } = item;
  const finished = { ...rest, finishedOrder, finishedAt: now };
  if (outcome.status === "removed") return { ...finished, status: "done", reason: undefined };
  if (outcome.status === "kept") {
    return { ...finished, status: "kept", reason: outcome.reason,
      ...(outcome.kept ? { lockReason: outcome.kept.lockReason } : {}) };
  }
  return { ...finished, status: "failed", reason: "Removal failed", detail: outcome.message };
}

/**
 * The row each item in flight holds, given the rows held before. An item
 * keeps its row while it stays in flight; a new item takes the lowest free
 * row, in the order given. Items no longer in flight give their rows up.
 */
export function assignLanes(previous: ReadonlyMap<string, number>, ids: readonly string[]): Map<string, number> {
  const present = new Set(ids);
  const next = new Map([...previous].filter(([id]) => present.has(id)));
  const taken = new Set(next.values());
  for (const id of ids) {
    if (next.has(id)) continue;
    let slot = 0;
    while (taken.has(slot)) slot += 1;
    next.set(id, slot);
    taken.add(slot);
  }
  return next;
}
