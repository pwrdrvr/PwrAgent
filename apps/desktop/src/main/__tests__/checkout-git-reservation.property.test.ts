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
 */

const SPELLINGS = {
  "/w/repo": "/w/repo",
  "/w/repo/": "/w/repo",
  "/w/repo/sub": "/w/repo",
  "/w/link": "/w/repo",
  "/w/linked": "/w/linked",
} as const;
type Spelling = keyof typeof SPELLINGS;
const THREADS = ["a", "b", "c"] as const;
type ThreadName = typeof THREADS[number];

type Command =
  | { kind: "git"; thread: ThreadName }
  | { kind: "finishGit" }
  | { kind: "send"; thread: ThreadName }
  | { kind: "start"; thread: ThreadName }
  | { kind: "settle"; thread: ThreadName }
  | { kind: "tick" };
type Scenario = { folders: Record<ThreadName, Spelling>; commands: Command[] };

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

async function replay({ folders, commands }: Scenario): Promise<void> {
  const checkoutOf = (name: string) => SPELLINGS[folders[name as ThreadName]];
  /** Turns running, by thread, with the checkout each runs in. */
  const running = new Map<string, { turnId: string; checkout: string }>();
  /** Git actions holding a checkout, oldest first. */
  const gits: Array<{ thread: string; checkout: string; finish: () => void }> = [];
  const violations: string[] = [];
  /** Operations still in flight, with the checkout each one targets. */
  const unsettled = new Map<Promise<unknown>, string>();
  let turns = 0;

  const track = <T,>(promise: Promise<T>, threadId: string) => {
    unsettled.set(promise, checkoutOf(threadId));
    void promise.finally(() => unsettled.delete(promise)).catch(() => {});
    return promise;
  };
  const beginTurn = (threadId: string) => {
    // A provider runs one turn per thread and refuses a second start.
    if (running.has(threadId)) throw new Error("thread has an active turn");
    const checkout = checkoutOf(threadId);
    const git = gits.find((held) => held.checkout === checkout);
    if (git) violations.push(`turn in ${threadId} ran while ${git.thread}'s Git action held ${checkout}`);
    const turnId = `turn-${++turns}`;
    running.set(threadId, { turnId, checkout });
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
    isThreadActive: (identity) => running.has(identity.threadId) || service.threadHasBlockingWorkspaceMove(identity),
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
      resolveCheckoutIdentity: async (cwd: string) => {
        await Promise.resolve();
        return SPELLINGS[cwd as Spelling];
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
        getSummary: ({ threadId }: { threadId: string }) => ({
          id: threadId, source: "codex", linkedDirectories: [], projectKey: folders[threadId as ThreadName],
        }),
      },
      findThreadForWorkspaceHandoff: async ({ threadId }: { threadId: string }) => ({
        id: threadId, source: "codex", linkedDirectories: [], projectKey: folders[threadId as ThreadName],
      }),
    }) as never,
  );

  const gitAction = (threadId: string) => {
    const checkout = checkoutOf(threadId);
    // Nothing in flight targets this checkout and no turn runs in it: the
    // action must be admitted, so a fix cannot pass by refusing everything.
    const quiet = ![...unsettled.values()].includes(checkout)
      && ![...running.values()].some((turn) => turn.checkout === checkout);
    const result = service.withIdleThreadCheckout({ backend: "codex", threadId }, async () => {
      const other = gits.find((held) => held.checkout === checkout);
      if (other) violations.push(`${threadId}'s Git action ran while ${other.thread}'s held ${checkout}`);
      const turn = [...running].find(([, candidate]) => candidate.checkout === checkout);
      if (turn) violations.push(`${threadId}'s Git action ran during ${turn[0]}'s turn in ${checkout}`);
      const held = Promise.withResolvers<void>();
      const entry = { thread: threadId, checkout, finish: () => held.resolve() };
      gits.push(entry);
      await held.promise;
      gits.splice(gits.indexOf(entry), 1);
      return { ok: true as const };
    });
    return track(result.then((outcome) => {
      if (outcome.ok) return;
      const refusal = outcome as ThreadGitActionRefusal;
      // The per-thread refusals keep their reasons and messages.
      expect([`busy:${BUSY_TURN}`, `busy:${BUSY_CHECKOUT}`, `locked:${MOVING}`])
        .toContain(`${refusal.reason}:${refusal.message}`);
      if (quiet) violations.push(`${threadId}'s Git action was refused on a quiet checkout: ${refusal.message}`);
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
