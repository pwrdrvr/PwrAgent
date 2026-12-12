import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { ArchiveThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadActionErrorEvent } from "../../notifications/thread-action-error-notice";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadNavigation } from "../../../lib/useThreadNavigation";
import { ARCHIVE_SETTLED_AGE_OPTIONS, type ArchiveSettledAgeOptionId } from "../../navigation/archive-settled";
import { archiveSettledStatus } from "../ArchiveSettledView";
import { sessionHideLabel, useThreadMaintenanceSession } from "../thread-maintenance-session";
import {
  archiveSettledArchiving,
  threadMaintenanceAccess,
  useThreadMaintenanceArchiveSettled,
} from "../useArchiveSettledRun";

afterEach(cleanup);

/**
 * Archive Settled across the layers App wires together: the real thread
 * navigation archive (sequential, prerequisite skips, cleanup routing), the
 * real Thread Maintenance session reducer, and the App-level run. The owner
 * is a fake whose archive replies, cleanup completions and progress events
 * the generated commands release one at a time, in any order the owner can
 * produce them, including a completion that lands before its reply.
 *
 * Promises checked after every step:
 * - No archive notice or archive error is raised for a batch thread.
 * - A run that is still archiving is never dropped: no launch, find, reset
 *   or close takes it out of "running", and its session stays alive.
 * - Counts only grow, archived + failed + unconfirmed never pass the total, and cleaned
 *   never passes archived.
 * - The owner is asked to archive only threads of the selected projects,
 *   each at most once, never a settled parent after its sub-thread failed,
 *   and nothing after Stop beyond the thread already in flight.
 * - The separate cleanup card is hidden exactly while the run is busy.
 * - Once every reply and completion is in, the run is finished.
 *
 * Each scenario runs in a local window or in a window fronting a peer, where
 * the threads are the peer's, every owner event carries the peer's target,
 * and the window offers only Archive Settled. There, also:
 * - A plain Thread maintenance launch opens nothing, and nothing expands.
 * - No settled thread stays in Settled for want of a backend.
 * In both windows, the hidden notice's label tells the truth: a sidebar
 * launch reopens the session exactly when the label says it does.
 */

const DAY = 86_400_000;
const NOW = Date.now();
const CODEX = {
  kind: "codex", label: "Codex", available: true, methods: [],
  capabilities: { archiveThread: true }, executionModes: [],
} as unknown as BackendSummary;
const PROJECTS = ["/contrived/harbor", "/contrived/lighthouse", "/contrived/tidepool"].map((key) => ({
  key, kind: "directory", label: key.split("/").pop()!,
}));

function thread(id: string, project: number, settledDaysAgo: number | undefined, parent?: string): NavigationThreadSummary {
  return {
    id, source: "codex", title: `Contrived ${id}`, titleSource: "explicit", executionMode: "default",
    createdAt: NOW - 60 * DAY, updatedAt: NOW - 40 * DAY, inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [], checkoutProject: { key: PROJECTS[project]!.key, label: PROJECTS[project]!.label },
    ...(settledDaysAgo !== undefined ? { settledAt: NOW - settledDaysAgo * DAY } : {}),
    ...(parent ? { parentThreadId: parent, parentThreadBackend: "codex" } : {}),
  } as NavigationThreadSummary;
}

