import fc from "fast-check";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import { delegationDismissed, delegationNeedsLook, delegationReceiptKey, delegationSettled } from "../delegation-receipts";
import { receiptKey, useDismissedReceipts } from "../dismissed-receipts";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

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

it("remembers dismissals across reloads, one per subject, as a map would", () => {
  const command = fc.oneof(
    fc.record({ kind: fc.constant("dismiss" as const), of: fc.array(fc.tuple(fc.nat(4), fc.nat(2)), { minLength: 1, maxLength: 3 }) }),
    fc.record({ kind: fc.constant("restore" as const), of: fc.tuple(fc.nat(4), fc.nat(2)) }),
    fc.record({ kind: fc.constant("reload" as const) }),
  );
  fc.assert(fc.property(fc.array(command, { maxLength: 12 }), (commands) => {
    window.localStorage.clear();
    const mount = () => renderHook(() => useDismissedReceipts("test"));
    let view = mount();
    // A second window over the same profile hears of every change.
    const other = mount();
    const model = new Map<number, number>();
    for (const entry of commands) {
      if (entry.kind === "reload") {
        view.unmount();
        view = mount();
      } else if (entry.kind === "restore") {
        act(() => view.result.current.restore(receiptKey(String(entry.of[0]), entry.of[1])));
        model.delete(entry.of[0]);
      } else {
        const once = new Map(entry.of);
        act(() => view.result.current.dismiss(...Array.from(once, ([subject, version]) => receiptKey(String(subject), version))));
        for (const [subject, version] of once) model.set(subject, version);
      }
      const expected = Array.from(model, ([subject, version]) => receiptKey(String(subject), version)).sort();
      expect([...view.result.current.dismissed].sort()).toEqual(expected);
      expect([...other.result.current.dismissed].sort()).toEqual(expected);
    }
    view.unmount();
    other.unmount();
  }), { numRuns: 40 });
});

it("keeps the dismissals an earlier release stored", () => {
  const legacy = JSON.stringify(["setup", 7, "denied", null, false, false, false]);
  window.localStorage.setItem("test", JSON.stringify([legacy, "not json", 4]));
  const { result } = renderHook(() => useDismissedReceipts("test"));
  expect(result.current.dismissed.has(receiptKey("setup", 7, "denied", null, false, false, false))).toBe(true);
  act(() => result.current.dismiss(receiptKey("other", 1)));
  expect(result.current.dismissed.has(legacy)).toBe(true);
});
