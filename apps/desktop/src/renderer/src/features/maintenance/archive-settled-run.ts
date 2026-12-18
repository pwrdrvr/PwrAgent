import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadMaintenanceRunItem } from "@pwragent/shared/thread-maintenance";
import { archiveCleanupProblemReason, archiveCleanupProblems } from "../../lib/archive-cleanup-notice";
import { offlinePeerFailure } from "../../lib/federation-error";
import { outcomeText } from "./thread-maintenance-run-items";

/** A thread the run could not finish cleanly. `kept`: archived, but its
 * worktree stayed on disk. `failed`: not archived. `unconfirmed`: the
 * connection closed without an archive reply. */
export type ArchiveSettledOutcome = {
  key: string;
  kind: "kept" | "failed" | "unconfirmed";
  title: string;
  backend: string;
  threadId: string;
  reason: string;
  worktreePath?: string;
  /** Kept because Git has it locked by someone else. */
  locked?: boolean;
  /** Git's lock text, trimmed (`""` when locked with no reason). */
  lockReason?: string;
  /** Owning instance, when archived on a federated peer. */
  federationTarget?: FederationTarget;
  /** Arrival order across the whole run. */
  order: number;
};

export const ARCHIVE_OUTCOME_LABELS = {
  failed: "Not archived",
  unconfirmed: "Unconfirmed",
  kept: "Worktree kept",
} as const;

/** Outcomes sharing a kind and a reason. `items` is the ledger's own list,
 * which only grows: read its first `count` entries. */
export type ArchiveSettledOutcomeGroup = {
  kind: ArchiveSettledOutcome["kind"];
  reason: string;
  count: number;
  items: readonly ArchiveSettledOutcome[];
};

/** O(1) read-only view of unlock outcomes by arrival `order`. */
export type ArchiveSettledUnlockLookup = {
  readonly size: number;
  get(order: number): ThreadMaintenanceRunItem | undefined;
};

/** O(1) read-only view of in-flight unlock orders. */
export type ArchiveSettledUnlockingLookup = {
  readonly size: number;
  has(order: number): boolean;
};

/** The run as its views draw it. */
export type ArchiveSettledRunView = {
  /** Threads the run set out to archive. */
  total: number;
  archived: number;
  failed: number;
  unconfirmed: number;
  /** Threads with an archive reply or a lost connection after dispatch. */
  processed: number;
  /** Archived threads whose cleanup has finished. */
  cleaned: number;
  /** Archived threads whose cleanup the owner is still running. */
  cleaning: number;
  /** Archived threads whose cleanup result never reached the run. Their
   * worktrees may still be on disk. */
  unreported: number;
  /** True once the archive loop ended, whether it finished or stopped. */
  archivingDone: boolean;
  stopRequested: boolean;
  /** Archiving is done and every pending cleanup has reported. */
  finished: boolean;
  /** Left unarchived once archiving is done: a stop, a skipped request,
   * or a tray whose sub-thread failed. Zero while archiving. */
  notArchived: number;
  /** Archived threads whose worktree stayed on disk. */
  kept: number;
  /** The largest groups by kind and reason, at most `OUTCOME_GROUPS`. The
   * run publishes a view per thread report, so a view never copies outcomes
   * or every reason: its cost stays constant however many threads report. */
  groups: readonly ArchiveSettledOutcomeGroup[];
  /** Groups past the largest few, and the outcomes in them. */
  otherGroups: { groups: number; outcomes: number };
  /** Every group, oldest reason first. The ledger's own list, never copied:
   * for Copy, which walks the whole run once. */
  allGroups: readonly ArchiveSettledOutcomeGroup[];
  /** Rows acted on via Unlock and Remove, keyed by outcome `order`. */
  unlocked?: ArchiveSettledUnlockLookup;
  /** Outcome orders with an Unlock and Remove request currently in flight. */
  unlocking?: ArchiveSettledUnlockingLookup;
};

const EMPTY_UNLOCKED: ArchiveSettledUnlockLookup = { size: 0, get: () => undefined };
const EMPTY_UNLOCKING: ArchiveSettledUnlockingLookup = { size: 0, has: () => false };

