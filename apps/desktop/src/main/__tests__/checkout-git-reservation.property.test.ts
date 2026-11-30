import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import { ThreadTurnStartLifecycle } from "@pwragent/owner-core/thread-turn-start-lifecycle";
import type { ThreadGitActionRefusal } from "@pwragent/shared/contracts/thread-git-actions";
import { ThreadWorkspaceService } from "../app-server/thread-workspace-service";
import { registryContextStandIn } from "./helpers/registry-context-stand-in";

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
const checkoutFor = (folder: Spelling, initialized: boolean): string =>
  initialized && folder === "/w/plain/sub" ? "/w/plain" : SPELLINGS[folder];
const THREADS = ["a", "b", "c"] as const;
type ThreadName = typeof THREADS[number];

type Command =
  | { kind: "git"; thread: ThreadName }
  | { kind: "finishGit" }
  | { kind: "send"; thread: ThreadName }
  | { kind: "start"; thread: ThreadName }
  | { kind: "settle"; thread: ThreadName }
  | { kind: "gitInit" }
  | { kind: "tick" };
type Scenario = {
  folders: Record<ThreadName, Spelling>;
  commands: Command[];
  /**
   * Threads the owner has not listed: only a provider lookup finds their
   * folder. Their own starts never wait (a documented gap), so the generated
   * property leaves this empty; a pinned case covers a Git action's scan.
   */
  unlisted?: ThreadName[];
};

const BUSY_TURN = "Wait for the current turn to finish, then try again.";
const BUSY_CHECKOUT = "Another thread is using this checkout. Wait for it to finish, then try again.";
const MOVING = "This thread is moving workspaces.";

