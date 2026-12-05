import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import { archiveCleanupProblemReason, archiveCleanupProblems } from "../../lib/archive-cleanup-notice";

/** A thread the run could not finish cleanly. `kept`: archived, but its
 * worktree stayed on disk. `failed`: not archived. */
export type ArchiveSettledOutcome = {
  key: string;
  kind: "kept" | "failed";
  title: string;
  backend: string;
  threadId: string;
  reason: string;
  worktreePath?: string;
};

/** The run as its views draw it. */
export type ArchiveSettledRunView = {
  /** Threads the run set out to archive. */
  total: number;
  archived: number;
  failed: number;
  /** Archived threads whose cleanup has finished. */
  cleaned: number;
  /** Archived threads whose cleanup the owner is still running. */
  cleaning: number;
  /** True once the archive loop ended, whether it finished or stopped. */
  archivingDone: boolean;
  stopRequested: boolean;
  /** Archiving is done and every pending cleanup has reported. */
  finished: boolean;
  /** Left unarchived once archiving is done: a stop, or a tray whose
   * sub-thread failed. Zero while archiving. */
  notArchived: number;
  outcomes: readonly ArchiveSettledOutcome[];
};

type ThreadRef = { id: string; source: string; title?: string };
type Completion = { cleanup: readonly ArchiveThreadCleanupResult[]; error?: string };

/**
 * Counts a bulk archive from the reports each thread sends, in whatever order
 * they come: the archive reply, then (for a pending cleanup) its completion,
 * which can arrive first. Each thread counts once however often it reports.
 * Mutable, so a run of thousands costs a constant amount per report; views
 * read `view()`.
 */
export class ArchiveSettledLedger {
  private readonly archivedKeys = new Set<string>();
  private readonly failedKeys = new Set<string>();
  private readonly pending = new Set<string>();
  private readonly early = new Map<string, Completion>();
  private readonly settledKeys = new Set<string>();
  private readonly titles = new Map<string, ThreadRef>();
  private readonly outcomes: ArchiveSettledOutcome[] = [];
  private archivingDone = false;
  private stopRequested = false;

  constructor(readonly total: number) {}

  archived(thread: ThreadRef, result: { key: string; cleanup: readonly ArchiveThreadCleanupResult[]; cleanupPending: boolean }): void {
    const { key } = result;
    if (this.archivedKeys.has(key)) return;
    this.archivedKeys.add(key);
    this.titles.set(key, thread);
    if (!result.cleanupPending) {
      this.settle(key, { cleanup: result.cleanup });
      return;
    }
    const early = this.early.get(key);
    if (early) {
      this.early.delete(key);
      this.settle(key, early);
    } else {
      this.pending.add(key);
    }
  }

  cleanupCompleted(key: string, completion: Completion): void {
    if (this.pending.delete(key)) this.settle(key, completion);
    else if (!this.archivedKeys.has(key)) this.early.set(key, completion);
  }

  failed(key: string, thread: ThreadRef, message: string): void {
    // A thread the owner already archived stays archived; a later step
    // failing (a viewer pin, a refresh) is not a failed archive.
    if (this.archivedKeys.has(key) || this.failedKeys.has(key)) return;
    this.failedKeys.add(key);
    this.outcomes.push({ key, kind: "failed", title: thread.title || thread.id, backend: thread.source, threadId: thread.id, reason: message });
  }

  stop(): void {
    this.stopRequested = true;
  }

  get stopping(): boolean {
    return this.stopRequested;
  }

  finishArchiving(): void {
    this.archivingDone = true;
  }

  view(): ArchiveSettledRunView {
    const archived = this.archivedKeys.size;
    const failed = this.failedKeys.size;
    return {
      total: this.total,
      archived,
      failed,
      cleaned: this.settledKeys.size,
      cleaning: this.pending.size,
      archivingDone: this.archivingDone,
      stopRequested: this.stopRequested,
      finished: this.archivingDone && this.pending.size === 0,
      notArchived: this.archivingDone ? Math.max(0, this.total - archived - failed) : 0,
      outcomes: [...this.outcomes],
    };
  }

  private settle(key: string, completion: Completion): void {
    if (this.settledKeys.has(key)) return;
    this.settledKeys.add(key);
    const thread = this.titles.get(key);
    const base = { key, kind: "kept" as const, title: thread?.title || thread?.id || key, backend: thread?.source ?? "", threadId: thread?.id ?? key };
    if (completion.error) {
      this.outcomes.push({ ...base, reason: completion.error });
      return;
    }
    for (const problem of archiveCleanupProblems([...completion.cleanup])) {
      this.outcomes.push({
        ...base,
        reason: archiveCleanupProblemReason(problem),
        ...(problem.worktreePath ? { worktreePath: problem.worktreePath } : {}),
      });
    }
  }
}

/** Outcomes of one kind grouped by reason, largest group first, so a reason
 * shared by hundreds of threads reads as one line. */
export function groupOutcomes(
  outcomes: readonly ArchiveSettledOutcome[],
  kind: ArchiveSettledOutcome["kind"],
): { reason: string; items: ArchiveSettledOutcome[] }[] {
  const groups = new Map<string, ArchiveSettledOutcome[]>();
  for (const outcome of outcomes) {
    if (outcome.kind !== kind) continue;
    const items = groups.get(outcome.reason);
    if (items) items.push(outcome);
    else groups.set(outcome.reason, [outcome]);
  }
  return [...groups.entries()]
    .map(([reason, items]) => ({ reason, items }))
    .sort((left, right) => right.items.length - left.items.length || left.reason.localeCompare(right.reason));
}

/** Plain text of a finished run, for Copy. */
export function archiveSettledRunText(view: ArchiveSettledRunView, scope: string): string {
  const lines = [
    `Archive settled threads · ${scope}`,
    `${view.archived} of ${view.total} archived · ${view.cleaned} cleaned up`,
  ];
  if (view.notArchived) lines.push(`${view.notArchived} stayed in Settled`);
  for (const kind of ["failed", "kept"] as const) {
    for (const group of groupOutcomes(view.outcomes, kind)) {
      lines.push("", `${kind === "kept" ? "Worktree kept" : "Not archived"}: ${group.reason}`);
      for (const item of group.items) lines.push(`  ${item.title}${item.worktreePath ? ` (${item.worktreePath})` : ""}`);
    }
  }
  return lines.join("\n");
}