/** Groups a view carries. Reasons are usually a handful; when each thread
 * fails differently, the rest are counted, not drawn. */
export const OUTCOME_GROUPS = 12;

type Group = { kind: ArchiveSettledOutcome["kind"]; reason: string; items: ArchiveSettledOutcome[]; count: number };

type ThreadRef = {
  id: string;
  source: string;
  title?: string;
  federation?: { ref?: { target?: FederationTarget } };
  federationTarget?: FederationTarget;
};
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
  private readonly rejectedKeys = new Set<string>();
  private unconfirmedCount = 0;
  private readonly pending = new Set<string>();
  private readonly early = new Map<string, Completion>();
  /** Cleanups given up on before their archive's reply. */
  private readonly abandonedEarly = new Set<string>();
  private readonly unreportedKeys = new Set<string>();
  private readonly settledKeys = new Set<string>();
  private readonly titles = new Map<string, ThreadRef>();
  private readonly groups = new Map<string, Group>();
  private readonly groupList: Group[] = [];
  /** The largest groups, largest first; a group only grows, so a group that
   * leaves this list never needs to come back ahead of the one that took
   * its place. */
  private readonly top: Group[] = [];
  private readonly lockedOrders = new Set<number>();
  private readonly pendingUnlocks = new Set<number>();
  private readonly unlocked = new Map<number, ThreadMaintenanceRunItem>();
  private unlockedView: ArchiveSettledUnlockLookup = EMPTY_UNLOCKED;
  private unlockingView: ArchiveSettledUnlockingLookup = EMPTY_UNLOCKING;
  private removedUnlockCount = 0;
  private outcomeCount = 0;
  private keptCount = 0;
  private archivingDone = false;
  private stopRequested = false;

  constructor(readonly total: number) {}

  archived(thread: ThreadRef, result: { key: string; cleanup: readonly ArchiveThreadCleanupResult[]; cleanupPending: boolean }): void {
    const { key } = result;
    if (this.archivedKeys.has(key) || this.rejectedKeys.has(key)) return;
    this.archivedKeys.add(key);
    this.titles.set(key, thread);
    const abandoned = this.abandonedEarly.delete(key);
    if (!result.cleanupPending) {
      this.settle(key, { cleanup: result.cleanup });
      return;
    }
    const early = this.early.get(key);
    if (early) {
      this.early.delete(key);
      this.settle(key, early);
    } else if (abandoned) {
      this.unreportedKeys.add(key);
    } else {
      this.pending.add(key);
    }
  }

  cleanupCompleted(key: string, completion: Completion): void {
    if (this.pending.delete(key)) this.settle(key, completion);
    else if (!this.archivedKeys.has(key)) {
      this.abandonedEarly.delete(key);
      this.early.set(key, completion);
    }
  }

  /** A pending cleanup whose result will never reach the run. It stops
   * holding the run open and counts as unreported. */
  cleanupAbandoned(key: string): void {
    if (this.pending.delete(key)) this.unreportedKeys.add(key);
    else if (!this.archivedKeys.has(key) && !this.early.has(key)) this.abandonedEarly.add(key);
  }

  failed(key: string, thread: ThreadRef, message: string): void {
    // A thread the owner already archived stays archived; a later step
    // failing (a viewer pin, a refresh) is not a failed archive.
    if (this.archivedKeys.has(key) || this.rejectedKeys.has(key)) return;
    const offline = offlinePeerFailure(message);
    if (offline?.notForwarded) return;
    // Losing a reply can happen after the owner commits. The caller cannot
    // infer whether the thread is still in Settled from a disconnect.
    this.rejectedKeys.add(key);
    if (offline) this.unconfirmedCount += 1;
    this.record({
      key, title: thread.title || thread.id, backend: thread.source, threadId: thread.id,
      kind: offline ? "unconfirmed" : "failed",
      reason: offline ? "Connection closed before confirmation." : message,
    });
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

  /** Whether `groups` came from this ledger's run. */
  ownsGroups(groups: readonly ArchiveSettledOutcomeGroup[]): boolean {
    return groups === this.groupList;
  }

  /**
   * Mark a locked outcome row as having an Unlock and Remove request in flight.
   * Returns false if the row is not locked, is already in flight, or was
   * already removed.
   */
  startUnlock(order: number): boolean {
    if (!this.lockedOrders.has(order) || this.pendingUnlocks.has(order)) return false;
    if (this.unlocked.get(order)?.status === "done") return false;
    this.pendingUnlocks.add(order);
    this.unlockingView = { size: this.pendingUnlocks.size, has: (key) => this.pendingUnlocks.has(key) };
    return true;
  }

  /** Record the result of Unlock and Remove for one locked outcome row. */
  recordUnlock(order: number, item: ThreadMaintenanceRunItem): void {
    if (this.pendingUnlocks.delete(order)) {
      this.unlockingView = this.pendingUnlocks.size > 0
        ? { size: this.pendingUnlocks.size, has: (key) => this.pendingUnlocks.has(key) }
        : EMPTY_UNLOCKING;
    }
    if (!this.lockedOrders.has(order)) return;
    if (this.unlocked.get(order)?.status === "done") return;
    if (item.status === "done") this.removedUnlockCount += 1;
    this.unlocked.set(order, item);
    this.unlockedView = { size: this.unlocked.size, get: (key) => this.unlocked.get(key) };
  }

  view(): ArchiveSettledRunView {
    const archived = this.archivedKeys.size;
    const processed = archived + this.rejectedKeys.size;
    return {
      total: this.total,
      archived,
      failed: this.rejectedKeys.size - this.unconfirmedCount,
      unconfirmed: this.unconfirmedCount,
      processed,
      cleaned: this.settledKeys.size,
      cleaning: this.pending.size,
      unreported: this.unreportedKeys.size,
      archivingDone: this.archivingDone,
      stopRequested: this.stopRequested,
      finished: this.archivingDone && this.pending.size === 0,
      notArchived: this.archivingDone ? Math.max(0, this.total - processed) : 0,
      kept: Math.max(0, this.keptCount - this.removedUnlockCount),
      groups: this.top.map(({ kind, reason, items, count }) => ({ kind, reason, count, items })),
      otherGroups: {
        groups: this.groupList.length - this.top.length,
        outcomes: this.outcomeCount - this.top.reduce((sum, group) => sum + group.count, 0),
      },
      allGroups: this.groupList,
      unlocked: this.unlockedView,
      unlocking: this.unlockingView,
    };
  }

  private record(outcome: Omit<ArchiveSettledOutcome, "order">): void {
    const groupKey = `${outcome.kind}\n${outcome.reason}`;
    let group = this.groups.get(groupKey);
    if (!group) {
      group = { kind: outcome.kind, reason: outcome.reason, items: [], count: 0 };
      this.groups.set(groupKey, group);
      this.groupList.push(group);
    }
    const order = this.outcomeCount++;
    group.items.push({ ...outcome, order });
    group.count += 1;
    if (outcome.kind === "kept") {
      this.keptCount += 1;
      if (outcome.locked && outcome.lockReason !== undefined) this.lockedOrders.add(order);
    }
    const top = this.top;
    if (!top.includes(group)) {
      if (top.length < OUTCOME_GROUPS) top.push(group);
      else if (group.count > top[top.length - 1]!.count) top[top.length - 1] = group;
      else return;
    }
    // At most OUTCOME_GROUPS entries; a stable sort keeps the earlier reason
    // first on a tie.
    top.sort((left, right) => right.count - left.count);
  }

  private settle(key: string, completion: Completion): void {
    if (this.settledKeys.has(key)) return;
    this.settledKeys.add(key);
    const thread = this.titles.get(key);
    const federationTarget = thread?.federationTarget ?? thread?.federation?.ref?.target;
    const base = {
      key,
      kind: "kept" as const,
      title: thread?.title || thread?.id || key,
      backend: thread?.source ?? "",
      threadId: thread?.id ?? key,
      ...(federationTarget ? { federationTarget } : {}),
    };
    if (completion.error) {
      this.record({ ...base, reason: completion.error });
      return;
    }
    for (const problem of archiveCleanupProblems([...completion.cleanup])) {
      const worktreePath = problem.kept?.worktreePath ?? problem.worktreePath;
      const locked = Boolean(problem.kept && !problem.removedWorktree);
      this.record({
        ...base,
        reason: archiveCleanupProblemReason(problem),
        ...(worktreePath ? { worktreePath } : {}),
        ...(locked ? { locked: true, lockReason: problem.kept!.lockReason } : {}),
      });
    }
  }
}

