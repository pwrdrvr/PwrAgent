import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { COMBINED_DELIVERY_MAX_MESSAGES, COMBINED_DELIVERY_MAX_TEXT_CHARS } from "@pwragent/owner-core/thread-turn-queue";
import type {
  AppServerThreadMessageOrigin,
  MessagingCausalSourceRef,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  MAX_DEPENDENCY_COALESCE_WINDOW_MS,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import { summarizeThreadDependencyPrompt } from "@pwragent/shared/contracts/thread-system-messages";
import {
  buildCoalescedDependencyPrompt,
  buildCoalescedMessageOrigin,
  COALESCING_ADMISSION,
  extractDeliveryDependencyIds,
  resolveDependencyCoalesceDelayMs,
  selectCoalescedDeliveryBatch,
} from "../app-server/thread-dependency-coalescing";
import {
  buildDependencyPrompt,
  ThreadDependencyCoordinator,
} from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

const PARENT = { backend: "acp:antigravity" as const, threadId: "coordinator-1" };

function sampleDependency(id: string, overrides: Partial<ThreadDependency> = {}): ThreadDependency {
  const condition = {
    backend: "acp:antigravity" as const,
    threadId: `worker-${id}`,
    when: "turn_completed" as const,
    turnId: `turn-${id}`,
    title: `Worker ${id}`,
  };
  return {
    id,
    backend: PARENT.backend,
    threadId: PARENT.threadId,
    conditions: [condition],
    mode: "all",
    onFailure: "notify",
    continuation: `Process result from ${id}.`,
    status: "ready",
    outcome: "success",
    evidence: [{
      condition,
      state: "satisfied",
      reason: `Turn turn-${id} completed`,
      observedAt: 1_000,
    }],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("dependency wakeup coalescing properties", () => {
  it("flushes immediately when no sibling waits remain or any ready wait sets coalesceWindowMs=0, and bounds delay to a fixed non-sliding deadline", () => {
    fc.assert(fc.property(
      fc.array(
        fc.record({
          coalesceWindowMs: fc.option(fc.integer({ min: 0, max: MAX_DEPENDENCY_COALESCE_WINDOW_MS * 2 }), { nil: undefined }),
        }),
        { minLength: 1, maxLength: 8, size: "max" },
      ),
      fc.integer({ min: 0, max: 10 }),
      fc.integer({ min: 0, max: MAX_DEPENDENCY_COALESCE_WINDOW_MS * 2 }),
      fc.integer({ min: 0, max: 1_000_000 }),
      fc.integer({ min: 0, max: MAX_DEPENDENCY_COALESCE_WINDOW_MS * 2 }),
      (readyWaits, waitingSiblingsCount, defaultWindowMs, firstReadyAt, elapsed) => {
        const now = firstReadyAt + elapsed;
        const delay = resolveDependencyCoalesceDelayMs({
          readyWaits,
          waitingSiblingsCount,
          defaultWindowMs,
          firstReadyAt,
          now,
        });
        expect(delay).toBeGreaterThanOrEqual(0);
        expect(delay).toBeLessThanOrEqual(MAX_DEPENDENCY_COALESCE_WINDOW_MS);
        if (waitingSiblingsCount === 0 || readyWaits.some((wait) => wait.coalesceWindowMs === 0)) {
          expect(delay).toBe(0);
          return;
        }
        const positives = readyWaits
          .map((wait) => wait.coalesceWindowMs)
          .filter((value): value is number => typeof value === "number" && value > 0);
        const expectedWindow = Math.min(
          positives.length ? Math.min(...positives) : defaultWindowMs,
          MAX_DEPENDENCY_COALESCE_WINDOW_MS,
        );
        if (expectedWindow <= 0 || elapsed >= expectedWindow) {
          expect(delay).toBe(0);
        } else {
          expect(delay).toBe(expectedWindow - elapsed);
        }
      },
    ));
  });

  it("batches ready waits deterministically within message and character caps without ever starving the oldest wait", () => {
    fc.assert(fc.property(
      fc.array(
        fc.record({
          id: fc.uuid(),
          createdAt: fc.integer({ min: 1, max: 100 }),
          size: fc.integer({ min: 100, max: 12_000 }),
        }),
        { minLength: 1, maxLength: 30, size: "max" },
      ),
      (entries) => {
        const waits = entries.map((entry) => sampleDependency(entry.id, { createdAt: entry.createdAt }));
        const sizes = new Map(entries.map((entry) => [entry.id, entry.size]));
        const batch = selectCoalescedDeliveryBatch(waits, (item) => sizes.get(item.id) ?? 0);
        expect(batch.length).toBeGreaterThanOrEqual(1);
        expect(batch.length).toBeLessThanOrEqual(COMBINED_DELIVERY_MAX_MESSAGES);
        if (batch.length > 1) {
          const totalChars = batch.reduce((sum, item) => sum + (sizes.get(item.id) ?? 0), 0);
          expect(totalChars).toBeLessThanOrEqual(COMBINED_DELIVERY_MAX_TEXT_CHARS);
        }
        for (let i = 1; i < batch.length; i += 1) {
          const prev = batch[i - 1]!;
          const curr = batch[i]!;
          expect(prev.createdAt < curr.createdAt || (prev.createdAt === curr.createdAt && prev.id.localeCompare(curr.id) <= 0)).toBe(true);
        }
      },
    ));
  });

  it("narrows causal messaging provenance across coalesced claims and preserves every dependency id for receipts and transcript summary", () => {
    const contactArb: fc.Arbitrary<MessagingCausalSourceRef> = fc.record({
      ownerId: fc.constantFrom("profile-1", "profile-2"),
      requestId: fc.uuid(),
      surfaceSelector: fc.constantFrom("telegram:alice", "slack:bob"),
    });
    const provArb = fc.oneof(
      fc.constant({}),
      contactArb.map((causalMessagingSource) => ({ causalMessagingSource })),
      fc.constant({ causalMessagingAmbiguous: true as const }),
    );
    fc.assert(fc.property(
      fc.array(
        fc.record({
          prov: provArb,
          outcome: fc.constantFrom<"success" | "failure">("success", "failure"),
        }),
        { minLength: 2, maxLength: 5, size: "max" },
      ),
      (specs) => {
        const claims = specs.map((spec, index) =>
          sampleDependency(`dep-${index}`, { ...spec.prov, outcome: spec.outcome }));
        const prompt = buildCoalescedDependencyPrompt(claims, buildDependencyPrompt);
        const origin = buildCoalescedMessageOrigin(claims);
        const ids = extractDeliveryDependencyIds(origin);
        expect(ids).toEqual(claims.map((claim) => claim.id));
        for (const claim of claims) {
          expect(prompt).toContain(claim.id);
          expect(prompt).toContain(claim.continuation!);
        }
        const summary = summarizeThreadDependencyPrompt(prompt);
        const failedCount = claims.filter((claim) => claim.outcome === "failure").length;
        expect(summary).toEqual(expect.objectContaining({
          outcome: failedCount > 0 ? "failure" : "success",
          summary: failedCount > 0
            ? `${claims.length} dependencies ready (${failedCount} failed)`
            : `${claims.length} dependencies ready together`,
        }));
        const sources = specs.flatMap((spec) =>
          "causalMessagingSource" in spec.prov && spec.prov.causalMessagingSource ? [spec.prov.causalMessagingSource] : []);
        const allLocal = specs.every((spec) => !("causalMessagingSource" in spec.prov) && !("causalMessagingAmbiguous" in spec.prov));
        const contacts = new Set(sources.map((source) => JSON.stringify([source.ownerId, source.surfaceSelector])));
        if (allLocal) {
          expect(origin.causalMessagingSource).toBeUndefined();
          expect(origin.causalMessagingAmbiguous ?? false).toBe(false);
        } else if (sources.length === specs.length && contacts.size === 1) {
          expect(origin.causalMessagingAmbiguous ?? false).toBe(false);
          expect(sources).toContainEqual(origin.causalMessagingSource);
        } else {
          expect(origin.causalMessagingSource).toBeUndefined();
          expect(origin.causalMessagingAmbiguous).toBe(true);
        }
      },
    ));
  });
});

describe("ThreadDependencyCoordinator delivery coalescing", () => {
  it("coalesces multiple waits that become ready in the same pass into a single combined wake turn", async () => {
    const store = new MemoryThreadDependencyStore();
    const sharedPr = {
      provider: "github.com" as const,
      org: "pwrdrvr",
      repo: "PwrAgent",
      number: 42,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/42",
      lifecycleState: "open" as "open" | "merged",
      state: "pending" as "pending" | "merged",
      checkState: "pending" as const,
      headSha: "a".repeat(40),
    };
    const prSnapshot = { pr: { ...sharedPr }, fetchedAt: 1_000 };
    const submit = vi.fn(async (_request: {
      input: { type: "text"; text: string }[];
      messageOrigin: AppServerThreadMessageOrigin;
    }) => ({ status: "started" as const, turnId: "wake-turn-1" }));
    const coordinator = new ThreadDependencyCoordinator({
      store,
      coalesceDeliveries: true,
      now: () => 1_000,
      readThread: async ({ threadId }) =>
        threadId === "worker-pr" ? { turns: [], prs: [prSnapshot] } : { turns: [], prs: [] },
      submit,
      changed: async () => undefined,
    });

    for (let i = 1; i <= 3; i += 1) {
      await coordinator.manage({
        action: "create",
        ...PARENT,
        continuation: `Follow-up plan #${i}`,
        conditions: [{
          backend: PARENT.backend,
          threadId: "worker-pr",
          when: "pr_merged",
          prUrl: sharedPr.url,
          title: `PR 42 wait ${i}`,
        }],
      });
    }
    expect(submit).not.toHaveBeenCalled();

    // Merging the PR satisfies all three waits in one event pass.
    prSnapshot.pr = { ...sharedPr, lifecycleState: "merged", state: "merged" };
    await coordinator.handlePrEvent(sharedPr.url);

    // Pre-fix code called submit() 3 separate times; coalesced delivery makes 1 call.
    expect(submit).toHaveBeenCalledTimes(1);
    const call = submit.mock.calls[0]![0];
    expect(call.input).toHaveLength(1);
    for (let i = 1; i <= 3; i += 1) {
      expect(call.input[0]!.text).toContain(`Follow-up plan #${i}`);
    }
    const ids = extractDeliveryDependencyIds(call.messageOrigin);
    expect(ids).toHaveLength(3);
    expect([...store.rows.values()].map((row) => [row.status, row.turnId])).toEqual([
      ["delivered", "wake-turn-1"],
      ["delivered", "wake-turn-1"],
      ["delivered", "wake-turn-1"],
    ]);
  });

  it("debounces staggered completions within coalesceWindowMs while sibling waits remain, and flushes early once all siblings complete", async () => {
    let now = 10_000;
    const timers = new Map<number, { fireAt: number; callback: () => void }>();
    let nextTimer = 1;
    const workerTurns: Record<string, "in_progress" | "completed"> = {
      w1: "in_progress",
      w2: "in_progress",
      w3: "in_progress",
    };
    const store = new MemoryThreadDependencyStore();
    const submit = vi.fn(async (_request: {
      input: { type: "text"; text: string }[];
      messageOrigin: AppServerThreadMessageOrigin;
    }) => ({ status: "started" as const, turnId: `wake-${submit.mock.calls.length}` }));
    const coordinator = new ThreadDependencyCoordinator({
      store,
      coalesceWindowMs: 15_000,
      now: () => now,
      setTimer: (callback, ms) => {
        const id = nextTimer++;
        timers.set(id, { fireAt: now + ms, callback });
        return id;
      },
      clearTimer: (timer) => {
        timers.delete(timer as number);
      },
      readThread: async ({ threadId }) => ({
        activeTurnId: workerTurns[threadId] === "in_progress" ? `t-${threadId}` : undefined,
        turns: workerTurns[threadId] ? [{ id: `t-${threadId}`, status: workerTurns[threadId]! }] : [],
        prs: [],
      }),
      submit,
      changed: async () => undefined,
    });

    for (const worker of ["w1", "w2", "w3"]) {
      await coordinator.manage({
        action: "create",
        ...PARENT,
        continuation: `Inspect ${worker}`,
        conditions: [{ backend: PARENT.backend, threadId: worker, when: "turn_completed", title: worker }],
      });
    }

    // t=10_000: w1 completes while w2 and w3 are still waiting -> buffered in coalescing window.
    workerTurns.w1 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w1" }, { id: "t-w1", status: "completed" });
    expect(submit).not.toHaveBeenCalled();
    expect(timers.size).toBe(1);
    const listed = await coordinator.manage({ action: "list", ...PARENT });
    expect(listed.dependencies.find((dep) => dep.continuation === "Inspect w1")?.admission).toBe(COALESCING_ADMISSION);

    // t=16_000 (+6s): w2 completes while w3 is still waiting -> joins w1 under the same fixed deadline (t=25_000).
    now = 16_000;
    workerTurns.w2 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w2" }, { id: "t-w2", status: "completed" });
    expect(submit).not.toHaveBeenCalled();
    expect([...timers.values()][0]!.fireAt).toBe(25_000);

    // t=25_000: timer fires -> w1 and w2 flush together in ONE turn while w3 stays waiting.
    now = 25_000;
    const [[timerId, pending]] = [...timers.entries()];
    timers.delete(timerId);
    pending.callback();
    await coordinator["work"];
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0].input[0]!.text).toContain("Inspect w1");
    expect(submit.mock.calls[0]![0].input[0]!.text).toContain("Inspect w2");
    expect(submit.mock.calls[0]![0].input[0]!.text).not.toContain("Inspect w3");

    // t=30_000: w3 completes -> no other waiting siblings remain -> flushes immediately with 0 timers!
    now = 30_000;
    workerTurns.w3 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w3" }, { id: "t-w3", status: "completed" });
    expect(timers.size).toBe(0);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]![0].input[0]!.text).toContain("Inspect w3");
    coordinator.dispose();
  });

  it("flushes immediately when coalesceWindowMs=0 is set on a wait or when the last waiting sibling is cancelled", async () => {
    let now = 1_000;
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const workerTurns: Record<string, "in_progress" | "completed"> = {
      w1: "in_progress",
      w2: "in_progress",
      w3: "in_progress",
    };
    const store = new MemoryThreadDependencyStore();
    const submit = vi.fn(async () => ({ status: "started" as const, turnId: "wake-1" }));
    const coordinator = new ThreadDependencyCoordinator({
      store,
      coalesceWindowMs: 20_000,
      now: () => now,
      setTimer: (callback) => {
        const id = nextTimer++;
        timers.set(id, callback);
        return id;
      },
      clearTimer: (timer) => {
        timers.delete(timer as number);
      },
      readThread: async ({ threadId }) => ({
        activeTurnId: workerTurns[threadId] === "in_progress" ? `t-${threadId}` : undefined,
        turns: workerTurns[threadId] ? [{ id: `t-${threadId}`, status: workerTurns[threadId]! }] : [],
        prs: [],
      }),
      submit,
      changed: async () => undefined,
    });

    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Normal w1",
      conditions: [{ backend: PARENT.backend, threadId: "w1", when: "turn_completed" }],
    });
    const w2Res = await coordinator.manage({
      action: "create", ...PARENT, continuation: "Sibling w2",
      conditions: [{ backend: PARENT.backend, threadId: "w2", when: "turn_completed" }],
    });
    const w2Id = w2Res.dependencies.find((dep) => dep.continuation === "Sibling w2")!.id;

    // w1 finishes while w2 waits -> coalescing timer armed.
    workerTurns.w1 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w1" }, { id: "t-w1", status: "completed" });
    expect(submit).not.toHaveBeenCalled();
    expect(timers.size).toBe(1);

    // Cancelling the only waiting sibling (w2) flushes w1 immediately.
    await coordinator.manage({ action: "cancel", ...PARENT, dependencyId: w2Id });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(0);

    // Urgent wait with coalesceWindowMs=0 flushes immediately even while another sibling waits.
    workerTurns.w1 = "in_progress";
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Slow sibling",
      conditions: [{ backend: PARENT.backend, threadId: "w1", when: "turn_completed", turnId: "t-w1" }],
    });
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Urgent w3", coalesceWindowMs: 0,
      conditions: [{ backend: PARENT.backend, threadId: "w3", when: "turn_completed" }],
    });
    now += 1_000;
    workerTurns.w3 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w3" }, { id: "t-w3", status: "completed" });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(timers.size).toBe(0);
    coordinator.dispose();
  });

  it("fires onAgentWaitRegistered only for waiting agent barriers, never for operator cards or already-met waits", async () => {
    const store = new MemoryThreadDependencyStore();
    const onAgentWaitRegistered = vi.fn();
    const workerStatus: Record<string, "in_progress" | "completed"> = {
      running: "in_progress",
      done: "completed",
    };
    const coordinator = new ThreadDependencyCoordinator({
      store,
      onAgentWaitRegistered,
      operatorTodos: {
        prepare: async () => ({}),
        raise: (card) => ({
          id: `todo-${card.dependencyId}`,
          key: card.key,
          title: card.title,
          status: "open",
          createdAt: 1_000,
          updatedAt: 1_000,
        }) as never,
        publish: () => undefined,
      },
      readThread: async ({ threadId }) => ({
        activeTurnId: workerStatus[threadId] === "in_progress" ? `t-${threadId}` : undefined,
        turns: workerStatus[threadId] ? [{ id: `t-${threadId}`, status: workerStatus[threadId]! }] : [],
        prs: [],
      }),
      submit: async () => ({ status: "started", turnId: "wake-1" }),
      changed: async () => undefined,
    });

    // Waiting agent barrier -> fires hook.
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Wait for running worker",
      conditions: [{ backend: PARENT.backend, threadId: "running", when: "turn_completed" }],
    });
    expect(onAgentWaitRegistered).toHaveBeenCalledTimes(1);
    expect(onAgentWaitRegistered).toHaveBeenLastCalledWith(PARENT);

    // Operator reminder -> does not fire hook.
    await coordinator.manage({
      action: "create", ...PARENT, deliver: "operator", continuation: "Remind human",
      conditions: [{ backend: PARENT.backend, threadId: "running", when: "turn_completed" }],
    });
    expect(onAgentWaitRegistered).toHaveBeenCalledTimes(1);

    // Already-satisfied wait -> delivers immediately, does not fire hook.
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Already done",
      conditions: [{ backend: PARENT.backend, threadId: "done", when: "turn_completed" }],
    });
    expect(onAgentWaitRegistered).toHaveBeenCalledTimes(1);

    // Automatic background wait (e.g. post-merge build watch) -> does not fire pre-sleep hook.
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Auto watch",
      conditions: [{ backend: PARENT.backend, threadId: "running", when: "turn_completed" }],
      wakeOn: "failure",
    }, undefined, "operator", { automatic: true });
    expect(onAgentWaitRegistered).toHaveBeenCalledTimes(1);
  });

  it("never sweeps an unadmitted ready wait into a coalesced delivery batch", async () => {
    const store = new MemoryThreadDependencyStore();
    const sharedPr = {
      provider: "github.com" as const,
      org: "pwrdrvr",
      repo: "PwrAgent",
      number: 99,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/99",
      lifecycleState: "open" as const,
      state: "pending" as "pending" | "passing",
      checkState: "pending" as "pending" | "passing",
      headSha: "b".repeat(40),
    };
    let prFetchedAt = 1_000;
    const prSnapshot = { pr: { ...sharedPr }, fetchedAt: prFetchedAt };
    const workerTurns: Record<string, "in_progress" | "completed"> = {
      w1: "in_progress",
    };
    const submit = vi.fn(async (_request: {
      input: { type: "text"; text: string }[];
      messageOrigin: AppServerThreadMessageOrigin;
    }) => ({ status: "started" as const, turnId: "wake-1" }));
    const coordinator = new ThreadDependencyCoordinator({
      store,
      coalesceWindowMs: 15_000,
      now: () => 5_000,
      readThread: async ({ threadId }) =>
        threadId === "worker-pr"
          ? { turns: [], prs: [{ pr: prSnapshot.pr, fetchedAt: prFetchedAt }] }
          : {
              activeTurnId: workerTurns[threadId] === "in_progress" ? `t-${threadId}` : undefined,
              turns: workerTurns[threadId] ? [{ id: `t-${threadId}`, status: workerTurns[threadId]! }] : [],
              prs: [],
            },
      submit,
      changed: async () => undefined,
    });

    // Seed an already-ready CI wait whose PR snapshot is stale (older than its registration updatedAt=5_000)
    // alongside an admissible worker wait for the same coordinator.
    const staleCi = sampleDependency("dep-stale-ci", {
      conditions: [{
        backend: PARENT.backend,
        threadId: "worker-pr",
        when: "ci_passed",
        prUrl: sharedPr.url,
        title: "Stale PR 99",
      }],
      continuation: "Should stay held until fresh CI snapshot arrives",
      status: "ready",
      outcome: "success",
      createdAt: 4_000,
      updatedAt: 5_000,
      evidence: [{
        condition: {
          backend: PARENT.backend,
          threadId: "worker-pr",
          when: "ci_passed",
          prUrl: sharedPr.url,
          title: "Stale PR 99",
        },
        state: "satisfied",
        reason: "Passing checks",
        observedAt: 1_000,
      }],
    });
    store.rows.set(staleCi.id, staleCi);
    prSnapshot.pr = { ...sharedPr, state: "passing", checkState: "passing" };
    prFetchedAt = 1_000;

    await coordinator.manage({
      action: "create",
      ...PARENT,
      continuation: "Admissible worker completion",
      conditions: [{ backend: PARENT.backend, threadId: "w1", when: "turn_completed", title: "w1" }],
    });

    workerTurns.w1 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w1" }, { id: "t-w1", status: "completed" });

    expect(submit).toHaveBeenCalledTimes(1);
    const call = submit.mock.calls[0]![0];
    expect(call.input[0]!.text).toContain("Admissible worker completion");
    expect(call.input[0]!.text).not.toContain("Should stay held until fresh CI snapshot arrives");
    expect(store.rows.get("dep-stale-ci")?.status).toBe("ready");
    coordinator.dispose();
  });

  it("ignores numbered [failed] lines inside free-form continuations when summarizing coalesced prompts", () => {
    const claims = [
      sampleDependency("dep-ok-1", {
        outcome: "success",
        continuation: "Checklist:\n\n1. [failed] check old retry note\n2. [failed] ignore me too",
      }),
      sampleDependency("dep-ok-2", {
        outcome: "success",
        continuation: "Ship the release.",
      }),
    ];
    const prompt = buildCoalescedDependencyPrompt(claims, buildDependencyPrompt);
    expect(summarizeThreadDependencyPrompt(prompt)).toEqual(expect.objectContaining({
      outcome: "success",
      summary: "2 dependencies ready together",
    }));
  });

  it("re-evaluates buffered CI waits on early flush, isolates multiple held CI waits in one pass, and avoids latching busyConsumers on PR watch blocks", async () => {
    let now = 10_000;
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const pr1Url = "https://github.com/pwrdrvr/PwrAgent/pull/601";
    const pr2Url = "https://github.com/pwrdrvr/PwrAgent/pull/602";
    const pr3Url = "https://github.com/pwrdrvr/PwrAgent/pull/603";
    const prState: Record<string, { passing: boolean; fetchedAt: number }> = {
      [pr1Url]: { passing: true, fetchedAt: 10_000 },
      [pr2Url]: { passing: true, fetchedAt: 100_000 },
      [pr3Url]: { passing: true, fetchedAt: 100_000 },
    };
    const workerTurns: Record<string, "in_progress" | "completed"> = {
      w1: "in_progress",
      w2: "in_progress",
    };
    const refreshPrStatus = vi.fn(async () => []);
    let prWatchesAllowed = true;
    let holdPr2AndPr3InCanAdmit = false;
    let insideSubmit = false;
    const store = new MemoryThreadDependencyStore();
    const submit = vi.fn(async (request: {
      input: { type: "text"; text: string }[];
      messageOrigin: AppServerThreadMessageOrigin;
      canAdmit?: () => Promise<boolean>;
    }) => {
      if (request.canAdmit) {
        insideSubmit = true;
        try {
          const ok = await request.canAdmit();
          if (!ok) return { status: "busy" as const };
        } finally {
          insideSubmit = false;
        }
      }
      return { status: "started" as const, turnId: `wake-${submit.mock.calls.length}` };
    });
    const coordinator = new ThreadDependencyCoordinator({
      store,
      coalesceWindowMs: 120_000,
      now: () => now,
      setTimer: (callback) => {
        const id = nextTimer++;
        timers.set(id, callback);
        return id;
      },
      clearTimer: (timer) => {
        timers.delete(timer as number);
      },
      canDispatch: (dep) => prWatchesAllowed || !dep.conditions.some((c) => c.when === "ci_passed"),
      describeDispatchBlock: () => "PR watches are off.",
      stackHold: async (dep) => (
        insideSubmit && holdPr2AndPr3InCanAdmit && dep.conditions.some((c) => c.prUrl === pr2Url || c.prUrl === pr3Url)
          ? `Stack hold on ${dep.id}`
          : undefined
      ),
      refreshPrStatus,
      readThread: async ({ threadId }) => {
        const prByOwner: Record<string, { number: number; url: string; sha: string }> = {
          "pr-owner-1": { number: 601, url: pr1Url, sha: "1".repeat(40) },
          "pr-owner-2": { number: 602, url: pr2Url, sha: "2".repeat(40) },
          "pr-owner-3": { number: 603, url: pr3Url, sha: "3".repeat(40) },
        };
        const owned = prByOwner[threadId];
        if (owned) {
          const s = prState[owned.url]!;
          return {
            turns: [],
            prs: [{
              pr: {
                provider: "github.com", org: "pwrdrvr", repo: "PwrAgent", number: owned.number, url: owned.url,
                lifecycleState: "open", state: s.passing ? "passing" : "pending", checkState: s.passing ? "passing" : "pending",
                headSha: owned.sha,
              },
              fetchedAt: s.fetchedAt,
            }],
          };
        }
        return {
          activeTurnId: workerTurns[threadId] === "in_progress" ? `t-${threadId}` : undefined,
          turns: workerTurns[threadId] ? [{ id: `t-${threadId}`, status: workerTurns[threadId]! }] : [],
          prs: [],
        };
      },
      submit,
      changed: async () => undefined,
    });

    // Register 2 waiting worker barriers first so CI waits enter the coalescing buffer.
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Worker 1",
      conditions: [{ backend: PARENT.backend, threadId: "w1", when: "turn_completed" }],
    });
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Worker 2",
      conditions: [{ backend: PARENT.backend, threadId: "w2", when: "turn_completed" }],
    });
    // Register CI 1 (fresh & unheld at t=10_000 -> buffered while w1, w2 wait).
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "CI 1",
      conditions: [{ backend: PARENT.backend, threadId: "pr-owner-1", when: "ci_passed", prUrl: pr1Url }],
    });
    expect(submit).not.toHaveBeenCalled();

    // Advance 90s so CI 1's snapshot (fetchedAt=10_000) is stale (> 60s), while CI 2 & CI 3 are fresh at t=100_000.
    now = 100_000;
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "CI 2",
      conditions: [{ backend: PARENT.backend, threadId: "pr-owner-2", when: "ci_passed", prUrl: pr2Url }],
    });
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "CI 3",
      conditions: [{ backend: PARENT.backend, threadId: "pr-owner-3", when: "ci_passed", prUrl: pr3Url }],
    });

    // Stack holds land on BOTH CI 2 and CI 3 right at canAdmit when w1 & w2 trigger an early flush.
    holdPr2AndPr3InCanAdmit = true;
    workerTurns.w1 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w1" }, { id: "t-w1", status: "completed" });
    workerTurns.w2 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w2" }, { id: "t-w2", status: "completed" });

    // 1) Early flush re-evaluated stale CI 1 and requested an on-demand PR refresh.
    expect(refreshPrStatus).toHaveBeenCalled();
    // 2) BOTH CI 2 and CI 3 were isolated in ONE single restore/retry pass (total submits = 2, not 3!).
    expect(submit).toHaveBeenCalledTimes(2);
    const deliveredPrompt = submit.mock.calls[1]![0].input[0]!.text;
    expect(deliveredPrompt).toContain("Worker 1");
    expect(deliveredPrompt).toContain("Worker 2");
    expect(deliveredPrompt).not.toContain("CI 1");
    expect(deliveredPrompt).not.toContain("CI 2");
    expect(deliveredPrompt).not.toContain("CI 3");

    // 3) Mixed batch with PR watches turned off inside canAdmit isolates CI without latching busyConsumers.
    holdPr2AndPr3InCanAdmit = false;
    prWatchesAllowed = true;
    workerTurns.w3 = "in_progress";
    await coordinator.manage({
      action: "create", ...PARENT, continuation: "Worker 3",
      conditions: [{ backend: PARENT.backend, threadId: "w3", when: "turn_completed" }],
    });
    // Re-admit CI 2 as fresh, then toggle prWatchesAllowed=false right inside submit's canAdmit check.
    await coordinator.handlePrEvent(pr2Url);
    prWatchesAllowed = false;
    workerTurns.w3 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w3" }, { id: "t-w3", status: "completed" });
    expect(submit.mock.calls.at(-1)![0].input[0]!.text).toContain("Worker 3");

    coordinator.dispose();
  });

  it("re-coalesces unheld siblings into a single turn on handleDeliveryRecheck and cleans readyEndedCi on settlement", async () => {
    const store = new MemoryThreadDependencyStore();
    const workerTurns: Record<string, "in_progress" | "completed"> = {
      w1: "in_progress",
      w2: "in_progress",
    };
    let queueSubmissions = true;
    const submit = vi.fn(async (_request: {
      input: { type: "text"; text: string }[];
      messageOrigin: AppServerThreadMessageOrigin;
    }) => (queueSubmissions
      ? { status: "queued" as const }
      : { status: "started" as const, turnId: `wake-${submit.mock.calls.length}` }));
    const coordinator = new ThreadDependencyCoordinator({
      store,
      coalesceWindowMs: 15_000,
      now: () => 1_000,
      readThread: async ({ threadId }) => ({
        activeTurnId: workerTurns[threadId] === "in_progress" ? `t-${threadId}` : undefined,
        turns: workerTurns[threadId] ? [{ id: `t-${threadId}`, status: workerTurns[threadId]! }] : [],
        prs: [],
      }),
      submit,
      changed: async () => undefined,
    });

    const w1Res = await coordinator.manage({
      action: "create", ...PARENT, continuation: "Sibling A",
      conditions: [{ backend: PARENT.backend, threadId: "w1", when: "turn_completed" }],
    });
    const w2Res = await coordinator.manage({
      action: "create", ...PARENT, continuation: "Sibling B",
      conditions: [{ backend: PARENT.backend, threadId: "w2", when: "turn_completed" }],
    });
    const w1Id = w1Res.dependencies.find((d) => d.continuation === "Sibling A")!.id;
    const w2Id = w2Res.dependencies.find((d) => d.continuation === "Sibling B")!.id;

    // Both finish and get queued together as one coalesced batch.
    workerTurns.w1 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w1" }, { id: "t-w1", status: "completed" });
    workerTurns.w2 = "completed";
    await coordinator.handleThreadEvent({ backend: PARENT.backend, threadId: "w2" }, { id: "t-w2", status: "completed" });
    expect(submit).toHaveBeenCalledTimes(1);

    // Seed readyEndedCi to verify handleDeliveryProgress cleanup on settlement.
    const w1DeliveryKey = JSON.stringify([PARENT.backend, PARENT.threadId, w1Id]);
    coordinator["readyEndedCi"].set(w1DeliveryKey, new Map());

    // Queue withdraws the batch for recheck; both unheld siblings must re-coalesce into ONE submit call (not 2!).
    queueSubmissions = false;
    await coordinator.handleDeliveryRecheck(PARENT, [w1Id, w2Id]);
    expect(submit).toHaveBeenCalledTimes(2);
    const recheckedPrompt = submit.mock.calls[1]![0].input[0]!.text;
    expect(recheckedPrompt).toContain("Sibling A");
    expect(recheckedPrompt).toContain("Sibling B");
    expect(coordinator["readyEndedCi"].has(w1DeliveryKey)).toBe(false);

    // Also verify handleDeliveryProgress("started") cleans readyEndedCi for queued deliveries.
    queueSubmissions = true;
    workerTurns.w3 = "completed";
    const w3Res = await coordinator.manage({
      action: "create", ...PARENT, continuation: "Queued C",
      conditions: [{ backend: PARENT.backend, threadId: "w3", when: "turn_completed" }],
    });
    const w3Id = w3Res.dependencies.find((d) => d.continuation === "Queued C")!.id;
    const w3DeliveryKey = JSON.stringify([PARENT.backend, PARENT.threadId, w3Id]);
    coordinator["readyEndedCi"].set(w3DeliveryKey, new Map());
    await coordinator.handleDeliveryProgress({
      backend: PARENT.backend,
      threadId: PARENT.threadId,
      dependencyId: w3Id,
      status: "started",
      turnId: "queued-turn-9",
    });
    expect(coordinator["readyEndedCi"].has(w3DeliveryKey)).toBe(false);
    coordinator.dispose();
  });
});
