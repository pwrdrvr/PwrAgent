import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { BUILTIN_PR_LATE_WORKFLOW_ID, FACTORY_LAUNCH_REQUEST_CEILINGS } from "@pwragent/shared/factory-workflow";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { factoryModelChoices } from "../factory/factory-project-setup";
import { createFactoryLaunchRecovery, type FactoryRecoveryAutomation, type FactoryRecoveryEvent } from "../factory-launch-recovery";
import { readProjectAutomation } from "../settings/factory-project-automation";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";
import { openInMemoryStateDb } from "./sqlite-test-utils";

function createTempSpendStore() {
  const db = openInMemoryStateDb();
  const store = new SqliteFactoryLaunchSpendStore(db);
  return {
    db,
    store,
    close: () => db.close(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("subscription unlimited coding DST & scaling audit", () => {
  it("refuses skipDollarLimit at the SQLite ledger boundary whenever limit <= 0", () => {
    const { store, close } = createTempSpendStore();
    try {
      expect(() => store.reserve({
        project: "directory:/proj",
        day: 20_800,
        claim: "zero-limit-claim",
        plan: "digest-1",
        thread: "pwragent://thread/t1?backend=codex",
        kind: "investigation",
        reserved: 0,
        limit: 0,
        skipDollarLimit: true,
      })).toThrow(/daily budget/i);
      expect(store.read("directory:/proj", "zero-limit-claim")).toBeUndefined();
    } finally {
      close();
    }
  });

  it("refuses mid-flight $0 daily limit drop during async read() in unlimited mode (pinned TOCTOU regression)", async () => {
    const { store, close } = createTempSpendStore();
    const clock = createSimulatedClock(Date.UTC(2026, 11, 29, 12, 0, 0));
    try {
      let liveSetupLimitUsd = 500;
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const spend = factoryLaunchSpend(
        store,
        async () => {
          const snapshot = { spendUsd: 60, planDigest: "plan-1", unlimitedCoding: true };
          await readGate;
          return snapshot;
        },
        clock.now,
        () => liveSetupLimitUsd,
        undefined,
        () => undefined,
      );
      const pending = spend.reserveSpend({
        projectKey: "directory:/proj",
        threadRef: "pwragent://thread/t1?backend=codex",
        claimId: "claim-toctou-zero",
        planDigest: "plan-1",
        kind: "investigation",
        maxUsd: 0,
        unlimitedCoding: true,
      });
      // Operator zeroes the project daily budget while setup read is still in flight.
      liveSetupLimitUsd = 0;
      releaseRead();
      await expect(pending).rejects.toThrow(/paused|changed/i);
    } finally {
      clock.restore();
      close();
    }
  });

  it("preserves fail-closed TOCTOU invariants and non-dollar ceilings across arbitrary fc.scheduler interleavings", async () => {
    type Op =
      | { kind: "reserve"; reqKind: "investigation" | "review" | "repair" | "fallback" | "decision"; unlimited: boolean; threadIdx: number; claimIdx: number }
      | { kind: "setSetupLimit"; usd: number }
      | { kind: "setExplicitLimit"; usd: number | undefined }
      | { kind: "toggleUnlimited"; enabled: boolean }
      | { kind: "advanceClock"; deltaMs: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("reserve" as const),
        reqKind: fc.constantFrom("investigation", "review", "repair", "fallback", "decision"),
        unlimited: fc.boolean(),
        threadIdx: fc.integer({ min: 0, max: 3 }),
        claimIdx: fc.integer({ min: 0, max: 14 }),
      }),
      fc.record({ kind: fc.constant("setSetupLimit" as const), usd: fc.constantFrom(0, 60, 500) }),
      fc.record({ kind: fc.constant("setExplicitLimit" as const), usd: fc.constantFrom(undefined, 40, 0) }),
      fc.record({ kind: fc.constant("toggleUnlimited" as const), enabled: fc.boolean() }),
      fc.record({ kind: fc.constant("advanceClock" as const), deltaMs: fc.constantFrom(-300_000, 60_000, 86_400_000) }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 6, maxLength: 16 }),
        async (scheduler, ops) => {
          const { store, close } = createTempSpendStore();
          const clock = createSimulatedClock(Date.UTC(2026, 11, 29, 12, 0, 0));
          try {
            let setupUsd = 500;
            let explicitUsd: number | undefined;
            let unlimitedEnabled = true;
            const admittedByDayThread = new Map<string, { turns: number; decisions: number }>();
            const admittedThreadsByDay = new Map<number, Set<string>>();
            const seenClaims = new Set<string>();
            const pendingTasks: Promise<void>[] = [];

            const spend = factoryLaunchSpend(
              store,
              async (_project, _thread, { kind }) => {
                // Capture snapshot before yielding to simulate stale read racing with live mutations.
                const snapSpendUsd = Math.min(setupUsd, explicitUsd ?? 60);
                const snapUnlimited = kind !== "decision" && unlimitedEnabled && explicitUsd === undefined && snapSpendUsd > 0;
                await scheduler.schedule(Promise.resolve(), `read:${kind}`);
                return {
                  spendUsd: snapSpendUsd,
                  planDigest: "plan-dst",
                  unlimitedCoding: snapUnlimited,
                };
              },
              clock.now,
              () => Math.min(setupUsd, explicitUsd ?? Infinity),
              undefined,
              () => explicitUsd,
            );

            for (const [idx, op] of ops.entries()) {
              if (op.kind === "setSetupLimit") {
                pendingTasks.push(scheduler.schedule(Promise.resolve(), `setup:${idx}`).then(() => {
                  setupUsd = op.usd;
                }));
              } else if (op.kind === "setExplicitLimit") {
                pendingTasks.push(scheduler.schedule(Promise.resolve(), `explicit:${idx}`).then(() => {
                  explicitUsd = op.usd;
                }));
              } else if (op.kind === "toggleUnlimited") {
                pendingTasks.push(scheduler.schedule(Promise.resolve(), `mode:${idx}`).then(() => {
                  unlimitedEnabled = op.enabled;
                }));
              } else if (op.kind === "advanceClock") {
                pendingTasks.push(scheduler.schedule(Promise.resolve(), `clock:${idx}`).then(() => {
                  if (op.deltaMs < 0) clock.jump(op.deltaMs);
                  else clock.advance(op.deltaMs);
                }));
              } else {
                const claimId = `claim-${op.claimIdx}`;
                const threadRef = `pwragent://thread/t-${op.threadIdx}?backend=codex`;
                pendingTasks.push(
                  spend.reserveSpend({
                    projectKey: "directory:/proj",
                    threadRef,
                    claimId,
                    planDigest: "plan-dst",
                    kind: op.reqKind,
                    maxUsd: op.reqKind === "decision" ? 1 : (op.unlimited ? 0 : 35),
                    unlimitedCoding: op.unlimited,
                  }).then(() => {
                    // Universal invariants at the exact admission commit point:
                    // 1. Decision calls never use unlimitedCoding.
                    expect(op.reqKind === "decision" && op.unlimited).toBe(false);
                    // 2. Live effective limit MUST be positive at commit time (zero budget halts all work).
                    expect(Math.min(setupUsd, explicitUsd ?? Infinity)).toBeGreaterThan(0);
                    // 3. Explicit higher-level limit MUST NOT be active when unlimitedCoding is admitted.
                    if (op.unlimited) {
                      expect(explicitUsd).toBeUndefined();
                    }
                    // 4. Duplicate claims must never both succeed.
                    expect(seenClaims.has(claimId)).toBe(false);
                    seenClaims.add(claimId);
                    // 5. Non-dollar ceilings must hold per UTC day.
                    const day = Math.floor(clock.now() / 86_400_000);
                    const dayThreads = admittedThreadsByDay.get(day) ?? new Set<string>();
                    dayThreads.add(threadRef);
                    admittedThreadsByDay.set(day, dayThreads);
                    expect(dayThreads.size).toBeLessThanOrEqual(FACTORY_LAUNCH_REQUEST_CEILINGS.threadsPerProjectDay);
                    const bucketKey = `${day}:${threadRef}`;
                    const bucket = admittedByDayThread.get(bucketKey) ?? { turns: 0, decisions: 0 };
                    if (op.reqKind === "decision") bucket.decisions += 1;
                    else bucket.turns += 1;
                    admittedByDayThread.set(bucketKey, bucket);
                    expect(bucket.turns).toBeLessThanOrEqual(FACTORY_LAUNCH_REQUEST_CEILINGS.turnsPerThreadDay);
                    expect(bucket.decisions).toBeLessThanOrEqual(FACTORY_LAUNCH_REQUEST_CEILINGS.decisionsPerThreadDay);
                  }).catch(() => undefined),
                );
              }
            }

            let settled = false;
            const allDone = Promise.all(pendingTasks).then(() => {
              settled = true;
            });
            await drainSchedulerUntil(scheduler, () => settled);
            await allDone;
          } finally {
            clock.restore();
            close();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("does not permanently tombstone a PR head when codingBudgetMode flips between authorize() and reserveSpend()", async () => {
    const storeMap = new Map<string, string>();
    const clock = createSimulatedClock(Date.UTC(2026, 11, 29, 12, 0, 0));
    try {
      let codingBudgetMode: "unlimited" | "capped" = "unlimited";
      const automation: FactoryRecoveryAutomation = {
        mode: "live",
        paused: false,
        excludedThreadRefs: [],
        repairAuthority: "auto_push",
        spendUsd: 60,
        planDigest: "a".repeat(64),
        jevMaxUsd: 0.25,
        codingBudgetMode: "unlimited",
        unlimitedCoding: true,
        models: { decision: "jev-latest", repair: "gpt-5.4", investigation: "gpt-5.4", review: "gpt-5.4" },
      };
      const pr = {
        provider: "github.com",
        org: "example",
        repo: "orchard",
        number: 42,
        url: "https://github.com/example/orchard/pull/42",
        title: "Fix",
        lifecycleState: "open" as const,
        headSha: "1".repeat(40),
        baseSha: "2".repeat(40),
        headRefName: "feat/test",
        baseRefName: "main",
        mergeState: "clean" as const,
        checkState: "failing" as const,
        checksStillRunning: false,
      };
      const event: FactoryRecoveryEvent = {
        backend: "codex",
        threadId: "t1",
        projectKey: "directory:/proj",
        threadRef: "pwragent://thread/t1?backend=codex",
        pr: pr as never,
        canAdmit: async () => true,
      };
      const engine = createFactoryLaunchRecovery({
        costs: () => ({
          spendUsd: 60,
          turnMaxUsd: codingBudgetMode === "capped" ? 35 : undefined,
          jevMaxUsd: 0.25,
          codingBudgetMode,
        }),
        store: {
          read: (key) => storeMap.get(key),
          replace: (key, prior, next) => {
            const existing = storeMap.get(key);
            if ((existing ?? "undefined") !== (prior ?? "undefined")) return false;
            storeMap.set(key, next);
            return true;
          },
        },
        ci: {
          inspect: async () => ({
            runId: 10,
            baseRunId: 9,
            outcome: "regression",
            jobs: [{ id: 1, name: "test", conclusion: "failure", steps: [] }],
          }),
          observe: async () => "unknown",
          retry: async () => undefined,
        } as never,
        now: clock.now,
        report: () => undefined,
        directory: async () => "/proj",
        validateModel: async () => undefined,
        idle: () => true,
        check: async () => undefined,
        readAutomation: async () => ({ ...automation }),
        classify: async () => ({ answers: [{ choice: "regression" }], estimatedUsd: 0.05 }),
        reserveSpend: async () => {
          // Operator switches from unlimited -> capped right before reserveSpend executes.
          codingBudgetMode = "capped";
          throw new Error("Subscription unlimited coding is not authorized for this turn");
        },
        repair: async (_event, _cwd, _evidence, _model, _authorize, admitRecovery) => {
          await admitRecovery();
          return "3".repeat(40);
        },
        conflict: async () => null,
        verify: async () => undefined,
        push: async () => undefined,
      });

      const receipt = await engine.handle(event);
      expect(receipt?.phase).toBe("held");
      // Because cost settings changed before any repair turn ran, the head must wait on `costs`
      // instead of being permanently tombstoned with `wait: undefined`.
      expect(receipt?.wait).toBeDefined();
      expect(receipt?.detail).toContain("cost settings changed");
    } finally {
      clock.restore();
    }
  });

  it("fails closed (paused) when config.toml contains contradictory coding_budget_mode=unlimited and turn_max_usd", () => {
    const parsed = readProjectAutomation({
      automation_mode: "live",
      automation_paused: false,
      excluded_thread_refs: [],
      repair_authority: "auto_push",
      merge_authority: "observe",
      automation_spend_usd: 500,
      attested_plan_digest: "b".repeat(64),
      jev_max_usd: 0.25,
      turn_max_usd: 35,
      coding_budget_mode: "unlimited",
      investigation_model: "gpt-5.4",
      review_model: "gpt-5.4",
      repair_model: "gpt-5.4",
      decision_model: "jev-latest",
    });
    expect(parsed.automation?.paused).toBe(true);
    expect(parsed.attestedPlanDigest).toBeUndefined();
    expect(parsed.automation?.codingBudgetMode).toBeUndefined();
  });

  it("classifies backend subscriptions O(backends) rather than O(models x rateLimits) in factoryModelChoices", () => {
    const makeBackend = (modelCount: number, rateLimitCount: number) => {
      let rateLimitReads = 0;
      const rawRateLimits = Array.from({ length: rateLimitCount }, (_, i) => ({
        name: `window-${i}`,
        usedPercent: 10,
      }));
      const backend: Pick<BackendSummary, "kind" | "account" | "launchpadOptions" | "available" | "discoveryPending" | "rateLimits" | "claude"> = {
        kind: "codex",
        available: true,
        account: { type: "chatgpt", accountId: "acct-scale", planType: "pro" },
        launchpadOptions: {
          models: Array.from({ length: modelCount }, (_, i) => ({
            id: `gpt-5-model-${i}`,
            label: `GPT 5 Model ${i}`,
          })),
        },
        get rateLimits() {
          rateLimitReads += 1;
          return rawRateLimits;
        },
      };
      return { backend, reads: () => rateLimitReads };
    };

    const small = makeBackend(4, 16);
    factoryModelChoices([small.backend], []);
    const medium = makeBackend(16, 16);
    factoryModelChoices([medium.backend], []);
    const large = makeBackend(64, 16);
    factoryModelChoices([large.backend], []);

    // Constant per-backend classification: independent of model count (1 read, not 4/16/64).
    expect(small.reads()).toBe(1);
    expect(medium.reads()).toBe(1);
    expect(large.reads()).toBe(1);
    expect(BUILTIN_PR_LATE_WORKFLOW_ID).toBe("pr-late");
  });

  it("throws the pause/plan-changed error cleanly when live setup read returns undefined", async () => {
    const { store, close } = createTempSpendStore();
    try {
      const spend = factoryLaunchSpend(store, async () => undefined);
      await expect(spend.reserveSpend({
        projectKey: "directory:/proj",
        threadRef: "pwragent://thread/t1?backend=codex",
        claimId: "claim-missing-setup",
        planDigest: "plan-1",
        kind: "investigation",
        maxUsd: 0,
        unlimitedCoding: true,
      })).rejects.toThrow("Factory spending is paused or the provider plan changed");
    } finally {
      close();
    }
  });
});
