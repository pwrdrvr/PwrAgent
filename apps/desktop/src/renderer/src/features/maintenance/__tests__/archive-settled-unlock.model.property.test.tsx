import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ArchiveThreadCleanupResult,
  RemoveLockedThreadWorktreesRequest,
  RemoveLockedThreadWorktreesResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useThreadNavigation } from "../../../lib/useThreadNavigation";
import { allOutcomes } from "../archive-settled-run";
import { ThreadMaintenanceDialog } from "../ThreadMaintenanceDialog";
import { useThreadMaintenanceSession } from "../thread-maintenance-session";
import { useThreadMaintenanceArchiveSettled } from "../useArchiveSettledRun";

afterEach(cleanup);

const DAY = 86_400_000;
const NOW = Date.now();
const CODEX = {
  kind: "codex", label: "Codex", available: true, methods: [],
  capabilities: { archiveThread: true }, executionModes: [],
} as unknown as BackendSummary;
const PROJECT = { key: "/contrived/harbor", kind: "directory", label: "harbor" };

type ThreadFate =
  | { kind: "locked"; lockReason: string; pending: boolean; remote: boolean }
  | { kind: "multiLocked"; reasons: [string, string] }
  | { kind: "snapshotLimit" }
  | { kind: "olderLocked" }
  | { kind: "clean" };

type UnlockAnswer =
  | { kind: "removed" }
  | { kind: "relocked"; lockReason: string }
  | { kind: "keptOther" }
  | { kind: "failed" }
  | { kind: "reject" }
  | { kind: "empty" };

type Command =
  | { kind: "clickUnlock"; pick: number; doubleClick: boolean; syncThrow?: boolean }
  | { kind: "resolveUnlock"; pick: number; answer: UnlockAnswer }
  | { kind: "switchToCombined" }
  | { kind: "switchToSettled" }
  | { kind: "minimize" }
  | { kind: "restore" }
  | { kind: "restartRun" };

const lockTextArb = fc.constantFrom("release prep", "pairing session", "");

const threadFateArb: fc.Arbitrary<ThreadFate> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("locked" as const),
      lockReason: lockTextArb,
      pending: fc.boolean(),
      remote: fc.boolean(),
    }),
  },
  fc.record({ kind: fc.constant("multiLocked" as const), reasons: fc.tuple(lockTextArb, lockTextArb) }),
  fc.constant({ kind: "snapshotLimit" as const }),
  fc.constant({ kind: "olderLocked" as const }),
  fc.constant({ kind: "clean" as const }),
);

const answerArb: fc.Arbitrary<UnlockAnswer> = fc.oneof(
  fc.constant({ kind: "removed" as const }),
  fc.record({ kind: fc.constant("relocked" as const), lockReason: fc.constantFrom("hotfix in progress", "release prep", "") }),
  fc.constant({ kind: "keptOther" as const }),
  fc.constant({ kind: "failed" as const }),
  fc.constant({ kind: "reject" as const }),
  fc.constant({ kind: "empty" as const }),
);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("clickUnlock" as const),
      pick: fc.nat({ max: 6 }),
      doubleClick: fc.boolean(),
      syncThrow: fc.constantFrom(false, false, false, false, true),
    }),
  },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("resolveUnlock" as const), pick: fc.nat({ max: 6 }), answer: answerArb }) },
  { weight: 2, arbitrary: fc.constant({ kind: "switchToCombined" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "switchToSettled" as const }) },
  fc.constant({ kind: "minimize" as const }),
  fc.constant({ kind: "restore" as const }),
  fc.constant({ kind: "restartRun" as const }),
);

type Scenario = { fates: ThreadFate[]; commands: Command[] };
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  fates: fc.array(threadFateArb, { minLength: 1, maxLength: 4, size: "max" }),
  commands: fc.array(commandArb, { minLength: 4, maxLength: 24, size: "max" }),
});