// Each project: settled roots of mixed ages, a settled tray with two
// sub-threads, and an unsettled thread that must never be archived.
const THREADS: NavigationThreadSummary[] = PROJECTS.flatMap((_, p) => [
  thread(`p${p}-old`, p, 40),
  thread(`p${p}-week`, p, 8),
  thread(`p${p}-new`, p, 2),
  thread(`p${p}-tray`, p, 12),
  thread(`p${p}-tray-a`, p, undefined, `p${p}-tray`),
  thread(`p${p}-tray-b`, p, undefined, `p${p}-tray`),
  thread(`p${p}-active`, p, undefined),
]);
const PEER: FederationRemoteTarget = { scope: "remote", instanceId: "peer-contrived-studio" };
const PEER_THREADS: NavigationThreadSummary[] = THREADS.map((entry) => ({
  ...entry,
  federation: {
    ref: { backend: "codex", threadId: entry.id, target: PEER }, instanceLabel: "Studio",
    peerStatus: "connected", capabilities: ["turn_control"],
  },
}) as NavigationThreadSummary);
type Window = "local" | "peer";
const windowGlobal = window as typeof window & { __pwragentFederationTarget?: FederationRemoteTarget };
const PROJECT_OF = new Map(THREADS.map((entry) => [entry.id, Number(entry.id[1])]));
const PARENT_OF = new Map(THREADS.flatMap((entry) => entry.parentThreadId ? [[entry.id, entry.parentThreadId] as const] : []));

type Fate = "clean" | "skipped" | "pending" | "pendingSkipped" | "pendingError" | "throws" | "lostReply";
type Command =
  | { kind: "launchSettled"; project: number; age: ArchiveSettledAgeOptionId }
  | { kind: "launchPlain" }
  | { kind: "expand" }
  | { kind: "toggle"; project: number }
  | { kind: "start" }
  | { kind: "stop" }
  | { kind: "reply"; fate: Fate; early: boolean }
  | { kind: "complete"; pick: number }
  | { kind: "progress"; active: number; queued: number }
  | { kind: "minimize" }
  | { kind: "restore" }
  | { kind: "hide" }
  | { kind: "close" };

const command: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("launchSettled" as const), project: fc.nat({ max: 2 }),
    age: fc.constantFrom<ArchiveSettledAgeOptionId>("1d", "3d", "7d", "30d", "all") }), weight: 2 },
  fc.constant({ kind: "launchPlain" as const }),
  fc.constant({ kind: "expand" as const }),
  fc.record({ kind: fc.constant("toggle" as const), project: fc.nat({ max: 2 }) }),
  { arbitrary: fc.constant({ kind: "start" as const }), weight: 3 },
  fc.constant({ kind: "stop" as const }),
  { arbitrary: fc.record({ kind: fc.constant("reply" as const),
    fate: fc.constantFrom<Fate>("clean", "skipped", "pending", "pendingSkipped", "pendingError", "throws", "lostReply"), early: fc.boolean() }), weight: 6 },
  { arbitrary: fc.record({ kind: fc.constant("complete" as const), pick: fc.nat({ max: 7 }) }), weight: 3 },
  fc.record({ kind: fc.constant("progress" as const), active: fc.nat({ max: 4 }), queued: fc.nat({ max: 3 }) }),
  fc.constant({ kind: "minimize" as const }),
  fc.constant({ kind: "restore" as const }),
  fc.constant({ kind: "hide" as const }),
  fc.constant({ kind: "close" as const }),
);
const scenario = fc.tuple(
  fc.constantFrom<Window>("local", "peer"),
  fc.array(command, { minLength: 8, maxLength: 60, size: "max" }),
);

const SKIPPED = { removedWorktree: false, deletedBranch: false, worktreePath: "/contrived/kept", skippedReason: "Uncommitted changes over the snapshot limit." };
const completion = (threadId: string, fate: Fate, target?: FederationRemoteTarget): AgentEvent => ({
  backend: "codex", ...(target ? { federationTarget: target } : {}), notification: {
  method: "thread/archiveCleanup/completed",
  params: { threadId, archivedAt: 1, cleanup: fate === "pendingSkipped" ? [SKIPPED] : [],
    ...(fate === "pendingError" ? { error: "Cleanup worker exited." } : {}) },
} });

