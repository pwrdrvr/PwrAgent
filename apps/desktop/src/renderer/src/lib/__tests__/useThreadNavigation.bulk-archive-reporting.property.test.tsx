import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import { allOutcomes, ArchiveSettledLedger } from "../../features/maintenance/archive-settled-run";
import type { ThreadActionErrorEvent } from "../../features/notifications/thread-action-error-notice";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation, type ArchiveBatchReporter } from "../useThreadNavigation";

afterEach(cleanup);

/** How one thread's archive goes. Pending ones finish through a completion
 * event, which may arrive before the archive reply or after the batch. */
type Fate = "clean" | "skipped" | "pendingClean" | "pendingSkipped" | "pendingError" | "throws";
type Timing = "beforeReply" | "afterBatch";

const SKIPPED: ArchiveThreadCleanupResult = {
  removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/worktrees/kept",
  skippedReason: "Unable to load thread metadata for archive cleanup; the worktree was kept.",
};
const REMOVED: ArchiveThreadCleanupResult = { removedWorktree: true, deletedBranch: true, worktreePath: "/contrived/worktrees/gone" };

function thread(index: number): NavigationThreadSummary {
  return { id: `settled-${index}`, source: "codex", title: `Settled thread ${index}`, titleSource: "explicit",
    inbox: { inInbox: false, reason: "new-thread" }, linkedDirectories: [], settledAt: 1 } as NavigationThreadSummary;
}

const completed = (threadId: string, fate: Fate): AgentEvent => ({ backend: "codex", notification: {
  method: "thread/archiveCleanup/completed",
  params: { threadId, archivedAt: 1,
    cleanup: fate === "pendingSkipped" ? [SKIPPED] : fate === "pendingClean" ? [REMOVED] : [],
    ...(fate === "pendingError" ? { error: "Cleanup worker exited." } : {}) },
} });

// Oracle: a bulk archive with a reporter never raises, clears or replaces an
// archive notice or error, whatever each thread's cleanup does and whenever
// its completion arrives. Every result reaches the reporter exactly once.
async function bulkArchive(fates: readonly { fate: Fate; timing: Timing }[]) {
  let receive!: (event: AgentEvent) => void;
  const later: AgentEvent[] = [];
  const onThreadActionError = vi.fn<(event: ThreadActionErrorEvent) => void>();
  const threads = fates.map((_, index) => thread(index));
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: async ({ threadId }) => {
      const { fate, timing } = fates[Number(threadId.split("-")[1])]!;
      if (fate === "throws") throw new Error("Provider refused the archive.");
      if (fate === "clean") return { backend: "codex", threadId, archivedAt: 1, cleanup: [REMOVED] };
      if (fate === "skipped") return { backend: "codex", threadId, archivedAt: 1, cleanup: [SKIPPED] };
      if (timing === "beforeReply") receive(completed(threadId, fate));
      else later.push(completed(threadId, fate));
      return { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
    },
  };
  const notices: unknown[] = [];
  const hook = renderHook(() => {
    const navigation = useThreadNavigation(api, { onThreadActionError });
    notices.push(navigation.archiveThreadNotice);
    return navigation;
  });
  const ledger = new ArchiveSettledLedger(threads.length);
  const reporter: ArchiveBatchReporter = {
    archived: (archived, result) => ledger.archived(archived, result),
    cleanupCompleted: (key, completion) => ledger.cleanupCompleted(key, completion),
    failed: (failed, message) => ledger.failed(`${failed.source}:${failed.id}`, failed, message),
  };
  try {
    await act(async () => {
      await hook.result.current.archiveThreads(threads, { includeSubthreads: false, sequential: true, reporter });
    });
    ledger.finishArchiving();
    for (const event of later) act(() => receive(event));
    const view = ledger.view();
    const count = (...wanted: Fate[]) => fates.filter(({ fate }) => wanted.includes(fate)).length;
    expect(notices.filter(Boolean)).toEqual([]);
    expect(onThreadActionError.mock.calls.filter(([event]) => event.kind === "archive-thread" && event.message)).toEqual([]);
    expect(view.failed).toBe(count("throws"));
    expect(view.archived).toBe(fates.length - count("throws"));
    expect(view.cleaned).toBe(view.archived);
    expect(view.finished).toBe(true);
    expect(view.kept).toBe(count("skipped", "pendingSkipped", "pendingError"));
    return view;
  } finally { hook.unmount(); }
}

