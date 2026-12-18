import {
  ARCHIVE_CLEANUP_CONCURRENCY,
  type ArchiveCleanupProgress,
  type ArchiveThreadCleanupResult,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createElement } from "react";
import type { AppNoticeToastNotice } from "../features/notifications/AppNoticeToast";
import { ArchiveCleanupProgressBody, type ArchiveCleanupSlotRow } from "../features/notifications/ArchiveCleanupProgressBody";
import { withThreadActionErrorContext, type ThreadActionErrorContext } from "./thread-action-error-context";

/** Rows the progress notice draws: one per job the owner runs at once. */
export const ARCHIVE_CLEANUP_SLOTS = ARCHIVE_CLEANUP_CONCURRENCY;

const CHECKOUT_LABEL_MAX = 22;

export type ArchiveCleanupSlots = readonly (string | undefined)[];

export function archiveCleanupJobKey(job: ArchiveCleanupProgress["active"][number]): string {
  return `${job.backend}:${job.threadId}`;
}

/**
 * Places running jobs in rows. A job keeps its row from start to finish, a
 * new job takes the lowest free row, and the row count never shrinks within
 * a batch: it is `slotCount`, or the most rows the batch has needed.
 */
export function assignArchiveCleanupSlots(
  previous: ArchiveCleanupSlots,
  activeKeys: readonly string[],
  slotCount = ARCHIVE_CLEANUP_SLOTS,
): (string | undefined)[] {
  const active = new Set(activeKeys);
  const slots: (string | undefined)[] = Array.from({ length: Math.max(slotCount, previous.length) }, (_, index) => {
    const key = previous[index];
    return key !== undefined && active.has(key) ? key : undefined;
  });
  const placed = new Set(slots);
  for (const key of activeKeys) {
    if (placed.has(key)) continue;
    const free = slots.indexOf(undefined);
    if (free === -1) slots.push(key);
    else slots[free] = key;
    placed.add(key);
  }
  return slots;
}

/**
 * The last two path segments (the worktree id and the repository), trimmed in
 * the middle when long so both ends stay readable.
 */
export function shortCheckoutLabel(worktreePath: string, max = CHECKOUT_LABEL_MAX): string {
  const label = worktreePath.split(/[\\/]+/).filter(Boolean).slice(-2).join("/");
  if (label.length <= max) return label;
  const tail = Math.ceil((max - 1) / 2);
  return `${label.slice(0, max - 1 - tail)}…${label.slice(-tail)}`;
}

/** One row per cleanup slot: each running job in the row it keeps, named by
 * its thread, and an empty row for a free slot. */
export function archiveCleanupSlotRows(
  progress: ArchiveCleanupProgress,
  options: {
    slots?: ArchiveCleanupSlots;
    threadTitle?: (job: ArchiveCleanupProgress["active"][number]) => string | undefined;
  } = {},
): (ArchiveCleanupSlotRow | undefined)[] {
  const jobs = new Map(progress.active.map((job) => [archiveCleanupJobKey(job), job]));
  const slots = options.slots ?? assignArchiveCleanupSlots([], [...jobs.keys()]);
  return slots.map((key) => {
    const job = key === undefined ? undefined : jobs.get(key);
    if (!job || key === undefined) return undefined;
    // Some sources title an untitled thread with its id; a checkout label
    // reads better than a UUID.
    const title = [job.threadTitle, options.threadTitle?.(job)]
      .map((candidate) => candidate?.trim())
      .find((candidate) => candidate && candidate !== job.threadId);
    const checkout = job.worktreePath ? shortCheckoutLabel(job.worktreePath) : undefined;
    return {
      key,
      name: title || checkout || "Archived thread",
      ...(title && checkout ? { checkout } : {}),
      ...(job.worktreePath ? { worktreePath: job.worktreePath } : {}),
    };
  });
}

/**
 * Whether the archive's own Undo card already stands for this cleanup, so
 * the progress card would repeat it. Only a lone cleanup qualifies: its one
 * running job belongs to a thread in `undoKeys` (those the shown Undo card
 * announces, or whose archive is about to offer one), or, while any such
 * thread exists, the job is still waiting unnamed (the owner's queue also
 * paces audits and repair). Once that card leaves, the progress card shows
 * for a cleanup still running.
 */
