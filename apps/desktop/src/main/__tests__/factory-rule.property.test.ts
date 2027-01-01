import { approvedTurnCost } from "../factory-launch-owner";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import fc from "fast-check";
import { expect, it } from "vitest";
import { factoryPreferenceProblem, FACTORY_USAGE_TTL_MS, matchingTurnRules } from "@pwragent/owner-core/turn-routing-engine";
import { parseTurnRoutingRule, type StoredTurnRoutingRule } from "@pwragent/shared/turn-routing";
import { PlanLimitStore } from "../app-server/plan-limit-store";
import { selectFactoryCoding } from "../factory-selection";
import { factoryCodingAccountRef, factoryUsage, type CodingOwner, type CodingRequest } from "../factory/factory-selection-policy";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { setupDigest } from "../settings/factory-project-automation";
import { usageAccountKey } from "../usage-account-identity";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";

const projectKey = "directory:/work";
const backend = "codex" as const;
const match = { projectKey, role: "investigation" };
const group = [{ backend, model: "alternate", reasoningEffort: "high" }];
const rule = { id: "temporary", match, set: {}, group, factory: { startsAt: 100, expiresAt: 200 } };

it("keeps a timed Factory preference out of ordinary turns even on a matching project", () => {
  const saved = { ...parseTurnRoutingRule(rule), version: 1 };
  expect(saved.factory).toEqual(rule.factory);
  expect(matchingTurnRules({ backend, ...match }, [saved])).toEqual([]);
});

it("never accepts an empty or reversed interval", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 100 }), expiresAt => {
    expect(() => parseTurnRoutingRule({ ...rule, factory: { startsAt: 100, expiresAt } })).toThrow();
  }));
});


const fixture = () => {
  let now = 100;
  const account = { accountId: "a".repeat(64), planType: "standard" };
  const backends = (["codex", "claude"] as const).map(kind => ({
    kind, available: true, account, capabilities: { startTurn: true, reviewRunner: true },
    launchpadOptions: { models: (kind === "codex" ? ["primary", "alternate"] : ["large[1m]"]).map(id => ({
      id, reasoningEfforts: ["high", "medium"], supportsReasoning: true, contextWindow: 1_000_000,
    })) },
  })) as unknown as BackendSummary[];
  let catalogs = 0;
  let readings = 0;
  const owner: CodingOwner = {
    listBackends: async () => { catalogs++; return { backends, fetchedAt: now }; },
    codexThreadProvider: () => undefined,
    factoryClaudeAccount: () => account.accountId,
    factoryReviewerSupported: kind => kind === "codex",
    factoryUsageWindows: () => {
      readings++;
      return [{ backend, account: usageAccountKey(account)!, plan: account.planType, observedAt: now,
        limit: { name: "rolling", resetAt: 500, usedPercent: 3 } }];
    },
  };
  const request: CodingRequest = {
    projectKey, backend, stepKind: "prompt", role: "investigation", threadId: "id", threadRef: "ref", planDigest: "plan",
    automation: { models: { investigation: "primary", fallback: "alternate", review: "primary" },
      modelOptions: { fallback: { reasoningEffort: "high" } }, paused: false, mode: "live",
      excludedThreadRefs: [], spendUsd: 4, turnMaxUsd: 2, repairAuthority: "ask" },
  };
  const stored = { ...parseTurnRoutingRule(rule), version: 1 };
  const choose = (rules: StoredTurnRoutingRule[] = [stored], authorize?: () => Promise<void>) =>
    selectFactoryCoding(request, owner, () => rules, () => now, authorize);
  return { owner, request, choose, stored, backends, account, time: (at: number) => { now = at; },
    counts: () => ({ catalogs, readings }) };
};

it("observes start inclusively and expiry exclusively, even during asynchronous admission", async () => {
  const f = fixture();
  for (const time of [99, 100, 199, 200]) {
    const decision = await f.choose(undefined, async () => f.time(time));
    expect(decision.effective?.model).toBe(time >= 100 && time < 200 ? "alternate" : "primary");
  }
  f.time(110);
  const rules = [f.stored];
  expect((await f.choose(rules, async () => { rules.length = 0; })).source).toBe("default");
});

