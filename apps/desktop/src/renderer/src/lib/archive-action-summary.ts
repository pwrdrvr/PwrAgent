import type { ThreadLinkRef } from "@pwragent/shared/contracts/thread-link";
import type {
  AppServerBackendKind,
  ArchiveThreadCleanupResult,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AppNoticeToastNotice } from "../features/notifications/AppNoticeToast";
import { BackgroundArchiveCleanupReport } from "./background-archive-cleanup-report";
import type { ThreadActionErrorContext } from "./thread-action-error-context";

/** One thread's cleanup as the summary records it. */
export type ArchiveActionCleanup = {
  backend: AppServerBackendKind;
  threadId: string;
  threadTitle?: string;
  cleanup: readonly ArchiveThreadCleanupResult[];
  error?: string;
  context?: ThreadActionErrorContext;
};

let nextSummaryId = 0;

/**
 * One archive action over several threads (a sidebar selection, or a thread
 * with its sub-threads). Each thread's cleanup is counted here instead of
 * raising its own notice, and the action reports once: after archiving
 * stops and every cleanup it started has reported, whatever the order its
 * completions arrive in.
 */
export class ArchiveActionSummary {
  private readonly id = `archive-action-summary:${++nextSummaryId}`;
  private readonly report = new BackgroundArchiveCleanupReport();
  private readonly pending = new Set<string>();
  /** Completions that arrived before their archive's reply. */
  private readonly completedEarly = new Set<string>();
  /** Cleanups given up on before their archive's reply. */
  private readonly abandonedEarly = new Set<string>();
  /** Pending cleanups whose result will never reach this action. */
  private notReceived = 0;
  private archiving = true;
  private reported = false;

  constructor(private readonly resolve?: (ref: ThreadLinkRef) => (ThreadLinkRef & { title?: string }) | undefined) {}

  /** The owner archived the thread; its cleanup is here, or comes later. */
  archived(key: string, result: ArchiveActionCleanup & { cleanupPending: boolean }): void {
    const abandoned = this.abandonedEarly.delete(key);
    if (!result.cleanupPending) this.record(result);
    else if (this.completedEarly.delete(key)) return;
    else if (abandoned) this.notReceived++;
    else this.pending.add(key);
  }

  /** A cleanup the owner finished after replying, or before it replied. */
  cleanupCompleted(key: string, result: ArchiveActionCleanup): void {
    if (!this.pending.delete(key)) this.completedEarly.add(key);
    this.record(result);
  }

  /**
   * A cleanup whose result will not reach this action: its route was dropped
   * or it never reported. It stops holding the action open, and the notice
   * counts it as not received. Its archive's reply may still be on the way.
   */
  cleanupAbandoned(key: string): void {
    if (this.pending.delete(key)) this.notReceived++;
    else if (!this.completedEarly.has(key)) this.abandonedEarly.add(key);
  }

  /** No thread will be archived after this. */
  finishArchiving(): void {
    this.archiving = false;
  }

  /** Whether the action has finished: archiving stopped and no cleanup it
   * started is still running. */
  get settled(): boolean {
    return !this.archiving && this.pending.size === 0;
  }

  /**
   * The action's one cleanup notice, the first time it is settled; undefined
   * before then, afterwards, and when no worktree was removed, kept or failed.
   */
  takeNotice(): AppNoticeToastNotice | undefined {
    if (!this.settled || this.reported) return undefined;
    this.reported = true;
    return this.report.notice({ id: this.id, title: "Worktree cleanup finished", showRemoved: true,
      notReceived: this.notReceived });
  }

  private record(result: ArchiveActionCleanup): void {
    this.report.record(result.backend, {
      threadId: result.threadId,
      archivedAt: 0,
      cleanup: [...result.cleanup],
      ...(result.error ? { error: result.error } : {}),
      ...(result.threadTitle ? { threadTitle: result.threadTitle } : {}),
    }, result.context, this.resolve);
  }
}
