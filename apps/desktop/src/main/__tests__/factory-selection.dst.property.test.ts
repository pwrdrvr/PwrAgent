import fc from "fast-check";
import { ModelStartRefused } from "@pwragent/owner-core/ordered-model-dispatch";
import { expect, it } from "vitest";
import type { FactorySelection, TurnRouteContext, TurnRouteDecision } from "@pwragent/shared/turn-routing";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { TurnRoutingService } from "../turn-routing";
import { buildTurnRoutingTools } from "../agent-tools/pwragent-turn-routing-agent-tools";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const context: TurnRouteContext = { backend: "codex", callerKind: "workflow", stepKind: "agent_turn", provenance: "forge" };
const members = Array.from({ length: 16 }, (_, i) => ({ backend: "codex" as const, model: "m" + i }));
const selection: FactorySelection = {
  model: { kind: "group", members: members.slice(0, 3) },
  worker: { kind: "unassigned" }, reason: "Review changes",
};
function fixture(load: () => Promise<{ id: string }[]>, fastAllowed = false) {
  const receipts: TurnRouteDecision[] = [];
  const service = new TurnRoutingService({
    list: () => [], get: () => undefined, delete: () => false,
    upsert: () => { throw Error(); }, record: decision => receipts.push(decision),
  }, undefined, async () => ({ models: await load() }), () => fastAllowed);
  const router = new AgentToolRouter(buildTurnRoutingTools({ service, access: async () => "full-access" }));
  const preview = (value: unknown) => router.handleMcpToolCall({
    backend: "codex", threadId: "agent", turnId: "active", tool: "routing_rule_test", args: { context, selection: value },
  });
  return { service, receipts, preview };
}

it("rechecks the second choice after preview and blocks before spend when all choices disappear", async () => {
  let offered = ["m1", "m2"];
  const { service, receipts, preview } = fixture(async () => offered.map(id => ({ id })));
  const dry = await preview(selection);
  expect(dry.structuredContent).toMatchObject({ trace: { chosenIndex: 1 }, effective: { model: "m1" } });
  const tags = { callerKind: "workflow" };
  const first = await service.prepareSelection(tags, context, selection);
  expect(receipts).toHaveLength(0);
  offered = ["m2"];
  const request = { backend: "codex" as const, threadId: "t", routing: tags };
  expect(await service.route(request, first)).toMatchObject({ model: "m2" });
  expect(receipts[0]?.trace).toMatchObject({ chosenIndex: 2, hops: [0, 1, 2], requested: selection });
  offered = [];
  await expect(service.route(request, first)).rejects.toThrow(/eligible/);
  expect(receipts[1]?.trace?.skipped).toHaveLength(3);
  expect(receipts[0]?.trace?.chosenIndex).toBe(2);
  expect(dry.structuredContent).toMatchObject({ trace: { chosenIndex: 1 } });
});

it("attempts each effective provider request once across fast and priority aliases", async () => {
  const { service } = fixture(async () => [{ id: "m0", supportsFast: true }, { id: "m1" }], true);
  const tags = { callerKind: "workflow" };
  const first = await service.prepareSelection(tags, context, { model: { kind: "group", members: [
    { ...members[0]!, serviceTier: "fast" }, { ...members[0]!, serviceTier: "priority" }, members[1]!,
  ] } });
  const attempts: (string | undefined)[] = [];
  await service.startSelected(tags, "t", undefined, async () => {
    const actual = await service.route({ backend: "codex", threadId: "t", routing: tags }, first);
    attempts.push(actual.model);
    if (actual.model === "m0") throw new ModelStartRefused("overloaded");
  });
  expect(attempts).toEqual(["m0", "m1"]);
});

it("rejects conflicting selectors and secret-like fields even in a tail member", async () => {
  const { preview } = fixture(async () => [{ id: "m0" }]);
  for (const model of [{ ...selection.model, name: "plan" },
    { kind: "group", members: [members[0], { ...members[1], apiKeyId: "sk-private" }] }]) {
    const response = await preview({ model });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response)).not.toContain("sk-private");
  }
});