async function replay(commands: readonly Command[], windowKind: Window = "local"): Promise<void> {
  const peer = windowKind === "peer";
  const target = peer ? PEER : undefined;
  const threads = peer ? PEER_THREADS : THREADS;
  if (peer) windowGlobal.__pwragentFederationTarget = PEER;
  else delete windowGlobal.__pwragentFederationTarget;
  let receive!: (event: AgentEvent) => void;
  const inFlight: { threadId: string; resolve: (value: ArchiveThreadResponse) => void; reject: (error: Error) => void }[] = [];
  const completions: { threadId: string; fate: Fate }[] = [];
  const requested: string[] = [];
  const failed = new Set<string>();
  const lostReplies = new Set<string>();
  const onThreadActionError = vi.fn<(event: ThreadActionErrorEvent) => void>();
  const api: DesktopApi = {
    onAgentEvent: (listener) => { receive = listener; return () => {}; },
    archiveThread: ({ threadId }) => new Promise((resolve, reject) => {
      requested.push(threadId);
      inFlight.push({ threadId, resolve, reject });
    }),
  };
  const notices: unknown[] = [];
  const hook = renderHook(() => {
    const navigation = useThreadNavigation(api, { onThreadActionError });
    const session = useThreadMaintenanceSession();
    // App's own derivation for this window.
    const settled = useThreadMaintenanceArchiveSettled(session, threadMaintenanceAccess(true), {
      threads, directories: PROJECTS, archiveThreads: navigation.archiveThreads,
      ...(navigation.archiveCleanupProgress ? { archiveCleanupProgress: navigation.archiveCleanupProgress } : {}),
      ...(navigation.archiveCleanupProgressNotice ? { archiveCleanupProgressNotice: navigation.archiveCleanupProgressNotice } : {}),
    }, [CODEX]);
    notices.push(navigation.archiveThreadNotice);
    return { navigation, session, settled };
  });
  const flush = async () => { await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); }); };
  // The dialog's Settled threads tab reports the run to the session, as
  // ArchiveSettledFrame does on every render.
  const reportStatus = () => act(() => {
    const { session, settled } = hook.result.current;
    if (session.session?.settled) session.report(archiveSettledStatus(settled.archiveSettled));
  });

  let started: { order: string[]; selected: Set<number> } | undefined;
  let stoppedAfter: number | undefined;
  let last = { archived: 0, failed: 0, cleaned: 0 };
  const check = (label: string) => {
    const { settled, session, navigation } = hook.result.current;
    const state = settled.archiveSettled.state;
    expect(notices.filter(Boolean), `${label}: an archive notice appeared`).toEqual([]);
    expect(onThreadActionError.mock.calls.filter(([event]) => event.kind === "archive-thread" && event.message),
      `${label}: an archive error reached the error channel`).toEqual([]);
    if (started && state.phase === "running") {
      const { run } = state;
      expect(run.unconfirmed, label).toBe(lostReplies.size);
      expect(run.archived + run.failed + run.unconfirmed, label).toBeLessThanOrEqual(run.total);
      expect(run.cleaned, label).toBeLessThanOrEqual(run.archived);
      expect(run.archived >= last.archived && run.failed >= last.failed && run.cleaned >= last.cleaned,
        `${label}: counts went backwards`).toBe(true);
      last = { archived: run.archived, failed: run.failed, cleaned: run.cleaned };
      expect(settled.cleanupNotice, `${label}: cleanup card shown while busy`).toBe(run.finished ? navigation.archiveCleanupProgressNotice : undefined);
    }
    if (!started && state.phase === "review") {
      for (const project of state.projects) {
        expect(project.plan?.skippedCount ?? 0, `${label}: ${project.directory.label} kept settled threads it can archive`).toBe(0);
      }
    }
    const wasDone = doneSeen;
    if (started && !archivingDone() && !wasDone) {
      expect(state.phase, `${label}: a run still archiving was dropped`).toBe("running");
      expect(session.session, `${label}: the session of a run still archiving ended`).toBeDefined();
    }
    if (started) {
      expect(new Set(requested).size, `${label}: a thread was requested twice`).toBe(requested.length);
      for (const id of requested) {
        expect(started.order, `${label}: ${id} is not in the confirmed order`).toContain(id);
        expect(started.selected.has(PROJECT_OF.get(id)!), `${label}: ${id} is outside the selected projects`).toBe(true);
        expect(id.endsWith("-active"), `${label}: an unsettled thread was archived`).toBe(false);
      }
      for (const [child, parent] of PARENT_OF) {
        if (failed.has(child) || lostReplies.has(child)) expect(requested, `${label}: ${parent} archived after its sub-thread ${child} failed`).not.toContain(parent);
      }
      if (stoppedAfter !== undefined) {
        expect(requested.length, `${label}: archived past Stop`).toBeLessThanOrEqual(stoppedAfter + 1);
      }
    }
  };
  // Once archiving ends, closing may drop the run's view (cleanup keeps
  // going in the owner), so "done" is remembered rather than re-read.
  let doneSeen = false;
  const archivingDone = () => {
    const state = hook.result.current.settled.archiveSettled.state;
    if (state.phase === "running" && state.run.archivingDone) doneSeen = true;
    return doneSeen;
  };

  try {
    for (const [step, cmd] of commands.entries()) {
      const { settled, session } = hook.result.current;
      const controller = settled.archiveSettled;
      const label = `${step}: ${JSON.stringify(cmd)}`;
      switch (cmd.kind) {
        case "launchSettled": {
          // The sidebar's own entry: Archive Settled ▸ through its launcher.
          const before = session.session;
          // In a peer's window the sidebar is what the hidden notice names.
          const promise = peer && before?.noticeHidden ? sessionHideLabel(session.status, "it", true) : undefined;
          expect(settled.openArchiveSettled, `${label}: the sidebar has no Archive Settled`).toBeDefined();
          act(() => settled.openArchiveSettled!(PROJECTS[cmd.project]!,
            ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === cmd.age)!));
          if (promise) {
            const reopened = hook.result.current.session.session?.id === before!.id;
            expect(reopened, `${label}: the hidden notice said "${promise}"`).toBe(promise.includes("reopens"));
          }
          break;
        }
        case "launchPlain": {
          const before = session.session;
          act(() => settled.openThreadMaintenance({}));
          if (peer) {
            expect(hook.result.current.session.session, `${label}: a peer window opened Thread maintenance`).toBe(before);
          } else if (before?.noticeHidden) {
            // File → Thread Maintenance…, which the local hidden notice names.
            expect(sessionHideLabel(session.status, "it", false)).toContain("File → Thread Maintenance… reopens");
            expect(hook.result.current.session.session?.id, `${label}: File did not reopen the hidden session`).toBe(before.id);
          }
          break;
        }
        case "expand":
          if (peer) expect(settled.dialogSettled.onExpand, `${label}: a peer window can expand`).toBeUndefined();
          if (session.session?.settled) act(() => settled.dialogSettled.onExpand?.());
          break;
        case "toggle":
          act(() => controller.toggle(PROJECTS[cmd.project]!.key));
          break;
        case "start": {
          if (started || controller.state.phase !== "review" || !session.session?.settled) break;
          const review = controller.state;
          const selected = new Set(review.projects.flatMap((project) =>
            project.plan && review.selected.has(project.directory.key) ? [PROJECTS.findIndex((p) => p.key === project.directory.key)] : []));
          const order = review.projects.flatMap((project) =>
            project.plan && review.selected.has(project.directory.key) ? project.plan.archiveOrder.map((entry) => entry.id) : []);
          if (!order.length) break;
          started = { order, selected };
          act(() => controller.start());
          break;
        }
        case "stop":
          if (started && !archivingDone() && stoppedAfter === undefined) {
            stoppedAfter = requested.length;
            act(() => controller.stop());
          }
          break;
        case "reply": {
          const next = inFlight.shift();
          if (!next) break;
          if (cmd.fate === "lostReply") {
            lostReplies.add(next.threadId);
            next.reject(new Error("Federation peer “Studio” is not connected."));
          } else if (cmd.fate === "throws") {
            failed.add(next.threadId);
            next.reject(new Error("Provider refused the archive."));
          } else if (cmd.fate === "clean" || cmd.fate === "skipped") {
            next.resolve({ backend: "codex", threadId: next.threadId, archivedAt: 1, cleanup: cmd.fate === "skipped" ? [SKIPPED] : [] });
          } else {
            if (cmd.early) act(() => receive(completion(next.threadId, cmd.fate, target)));
            else completions.push({ threadId: next.threadId, fate: cmd.fate });
            next.resolve({ backend: "codex", threadId: next.threadId, archivedAt: 1, cleanup: [], cleanupPending: true });
          }
          break;
        }
        case "complete": {
          if (!completions.length) break;
          const [done] = completions.splice(cmd.pick % completions.length, 1);
          act(() => receive(completion(done!.threadId, done!.fate, target)));
          break;
        }
        case "progress":
          act(() => receive({ backend: "codex", ...(target ? { federationTarget: target } : {}), notification: {
            method: "archiveCleanup/progress", params: {
            batchId: "contrived:1", queued: cmd.queued, completed: 0, total: cmd.active + cmd.queued,
            active: requested.slice(0, cmd.active).map((threadId) => ({ backend: "codex", threadId })),
          } } } as AgentEvent));
          break;
        case "minimize":
          act(() => session.minimize());
          break;
        case "restore":
          act(() => session.restore());
          break;
        case "hide":
          act(() => session.hideNotice());
          break;
        case "close":
          // The dialog's Close: while archiving it only minimizes.
          if (archiveSettledArchiving(controller.state) && session.session?.settled) act(() => session.minimize());
          else act(() => session.discard());
          break;
      }
      await flush();
      reportStatus();
      check(label);
    }
    // Drain: every reply, then every completion, and the run must finish.
    if (started) {
      for (let guard = 0; guard < 64 && (inFlight.length || completions.length || !archivingDone()); guard += 1) {
        const next = inFlight.shift();
        if (next) next.resolve({ backend: "codex", threadId: next.threadId, archivedAt: 1, cleanup: [] });
        else if (completions.length) {
          const done = completions.shift()!;
          act(() => receive(completion(done.threadId, done.fate, target)));
        }
        await flush();
        reportStatus();
        check(`drain ${guard}`);
      }
      const state = hook.result.current.settled.archiveSettled.state;
      if (state.phase === "running") {
        expect(state.run.finished, "every reply and completion is in, but the run is unfinished").toBe(true);
      }
    }
  } finally {
    hook.unmount();
    delete windowGlobal.__pwragentFederationTarget;
  }
}

