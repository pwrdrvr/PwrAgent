import { describe, expect, it, vi } from "vitest";
import { COMBINED_DELIVERY_MAX_MESSAGES } from "@pwragent/owner-core/thread-turn-queue";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { ThreadAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

const proactiveGemini = {
  provider: "acp:antigravity",
  model: "gemini-*",
  enabled: true,
  contextWindowTokens: 512_000,
  preSleepMinTokens: 150_000,
  idleBeforeCacheExpiry: true,
  idleMinTokens: 150_000,
};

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
      const savedRules = [{ provider: "codex", model: "gpt-6*", enabled: true, preSleepMinTokens: 150_000 }] as const;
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

  it("keeps idle notePendingWait support/model/tier I/O at zero for cold or post-compaction threads across n, 2n, 4n threads", async () => {
    const MINUTE = 60_000;
    async function measureIdleWaitCost(threadCount: number): Promise<{
      supportCalls: number;
      modelCalls: number;
      tierCalls: number;
      startCalls: number;
      activeTimers: number;
    }> {
      let now = 10_000;
      let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
      let supportCalls = 0;
      let modelCalls = 0;
      let tierCalls = 0;
      let startCalls = 0;
      const timers = new Map<number, () => void>();
      let nextTimerId = 1;
      const monitor = new ThreadAutoCompactionMonitor({
        onEvent: (cb) => {
          listener = cb;
          return () => { listener = undefined; };
        },
        // Return a fresh array clone on every call to ensure resolveRules avoids O(N) churn.
        resolveSavedRules: () => [proactiveGemini],
        resolveThreadModel: async () => {
          modelCalls += 1;
          return "gemini-4-neon-high";
        },
        resolvePromptCacheTier: async () => {
          tierCalls += 1;
          return "api" as const;
        },
        activeTurnId: () => undefined,
        support: () => {
          supportCalls += 1;
          return { canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
        },
        steerCompact: async () => "steered",
        startCompact: async () => {
          startCalls += 1;
          return { status: "started", turnId: `c-${startCalls}` };
        },
        startContinuation: async () => undefined,
        publish: async () => undefined,
        log: { info: () => undefined, warn: () => undefined },
        now: () => now,
        setTimer: (callback) => {
          const id = nextTimerId++;
          timers.set(id, callback);
          return id;
        },
        clearTimer: (timer) => {
          timers.delete(timer as number);
        },
      });
      monitor.start();

      // Seed `threadCount` threads with a completed turn above pre-sleep threshold.
      for (let i = 0; i < threadCount; i += 1) {
        await listener?.({
          backend: "acp:antigravity",
          notification: {
            method: "thread/contextWindow/updated",
            params: { threadId: `t-${i}`, usedTokens: 180_000, modelContextWindow: 1_048_576 },
          },
        } as AgentEvent);
        await listener?.({
          backend: "acp:antigravity",
          notification: {
            method: "turn/completed",
            params: { threadId: `t-${i}`, turnId: `u-${i}`, turn: { id: `u-${i}`, status: "completed", output: [] } },
          },
        } as AgentEvent);
      }
      await monitor.idle();
      // Strictly at most one idle timer per thread while warm.
      expect(timers.size).toBe(threadCount);

      // Jump 43 minutes into cold cache (without firing timers, e.g. laptop sleep).
      now += 43 * MINUTE;
      supportCalls = 0;
      modelCalls = 0;
      tierCalls = 0;
      startCalls = 0;
      for (let i = 0; i < threadCount; i += 1) {
        monitor.notePendingWait({ backend: "acp:antigravity", threadId: `t-${i}` });
      }
      await monitor.idle();
      // Second wave on the same threads must bail out immediately with zero lookups too.
      for (let i = 0; i < threadCount; i += 1) {
        monitor.notePendingWait({ backend: "acp:antigravity", threadId: `t-${i}` });
      }
      await monitor.idle();
      const activeTimers = timers.size;
      monitor.dispose();
      expect(timers.size).toBe(0);
      return { supportCalls, modelCalls, tierCalls, startCalls, activeTimers };
    }

    const r50 = await measureIdleWaitCost(50);
    const r100 = await measureIdleWaitCost(100);
    const r200 = await measureIdleWaitCost(200);

    // Zero support probes, zero compactions, zero leaked timers after cold expiry across n, 2n, 4n!
    expect(r50).toEqual({ supportCalls: 0, modelCalls: 0, tierCalls: 0, startCalls: 0, activeTimers: 0 });
    expect(r100).toEqual({ supportCalls: 0, modelCalls: 0, tierCalls: 0, startCalls: 0, activeTimers: 0 });
    expect(r200).toEqual({ supportCalls: 0, modelCalls: 0, tierCalls: 0, startCalls: 0, activeTimers: 0 });
  });

  it("keeps repeated notePendingWait calls during a single running turn O(1) in model/support/publish work", async () => {
    async function measureRepeatedWaits(waitCount: number): Promise<{
      modelCalls: number;
      supportCalls: number;
      publishCalls: number;
    }> {
      let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
      let modelCalls = 0;
      let supportCalls = 0;
      let publishCalls = 0;
      const monitor = new ThreadAutoCompactionMonitor({
        onEvent: (cb) => {
          listener = cb;
          return () => { listener = undefined; };
        },
        resolveSavedRules: () => [proactiveGemini],
        resolveThreadModel: async () => {
          modelCalls += 1;
          return "gemini-4-neon-high";
        },
        activeTurnId: () => "turn-1",
        support: () => {
          supportCalls += 1;
          return { canSteer: true, canStart: "yes", reportsFillOnNextTurn: true };
        },
        steerCompact: async () => "steered",
        startCompact: async () => ({ status: "started", turnId: "c-1" }),
        startContinuation: async () => undefined,
        publish: async () => { publishCalls += 1; },
        log: { info: () => undefined, warn: () => undefined },
      });
      monitor.start();
      await listener?.({
        backend: "acp:antigravity",
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: "coord", usedTokens: 180_000, modelContextWindow: 1_048_576 },
        },
      } as AgentEvent);
      await monitor.idle();

      modelCalls = 0;
      supportCalls = 0;
      publishCalls = 0;
      for (let i = 0; i < waitCount; i += 1) {
        monitor.notePendingWait({ backend: "acp:antigravity", threadId: "coord" });
      }
      await monitor.idle();
      monitor.dispose();
      return { modelCalls, supportCalls, publishCalls };
    }

    const r50 = await measureRepeatedWaits(50);
    const r100 = await measureRepeatedWaits(100);
    const r200 = await measureRepeatedWaits(200);
    expect(r50).toEqual({ modelCalls: 0, supportCalls: 0, publishCalls: 0 });
    expect(r100).toEqual({ modelCalls: 0, supportCalls: 0, publishCalls: 0 });
    expect(r200).toEqual({ modelCalls: 0, supportCalls: 0, publishCalls: 0 });
  });

  it("avoids redundant profile-wide store.active() scans during dependency creation across n, 2n, 4n unrelated waiting threads", async () => {
    async function measureCreateScans(unrelatedThreads: number): Promise<{ activeCalls: number; listCalls: number }> {
      const store = new MemoryThreadDependencyStore();
      const coordinator = new ThreadDependencyCoordinator({
        store,
        coalesceWindowMs: 15_000,
        now: () => 1_000,
        readThread: async ({ threadId }) => ({
          activeTurnId: `t-${threadId}`,
          turns: [{ id: `t-${threadId}`, status: "in_progress" }],
          prs: [],
        }),
        submit: async () => ({ status: "started", turnId: "wake-1" }),
        changed: async () => undefined,
      });

      for (let i = 0; i < unrelatedThreads; i += 1) {
        await coordinator.manage({
          action: "create",
          backend: "acp:antigravity",
          threadId: `unrelated-${i}`,
          continuation: `Wait ${i}`,
          conditions: [{ backend: "acp:antigravity", threadId: `worker-${i}`, when: "turn_completed" }],
        });
      }

      const activeSpy = vi.spyOn(store, "active");
      const listSpy = vi.spyOn(store, "list");
      await coordinator.manage({
        action: "create",
        backend: "acp:antigravity",
        threadId: "target-thread",
        continuation: "Target wait",
        conditions: [{ backend: "acp:antigravity", threadId: "target-worker", when: "turn_completed" }],
      });
      const result = { activeCalls: activeSpy.mock.calls.length, listCalls: listSpy.mock.calls.length };
      coordinator.dispose();
      return result;
    }

    const r50 = await measureCreateScans(50);
    const r100 = await measureCreateScans(100);
    const r200 = await measureCreateScans(200);

    // Pre-fix createLocked called store.active() a second time outside registerReplacing just
    // to find the target thread's own superseded waits (activeCalls === 2). Using store.list()
    // removes that redundant profile-wide scan (activeCalls === 1, solely inside
    // registerReplacing for global cap/cycle validation) and keeps list calls O(1) across n, 2n, 4n.
    expect(r50.activeCalls).toBe(1);
    expect(r100.activeCalls).toBe(1);
    expect(r200.activeCalls).toBe(1);
    expect(r100.listCalls).toBe(r50.listCalls);
    expect(r200.listCalls).toBe(r50.listCalls);
  });

  it("keeps non-Claude prompt-cache tier lookups and own-compaction-turn support() probes at zero across n, 2n, 4n", async () => {
    async function measureNonClaudeAndCompactionTurnIo(count: number): Promise<{
      tierCalls: number;
      compactionTurnSupportCalls: number;
    }> {
      let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
      let activeTurnId: string | undefined;
      let tierCalls = 0;
      let supportCalls = 0;
      const monitor = new ThreadAutoCompactionMonitor({
        onEvent: (cb) => {
          listener = cb;
          return () => { listener = undefined; };
        },
        resolveSavedRules: () => [proactiveGemini],
        resolveThreadModel: async () => "gemini-4-neon-high",
        resolvePromptCacheTier: async () => {
          tierCalls += 1;
          return "api" as const;
        },
        activeTurnId: () => activeTurnId,
        support: () => {
          supportCalls += 1;
          return { canSteer: false, canStart: "yes", reportsFillOnNextTurn: true };
        },
        steerCompact: async () => "steered",
        startCompact: async () => {
          activeTurnId = "compact-1";
          return { status: "started", turnId: "compact-1" };
        },
        startContinuation: async () => undefined,
        publish: async () => undefined,
        log: { info: () => undefined, warn: () => undefined },
      });
      monitor.start();

      // 1) Non-Claude fills + turn completions across `count` threads must never call resolvePromptCacheTier.
      for (let i = 0; i < count; i += 1) {
        await listener?.({
          backend: "acp:antigravity",
          notification: {
            method: "thread/contextWindow/updated",
            params: { threadId: `t-${i}`, usedTokens: 180_000, modelContextWindow: 1_048_576 },
          },
        } as AgentEvent);
        await listener?.({
          backend: "acp:antigravity",
          notification: {
            method: "turn/completed",
            params: { threadId: `t-${i}`, turnId: `u-${i}`, turn: { id: `u-${i}`, status: "completed", output: [] } },
          },
        } as AgentEvent);
      }
      await monitor.idle();

      // 2) After our own compaction turn settles via thread/compacted while still running,
      // `count` trailing high fills must never call support() or start a second compaction.
      await listener?.({
        backend: "acp:antigravity",
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: "compacting-thread", usedTokens: 420_000, modelContextWindow: 1_048_576 },
        },
      } as AgentEvent);
      await monitor.idle();
      await listener?.({
        backend: "acp:antigravity",
        notification: { method: "thread/compacted", params: { threadId: "compacting-thread" } },
      } as AgentEvent);
      await monitor.idle();

      const beforeCompactionFillsSupport = supportCalls;
      for (let i = 0; i < count; i += 1) {
        await listener?.({
          backend: "acp:antigravity",
          notification: {
            method: "thread/contextWindow/updated",
            params: { threadId: "compacting-thread", usedTokens: 420_000 + i, modelContextWindow: 1_048_576 },
          },
        } as AgentEvent);
      }
      await monitor.idle();
      const compactionTurnSupportCalls = supportCalls - beforeCompactionFillsSupport;
      monitor.dispose();
      return { tierCalls, compactionTurnSupportCalls };
    }

    const r10 = await measureNonClaudeAndCompactionTurnIo(10);
    const r20 = await measureNonClaudeAndCompactionTurnIo(20);
    const r40 = await measureNonClaudeAndCompactionTurnIo(40);
    expect(r10).toEqual({ tierCalls: 0, compactionTurnSupportCalls: 0 });
    expect(r20).toEqual({ tierCalls: 0, compactionTurnSupportCalls: 0 });
    expect(r40).toEqual({ tierCalls: 0, compactionTurnSupportCalls: 0 });
  });
});
