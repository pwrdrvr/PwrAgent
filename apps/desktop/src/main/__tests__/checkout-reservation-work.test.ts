import { expect, it, vi } from "vitest";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { ThreadTurnStartLifecycle } from "@pwragent/owner-core/thread-turn-start-lifecycle";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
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

function ownerFixture(resolve: (cwd: string) => Promise<string> = async (cwd) => cwd) {
  const directories = new Map<string, LinkedDirectorySummary>();
  const unlisted = new Set<string>();
  const context = registryContextStandIn({ overlayStore: {
    getThreadOverlayState: async () => undefined,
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
  vi.mocked(checkWorktreeDirectory).mockImplementation(async (cwd) => cwd.startsWith("/repo/") ? "available" : "missing");

  return {
    service,
    resolveCheckoutIdentity,
    findThreadForWorkspaceHandoff,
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
      const worktreePath = `/worktree/${threadId}`;
      directories.set(threadId, {
        id: threadId, kind: "worktree", label: threadId, path: `/repo/${threadId}`, worktreePath,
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
      await Promise.all(Array.from({ length: recoveries }, (_, i) => owner.recover(kind, `recovery-${batch}-${i}`)));
      batches.push({
        identityReads: owner.resolveCheckoutIdentity.mock.calls.length,
        fallbackReads: owner.findThreadForWorkspaceHandoff.mock.calls.length,
      });
    }
    return batches;
  } finally {
    owner.close();
  }
}

// Independent recoveries arriving together need one identity read per live
// checkout and one per recovery target, with fresh reads in the next batch.
it.each(["move to main", "recreate"] as const)("bounds the checkout identity work for concurrent %s recoveries", async (kind) => {
  const counts = await countRecoveries(kind, 2, 2);
  expect(counts).toEqual([
    { identityReads: 4, fallbackReads: 0 },
    { identityReads: 4, fallbackReads: 0 },
  ]);
});

it("counts unlisted-thread fallback calls separately from checkout identity reads", async () => {
  expect(await countRecoveries("recreate", 2, 2, false)).toEqual([
    { identityReads: 4, fallbackReads: 4 },
    { identityReads: 4, fallbackReads: 4 },
  ]);
});

it("observes newly initialized Git metadata while an older scan is still reading", async () => {
  const repo = "/live/repo";
  const subdir = `${repo}/sub`;
  const firstRead = Promise.withResolvers<void>();
  const finishFirstRead = Promise.withResolvers<void>();
  let initialized = false;
  const owner = ownerFixture(async (cwd) => {
    if (cwd !== subdir) return cwd;
    if (initialized) return repo;
    firstRead.resolve();
    await finishFirstRead.promise;
    return subdir;
  });
  try {
    owner.addLocalThread("live", subdir);
    owner.addLocalThread("action", repo);
    await owner.start("live");
    const recovery = owner.recover("recreate", "independent");
    await firstRead.promise;

    initialized = true;
    const work = vi.fn(async () => ({ ok: true as const }));
    const action = owner.service.withIdleThreadCheckout(identity("action"), work);
    // The older observation remains pending until the second scan reaches it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishFirstRead.resolve();

    const [recovered, result] = await Promise.all([recovery, action]);
    expect(recovered).toMatchObject({ status: "recreated" });
    expect(result).toMatchObject({ ok: false, reason: "busy" });
    expect(work).not.toHaveBeenCalled();
  } finally {
    finishFirstRead.resolve();
    owner.close();
  }
});