it("preserves the lost reply count across minimizing and restoring the archive session", async () => {
  await replay([
    { kind: "launchSettled", project: 0, age: "7d" },
    { kind: "start" },
    { kind: "minimize" },
    { kind: "reply", fate: "lostReply", early: false },
    { kind: "restore" },
  ]);
});

it("starts, stops and finishes a run while the session is closed and relaunched under it", async () => {
  await replay([
    { kind: "launchSettled", project: 0, age: "7d" },
    { kind: "start" },
    { kind: "reply", fate: "pending", early: false },
    { kind: "close" },
    { kind: "launchSettled", project: 1, age: "1d" },
    { kind: "reply", fate: "throws", early: false },
    { kind: "stop" },
    { kind: "reply", fate: "pendingSkipped", early: true },
    { kind: "complete", pick: 0 },
    { kind: "close" },
  ]);
});

// Shrunk from the generated search. Each fails with the rule it names
// broken: a skipped cleanup presented as a notice despite the reporter.
it("raises no notice for a batch thread whose cleanup was skipped", async () => {
  await replay([
    { kind: "launchSettled", project: 0, age: "1d" },
    { kind: "start" },
    { kind: "reply", fate: "skipped", early: false },
  ]);
});

// Caught Stop being ignored between threads: three more threads archived.
it("archives nothing past the thread in flight once Stop is pressed", async () => {
  await replay([
    { kind: "launchSettled", project: 0, age: "1d" },
    { kind: "start" },
    { kind: "stop" },
    { kind: "reply", fate: "clean", early: false },
    { kind: "reply", fate: "clean", early: false },
    { kind: "reply", fate: "clean", early: false },
  ]);
});