/**
 * Projects an Archive Settled outcome onto the maintenance run item shape
 * shared with Thread Maintenance's Unlock and Remove helpers.
 */
export function outcomeAsMaintenanceItem(outcome: ArchiveSettledOutcome): ThreadMaintenanceRunItem {
  return {
    itemId: String(outcome.order),
    step: "threads",
    action: "removeCheckout",
    object: outcome.title,
    backend: outcome.backend,
    threadId: outcome.threadId,
    ...(outcome.worktreePath ? { path: outcome.worktreePath } : {}),
    status: outcome.kind === "kept" ? "kept" : "failed",
    reason: outcome.reason,
    ...(outcome.locked && outcome.lockReason !== undefined ? { lockReason: outcome.lockReason } : {}),
  };
}

/** One kind's groups, largest first, so a reason shared by hundreds of
 * threads reads as one line. */
export function groupOutcomes(
  view: Pick<ArchiveSettledRunView, "groups">,
  kind: ArchiveSettledOutcome["kind"],
): ArchiveSettledOutcomeGroup[] {
  return view.groups
    .filter((group) => group.kind === kind)
    .sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason));
}

/** Every outcome in the order it arrived. For Copy and tests: it walks the
 * whole run, so views draw groups instead. */
export function allOutcomes(view: Pick<ArchiveSettledRunView, "allGroups">): ArchiveSettledOutcome[] {
  return view.allGroups.flatMap((group) => group.items.slice(0, group.count)).sort((left, right) => left.order - right.order);
}