it("reports a mixed bulk archive to its reporter and raises no notice per thread", async () => {
  const view = await bulkArchive([
    { fate: "skipped", timing: "afterBatch" },
    { fate: "pendingSkipped", timing: "beforeReply" },
    { fate: "pendingSkipped", timing: "afterBatch" },
    { fate: "throws", timing: "afterBatch" },
    { fate: "pendingError", timing: "afterBatch" },
    { fate: "clean", timing: "afterBatch" },
  ]);
  expect(allOutcomes(view).map((outcome) => outcome.title)).toEqual([
    "Settled thread 0", "Settled thread 1", "Settled thread 3", "Settled thread 2", "Settled thread 4",
  ]);
});

it("never shows a per-thread notice whatever the batch's cleanup results and their order", async () => {
  const fate = fc.record({
    fate: fc.constantFrom<Fate>("clean", "skipped", "pendingClean", "pendingSkipped", "pendingError", "throws"),
    timing: fc.constantFrom<Timing>("beforeReply", "afterBatch"),
  });
  await fc.assert(fc.asyncProperty(fc.array(fate, { minLength: 1, maxLength: 12 }), async (fates) => {
    await bulkArchive(fates);
  }), { numRuns: 5 });
});

it("still raises the notice for a thread archived on its own", async () => {
  const api: DesktopApi = {
    onAgentEvent: () => () => {},
    archiveThread: async ({ threadId }) => ({ backend: "codex", threadId, archivedAt: 1, cleanup: [SKIPPED] }),
  };
  const hook = renderHook(() => useThreadNavigation(api));
  await act(async () => { await hook.result.current.archiveThread(thread(0)); });
  expect(hook.result.current.archiveThreadNotice?.title).toBe("Worktree cleanup skipped");
  hook.unmount();
});

it("stops between threads when the reporter asks, leaving the rest unarchived", async () => {
  const archived: string[] = [];
  const api: DesktopApi = {
    onAgentEvent: () => () => {},
    archiveThread: async ({ threadId }) => {
      archived.push(threadId);
      return { backend: "codex", threadId, archivedAt: 1, cleanup: [] };
    },
  };
  const hook = renderHook(() => useThreadNavigation(api));
  let stop = false;
  const reporter: ArchiveBatchReporter = {
    archived: () => { if (archived.length === 2) stop = true; },
    cleanupCompleted: () => {},
    failed: () => {},
    stopRequested: () => stop,
  };
  await act(async () => {
    await hook.result.current.archiveThreads([0, 1, 2, 3, 4].map(thread), { sequential: true, reporter });
  });
  expect(archived).toEqual(["settled-0", "settled-1"]);
  hook.unmount();
});

