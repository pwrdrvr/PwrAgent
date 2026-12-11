import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY,
  type ManageThreadDependenciesRequest,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  canTellPrerequisiteNow,
  DEPENDENCY_NOTICE_WARM_MS,
  ThreadDependencyCoordinator,
} from "../app-server/thread-dependency-coordinator";
import {
  hintPeerPrerequisiteOwners,
  invalidatePeerActiveDependencies,
  notePeerNoticesSent,
  PeerNamedThreads,
  peerNoticeWaitsToTell,
  SentPeerNotices,
  untoldThreadsNamedByPeer,
  type ThreadDependenciesFederationRuntime,
} from "../app-server/thread-dependencies-federation";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rule (docs/thread-dependencies.md, "Telling the prerequisite thread", a
 * peer's wait): a `marked_done` wait on machine A naming a thread on B is
 * told to that thread at most once. Whenever that thread is idle, its latest
 * turn completed, its prompt cache is warm and the machines are connected,
 * every open, unmarked wait naming it has been told: after its turn ends,
 * when A registers the wait (A asks B to check), and when A reconnects (B
 * catches up). A keeps the record (`record_notice`); B remembers what it
 * sent in case A refuses or never receives the record.
 *
 * A runs the real coordinator and the real hint. B runs the real gate and
 * peer helpers over a fake Federation link that can disconnect, and that can
 * drop the requester's identity, which makes A refuse the record.
 */

const A = "machine-a";
const B = "machine-b";
const THREADS = ["w1", "w2"] as const;
type Thread = (typeof THREADS)[number];
const CAPABILITIES = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY, "turn_control"] as FederationCapability[];

type Op =
  | { kind: "register"; threads: Thread[] }
  | { kind: "start"; thread: Thread }
  | { kind: "end"; thread: Thread; status: "completed" | "interrupted"; recordArrives: boolean }
  | { kind: "markDone"; pick: number }
  | { kind: "disconnect" }
  | { kind: "reconnect" }
  | { kind: "cool" };

const threadArb = fc.constantFrom(...THREADS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("register" as const), threads: fc.uniqueArray(threadArb, { minLength: 1, maxLength: 2 }) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("start" as const), thread: threadArb }) },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("end" as const), thread: threadArb,
    status: fc.constantFrom("completed" as const, "completed" as const, "interrupted" as const), recordArrives: fc.boolean(),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("markDone" as const), pick: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "disconnect" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reconnect" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cool" as const }) },
);

type ThreadState = { working: boolean; latest?: "completed" | "interrupted"; warm: boolean };

function createWorld(options: { remember: boolean; hint: boolean; catchUp: boolean }) {
  let connected = true;
  let recordArrives = true;
  const pending: Promise<unknown>[] = [];
  const told: string[] = [];
  const threads = new Map<string, ThreadState>(THREADS.map((thread) => [thread, { working: false, warm: false }]));
  const sent = new SentPeerNotices();
  const named = new PeerNamedThreads();
  const store = new MemoryThreadDependencyStore();

  const link = (to: string, serve: (request: ManageThreadDependenciesRequest) => Promise<{ dependencies: [] } | { dependencies: ReturnType<typeof store.active> }>): ThreadDependenciesFederationRuntime => {
    const target: FederationRemoteTarget = { scope: "remote", instanceId: to };
    return {
      connectedPeerTargets: () => connected ? [{ target, capabilities: CAPABILITIES }] : [],
      remoteTargetSupportsCapability: (_target, capability) => connected && CAPABILITIES.includes(capability),
      remoteBackend: () => ({
        manageThreadDependencies: async (request) => {
          if (!connected) throw new Error("Peer disconnected");
          return await serve(request);
        },
      }),
    };
  };

  /**
   * B, as the coordinator and `notifyDependencyPrerequisite` run it for peer
   * waits: a turn end looks up peers only for a thread a peer's wait may
   * name, and a lookup that finds nothing forgets the thread.
   */
  async function bTell(thread: Thread, justEnded: boolean): Promise<void> {
    const state = threads.get(thread)!;
    const target = { backend: "codex", threadId: thread };
    if (!named.has(target)) return;
    const waits = await peerNoticeWaitsToTell(runtimeB, options.remember ? sent : new SentPeerNotices(), target, B);
    if (!waits.length) {
      named.forget(target);
      return;
    }
    const now = 1_000_000;
    const activity = { working: state.working, latestStatus: state.latest, lastTurnEndedAt: state.warm ? now : now - DEPENDENCY_NOTICE_WARM_MS - 1 };
    if (!canTellPrerequisiteNow(activity, justEnded, now)) return;
    for (const wait of waits) for (const index of wait.conditionIndexes) told.push(`${wait.dependencyId} ${index}`);
    state.working = true;
    pending.push(notePeerNoticesSent(runtimeB, sent, waits, B));
  }

  const owner = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    submit: async () => ({ status: "started", turnId: "continuation" }),
    changed: async () => {},
    ...options.hint ? { hintPeerPrerequisites: (dependency) => { pending.push(hintPeerPrerequisiteOwners(runtimeA, dependency, A)); } } : {},
  });
  /** B's view of A. A request that lost the requester's identity is refused by A. */
  const runtimeB = link(A, async (request) => {
    if (request.action === "active") return { dependencies: owner.active() };
    const actor = request.action === "record_notice" && !recordArrives ? "peer" : `peer:${B}`;
    return await owner.manage(request as ManageThreadDependenciesRequest & { backend: "codex"; threadId: string }, undefined, actor);
  });
  /** A's view of B: B answers `check_notices` as `manageThreadDependenciesForPeer` does. */
  const runtimeA = link(B, async (request) => {
    if (request.action === "check_notices") {
      invalidatePeerActiveDependencies(runtimeB, A);
      named.note({ backend: "codex", threadId: request.threadId! });
      pending.push(bTell(request.threadId as Thread, false));
    }
    return { dependencies: [] };
  });

  async function settle(): Promise<void> {
    while (pending.length) await Promise.all(pending.splice(0));
  }

  return {
    store, owner, told, threads,
    async apply(op: Op): Promise<void> {
      if (op.kind === "register") {
        await owner.manage({
          action: "create", backend: "codex", threadId: "orchestrator", mode: "all", continuation: "Merge the workers' branches.",
          conditions: op.threads.map((threadId) => ({ backend: "codex" as const, threadId, when: "marked_done" as const, target: { scope: "remote" as const, instanceId: B } })),
        }, undefined, "operator");
      } else if (op.kind === "start") {
        threads.get(op.thread)!.working = true;
      } else if (op.kind === "end") {
        const state = threads.get(op.thread)!;
        if (!state.working) return;
        Object.assign(state, { working: false, latest: op.status, warm: true });
        recordArrives = op.recordArrives;
        invalidatePeerActiveDependencies(runtimeB);
        if (op.status === "completed") await bTell(op.thread, true);
      } else if (op.kind === "markDone") {
        const waits = store.active().filter((item) => item.status === "waiting");
        const wait = waits[op.pick % Math.max(1, waits.length)];
        if (wait) await owner.manage({ action: "mark_done", backend: "codex", threadId: "orchestrator", dependencyId: wait.id, note: "Done" }, undefined, `peer:${B}`).catch(() => undefined);
      } else if (op.kind === "disconnect") {
        connected = false;
      } else if (op.kind === "reconnect") {
        if (connected) return;
        connected = true;
        if (options.catchUp) {
          for (const thread of await untoldThreadsNamedByPeer(runtimeB, A, B)) {
            named.note(thread);
            await bTell(thread.threadId as Thread, false);
          }
        }
      } else {
        for (const state of threads.values()) state.warm = false;
      }
      await settle();
    },
    check(label: string, connectedNow = connected): void {
      expect(new Set(told).size, `${label}: told twice: ${told.join(", ")}`).toBe(told.length);
      if (!connectedNow) return;
      for (const item of store.active()) {
        if (item.status !== "waiting") continue;
        item.conditions.forEach((condition, index) => {
          const state = threads.get(condition.threadId)!;
          const entry = item.evidence.find((evidence) => JSON.stringify(evidence.condition) === JSON.stringify(condition));
          if (entry?.state === "satisfied" || state.working || state.latest !== "completed" || !state.warm) return;
          expect(told, `${label}: ${condition.threadId} is idle and warm but was never told about ${item.id} ${index}`).toContain(`${item.id} ${index}`);
        });
      }
    },
  };
}

