import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ArchiveThreadCleanupResult } from "@pwragent/shared/contracts/normalized-app-server";
import { ArchiveSettledLedger } from "../../features/maintenance/archive-settled-run";
import { ARCHIVE_BATCH_IDLE_TIMEOUT_MS } from "../archive-batch-routes";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation, type ArchiveBatchReporter } from "../useThreadNavigation";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const REMOVED: ArchiveThreadCleanupResult = { removedWorktree: true, deletedBranch: true, worktreePath: "/contrived/worktrees/gone" };
const THREADS = 4;

function thread(index: number): NavigationThreadSummary {
  return { id: `settled-${index}`, source: "codex", title: `Settled thread ${index}`, titleSource: "explicit",
    inbox: { inInbox: false, reason: "new-thread" }, linkedDirectories: [], settledAt: 1 } as NavigationThreadSummary;
}

/**
 * What the owner and the operator can do, in any order:
 * - `batch`: archive some threads with a reporter (Archive Settled). A
 *   thread whose cleanup is already queued answers pending and shares that
 *   cleanup's one completion, as `ThreadArchiveCoordinator` does.
 * - `single`: archive one thread on its own; the owner may refuse it.
 * - `deliver` / `lose`: a queued cleanup completes, or its completion never
 *   comes (an owner restart).
 * - `progress`: the owner reports its queue.
 * - `advance`: time passes.
 */
type Command =
  | { kind: "batch"; threads: number[]; queues: boolean[] }
  | { kind: "single"; thread: number; refused: boolean; queues: boolean }
  | { kind: "deliver"; thread: number }
  | { kind: "lose"; thread: number }
  | { kind: "progress" }
  | { kind: "advance"; ms: number };

const index = fc.integer({ min: 0, max: THREADS - 1 });
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("batch" as const), threads: fc.uniqueArray(index, { minLength: 1, maxLength: THREADS }),
    queues: fc.array(fc.boolean(), { minLength: THREADS, maxLength: THREADS }) }),
  fc.record({ kind: fc.constant("single" as const), thread: index, refused: fc.boolean(), queues: fc.boolean() }),
  fc.record({ kind: fc.constant("deliver" as const), thread: index }),
  fc.record({ kind: fc.constant("deliver" as const), thread: index }),
  fc.record({ kind: fc.constant("lose" as const), thread: index }),
  fc.constant({ kind: "progress" as const }),
  fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: ARCHIVE_BATCH_IDLE_TIMEOUT_MS / 3 }) }),
);
const scenario = fc.array(command, { minLength: 1, maxLength: 16, size: "max" });

type Cleanup = { id: number; thread: number };