function buildCleanup(threadIndex: number, fate: ThreadFate): ArchiveThreadCleanupResult[] {
  const path = (suffix: string) => `/contrived/w/t${threadIndex}-${suffix}/harbor`;
  switch (fate.kind) {
    case "locked":
      return [{
        removedWorktree: false, deletedBranch: false, worktreePath: path("a"),
        skippedReason: "Locked worktree",
        kept: { reason: "worktree-locked", worktreePath: path("a"), lockReason: fate.lockReason },
      }];
    case "multiLocked":
      return fate.reasons.map((lockReason, idx) => ({
        removedWorktree: false, deletedBranch: false, worktreePath: path(`m${idx}`),
        skippedReason: "Locked worktree",
        kept: { reason: "worktree-locked", worktreePath: path(`m${idx}`), lockReason },
      }));
    case "snapshotLimit":
      return [{
        removedWorktree: false, deletedBranch: false, worktreePath: path("big"),
        skippedReason: "Uncommitted changes over the snapshot limit.",
      }];
    case "olderLocked":
      return [{
        removedWorktree: false, deletedBranch: false, worktreePath: path("old"),
        skippedReason: "Git has it locked.",
      }];
    case "clean":
      return [{ removedWorktree: true, deletedBranch: true, worktreePath: path("clean") }];
  }
}

type ExpectedRow = {
  runEpoch: number;
  worktreePath: string;
  remoteInstanceId?: string;
  locked: boolean;
  expectedLockReason?: string;
  status: "initial" | "pending" | "done" | "relocked" | "keptOther" | "failed";
};

const REMOTE_BACKENDS = new Map<string, readonly BackendSummary[]>([["peer-1", [CODEX]]]);

function Harness(props: {
  api: DesktopApi;
  threads: NavigationThreadSummary[];
  onState: (state: {
    openSettled: () => void;
    startRun: () => void;
    minimize: () => void;
    restore: () => void;
    discard: () => void;
    getRun: () => ReturnType<typeof useThreadMaintenanceArchiveSettled>["archiveSettled"]["state"];
  }) => void;
}) {
  const navigation = useThreadNavigation(props.api);
  const session = useThreadMaintenanceSession();
  const settled = useThreadMaintenanceArchiveSettled(session, { canMaintainThreads: true, canArchiveSettled: true }, {
    threads: props.threads,
    directories: [PROJECT],
    archiveThreads: navigation.archiveThreads,
    ...(navigation.archiveCleanupProgress ? { archiveCleanupProgress: navigation.archiveCleanupProgress } : {}),
    ...(navigation.archiveCleanupProgressNotice ? { archiveCleanupProgressNotice: navigation.archiveCleanupProgressNotice } : {}),
  }, [CODEX], REMOTE_BACKENDS);
  props.onState({
    openSettled: () => settled.openThreadMaintenance({ settled: { directory: PROJECT, optionId: "1d" } }),
    startRun: () => settled.archiveSettled.start(),
    minimize: () => session.minimize(),
    restore: () => session.restore(),
    discard: () => session.discard(),
    getRun: () => settled.archiveSettled.state,
  });
  return session.session ? (
    <ThreadMaintenanceDialog
      key={session.session.id}
      desktopApi={props.api}
      onClose={session.discard}
      onMinimize={session.minimize}
      minimized={session.session.minimized}
      onStatus={session.report}
      settled={{ ...settled.dialogSettled, compact: false }}
    />
  ) : null;
}

