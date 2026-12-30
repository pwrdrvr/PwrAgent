import fc from "fast-check";
import { expect, it } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { factoryRuleOperation } from "../factory-routing";
import { factoryModelChoices } from "../factory/factory-project-setup";
import { codingResolver, factoryCodingAccountRef } from "../factory/factory-selection-policy";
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
  return { preview, work, setup, factory: service.factory };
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

it("rechecks implicit account bindings after the preview catalog changes workspace", async () => {
  let switched = false;
  const f = fixture(async () => {
    switched = true;
    return "switched";
  });
  delete f.setup.automation.modelOptions;
  f.factory.readSetup = async () => switched
    ? { ...f.setup, plan: { ...f.setup.plan, digest: "new-workspace" } } : f.setup;
  expect(await f.preview()).toMatchObject({ source: "held" });
});

it.each([
  { scope: "seven_day_overage_included", model: "fable" },
  { scope: "model_scoped:Sonnet", model: "sonnet[1m]" },
  { scope: "seven_day_sonnet", model: "claude-sonnet-4-6" },
])("applies shared and $scope quota to the right models at setup and dispatch", ({ scope, model }) => {
  const f = fixture(async () => "included");
  const accountId = "a".repeat(64);
  const extra = { enabled: false };
  const owner = { ...f.factory.registry, factoryClaudeAccount: () => accountId, factoryClaudeExtraUsage: () => extra };
  const shared = { name: "Weekly", limitId: "seven_day", usedPercent: 30 };
  const scoped = { name: "Weekly model", limitId: scope, usedPercent: 100 };
  const classify = (rateLimits: NonNullable<BackendSummary["rateLimits"]>) => {
    const backend = {
      ...provider("included", 2, () => {}), kind: "claude" as const, account: { accountId, planType: "max" },
      claude: { authMethod: "claude-account" as const, authStatus: "signed-in" as const }, claudeExtraUsage: extra,
      launchpadOptions: { models: ["opus", model].map(id => ({ id, label: id })) }, rateLimits,
    };
    const choices = factoryModelChoices([backend], []);
    const { resolve } = codingResolver(owner, [backend], 100);
    const request = { backend: backend.kind, threadId: "idle", planDigest: "plan", unlimitedCoding: true,
      role: "investigation" as const, automation: f.setup.automation };
    return choices.coding.map(choice => ({
      setup: choice.subscriptionEligible,
      dispatch: typeof resolve(request, "investigation", { model: choice.model }) !== "string",
    }));
  };
  const allow = { setup: true, dispatch: true };
  const hold = { setup: false, dispatch: false };
  expect(classify([shared, scoped])).toEqual([allow, hold]);
  expect(classify([{ ...scoped, usedPercent: 20 }])).toEqual([hold, allow]);
  expect(classify([{ ...shared, usedPercent: 100 }, { ...scoped, usedPercent: 20 }])).toEqual([hold, hold]);
});

it("uses the provider's Codex model label for a separately metered bucket", () => {
  const backend = provider("included", 2, () => {});
  const models = ["gpt-5.5", "gpt-5.3-codex-spark"].map(id => ({ id, label: id }));
  const weekly = { name: "Weekly", limitId: "codex", usedPercent: 15 };
  const spark = { name: "GPT-5.3-Codex-Spark Weekly limit", limitId: "codex_bengalfox", limitName: "GPT-5.3-Codex-Spark" };
  const eligible = (rateLimits: NonNullable<BackendSummary["rateLimits"]>) =>
    factoryModelChoices([{ ...backend, launchpadOptions: { models }, rateLimits }], []).coding.map(choice => choice.subscriptionEligible);
  expect(eligible([weekly, { ...spark, usedPercent: 100 }])).toEqual([true, false]);
  expect(eligible([{ ...spark, usedPercent: 10 }])).toEqual([false, true]);
});

it("classifies a depleted selected model as resumable only while identity and paid-usage gates hold", () => {
  const f = fixture(async () => "included");
  const original = provider("included", 2, () => {});
  const accountRef = factoryCodingAccountRef(original);
  const check = (paid: number, usedPercent: number, account = accountRef) => {
    const backend: BackendSummary = { ...original, rateLimits: [
      { name: "Weekly", usedPercent: 25 },
      { name: "Model", limitId: "model_scoped:model-1", usedPercent },
      { name: "Extra usage", usedPercent: paid },
    ] };
    const { resolve, quotaHolds } = codingResolver(f.factory.registry, [backend], 100);
    const request = { backend: backend.kind, threadId: "idle", planDigest: "plan", unlimitedCoding: true,
      role: "investigation" as const, automation: { ...f.setup.automation,
        models: { ...f.setup.automation.models, investigation: "model-1" },
        modelOptions: { investigation: { accountRef: account } } } };
    const selected = resolve(request, "investigation");
    const route = factoryModelChoices([backend], []).coding.find(option => option.model === "model-1");
    return { held: typeof selected === "string", resumable: quotaHolds.has("investigation"),
      setupWait: Boolean(route && "quotaOnly" in route && route.quotaOnly) };
  };
  expect(check(0, 100)).toEqual({ held: true, resumable: true, setupWait: true });
  expect(check(0, 10)).toEqual({ held: false, resumable: false, setupWait: false });
  expect(check(1, 100)).toEqual({ held: true, resumable: false, setupWait: false });
  expect(check(0, 100, "different")).toEqual({ held: true, resumable: false, setupWait: true });
});