// Caught the cleanup progress card staying up beside the run's own view.
it("hides the separate cleanup card while the run is busy", async () => {
  await replay([
    { kind: "launchSettled", project: 0, age: "1d" },
    { kind: "progress", active: 0, queued: 1 },
    { kind: "start" },
  ]);
});

// No UI path resets or re-searches while archiving (Close minimizes, a launch
// reopens a busy session), so the generated search cannot reach these guards.
// Any future caller can, so the run must refuse them itself.
it("keeps a run that is still archiving when reset or a new search is asked for", async () => {
  const pending: (() => void)[] = [];
  const api: DesktopApi = {
    onAgentEvent: () => () => {},
    archiveThread: ({ threadId }) => new Promise((resolve) => {
      pending.push(() => resolve({ backend: "codex", threadId, archivedAt: 1, cleanup: [] }));
    }),
  };
  const hook = renderHook(() => {
    const navigation = useThreadNavigation(api);
    const session = useThreadMaintenanceSession();
    return useThreadMaintenanceArchiveSettled(session, { canMaintainThreads: true, canArchiveSettled: true },
      { threads: THREADS, directories: PROJECTS, archiveThreads: navigation.archiveThreads }, [CODEX]);
  });
  act(() => hook.result.current.openThreadMaintenance({ settled: { directory: PROJECTS[0]!, optionId: "1d" } }));
  await act(async () => { await Promise.resolve(); });
  act(() => hook.result.current.archiveSettled.start());
  await act(async () => { await Promise.resolve(); });
  act(() => hook.result.current.archiveSettled.reset());
  act(() => hook.result.current.archiveSettled.find({ option: hook.result.current.dialogSettled.controller.state.phase === "running"
    ? hook.result.current.dialogSettled.controller.state.scope.option : ARCHIVE_SETTLED_AGE_OPTIONS[0]!, directories: PROJECTS }));
  expect(hook.result.current.archiveSettled.state.phase).toBe("running");
  expect(pending).toHaveLength(1);
  hook.unmount();
});

