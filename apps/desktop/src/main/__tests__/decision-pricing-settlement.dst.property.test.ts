import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  DECISION_JEV_ENDPOINT,
  DECISION_JEV_US_ENDPOINT,
  JEV_116_PROMO_EFFECTIVE_TO,
  TYPESAFE_JEV_PROVIDER,
  decisionResponseModelMatchesAuthority,
  priceSystemOneDecisionUsage,
  readSystemOneDecisionUsage,
  resolveTypeSafeJevRegion,
} from "@pwragent/shared/decision-models";
import { OPENAI_FACTORY_DECISION_MAX_USD } from "@pwragent/shared/factory-landing-risk";
import { OPENAI_DECISIONS_MODEL, OPENAI_DECISIONS_PROVIDER } from "@pwragent/shared/openai-decisions";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import type { GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import { factoryDecisionAuthority } from "../factory/factory-decision-authority";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { createFactoryRiskAssessor, type FactoryRiskInput } from "../factory/factory-risk-assessment";
import { createRecoveryClassifier } from "../factory-recovery-classifier";
import { batchUsage } from "../openai-decisions/decision-batches";
import { OpenAIDecisionsService } from "../openai-decisions/openai-decisions-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { OpenAIDecisionStore } from "../storage/openai-decision-store";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const JEV_KEY = "sk-test-dst-typesafe-jev-key-0123456789";
const OPENAI_KEY = "sk-test-dst-openai-decisions-key-0123456789";
const DAY_MS = 86_400_000;
const PROMO_ANCHOR = JEV_116_PROMO_EFFECTIVE_TO - 6 * 3_600_000; // 2026-12-31T18:00:00Z

const db = openInMemoryStateDb();
afterAll(() => db.close());

let seq = 0;

function makeRiskInput(projectKey: string, prNumber: number): FactoryRiskInput {
  const path = "docs/guide.md";
  const live: GithubPrLiveSnapshot = {
    headOid: HEAD,
    baseOid: BASE,
    lifecycle: "open",
    draft: false,
    checksPassedAtHead: true,
    title: `Doc update ${prNumber}`,
    additions: 1,
    deletions: 0,
    fileCount: 1,
    changedFiles: [path],
    humanApprovals: [],
    reviewComments: [],
    mergeableState: "clean",
    patchFiles: [{ path, status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+Doc" }],
  };
  return {
    projectKey,
    repository: "owner/repo",
    prNumber,
    prUrl: `https://github.com/owner/repo/pull/${prNumber}`,
    caller: { backend: "codex", threadId: `worker-${prNumber}` },
    threadRef: `pwragent://thread/worker-${prNumber}?backend=codex`,
    policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
    evidence: deriveFactoryEvidence({
      repositoryId: "repo",
      pullRequest: {
        number: prNumber,
        url: `https://github.com/owner/repo/pull/${prNumber}`,
        title: `Doc update ${prNumber}`,
        firstParty: true,
        lifecycle: "open",
        draft: false,
      },
      revision: { headOid: HEAD, baseOid: BASE },
      requiredChecks: [],
      checks: [{ kind: "test", name: "Build", headOid: HEAD, status: "current", source: "github" }],
      checkContextsComplete: true,
      checksTruncated: false,
      checkRollup: "SUCCESS",
      reviews: [],
      reviewCoverage: "complete",
    }),
    live,
    ready: true,
    settledReviews: [],
    reviewedHeadOid: HEAD,
  };
}

describe("DST: Factory decision authority concurrent settlement", () => {
  type SettleCall = { actualUsd: number };

  async function replayConcurrentSettle(
    scheduler: fc.Scheduler,
    maxUsd: number,
    calls: readonly SettleCall[],
  ) {
    const projectKey = `dst-settle-${seq++}`;
    const spendStore = new SqliteFactoryLaunchSpendStore(db);
    const clock = createSimulatedClock(PROMO_ANCHOR);
    let underlyingSettleCalls = 0;
    try {
      const spend = factoryLaunchSpend(
        spendStore,
        async (_project, _thread, charge) => ({ spendUsd: 5, planDigest: charge.planDigest }),
        clock.now,
      );
      const resolve = factoryDecisionAuthority(
        {
          resolveDecisionModelSettings: () => ({
            model: "jev",
            jev: { enabled: true, model: "jev-latest", apiKeyId: "ak_jev" },
            local: { enabled: false },
          }),
          resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
          resolveOpenAIDecisionsApiKey: async () => undefined,
          resolveDecisionApiKey: async () => JEV_KEY,
          hasOpenAIDecisionsApiKey: async () => false,
          hasDecisionApiKey: async () => true,
        },
        {
          readRiskAutomation: async () => ({
            mode: "live",
            paused: false,
            spendUsd: 5,
            dailySpendUsd: 5,
            planDigest: `plan-${projectKey}`,
            jevMaxUsd: maxUsd,
            models: { decision: "jev-latest" },
          }),
          reserveSpend: async (admission) => {
            const realSettle = await spend.reserveSpend(admission);
            return async (actualUsd: number) => {
              underlyingSettleCalls += 1;
              await scheduler.schedule(Promise.resolve(), `settle:${actualUsd}`);
              await realSettle(actualUsd);
            };
          },
        },
      );

      const auth = await resolve(projectKey, "pwragent://thread/worker?backend=codex", `claim-${projectKey}`);
      if (!auth || "hold" in auth) throw new Error("expected authority");
      await auth.prepareDispatch();

      const outcomes: Array<{ actualUsd: number; ok: boolean; message?: string }> = [];
      let finished = 0;
      const tasks = calls.map((call, index) =>
        scheduler.schedule(Promise.resolve(), `invoke:${index}:${call.actualUsd}`).then(async () => {
          try {
            await auth.settle!(call.actualUsd);
            outcomes.push({ actualUsd: call.actualUsd, ok: true });
          } catch (error) {
            outcomes.push({
              actualUsd: call.actualUsd,
              ok: false,
              message: error instanceof Error ? error.message : String(error),
            });
          } finally {
            finished += 1;
          }
        }),
      );
      await drainSchedulerUntil(scheduler, () => finished === tasks.length);
      await Promise.all(tasks);

      // Invariant 1: underlying store settle is invoked at most once across all concurrent/sequential callers.
      expect(underlyingSettleCalls).toBe(1);

      // Invariant 2: all callers matching the winning amount get the exact same outcome (ok or overrun),
      // and every caller with a conflicting amount fails with "Conflicting Factory charge".
      const winner = outcomes.find((o) => o.message !== "Conflicting Factory charge");
      expect(winner).toBeDefined();
      const winningAmount = winner!.actualUsd;
      const winningOverrun = winningAmount > maxUsd;
      for (const outcome of outcomes) {
        if (outcome.actualUsd === winningAmount) {
          expect(outcome.ok).toBe(!winningOverrun);
          if (winningOverrun) {
            expect(outcome.message).toBe("Factory charge exceeded its guaranteed maximum");
          }
        } else {
          expect(outcome.ok).toBe(false);
          expect(outcome.message).toBe("Conflicting Factory charge");
        }
      }
    } finally {
      clock.restore();
    }
  }

  it("coalesces concurrent identical settle calls onto one underlying store write (pinned counterexample)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        replayConcurrentSettle(scheduler, 0.01, [
          { actualUsd: 0.00000021 },
          { actualUsd: 0.00000021 },
          { actualUsd: 0.00000021 },
        ]),
      ),
      { numRuns: 1, seed: 1953825689 },
    );
  });

  it("rejects concurrent conflicting settle calls without invoking underlying store twice (pinned counterexample)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) =>
        replayConcurrentSettle(scheduler, 0.05, [
          { actualUsd: 0.002 },
          { actualUsd: 0.08 },
          { actualUsd: 0.002 },
        ]),
      ),
      { numRuns: 1, seed: 424242 },
    );
  });

  it("settles at most once across concurrent identical and conflicting settle calls", async () => {
    const callArb = fc.record({
      actualUsd: fc.constantFrom(0.00000021, 0.002, 0.05, 0.08),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom(0.01, 0.05),
        fc.array(callArb, { minLength: 2, maxLength: 6, size: "max" }),
        (scheduler, maxUsd, calls) => replayConcurrentSettle(scheduler, maxUsd, calls),
      ),
      { numRuns: 5 },
    );
  });
});

