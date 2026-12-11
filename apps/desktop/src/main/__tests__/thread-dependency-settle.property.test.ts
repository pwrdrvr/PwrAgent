import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, type ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import {
  buildDependencyPrompt,
  THREAD_DEPENDENCY_SETTLED_REASON,
  ThreadDependencyCoordinator,
} from "../app-server/thread-dependency-coordinator";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { markPeerWaitsOnSettledThreadsDone } from "../app-server/thread-dependencies-federation";
import { measureSqliteWrites } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

/**
 * Settle is the operator's judgement that a thread is finished. The rule:
 * after Settle, no condition naming a settled thread on this machine is
 * still waiting. Marked done counts as met. A milestone such as CI is decided
 * by the PR this owner last saw; with no PR known it ends as a failure that
 * names Settle. A peer's thread and an outside subject keep waiting. A wait
 * whose conditions are then all decided is delivered.
 *
 * Before the first fix Settle never touched a wait, so a `marked_done` wait
 * on a settled thread waited forever. Before the second, a CI wait on a
 * settled thread still did.
 */

const PREREQUISITES = ["alpha", "beta", "gamma"] as const;

let db: StateDb;
let store: ThreadDependencyStore;
let tempDir: string;
let consumers = 0;
const submit = vi.fn(async () => ({ status: "started" as const, turnId: "continuation-turn" }));

beforeEach(() => {
  vi.stubEnv("PWRAGENT_DEV_SQLITE_WRITE_METRICS", "1");
  const temp = createTempStateDb("pwragent-dependency-settle-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  store = new ThreadDependencyStore(db.raw);
  submit.mockClear();
});

afterEach(() => { db.close(); removeTempStateDbDir(tempDir); vi.unstubAllEnvs(); });

function coordinator(): ThreadDependencyCoordinator {
  return new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    submit,
    changed: async () => undefined,
    now: () => 100_000,
    hasDeliveryReceipt: (item) => store.hasDeliveryReceipt(item),
  });
}

const local = (threadId: string, when: ThreadDependencyCondition["when"]): ThreadDependencyCondition => ({ backend: "codex", threadId, when });

const condition: fc.Arbitrary<ThreadDependencyCondition> = fc.oneof(
  fc.constantFrom(...PREREQUISITES).map((threadId) => local(threadId, "marked_done")),
  fc.constantFrom(...PREREQUISITES).map((threadId) => local(threadId, "ci_passed")),
  // The same id on a peer is that peer's thread, never one settled here.
  fc.constantFrom(...PREREQUISITES).map((threadId): ThreadDependencyCondition => ({
    ...local(threadId, "marked_done"), target: { scope: "remote", instanceId: "windows-lab" },
  })),
  fc.constant<ThreadDependencyCondition>({ backend: "codex", threadId: "", when: "marked_done", subject: "Legal signs off" }),
);

const isSettledPrerequisite = (entry: ThreadDependencyCondition, settled: ReadonlySet<string>) =>
  entry.target === undefined && entry.subject === undefined && settled.has(entry.threadId);

