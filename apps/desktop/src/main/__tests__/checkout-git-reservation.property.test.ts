import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { ThreadTurnStartLifecycle } from "@pwragent/owner-core/thread-turn-start-lifecycle";
import type { RecreateThreadWorktreeResponse, WorktreeSnapshotSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadGitActionRefusal } from "@pwragent/shared/contracts/thread-git-actions";
import {
  ACTIVE_TURN_HANDOFF_ERROR,
  ACTIVE_TURN_WORKSPACE_RECOVERY_ERROR,
  withDirectTurnStart,
} from "../app-server/backend-registry-runtime-helpers";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { ThreadWorkspaceService } from "../app-server/thread-workspace-service";
import { checkWorktreeDirectory } from "../app-server/worktree-directory-probe";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";

vi.mock("../app-server/worktree-directory-probe", () => ({ checkWorktreeDirectory: vi.fn() }));
vi.mock("../app-server/linked-directory-identity", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/linked-directory-identity")>(),
  readCurrentGitBranch: async () => "main",
}));

/*
 * Rule: a Git action from Details › Thread › Folders & git (a branch switch,
 * or Commit & push) never runs in a checkout while another Git action or any
 * turn runs there, whichever thread asks. Several threads share one checkout
 * in local work mode, and since #4822 the same actions arrive from other
 * instances over Federation, so a reservation keyed by thread is not enough.
 *
 * The model drives the real ThreadWorkspaceService reservation, a real
 * ThreadTurnStartLifecycle (every turn start passes through it) and a real
 * ThreadTurnQueue (Send). Only the provider and Git are stood in: a Git
 * action holds its checkout until the model finishes it, and a turn runs
 * until the model settles it. Each thread names its folder with one of the
 * spellings below; the stand-in resolver maps spellings to the checkout the
 * real resolver returns for them (pinned in thread-checkout-identity.test.ts).
 * `/w/plain` has no Git metadata until a `gitInit` command creates it, after
 * which `/w/plain/sub` belongs to the `/w/plain` checkout too.
 *
 * A workspace move is Git work too. A thread in the linked worktree moves to
 * the main checkout it belongs to (worktree to local), and any other thread
 * carries its checkout's changes into a new worktree of its own (local to
 * worktree). Either reads and writes its source checkout, and worktree to
 * local switches and applies them in the shared main checkout as well. Like
 * `move_thread_workspace`, the worktree-to-local request names no target:
 * Git writes the repository it belongs to. A fresh start (`baseRef`) only
 * reads its source and adds a new worktree, and Move to Project writes
 * neither checkout, so neither may be refused as busy. Moving to Main
 * Checkout reserves the linked worktree while archiving it or releasing its
 * missing record. Recreating a missing worktree reserves its recorded path.
 * The model drives the real move entry points and pauses their Git writes.
 *
 * A `review` stands in for the starts that keep their own reservation and
 * call the provider directly (a native review, a compaction): it takes the
 * thread's Codex start reservation, which reads as an active turn, then
 * passes ThreadTurnStartLifecycle.admit. A `worker` is a new review or
 * sub-agent thread the owner has no record of, started in a thread's folder
 * and admitted with that folder.
 */

const SPELLINGS = {
  "/w/repo": "/w/repo",
  "/w/repo/": "/w/repo",
  "/w/repo/sub": "/w/repo",
  "/w/link": "/w/repo",
  "/w/linked": "/w/linked",
  "/w/plain": "/w/plain",
  "/w/plain/sub": "/w/plain/sub",
} as const;
type Spelling = keyof typeof SPELLINGS;
/** A generated spelling, or the new worktree a local-to-worktree move made. */
type Folder = Spelling | `/w/moved-${string}`;
const checkoutFor = (folder: Folder, initialized: boolean): string =>
  initialized && folder === "/w/plain/sub" ? "/w/plain" : SPELLINGS[folder as Spelling] ?? folder;
const THREADS = ["a", "b", "c"] as const;
type ThreadName = typeof THREADS[number];
type GitWrite = "Git action" | "handoff" | "archive worktree" | "release missing worktree" | "recreate worktree";

type Command =
  | { kind: "git"; thread: ThreadName }
  | { kind: "move"; thread: ThreadName; how?: MoveKind }
  | RecoveryCommand
  | { kind: "finishGit"; expected?: GitWrite }
  | { kind: "send"; thread: ThreadName }
  | { kind: "start"; thread: ThreadName }
  | { kind: "review"; thread: ThreadName }
  | { kind: "worker"; thread: ThreadName }
  | { kind: "settle"; thread: ThreadName }
  | { kind: "gitInit" }
  | { kind: "tick" };
/** Carry changes (the default), start fresh from a ref, or Move to Project. */
type MoveKind = "carry" | "fresh" | "project";
type RecoveryCommand = {
  kind: "moveToMain" | "recreate";
  thread: ThreadName;
  expected?: "busy" | "completed" | "already present";
};
type Scenario = {
  folders: Record<ThreadName, Spelling>;
  commands: Command[];
  linkedWorktreePresent?: boolean;
  expectedStarts?: ThreadName[];
  /**
   * Threads the owner has not listed: only a provider lookup finds their
   * folder. Their own starts never wait (a documented gap), so the generated
   * property leaves this empty; a pinned case covers a Git action's scan.
   */
  unlisted?: ThreadName[];
};

const BUSY_TURN = "Wait for the current turn to finish, then try again.";
/** The model provider's refusal of a second turn in a thread. */
const ACTIVE_TURN = "thread has an active turn";
const BUSY_CHECKOUT = "Another thread is using this checkout. Wait for it to finish, then try again.";
const WORKTREE_EXISTS_AGAIN = "This thread's worktree folder exists again. Reopen the thread to continue.";
const MOVING = "This thread is moving workspaces.";
const ALREADY_MOVING = "This thread is already moving workspaces.";

