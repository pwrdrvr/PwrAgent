import { act, renderHook, waitFor } from "@testing-library/react";
import fc from "fast-check";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind, ArchiveCleanupProgress } from "@pwragent/shared/contracts/normalized-app-server";
import { type NavigationRow } from "@pwragent/shared/contracts/navigation";
import type { ArchiveCleanupSlotRow } from "../../features/notifications/ArchiveCleanupProgressBody";
import { ARCHIVE_CLEANUP_SLOTS } from "../archive-cleanup-notice";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation } from "../useThreadNavigation";

// The archive cleanup notice is promised to keep one geometry for a batch:
// exactly ARCHIVE_CLEANUP_SLOTS rows, a running job in the same row until it
// ends, a dismissed batch gone for good, and the session's minimize choice.
// Events come from the owner's progress publisher, which always sends them as
// backend "codex" whatever the archived thread's own backend is.

function fixture() {
  const listeners = new Set<(event: AgentEvent) => void>();
  const row = (id: string): NavigationRow => ({
    id, source: "codex", title: id, titleSource: "explicit", ref: { backend: "codex", threadId: id },
    rowRevision: "r", linkedDirectories: [], inbox: { inInbox: true }, ordinaryChildCount: 0,
    nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown",
  });
  const api: DesktopApi = {
    archiveThread: vi.fn<NonNullable<DesktopApi["archiveThread"]>>(async ({ backend, threadId }) =>
      ({ backend, threadId, archivedAt: 1, cleanup: [], cleanupPending: true })),
    getNavigationQueryPage: async ({ query }) => {
      const rows = query.kind === "lens" && query.roots !== "pinned" ? ["a", "b"].map(row) : [];
      return { protocol: 2, queryKey: JSON.stringify(query), generation: "g", ownerEpoch: "owner", countsRevision: "r",
        coverage: { state: "complete" }, counts: { total: rows.length, active: 0, unread: 0, review: 0 },
        entries: rows.map((item) => ({ row: item, placement: { kind: "root" }, orderKey: item.id })), directories: [], complete: true };
    },
    getNavigationSelectedDetail: async ({ ref }) => ({ protocol: 2, ref, revision: "r", readiness: "ready",
      identity: "present", thread: row(ref.threadId) }),
    releaseNavigationQuery: async () => undefined,
    onAgentEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { api, emit: (event: AgentEvent) => { for (const listener of listeners) listener(event); } };
}

const progressEvent = (params: ArchiveCleanupProgress): AgentEvent => ({
  backend: "codex", notification: { method: "archiveCleanup/progress", params },
});

type Rows = readonly (ArchiveCleanupSlotRow | undefined)[];
type Hook = ReturnType<typeof useThreadNavigation>;

function rowsOf(current: Hook): Rows | undefined {
  const body = current.archiveCleanupProgressNotice?.body as ReactElement<{ rows: Rows }> | undefined;
  return body?.props.rows;
}

async function mount() {
  const f = fixture();
  const hook = renderHook(() => useThreadNavigation(f.api));
  await waitFor(() => expect(hook.result.current.selectedThreadConfigurationReady).toBe(true));
  return { ...f, hook };
}

beforeEach(() => vi.spyOn(document, "hasFocus").mockReturnValue(true));
afterEach(() => vi.restoreAllMocks());

// Caught: the title fallback keyed the window's archive context by the
// event's backend ("codex"), so a Claude thread's row showed its checkout id.
it("names a non-Codex job from the window's archive context", async () => {
  const f = await mount();
  const { result } = f.hook;
  await act(async () => {
    await result.current.archiveThread({ ...result.current.threads.find((thread) => thread.id === "b")!,
      source: "claude", title: "Repair build caching" });
  });
  act(() => f.emit(progressEvent({ batchId: "claude-batch", queued: 1, completed: 0, total: 2,
    active: [{ backend: "claude", threadId: "b", worktreePath: "/contrived/worktrees/mwzx9hhf/PwrAgnt" }] })));
  const rows = rowsOf(result.current);
  expect(rows?.filter(Boolean).map((row) => [row!.name, row!.checkout])).toEqual([["Repair build caching", "mwzx9hhf/PwrAgnt"]]);
});

// Caught: archiving one thread from the list showed its Undo card and a
// "Cleaning up archived worktrees · 0 of 1" card naming the same thread. The
// progress card is for batches; a lone cleanup belongs to the Undo card while
// that card names its thread, and gets the progress card back once the Undo
// card is gone (ran out, closed, or replaced by another undoable action).
// Oracle over every small batch shape and every Undo card state: hidden only
// for one job whose thread the shown card names, or one job still waiting
// unnamed while an archive's card shows.
it("leaves a lone cleanup to its archive's Undo card only while that card names it", async () => {
  const f = await mount();
  const { result } = f.hook;
  // The owner sends every event as "codex"; job "a" is a Claude thread.
  const job = (id: string) => ({ backend: (id === "a" ? "claude" : "codex") as AppServerBackendKind, threadId: id,
    worktreePath: `/contrived/worktrees/${id}/PwrAgnt` });
  const keyOf = (id: string) => `${job(id).backend}:${id}`;
  // This window archived "a" itself, so it holds an archive context for it;
  // that alone must not hide a cleanup no Undo card names.
  await act(async () => {
    await result.current.archiveThread({ ...result.current.threads.find((thread) => thread.id === "a")!, source: "claude" });
  });
  const shapes = [[], ["a"], ["b"], ["a", "b"]];
  let batch = 0;
  for (const shownCard of [[], ["a"], ["b"]]) {
    act(() => result.current.setArchiveUndoShownKeys(shownCard.map(keyOf)));
    for (const active of shapes) {
      for (const queued of [0, 1]) {
        for (const completed of [0, 1]) {
          const total = active.length + queued + completed;
          const batchId = `lone-${batch++}`;
          act(() => f.emit(progressEvent({ batchId, queued, completed, total, active: active.map(job) })));
          const lone = total === 1 && shownCard.length > 0;
          const coveredByCard = lone && (active.length ? shownCard.includes(active[0]!) : queued === 1);
          const expected = active.length + queued > 0 && !coveredByCard;
          const label = JSON.stringify({ shownCard, active, queued, completed });
          expect({ label, shown: result.current.archiveCleanupProgressNotice?.id })
            .toEqual({ label, shown: expected ? `archive-cleanup:${batchId}` : undefined });
        }
      }
    }
  }
  // The Undo card runs out (or another action takes it) mid-cleanup: the
  // still-running cleanup gets its progress card, rows and all.
  act(() => result.current.setArchiveUndoShownKeys([keyOf("a")]));
  act(() => f.emit(progressEvent({ batchId: "outlasts", queued: 0, completed: 0, total: 1, active: [job("a")] })));
  expect(result.current.archiveCleanupProgressNotice).toBeUndefined();
  act(() => result.current.setArchiveUndoShownKeys([]));
  expect(result.current.archiveCleanupProgressNotice?.id).toBe("archive-cleanup:outlasts");
  expect(rowsOf(result.current)?.filter(Boolean).map((row) => row!.key)).toEqual(["claude:a"]);
  // A second archive joining the lone batch makes it a batch: the card shows.
  act(() => result.current.setArchiveUndoShownKeys([keyOf("a")]));
  act(() => f.emit(progressEvent({ batchId: "growing", queued: 0, completed: 0, total: 1, active: [job("a")] })));
  expect(result.current.archiveCleanupProgressNotice).toBeUndefined();
  act(() => f.emit(progressEvent({ batchId: "growing", queued: 1, completed: 0, total: 2, active: [job("a")] })));
  expect(result.current.archiveCleanupProgressNotice?.id).toBe("archive-cleanup:growing");
});

// Caught: the owner reports a lone cleanup as soon as it queues the job, but
// the Undo card is offered only once the archive and its refresh return. In
// between, the progress card showed and then vanished when the Undo card
// came. A thread this window is still archiving counts as named by its card.
it("holds a lone cleanup's card while its archive has yet to offer the Undo card", async () => {
  const f = await mount();
  const { result } = f.hook;
  let release: (() => void) | undefined;
  vi.mocked(f.api.archiveThread!).mockImplementationOnce(async ({ backend, threadId }) => {
    await new Promise<void>((resolve) => { release = resolve; });
    return { backend, threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
  });
  let archiving: Promise<unknown> | undefined;
  await act(async () => {
    archiving = result.current.archiveThread(result.current.threads.find((thread) => thread.id === "b")!);
  });
  await waitFor(() => expect(release).toBeDefined());
  const job = { backend: "codex" as const, threadId: "b", worktreePath: "/contrived/worktrees/b/PwrAgnt" };
  act(() => f.emit(progressEvent({ batchId: "in-flight", queued: 1, completed: 0, total: 1, active: [] })));
  expect(result.current.archiveCleanupProgressNotice).toBeUndefined();
  act(() => f.emit(progressEvent({ batchId: "in-flight", queued: 0, completed: 0, total: 1, active: [job] })));
  expect(result.current.archiveCleanupProgressNotice).toBeUndefined();
  // Another thread's lone cleanup is not this archive's.
  act(() => f.emit(progressEvent({ batchId: "other", queued: 0, completed: 0, total: 1,
    active: [{ ...job, threadId: "a", worktreePath: "/contrived/worktrees/a/PwrAgnt" }] })));
  expect(result.current.archiveCleanupProgressNotice?.id).toBe("archive-cleanup:other");
  act(() => f.emit(progressEvent({ batchId: "in-flight", queued: 0, completed: 0, total: 1, active: [job] })));
  // The archive returns; this hook offers no Undo card, so the cleanup that
  // is still running gets its progress card.
  await act(async () => {
    release!();
    await archiving;
  });
  expect(result.current.archiveCleanupProgressNotice?.id).toBe("archive-cleanup:in-flight");
});

type Command =
  | { kind: "progress"; batch: 0 | 1; active: string[]; queued: number }
  | { kind: "drain"; batch: 0 | 1 }
  | { kind: "dismiss" }
  | { kind: "toggle" };

const JOBS = ["a", "b", "c", "d", "e", "f"];
const backendOf = (job: string): AppServerBackendKind => (job === "c" || job === "f" ? "claude" : "codex");

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    kind: fc.constant("progress" as const),
    batch: fc.constantFrom(0 as const, 1 as const),
    active: fc.shuffledSubarray(JOBS, { maxLength: ARCHIVE_CLEANUP_SLOTS }),
    queued: fc.nat({ max: 3 }),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("drain" as const), batch: fc.constantFrom(0 as const, 1 as const) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "dismiss" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "toggle" as const }) },
);