export function archiveCleanupCoveredByUndo(
  progress: Pick<ArchiveCleanupProgress, "total">,
  ownerKeys: readonly string[],
  undoKeys: ReadonlySet<string>,
): boolean {
  if (progress.total !== 1 || undoKeys.size === 0) return false;
  const [onlyKey] = ownerKeys;
  return onlyKey === undefined || undoKeys.has(onlyKey);
}

export function formatArchiveCleanupProgress(
  progress: ArchiveCleanupProgress,
  options: {
    slots?: ArchiveCleanupSlots;
    /** A title the viewer knows when the owner sent none. */
    threadTitle?: (job: ArchiveCleanupProgress["active"][number]) => string | undefined;
    minimized?: boolean;
    onToggleMinimized?: () => void;
  } = {},
): AppNoticeToastNotice | undefined {
  if (progress.active.length === 0 && progress.queued === 0) return undefined;
  const rows = archiveCleanupSlotRows(progress, options);
  const title = "Cleaning up archived worktrees";
  const counts = `${progress.completed} of ${progress.total} done`;
  const message = `${progress.active.length} active · ${progress.queued} waiting`;
  const minimized = options.minimized === true;
  const percent = progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0;
  return {
    id: `archive-cleanup:${progress.batchId}`,
    title,
    message,
    autoDismiss: false,
    status: { label: counts, state: "progress" },
    ...(options.onToggleMinimized ? {
      minimize: { minimized, onToggle: options.onToggleMinimized, title: `Cleaning up worktrees · ${progress.completed} of ${progress.total}` },
    } : {}),
    body: createElement(ArchiveCleanupProgressBody, { percent, label: counts, rows, minimized }),
    copyText: [title, counts, message, ...rows.flatMap((row) => row
      ? [row.checkout && row.worktreePath ? `${row.name}: ${row.worktreePath}` : row.worktreePath ?? row.name]
      : [])].join("\n"),
  };
}

export type ArchiveThreadNotice = AppNoticeToastNotice;

/** The cleanup results worth telling the operator about: an error, or a
 * worktree left on disk for a reason other than a sibling still using it or
 * the folder already being gone. */
export function archiveCleanupProblems(cleanup: readonly ArchiveThreadCleanupResult[]): ArchiveThreadCleanupResult[] {
  return cleanup.filter(
    (item) => (item.error || (!item.skippedReason?.startsWith("Worktree is still used by")
      && item.skippedReason !== "Worktree directory no longer exists."))
      && (!item.removedWorktree || item.error || item.skippedReason)
  );
}

/** A cleanup problem's reason, in the words its notice uses. */
export function archiveCleanupProblemReason(item: ArchiveThreadCleanupResult): string {
  if (item.kept) return item.kept.lockReason ? `Git has it locked: ${item.kept.lockReason}` : "Git has it locked.";
  return item.error ?? item.skippedReason ?? "cleanup was skipped";
}

export function formatArchiveCleanupNotice(
  cleanup: ArchiveThreadCleanupResult[],
  context: ThreadActionErrorContext = {},
  options: {
    /** A worktree kept because Git has it locked by someone else is reported
     * by the locked-worktree notice, which offers Unlock and Remove. */
    excludeLocked?: boolean;
  } = {},
): ArchiveThreadNotice | undefined {
  const failures = archiveCleanupProblems(cleanup).filter((item) => !(options.excludeLocked && item.kept));
  const firstFailure = failures[0];
  if (!firstFailure) {
    return undefined;
  }

  const reason = firstFailure.error ?? firstFailure.skippedReason ?? "cleanup was skipped";
  const title = "Worktree cleanup skipped";
  const message = "Thread archived. The worktree cleanup did not complete.";
  const facts = failures.map((failure, index) => ({
    label: failure.worktreePath ? `Worktree ${index + 1}` : `Cleanup ${index + 1}`,
    value: [failure.worktreePath, failure.kept
      ? failure.kept.lockReason ? `Git has it locked: ${failure.kept.lockReason}` : "Git has it locked."
      : failure.error ?? failure.skippedReason ?? "cleanup was skipped"].filter(Boolean).join("\n"),
  }));

  return withThreadActionErrorContext({
    historyCategory: "archive",
    id: [firstFailure.worktreePath ?? "no-worktree", reason, Date.now().toString()].join("\n"),
    title,
    message,
    facts,
    copyText: [title, message, ...facts.map((fact) => fact.value)].join("\n"),
  }, { ...context, worktreePaths: [] });
}
