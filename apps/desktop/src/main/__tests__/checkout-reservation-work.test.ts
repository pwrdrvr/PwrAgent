import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { ThreadTurnStartLifecycle } from "@pwragent/owner-core/thread-turn-start-lifecycle";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveThreadCheckoutIdentity } from "../app-server/thread-checkout-identity";
import { ThreadWorkspaceService } from "../app-server/thread-workspace-service";
import { checkWorktreeDirectory } from "../app-server/worktree-directory-probe";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";

vi.mock("../app-server/worktree-directory-probe", () => ({ checkWorktreeDirectory: vi.fn() }));
vi.mock("../app-server/linked-directory-identity", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/linked-directory-identity")>(),
  readCurrentGitBranch: async () => "main",
}));

type Recovery = "move to main" | "recreate";
const identity = (threadId: string) => ({ backend: "codex" as const, threadId });

function ownerFixture({
  resolve = async (cwd: string) => cwd,
  root = "/",
  scheduleRecoveryCheckoutScan,
}: {
  resolve?: (cwd: string) => Promise<string>;
  root?: string;
  scheduleRecoveryCheckoutScan?: (start: () => void) => void;
} = { scheduleRecoveryCheckoutScan: queueMicrotask }) {
  const directories = new Map<string, LinkedDirectorySummary>();
  const unlisted = new Set<string>();
  const getThreadOverlayState = vi.fn(async (_request: { threadId: string }) => undefined);
  const context = registryContextStandIn({ overlayStore: {
    getThreadOverlayState,
  } });
  const summary = ({ threadId }: { threadId: string }) => {
    const directory = directories.get(threadId);
    return directory && { id: threadId, source: "codex", linkedDirectories: [directory] };
  };
  const lifecycle = new ThreadTurnStartLifecycle({
    assertAvailable: () => {},
    withMutation: async (_identity, work) => await work(),
    assertUnlocked: async () => {},
    wake: async () => {},
    admitCheckout: async (request) => await service.admitTurnCheckout(request),
  });
  const queue = new ThreadTurnQueue({
    isThreadActive: ({ threadId }) => context.turnState.hasActiveTurn(threadId),
    startTurn: async () => { throw new Error("This fixture starts turns directly"); },
  });
  const resolveCheckoutIdentity = vi.fn(resolve);
  const findThreadForWorkspaceHandoff = vi.fn(async (request: { threadId: string }) => summary(request));
  const checkoutRecoveryLocks = new PerKeyAsyncLock();
  const service = new ThreadWorkspaceService(context, {
    threadArchiveCoordinator: {
      withThreadLifecycleMutation: async <T,>(_request: unknown, work: () => Promise<T>) => await work(),
      withArchiveWorkspaceWrite: async <T,>(_paths: string[], work: () => Promise<T>) => await work(),
      withCheckoutRecovery: <T,>(checkout: string, work: () => Promise<T>) => checkoutRecoveryLocks.run(checkout, work),
      recordArchiveWorkspaceChange: () => {},
      invalidateArchiveCleanupReads: () => {},
    } as never,
    gitWorkspaceHandoffService: {} as never,
    resolveCheckoutIdentity,
    scheduleRecoveryCheckoutScan,
  }, () => ({
    threadStarts: lifecycle,
    threadTurnQueue: queue,
    assertThreadNotLocked: async () => {},
    assertThreadNotHandingOff: () => {},
    threadHasActiveTurn: (threadId: string) => context.turnState.hasActiveTurn(threadId),
    pendingStartedThreads: new Map(),
    getCachedThreadSummary: summary,
    threadInfoStore: {
      getSummary: (request: { threadId: string }) => unlisted.has(request.threadId) ? undefined : summary(request),
      invalidateSummaries: () => {},
    },
    findThreadForWorkspaceHandoff,
    worktreeRecoveryService: {
      recreate: async (request: { threadId: string; worktreePath: string }) => ({
        ...request, status: "recreated", backend: "codex", branch: "topic", steps: [], warnings: [], completedAt: 1,
      }),
      releaseMissingWorktree: async () => true,
    },
    replaceWorkspaceLinkedDirectory: async ({ threadId, directory }: { threadId: string; directory: LinkedDirectorySummary }) => {
      directories.set(threadId, directory);
    },
    withCodexThreadClient: async (_threadId: string, work: (client: object) => Promise<void>) =>
      await work({ updateThreadWorkspace: async () => {} }),
    clearMissingCodexThread: () => {},
    invalidateThreadListCache: () => {},
    updateThreadGitBranchMetadata: async () => {},
    publishLocalEvent: async () => {},
  }) as never);
  vi.mocked(checkWorktreeDirectory).mockImplementation(async (cwd) =>
    cwd.startsWith(path.join(root, "repo") + path.sep) ? "available" : "missing");

  return {
    service,
    resolveCheckoutIdentity,
    findThreadForWorkspaceHandoff,
    getThreadOverlayState,
    close: () => queue.close(),
    addLocalThread(threadId: string, cwd: string, listed = true) {
      directories.set(threadId, { id: threadId, kind: "local", label: threadId, path: cwd });
      if (!listed) unlisted.add(threadId);
    },
    start: (threadId: string) => lifecycle.run(identity(threadId), async () => {
      const turn = { ...identity(threadId), turnId: `turn-${threadId}` };
      context.turnState.registerTurn(turn);
      context.turnState.acceptExecution(turn, "default");
    }),
    recover(kind: Recovery, threadId: string) {
      const worktreePath = path.join(root, "worktree", threadId);
      directories.set(threadId, {
        id: threadId, kind: "worktree", label: threadId, path: path.join(root, "repo", threadId), worktreePath,
      });
      const request = { ...identity(threadId), worktreePath };
      return kind === "move to main" ? service.moveThreadToMainCheckout(request) : service.recreateThreadWorktree(request);
    },
  };
}