describe("DST: Factory risk & recovery settlement across interleaved provider responses and clock jumps", () => {
  type Surface = "risk" | "recovery";
  type PlanKind = "jev-latest" | "jev-1.14.0" | "jev-1.16.0" | "openai";
  type EndpointKind = "global" | "global_path" | "us" | "us_path" | "unknown";
  type ResponseModelKind = "jev-1.16.0" | "jev-1.14.0" | "jev-latest" | "jev-preview" | "jev-2.0.0" | "gpt-6-luna";
  type UsageKind = "tiny" | "normal" | "overrun" | "zero" | "missing" | "malformed";

  type DecisionStep = {
    surface: Surface;
    plan: PlanKind;
    endpoint: EndpointKind;
    responseModel: ResponseModelKind;
    usageKind: UsageKind;
    clockDeltaHours: number;
  };

  function endpointUrl(kind: EndpointKind): string {
    switch (kind) {
      case "global": return DECISION_JEV_ENDPOINT;
      case "global_path": return `${DECISION_JEV_ENDPOINT}/v1/systemone`;
      case "us": return DECISION_JEV_US_ENDPOINT;
      case "us_path": return `${DECISION_JEV_US_ENDPOINT}/v1/systemone`;
      case "unknown": return "https://api.eu.typesafe.ai";
    }
  }

  function usagePayload(kind: UsageKind, isOpenAI: boolean): unknown {
    switch (kind) {
      case "missing": return undefined;
      case "malformed": return { input_tokens: -1, output_tokens: 1.5 };
      case "zero": return isOpenAI
        ? { input_tokens: 0, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 0 }
        : { input_tokens: 0, output_tokens: 0 };
      case "tiny": return isOpenAI
        ? { input_tokens: 10, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 0 }, output_tokens: 2 }
        : { input_tokens: 10, output_tokens: 2 };
      case "normal": return isOpenAI
        ? { input_tokens: 1000, input_tokens_details: { cached_tokens: 800, cache_write_tokens: 0 }, output_tokens: 20 }
        : { input_tokens: 1000, output_tokens: 20 };
      case "overrun": return isOpenAI
        ? { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 50 }
        : { input_tokens: 3_000_000, output_tokens: 50 };
    }
  }

  async function replayFactoryStep(scheduler: fc.Scheduler, step: DecisionStep) {
    const id = seq++;
    const projectKey = `dst-factory-${id}`;
    const planDigest = `plan-${id}`;
    const spendStore = new SqliteFactoryLaunchSpendStore(db);
    const clock = createSimulatedClock(PROMO_ANCHOR);
    clock.jump(step.clockDeltaHours * 3_600_000);
    const isOpenAI = step.plan === "openai";
    const configuredModel = isOpenAI ? OPENAI_DECISIONS_MODEL : step.plan;
    const maxUsd = isOpenAI ? OPENAI_FACTORY_DECISION_MAX_USD : 0.05;
    const rawUsage = usagePayload(step.usageKind, isOpenAI);
    const endpoint = endpointUrl(step.endpoint);
    const responseProvider = isOpenAI ? "openai" : "jev";

    // Independent oracle for expected pricing & authority confirmation.
    let expectedSpendUsd: number | undefined;
    if (isOpenAI) {
      if (step.usageKind === "zero") expectedSpendUsd = 0;
      else if (step.usageKind === "tiny") expectedSpendUsd = 0.0000001;
      else if (step.usageKind === "normal") expectedSpendUsd = 0.000028;
      else if (step.usageKind === "overrun") expectedSpendUsd = 0.2;
    } else {
      const parsed = readSystemOneDecisionUsage(rawUsage);
      const priced = priceSystemOneDecisionUsage({
        provider: "jev",
        model: step.responseModel,
        endpoint,
        usage: parsed,
        at: clock.now(),
      });
      if (priced.status === "priced") expectedSpendUsd = priced.estimatedCostUsd;
    }

    const modelConfirmed = decisionResponseModelMatchesAuthority(
      responseProvider,
      configuredModel,
      step.responseModel,
    );
    const expectedOverrun = expectedSpendUsd !== undefined && expectedSpendUsd > maxUsd;
    const expectedSettled = expectedSpendUsd !== undefined && (modelConfirmed || expectedOverrun);
    const expectedSettledMicros = expectedSettled ? Math.ceil(expectedSpendUsd! * 1_000_000) : null;

    let reserveCalls = 0;
    let settleCalls = 0;

    try {
      const spend = factoryLaunchSpend(
        spendStore,
        async (_project, _thread, charge) => ({ spendUsd: 5, planDigest: charge.planDigest }),
        clock.now,
      );
      const trackedReserveSpend: typeof spend.reserveSpend = async (admission) => {
        reserveCalls += 1;
        await scheduler.schedule(Promise.resolve(), "reserve");
        const realSettle = await spend.reserveSpend(admission);
        return async (actualUsd: number) => {
          settleCalls += 1;
          await scheduler.schedule(Promise.resolve(), "settle");
          await realSettle(actualUsd);
        };
      };
      const settings = {
        resolveDecisionModelSettings: () => isOpenAI
          ? { model: "off" as const, jev: { enabled: false }, local: { enabled: false } }
          : { model: "jev" as const, jev: { enabled: true, model: configuredModel, apiKeyId: "ak_jev" }, local: { enabled: false } },
        resolveOpenAIDecisionsSettings: () => ({ enabled: isOpenAI, apiKeyId: isOpenAI ? "ak_openai" : undefined }),
        resolveOpenAIDecisionsApiKey: async () => isOpenAI ? OPENAI_KEY : undefined,
        resolveDecisionApiKey: async () => isOpenAI ? undefined : JEV_KEY,
        hasOpenAIDecisionsApiKey: async () => isOpenAI,
        hasDecisionApiKey: async () => !isOpenAI,
      };
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => isOpenAI ? OPENAI_KEY : undefined,
        readApiKeyWithSource: async () => isOpenAI ? { value: OPENAI_KEY, apiKeyId: "ak_openai" } : {},
        readSystemOneTarget: async (provider) => provider === "jev"
          ? { endpoint, model: configuredModel, apiKey: JEV_KEY, apiKeyId: "ak_jev" }
          : undefined,
        readProviderModel: (provider) => provider === "jev" ? configuredModel : undefined,
        readAccountSettings: () => ({}),
        profileId: () => "dst-profile",
        recordUsageLines: async () => {},
        now: clock.now,
        fetch: async () => {
          await scheduler.schedule(Promise.resolve(), "wire");
          if (isOpenAI) {
            return Response.json({
              id: `resp_${id}`,
              model: step.responseModel,
              answers: step.surface === "risk"
                ? [
                    { type: "choice", name: "impact", choice: "limited", confidence: 1 },
                    { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
                    { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
                  ]
                : [{ type: "choice", name: "cause", choice: "transient", confidence: 1 }],
              ...(rawUsage !== undefined ? { usage: rawUsage } : {}),
            });
          }
          return Response.json({
            model: step.responseModel,
            answers: step.surface === "risk"
              ? {
                  impact: { type: "choice", choice: "limited", probabilities: { limited: 1 } },
                  regression_risk: { type: "choice", choice: "low", probabilities: { low: 1 } },
                  evidence_coverage: { type: "score", probabilities: { comprehensive: 1 } },
                }
              : { cause: { type: "choice", choice: "transient", probabilities: { transient: 1 } } },
            ...(rawUsage !== undefined ? { usage: rawUsage } : {}),
          });
        },
      });

      let done = false;
      let riskOut: Awaited<ReturnType<ReturnType<typeof createFactoryRiskAssessor>>> | undefined;
      let recoveryOut: { answers?: unknown; estimatedUsd?: number } | undefined;
      let recoveryError: Error | undefined;

      if (step.surface === "risk") {
        const resolveDecisionAuthority = factoryDecisionAuthority(settings, {
          readRiskAutomation: async () => {
            await scheduler.schedule(Promise.resolve(), "read-auto");
            return {
              mode: "live",
              paused: false,
              spendUsd: spend.remaining(projectKey, 5),
              dailySpendUsd: 5,
              planDigest,
              ...(isOpenAI ? {} : { jevMaxUsd: maxUsd }),
              models: { decision: configuredModel },
            };
          },
          reserveSpend: trackedReserveSpend,
        });
        const assess = createFactoryRiskAssessor({
          readLivePrSnapshot: async () => {
            await scheduler.schedule(Promise.resolve(), "live-pr");
            return makeRiskInput(projectKey, id).live;
          },
          resolveDecisionAuthority,
          invokeFactoryAssessment: (caller, authority, packet) =>
            service.invokeFactoryAssessment(caller, authority, packet),
        });
        const task = assess(makeRiskInput(projectKey, id)).then((res) => { riskOut = res; }).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await task;
      } else {
        const classify = createRecoveryClassifier(service, settings, trackedReserveSpend);
        const task = classify({
          event: {
            backend: "codex",
            threadId: `worker-${id}`,
            projectKey,
            threadRef: `pwragent://thread/worker-${id}?backend=codex`,
            pr: {} as never,
            canAdmit: async () => true,
          },
          automation: {
            mode: "live",
            paused: false,
            excludedThreadRefs: [],
            repairAuthority: "auto_push",
            spendUsd: 5,
            planDigest,
            ...(isOpenAI ? {} : { jevMaxUsd: maxUsd }),
            models: { decision: configuredModel },
          },
          claimId: `rec-${id}`,
          authorize: async () => { await scheduler.schedule(Promise.resolve(), "auth"); },
          reserved: () => {},
          definition: { questions: [{ type: "choice", name: "cause", instructions: "?", choices: [{ value: "transient" }, { value: "regression" }] }] },
          input: { jobs: [] },
        }).then(
          (res) => { recoveryOut = res; },
          (err) => { recoveryError = err instanceof Error ? err : new Error(String(err)); },
        ).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await task;
      }

      // Universal invariants checked against real SQLite spend ledger.
      expect(reserveCalls).toBe(1);
      expect(settleCalls).toBe(expectedSettled ? 1 : 0);

      const day = Math.floor(clock.now() / DAY_MS);
      const usedMicros = spendStore.used(projectKey, day);
      const expectedUsedMicros = expectedSettled ? expectedSettledMicros! : Math.round(maxUsd * 1_000_000);
      expect(usedMicros).toBe(expectedUsedMicros);

      // Positive priced usage must never settle to 0 micros.
      if (expectedSettled && expectedSpendUsd! > 0) {
        expect(usedMicros).toBeGreaterThanOrEqual(1);
      }

      // Overrun MUST block any subsequent reservation on the same planDigest.
      if (expectedOverrun) {
        await expect(spend.reserveSpend({
          projectKey,
          threadRef: `pwragent://thread/worker-${id}?backend=codex`,
          claimId: `after-overrun-${id}`,
          planDigest,
          kind: "decision",
          maxUsd,
        })).rejects.toThrow("exceeded its bound");
      }

      if (step.surface === "risk") {
        expect(riskOut).toBeDefined();
        if (expectedOverrun) {
          expect(riskOut!.assessment.status).toBe("hold");
          expect(riskOut!.assessment.reason).toBe("Reported spend exceeded the authorized maximum. Check the decision plan.");
        } else if (!modelConfirmed) {
          expect(riskOut!.assessment.status).toBe("hold");
          expect(riskOut!.assessment.reason).toContain("did not confirm");
        } else {
          expect(riskOut!.assessment.status).toBe("assessed");
          expect(riskOut!.assessment.model).toBe(step.responseModel);
          expect(riskOut!.assessment.reservedUsd).toBe(maxUsd);
          expect(riskOut!.assessment.spendUsd).toBe(expectedSpendUsd);
          expect(riskOut!.assessment.spendStatus).toBe(expectedSpendUsd === undefined ? "unavailable" : "estimated");
        }
      } else {
        if (!modelConfirmed) {
          expect(recoveryError?.message).toBe("Decision plan changed.");
        } else if (expectedOverrun) {
          expect(recoveryError?.message).toBe("Factory charge exceeded its guaranteed maximum");
        } else {
          expect(recoveryError).toBeUndefined();
          expect(recoveryOut?.estimatedUsd).toBe(expectedSpendUsd);
        }
      }
    } finally {
      clock.restore();
    }
  }

  it("deduplicates concurrent risk assessments on the same PR so settlement runs once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), async (scheduler) => {
        const id = seq++;
        const projectKey = `dst-concurrent-risk-${id}`;
        const spendStore = new SqliteFactoryLaunchSpendStore(db);
        const clock = createSimulatedClock(PROMO_ANCHOR);
        let reserveCalls = 0;
        let settleCalls = 0;
        try {
          const spend = factoryLaunchSpend(
            spendStore,
            async (_project, _thread, charge) => ({ spendUsd: 5, planDigest: charge.planDigest }),
            clock.now,
          );
          const settings = {
            resolveDecisionModelSettings: () => ({
              model: "jev" as const,
              jev: { enabled: true, model: "jev-latest", apiKeyId: "ak_jev" },
              local: { enabled: false },
            }),
            resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
            resolveOpenAIDecisionsApiKey: async () => undefined,
            resolveDecisionApiKey: async () => JEV_KEY,
            hasOpenAIDecisionsApiKey: async () => false,
            hasDecisionApiKey: async () => true,
          };
          const service = new OpenAIDecisionsService({
            store: new OpenAIDecisionStore(db),
            readApiKey: async () => undefined,
            readSystemOneTarget: async (provider) => provider === "jev"
              ? { endpoint: DECISION_JEV_ENDPOINT, model: "jev-latest", apiKey: JEV_KEY, apiKeyId: "ak_jev" }
              : undefined,
            readProviderModel: (provider) => provider === "jev" ? "jev-latest" : undefined,
            readAccountSettings: () => ({}),
            profileId: () => "dst-profile",
            recordUsageLines: async () => {},
            now: clock.now,
            fetch: async () => {
              await scheduler.schedule(Promise.resolve(), "wire");
              return Response.json({
                model: "jev-1.16.0",
                answers: {
                  impact: { type: "choice", choice: "limited", probabilities: { limited: 1 } },
                  regression_risk: { type: "choice", choice: "low", probabilities: { low: 1 } },
                  evidence_coverage: { type: "score", probabilities: { comprehensive: 1 } },
                },
                usage: { input_tokens: 120, output_tokens: 12 },
              });
            },
          });
          const resolveDecisionAuthority = factoryDecisionAuthority(settings, {
            readRiskAutomation: async () => {
              await scheduler.schedule(Promise.resolve(), "read-auto");
              return {
                mode: "live",
                paused: false,
                spendUsd: spend.remaining(projectKey, 5),
                dailySpendUsd: 5,
                planDigest: `plan-${id}`,
                jevMaxUsd: 0.05,
                models: { decision: "jev-latest" },
              };
            },
            reserveSpend: async (admission) => {
              reserveCalls += 1;
              const realSettle = await spend.reserveSpend(admission);
              return async (actualUsd: number) => {
                settleCalls += 1;
                await scheduler.schedule(Promise.resolve(), "settle");
                await realSettle(actualUsd);
              };
            },
          });
          const assess = createFactoryRiskAssessor({
            readLivePrSnapshot: async () => {
              await scheduler.schedule(Promise.resolve(), "live-pr");
              return makeRiskInput(projectKey, id).live;
            },
            resolveDecisionAuthority,
            invokeFactoryAssessment: (caller, authority, packet) =>
              service.invokeFactoryAssessment(caller, authority, packet),
          });
          const input = makeRiskInput(projectKey, id);
          let finished = 0;
          const p1 = assess(input).finally(() => { finished += 1; });
          const p2 = assess(input).finally(() => { finished += 1; });
          await drainSchedulerUntil(scheduler, () => finished === 2);
          const [r1, r2] = await Promise.all([p1, p2]);
          expect(reserveCalls).toBe(1);
          expect(settleCalls).toBe(1);
          expect(r1.assessment.status).toBe("assessed");
          expect(r2.assessment.status).toBe("assessed");
          expect(r1.assessment.model).toBe("jev-1.16.0");
          expect(r2.assessment.model).toBe("jev-1.16.0");
          expect(r1.assessment.spendUsd).toBe(0.00000252);
          expect(r2.assessment.spendUsd).toBe(0.00000252);
        } finally {
          clock.restore();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("enforces settlement, authority, overrun, and fail-safe retention invariants across Factory risk and recovery", async () => {
    const stepArb: fc.Arbitrary<DecisionStep> = fc.record({
      surface: fc.constantFrom<Surface>("risk", "recovery"),
      plan: fc.constantFrom<PlanKind>("jev-latest", "jev-1.14.0", "jev-1.16.0", "openai"),
      endpoint: fc.constantFrom<EndpointKind>("global", "global_path", "us", "us_path", "unknown"),
      responseModel: fc.constantFrom<ResponseModelKind>("jev-1.16.0", "jev-1.14.0", "jev-latest", "jev-preview", "jev-2.0.0", "gpt-6-luna"),
      usageKind: fc.constantFrom<UsageKind>("tiny", "normal", "overrun", "zero", "missing", "malformed"),
      clockDeltaHours: fc.constantFrom(-12, 0, 6, 12),
    });
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), stepArb, (scheduler, step) => replayFactoryStep(scheduler, step)),
      { numRuns: 5 },
    );
  });
});