async function replay(commands: readonly Command[]): Promise<void> {
  let receive!: (event: AgentEvent) => void;
  let nextCleanup = 0;
  const queued = new Map<number, Cleanup>();
  let plan: { queues: boolean; refused: boolean } = { queues: true, refused: false };
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: async ({ threadId }) => {
      const at = Number(threadId.split("-")[1]);
      if (plan.refused) throw new Error("Provider refused the archive.");
      // A second request for a queued cleanup shares its one completion.
      if (queued.has(at)) return { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
      if (!plan.queues) return { backend: "codex", threadId, archivedAt: 1, cleanup: [REMOVED] };
      queued.set(at, { id: nextCleanup++, thread: at });
      return { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
    },
  };
  const hook = renderHook(() => useThreadNavigation(api));
  // The threads a batch still waits on. The owner names a completion by its
  // thread, so a batch hears the next completion for each one it waits on.
  type Batch = { ledger: ArchiveSettledLedger; awaiting: Set<number> };
  const batches: Batch[] = [];
  const complete = (entry: Cleanup) => {
    for (const batch of batches) batch.awaiting.delete(entry.thread);
    act(() => receive({ backend: "codex", notification: {
    method: "thread/archiveCleanup/completed",
    params: { threadId: `settled-${entry.thread}`, archivedAt: 1, cleanup: [REMOVED] },
  } }));
  };
  // Time since the owner last reported work in its queue. Once it has reached
  // the idle timeout, a batch may have given up on cleanups that were only slow.
  let quiet = 0;
  let wentQuiet = false;
  try {
    for (const cmd of commands) {
      if (cmd.kind === "batch") {
        const ledger = new ArchiveSettledLedger(cmd.threads.length);
        const reporter: ArchiveBatchReporter = {
          archived: (archived, result) => ledger.archived(archived, result),
          cleanupCompleted: (key, completion) => ledger.cleanupCompleted(key, completion),
          failed: (failed, message) => ledger.failed(`${failed.source}:${failed.id}`, failed, message),
          cleanupAbandoned: (key) => ledger.cleanupAbandoned(key),
        };
        const batch: Batch = { ledger, awaiting: new Set() };
        batches.push(batch);
        for (const at of cmd.threads) {
          plan = { queues: cmd.queues[at]!, refused: false };
          await act(async () => {
            await hook.result.current.archiveThreads([thread(at)], { sequential: true, reporter });
          });
          if (queued.has(at)) batch.awaiting.add(at);
        }
        ledger.finishArchiving();
      } else if (cmd.kind === "single") {
        plan = { queues: cmd.queues, refused: cmd.refused };
        await act(async () => { await hook.result.current.archiveThread(thread(cmd.thread)); });
      } else if (cmd.kind === "deliver" || cmd.kind === "lose") {
        const entry = queued.get(cmd.thread);
        if (!entry) continue;
        queued.delete(cmd.thread);
        if (cmd.kind === "deliver") complete(entry);
      } else if (cmd.kind === "progress") {
        const [active] = queued.values();
        if (active) quiet = 0;
        act(() => receive({ backend: "codex", notification: { method: "archiveCleanup/progress", params: {
          batchId: "owner-batch", total: queued.size, completed: 0, queued: Math.max(0, queued.size - 1),
          active: active ? [{ backend: "codex", threadId: `settled-${active.thread}` }] : [],
        } } }));
      } else {
        quiet += cmd.ms;
        if (quiet >= ARCHIVE_BATCH_IDLE_TIMEOUT_MS) wentQuiet = true;
        act(() => { vi.advanceTimersByTime(cmd.ms); });
      }
    }
    // The owner finishes what it still has; then the quiet outlasts the timeout.
    for (const entry of [...queued.values()]) {
      queued.delete(entry.thread);
      complete(entry);
    }
    act(() => { vi.advanceTimersByTime(ARCHIVE_BATCH_IDLE_TIMEOUT_MS + 1); });

    for (const [at, batch] of batches.entries()) {
      const view = batch.ledger.view();
      // Threads whose completion never came while this batch waited.
      const lost = batch.awaiting.size;
      // Every batch ends, and accounts for each archived thread once.
      expect({ batch: at, finished: view.finished, accounted: view.cleaned + view.unreported })
        .toEqual({ batch: at, finished: true, accounted: view.archived });
      // While the owner kept reporting, only a lost completion goes unreported:
      // a delivered one reaches every batch waiting on that thread. A batch
      // still waiting on a lost cleanup takes the thread's next completion,
      // since that reports the worktree as it now is.
      if (!wentQuiet) {
        expect({ batch: at, unreported: view.unreported, cleaned: view.cleaned })
          .toEqual({ batch: at, unreported: lost, cleaned: view.archived - lost });
      }
    }
  } finally { hook.unmount(); }
}

// Counterexample: two batches wait on one queued cleanup. The owner sends one
// completion; the first batch's route had been replaced by the second's, so
// the first never finished and never timed out.
it("finishes both batches that wait on one queued cleanup", () => replay([
  { kind: "batch", threads: [0], queues: [true, true, true, true] },
  { kind: "batch", threads: [0], queues: [true, true, true, true] },
]));

// Counterexample: a thread archived on its own while a batch waits on its
// queued cleanup. The refused request dropped the batch's route too.
it("keeps a batch's route when another archive of the thread is refused", () => replay([
  { kind: "batch", threads: [0], queues: [true, true, true, true] },
  { kind: "single", thread: 0, refused: true, queues: true },
]));

// Permitted outcome: a batch still waits on a cleanup the owner lost when
// another archive of the thread starts a new one. That one's completion
// reaches both batches; it reports the thread's worktree as it now is.
it("credits a batch waiting on a lost cleanup with the thread's next one", () => replay([
  { kind: "batch", threads: [0], queues: [true, false, false, false] },
  { kind: "lose", thread: 0 },
  { kind: "batch", threads: [0], queues: [true, false, false, false] },
  { kind: "single", thread: 0, refused: false, queues: false },
]));

it("finishes every batch and counts each cleanup once, whatever the owner does", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
});