async function countRecoveries(kind: Recovery, turns: number, recoveries: number, listed = true) {
  const owner = ownerFixture();
  try {
    for (let i = 0; i < turns; i += 1) {
      owner.addLocalThread(`live-${i}`, `/live/${i}`, listed);
      await owner.start(`live-${i}`);
    }

    const batches = [];
    for (let batch = 0; batch < 2; batch += 1) {
      owner.resolveCheckoutIdentity.mockClear();
      owner.findThreadForWorkspaceHandoff.mockClear();
      owner.getThreadOverlayState.mockClear();
      await Promise.all(Array.from({ length: recoveries }, (_, i) => owner.recover(kind, `recovery-${batch}-${i}`)));
      batches.push({
        identityReads: owner.resolveCheckoutIdentity.mock.calls.length,
        fallbackReads: owner.findThreadForWorkspaceHandoff.mock.calls.length,
        activeOverlayReads: owner.getThreadOverlayState.mock.calls
          .filter(([request]) => request.threadId.startsWith("live-")).length,
      });
    }
    return batches;
  } finally {
    owner.close();
  }
}

// Independent recoveries arriving together need one identity read per live
// checkout and one per recovery target, with fresh reads in the next batch.
it.each(["move to main", "recreate"] as const)("scans active threads once for concurrent %s recoveries", async (kind) => {
  const counts = await countRecoveries(kind, 2, 2);
  expect(counts).toEqual([
    { identityReads: 4, fallbackReads: 0, activeOverlayReads: 2 },
    { identityReads: 4, fallbackReads: 0, activeOverlayReads: 2 },
  ]);
});

