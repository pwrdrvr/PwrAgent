import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationCapability, FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import {
  THREAD_DEPENDENCIES_FEDERATION_CAPABILITY,
  THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY,
  type ManageThreadDependenciesRequest,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { DependencyPrerequisiteNoticeWait } from "@pwragent/shared/contracts/thread-system-messages";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import {
  collectUntoldPeerNoticeWaits,
  invalidatePeerActiveDependencies,
  recordPeerNotices,
  SentPeerNotices,
  type ThreadDependenciesFederationRuntime,
} from "../app-server/thread-dependencies-federation";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

/*
 * Rule (docs/thread-dependencies.md, "Telling the prerequisite thread", a
 * peer's wait): a `marked_done` wait on machine A naming a thread on B is
 * told to that thread at most once, and once that thread completes a turn
 * while the wait is open and unmarked, it has been told. A keeps the record
 * (`record_notice`); B remembers what it sent in case A refuses or never
 * receives the record.
 *
 * A runs the real coordinator. B runs the real peer helpers over a fake
 * Federation channel that can drop the requester's identity, which makes A
 * refuse the record, as a request without `requesterInstanceId` does.
 */

const A: FederationRemoteTarget = { scope: "remote", instanceId: "machine-a" };
const B = "machine-b";
const THREADS = ["w1", "w2"] as const;
const CAPABILITIES = [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, THREAD_DEPENDENCY_NOTICES_FEDERATION_CAPABILITY, "turn_control"] as FederationCapability[];

type Op =
  | { kind: "register"; threads: (typeof THREADS)[number][] }
  | { kind: "turnEnd"; thread: (typeof THREADS)[number]; recordArrives: boolean }
  | { kind: "markDone"; pick: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("register" as const), threads: fc.uniqueArray(fc.constantFrom(...THREADS), { minLength: 1, maxLength: 2 }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("turnEnd" as const), thread: fc.constantFrom(...THREADS), recordArrives: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("markDone" as const), pick: fc.nat(7) }) },
);

function createWorld(remember: boolean) {
  const store = new MemoryThreadDependencyStore();
  const owner = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    submit: async () => ({ status: "started", turnId: "continuation" }),
    changed: async () => {},
  });
  let recordArrives = true;
  const runtime: ThreadDependenciesFederationRuntime = {
    connectedPeerTargets: () => [{ target: A, capabilities: CAPABILITIES }],
    remoteTargetSupportsCapability: (_target, capability) => CAPABILITIES.includes(capability),
    remoteBackend: () => ({
      manageThreadDependencies: async (request) => {
        if (request.action === "active") return { dependencies: owner.active() };
        // A request that lost the requester's identity is refused by A.
        const actor = request.action === "record_notice" && !recordArrives ? "peer" : `peer:${B}`;
        return await owner.manage(request as ManageThreadDependenciesRequest & { backend: "codex"; threadId: string }, undefined, actor);
      },
    }),
  };
  const sent = new SentPeerNotices();
  const told: string[] = [];
  return {
    store, owner, runtime, told,
    setRecordArrives(value: boolean) { recordArrives = value; },
    /** B tells its thread after a completed turn, as `notifyDependencyPrerequisite` does. */
    async tell(thread: string): Promise<void> {
      invalidatePeerActiveDependencies(runtime);
      const found = await collectUntoldPeerNoticeWaits(runtime, { backend: "codex", threadId: thread }, B);
      const waits: DependencyPrerequisiteNoticeWait[] = remember ? sent.unsent(found) : found;
      if (!waits.length) return;
      for (const wait of waits) for (const index of wait.conditionIndexes) told.push(`${wait.dependencyId} ${index}`);
      if (remember) sent.add(waits);
      await recordPeerNotices(runtime, waits, B);
    },
  };
}

async function run(ops: readonly Op[], remember = true) {
  const world = createWorld(remember);
  for (const op of ops) {
    if (op.kind === "register") {
      await world.owner.manage({
        action: "create", backend: "codex", threadId: "orchestrator", mode: "all",
        continuation: "Merge the workers' branches.",
        conditions: op.threads.map((threadId) => ({ backend: "codex" as const, threadId, when: "marked_done" as const, target: { scope: "remote" as const, instanceId: B } })),
      }, undefined, "operator");
    } else if (op.kind === "markDone") {
      const waits = world.store.active().filter((item) => item.status === "waiting");
      const wait = waits[op.pick % Math.max(1, waits.length)];
      if (wait) {
        await world.owner.manage({ action: "mark_done", backend: "codex", threadId: "orchestrator", dependencyId: wait.id, note: "Done" }, undefined, `peer:${B}`)
          .catch(() => undefined);
      }
    } else {
      world.setRecordArrives(op.recordArrives);
      await world.tell(op.thread);
      // Told at least once: every open, unmarked condition naming this thread.
      for (const item of world.store.active()) {
        if (item.status !== "waiting") continue;
        item.conditions.forEach((condition, index) => {
          const entry = item.evidence.find((evidence) => JSON.stringify(evidence.condition) === JSON.stringify(condition));
          if (condition.threadId !== op.thread || entry?.state === "satisfied") return;
          expect(world.told, `${op.thread} completed a turn but was never told about ${item.id} ${index}`).toContain(`${item.id} ${index}`);
        });
      }
    }
    // Told at most once.
    expect(new Set(world.told).size, `told twice: ${world.told.join(", ")}`).toBe(world.told.length);
  }
  return world;
}

describe("peer marked_done notices", () => {
  it("tells a peer's wait to its thread once, whether or not the record arrives", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 20, size: "max" }), async (ops) => {
      await run(ops);
    }), { numRuns: 40 });
  });

  // Shrunk counterexample without the sender's memory: the owner refused the
  // record, so the next turn offered the same wait again.
  it("does not tell a thread again when the owner refused the record", async () => {
    const ops: Op[] = [
      { kind: "register", threads: ["w1"] },
      { kind: "turnEnd", thread: "w1", recordArrives: false },
      { kind: "turnEnd", thread: "w1", recordArrives: true },
    ];
    await expect(run(ops, false)).rejects.toThrow("told twice");
    const world = await run(ops);
    expect(world.told).toHaveLength(1);
  });

  it("records the notice on the owner when it arrives", async () => {
    const world = await run([{ kind: "register", threads: ["w1", "w2"] }, { kind: "turnEnd", thread: "w2", recordArrives: true }]);
    const [wait] = world.store.active();
    expect(wait!.evidence.map((entry) => entry.notifiedAt !== undefined)).toEqual([false, true]);
  });
});
