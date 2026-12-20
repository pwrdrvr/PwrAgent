import fc from "fast-check";
import { expect, it } from "vitest";
import { ModelStartRefused } from "@pwragent/owner-core/ordered-model-dispatch";
import type { FactoryModel, TurnRouteDecision } from "@pwragent/shared/turn-routing";
import { TurnRoutingService } from "../turn-routing";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const context = { backend: "codex", callerKind: "workflow" } as const;
const members: FactoryModel[] = Array.from({ length: 16 }, (_, i) => ({ backend: "codex", model: "m" + i }));

async function fixture(group: FactoryModel[], read: () => Promise<{ id: string }[]>) {
  const receipts: TurnRouteDecision[] = [];
  const service = new TurnRoutingService({
    list: () => [], get: () => undefined, delete: () => false,
    upsert: () => { throw Error(); }, record: decision => receipts.push(decision),
  }, undefined, async () => ({ models: await read() }), () => true);
  const tags = { callerKind: "workflow" };
  await service.prepareSelection(tags, context, { model: { kind: "group", members: group } });
  const route = () => service.route({ backend: "codex", routing: tags, threadId: "t" }, {});
  return { service, tags, receipts, route };
}

it.each([4, 8, 16])("calls each of %i refused models once, without rescanning earlier candidates", async n => {
  const group = members.slice(0, n);
  let reads = 0;
  const { service, tags, receipts, route } = await fixture(group, async () => {
    reads++;
    return group.map(({ model }) => ({ id: model }));
  });
  const calls: string[] = [];
  const run = () => service.startSelected(tags, "t", undefined, async () => {
    calls.push((await route()).model!);
    throw new ModelStartRefused("overloaded");
  });
  await expect(run()).rejects.toBeInstanceOf(ModelStartRefused);
  await expect(run()).rejects.toThrow(/claimed/);
  expect(calls).toEqual(group.map(m => m.model));
  expect(reads).toBe(n + 1);
  expect(receipts).toHaveLength(n + 1);
  expect(receipts.slice(0, n).flatMap(r => r.trace?.hops)).toEqual(group.map((_, index) => index));
  expect(receipts.at(-1)?.trace?.stopped).toBe("exhausted");
});

it("refuses cross-harness resumption and revisiting a rejected model after catalog churn", async () => {
  const group = [members[0]!, members[1]!, { backend: "claude" as const, model: "m2" }, members[3]!];
  let offered = ["m1", "m2", "m3"];
  const { service, tags, receipts, route } = await fixture(group, async () => offered.map(id => ({ id })));
  const calls: string[] = [];
  await service.startSelected(tags, "t", undefined, async () => {
    calls.push((await route()).model!);
    if (calls.length === 1) {
      offered = ["m0", "m2", "m3"];
      throw new ModelStartRefused("overloaded");
    }
  });
  expect(calls).toEqual(["m1", "m3"]);
  expect(receipts[0]?.trace?.skipped).toMatchObject([{ index: 0 }]);
  expect(receipts.at(-1)?.trace?.skipped).toMatchObject([
    { index: 0, target: { model: "m0" } }, { index: 2, reason: "Backend is pinned to this worker." },
  ]);
});

it("stops at cancellation, uncertain work or acceptance under scheduled refusals", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 5 }),
    fc.constantFrom("accepted", "unknown", "cancel"), async (scheduler, refused, outcome) => {
      const group = members.slice(0, 6);
      const catalog = group.map(m => ({ id: m.model }));
      const controller = new AbortController();
      const { signal } = controller;
      let preview = true;
      const { service, route, tags } = await fixture(group, () => preview ? Promise.resolve(catalog)
        : scheduler.schedule(Promise.resolve(catalog), "catalog"));
      preview = false;
      const calls: string[] = [];
      let cancelledAt = Infinity;
      let done = false;
      const run = service.startSelected(tags, "t", signal, async () => {
        const next = await route();
        signal.throwIfAborted();
        calls.push(next.model!);
        if (outcome === "cancel" && calls.length === 1) {
          void scheduler.schedule(Promise.resolve(), "cancel").then(() => {
            cancelledAt = calls.length;
            controller.abort();
          });
        }
        await scheduler.schedule(Promise.resolve(), "provider");
        if (calls.length <= refused) throw new ModelStartRefused("overloaded");
        if (outcome === "unknown") throw Error("Rate limited after work");
        return "accepted";
      }).catch(() => "stopped").finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done && !scheduler.count());
      expect(calls).toEqual(group.slice(0, Math.min(refused + 1, cancelledAt)).map(m => m.model));
      expect(await run).toBe(outcome === "accepted" || (outcome === "cancel" && cancelledAt > refused) ? "accepted" : "stopped");
    }), { numRuns: dstRunCount(18) });
});

it("does not use a newly edited group as continuation authority", async () => {
  let rule = { id: "route", priority: 1, version: 1, enabled: true, match: { selector: "live" },
    set: {}, group: members.slice(0, 2) };
  const receipts: TurnRouteDecision[] = [];
  const service = new TurnRoutingService({
    list: () => [rule], get: () => rule, delete: () => false, upsert: () => rule,
    record: decision => receipts.push(decision),
  }, undefined, async () => ({ models: members.map(m => ({ id: m.model })) }), () => true);
  const tags = { callerKind: "workflow" };
  await service.prepareSelection(tags, context, { model: { kind: "profile", name: "live" } });
  const attempted: string[] = [];
  await expect(service.startSelected(tags, "t", undefined, async () => {
    const selected = await service.route({ backend: "codex", routing: tags, threadId: "t" }, {});
    attempted.push(selected.model!);
    rule = { ...rule, version: 2, group: members.slice(3, 5) };
    throw new ModelStartRefused("overloaded");
  })).rejects.toThrow(/group changed/);
  expect(attempted).toEqual(["m0"]);
  expect(receipts.at(-1)?.trace).toMatchObject({ stopped: "blocked", failures: [{ index: 0 }] });
});