// Oracle: the sidebar's archive of several threads brings no reporter of its
// own. It still never raises a notice per thread (each one replaced the last,
// and the stack strobed while cleanups finished). Its cleanup counts show
// once, only after the last cleanup it started has reported.
async function sidebarBulkArchive(fates: readonly { fate: Fate; timing: Timing }[], sequential: boolean) {
  let receive!: (event: AgentEvent) => void;
  const later: AgentEvent[] = [];
  const onThreadActionError = vi.fn<(event: ThreadActionErrorEvent) => void>();
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: async ({ threadId }) => {
      const { fate, timing } = fates[Number(threadId.split("-")[1])]!;
      if (fate === "throws") throw new Error("Provider refused the archive.");
      if (fate === "clean") return { backend: "codex", threadId, archivedAt: 1, cleanup: [REMOVED] };
      if (fate === "skipped") return { backend: "codex", threadId, archivedAt: 1, cleanup: [SKIPPED] };
      if (timing === "beforeReply") receive(completed(threadId, fate));
      else later.push(completed(threadId, fate));
      return { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
    },
  };
  const notices: unknown[] = [];
  const hook = renderHook(() => {
    const navigation = useThreadNavigation(api, { onThreadActionError });
    notices.push(navigation.archiveThreadNotice);
    return navigation;
  });
  const count = (...wanted: Fate[]) => fates.filter(({ fate }) => wanted.includes(fate)).length;
  try {
    await act(async () => {
      await hook.result.current.archiveThreads(fates.map((_, index) => thread(index)), sequential ? { sequential: true } : undefined);
    });
    for (const event of later) {
      expect(hook.result.current.archiveCleanupSummaryNotice).toBeUndefined();
      act(() => receive(event));
    }
    expect(notices.filter(Boolean)).toEqual([]);
    const errors = onThreadActionError.mock.calls.filter(([event]) => event.kind === "archive-thread" && event.message);
    expect(errors).toHaveLength(count("throws") ? 1 : 0);
    const removed = count("clean", "pendingClean");
    const kept = count("skipped", "pendingSkipped");
    const failed = count("pendingError");
    const summary = hook.result.current.archiveCleanupSummaryNotice;
    if (removed + kept + failed === 0) expect(summary).toBeUndefined();
    else {
      expect(summary?.title).toBe("Worktree cleanup finished");
      expect(summary?.message).toBe(`${fates.length - count("throws")} cleanup results · ${removed} worktrees removed · ${kept} kept · ${failed} failed.`);
      expect(summary?.autoDismiss).toBe(kept + failed === 0);
    }
  } finally { hook.unmount(); }
}

it("reports a sidebar bulk archive once, after its last cleanup, with no notice per thread", async () => {
  await sidebarBulkArchive([
    { fate: "skipped", timing: "afterBatch" },
    { fate: "pendingSkipped", timing: "beforeReply" },
    { fate: "pendingSkipped", timing: "afterBatch" },
    { fate: "throws", timing: "afterBatch" },
    { fate: "pendingError", timing: "afterBatch" },
    { fate: "clean", timing: "afterBatch" },
  ], false);
});

it("never shows a per-thread notice for a sidebar bulk archive whatever its cleanups and their order", async () => {
  const fate = fc.record({
    fate: fc.constantFrom<Fate>("clean", "skipped", "pendingClean", "pendingSkipped", "pendingError", "throws"),
    timing: fc.constantFrom<Timing>("beforeReply", "afterBatch"),
  });
  await fc.assert(fc.asyncProperty(fc.array(fate, { minLength: 2, maxLength: 12 }), fc.boolean(), async (fates, sequential) => {
    await sidebarBulkArchive(fates, sequential);
  }), { numRuns: 5 });
});

it("offers Unlock and Remove once a bulk archive settles, even after another archive in between", async () => {
  const LOCKED: ArchiveThreadCleanupResult = {
    removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/worktrees/locked", skippedReason: "Locked worktree",
    kept: { reason: "worktree-locked", worktreePath: "/contrived/worktrees/locked", lockReason: "contrived lock" },
  };
  let receive!: (event: AgentEvent) => void;
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: async ({ threadId }) => threadId === "settled-0"
      ? { backend: "codex", threadId, archivedAt: 1, cleanup: [LOCKED] }
      : threadId === "settled-1"
        ? { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true }
        : { backend: "codex", threadId, archivedAt: 1, cleanup: [REMOVED] },
  };
  const hook = renderHook(() => useThreadNavigation(api));
  try {
    await act(async () => { await hook.result.current.archiveThreads([thread(0), thread(1)]); });
    expect(hook.result.current.archiveThreadNotice).toBeUndefined();
    // A single archive starts a fresh locked list for its own notice.
    await act(async () => { await hook.result.current.archiveThread(thread(2)); });
    act(() => receive(completed("settled-1", "pendingClean")));
    expect(hook.result.current.archiveThreadNotice?.title).toBe("Worktree kept: Git has it locked");
    // The locked worktree is the locked notice's to report, not the summary's.
    expect(hook.result.current.archiveCleanupSummaryNotice?.message)
      .toBe("2 cleanup results · 1 worktrees removed · 0 kept · 0 failed.");
    expect(hook.result.current.archiveCleanupSummaryNotice?.autoDismiss).toBe(true);
  } finally { hook.unmount(); }
});