// A peer's window: the peer's threads, events carrying the peer's target.
// Caught every settled thread staying in Settled when the window's peer was
// looked up among the other peers' backends, and the sidebar falling back to
// a dialog with no session when the window had no Thread maintenance.
it("archives a peer's settled threads through a minimized session in its window", async () => {
  await replay([
    { kind: "launchPlain" },
    { kind: "launchSettled", project: 0, age: "7d" },
    { kind: "expand" },
    { kind: "start" },
    { kind: "reply", fate: "pending", early: false },
    { kind: "minimize" },
    { kind: "hide" },
    { kind: "launchSettled", project: 1, age: "1d" },
    { kind: "reply", fate: "pendingSkipped", early: true },
    { kind: "complete", pick: 0 },
  ], "peer");
});

// Caught the hidden notice promising that the sidebar reopens a finished
// run, when a launch there starts a new search in its place.
it("tells the truth about what the sidebar does for a hidden finished run in a peer's window", async () => {
  await replay([
    { kind: "launchSettled", project: 0, age: "30d" },
    { kind: "start" },
    { kind: "reply", fate: "clean", early: false },
    { kind: "minimize" },
    { kind: "hide" },
    { kind: "launchSettled", project: 0, age: "30d" },
  ], "peer");
});

it("keeps every Archive Settled promise across launches, closes and owner replies in any order", async () => {
  await fc.assert(fc.asyncProperty(scenario, ([windowKind, commands]) => replay(commands, windowKind)), { numRuns: 5 });
});
