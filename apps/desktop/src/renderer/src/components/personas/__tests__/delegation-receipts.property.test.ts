import fc from "fast-check";
import { expect, it } from "vitest";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import { delegationDismissed, delegationNeedsLook, delegationReceiptKey, delegationSettled } from "../delegation-receipts";

const worker = { backend: "codex", threadId: "worker", turnId: "turn" } as const;
const statuses = ["submitting", "queued", "running", "completed", "failed", "interrupted", "uncertain"];
const task = fc.record({
  status: fc.constantFrom(...statuses),
  deliveryState: fc.constantFrom(undefined, "none" as const, "pending" as const, "submitting" as const,
    "delivered" as const, "failed" as const, "uncertain" as const),
  child: fc.constantFrom(undefined, statuses[2], statuses[3]),
}).map(({ status, deliveryState, child }): PersonaTaskSummary => ({
  id: "dispatch:one", title: "Task", startedAt: 1, status, deliveryState, child: worker,
  ...(child ? { children: [{ id: "sub", title: "Sub", startedAt: 1, status: child }] } : {}),
}));

it("lets go only of work that ended and whose result has nowhere left to go", () => {
  fc.assert(fc.property(task, (item) => {
    const underWay = ["submitting", "queued", "running"].includes(item.status)
      || ["pending", "submitting"].includes(item.deliveryState ?? "") || item.children?.[0].status === "running";
    expect(delegationSettled(item)).toBe(!underWay);
    const clean = item.status === "completed" && !["failed", "uncertain"].includes(item.deliveryState ?? "");
    expect(delegationNeedsLook(item)).toBe(!clean);
  }), { numRuns: 100 });
});

it("shows a dismissed result again only if it ends differently or loses its delivery", () => {
  fc.assert(fc.property(task, task, (before, after) => {
    const dismissed = new Set([delegationReceiptKey(before)]);
    const trouble = ({ deliveryState }: PersonaTaskSummary) =>
      deliveryState === "failed" || deliveryState === "uncertain" ? deliveryState : undefined;
    const news = (before.status === "completed") !== (after.status === "completed")
      || Boolean(trouble(after)) && trouble(after) !== trouble(before);
    expect(delegationDismissed(after, dismissed)).toBe(!news);
  }), { numRuns: 100 });
});

// The record of the turn outlives its dispatch in the owner's list. It has its
// own id, no delivery state, and "timeout" where the dispatch says "failed".
it("keeps a result dismissed once only the record of its turn is listed", () => {
  fc.assert(fc.property(task, (item) => {
    const status = item.status === "failed" ? "timeout" : item.status;
    const record: PersonaTaskSummary = { ...item, id: "edge", status, deliveryState: undefined };
    expect(delegationDismissed(record, new Set([delegationReceiptKey(item)]))).toBe(true);
  }), { numRuns: 100 });
});