const thread = fc.constantFrom(...THREADS);
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("git" as const), thread }),
  fc.record({ kind: fc.constant("move" as const), thread, how: fc.constantFrom<MoveKind>("carry", "fresh", "project") }),
  fc.record({ kind: fc.constantFrom("moveToMain" as const, "recreate" as const), thread }),
  fc.constant({ kind: "finishGit" as const }),
  fc.record({ kind: fc.constant("send" as const), thread }),
  fc.record({ kind: fc.constant("start" as const), thread }),
  fc.record({ kind: fc.constant("review" as const), thread }),
  fc.record({ kind: fc.constant("worker" as const), thread }),
  fc.record({ kind: fc.constant("settle" as const), thread }),
  fc.constant({ kind: "gitInit" as const }),
  fc.constant({ kind: "tick" as const }),
);
const spelling = fc.constantFrom(...(Object.keys(SPELLINGS) as Spelling[]));
const scenario: fc.Arbitrary<Scenario> = fc.record({
  folders: fc.record({ a: spelling, b: spelling, c: spelling }),
  commands: fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
  linkedWorktreePresent: fc.boolean(),
});

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function flush(rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function replay({ folders: generated, commands, linkedWorktreePresent = true, expectedStarts, unlisted = [] }: Scenario): Promise<void> {
  let initialized = false;
  vi.mocked(checkWorktreeDirectory).mockImplementation(async (target) =>
    target === "/w/repo" || (target === "/w/linked" && linkedWorktreePresent) ? "available" : "missing");
  /** Each thread's folder; a finished move changes it. */
  const folders: Record<ThreadName, Folder> = { ...generated };
  /** Each worker's folder, its thread's when it started. */
  const workerFolders = new Map<string, Folder>();
  /** The checkout a thread's folder belongs to now. */
  const checkoutOf = (name: string) =>
    checkoutFor(folders[name as ThreadName] ?? workerFolders.get(name)!, initialized);
  /** The owner's record of a thread; it has none of a worker. */
  const summary = (threadId: string) => {
    if (!THREADS.includes(threadId as ThreadName)) return undefined;
    const folder = folders[threadId as ThreadName];
    return {
      id: threadId, source: "codex", projectKey: folder,
      linkedDirectories: folder === "/w/linked"
        ? [{ id: "worktree", kind: "worktree" as const, label: "repo", path: "/w/repo", worktreePath: folder }]
        : [],
    };
  };
  /** Turns running, by thread. */
  const running = new Map<string, { turnId: string }>();
  /** Threads holding a Codex start reservation, which reads as an active turn. */
  const reserved = new Set<string>();
  const active = (threadId: string) => running.has(threadId) || reserved.has(threadId);
  let workers = 0;
  /**
   * Git actions and moves writing Git, oldest first, with the checkouts each
   * writes. A Git action's checkout is its thread's, read when it is checked.
   */
  const gits: Array<{ thread: string; kind: GitWrite; checkouts: () => string[]; finish: () => void }> = [];
  const heldIn = (checkout: string) => gits.find((held) => held.checkouts().includes(checkout));
  /** Threads with a Git action or move in flight; only they may read as moving workspaces. */
  const gitThreads = new Map<string, number>();
  /** Threads with a move in flight. */
  const moving = new Map<string, number>();
  const enter = (threadId: string) => gitThreads.set(threadId, (gitThreads.get(threadId) ?? 0) + 1);
  const leave = (threadId: string) => {
    const remaining = (gitThreads.get(threadId) ?? 1) - 1;
    if (remaining) gitThreads.set(threadId, remaining);
    else gitThreads.delete(threadId);
  };
  const violations: string[] = [];
  let sends = 0;
  let delivered = 0;
  /** Operations still in flight, with the thread each one is for. */
  const unsettled = new Map<Promise<unknown>, string>();
  const starts: string[] = [];

  /** Counts sends, starts and Git actions issued, so a quiet check can tell nothing followed. */
  let issued = 0;
  const track = <T,>(promise: Promise<T>, threadId: string) => {
    issued += 1;
    unsettled.set(promise, threadId);
    void promise.finally(() => unsettled.delete(promise)).catch(() => {});
    return promise;
  };
  const beginTurn = (threadId: string) => {
    // A provider runs one turn per thread and refuses a second start.
    if (running.has(threadId)) throw new Error(ACTIVE_TURN);
    const checkout = checkoutOf(threadId);
    const git = heldIn(checkout);
    if (git) violations.push(`turn in ${threadId} ran while ${git.kind} for ${git.thread} held ${checkout}`);
    starts.push(threadId);
    const turnId = `turn-${starts.length}`;
    running.set(threadId, { turnId });
    return { backend: "codex" as const, threadId, turnId };
  };

  const lifecycle = new ThreadTurnStartLifecycle({
    assertAvailable: () => {},
    withMutation: async (_identity, work) => await work(),
    assertUnlocked: async () => {},
    wake: async () => {},
    admitCheckout: async (identity, cwd) => await service.admitTurnCheckout(identity, cwd),
  });
  const queue = new ThreadTurnQueue({
    // As wired in backend-registry-wiring.ts.
    isThreadActive: (identity) => active(identity.threadId)
      || service.threadHasBlockingWorkspaceMove(identity)
      || service.threadCheckoutReserved(identity),
    startTurn: async (entry) => await lifecycle.run(entry, async () => {
      const turn = beginTurn(entry.threadId);
      delivered += 1;
      return turn;
    }),
  });
  closers.push(() => queue.close());
  const checkoutRecoveryLocks = new PerKeyAsyncLock();
  const service = new ThreadWorkspaceService(
    registryContextStandIn({ overlayStore: {
      getThreadOverlayState: async () => undefined,
      upsertWorktreeSnapshot: async () => {},
    } }),
    {
      threadArchiveCoordinator: {
        withThreadLifecycleMutation: async <T,>(_identity: unknown, work: (finish: () => void) => Promise<T>) => await work(() => {}),
        withArchiveWorkspaceWrite: async <T,>(_paths: string[], work: () => Promise<T>) => await work(),
        withArchiveWorkspaceWriteKey: async <T,>(_paths: string[], work: () => Promise<T>) => await work(),
        withCheckoutRecovery: <T,>(worktreePath: string, work: () => Promise<T>) =>
          checkoutRecoveryLocks.run(path.resolve(worktreePath), work),
        recordArchiveWorkspaceChange: () => {},
        invalidateArchiveCleanupReads: () => {},
      } as never,
      gitWorkspaceHandoffService: { handoff: async (request: HandoffStandIn) => await handoff(request) } as never,
      scheduleRecoveryCheckoutScan: queueMicrotask,
      // The linked worktree's folder resolves a macrotask later, so a Git
      // action's busy-thread scan can yield to other starts part way through.
      resolveCheckoutIdentity: async (cwd: string) => {
        if (cwd === "/w/linked") await new Promise<void>((resolve) => setImmediate(resolve));
        else await Promise.resolve();
        return checkoutFor(cwd as Spelling, initialized);
      },
    },
    () => ({
      threadStarts: lifecycle,
      threadTurnQueue: queue,
      assertThreadNotLocked: async () => {},
      assertThreadNotHandingOff: () => {},
      threadHasActiveTurn: (threadId: string) => active(threadId),
      pendingStartedThreads: new Map(),
      getCachedThreadSummary: ({ threadId }: { threadId: string }) => summary(threadId),
      threadInfoStore: {
        getSummary: ({ threadId }: { threadId: string }) =>
          unlisted.includes(threadId as ThreadName) ? undefined : summary(threadId),
        invalidateSummaries: () => {},
      },
      worktreeArchiveService: { archive: archiveWorktree },
      worktreeRecoveryService: { recreate: recreateWorktree, releaseMissingWorktree },
      findThreadForWorkspaceHandoff: async ({ threadId }: { threadId: string }) => summary(threadId),
      // The thread now works in the move's destination.
      replaceWorkspaceLinkedDirectory: async ({ threadId, directory }: { threadId: string; directory: { path: string } }) => {
        folders[threadId as ThreadName] = directory.path as Folder;
      },
      withCodexThreadClient: async (_threadId: string, work: (client: object) => Promise<void>) =>
        await work({ updateThreadWorkspace: async () => {} }),
      clearMissingCodexThread: () => {},
      invalidateThreadListCache: () => {},
      updateThreadGitBranchMetadata: async () => {},
      recordCodexWorktreeOwnerThread: async () => {},
      publishLocalEvent: async () => {},
    }) as never,
  );

  /**
   * Git's side of a move, writing what the real handoff writes: the source
   * when it carries changes, and for worktree to local the repository the
   * worktree belongs to. A fresh start and Move to Project write neither.
   */
  type HandoffStandIn = {
    threadId: string; direction: string; sourcePath?: string; repositoryPath?: string; targetPath?: string; baseRef?: string;
  };
  async function handoff(request: HandoffStandIn) {
    const toProject = request.direction === "to-project";
    const toLocal = request.direction === "worktree-to-local" && !request.baseRef;
    const target = toProject ? request.targetPath! : toLocal ? request.repositoryPath! : `/w/moved-${request.threadId}`;
    const writes = toProject || request.baseRef ? [] : [
      checkoutFor(request.sourcePath as Folder, initialized),
      ...toLocal ? [checkoutFor(target as Folder, initialized)] : [],
    ];
    await holdMoveWrites("handoff", request.threadId, writes);
    // A detached handoff may finish even when another thread uses the source.
    // Only an exclusive source is archived in this stand-in.
    if (toLocal && !THREADS.some((other) => other !== request.threadId && folders[other] === request.sourcePath)) {
      linkedWorktreePresent = false;
    }
    const local = toLocal || toProject;
    const linkedDirectory = local
      ? { id: "local", kind: "local" as const, label: "repo", path: target }
      : { id: "worktree", kind: "worktree" as const, label: "repo", path: target, worktreePath: target };
    return {
      repositoryPath: request.repositoryPath ?? target, targetPath: target, branch: "main", strategy: "clean",
      workMode: local ? "local" : "worktree", linkedDirectory, warnings: [],
    };
  }

  async function holdMoveWrites(kind: Exclude<GitWrite, "Git action">, owner: string, writes: string[]) {
    for (const checkout of writes) {
      const other = heldIn(checkout);
      if (other) violations.push(`${kind} for ${owner} ran while ${other.kind} for ${other.thread} held ${checkout}`);
      const turn = [...running.keys()].find((candidate) => checkoutOf(candidate) === checkout);
      if (turn) violations.push(`${kind} for ${owner} ran during ${turn}'s turn in ${checkout}`);
    }
    const held = Promise.withResolvers<void>();
    const entry = { thread: owner, kind, checkouts: () => writes, finish: () => held.resolve() };
    gits.push(entry);
    await held.promise;
    gits.splice(gits.indexOf(entry), 1);
  }

  type WorktreeWrite = { backend: "codex"; threadId: string; repositoryPath: string; worktreePath: string };
  async function archiveWorktree(request: WorktreeWrite): Promise<WorktreeSnapshotSummary> {
    await holdMoveWrites("archive worktree", request.threadId, [request.worktreePath]);
    linkedWorktreePresent = false;
    return {
      ...request, id: "snapshot", snapshotRef: "refs/codex/snapshots/test", snapshotCommit: "abc",
      state: "archived", createdAt: 1, archivedAt: 1, ignoredFilesExcluded: true,
    };
  }

  async function releaseMissingWorktree({ worktreePath }: { worktreePath: string }): Promise<boolean> {
    // This service accepts a path, with no thread identity of its own.
    await holdMoveWrites("release missing worktree", worktreePath, [worktreePath]);
    return true;
  }

  async function recreateWorktree(request: WorktreeWrite): Promise<RecreateThreadWorktreeResponse> {
    if (linkedWorktreePresent) violations.push(`${request.threadId} tried to recreate a worktree that already exists`);
    await holdMoveWrites("recreate worktree", request.threadId, [request.worktreePath]);
    linkedWorktreePresent = true;
    return {
      status: "recreated", backend: request.backend, threadId: request.threadId, worktreePath: request.worktreePath,
      branch: "worktree", steps: [], warnings: [], completedAt: 1,
    };
  }

  /** The checkouts each move in flight writes, which include its destination. */
  const moveWrites = new Set<string[]>();
  /** Nothing in flight targets these checkouts, including a queued or dispatching send, and no turn runs in them. */
  const quietIn = (checkouts: string[]) =>
    ![...unsettled.values()].some((other) => checkouts.includes(checkoutOf(other)))
    && !THREADS.some((other) => checkouts.includes(checkoutOf(other))
      && (queue.hasDispatchInFlight({ backend: "codex", threadId: other })
        || queue.getQueuedEntries({ backend: "codex", threadId: other }).length > 0))
    && ![...moveWrites].some((writes) => writes.some((checkout) => checkouts.includes(checkout)))
    && ![...running.keys()].some((other) => checkouts.includes(checkoutOf(other)));

  const gitAction = (threadId: string) => {
    const checkout = checkoutOf(threadId);
    // Nothing in flight targets this checkout, no turn runs in it, and
    // nothing is issued before the outcome: the action must be admitted, so
    // a fix cannot pass by refusing everything.
    const issuedBefore = issued + 1;
    const quiet = quietIn([checkout]);
    enter(threadId);
    const result = service.withIdleThreadCheckout({ backend: "codex", threadId }, async () => {
      const now = checkoutOf(threadId);
      const other = heldIn(now);
      if (other) violations.push(`${threadId}'s Git action ran while ${other.thread}'s ${other.kind} held ${now}`);
      const turn = [...running.keys()].find((candidate) => checkoutOf(candidate) === now);
      if (turn) violations.push(`${threadId}'s Git action ran during ${turn}'s turn in ${now}`);
      const held = Promise.withResolvers<void>();
      const entry = { thread: threadId, kind: "Git action" as const, checkouts: () => [checkoutOf(threadId)], finish: () => held.resolve() };
      gits.push(entry);
      await held.promise;
      gits.splice(gits.indexOf(entry), 1);
      return { ok: true as const };
    }).finally(() => leave(threadId));
    return track(result.then((outcome) => {
      if (outcome.ok) return;
      const refusal = outcome as ThreadGitActionRefusal;
      // The per-thread refusals keep their reasons and messages.
      expect([`busy:${BUSY_TURN}`, `busy:${BUSY_CHECKOUT}`, `locked:${MOVING}`])
        .toContain(`${refusal.reason}:${refusal.message}`);
      if (quiet && issued === issuedBefore) violations.push(`${threadId}'s Git action was refused on a quiet checkout: ${refusal.message}`);
    }), threadId);
  };

  const trackMove = (threadId: string, writes: string[], work: () => Promise<void>) => {
    enter(threadId);
    moving.set(threadId, (moving.get(threadId) ?? 0) + 1);
    moveWrites.add(writes);
    return track(work().finally(() => {
      leave(threadId);
      moveWrites.delete(writes);
      if (moving.get(threadId) === 1) moving.delete(threadId);
      else moving.set(threadId, moving.get(threadId)! - 1);
    }), threadId);
  };

  const move = (threadId: string, how: MoveKind) => {
    const source = folders[threadId as ThreadName];
    const toLocal = checkoutOf(threadId) === "/w/linked";
    // A carry handoff needs a source checkout. A missing worktree uses recovery.
    if (toLocal && how === "carry" && !linkedWorktreePresent) return;
    const writes = how === "carry" ? [checkoutOf(threadId), ...toLocal ? ["/w/repo"] : []] : [];
    const issuedBefore = issued + 1;
    // The thread's own checkout counts too: its own turn refuses the move.
    const quiet = quietIn([checkoutOf(threadId), ...writes]);
    // Shaped as move_thread_workspace sends them: worktree to local names no
    // target, and Move to Project names the thread's folder as its source.
    return trackMove(threadId, writes, () => service.handoffThreadWorkspace(how === "project"
      ? { backend: "codex", threadId, direction: "to-project", sourcePath: source, targetPath: "/w/repo" }
      : toLocal
        ? { backend: "codex", threadId, direction: "worktree-to-local", sourcePath: source, repositoryPath: "/w/repo",
          ...how === "fresh" ? { baseRef: "main" } : {} }
        : { backend: "codex", threadId, direction: "local-to-worktree", sourcePath: source, repositoryPath: source,
          ...how === "fresh" ? { baseRef: "main" } : {} },
    ).then(() => {}, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // A move keeps its per-thread errors and refuses a busy checkout as a Git action does.
      expect([ACTIVE_TURN_HANDOFF_ERROR, ALREADY_MOVING, BUSY_CHECKOUT]).toContain(message);
      if (quiet && issued === issuedBefore) violations.push(`${threadId}'s move was refused on a quiet checkout: ${message}`);
      if (writes.length === 0 && message === BUSY_CHECKOUT) {
        violations.push(`${threadId}'s ${how} move was refused as busy, though it writes no shared checkout`);
      }
    }));
  };

  const recover = ({ kind, thread: threadId, expected }: RecoveryCommand) => {
    const worktreePath = folders[threadId];
    // Only threads still linked to the modeled worktree can recover it, and
    // the operator can only ask to recreate it once its directory is gone.
    if (worktreePath !== "/w/linked" || (kind === "recreate" && linkedWorktreePresent)) {
      if (expected) violations.push(`${kind} was inapplicable for ${threadId}`);
      return;
    }
    const writes = [worktreePath];
    const quiet = quietIn(writes);
    const issuedBefore = issued + 1;
    const request = { backend: "codex" as const, threadId, worktreePath };
    const expectedRefusal = expected === "busy" ? BUSY_CHECKOUT
      : expected === "already present" ? WORKTREE_EXISTS_AGAIN : undefined;
    return trackMove(threadId, writes, async () => {
      try {
        const outcome = kind === "moveToMain"
          ? await service.moveThreadToMainCheckout(request)
          : await service.recreateThreadWorktree(request);
        if (expectedRefusal) violations.push(`${kind} completed instead of refusing with ${JSON.stringify(expectedRefusal)}`);
        if ("status" in outcome && outcome.status === "failed") {
          violations.push(`${kind} failed after admission: ${outcome.message}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const allowed = [ACTIVE_TURN_HANDOFF_ERROR, ACTIVE_TURN_WORKSPACE_RECOVERY_ERROR, ALREADY_MOVING, BUSY_CHECKOUT];
        // A queued recreate rechecks the directory after the previous one releases the path lock.
        const restoredWhileWaiting = kind === "recreate" && linkedWorktreePresent && message === WORKTREE_EXISTS_AGAIN;
        if (expectedRefusal) {
          if (message !== expectedRefusal) {
            violations.push(`${kind} refused with ${JSON.stringify(message)} instead of ${JSON.stringify(expectedRefusal)}`);
          }
        } else if (expected === "completed" || (quiet && issued === issuedBefore)
          || (!allowed.includes(message) && !restoredWhileWaiting)) {
          violations.push(`${kind} unexpectedly refused: ${message}`);
        }
      }
    });
  };

  try {
    for (const step of commands) {
      if (step.kind === "git") void gitAction(step.thread);
      else if (step.kind === "move") void move(step.thread, step.how ?? "carry");
      else if (step.kind === "moveToMain" || step.kind === "recreate") void recover(step);
      else if (step.kind === "finishGit") {
        if (step.expected && gits[0]?.kind !== step.expected) {
          violations.push(`expected ${step.expected} to reach Git, observed ${gits[0]?.kind ?? "no write"}`);
        }
        gits[0]?.finish();
      } else if (step.kind === "send") {
        sends += 1;
        void track(queue.submit({
          backend: "codex", threadId: step.thread, origin: "manual", input: [{ type: "text", text: "go" }],
        }), step.thread);
      } else if (step.kind === "start") {
        // The owner refuses a thread's own Resume or Retry while it moves
        // workspaces, outside this model; the oracle is about other threads.
        if (moving.has(step.thread)) continue;
        const identity = { backend: "codex" as const, threadId: step.thread };
        const queueHasClaimedDispatch = queue.hasDispatchInFlight(identity);
        void track(withDirectTurnStart(queue, identity, () => lifecycle.run(identity, async () => {
          if (queueHasClaimedDispatch) violations.push(`${step.thread}'s direct start reached the provider during queued dispatch`);
          // A turn start refuses while another start holds the reservation.
          if (reserved.has(step.thread)) throw new Error(ACTIVE_TURN);
          return beginTurn(step.thread);
        })), step.thread);
      } else if (step.kind === "review") {
        // As the call sites do: refuse while the thread is active, reserve,
        // then admit around the provider call. The reservation ends with it.
        // A review beside its own thread's queued send is outside this oracle.
        const identity = { backend: "codex" as const, threadId: step.thread };
        if (active(step.thread) || moving.has(step.thread)
          || queue.hasDispatchInFlight(identity) || queue.getQueuedEntries(identity).length > 0) continue;
        reserved.add(step.thread);
        void track(lifecycle.admit(identity, async () => beginTurn(step.thread))
          .finally(() => reserved.delete(step.thread)), step.thread);
      } else if (step.kind === "worker") {
        const worker = `${step.thread}-worker-${++workers}`;
        workerFolders.set(worker, folders[step.thread]);
        void track(lifecycle.admit({ backend: "codex", threadId: worker }, async () => beginTurn(worker), folders[step.thread]), worker);
      } else if (step.kind === "gitInit") {
        // A Git action keys its reservation when it starts; the model does
        // not move a checkout under one that is in flight.
        if (gitThreads.size === 0) initialized = true;
      } else if (step.kind === "settle") {
        const turn = running.get(step.thread);
        if (turn) {
          running.delete(step.thread);
          // Not awaited: the release can start a queued send that waits at
          // admission for a Git action only a later command finishes.
          void track(queue.releaseThread({ backend: "codex", threadId: step.thread, turnId: turn.turnId, status: "completed" }), step.thread);
        }
      } else {
        await flush();
      }
      await flush(1);
      // Another thread's Git action holds a thread's sends in the queue; it
      // never reads as that thread moving workspaces, which wakes refuse as
      // busy and only the thread's own idle event would retry.
      for (const name of THREADS) {
        if (!gitThreads.has(name) && service.threadHasBlockingWorkspaceMove({ backend: "codex", threadId: name })) {
          violations.push(`${name} read as moving workspaces during another thread's Git action`);
        }
      }
    }
    // Drain: finish every Git action and settle every turn until nothing
    // waits. A queued send starts from a drain the queue schedules itself.
    const queued = () => THREADS.map((name) => queue.getQueuedEntries({ backend: "codex", threadId: name }).length);
    const waiting = () => unsettled.size > 0 || gits.length > 0 || running.size > 0 || queued().some(Boolean);
    for (let round = 0; round < 40 && waiting(); round += 1) {
      for (const held of [...gits]) held.finish();
      for (const [threadId, turn] of [...running]) {
        running.delete(threadId);
        // Not awaited, for the same reason as `settle`: the next round
        // finishes the Git action a released send can wait for.
        void track(queue.releaseThread({ backend: "codex", threadId, turnId: turn.turnId, status: "completed" }), threadId);
      }
      await flush();
    }
    // With the modeled successful turns, each send reaches the provider once,
    // even when a direct start races it through checkout admission.
    expect({ violations, stuck: unsettled.size, queued: queued(), delivered })
      .toEqual({ violations: [], stuck: 0, queued: [0, 0, 0], delivered: sends });
    if (expectedStarts) expect(starts).toEqual(expectedStarts);
  } finally {
    queue.close();
  }
}