async function replay(scenario: Scenario): Promise<void> {
  let receiveEvent: ((event: AgentEvent) => void) | undefined;
  const threads: NavigationThreadSummary[] = scenario.fates.map((fate, index) => ({
    id: `t-${index}`,
    source: "codex",
    title: `Thread ${index}`,
    titleSource: "explicit",
    executionMode: "default",
    createdAt: NOW - 30 * DAY,
    updatedAt: NOW - 10 * DAY,
    settledAt: NOW - 5 * DAY,
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [],
    checkoutProject: { key: PROJECT.key, label: PROJECT.label },
    ...(fate.kind === "locked" && fate.remote
      ? {
          federation: {
            peerStatus: "connected" as const,
            capabilities: ["turn_control" as const],
            ref: { target: { scope: "remote" as const, instanceId: "peer-1" }, backend: "codex" as const, threadId: `t-${index}` },
          },
        }
      : {}),
  }) as NavigationThreadSummary);

  type InFlightUnlock = {
    runEpoch: number;
    request: RemoveLockedThreadWorktreesRequest;
    resolve: (res: RemoveLockedThreadWorktreesResponse) => void;
    reject: (err: Error) => void;
  };
  let runEpoch = 0;
  let throwNextUnlockSync = false;
  const inFlightUnlocks: InFlightUnlock[] = [];
  const pendingCompletions: { threadId: string; cleanup: ArchiveThreadCleanupResult[] }[] = [];

  const api: DesktopApi = {
    onAgentEvent: (listener) => {
      receiveEvent = listener;
      return () => { receiveEvent = undefined; };
    },
    archiveThread: async ({ threadId }) => {
      const index = Number(threadId.split("-")[1]);
      const fate = scenario.fates[index]!;
      const cleanup = buildCleanup(index, fate);
      if (fate.kind === "locked" && fate.pending && !fate.remote) {
        pendingCompletions.push({ threadId, cleanup });
        return { backend: "codex", threadId, archivedAt: 1, cleanup: [], cleanupPending: true };
      }
      return { backend: "codex", threadId, archivedAt: 1, cleanup };
    },
    removeLockedThreadWorktrees: (request) => {
      if (throwNextUnlockSync) {
        throwNextUnlockSync = false;
        throw new Error("Bridge unavailable");
      }
      return new Promise((resolve, reject) => {
        inFlightUnlocks.push({ runEpoch, request, resolve, reject });
      });
    },
  };

  let controls!: Parameters<Parameters<typeof Harness>[0]["onState"]>[0];
  const view = render(<Harness api={api} threads={threads} onState={(next) => { controls = next; }} />);
  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
  };

  let expectedByPath = new Map<string, ExpectedRow>();
  let totalKeptInRun = 0;
  let onSettledTab = true;
  let minimized = false;

  const startFreshRun = async () => {
    runEpoch += 1;
    expectedByPath = new Map();
    totalKeptInRun = 0;
    onSettledTab = true;
    minimized = false;
    act(() => controls.openSettled());
    await flush();
    act(() => controls.startRun());
    await flush();
    while (pendingCompletions.length > 0) {
      const next = pendingCompletions.shift()!;
      act(() => receiveEvent?.({
        backend: "codex",
        notification: {
          method: "thread/archiveCleanup/completed",
          params: { threadId: next.threadId, archivedAt: 1, cleanup: next.cleanup },
        },
      }));
    }
    await flush();
    // Seed oracle from the finished run's outcomes.
    const state = controls.getRun();
    expect(state.phase).toBe("running");
    if (state.phase === "running") {
      expect(state.run.finished).toBe(true);
      for (const outcome of allOutcomes(state.run)) {
        if (outcome.kind === "kept") {
          totalKeptInRun += 1;
          if (outcome.worktreePath) {
            expectedByPath.set(outcome.worktreePath, {
              runEpoch,
              worktreePath: outcome.worktreePath,
              ...(outcome.federationTarget?.scope === "remote" ? { remoteInstanceId: outcome.federationTarget.instanceId } : {}),
              locked: Boolean(outcome.locked),
              ...(outcome.locked ? { expectedLockReason: outcome.lockReason } : {}),
              status: "initial",
            });
          }
        }
      }
    }
  };

  const expandAllGroups = () => {
    if (minimized || !onSettledTab) return;
    const dialog = screen.queryByRole("dialog");
    if (!dialog) return;
    for (const button of within(dialog).queryAllByRole("button")) {
      if (button.getAttribute("aria-expanded") === "false") {
        fireEvent.click(button);
      }
    }
  };

  const checkInvariants = (label: string) => {
    const state = controls.getRun();
    expect(state.phase, label).toBe("running");
    if (state.phase !== "running") return;
    const doneCount = [...expectedByPath.values()].filter((row) => row.status === "done").length;
    expect(state.run.kept, `${label}: kept count mismatch`).toBe(totalKeptInRun - doneCount);

    // Every in-flight unlock for the current run must have been started for an eligible locked row,
    // with no two concurrent requests for the same worktreePath in the same runEpoch.
    const activePaths = new Set<string>();
    for (const req of inFlightUnlocks) {
      if (req.runEpoch !== runEpoch) continue;
      const wt = req.request.worktrees[0]!;
      expect(activePaths.has(wt.worktreePath), `${label}: duplicate concurrent unlock for ${wt.worktreePath}`).toBe(false);
      activePaths.add(wt.worktreePath);
    }

    if (!minimized && onSettledTab) {
      expandAllGroups();
      const dialog = screen.getByRole("dialog");
      const items = within(dialog).queryAllByRole("listitem");
      for (const row of expectedByPath.values()) {
        const li = items.find((el) => el.getAttribute("title") === row.worktreePath);
        if (!li) continue;
        const btn = within(li).queryByRole("button", { name: /Unlock and remove/i });
        if (!row.locked || row.status === "done" || row.status === "keptOther" || row.status === "failed") {
          expect(btn, `${label}: unexpected Unlock button on ${row.worktreePath} (${row.status})`).toBeNull();
        } else if (row.status === "pending") {
          expect(btn, `${label}: missing pending button on ${row.worktreePath}`).not.toBeNull();
          expect(btn, `${label}: pending button must be disabled`).toBeDisabled();
          expect(btn, `${label}: pending button text`).toHaveTextContent("Removing…");
        } else {
          expect(btn, `${label}: missing Unlock button on ${row.worktreePath} (${row.status})`).not.toBeNull();
          expect(btn, `${label}: Unlock button must be enabled`).toBeEnabled();
        }
        if (row.status === "done") expect(li, `${label}: missing Removed text`).toHaveTextContent("Removed");
        if (row.status === "failed") expect(li, `${label}: missing Removal failed text`).toHaveTextContent("Removal failed");
        if (row.status === "keptOther") expect(li, `${label}: missing kept reason`).toHaveTextContent("Another thread uses this worktree.");
      }
    }
  };

  try {
    await startFreshRun();
    expandAllGroups();
    checkInvariants("initial");

    for (const [step, cmd] of scenario.commands.entries()) {
      const label = `${step}:${cmd.kind}`;
      switch (cmd.kind) {
        case "clickUnlock": {
          if (minimized || !onSettledTab) break;
          expandAllGroups();
          const dialog = screen.getByRole("dialog");
          const buttons = within(dialog).queryAllByRole("button", { name: /Unlock and remove/i });
          if (buttons.length === 0) break;
          const button = buttons[cmd.pick % buttons.length]!;
          const li = button.closest("li")!;
          const wtPath = li.getAttribute("title")!;
          const expected = expectedByPath.get(wtPath)!;
          const beforeCount = inFlightUnlocks.length;
          if (cmd.syncThrow && (expected.status === "initial" || expected.status === "relocked")) {
            throwNextUnlockSync = true;
          }
          act(() => {
            button.click();
            if (cmd.doubleClick) button.click();
          });
          if (expected.status === "initial" || expected.status === "relocked") {
            if (cmd.syncThrow) {
              expected.status = "failed";
            } else {
              expect(inFlightUnlocks.length, `${label}: double click must send at most one IPC`).toBe(beforeCount + 1);
              const sent = inFlightUnlocks[inFlightUnlocks.length - 1]!.request;
              expect(sent.worktrees[0]!.worktreePath, label).toBe(wtPath);
              expect(sent.worktrees[0]!.approvedLockReason, `${label}: wrong approvedLockReason`).toBe(expected.expectedLockReason);
              if (expected.remoteInstanceId) {
                expect(sent.federationTarget, label).toEqual({ scope: "remote", instanceId: expected.remoteInstanceId });
              } else {
                expect(sent.federationTarget, label).toBeUndefined();
              }
              expected.status = "pending";
            }
          } else {
            expect(inFlightUnlocks.length, `${label}: click on ${expected.status} sent IPC`).toBe(beforeCount);
          }
          break;
        }
        case "resolveUnlock": {
          if (inFlightUnlocks.length === 0) break;
          const [req] = inFlightUnlocks.splice(cmd.pick % inFlightUnlocks.length, 1);
          const wtPath = req!.request.worktrees[0]!.worktreePath;
          const isCurrentRun = req!.runEpoch === runEpoch;
          const expected = isCurrentRun ? expectedByPath.get(wtPath) : undefined;
          await act(async () => {
            switch (cmd.answer.kind) {
              case "removed":
                req!.resolve({ results: [{ status: "removed", worktreePath: wtPath }] });
                if (expected && expected.status !== "done") expected.status = "done";
                break;
              case "relocked":
                req!.resolve({
                  results: [{
                    status: "kept",
                    worktreePath: wtPath,
                    reason: "Locked worktree",
                    kept: { reason: "worktree-locked", worktreePath: wtPath, lockReason: cmd.answer.lockReason },
                  }],
                });
                if (expected && expected.status !== "done") {
                  expected.status = "relocked";
                  expected.expectedLockReason = cmd.answer.lockReason;
                }
                break;
              case "keptOther":
                req!.resolve({ results: [{ status: "kept", worktreePath: wtPath, reason: "Another thread uses this worktree." }] });
                if (expected && expected.status !== "done") expected.status = "keptOther";
                break;
              case "failed":
                req!.resolve({ results: [{ status: "failed", worktreePath: wtPath, message: "Permission denied" }] });
                if (expected && expected.status !== "done") expected.status = "failed";
                break;
              case "reject":
                req!.reject(new Error("IPC failed"));
                if (expected && expected.status !== "done") expected.status = "failed";
                break;
              case "empty":
                req!.resolve({ results: [] });
                if (expected && expected.status !== "done") expected.status = "failed";
                break;
            }
          });
          await flush();
          break;
        }
        case "switchToCombined":
          if (!minimized && onSettledTab) {
            fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Combined" }));
            onSettledTab = false;
          }
          break;
        case "switchToSettled":
          if (!minimized && !onSettledTab) {
            fireEvent.click(within(screen.getByRole("dialog")).getByRole("radio", { name: "Settled threads" }));
            onSettledTab = true;
          }
          break;
        case "minimize":
          if (!minimized) {
            act(() => controls.minimize());
            minimized = true;
          }
          break;
        case "restore":
          if (minimized) {
            act(() => controls.restore());
            minimized = false;
          }
          break;
        case "restartRun":
          act(() => controls.discard());
          await flush();
          await startFreshRun();
          break;
      }
      await flush();
      checkInvariants(label);
    }
  } finally {
    view.unmount();
  }
}