it("selects the highest live eligible preference after cancellation, restart and time changes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("cancel", "save", "restart", "start", "before", "expire"),
    { minLength: 1, maxLength: 20, size: "max" }), async commands => {
    const f = fixture();
    let at = 100;
    let enabled = true;
    let rules = [f.stored, { ...f.stored, priority: 2, id: "higher", group: [{ backend, model: "unapproved" }] }];
    for (const cmd of commands) {
      if (cmd === "restart") rules = JSON.parse(JSON.stringify(rules));
      else if (cmd === "cancel" || cmd === "save") {
        enabled = cmd === "save";
        rules[0] = { ...f.stored, enabled };
      } else at = cmd === "before" ? 99 : cmd === "start" ? 100 : 200;
      f.time(at);
      const result = await f.choose(rules);
      expect(result.effective?.model).toBe(enabled && at === 100 ? "alternate" : "primary");
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("never infers reset from elapsed time, a low reading alone, or an invalid observation", () => {
  const window = "d".repeat(64);
  const resetAt = 2_000_000;
  const usage = { window, resetAt, condition: "after_reset" as const, belowPercent: 10 };
  const timed: StoredTurnRoutingRule = { ...fixture().stored, factory: { startsAt: 0, expiresAt: 5_000_000, usage } };
  const row = { backend, window, name: "rolling", observedAt: resetAt, resetAt: 4_000_000, usedPercent: 9 };
  const issue = (reading = row, now = resetAt) =>
    factoryPreferenceProblem(timed, { ...match, backend }, now, new Map([[window, reading]]));
  expect(issue()).toBeUndefined();
  expect(factoryPreferenceProblem(timed, { ...match, backend }, resetAt, new Map())).toMatch(/unavailable/);
  expect(issue({ ...row, observedAt: resetAt - 1 })).toMatch(/verified reset/);
  expect(issue(row, resetAt + FACTORY_USAGE_TTL_MS)).toMatch(/Stale/);
  expect(issue({ ...row, usedPercent: 10 })).toMatch(/threshold/);
  for (const invalid of [NaN, Infinity, -1, 101]) expect(issue({ ...row, usedPercent: invalid })).toMatch(/Invalid/);
  expect(issue({ ...row, observedAt: resetAt + 1 })).toMatch(/Invalid/);
  expect(issue({ ...row, resetAt })).toBeTruthy();
  timed.factory!.usage = { ...usage, condition: "until_reset" };
  expect(issue()).toMatch(/deadline/);
});

it("dates only unambiguous observed rows and drops them on account switch or restart", () => {
  let now = 300;
  const store = new PlanLimitStore({ now: () => now });
  const a = { name: "one", resetAt: 5000, usedPercent: 2 };
  const b = { ...a, name: "two" };
  const restored = new PlanLimitStore({ now: () => now });
  try {
    store.record("codex", { account: "a", limits: [a, b] });
    now++;
    store.record("codex", { account: "a", limits: [b], dated: true });
    expect(store.confirmedWindows("codex").map(row => row.observedAt).sort()).toEqual([300, 301]);
    restored.restore("codex", store.snapshot("codex")!);
    expect(restored.confirmedWindows("codex")).toEqual([]);
    store.record("codex", { account: "a", limits: [{ ...a, usedPercent: 1 }, a] });
    expect(store.confirmedWindows("codex").map(row => row.limit.name)).toEqual(["two"]);
    store.setAccount("codex", { account: "b" });
    expect(store.confirmedWindows("codex")).toEqual([]);
  } finally {
    store.close();
    restored.close();
  }
});

it("requires exact account, context and plan while keeping review independent of the Claude implementing session", async () => {
  const f = fixture();
  const { account, request, owner, backends } = f;
  const ref = factoryCodingAccountRef(backends[1]!);
  expect(ref).toBe(setupDigest(["claude", undefined, account.accountId, account.planType]));
  request.backend = "claude";
  request.automation.models.investigation = "large[1m]";
  request.automation.modelOptions!.investigation = { accountRef: ref, contextWindow: 1_000_000, reasoningEffort: "high" };
  expect((await f.choose()).effective).toMatchObject({ backend: "claude", factoryAccountId: account.accountId, reasoningEffort: "high" });
  owner.factoryClaudeAccount = () => account.accountId.slice(0, 16) + "c".repeat(48);
  expect((await f.choose()).source).toBe("held");
  owner.factoryClaudeAccount = () => undefined;
  expect((await f.choose()).source).toBe("held");
  request.stepKind = "review";
  request.role = "review";
  request.automation.models.review = "gpt-6.3-astra";
  backends[0]!.launchpadOptions!.models![0]!.id = "gpt-6.3-astra";
  expect((await f.choose()).effective?.backend).toBe("codex");
  request.automation.models.review = "large[1m]";
  expect((await f.choose()).diagnostics.join()).toMatch(/independent/);
  const row = owner.factoryUsageWindows()[0]!;
  for (const [key, plan, count] of [[account.accountId.slice(0, 16), "standard", 1],
    ["other", "standard", 0], [account.accountId.slice(0, 16), "other", 0]] as const) {
    owner.factoryUsageWindows = () => [{ ...row, backend: "claude", account: key, plan }];
    expect(factoryUsage(owner, backends).size).toBe(count);
  }
  owner.factoryUsageWindows = () => [{ ...row, account: "different" }];
  expect(factoryUsage(owner, backends).size).toBe(0);
});

it.each([32, 64, 128])("takes one catalog and usage snapshot for %i preferences", async count => {
  const f = fixture();
  const window = setupDigest([factoryCodingAccountRef(f.backends[0]!), "\u0000rolling"]);
  const usage = { window, condition: "below" as const, belowPercent: 4, resetAt: 500 };
  const rules = Array.from({ length: count }, (_, i) => ({ ...f.stored, id: String(i),
    factory: { ...rule.factory, usage }, group: [{ backend, model: i ? "other" : "alternate" }], priority: i }));
  const decision = await f.choose(rules);
  expect(decision.skipped).toHaveLength(count - 1);
  expect(decision.source).toBe("rule");
  expect(f.counts()).toEqual({ catalogs: 1, readings: 1 });
});

it("does not redirect a pinned Codex provider, inherit foreign efforts or spend without approval", async () => {
  const f = fixture();
  f.owner.codexThreadProvider = () => "other";
  expect((await f.choose()).source).toBe("held");
  f.owner.codexThreadProvider = () => undefined;
  f.request.automation.modelOptions!.fallback = { reasoningEffort: "medium" };
  expect((await f.choose()).effective?.model).toBe("primary");
  f.request.automation.modelOptions!.fallback = { reasoningEffort: "high", contextWindow: 200_000 };
  expect((await f.choose()).source).toBe("default");
  f.request.automation.modelOptions!.fallback = { reasoningEffort: "high", accountRef: "other" };
  expect((await f.choose()).source).toBe("default");
  f.request.automation.turnMaxUsd = undefined;
  expect((await f.choose()).source).toBe("held");
  f.request.automation.turnMaxUsd = 10;
  expect((await f.choose()).source).toBe("held");
  f.request.automation.turnMaxUsd = 1;
  f.request.automation.excludedThreadRefs.push(f.request.threadRef);
  expect((await f.choose()).source).toBe("held");
  f.request.automation.excludedThreadRefs = [];
  f.backends[0]!.account = undefined;
  expect((await f.choose()).source).toBe("held");
});

it.each(["investigation", "repair"] as const)("claims the first compatible attested %s row on a pinned Claude thread", async role => {
  const f = fixture();
  const { request, backends, owner } = f;
  request.role = role;
  request.stepKind = role === "repair" ? "review" : "prompt";
  request.backend = "claude";
  request.automation.models[role] = "primary";
  const alternate = { backend: "claude" as const, model: "large[1m]", accountRef: factoryCodingAccountRef(backends[1]!)!,
    reasoningEffort: "high", contextWindow: 1_000_000 };
  request.automation.modelOptions![role] = { alternatives: [alternate] };
  expect((await f.choose([])).effective).toMatchObject({ slot: role, backend: "claude", model: alternate.model, reasoningEffort: "high" });
  owner.factoryClaudeAccount = () => undefined;
  expect((await f.choose([])).effective).toBeUndefined();
  owner.factoryClaudeAccount = () => f.account.accountId;
  alternate.accountRef = "f".repeat(64);
  expect((await f.choose([])).effective).toBeUndefined();
});

it.each([
  ["gpt-6.2-sol", "low", false], ["gpt-6.2-sol", "medium", false], ["gpt-6.1", "high", false],
  ["gpt-6.2-sol", "high", true], ["gpt-6.3-astra", "high", true],
] as const)("enforces the independent review floor on %s %s", async (model, reasoningEffort, eligible) => {
  const f = fixture();
  const { request, backends } = f;
  const offered = backends[0]!.launchpadOptions!.models![0]!;
  Object.assign(offered, { id: model, reasoningEfforts: ["low", "medium", "high"] });
  request.role = "review";
  request.stepKind = "review";
  request.automation.models.review = model;
  request.automation.modelOptions!.review = { reasoningEffort };
  expect(Boolean((await f.choose([])).effective)).toBe(eligible);
});

it.each([true, false])("never interprets a Factory choice as human dispatch on Antigravity (restricted=%s)", async restricted => {
  const f = fixture();
  const kind = "acp:antigravity";
  const acp = structuredClone(f.backends[0]!);
  acp.kind = kind;
  acp.launchpadOptions!.models = [{ ...acp.launchpadOptions!.models![0]!, id: "gemini-pro" }];
  f.backends.push(acp);
  f.request.backend = kind;
  const alternate = { backend: kind, model: "gemini-pro", accountRef: factoryCodingAccountRef(acp)!, reasoningEffort: "high" };
  f.request.automation.modelOptions!.investigation = { alternatives: [alternate] };
  setProviderAutomationPoliciesResolver(() => restricted ? {
    [kind]: { provider: kind, mode: "require_human_dispatch" },
  } : undefined);
  try {
    const result = await f.choose([]);
    if (restricted) {
      expect(result.effective).toBeUndefined();
      expect(result.diagnostics.join()).toContain("human dispatch");
    } else expect(result.effective).toMatchObject(alternate);
  } finally {
    setProviderAutomationPoliciesResolver(undefined);
  }
});

it.each([32, 64, 128])("resolves ordered choices once for %i rules", async count => {
  const f = fixture();
  const alternate = { backend, model: "alternate", accountRef: factoryCodingAccountRef(f.backends[0]!)!, reasoningEffort: "high" };
  f.request.automation.modelOptions!.investigation = { alternatives: [alternate] };
  f.request.automation.models.investigation = "missing";
  delete f.request.automation.models.fallback;
  const preferences = Array.from({ length: count }, (_, i) => ({ ...f.stored, id: String(i),
    group: [{ backend, model: "unapproved" }], priority: i }));
  const decision = await f.choose(preferences);
  expect(decision.effective).toMatchObject(alternate);
  expect(decision.chosenIndex).toBe(1);
  expect(decision.skipped).toHaveLength(count + 1);
  expect(f.counts()).toEqual({ catalogs: 1, readings: 0 });
});

it("binds the capped owner cost to the selected role, including alternatives", () => {
  const { setup: { automation } } = automaticFixture();
  automation.modelOptions = { repair: { alternatives: [{ model: "strong", accountRef: "a", backend: "claude" }] } };
  expect(approvedTurnCost(automation, "repair", "strong")).toBe(2);
  expect(approvedTurnCost(automation, "review", "strong")).toBeUndefined();
});