describe("checkout-wide Git reservation", () => {
  // Shrunk counterexamples. Each failed before the reservation was keyed by
  // checkout and turn starts were admitted against it.

  // Thread b's turn started while thread a committed in the same folder.
  it("holds another thread's turn start until a Git action in its checkout ends", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "start", thread: "b" },
    ] });
  });

  // Thread a committed while thread b's agent turn ran in the same folder,
  // reached through a symlink.
  it("refuses a Git action while another thread's turn runs in its checkout", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/link", c: "/w/linked" }, commands: [
      { kind: "send", thread: "b" }, { kind: "git", thread: "a" },
    ] });
  });

  // Two threads' Git actions ran together in one checkout, one of them from
  // a subdirectory.
  it("refuses a second thread's Git action while the checkout is reserved", async () => {
    await replay({ folders: { a: "/w/repo/sub", b: "/w/repo/", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "git", thread: "b" },
    ] });
  });

  // Thread b's turn ran, and a second start in b waited for a's reservation.
  // The busy-thread scan skipped b as a waiter and ran a's commit during
  // b's turn; c's slower checkout lookup let that start arrive mid-scan.
  it("refuses a Git action while a thread with a waiting start still runs a turn", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, commands: [
      { kind: "send", thread: "c" }, { kind: "send", thread: "b" }, { kind: "git", thread: "a" },
      { kind: "start", thread: "b" },
    ] });
  });

  // Thread b's start waits on thread a's reservation, which records b on the
  // reserved checkout. b then read as moving workspaces, so its wakes were
  // refused as busy with no idle event of b's own to retry them.
  it("never reads another thread's Git action as this thread's workspace move", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo/sub", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "start", thread: "b" }, { kind: "tick" }, { kind: "finishGit" },
    ] });
  });

  // b's folder was resolved before `git init` above it; a cached key kept b
  // in its own checkout, and a's commit ran during b's turn.
  it("resolves a folder's checkout again after Git metadata appears above it", async () => {
    await replay({ folders: { a: "/w/plain", b: "/w/plain/sub", c: "/w/linked" }, commands: [
      { kind: "git", thread: "b" }, { kind: "finishGit" }, { kind: "gitInit" },
      { kind: "send", thread: "b" }, { kind: "git", thread: "a" },
    ] });
  });

  it("finds a thread's active turn in the main checkout after it moves there", async () => {
    await replay({ folders: { a: "/w/linked", b: "/w/repo/sub", c: "/w/plain" }, expectedStarts: ["a", "a"], commands: [
      { kind: "start", thread: "a" }, { kind: "git", thread: "c" }, { kind: "tick" }, { kind: "finishGit" },
      { kind: "settle", thread: "a" },
      { kind: "moveToMain", thread: "a", expected: "completed" }, { kind: "tick" }, { kind: "finishGit", expected: "archive worktree" },
      { kind: "start", thread: "a" }, { kind: "git", thread: "b" }, { kind: "tick" },
    ] });
  });

  // b runs a turn but the owner has not listed it yet; the scan's known-only
  // lookup found no folder for b, and a's commit ran during b's turn.
  it("finds an unlisted busy thread's checkout before a Git action runs", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, unlisted: ["b"], commands: [
      { kind: "send", thread: "b" }, { kind: "git", thread: "a" },
    ] });
  });

  // Thread a's review, which takes its own start reservation and calls the
  // provider directly, started while a's own commit held the checkout.
  it("holds a review start until the Git action in its checkout ends", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "review", thread: "a" },
    ] });
  });

  // A review worker the owner has no record of started in b's folder while
  // a committed there; its start named that folder.
  it("holds a new worker thread's start until a Git action in its folder's checkout ends", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo/sub", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "worker", thread: "b" },
    ] });
  });

  // A worker's turn ran in a's folder; the owner has no record of the
  // worker, so a's commit found no checkout for it and ran during its turn.
  it("finds a running worker's checkout from the folder its start named", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, commands: [
      { kind: "worker", thread: "a" }, { kind: "git", thread: "a" },
    ] });
  });

  // c's queued send waits at admission for a's commit. Settling c's turn
  // dispatched it, and the replay must not wait for that dispatch in line:
  // only a later command finishes a's commit.
  it("settles a turn whose queued send waits for another thread's Git action", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/linked", c: "/w/repo" }, commands: [
      { kind: "worker", thread: "b" }, { kind: "start", thread: "c" }, { kind: "send", thread: "c" },
      { kind: "git", thread: "a" },
    ] });
  });

  // A linked worktree is its own checkout: its Git action never waits for
  // the main checkout's.
  it("admits a linked worktree's Git action beside the main checkout's", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "start", thread: "c" }, { kind: "settle", thread: "c" },
      { kind: "tick" }, { kind: "git", thread: "c" },
    ] });
  });

  // C's queued send is released while A still holds a different checkout.
  // Both starts used to resolve C's checkout, and the direct start could win.
  it("delivers a queued send when a direct start races its release during another checkout's reservation", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, commands: [
      { kind: "git", thread: "c" }, { kind: "send", thread: "c" }, { kind: "git", thread: "a" },
      { kind: "finishGit" }, { kind: "start", thread: "c" }, { kind: "tick" },
    ] });
  });

  // Workspace moves. Each failed while a move reserved only its own thread.

  // b carried its changes out of the shared checkout into a new worktree, and
  // a's turn started there while the move still wrote it.
  it("holds another thread's turn start until a move out of its checkout ends", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/repo" }, commands: [
      { kind: "move", thread: "b" }, { kind: "start", thread: "a" },
    ] });
  });

  // b's move read and wrote the checkout while a's agent turn ran there.
  it("refuses a move while another thread's turn runs in its source checkout", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo/sub", c: "/w/linked" }, commands: [
      { kind: "send", thread: "a" }, { kind: "move", thread: "b" },
    ] });
  });

  // b's move ran while a's commit held the checkout.
  it("refuses a move while another thread's Git action holds its checkout", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/link", c: "/w/linked" }, commands: [
      { kind: "git", thread: "a" }, { kind: "move", thread: "b" },
    ] });
  });

  // a's commit ran while b's move wrote the checkout.
  it("refuses a Git action while another thread's move writes its checkout", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo/", c: "/w/linked" }, commands: [
      { kind: "move", thread: "b" }, { kind: "git", thread: "a" },
    ] });
  });

  // c moved from its linked worktree into the main checkout while a's turn
  // ran there: the destination is shared too. The tick lets the move reach
  // Git before the replay's final drain settles a's turn. Like an agent's
  // move_thread_workspace, the request names no target path; a reservation
  // of the target path alone missed it.
  it("refuses a move into a main checkout where another thread's turn runs", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/plain", c: "/w/linked" }, commands: [
      { kind: "send", thread: "a" }, { kind: "move", thread: "c" }, { kind: "tick" },
    ] });
  });

  // a's queued send started in the main checkout while c's move into it ran.
  it("holds a queued send in the destination checkout until a move into it ends", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/plain", c: "/w/linked" }, commands: [
      { kind: "move", thread: "c" }, { kind: "send", thread: "a" },
    ] });
  });

  // A move into a new worktree of a checkout nobody else uses is admitted.
  it("admits a move out of a checkout no other thread uses", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/plain", c: "/w/linked" }, commands: [
      { kind: "send", thread: "a" }, { kind: "move", thread: "b" }, { kind: "finishGit" },
      { kind: "send", thread: "b" },
    ] });
  });

  // Move to Project writes neither checkout; reserving them refused b's move
  // while a's turn ran in the destination project.
  it("admits Move to Project into a checkout where another thread's turn runs", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/plain", c: "/w/linked" }, commands: [
      { kind: "send", thread: "a" }, { kind: "move", thread: "b", how: "project" }, { kind: "tick" },
    ] });
  });

  // A fresh start only reads its source and adds a new worktree; reserving
  // the source refused b's move while a's turn ran in the shared checkout.
  it("admits a fresh-start move while another thread's turn runs in its source", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo/sub", c: "/w/linked" }, commands: [
      { kind: "send", thread: "a" }, { kind: "move", thread: "b", how: "fresh" }, { kind: "tick" },
    ] });
  });

  describe.each([
    { action: "Move to Main Checkout (archive)", kind: "moveToMain", linkedWorktreePresent: true, writer: "archive worktree" },
    { action: "Move to Main Checkout (release missing record)", kind: "moveToMain", linkedWorktreePresent: false, writer: "release missing worktree" },
    { action: "Recreate Worktree", kind: "recreate", linkedWorktreePresent: false, writer: "recreate worktree" },
  ] as const)("$action", ({ kind, linkedWorktreePresent, writer }) => {
    const folders = { a: "/w/linked", b: "/w/linked", c: "/w/repo" } as const;

    it("refuses while another thread's turn runs in its worktree", async () => {
      await replay({ folders, linkedWorktreePresent, expectedStarts: ["a"], commands: [
        { kind: "start", thread: "a" }, { kind, thread: "b", expected: "busy" }, { kind: "tick" },
      ] });
    });

    it("refuses while another thread's Git action holds its worktree", async () => {
      await replay({ folders, linkedWorktreePresent, commands: [
        { kind: "git", thread: "a" }, { kind: "tick" }, { kind, thread: "b", expected: "busy" }, { kind: "tick" },
      ] });
    });

    it("holds another thread's turn at admission until its worktree write ends", async () => {
      await replay({ folders, linkedWorktreePresent, expectedStarts: ["a"], commands: [
        { kind, thread: "b", expected: "completed" }, { kind: "tick" },
        { kind: "start", thread: "a" }, { kind: "tick" }, { kind: "finishGit", expected: writer },
      ] });
    });
  });

  // Without the path lock, b passed the missing-directory check before a was done.
  it("rechecks the worktree after another thread finishes recreating it", async () => {
    await replay({ folders: { a: "/w/linked", b: "/w/linked", c: "/w/repo" }, linkedWorktreePresent: false, commands: [
      { kind: "recreate", thread: "a", expected: "completed" }, { kind: "tick" },
      { kind: "recreate", thread: "b", expected: "already present" }, { kind: "finishGit", expected: "recreate worktree" },
    ] });
  });

  it("leaves a shared worktree present after a carry handoff to the main checkout", async () => {
    await replay({ folders: { a: "/w/linked", b: "/w/linked", c: "/w/repo" }, commands: [
      { kind: "move", thread: "a" }, { kind: "tick" }, { kind: "finishGit", expected: "handoff" },
      { kind: "moveToMain", thread: "b", expected: "completed" }, { kind: "tick" }, { kind: "finishGit", expected: "archive worktree" },
    ] });
  });

  // The model's own settle step awaited the queue release, which started
  // c's queued send; that waited at admission for a's Git action, which only
  // a later command finishes, so the replay hung. Production finishes a Git
  // action when Git exits, not on a later event.
  it("settles a turn while its queued send waits for another thread's Git action", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/linked", c: "/w/repo" }, commands: [
      { kind: "start", thread: "b" }, { kind: "send", thread: "c" }, { kind: "send", thread: "c" },
      { kind: "git", thread: "a" }, { kind: "settle", thread: "c" }, { kind: "settle", thread: "a" },
    ] });
  });

  // The final drain awaited b's release, whose queued send waited at
  // admission for c's Git action, which only the next round finishes.
  it("drains a queued send that waits for another thread's Git action", async () => {
    await replay({ folders: { a: "/w/linked", b: "/w/repo", c: "/w/repo" }, commands: [
      { kind: "send", thread: "a" }, { kind: "send", thread: "b" }, { kind: "send", thread: "b" },
      { kind: "git", thread: "c" },
    ] });
  });

  it("never overlaps Git writes and turns in one checkout (model)", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});