describe("Archive Settled Unlock and Remove cross-layer model", () => {
  it("preserves pending state across tab switches, blocks double-clicks, and isolates runs", async () => {
    await replay({
      fates: [{ kind: "locked", lockReason: "release prep", pending: false, remote: false }],
      commands: [
        { kind: "clickUnlock", pick: 0, doubleClick: true },
        { kind: "switchToCombined" },
        { kind: "switchToSettled" },
        { kind: "clickUnlock", pick: 0, doubleClick: false },
        { kind: "resolveUnlock", pick: 0, answer: { kind: "relocked", lockReason: "hotfix in progress" } },
        { kind: "clickUnlock", pick: 0, doubleClick: false },
        { kind: "restartRun" },
        // Old run's late reply must not touch the new run.
        { kind: "resolveUnlock", pick: 0, answer: { kind: "removed" } },
      ],
    });
  });

  it("recovers instead of sticking in Removing… when removeLockedThreadWorktrees throws synchronously", async () => {
    await replay({
      fates: [{ kind: "locked", lockReason: "release prep", pending: false, remote: false }],
      commands: [{ kind: "clickUnlock", pick: 0, doubleClick: false, syncThrow: true }],
    });
  });

  it("holds every Unlock and Remove invariant across generated UI, tab, session, and IPC orderings", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), { numRuns: 5 });
  });
});