const thread = fc.constantFrom(...THREADS);
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("git" as const), thread }),
  fc.constant({ kind: "finishGit" as const }),
  fc.record({ kind: fc.constant("send" as const), thread }),
  fc.record({ kind: fc.constant("start" as const), thread }),
  fc.record({ kind: fc.constant("settle" as const), thread }),
  fc.constant({ kind: "gitInit" as const }),
  fc.constant({ kind: "tick" as const }),
);
const spelling = fc.constantFrom(...(Object.keys(SPELLINGS) as Spelling[]));
const scenario: fc.Arbitrary<Scenario> = fc.record({
  folders: fc.record({ a: spelling, b: spelling, c: spelling }),
  commands: fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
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

async function replay({ folders, commands, unlisted = [] }: Scenario): Promise<void> {
  let initialized = false;
  /** The checkout a thread's folder belongs to now. */
  const checkoutOf = (name: string) => checkoutFor(folders[name as ThreadName], initialized);
  const summary = (threadId: string) => ({
    id: threadId, source: "codex", linkedDirectories: [], projectKey: folders[threadId as ThreadName],
  });
  /** Turns running, by thread. */
  const running = new Map<string, { turnId: string }>();
  /** Git actions holding a checkout, oldest first. */
  const gits: Array<{ thread: string; finish: () => void }> = [];
  /** Threads with a Git action in flight; only they may read as moving workspaces. */
  const gitThreads = new Map<string, number>();
  const violations: string[] = [];
  /** Operations still in flight, with the thread each one is for. */
  const unsettled = new Map<Promise<unknown>, string>();
  let turns = 0;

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
    if (running.has(threadId)) throw new Error("thread has an active turn");
    const checkout = checkoutOf(threadId);
    const git = gits.find((held) => checkoutOf(held.thread) === checkout);
    if (git) violations.push(`turn in ${threadId} ran while ${git.thread}'s Git action held ${checkout}`);
    const turnId = `turn-${++turns}`;
    running.set(threadId, { turnId });
    return { backend: "codex" as const, threadId, turnId };
  };

  const lifecycle = new ThreadTurnStartLifecycle({
    assertAvailable: () => {},
    withMutation: async (_identity, work) => await work(),
    assertUnlocked: async () => {},
    wake: async () => {},
    admitCheckout: async (identity) => await service.admitTurnCheckout(identity),
  });
  const queue = new ThreadTurnQueue({
    // As wired in backend-registry-wiring.ts.
    isThreadActive: (identity) => running.has(identity.threadId)
      || service.threadHasBlockingWorkspaceMove(identity)
      || service.threadCheckoutReserved(identity),
    startTurn: async (entry) => await lifecycle.run(entry, async () => beginTurn(entry.threadId)),
  });
  closers.push(() => queue.close());
  const service = new ThreadWorkspaceService(
    registryContextStandIn({ overlayStore: { getThreadOverlayState: async () => undefined } }),
    {
      threadArchiveCoordinator: {
        withThreadLifecycleMutation: async <T,>(_identity: unknown, work: (finish: () => void) => Promise<T>) => await work(() => {}),
      } as never,
      gitWorkspaceHandoffService: {} as never,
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
      threadHasActiveTurn: (threadId: string) => running.has(threadId),
      pendingStartedThreads: new Map(),
      threadInfoStore: {
        getSummary: ({ threadId }: { threadId: string }) =>
          unlisted.includes(threadId as ThreadName) ? undefined : summary(threadId),
      },
      findThreadForWorkspaceHandoff: async ({ threadId }: { threadId: string }) => summary(threadId),
    }) as never,
  );

  const gitAction = (threadId: string) => {
    const checkout = checkoutOf(threadId);
    // Nothing in flight targets this checkout, no turn runs in it, and
    // nothing is issued before the outcome: the action must be admitted, so
    // a fix cannot pass by refusing everything.
    const issuedBefore = issued + 1;
    const quiet = ![...unsettled.values()].some((other) => checkoutOf(other) === checkout)
      && ![...running.keys()].some((other) => checkoutOf(other) === checkout);
    gitThreads.set(threadId, (gitThreads.get(threadId) ?? 0) + 1);
    const result = service.withIdleThreadCheckout({ backend: "codex", threadId }, async () => {
      const now = checkoutOf(threadId);
      const other = gits.find((held) => checkoutOf(held.thread) === now);
      if (other) violations.push(`${threadId}'s Git action ran while ${other.thread}'s held ${now}`);
      const turn = [...running.keys()].find((candidate) => checkoutOf(candidate) === now);
      if (turn) violations.push(`${threadId}'s Git action ran during ${turn}'s turn in ${now}`);
      const held = Promise.withResolvers<void>();
      const entry = { thread: threadId, finish: () => held.resolve() };
      gits.push(entry);
      await held.promise;
      gits.splice(gits.indexOf(entry), 1);
      return { ok: true as const };
    }).finally(() => {
      const remaining = (gitThreads.get(threadId) ?? 1) - 1;
      if (remaining) gitThreads.set(threadId, remaining);
      else gitThreads.delete(threadId);
    });
    return track(result.then((outcome) => {
      if (outcome.ok) return;
      const refusal = outcome as ThreadGitActionRefusal;
      // The per-thread refusals keep their reasons and messages.
      expect([`busy:${BUSY_TURN}`, `busy:${BUSY_CHECKOUT}`, `locked:${MOVING}`])
        .toContain(`${refusal.reason}:${refusal.message}`);
      if (quiet && issued === issuedBefore) violations.push(`${threadId}'s Git action was refused on a quiet checkout: ${refusal.message}`);
    }), threadId);
  };

  try {
    for (const step of commands) {
      if (step.kind === "git") void gitAction(step.thread);
      else if (step.kind === "finishGit") gits[0]?.finish();
      else if (step.kind === "send") {
        void track(queue.submit({
          backend: "codex", threadId: step.thread, origin: "manual", input: [{ type: "text", text: "go" }],
        }), step.thread);
      } else if (step.kind === "start") {
        void track(lifecycle.run({ backend: "codex", threadId: step.thread }, async () => beginTurn(step.thread)), step.thread);
      } else if (step.kind === "gitInit") {
        // A Git action keys its reservation when it starts; the model does
        // not move a checkout under one that is in flight.
        if (gitThreads.size === 0) initialized = true;
      } else if (step.kind === "settle") {
        const turn = running.get(step.thread);
        if (turn) {
          running.delete(step.thread);
          await queue.releaseThread({ backend: "codex", threadId: step.thread, turnId: turn.turnId, status: "completed" });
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
        await queue.releaseThread({ backend: "codex", threadId, turnId: turn.turnId, status: "completed" });
      }
      await flush();
    }
    expect({ violations, stuck: unsettled.size, queued: queued() })
      .toEqual({ violations: [], stuck: 0, queued: [0, 0, 0] });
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

  // b runs a turn but the owner has not listed it yet; the scan's known-only
  // lookup found no folder for b, and a's commit ran during b's turn.
  it("finds an unlisted busy thread's checkout before a Git action runs", async () => {
    await replay({ folders: { a: "/w/repo", b: "/w/repo", c: "/w/linked" }, unlisted: ["b"], commands: [
      { kind: "send", thread: "b" }, { kind: "git", thread: "a" },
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

  it("never overlaps Git writes and turns in one checkout (model)", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
});
