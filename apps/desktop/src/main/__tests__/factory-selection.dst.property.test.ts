import fc from "fast-check";
import { expect, it } from "vitest";
import type { FactorySelection, TurnRouteContext, TurnRouteDecision } from "@pwragent/shared/turn-routing";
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
function fixture(load: () => Promise<{ id: string }[]>) {
  const receipts: TurnRouteDecision[] = [];
  const service = new TurnRoutingService({
    list: () => [], get: () => undefined, delete: () => false,
    upsert: () => { throw Error(); }, record: decision => receipts.push(decision),
  }, undefined, async () => ({ models: await load() }), () => false);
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