describe("MBT: Usage ledger, batcher, and batch summary conservation across providers and clock jumps", () => {
  type InvokeOp =
    | {
        kind: "invoke";
        provider: "jev" | "local" | "openai";
        endpoint: "global" | "global_path" | "us" | "unknown";
        model: "jev-1.16.0" | "jev-1.14.0" | "jev-latest" | "jev-2.0.0" | "gpt-6-luna";
        inputTokens: number;
        outputTokens: number;
        usageValid: "ok" | "missing" | "malformed";
      }
    | { kind: "clock"; deltaMs: number }
    | { kind: "flush" };

  async function replayLedgerModel(ops: readonly InvokeOp[]) {
    const clock = createSimulatedClock(PROMO_ANCHOR);
    const caller = { backend: "codex" as const, threadId: `mbt-thread-${seq++}` };
    const question = { type: "predicate" as const, name: "q", instructions: "?" };

    // Independent model oracle.
    let expectedJevRowsTokens = 0;
    let expectedOpenAIRowsTokens = 0;
    let expectedJevPricedCalls = 0;
    let expectedJevUnpricedCalls = 0;
    const itemSummaries: Array<{ index: number; ok: true; usage?: Record<string, unknown> }> = [];
    let nextOp: Extract<InvokeOp, { kind: "invoke" }> | undefined;

    try {
      const overlay = new SqliteOverlayStore(db);
      const service = new OpenAIDecisionsService({
        store: new OpenAIDecisionStore(db),
        readApiKey: async () => OPENAI_KEY,
        readSystemOneTarget: async (provider) => {
          const ep = nextOp?.endpoint === "us"
            ? DECISION_JEV_US_ENDPOINT
            : nextOp?.endpoint === "global_path"
              ? `${DECISION_JEV_ENDPOINT}/v1/systemone`
              : nextOp?.endpoint === "unknown"
                ? "https://api.eu.typesafe.ai"
                : DECISION_JEV_ENDPOINT;
          return provider === "jev"
            ? { endpoint: ep, model: "jev-latest", apiKey: JEV_KEY }
            : { endpoint: "http://127.0.0.1:8787", model: "clef-flash" };
        },
        readAccountSettings: () => ({}),
        profileId: () => "mbt-profile",
        recordUsageLines: async (lines) => { await overlay.upsertThreadUsageLines({ lines }); },
        usageFlushCount: 3,
        now: clock.now,
        fetch: async () => {
          const current = nextOp!;
          const rawUsage = current.usageValid === "missing"
            ? undefined
            : current.usageValid === "malformed"
              ? { input_tokens: -3, output_tokens: 0.5 }
              : current.provider === "openai"
                ? {
                    input_tokens: current.inputTokens,
                    input_tokens_details: { cached_tokens: Math.floor(current.inputTokens / 2), cache_write_tokens: 0 },
                    output_tokens: current.outputTokens,
                  }
                : { input_tokens: current.inputTokens, output_tokens: current.outputTokens };
          if (current.provider === "openai") {
            return Response.json({
              id: `resp_${seq++}`,
              model: OPENAI_DECISIONS_MODEL,
              answers: [{ type: "predicate", name: "q", value: true, confidence: 0.9 }],
              ...(rawUsage !== undefined ? { usage: rawUsage } : {}),
            });
          }
          return Response.json({
            model: current.model,
            answers: { q: { type: "noul", noul: 0.9 } },
            ...(rawUsage !== undefined ? { usage: rawUsage } : {}),
          });
        },
      });

      for (const [index, op] of ops.entries()) {
        if (op.kind === "clock") {
          clock.jump(op.deltaMs);
          continue;
        }
        if (op.kind === "flush") {
          await service.flushUsage();
          continue;
        }
        nextOp = op;
        const out = await service.invoke(caller, {
          definition: { provider: op.provider, questions: [question] },
          input: `item-${index}`,
        });
        itemSummaries.push({ index, ok: true, usage: out.usage as Record<string, unknown> });

        if (op.usageValid === "malformed" && op.provider === "jev") {
          expectedJevUnpricedCalls += 1;
        }
        if (op.usageValid === "ok") {
          if (op.provider === "jev") {
            expectedJevRowsTokens += op.inputTokens + op.outputTokens;
            const ep = op.endpoint === "us"
              ? DECISION_JEV_US_ENDPOINT
              : op.endpoint === "global_path"
                ? `${DECISION_JEV_ENDPOINT}/v1/systemone`
                : op.endpoint === "unknown"
                  ? "https://api.eu.typesafe.ai"
                  : DECISION_JEV_ENDPOINT;
            const priced = priceSystemOneDecisionUsage({
              provider: "jev",
              model: op.model,
              endpoint: ep,
              usage: { status: "ok", usage: { inputTokens: op.inputTokens, outputTokens: op.outputTokens } },
              at: clock.now(),
            });
            if (priced.status === "priced") expectedJevPricedCalls += 1;
            else expectedJevUnpricedCalls += 1;
          } else if (op.provider === "openai") {
            expectedOpenAIRowsTokens += op.inputTokens + op.outputTokens;
          }
        }
      }

      await service.flushUsage();
      const ledger = await overlay.readThreadPricing(caller);

      // Invariant 1: provider isolation & exact token conservation in SQLite ledger.
      const jevLines = ledger.lines.filter((line) => line.provider === TYPESAFE_JEV_PROVIDER);
      const openaiLines = ledger.lines.filter((line) => line.provider === OPENAI_DECISIONS_PROVIDER);
      expect(jevLines.length + openaiLines.length).toBe(ledger.lines.length);
      expect(jevLines.reduce((sum, l) => sum + l.totalTokens, 0)).toBe(expectedJevRowsTokens);
      expect(openaiLines.reduce((sum, l) => sum + l.totalTokens, 0)).toBe(expectedOpenAIRowsTokens);

      // Invariant 2: output cost is always 0 on every decisions ledger row, and priced rows with positive input never have 0 micros.
      for (const line of ledger.lines) {
        expect(line.outputCostMicros).toBe(0);
        if (line.priceStatus === "priced" && line.inputTokens > 0) {
          expect(line.totalCostMicros).toBeGreaterThanOrEqual(1);
        }
      }

      // Invariant 3: priced and unpriced Jev rows never merge into one ledger line.
      if (expectedJevPricedCalls > 0) {
        expect(jevLines.some((l) => l.priceStatus === "priced")).toBe(true);
      }
      if (expectedJevUnpricedCalls > 0) {
        expect(jevLines.some((l) => l.priceStatus === "unpriced")).toBe(true);
      }

      // Invariant 4: batchUsage never fabricates estimatedCostUsd when nothing was priced.
      const batch = batchUsage(itemSummaries);
      const pricedItems = itemSummaries.filter((item) => item.usage?.priceStatus === "estimated");
      if (pricedItems.length === 0) {
        expect("estimatedCostUsd" in batch).toBe(false);
      } else {
        expect("estimatedCostUsd" in batch).toBe(true);
      }

      // Invariant 5: resolveTypeSafeJevRegion accepts both origin and /v1/systemone path form,
      // and rejects other paths or query strings.
      expect(resolveTypeSafeJevRegion(`${DECISION_JEV_ENDPOINT}/v1/systemone`)?.region).toBe("global");
      expect(resolveTypeSafeJevRegion(`${DECISION_JEV_US_ENDPOINT}/v1/systemone`)?.region).toBe("us");
      expect(resolveTypeSafeJevRegion(`${DECISION_JEV_ENDPOINT}/v2/other`)).toBeUndefined();
      expect(resolveTypeSafeJevRegion(`${DECISION_JEV_ENDPOINT}/v1/systemone?foo=1`)).toBeUndefined();
    } finally {
      clock.restore();
    }
  }

  it("accepts documented /v1/systemone endpoint paths and rejects arbitrary paths (pinned counterexample)", () => {
    expect(resolveTypeSafeJevRegion(`${DECISION_JEV_ENDPOINT}/v1/systemone`)).toEqual({
      region: "global",
      origin: DECISION_JEV_ENDPOINT,
    });
    expect(resolveTypeSafeJevRegion(`${DECISION_JEV_US_ENDPOINT}/v1/systemone`)).toEqual({
      region: "us",
      origin: DECISION_JEV_US_ENDPOINT,
    });
    expect(resolveTypeSafeJevRegion(`${DECISION_JEV_ENDPOINT}/v2/systemone`)).toBeUndefined();
    expect(resolveTypeSafeJevRegion("http://api.typesafe.ai/v1/systemone")).toBeUndefined();
  });

  it("keeps distinct unpriced reasons separate in OpenAIDecisionsUsageBatcher (pinned counterexample)", async () => {
    const { OpenAIDecisionsUsageBatcher } = await import("../openai-decisions/openai-decisions-usage-batcher");
    const written: Array<{ priceUnavailableReason?: string; totalTokens: number }> = [];
    const batcher = new OpenAIDecisionsUsageBatcher({
      write: async (lines) => {
        for (const line of lines) {
          written.push({ priceUnavailableReason: line.priceUnavailableReason, totalTokens: line.totalTokens });
        }
      },
      flushAtCount: 10,
    });
    const base = {
      usageLineId: "u1",
      provider: TYPESAFE_JEV_PROVIDER,
      backend: "codex" as const,
      threadId: "t-unpriced",
      parentThreadId: "t-unpriced",
      source: "openai_decisions" as const,
      sourceItemId: "d:1:a",
      scope: "monitor" as const,
      status: "finalized" as const,
      createdAt: PROMO_ANCHOR,
      completedAt: PROMO_ANCHOR,
      model: "jev-1.16.0",
      inputTokens: 100,
      cachedInputTokens: 0,
      uncachedInputTokens: 100,
      outputTokens: 10,
      reasoningOutputTokens: 0,
      totalTokens: 110,
      currency: "USD" as const,
      priceStatus: "unpriced" as const,
      uncachedInputCostMicros: 0,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 0,
    };
    batcher.add({ decisionId: "d", version: 1 }, { ...base, priceUnavailableReason: "missing-rate" });
    batcher.add({ decisionId: "d", version: 1 }, { ...base, usageLineId: "u2", priceUnavailableReason: "missing-model" });
    await batcher.flush();
    expect(written).toHaveLength(2);
    expect(written.map((entry) => entry.priceUnavailableReason).sort()).toEqual(["missing-model", "missing-rate"]);
  });

  it("conserves tokens, provider isolation, and pricing across interleaved invocations and clock jumps", async () => {
    const opArb: fc.Arbitrary<InvokeOp> = fc.oneof(
      {
        weight: 5,
        arbitrary: fc.record({
          kind: fc.constant("invoke" as const),
          provider: fc.constantFrom<"jev" | "local" | "openai">("jev", "local", "openai"),
          endpoint: fc.constantFrom<"global" | "global_path" | "us" | "unknown">("global", "global_path", "us", "unknown"),
          model: fc.constantFrom<"jev-1.16.0" | "jev-1.14.0" | "jev-latest" | "jev-2.0.0" | "gpt-6-luna">(
            "jev-1.16.0", "jev-1.14.0", "jev-latest", "jev-2.0.0", "gpt-6-luna",
          ),
          inputTokens: fc.constantFrom(0, 1, 10, 500),
          outputTokens: fc.constantFrom(0, 2, 15),
          usageValid: fc.constantFrom<"ok" | "missing" | "malformed">("ok", "ok", "ok", "missing", "malformed"),
        }),
      },
      { weight: 2, arbitrary: fc.constantFrom(-12 * 3_600_000, -10_000, 10_000, 8 * 3_600_000).map((deltaMs) => ({ kind: "clock" as const, deltaMs })) },
      { weight: 1, arbitrary: fc.constant({ kind: "flush" as const }) },
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 10, size: "max" }), replayLedgerModel),
      { numRuns: 5 },
    );
  });
});