it.each(["move to main", "recreate"] as const)("bounds concurrent %s identity reads with real filesystem callbacks", async (kind) => {
  const root = await mkdtemp(path.join(tmpdir(), "pwragent-reservation-work-"));
  const live = Array.from({ length: 4 }, (_, i) => `live-${i}`);
  const targetsRead = Promise.withResolvers<void>();
  const scheduled: Array<() => void> = [];
  let targets = 0;
  const owner = ownerFixture({
    root,
    scheduleRecoveryCheckoutScan: (start) => { scheduled.push(start); },
    resolve: async (cwd) => {
      const resolved = await resolveThreadCheckoutIdentity(cwd);
      if (cwd.startsWith(path.join(root, "worktree") + path.sep) && ++targets === live.length) {
        targetsRead.resolve();
      }
      return resolved;
    },
  });
  try {
    const { createWorktreeDirectoryProbe } =
      await vi.importActual<typeof import("../app-server/worktree-directory-probe")>("../app-server/worktree-directory-probe");
    vi.mocked(checkWorktreeDirectory).mockImplementation(createWorktreeDirectoryProbe());
    const active = path.join(root, "active");
    for (const [i, threadId] of live.entries()) {
      const cwd = path.join(active, threadId);
      await Promise.all([
        mkdir(path.join(cwd, ".git"), { recursive: true }),
        mkdir(path.join(root, "repo", `recovery-${i}`), { recursive: true }),
      ]);
      owner.addLocalThread(threadId, cwd);
      await owner.start(threadId);
    }
    const recoveries = Promise.all(live.map((_, i) => owner.recover(kind, `recovery-${i}`)));
    const first = await Promise.race([targetsRead.promise, recoveries]);
    expect(first).toBeUndefined();
    // Let all the target lookup continuations acquire their reservations, then
    // start the batch explicitly so the work bound never depends on a timer.
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const start of scheduled) start();
    await recoveries;
    const activeReads = owner.resolveCheckoutIdentity.mock.calls.filter(([cwd]) => cwd.startsWith(active + path.sep));
    expect(activeReads).toHaveLength(live.length);
    expect(owner.getThreadOverlayState.mock.calls.filter(([request]) => live.includes(request.threadId)))
      .toHaveLength(live.length);
  } finally {
    owner.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("looks up each unlisted active thread once per recovery batch", async () => {
  expect(await countRecoveries("recreate", 2, 2, false)).toEqual([
    { identityReads: 4, fallbackReads: 2, activeOverlayReads: 4 },
    { identityReads: 4, fallbackReads: 2, activeOverlayReads: 4 },
  ]);
});

// One unlisted turn occupies the first target. Its refusal must neither
// repeat the fallback lookup nor refuse the two independent targets.
it("shares an unlisted busy thread lookup across a mixed-outcome batch", async () => {
  const owner = ownerFixture();
  try {
    owner.addLocalThread("live-occupied", path.join("/", "worktree", "occupied"), false);
    await owner.start("live-occupied");
    const results = await Promise.allSettled(
      ["occupied", "independent-a", "independent-b"].map((threadId) => owner.recover("recreate", threadId)),
    );
    expect(results).toMatchObject([
      { status: "rejected", reason: { message: "Another thread is using this checkout. Wait for it to finish, then try again." } },
      { status: "fulfilled", value: { status: "recreated" } },
      { status: "fulfilled", value: { status: "recreated" } },
    ]);
    expect(owner.findThreadForWorkspaceHandoff).toHaveBeenCalledOnce();
  } finally {
    owner.close();
  }
});

it("refuses the busy checkout while the rest of its batch still scans", async () => {
  const busyCheckout = path.join("/", "worktree", "occupied");
  const slowCheckout = path.join("/", "live", "slow");
  const startedSlowRead = Promise.withResolvers<void>();
  const finishSlowRead = Promise.withResolvers<void>();
  const owner = ownerFixture({
    scheduleRecoveryCheckoutScan: (start) => { setImmediate(start); },
    resolve: async (cwd) => {
      if (cwd === slowCheckout) {
        startedSlowRead.resolve();
        await finishSlowRead.promise;
      }
      return cwd;
    },
  });
  try {
    owner.addLocalThread("live-occupied", busyCheckout);
    await owner.start("live-occupied");
    owner.addLocalThread("live-slow", slowCheckout);
    await owner.start("live-slow");
    const refused = vi.fn();
    const occupied = expect(owner.recover("move to main", "occupied")).rejects.toThrow(
      "Another thread is using this checkout.",
    ).then(refused);
    const independent = owner.recover("recreate", "independent");
    const finished = Promise.all([occupied, independent]);
    void finished.catch(() => {});
    await startedSlowRead.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(refused).toHaveBeenCalledOnce();
    finishSlowRead.resolve();
    const [, recovered] = await finished;
    expect(recovered).toMatchObject({ status: "recreated" });
  } finally {
    finishSlowRead.resolve();
    owner.close();
  }
});

it.each(["move to main", "recreate"] as const)("refuses %s while a live turn names the missing worktree through a symlink", async (kind) => {
  const root = await mkdtemp(path.join(tmpdir(), "pwragent-missing-worktree-alias-"));
  const owner = ownerFixture({ root, resolve: resolveThreadCheckoutIdentity });
  try {
    const worktreeRoot = path.join(root, "worktree");
    const alias = path.join(root, "alias");
    await mkdir(worktreeRoot);
    await symlink(worktreeRoot, alias, "junction");
    owner.addLocalThread("live-occupied", path.join(alias, "lost"));
    await owner.start("live-occupied");
    await expect(owner.recover(kind, "lost")).rejects.toThrow("Another thread is using this checkout.");
  } finally {
    owner.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("observes newly initialized Git metadata while an older scan is still reading", async () => {
  const repo = path.join("/", "worktree", "occupied");
  const subdir = path.join(repo, "sub");
  const firstRead = Promise.withResolvers<void>();
  const finishFirstRead = Promise.withResolvers<void>();
  let initialized = false;
  const owner = ownerFixture({
    scheduleRecoveryCheckoutScan: queueMicrotask,
    resolve: async (cwd) => {
      if (cwd !== subdir) return cwd;
      if (initialized) return repo;
      firstRead.resolve();
      await finishFirstRead.promise;
      return subdir;
    },
  });
  try {
    owner.addLocalThread("live", subdir);
    await owner.start("live");
    const recovery = owner.recover("recreate", "independent");
    await firstRead.promise;

    initialized = true;
    const action = expect(owner.recover("move to main", "occupied")).rejects.toThrow(
      "Another thread is using this checkout.",
    );
    // The older observation remains pending until the second scan reaches it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishFirstRead.resolve();

    const [recovered] = await Promise.all([recovery, action]);
    expect(recovered).toMatchObject({ status: "recreated" });
  } finally {
    finishFirstRead.resolve();
    owner.close();
  }
});
