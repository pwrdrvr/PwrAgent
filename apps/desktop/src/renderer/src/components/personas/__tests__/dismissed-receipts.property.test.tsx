import fc from "fast-check";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { receiptKey, useDismissedReceipts } from "../dismissed-receipts";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

it("remembers dismissals across reloads, one per subject, as a map would", () => {
  const command = fc.oneof(
    fc.record({ kind: fc.constant("dismiss" as const), of: fc.array(fc.tuple(fc.nat(4), fc.nat(2)), { minLength: 1, maxLength: 3 }) }),
    fc.record({ kind: fc.constant("restore" as const), of: fc.tuple(fc.nat(4), fc.nat(2)) }),
    fc.record({ kind: fc.constant("reload" as const) }),
  );
  fc.assert(fc.property(fc.array(command, { minLength: 6, maxLength: 24, size: "max" }), (commands) => {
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
  }), { numRuns: 5 });
});

it("keeps the dismissals an earlier release stored", () => {
  const legacy = JSON.stringify(["setup", 7, "denied", null, false, false, false]);
  window.localStorage.setItem("test", JSON.stringify([legacy, "not json", 4]));
  const { result } = renderHook(() => useDismissedReceipts("test"));
  expect(result.current.dismissed.has(receiptKey("setup", 7, "denied", null, false, false, false))).toBe(true);
  act(() => result.current.dismiss(receiptKey("other", 1)));
  expect(result.current.dismissed.has(legacy)).toBe(true);
});