let runs = 0;

async function replay(f: Awaited<ReturnType<typeof mount>>, commands: readonly Command[]) {
  const { result } = f.hook;
  // One mounted hook serves every run (the policy's mounted-tree budget), so
  // each run takes fresh batch ids and starts from the hook's own choice.
  const prefix = `run-${runs++}`;
  act(() => result.current.dismissArchiveCleanupProgressNotice());
  let minimized = false;
  let shownBatch: string | undefined;
  const dismissed = new Set<string>();
  let previous: { batch: string; rows: Rows } | undefined;
  let latestBatch = 0;
  for (const [step, cmd] of commands.entries()) {
    // The owner runs one queue and numbers its batches upward, so an older
    // batch's update never follows a newer one. A newer batch's empty update
    // is how the owner clears a batch whose last update was coalesced.
    if (cmd.kind === "progress" || cmd.kind === "drain") {
      if (cmd.batch < latestBatch) continue;
      latestBatch = cmd.batch;
    }
    const label = `${step}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "toggle") {
      const toggle = result.current.archiveCleanupProgressNotice?.minimize?.onToggle;
      if (!toggle) continue;
      act(() => toggle());
      minimized = !minimized;
    } else if (cmd.kind === "dismiss") {
      if (shownBatch) dismissed.add(shownBatch);
      act(() => result.current.dismissArchiveCleanupProgressNotice());
      shownBatch = undefined;
    } else {
      const batch = `${prefix}:${cmd.batch}`;
      const active = cmd.kind === "progress" ? cmd.active : [];
      const queued = cmd.kind === "progress" ? cmd.queued : 0;
      act(() => f.emit(progressEvent({ batchId: batch, queued, completed: 1, total: active.length + queued + 1,
        active: active.map((job) => ({ backend: backendOf(job), threadId: job, worktreePath: `/contrived/worktrees/${job}/PwrAgnt` })) })));
      shownBatch = dismissed.has(batch) || active.length + queued === 0 ? undefined : batch;
    }
    const notice = result.current.archiveCleanupProgressNotice;
    const rows = rowsOf(result.current);
    expect({ label, shown: notice?.id }).toEqual({ label, shown: shownBatch && `archive-cleanup:${shownBatch}` });
    if (!shownBatch || !rows) {
      previous = undefined;
      continue;
    }
    expect({ label, slots: rows.length }).toEqual({ label, slots: ARCHIVE_CLEANUP_SLOTS });
    expect({ label, minimized: notice?.minimize?.minimized }).toEqual({ label, minimized });
    if (cmd.kind === "progress") {
      expect({ label, keys: rows.flatMap((row) => row ? [row.key] : []).sort() })
        .toEqual({ label, keys: cmd.active.map((job) => `${backendOf(job)}:${job}`).sort() });
    }
    if (previous?.batch === shownBatch) {
      for (const [index, row] of previous.rows.entries()) {
        if (row && rows.some((next) => next?.key === row.key)) {
          expect({ label, key: row.key, slot: rows[index]?.key }).toEqual({ label, key: row.key, slot: row.key });
        }
      }
    }
    previous = { batch: shownBatch, rows };
  }
  if (minimized) {
    // Leave the session expanded for the next run's model.
    act(() => f.emit(progressEvent({ batchId: `${prefix}:reset`, queued: 1, completed: 0, total: 1, active: [] })));
    act(() => result.current.archiveCleanupProgressNotice?.minimize?.onToggle());
  }
}

it("keeps one row per slot, keeps each running job in its row, and honors dismissal and minimize", async () => {
  const f = await mount();
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
    async (commands) => { await replay(f, commands); }), { numRuns: 5 });
});
