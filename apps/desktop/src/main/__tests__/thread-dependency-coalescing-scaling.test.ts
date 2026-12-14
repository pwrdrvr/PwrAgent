import { describe, expect, it, vi } from "vitest";
import { COMBINED_DELIVERY_MAX_MESSAGES } from "@pwragent/owner-core/thread-turn-queue";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { ThreadAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

describe("dependency coalescing and pre-sleep auto-compaction scaling bounds", () => {
  it("keeps flushReadyConsumers store.get reads O(1) with respect to unrelated profile-wide waiting threads (n, 2n, 4n)", async () => {
    async function measureFlushReads(unrelatedThreads: number): Promise<{ getCalls: number; activeCalls: number }> {
      const store = new MemoryThreadDependencyStore();
      const target = { backend: "acp:antigravity" as const, threadId: "target-coord" };
      const workerDone: Record<string, boolean> = { "target-worker": false };
      const coordinator = new ThreadDependencyCoordinator({
        store,
        coalesceWindowMs: 15_000,
        now: () => 1_000,
        readThread: async ({ threadId }) => ({
          activeTurnId: workerDone[threadId] ? undefined : `t-${threadId}`,
          turns: [{ id: `t-${threadId}`, status: workerDone[threadId] ? "completed" : "in_progress" }],
          prs: [],
        }),
        submit: async () => ({ status: "started", turnId: "wake-1" }),
        changed: async () => undefined,
      });

      // Seed `unrelatedThreads` other consumers each with an active waiting dependency.
      for (let i = 0; i < unrelatedThreads; i += 1) {
        await coordinator.manage({
          action: "create",
          backend: "acp:antigravity",
          threadId: `unrelated-coord-${i}`,
          continuation: `Unrelated wait ${i}`,
          conditions: [{ backend: "acp:antigravity", threadId: `unrelated-worker-${i}`, when: "turn_completed" }],
        });
      }
      // Target consumer has one wait that will complete now.
      await coordinator.manage({
        action: "create",
        ...target,
        continuation: "Target wait",
        conditions: [{ backend: "acp:antigravity", threadId: "target-worker", when: "turn_completed" }],
      });

      const getSpy = vi.spyOn(store, "get");
      const activeSpy = vi.spyOn(store, "active");
      workerDone["target-worker"] = true;
      await coordinator.handleThreadEvent(
        { backend: "acp:antigravity", threadId: "target-worker" },
        { id: "t-target-worker", status: "completed" },
      );
      const result = { getCalls: getSpy.mock.calls.length, activeCalls: activeSpy.mock.calls.length };
      coordinator.dispose();
      return result;
    }

    const r50 = await measureFlushReads(50);
    const r100 = await measureFlushReads(100);
    const r200 = await measureFlushReads(200);

    // Pre-fix flushReadyConsumers called store.get() for every waiting row across
    // the entire profile (O(P)), causing getCalls to grow 50 -> 100 -> 200+.
    // After scoping to flushed consumers, getCalls must stay constant across n, 2n, 4n!
    expect(r50.getCalls).toBeLessThanOrEqual(10);
    expect(r100.getCalls).toBe(r50.getCalls);
    expect(r200.getCalls).toBe(r50.getCalls);
    expect(r200.activeCalls).toBe(r50.activeCalls);
  });

  it("keeps same-pass coalesced submit count bounded by ceil(k / COMBINED_DELIVERY_MAX_MESSAGES) and active scans O(1) as ready waits scale", async () => {
    async function measureSamePassBurst(waitsPerPr: number): Promise<{ submits: number; activeScans: number }> {
      const store = new MemoryThreadDependencyStore();
      const prUrl = "https://github.com/pwrdrvr/PwrAgent/pull/900";
      let merged = false;
      let submits = 0;
      const coordinator = new ThreadDependencyCoordinator({
        store,
        coalesceWindowMs: 15_000,
        now: () => 1_000,
        readThread: async ({ threadId }) =>
          threadId === "pr-owner"
            ? {
                turns: [],
                prs: [{
                  pr: {
                    provider: "github.com",
                    org: "pwrdrvr",
                    repo: "PwrAgent",
                    number: 900,
                    url: prUrl,
                    lifecycleState: merged ? "merged" : "open",
                    state: merged ? "merged" : "pending",
                    checkState: "pending",
                    headSha: "d".repeat(40),
                  },
                  fetchedAt: 1_000,
                }],
              }
            : { turns: [], prs: [] },
        submit: async () => {
          submits += 1;
          return { status: "started", turnId: `wake-${submits}` };
        },
        changed: async () => undefined,
      });

      for (let i = 0; i < waitsPerPr; i += 1) {
        await coordinator.manage({
          action: "create",
          backend: "acp:antigravity",
          threadId: "coord-burst",
          continuation: `Plan ${i}`,
          conditions: [{ backend: "acp:antigravity", threadId: "pr-owner", when: "pr_merged", prUrl }],
        });
      }

      const activeSpy = vi.spyOn(store, "active");
      merged = true;
      await coordinator.handlePrEvent(prUrl);
      const activeScans = activeSpy.mock.calls.length;
      coordinator.dispose();
      return { submits, activeScans };
    }

    const r5 = await measureSamePassBurst(5);
    const r10 = await measureSamePassBurst(10);
    const r25 = await measureSamePassBurst(25);

    expect(r5.submits).toBe(Math.ceil(5 / COMBINED_DELIVERY_MAX_MESSAGES));
    expect(r10.submits).toBe(Math.ceil(10 / COMBINED_DELIVERY_MAX_MESSAGES));
    expect(r25.submits).toBe(Math.ceil(25 / COMBINED_DELIVERY_MAX_MESSAGES));
    expect(r25.activeScans).toBe(r5.activeScans);
  });

  it("keeps pre-sleep notePendingWait support() I/O at zero during running turns across n, 2n, 4n threads", async () => {
    async function measureWaitRegistrationCost(threadCount: number): Promise<{ supportCalls: number; modelCalls: number }> {
      let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
      let supportCalls = 0;
      let modelCalls = 0;
      const savedRules = [] as const;
      const monitor = new ThreadAutoCompactionMonitor({
        onEvent: (cb) => {
          listener = cb;
          return () => { listener = undefined; };
        },
        resolveSavedRules: () => savedRules,
        resolveThreadModel: async () => {
          modelCalls += 1;
          return "gpt-6.2-sol";
        },
        activeTurnId: () => "turn-active",
        support: () => {
          supportCalls += 1;
          return { canSteer: true, canStart: "yes" };
        },
        steerCompact: async () => "steered",
        startCompact: async () => ({ status: "started", turnId: "compact-1" }),
        startContinuation: async () => undefined,
        publish: async () => undefined,
        log: { info: () => undefined, warn: () => undefined },
      });
      monitor.start();

      // Seed fill with model already included on tokenUsage (zero model resolution needed).
      for (let i = 0; i < threadCount; i += 1) {
        await listener?.({
          backend: "codex",
          notification: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: `t-${i}`,
              model: "gpt-6.2-sol",
              tokenUsage: { modelContextWindow: 1_000_000, last: { totalTokens: 195_000 } },
            },
          },
        } as AgentEvent);
      }
      await monitor.idle();

      supportCalls = 0;
      modelCalls = 0;
      for (let i = 0; i < threadCount; i += 1) {
        monitor.notePendingWait({ backend: "codex", threadId: `t-${i}` });
      }
      await monitor.idle();
      monitor.dispose();
      return { supportCalls, modelCalls };
    }

    const r50 = await measureWaitRegistrationCost(50);
    const r100 = await measureWaitRegistrationCost(100);
    const r200 = await measureWaitRegistrationCost(200);

    expect(r50).toEqual({ supportCalls: 0, modelCalls: 0 });
    expect(r100).toEqual({ supportCalls: 0, modelCalls: 0 });
    expect(r200).toEqual({ supportCalls: 0, modelCalls: 0 });
  });
});
