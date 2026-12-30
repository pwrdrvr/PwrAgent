import fc from "fast-check";
import { expect, it } from "vitest";
import { resolveFactoryProjectAutomation, type FactoryLocalItem, type FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { changeLaunchModel, launchThreads } from "../factory-launch-policy";
import { stageTurnLink } from "../factory-stage-link";

const reference = "pwragent://thread/one?backend=codex";

it("opens the exact managed review when the turn has no ordinary message", async () => {
  const id = "managed-review:independent:result";
  const link = await stageTurnLink(async () => ({
    threadId: "one", backend: "codex", fetchedAt: 1,
    replay: {
      messages: [], entries: [
        { type: "review", id: "other", review: "", turn: { id: "earlier" } },
        { type: "review", id, review: "Check rounding", turn: { id: "independent" } },
      ],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  }), reference, "independent", () => true);
  expect(link).toBe(reference + "&messageId=" + encodeURIComponent(id));
});

it("never inherits a cost guarantee across a role change, including a fallback change", () => {
  fc.assert(fc.property(
    fc.constantFrom(...(["decision", "investigation", "repair", "review", "fallback"] as const)),
    fc.nat(200),
    fc.constantFrom("capped" as const, "unlimited" as const),
    (role, bound, codingBudgetMode) => {
      const automation = { ...resolveFactoryProjectAutomation(), jevMaxUsd: 0, turnMaxUsd: bound, codingBudgetMode };
      const changed = changeLaunchModel({
        tracked: true, daily: "3", turn: String(bound), codingBudgetMode, jev: "0", ready: false, steps: [], automation, attest: true,
      }, role, "another");
      expect([changed.turn, changed.jev, changed.attest, changed.codingBudgetMode]).toEqual(["", "", false, "capped"]);
      expect(changed.automation.turnMaxUsd).toBeUndefined();
      expect(changed.automation.jevMaxUsd).toBeUndefined();
      expect(changed.automation.codingBudgetMode).toBeUndefined();
    },
  ));
});

it("uses one indexed pass and lists each owner reference once even when peers repeat rows", () => {
  const names = fc.array(fc.integer({ min: 0, max: 24 }), { maxLength: 48, size: "max" }).map((ids) => ids.map(String));
  fc.assert(fc.property(names, names, names, (eligible, excluded, refs) => {
    let visits = 0;
    const items = refs.map((ref) => ({
      get projectKey() { visits++; return "p"; }, threadRef: ref,
    } as FactoryLocalItem));
    const saved = { projectKey: "p", eligibleThreadRefs: eligible, automation: resolveFactoryProjectAutomation() } as FactoryProjectSetupSnapshot;
    const result = launchThreads(saved, items, excluded);
    const expected = [...eligible, ...excluded, ...refs].filter((ref, i, all) => all.indexOf(ref) === i);
    expect(result.map(({ ref }) => ref)).toEqual(expected);
    expect(result.filter((row) => row.excluded).map((row) => row.ref)).toEqual(expected.filter((ref) => excluded.includes(ref)));
    expect(visits).toBe(refs.length);
  }));
});

it("fences a late transcript page after changing the active trace", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 0, max: 4 }), async (scheduler, target) => {
    let active = true;
    let reads = 0;
    const link = stageTurnLink(async (request) => {
      expect(request.viewOnly).toBe(true);
      expect(request.countsAsActivity).toBe(false);
      const page = reads++;
      return scheduler.schedule(Promise.resolve({
        threadId: "one", backend: "codex" as const, fetchedAt: 1,
        replay: {
          messages: [],
          entries: [{ type: "message" as const, role: "assistant" as const, text: "", id: "msg-" + page, turn: { id: "turn-" + page } }],
          pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: String(page) },
        },
      }), "page");
    }, reference, "turn-" + target, () => active);
    const close = scheduler.schedule(Promise.resolve(), "close").then(() => { active = false; });
    await scheduler.waitAll();
    const result = await link;
    await close;
    const events = scheduler.report().map((event) => event.label);
    const firstClose = events.indexOf("close");
    expect(result).toBe(firstClose > target ? reference + "&messageId=msg-" + target : undefined);
    expect(reads).toBeLessThanOrEqual(Math.min(firstClose + 1, target + 1));
  }), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});

it("reads self-qualified history locally and routes only an owning peer through federation", async () => {
  const id = "pwr_00000000-0000-4000-a000-000000000042";
  const qualified = reference + "&instanceId=" + id;
  for (const peer of [undefined, id]) {
    const link = await stageTurnLink(async (request) => {
      expect(request.federationTarget).toEqual(peer ? { scope: "remote", instanceId: id } : undefined);
      return {
        threadId: "one", backend: "codex", fetchedAt: 1,
        replay: {
          messages: [], entries: [{ type: "message", role: "assistant", text: "", id: "msg", turn: { id: "turn" } }],
          pagination: { supportsPagination: true, hasPreviousPage: false },
        },
      };
    }, qualified, "turn", () => true, peer);
    expect(link).toBe((peer ? qualified : reference) + "&messageId=msg");
  }
  const otherPeer = "pwr_00000000-0000-4000-a000-000000000043";
  expect(await stageTurnLink(async () => {
    throw new Error("Mismatched owner should not receive a read");
  }, qualified, "turn", () => true, otherPeer)).toBeUndefined();
});