/*
 * The same rule through the real registry for the turn starts that do not
 * pass ThreadTurnStartLifecycle.run: a native Codex review and a Codex
 * compaction. Each holds its own Codex start reservation and calls the
 * provider directly, so before checkout admission covered them they started
 * in thread b while thread a's Git action held the checkout they share.
 */
type DirectStart = "review" | "compact";

async function replayDirectStart(kind: DirectStart): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-checkout-admission-"));
  const repo = path.join(root, "repo");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/read", "thread/resume", "thread/compact/start", "review/start"] },
  });
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: createOverlayStoreMock({ executionMode: "default" }),
    pdfToolMcpServer: null,
    agentToolMcpServer: null,
    threadTitleGenerationService: null,
  });
  let holder: string | undefined;
  const violations: string[] = [];
  const started: string[] = [];
  const provider = (threadId: string) => {
    if (holder) violations.push(`${kind} in ${threadId} reached the provider while ${holder}'s Git action held the checkout`);
    started.push(threadId);
  };
  vi.spyOn(codexClient, "startReview").mockImplementation(async (params) => {
    provider(params.threadId);
    return { threadId: params.threadId, reviewThreadId: params.threadId, turnId: "review-turn" };
  });
  vi.spyOn(codexClient, "compactThread").mockImplementation(async (params) => {
    provider(params.threadId);
    return { threadId: params.threadId, turnId: "compact-turn", itemId: "compact-item" };
  });
  try {
    vi.spyOn(codexClient, "startThread")
      .mockResolvedValueOnce({ threadId: "a" })
      .mockResolvedValueOnce({ threadId: "b" });
    for (const _ of ["a", "b"]) await registry.startThread({ backend: "codex", cwd: repo, executionMode: "default" });

    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const git = registryModules(registry).threadWorkspaceService.withIdleThreadCheckout(
      { backend: "codex", threadId: "a" },
      async () => {
        holder = "a";
        entered.resolve();
        await finish.promise;
        holder = undefined;
        return { ok: true as const };
      },
    );
    const outcome = await Promise.race([entered.promise.then(() => undefined), git]);
    expect(outcome, "a's Git action is admitted on a quiet checkout").toBeUndefined();

    const start = kind === "review"
      ? registry.startReview({ backend: "codex", threadId: "b", target: { type: "uncommittedChanges" } })
      : registry.compactThread({ backend: "codex", threadId: "b" });
    // Review preparation reads the checkout in a subprocess. Wait until the
    // start reaches the provider or waits at checkout admission, where it
    // counts as a pending start.
    const { threadStarts } = registry as unknown as { threadStarts: ThreadTurnStartLifecycle };
    await vi.waitFor(() => {
      if (!started.length && !threadStarts.hasPending({ backend: "codex", threadId: "b" })) throw new Error(`${kind} has not reached admission`);
    }, { timeout: 4_000, interval: 5 });
    await flush();
    finish.resolve();
    await git;
    await start;
    expect({ violations, started }).toEqual({ violations: [], started: ["b"] });
  } finally {
    await registry.close?.();
    await rm(root, { recursive: true, force: true });
  }
}

describe("checkout admission for starts outside the turn lifecycle", () => {
  // Thread b's native review started while thread a committed in the same folder.
  it("holds another thread's native review until a Git action in its checkout ends", async () => {
    await replayDirectStart("review");
  });

  // Thread b's compaction started while thread a committed in the same folder.
  it("holds another thread's compaction until a Git action in its checkout ends", async () => {
    await replayDirectStart("compact");
  });
});
