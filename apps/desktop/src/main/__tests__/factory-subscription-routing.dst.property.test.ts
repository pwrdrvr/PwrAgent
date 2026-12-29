import fc from "fast-check";
import { expect, it } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { factoryRuleOperation } from "../factory-routing";
import { factoryCodingAccountRef } from "../factory/factory-selection-policy";
import { TurnRoutingService } from "../turn-routing";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const readings = ["included", "unverified", "exhausted", "paid", "api", "switched"] as const;
type Reading = typeof readings[number];

function provider(state: Reading, size: number, count: () => void) {
  return {
    kind: "codex", available: true,
    account: {
      type: state === "api" ? "apiKey" : "chatgpt", requiresOpenaiAuth: true,
      accountId: state === "switched" ? "new" : "approved", planType: "pro",
    },
    capabilities: { startTurn: true, reviewRunner: true },
    launchpadOptions: { models: Array.from({ length: size }, (_, i) => ({ id: "model-" + i, label: "Model " + i })) },
    get rateLimits() {
      count();
      return state === "unverified" ? [] : [
        { name: "Weekly", usedPercent: state === "exhausted" ? 100 : 10 },
        ...state === "paid" ? [{ name: "Extra usage", usedPercent: 1 }] : [],
      ];
    },
  } as BackendSummary;
}

// The first catalog after a setup read determines the dry run. A second read may
// explain a refusal, but cannot change it or turn an alternative into a dispatch.
function fixture(read: () => Promise<Reading>, size = 2) {
  const { setup, projectKey, item } = automaticFixture();
  const accountRef = factoryCodingAccountRef(provider("included", 1, () => {}))!;
  setup.automation = {
    ...setup.automation, codingBudgetMode: "unlimited", turnMaxUsd: undefined,
    models: { investigation: "model-0", fallback: "model-1" }, modelOptions: { investigation: { accountRef }, fallback: { accountRef } },
  };
  setup.codingBudget = { mode: "unlimited", effectiveUnlimited: true };
  const clock = createSimulatedClock();
  const unexpected = (): never => { throw new Error("Preview cannot write a routing rule or dispatch a model."); };
  const service = new TurnRoutingService({
    get: () => undefined, list: () => [], upsert: unexpected, delete: unexpected, record: unexpected,
  }, undefined, unexpected, () => false);
  const work = { catalogs: 0, classifications: 0 };
  service.factory = {
    readSetup: async () => setup, now: clock.now,
    registry: {
      hasActiveTurn: () => false, stackThreadActive: () => false,
      factoryUsageWindows: () => [], factoryClaudeAccount: () => undefined,
      factoryReviewerSupported: () => true, codexThreadProvider: () => undefined,
      listBackends: async () => {
        work.catalogs++;
        return { backends: [provider(await read(), size, () => work.classifications++)], fetchedAt: clock.now() };
      },
    },
  };
  const preview = () => factoryRuleOperation(service, "routing_rule_test", {
    projectKey, threadRef: item().threadRef, context: { backend: "codex", role: "investigation", stepKind: "prompt" },
  }, async () => true);
  return { preview, work };
}

it.each(["unverified", "exhausted"] as const)("holds %s included quota even without an explicit overage row", async state => {
  expect(await fixture(async () => state).preview()).toMatchObject({ source: "held" });
});

it("uses only the observed subscription for each preview across account and quota changes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom(...readings), {
    minLength: 2, maxLength: 10, size: "max",
  }), async (scheduler, events) => {
    let current: Reading = "included";
    const transition = events.map(state => scheduler.schedule(Promise.resolve(state), state).then(value => { current = value; }));
    let first: Reading | undefined;
    const f = fixture(async () => {
      await scheduler.schedule(Promise.resolve(), "read owner catalog");
      first ??= current;
      return current;
    });
    const pending = f.preview();
    let done = false;
    const settled = Promise.all([pending, ...transition]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [result] = await settled;
    expect(first).toBeDefined();
    expect(result).toMatchObject(first === "included" ? { effective: { model: "model-0" } } : { source: "held" });
    expect(f.work.catalogs).toBeLessThanOrEqual(2);
  }), { numRuns: dstRunCount(10) });
});

it("classifies the account once per catalog even when every alternative is paid", async () => {
  const f = fixture(async () => "paid", 64);
  expect(await f.preview()).toMatchObject({ source: "held", dispatchHold: { alternativeCount: 0 } });
  expect(f.work).toEqual({ catalogs: 2, classifications: 2 });
});
