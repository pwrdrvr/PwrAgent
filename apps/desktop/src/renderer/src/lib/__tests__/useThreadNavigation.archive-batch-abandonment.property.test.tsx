import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import { ArchiveSettledLedger } from "../../features/maintenance/archive-settled-run";
import { ArchiveActionSummary } from "../archive-action-summary";
import { ARCHIVE_BATCH_IDLE_TIMEOUT_MS, ARCHIVE_BATCH_ROUTE_LIMIT } from "../archive-batch-routes";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation, type ArchiveBatchReporter } from "../useThreadNavigation";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const REMOVED: ArchiveThreadCleanupResult = { removedWorktree: true, deletedBranch: true, worktreePath: "/contrived/worktrees/gone" };

function thread(index: number): NavigationThreadSummary {
  return { id: `settled-${index}`, source: "codex", title: `Settled thread ${index}`, titleSource: "explicit",
    inbox: { inInbox: false, reason: "new-thread" }, linkedDirectories: [], settledAt: 1 } as NavigationThreadSummary;
}

const completed = (threadId: string): AgentEvent => ({ backend: "codex", notification: {
  method: "thread/archiveCleanup/completed",
  params: { threadId, archivedAt: 1, cleanup: [REMOVED] },
} });

/** How one thread's pending cleanup reports: before the archive reply, after
 * the batch, or never (an owner restart lost it). */
type Delivery = "beforeReply" | "afterBatch" | "never";

/**
 * Archive `deliveries.length` threads whose cleanups are all pending, with no
 * reporter of their own (the sidebar), or with an Archive Settled ledger.
 * Delivers the completions, then lets the idle timeout pass.
 */
async function bulkArchive(deliveries: readonly Delivery[], options: { ledger: boolean; sequential: boolean }) {
  let receive!: (event: AgentEvent) => void;
  const later: AgentEvent[] = [];
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: async ({ threadId }) => {
      const delivery = deliveries[Number(threadId.split("-")[1])]!;
      if (delivery === "beforeReply") receive(completed(threadId));
      else if (delivery === "afterBatch") later.push(completed(threadId));
      return { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
    },
  };
  const hook = renderHook(() => useThreadNavigation(api));
  const ledger = options.ledger ? new ArchiveSettledLedger(deliveries.length) : undefined;
  const reporter: ArchiveBatchReporter | undefined = ledger && {
    archived: (archived, result) => ledger.archived(archived, result),
    cleanupCompleted: (key, completion) => ledger.cleanupCompleted(key, completion),
    failed: (failed, message) => ledger.failed(`${failed.source}:${failed.id}`, failed, message),
    cleanupAbandoned: (key) => ledger.cleanupAbandoned(key),
  };
  try {
    await act(async () => {
      await hook.result.current.archiveThreads(deliveries.map((_, index) => thread(index)), {
        ...(options.sequential ? { sequential: true } : {}), ...(reporter ? { reporter } : {}),
      });
    });
    ledger?.finishArchiving();
    for (const event of later) act(() => receive(event));
    act(() => { vi.advanceTimersByTime(ARCHIVE_BATCH_IDLE_TIMEOUT_MS); });
    return { summary: hook.result.current.archiveCleanupSummaryNotice, view: ledger?.view() };
  } finally { hook.unmount(); }
}

const delivery = fc.constantFrom<Delivery>("beforeReply", "afterBatch", "never");

// Oracle: a bulk archive settles and reports once archiving stops, whether or
// not every cleanup completion arrives. Each delivered completion is counted;
// each lost one is reported as not received.
it("reports a sidebar bulk archive even when some cleanup completions never arrive", async () => {
  await fc.assert(fc.asyncProperty(fc.array(delivery, { minLength: 2, maxLength: 10 }), fc.boolean(), async (deliveries, sequential) => {
    const { summary } = await bulkArchive(deliveries, { ledger: false, sequential });
    const lost = deliveries.filter((item) => item === "never").length;
    const received = deliveries.length - lost;
    expect(summary?.title).toBe("Worktree cleanup finished");
    expect(summary?.message).toBe(`${received} cleanup results · ${received} worktrees removed · 0 kept · 0 failed${
      lost ? ` · ${lost} not received` : ""}.`);
    expect(summary?.autoDismiss).toBe(lost === 0);
  }), { numRuns: 8 });
});

it("finishes an Archive Settled run even when some cleanup completions never arrive", async () => {
  await fc.assert(fc.asyncProperty(fc.array(delivery, { minLength: 1, maxLength: 10 }), async (deliveries) => {
    const { view } = await bulkArchive(deliveries, { ledger: true, sequential: true });
    const lost = deliveries.filter((item) => item === "never").length;
    expect(view).toMatchObject({ finished: true, archived: deliveries.length, cleaned: deliveries.length - lost, unreported: lost, cleaning: 0 });
  }), { numRuns: 8 });
});