describe("Settle and Continue After", () => {
  it("marks done exactly the waits on a settled thread, and delivers a wait only when nothing else is left", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.uniqueArray(condition, { minLength: 1, maxLength: 3, selector: (entry) => JSON.stringify(entry) }), { minLength: 1, maxLength: 4 }),
      fc.subarray([...PREREQUISITES]),
      async (waits, settledIds) => {
        const agent = coordinator();
        const registered = [];
        for (const conditions of waits) {
          const threadId = `consumer-${++consumers}`;
          const { dependencies: [item] } = await agent.manage({
            action: "create", backend: "codex", threadId, conditions, continuation: "Rebase onto the prerequisite.",
          });
          registered.push(item!);
        }
        const settled = new Set(settledIds);
        await agent.markSettledPrerequisitesDone(settledIds.map((threadId) => ({ backend: "codex", threadId })));
        for (const item of registered) {
          const after = store.get(item.backend, item.threadId, item.id)!;
          for (const entry of item.conditions) {
            const evidence = after.evidence.find((candidate) => JSON.stringify(candidate.condition) === JSON.stringify(entry));
            if (isSettledPrerequisite(entry, settled) && entry.when === "marked_done") {
              expect(evidence).toMatchObject({ state: "satisfied", markedDoneBy: "settle", reason: THREAD_DEPENDENCY_SETTLED_REASON });
            } else if (isSettledPrerequisite(entry, settled)) {
              // No PR is known here, so CI can never be shown to pass.
              expect(evidence).toMatchObject({ state: "failed", reason: "Settled before its PR passed CI" });
            } else {
              expect(evidence?.state).not.toBe("satisfied");
            }
          }
          // A failed condition ends an all-of wait; so does every condition being met.
          const decided = item.conditions.every((entry) => isSettledPrerequisite(entry, settled))
            || item.conditions.some((entry) => isSettledPrerequisite(entry, settled) && entry.when === "ci_passed");
          expect(after.status).toBe(decided ? "delivered" : "waiting");
        }
        // Settling again ends nothing more.
        const before = JSON.stringify(store.active());
        await agent.markSettledPrerequisitesDone(settledIds.map((threadId) => ({ backend: "codex", threadId })));
        expect(JSON.stringify(store.active())).toBe(before);
      },
    ), { numRuns: 5 });
  });

  it("releases this machine's wait on a settled thread, not a wait on a peer's thread with the same id", async () => {
    // The shrunk counterexample from the property above, against pre-fix code.
    const agent = coordinator();
    const { dependencies: [mine] } = await agent.manage({
      action: "create", backend: "codex", threadId: "consumer-local", continuation: "Go.", conditions: [local("alpha", "marked_done")],
    });
    const { dependencies: [peer] } = await agent.manage({
      action: "create", backend: "codex", threadId: "consumer-peer", continuation: "Go.",
      conditions: [{ ...local("alpha", "marked_done"), target: { scope: "remote", instanceId: "windows-lab" } }],
    });
    await agent.markSettledPrerequisitesDone([{ backend: "codex", threadId: "alpha" }]);
    expect(store.get("codex", "consumer-local", mine!.id)!.status).toBe("delivered");
    expect(store.get("codex", "consumer-peer", peer!.id)!.status).toBe("waiting");
  });

  it("tells the woken agent the prerequisite was settled, not marked done", async () => {
    const agent = coordinator();
    const { dependencies: [item] } = await agent.manage({
      action: "create", backend: "codex", threadId: "cpu-analysis", continuation: "Verify the prerelease fan-out.",
      conditions: [{ ...local("fan-out", "marked_done"), title: "Bound prerelease.4 sidebar refresh fan-out" }],
    });
    await agent.markSettledPrerequisitesDone([{ backend: "codex", threadId: "fan-out" }]);
    const delivered = store.get("codex", "cpu-analysis", item!.id)!;
    expect(delivered.status).toBe("delivered");
    expect(submit).toHaveBeenCalledTimes(1);
    expect(buildDependencyPrompt(delivered)).toContain(`"Bound prerelease.4 sidebar refresh fan-out" is marked done: ${THREAD_DEPENDENCY_SETTLED_REASON}`);
  });

  it("budgets the writes Settle adds: one per wait it decides, and none when nothing waits on the thread", async () => {
    const agent = coordinator();
    await agent.manage({ action: "create", backend: "codex", threadId: "cpu-analysis", continuation: "Go.", conditions: [local("fan-out", "marked_done")] });
    await agent.manage({ action: "create", backend: "codex", threadId: "other", continuation: "Go.", conditions: [local("fan-out", "ci_passed")] });
    const { writes: idle } = await measureSqliteWrites(async () => {
      await agent.markSettledPrerequisitesDone([{ backend: "codex", threadId: "unrelated" }]);
    });
    expect(idle.commits).toBe(0);
    const { writes } = await measureSqliteWrites(async () => {
      await agent.markSettledPrerequisitesDone([{ backend: "codex", threadId: "fan-out" }]);
    });
    expectSqliteWriteBudget({
      scenario: "thread-dependency-settled-prerequisite",
      note: "Settling a thread that a marked-done wait and a CI wait name: the first is marked done and delivered, the second fails (no PR known) and delivers its failure. Operator-paced, so ~0 MB/day idle.",
      writes,
    });
  });

  it("ends a peer's wait on a thread settled on its owner, as Mark Done from that owner", async () => {
    // This store plays the peer that waits; "owner" settled "fan-out".
    const peer = coordinator();
    const { dependencies: [item] } = await peer.manage({
      action: "create", backend: "codex", threadId: "cpu-analysis", continuation: "Verify the prerelease fan-out.",
      conditions: [{ ...local("fan-out", "marked_done"), target: { scope: "remote", instanceId: "owner" } }],
    });
    const target = { scope: "remote" as const, instanceId: "peer" };
    const result = await markPeerWaitsOnSettledThreadsDone({
      localInstanceId: "owner", note: THREAD_DEPENDENCY_SETTLED_REASON,
      isSettled: ({ threadId }) => threadId === "fan-out",
      runtime: {
        connectedPeerTargets: () => [{ target, capabilities: [THREAD_DEPENDENCIES_FEDERATION_CAPABILITY, "turn_control"] }],
        remoteTargetSupportsCapability: () => true,
        // The peer's own handler: `active` lists its waits; Mark Done comes from the owner.
        remoteBackend: () => ({
          manageThreadDependencies: async (request) => request.action === "active"
            ? { dependencies: peer.active() }
            : await peer.manage({ ...request, backend: "codex", threadId: request.threadId! }, undefined, "peer:owner"),
        }),
      },
    });
    expect(result).toEqual({ marked: 1, failed: 0 });
    const delivered = store.get("codex", "cpu-analysis", item!.id)!;
    expect(delivered.status).toBe("delivered");
    expect(delivered.evidence[0]).toMatchObject({ state: "satisfied", markedDoneBy: "peer:owner", reason: THREAD_DEPENDENCY_SETTLED_REASON });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("ends many waits on one settled thread with a single scan of the active waits", async () => {
    // Before the fix each delivery rescanned every active wait for an
    // uncertain claim: 32/64/128 waits decoded 560/2,144/8,384 rows.
    const agent = coordinator();
    for (let index = 0; index < 8; index++) {
      await agent.manage({ action: "create", backend: "codex", threadId: `fan-in-${index}`, continuation: "Go.",
        conditions: [local("fan-out", "marked_done")] });
    }
    const scans = vi.spyOn(store, "active");
    await agent.markSettledPrerequisitesDone([{ backend: "codex", threadId: "fan-out" }]);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(8);
  });
});

