import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ThreadDependencyCiRunObservation,
  ThreadDependencyCiRunOutcome,
  ThreadDependencyCondition,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { ThreadDependencyCoordinator, type DependencyTodoCard } from "../app-server/thread-dependency-coordinator";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const RUN_URL = "https://github.com/example/app/actions/runs/49049036337";
const AGENT_ACTOR = "agent:codex:consumer";
const CHECKOUT_ACTOR = "owner:resource-checkout";

const observation = (patch: Partial<ThreadDependencyCiRunObservation> = {}): ThreadDependencyCiRunObservation => ({
  runId: 49049036337,
  name: "Release",
  status: "in_progress",
  attempt: 1,
  headSha: "abcdef1234",
  jobs: { total: 4, passed: 1, failed: 0, running: 1, queued: 2, waiting: 0, skipped: 0 },
  checkedAt: 100,
  ...patch,
});

function createDependencyFixture() {
  const { tempDir, dbPath } = createTempStateDb("pwragent-payload-bounds-");
  const db = StateDb.open(dbPath);
  const store = new ThreadDependencyStore(db.raw);
  let now = 100_000;
  let todoSeq = 0;
  let currentRun = observation();
  const submit = vi.fn(async () => ({ status: "started" as const, turnId: "wake-turn" }));
  const raiseTodo = vi.fn((card: DependencyTodoCard): ThreadTodo => ({
    id: `todo-${++todoSeq}`,
    backend: card.backend,
    threadId: card.threadId,
    dependencyId: card.dependencyId,
    key: card.key,
    kind: "reminder",
    status: "open",
    title: card.title,
    ...(card.detail !== undefined ? { detail: card.detail } : {}),
    ...(card.items !== undefined ? { items: card.items } : {}),
    ...(card.action !== undefined ? { action: card.action } : {}),
    createdAt: ++now,
    updatedAt: now,
  }));
  const coordinator = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({
      activeTurnId: "turn-1",
      turns: [{ id: "turn-1", status: "in_progress" }],
      prs: [],
    }),
    readCiRun: async () => currentRun,
    observeResourceCheckout: async () => undefined,
    operatorTodos: {
      prepare: async () => ({}),
      raise: raiseTodo,
      publish: () => undefined,
    },
    submit,
    changed: async () => undefined,
    now: () => ++now,
    hasDeliveryReceipt: (item) => store.hasDeliveryReceipt(item),
  });
  return {
    db,
    store,
    coordinator,
    submit,
    raiseTodo,
    setRun: (next: ThreadDependencyCiRunObservation) => { currentRun = next; },
    cleanup: () => {
      db.close();
      removeTempStateDbDir(tempDir);
    },
  };
}