// Counterexample: more pending cleanups than the route bound. The oldest
// routes were dropped, their completions went to the per-thread path, and the
// action waited for them forever: no summary, no locked-worktree notice.
it("reports a bulk archive with more pending cleanups than the route bound", async () => {
  const over = 3;
  const deliveries = Array.from({ length: ARCHIVE_BATCH_ROUTE_LIMIT + over }, (): Delivery => "afterBatch");
  const { summary } = await bulkArchive(deliveries, { ledger: false, sequential: false });
  const received = deliveries.length - over;
  expect(summary?.message).toBe(`${received} cleanup results · ${received} worktrees removed · 0 kept · 0 failed · ${over} not received.`);
}, 60_000);

it("gives an Archive Settled run's dropped routes up as unreported", async () => {
  const over = 2;
  const deliveries = Array.from({ length: ARCHIVE_BATCH_ROUTE_LIMIT + over }, (): Delivery => "afterBatch");
  const { view } = await bulkArchive(deliveries, { ledger: true, sequential: false });
  expect(view).toMatchObject({ finished: true, cleaned: deliveries.length - over, unreported: over, cleaning: 0 });
}, 60_000);

it("waits while the owner still reports a cleanup in progress", async () => {
  let receive!: (event: AgentEvent) => void;
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: async ({ threadId }) => ({ backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true }),
  };
  const hook = renderHook(() => useThreadNavigation(api));
  try {
    await act(async () => { await hook.result.current.archiveThreads([thread(0), thread(1)]); });
    act(() => receive(completed("settled-0")));
    const progress: AgentEvent = { backend: "codex", notification: { method: "archiveCleanup/progress", params: {
      batchId: "batch-1", total: 2, completed: 1, queued: 0, active: [{ backend: "codex", threadId: "settled-1" }],
    } } };
    for (let tick = 0; tick < 3; tick++) {
      act(() => { vi.advanceTimersByTime(ARCHIVE_BATCH_IDLE_TIMEOUT_MS - 1); });
      act(() => receive(progress));
    }
    expect(hook.result.current.archiveCleanupSummaryNotice).toBeUndefined();
    act(() => receive(completed("settled-1")));
    expect(hook.result.current.archiveCleanupSummaryNotice?.message)
      .toBe("2 cleanup results · 2 worktrees removed · 0 kept · 0 failed.");
  } finally { hook.unmount(); }
});

// Model: per thread, an archive reply (pending), then at most one of its
// completion or its abandonment, interleaved in any order across threads.
// After archiving stops, the action settles exactly when every thread heard
// one of the two, and reports each abandoned one as not received.
type Fate = "completed" | "abandoned" | "silent";
const models = fc.array(fc.constantFrom<Fate>("completed", "abandoned", "silent"), { minLength: 1, maxLength: 12 })
  .chain((fates) => {
    const events = fates.flatMap((fate, index) => [
      { index, kind: "archived" as const },
      ...(fate === "silent" ? [] : [{ index, kind: fate }]),
    ]);
    return fc.tuple(fc.constant(fates), fc.shuffledSubarray(events, { minLength: events.length, maxLength: events.length }));
  });

it("settles a summary or a ledger exactly when every cleanup completed or was given up on", () => {
  fc.assert(fc.property(models, ([fates, events]) => {
    const summary = new ArchiveActionSummary();
    const ledger = new ArchiveSettledLedger(fates.length);
    for (const { index, kind } of events) {
      const key = `codex:t${index}`;
      const ref = { id: `t${index}`, source: "codex" as const };
      if (kind === "archived") {
        summary.archived(key, { backend: "codex", threadId: ref.id, cleanup: [], cleanupPending: true });
        ledger.archived(ref, { key, cleanup: [], cleanupPending: true });
      } else if (kind === "completed") {
        summary.cleanupCompleted(key, { backend: "codex", threadId: ref.id, cleanup: [REMOVED] });
        ledger.cleanupCompleted(key, { cleanup: [REMOVED] });
      } else {
        summary.cleanupAbandoned(key);
        ledger.cleanupAbandoned(key);
      }
    }
    summary.finishArchiving();
    ledger.finishArchiving();
    const count = (fate: Fate) => fates.filter((item) => item === fate).length;
    const settled = count("silent") === 0;
    expect(summary.settled).toBe(settled);
    expect(ledger.view()).toMatchObject({ finished: settled, cleaned: count("completed"), unreported: count("abandoned"), cleaning: count("silent") });
    const notice = summary.takeNotice();
    if (!settled) expect(notice).toBeUndefined();
    else {
      expect(notice?.message).toBe(`${count("completed")} cleanup results · ${count("completed")} worktrees removed · 0 kept · 0 failed${
        count("abandoned") ? ` · ${count("abandoned")} not received` : ""}.`);
    }
  }), { numRuns: 200 });
});