async function run(ops: readonly Op[], options = { remember: true, hint: true, catchUp: true }) {
  const world = createWorld(options);
  for (const [step, op] of ops.entries()) {
    await world.apply(op);
    world.check(`${step} ${JSON.stringify(op)}`);
  }
  return world;
}

describe("peer marked_done notices", () => {
  it("tells a peer's wait to its thread once, and whenever the thread is idle and warm", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20, size: "max" }), async (ops) => {
      await run(ops);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 40) });
  });

  // Without the sender's memory: the owner refused the record, so the next
  // turn offered the same wait again.
  it("does not tell a thread again when the owner refused the record", async () => {
    const ops: Op[] = [
      { kind: "register", threads: ["w1"] },
      { kind: "start", thread: "w1" },
      { kind: "end", thread: "w1", status: "completed", recordArrives: false },
      { kind: "start", thread: "w1" },
      { kind: "end", thread: "w1", status: "completed", recordArrives: true },
    ];
    await expect(run(ops, { remember: false, hint: true, catchUp: true })).rejects.toThrow("told twice");
    expect((await run(ops)).told).toHaveLength(1);
  });

  // Without the registration hint: the worker finished before the wait
  // existed, so no turn end ever told it.
  it("tells a thread that finished before the peer registered its wait", async () => {
    const ops: Op[] = [{ kind: "start", thread: "w1" }, { kind: "end", thread: "w1", status: "completed", recordArrives: true },
      { kind: "register", threads: ["w1"] }];
    await expect(run(ops, { remember: true, hint: false, catchUp: true })).rejects.toThrow("never told");
    expect((await run(ops)).told).toHaveLength(1);
  });

  // Without the reconnect catch-up: the wait was registered while the
  // machines were apart, so its hint never arrived.
  it("tells a thread about a wait registered while the machines were disconnected", async () => {
    const ops: Op[] = [{ kind: "start", thread: "w1" }, { kind: "end", thread: "w1", status: "completed", recordArrives: true },
      { kind: "disconnect" }, { kind: "register", threads: ["w1"] }, { kind: "reconnect" }];
    await expect(run(ops, { remember: true, hint: true, catchUp: false })).rejects.toThrow("never told");
    expect((await run(ops)).told).toHaveLength(1);
  });

  it("records the notice on the owner when it arrives", async () => {
    const world = await run([{ kind: "register", threads: ["w1", "w2"] }, { kind: "start", thread: "w2" },
      { kind: "end", thread: "w2", status: "completed", recordArrives: true }]);
    const [wait] = world.store.active();
    expect(wait!.evidence.map((entry) => entry.notifiedAt !== undefined)).toEqual([false, true]);
  });
});