it("isolates concurrent catalog snapshots and reads each backend once per phase", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 16 }), async (scheduler, offset) => {
    let reads = 0;
    const { service } = fixture(() => {
      const index = reads++ === 0 ? offset : 16 - offset;
      return scheduler.schedule(Promise.resolve(members.slice(index).map(({ model }) => ({ id: model }))), "catalog");
    });
    const spec: FactorySelection = { model: { kind: "group", members } };
    const pending = [service.preview(context, undefined, [], spec), service.admitSelection({ context, selection: spec }, "t").catch(() => undefined)];
    let done = false;
    const result = Promise.all(pending).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [preview, dispatch] = await result;
    expect(preview?.trace?.chosenIndex).toBe(offset === 16 ? undefined : offset);
    expect(dispatch?.trace?.chosenIndex).toBe(offset === 0 ? undefined : 16 - offset);
    expect(reads).toBe(2);
  }), { numRuns: dstRunCount(20) });
});

it.each([4, 8, 16])("uses one catalog read to reject %i members", async size => {
  let reads = 0;
  const { service } = fixture(async () => { reads++; return []; });
  const decision = await service.preview(context, undefined, [], { model: { kind: "group", members: members.slice(0, size) } });
  expect(decision.trace?.skipped).toHaveLength(size);
  expect(reads).toBe(1);
});

it("uses lightweight fallback for an effort-only profile and rejects a flagship-only catalog", async () => {
  const request = { backend: "codex" as const, callerKind: "script", stepKind: "prompt" };
  const rules = [{ id: "economy", version: 1, priority: 0, enabled: true,
    match: { selector: "helper" }, set: { reasoningEffort: "low" } }];
  let ids = ["flagship", "gpt-mini"];
  const { service } = fixture(async () => ids.map(id => ({
    id, current: id === "flagship", supportsReasoning: true, reasoningEfforts: ["low"],
  })));
  const profile = { model: { kind: "profile", name: "helper" } } as const;
  const dry = await service.preview(request, undefined, rules, profile);
  expect(dry.effective.model).toBe("gpt-mini");
  expect(dry.selection?.modelSource).toBe("catalog");
  expect(dry.trace).toMatchObject({ source: "provider", defaults: { provider: { model: "gpt-mini" } } });
  ids = ["flagship"];
  expect((await service.preview(request, undefined, rules, profile)).auditReason).toBe("rejected");
});

it("keeps project limits matched against the worker request when the group replaces its model", async () => {
  const { service } = fixture(async () => [{ id: "dest", supportsReasoning: true, reasoningEfforts: ["low", "high"] }]);
  const projectKey = "directory:/B";
  const limit = { id: "limit", version: 1, priority: 20, enabled: true,
    match: { projectKey, model: "orig" }, set: { reasoningEffort: "low" } };
  const group = { id: "group", version: 7, priority: 10, enabled: true, match: { selector: "named" },
    group: [{ backend: "codex" as const, model: "dest", reasoningEffort: "high" }], set: {} };
  const profile = { model: { kind: "profile", name: "named" } } as const;
  const request = { ...context, model: "orig", projectKey };
  const result = await service.preview(request, undefined, [limit, group], profile);
  expect(result.effective).toMatchObject({ model: "dest", reasoningEffort: "low" });
  expect(result.matchedRuleIds).toEqual(["limit", "group"]);
  const raised = await service.preview(request, undefined, [
    { ...limit, set: { reasoningEffort: "high" } },
    { ...group, group: [{ backend: "codex", model: "dest", reasoningEffort: "low" }] },
  ], profile);
  expect(raised.auditReason).toBe("rejected");
});