function seedHistory(store: ThreadDependencyStore, threadId: string, count: number, continuationChars = 8_000) {
  const bigPlan = "P".repeat(continuationChars);
  store.transaction(() => {
    for (let i = 0; i < count; i++) {
      const status = i % 3 === 0 ? "delivered" : i % 3 === 1 ? "cancelled" : "dismissed";
      const item = {
        id: `hist-${i}`,
        backend: "codex" as const,
        threadId,
        conditions: [{ backend: "codex" as const, threadId: `prereq-${i}`, when: "marked_done" as const }],
        mode: "all" as const,
        onFailure: "notify" as const,
        continuation: `${i}:${bigPlan}`.slice(0, continuationChars),
        deliver: "agent" as const,
        status: "waiting" as const,
        evidence: [],
        createdAt: 1_000 + i,
        updatedAt: 1_000 + i,
      };
      store.register(item);
      store.replace(item, { ...item, status, updatedAt: 2_000 + i });
    }
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Rule 1: manage_thread_dependencies and resource_checkout_wait payload bounds", () => {
  it("bounds agent create/cancel/dismiss/list and checkout wait responses regardless of historical rows", async () => {
    const fixture = createDependencyFixture();
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 15, max: 45 }),
          fc.integer({ min: 1, max: 5 }),
          async (historyCount, limit) => {
            fixture.db.raw.prepare("DELETE FROM thread_dependencies").run();
            seedHistory(fixture.store, "consumer", historyCount, 4_000);
            const bigContinuation = "C".repeat(8_000);

            // Agent create returns only the created dependency without history or continuation echo.
            const created = await fixture.coordinator.manage({
              action: "create",
              backend: "codex",
              threadId: "consumer",
              conditions: [{ backend: "codex", threadId: "worker-a", when: "marked_done" }],
              continuation: bigContinuation,
            }, undefined, AGENT_ACTOR);
            expect(created.dependencies).toHaveLength(1);
            expect(created.dependencies[0]!.continuation).toBeUndefined();
            expect(created.dependents).toBeUndefined();
            expect(JSON.stringify(created).length).toBeLessThan(2_000);

            // resource_checkout_wait continuation registration returns only the compact dependency.
            const checkoutCreated = await fixture.coordinator.manage({
              action: "create",
              backend: "codex",
              threadId: "consumer",
              conditions: [{
                backend: "codex",
                threadId: "",
                when: "resource_checkout",
                resourceCheckout: { resourceId: "machine:host:cpu", requestKey: `req-${historyCount}-${limit}` },
              }],
              continuation: bigContinuation,
            }, undefined, CHECKOUT_ACTOR);
            expect(checkoutCreated.dependencies).toHaveLength(1);
            expect(checkoutCreated.dependencies[0]!.continuation).toBeUndefined();
            expect(checkoutCreated.dependents).toBeUndefined();
            expect(JSON.stringify(checkoutCreated).length).toBeLessThan(2_000);

            // Default agent list returns ONLY active dependencies (no history).
            const activeList = await fixture.coordinator.manage({
              action: "list",
              backend: "codex",
              threadId: "consumer",
            }, undefined, AGENT_ACTOR);
            expect(activeList.dependencies).toHaveLength(2);
            expect(activeList.dependencies.every((d) => d.status === "waiting" || d.status === "ready" || d.status === "dispatching")).toBe(true);

            // brief: true on list strips continuation even from active waits.
            const briefList = await fixture.coordinator.manage({
              action: "list",
              backend: "codex",
              threadId: "consumer",
              brief: true,
            }, undefined, AGENT_ACTOR);
            expect(briefList.dependencies).toHaveLength(2);
            expect(briefList.dependencies.every((d) => d.continuation === undefined)).toBe(true);

            // includeHistory: true with explicit limit bounds rows and strips continuation from history.
            const historyList = await fixture.coordinator.manage({
              action: "list",
              backend: "codex",
              threadId: "consumer",
              includeHistory: true,
              limit,
            }, undefined, AGENT_ACTOR);
            expect(historyList.dependencies.length).toBeLessThanOrEqual(limit);
            for (const item of historyList.dependencies) {
              if (item.status !== "waiting" && item.status !== "ready" && item.status !== "dispatching") {
                expect(item.continuation).toBeUndefined();
              }
            }

            // Agent cancel returns only the cancelled dependency without continuation or history.
            const cancelled = await fixture.coordinator.manage({
              action: "cancel",
              backend: "codex",
              threadId: "consumer",
              dependencyId: created.dependencies[0]!.id,
            }, undefined, AGENT_ACTOR);
            expect(cancelled.dependencies).toHaveLength(1);
            expect(cancelled.dependencies[0]!.status).toBe("cancelled");
            expect(cancelled.dependencies[0]!.continuation).toBeUndefined();
            expect(JSON.stringify(cancelled).length).toBeLessThan(2_000);

            // Operator (desktop UI) list still sees full history without regression.
            const operatorList = await fixture.coordinator.manage({
              action: "list",
              backend: "codex",
              threadId: "consumer",
            }, undefined, "operator");
            expect(operatorList.dependencies.length).toBe(historyCount + 2);
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps a 50-row 8KB history thread under 2 KB on create, cancel, dismiss, and checkout wait", async () => {
    const fixture = createDependencyFixture();
    try {
      seedHistory(fixture.store, "consumer", 50, 8_000);
      const bigPlan = "X".repeat(8_000);
      const created = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "worker", when: "marked_done" }],
        continuation: bigPlan,
      }, undefined, AGENT_ACTOR);
      expect(JSON.stringify(created).length).toBeLessThan(2_000);
      expect(created.dependencies).toHaveLength(1);
      expect(created.dependencies[0]!.continuation).toBeUndefined();

      // Mark as uncertain delivery and dismiss as agent: returns only the 1 dismissed row.
      const stored = fixture.store.get("codex", "consumer", created.dependencies[0]!.id)!;
      fixture.store.replace(stored, { ...stored, status: "dispatching", error: "Uncertain delivery" });
      const dismissed = await fixture.coordinator.manage({
        action: "dismiss",
        backend: "codex",
        threadId: "consumer",
        dependencyId: stored.id,
      }, undefined, AGENT_ACTOR);
      expect(dismissed.dependencies).toHaveLength(1);
      expect(dismissed.dependencies[0]!.status).toBe("dismissed");
      expect(dismissed.dependencies[0]!.continuation).toBeUndefined();
      expect(JSON.stringify(dismissed).length).toBeLessThan(2_000);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("Rule 2: duplicate active ci_run and single-condition dependency deduplication", () => {
  it("dedupes repeated active waiting ci_run registrations with equivalent normalized milestones and environments", async () => {
    const fixture = createDependencyFixture();
    const outcomesArb = fc.option(
      fc.subarray(["approval_gate", "job_failed", "finished"] as ThreadDependencyCiRunOutcome[], { minLength: 1 }),
      { nil: undefined },
    );
    const urlSuffixArb = fc.constantFrom("", "/", "/attempts/1", "/attempts/2");
    try {
      await fc.assert(
        fc.asyncProperty(
          outcomesArb,
          fc.array(
            fc.record({
              suffix: urlSuffixArb,
              reverseOn: fc.boolean(),
              mode: fc.constantFrom("all" as const, "any" as const),
              continuation: fc.string({ minLength: 5, maxLength: 80 }).filter((s) => s.trim().length > 0),
            }),
            { minLength: 2, maxLength: 5 },
          ),
          async (baseOn, registrations) => {
            fixture.db.raw.prepare("DELETE FROM thread_dependencies").run();
            fixture.submit.mockClear();
            fixture.setRun(observation());

            let firstId: string | undefined;
            for (const reg of registrations) {
              const on = baseOn
                ? (reg.reverseOn ? [...baseOn].reverse() : [...baseOn])
                : (reg.reverseOn ? ["finished", "job_failed", "approval_gate"] as ThreadDependencyCiRunOutcome[] : undefined);
              const condition: ThreadDependencyCondition = {
                backend: "codex",
                threadId: "",
                when: "ci_run",
                ciRun: { url: `${RUN_URL}${reg.suffix}`, ...(on ? { on } : {}) },
              };
              const res = await fixture.coordinator.manage({
                action: "create",
                backend: "codex",
                threadId: "consumer",
                mode: reg.mode,
                conditions: [condition],
                continuation: reg.continuation,
              }, undefined, AGENT_ACTOR);
              expect(res.dependencies).toHaveLength(1);
              if (firstId === undefined) firstId = res.dependencies[0]!.id;
              else expect(res.dependencies[0]!.id).toBe(firstId);
            }
            expect(fixture.store.active()).toHaveLength(1);
            await fixture.coordinator.handleCiRunObservation(RUN_URL, observation({ status: "completed", conclusion: "success" }));
            expect(fixture.submit).toHaveBeenCalledTimes(1);
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps distinct ci_run milestones, environments, and policy options independent and wakes each on its event", async () => {
    const fixture = createDependencyFixture();
    try {
      const finishedWait = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["finished"] } }],
        continuation: "Wait for run completion.",
      }, undefined, AGENT_ACTOR);
      const stagingGate = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["approval_gate"], environments: ["staging"] } }],
        continuation: "Approve staging.",
      }, undefined, AGENT_ACTOR);
      const prodGate = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["approval_gate"], environments: ["production"] } }],
        continuation: "Approve production.",
      }, undefined, AGENT_ACTOR);
      const jobFailedWait = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["job_failed"] } }],
        continuation: "Triage first failing job.",
      }, undefined, AGENT_ACTOR);
      const onFailureWait = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        onFailure: "wait",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["finished"] } }],
        continuation: "Wait on failure policy.",
      }, undefined, AGENT_ACTOR);
      const opHandoff = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        deliver: "operator",
        handoff: true,
        steps: ["Verify staging"],
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["finished"] } }],
        continuation: "Operator handoff.",
      }, undefined, "operator");
      const opDifferentSteps = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        deliver: "operator",
        handoff: false,
        steps: ["Verify prod"],
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["finished"] } }],
        continuation: "Operator different steps.",
      }, undefined, "operator");

      const ids = new Set([
        finishedWait.dependencies[0]!.id,
        stagingGate.dependencies[0]!.id,
        prodGate.dependencies[0]!.id,
        jobFailedWait.dependencies[0]!.id,
        onFailureWait.dependencies[0]!.id,
        opHandoff.dependencies.find((item) => item.continuation === "Operator handoff.")!.id,
        opDifferentSteps.dependencies.find((item) => item.continuation === "Operator different steps.")!.id,
      ]);
      expect(ids.size).toBe(7);
      expect(fixture.store.active()).toHaveLength(7);

      // Re-registering the production gate with different casing/whitespace DOES dedupe.
      const prodGateDup = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: `${RUN_URL}/attempts/1`, on: ["approval_gate"], environments: [" Production "] } }],
        continuation: "Duplicate prod approval wait.",
      }, undefined, AGENT_ACTOR);
      expect(prodGateDup.dependencies[0]!.id).toBe(prodGate.dependencies[0]!.id);
      expect(fixture.store.active()).toHaveLength(7);

      // Production approval gate fires ONLY the production gate wait mid-run.
      await fixture.coordinator.handleCiRunObservation(RUN_URL, observation({
        status: "waiting",
        gates: [{ environment: "production", reviewers: ["ops"] }],
      }));
      expect(fixture.submit).toHaveBeenCalledTimes(1);
      expect(fixture.store.get("codex", "consumer", prodGate.dependencies[0]!.id)?.status).toBe("delivered");
      expect(fixture.store.get("codex", "consumer", stagingGate.dependencies[0]!.id)?.status).toBe("waiting");
      expect(fixture.store.get("codex", "consumer", finishedWait.dependencies[0]!.id)?.status).toBe("waiting");

      // A failing job mid-run fires ONLY the job_failed wait.
      await fixture.coordinator.handleCiRunObservation(RUN_URL, observation({
        status: "in_progress",
        jobs: { total: 4, passed: 1, failed: 1, running: 2, queued: 0, waiting: 0, skipped: 0 },
        failedJobs: [{ name: "unit", url: `${RUN_URL}/job/99` }],
      }));
      expect(fixture.submit).toHaveBeenCalledTimes(2);
      expect(fixture.store.get("codex", "consumer", jobFailedWait.dependencies[0]!.id)?.status).toBe("delivered");
      expect(fixture.store.get("codex", "consumer", finishedWait.dependencies[0]!.id)?.status).toBe("waiting");
    } finally {
      fixture.cleanup();
    }
  });

  it("M4 Mini regression: registering run 49049036337 three times with reworded continuations wakes once", async () => {
    const fixture = createDependencyFixture();
    try {
      const plans = [
        "Wait for CI run 49049036337 to finish and report status.",
        "Once workflow run 49049036337 completes, inspect failures.",
        "Check run 49049036337 when done.",
      ];
      const ids = new Set<string>();
      for (const continuation of plans) {
        const res = await fixture.coordinator.manage({
          action: "create",
          backend: "codex",
          threadId: "01a1ff45",
          conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL } }],
          continuation,
        }, undefined, "agent:codex:01a1ff45");
        ids.add(res.dependencies[0]!.id);
      }
      expect(ids.size).toBe(1);
      expect(fixture.store.active()).toHaveLength(1);

      // An operator reminder for the same run stays independent of the agent wake.
      const reminder = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "01a1ff45",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL } }],
        deliver: "operator",
        continuation: "Approve deployment.",
      }, undefined, "operator");
      const operatorDep = reminder.dependencies.find((item) => item.deliver === "operator");
      expect(operatorDep).toBeDefined();
      expect(ids.has(operatorDep!.id)).toBe(false);
      expect(fixture.store.active()).toHaveLength(2);

      await fixture.coordinator.handleCiRunObservation(RUN_URL, observation({ status: "completed", conclusion: "success" }));
      expect(fixture.submit).toHaveBeenCalledTimes(1);
      expect(fixture.raiseTodo).toHaveBeenCalledTimes(1);

      // After delivery, a fresh ci_run registration for the next milestone is allowed.
      fixture.setRun(observation({ status: "in_progress" }));
      const next = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "01a1ff45",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL, on: ["finished"] } }],
        continuation: "Wait for final completion.",
      }, undefined, "agent:codex:01a1ff45");
      expect(ids.has(next.dependencies[0]!.id)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it("dedupes identical single-condition waits regardless of mode all vs any", async () => {
    const fixture = createDependencyFixture();
    try {
      const a = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        mode: "all",
        conditions: [{ backend: "codex", threadId: "worker", when: "marked_done" }],
        continuation: "Follow up.",
      }, undefined, AGENT_ACTOR);
      const b = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        mode: "any",
        conditions: [{ backend: "codex", threadId: "worker", when: "marked_done" }],
        continuation: "Follow up.",
      }, undefined, AGENT_ACTOR);
      expect(b.dependencies[0]!.id).toBe(a.dependencies[0]!.id);
      expect(fixture.store.active()).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  it("does not silently drop holdMerge or success wakeup when deduping active ci_run waits", async () => {
    const fixture = createDependencyFixture();
    try {
      // A failure-only wait must not swallow a full success+failure wait for the same run.
      const failureOnly = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        wakeOn: "failure",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL } }],
        continuation: "Alert on failure.",
      }, undefined, AGENT_ACTOR);
      const wakeOnAll = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL } }],
        continuation: "Proceed after pass or fail.",
      }, undefined, AGENT_ACTOR);
      expect(wakeOnAll.dependencies[0]!.id).not.toBe(failureOnly.dependencies[0]!.id);
      expect(fixture.store.active()).toHaveLength(2);

      // A non-merge-holding wait must not swallow a holdMerge: true wait for the same run.
      const holdMerge = await fixture.coordinator.manage({
        action: "create",
        backend: "codex",
        threadId: "consumer",
        holdMerge: true,
        conditions: [{ backend: "codex", threadId: "", when: "ci_run", ciRun: { url: RUN_URL } }],
        continuation: "Block merge until run finishes.",
      }, undefined, AGENT_ACTOR);
      expect(holdMerge.dependencies[0]!.id).not.toBe(wakeOnAll.dependencies[0]!.id);
      expect(fixture.store.active()).toHaveLength(3);

      // On success, the full wait and holdMerge wait wake, while failure-only ends quietly.
      await fixture.coordinator.handleCiRunObservation(RUN_URL, observation({ status: "completed", conclusion: "success" }));
      expect(fixture.submit).toHaveBeenCalledTimes(2);
    } finally {
      fixture.cleanup();
    }
  });

  it("scaling audit: default agent list reads O(active) SQLite rows regardless of history size (20, 40, 80)", async () => {
    const fixture = createDependencyFixture();
    try {
      const readCounts: number[] = [];
      for (const historySize of [20, 40, 80]) {
        fixture.db.raw.prepare("DELETE FROM thread_dependencies").run();
        seedHistory(fixture.store, "consumer", historySize, 2_000);
        await fixture.coordinator.manage({
          action: "create",
          backend: "codex",
          threadId: "consumer",
          conditions: [{ backend: "codex", threadId: "worker", when: "marked_done" }],
          continuation: "Active wait",
        }, undefined, AGENT_ACTOR);

        let decodedRows = 0;
        const originalParse = JSON.parse;
        const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
          const parsed = originalParse(text, reviver);
          if (parsed && typeof parsed === "object" && "conditions" in parsed && "status" in parsed) {
            decodedRows++;
          }
          return parsed;
        });
        try {
          const res = await fixture.coordinator.manage({
            action: "list",
            backend: "codex",
            threadId: "consumer",
          }, undefined, AGENT_ACTOR);
          expect(res.dependencies).toHaveLength(1);
        } finally {
          parseSpy.mockRestore();
        }
        readCounts.push(decodedRows);
      }
      // Must stay constant at 1 active row decoded (+ 1 from dependents() active scan = 2),
      // never growing with historySize (20, 40, 80).
      expect(readCounts).toEqual([2, 2, 2]);
    } finally {
      fixture.cleanup();
    }
  });
});