/** Plain text of a finished run, for Copy. */
export function archiveSettledRunText(view: ArchiveSettledRunView, scope: string): string {
  const lines = [
    `Archive settled threads · ${scope}`,
    `${view.archived} of ${view.total} ${view.unconfirmed ? "confirmed" : "archived"} · ${view.cleaned} cleaned up`,
  ];
  if (view.unreported) {
    lines.push(view.unreported === 1
      ? "1 cleanup result not received; its worktree may still be on disk"
      : `${view.unreported} cleanup results not received; their worktrees may still be on disk`);
  }
  if (view.unconfirmed) lines.push(`${view.unconfirmed} unconfirmed`);
  if (view.notArchived) lines.push(`${view.notArchived} stayed in Settled`);
  for (const kind of ["failed", "unconfirmed", "kept"] as const) {
    for (const group of groupOutcomes({ groups: view.allGroups }, kind)) {
      lines.push("", `${ARCHIVE_OUTCOME_LABELS[kind]}: ${group.reason}`);
      for (const item of group.items.slice(0, group.count)) {
        if (item.kind === "unconfirmed") {
          lines.push(`  ${item.title} (${item.backend}:${item.threadId})`);
          continue;
        }
        const unlocked = view.unlocked?.get(item.order);
        const status = unlocked
          ? ` — ${outcomeText(unlocked)}${unlocked.detail ? `: ${unlocked.detail}` : ""}${
            unlocked.status === "kept" && unlocked.lockReason !== undefined
              ? unlocked.lockReason ? ` (Git has it locked: ${unlocked.lockReason})` : " (Git has it locked, with no reason given.)"
              : ""}`
          : "";
        lines.push(`  ${item.title}${item.worktreePath ? ` (${item.worktreePath})` : ""}${status}`);
      }
    }
  }
  return lines.join("\n");
}