it("uses the profile destination's default effort without overriding explicit effort", async () => {
  const { service } = fixture(async () => [
    { id: "first", current: true, supportsReasoning: true, reasoningEfforts: ["high"], defaultReasoningEffort: "high" },
    { id: "second", supportsReasoning: true, reasoningEfforts: ["low"], defaultReasoningEffort: "low" },
  ]);
  const profile = { model: { kind: "profile", name: "named" } } as const;
  const rules = [{ id: "dest", version: 1, priority: 10, enabled: true, match: { selector: "named" }, set: { model: "second" } }];
  const result = await service.preview(context, undefined, rules, profile);
  expect(result.effective).toMatchObject({ model: "second", reasoningEffort: "low" });
  const explicit = await service.preview({ ...context, reasoningEffort: "high" }, undefined, rules, profile);
  expect(explicit.auditReason).toBe("rejected");
});

it("checks a project reduction against the selected model's default when the worker omitted effort", async () => {
  const { service } = fixture(async () => [
    { id: "first", current: true, supportsReasoning: true, reasoningEfforts: ["minimal"], defaultReasoningEffort: "minimal" },
    { id: "second", supportsReasoning: true, reasoningEfforts: ["low", "high"], defaultReasoningEffort: "high" },
  ]);
  const profile = { model: { kind: "profile", name: "named" } } as const;
  const projectKey = "directory:/B";
  const rules = [
    { id: "limit", version: 1, priority: 20, enabled: true, match: { projectKey }, set: { reasoningEffort: "low" } },
    { id: "dest", version: 1, priority: 10, enabled: true, match: { selector: "named" }, set: { model: "second" } },
  ];
  const result = await service.preview({ ...context, projectKey }, undefined, rules, profile);
  expect(result.effective).toMatchObject({ model: "second", reasoningEffort: "low" });
});

it("credits the group rule and keeps a lower priority catch-all out of the selected tuple", async () => {
  const { service } = fixture(async () => [{ id: "m1" }, { id: "other" }]);
  const rules = [{ id: "group", version: 7, priority: 10, enabled: true, match: { selector: "named" },
    group: members.slice(0, 2), set: {} }];
  const profile = { model: { kind: "profile", name: "named" } } as const;
  const winner = await service.preview(context, undefined, rules, profile);
  expect.soft(winner.selection).toMatchObject({ modelSource: "rule", chosen: [{ id: "group", version: 7 }] });
  const lower = { id: "catch", version: 8, priority: 0, enabled: true, match: {}, set: { model: "other" } };
  const result = await service.preview(context, undefined, [...rules, lower], profile);
  expect(result).toMatchObject({ effective: { model: "m1" }, trace: { chosenIndex: 1 } });
});

it("never queries a restricted or unsupported helper before trying the next member", async () => {
  const reads: string[] = [];
  const { service } = fixture(async () => { reads.push("read"); return [{ id: "m0" }]; });
  setProviderAutomationPoliciesResolver(() => ({
    "acp:grok": { provider: "acp:grok", mode: "require_human_dispatch" },
  }));
  try {
    const dry = await service.preview({ backend: "codex", callerKind: "script", stepKind: "prompt" }, undefined, [], {
      model: { kind: "group", members: [
        { backend: "claude", model: "m0" }, { backend: "acp:grok", model: "m0" }, members[0]!,
      ] },
    });
    expect(dry.trace?.chosenIndex).toBe(2);
    expect(reads).toHaveLength(1);
  } finally {
    setProviderAutomationPoliciesResolver(undefined);
  }
});

it("records UltraFast as a separate service tier with fast mode off", async () => {
  const { service, receipts } = fixture(async () => [{ id: "m0", serviceTiers: ["ultrafast"] }], true);
  const tags = { callerKind: "workflow" };
  const first = await service.prepareSelection(tags, context, {
    model: { kind: "concrete", target: { ...members[0]!, serviceTier: "ultrafast" } },
  });
  const actual = await service.route({ routing: tags, backend: "codex", threadId: "t" }, first);
  expect(actual).toMatchObject({ fastMode: false, serviceTier: "ultrafast" });
  expect(receipts[0]?.effective.fastMode).toBe(actual.fastMode);
});
