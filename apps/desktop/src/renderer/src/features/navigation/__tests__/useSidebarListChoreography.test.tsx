import { renderHook } from "@testing-library/react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { describe, expect, it, vi } from "vitest";
import type { ListDepartureReason } from "../list-departure-motion";
import { useSidebarLeavingState } from "../useSidebarListChoreography";

function thread(id: string, updatedAt: number): NavigationThreadSummary {
  return { id, source: "codex", updatedAt, inbox: { inInbox: false } } as unknown as NavigationThreadSummary;
}

describe("useSidebarLeavingState", () => {
  it("does not wake every row when a streamed update leaves the leaving reasons as they were", () => {
    const leavingKeys = ["codex:a"];
    const leavingReasonsRef = { current: new Map<string, ListDepartureReason>() as ReadonlyMap<string, ListDepartureReason> };
    const view = renderHook((props: { threads: NavigationThreadSummary[] }) => useSidebarLeavingState({
      leavingKeys,
      latestThreads: props.threads,
      matcher: undefined,
      heldFilter: undefined,
      leavingReasonsRef,
    }), { initialProps: { threads: [thread("a", 1), thread("b", 1)] } });
    const store = view.result.current.leavingStore;
    expect(store.get("codex:a")).toBe("read");
    const listener = vi.fn();
    store.subscribe(listener);

    // Thread b streams: new thread objects, the same reasons.
    for (let tick = 2; tick < 10; tick += 1) {
      view.rerender({ threads: [thread("a", 1), thread("b", tick)] });
    }
    expect(listener).not.toHaveBeenCalled();

    // A reason that changes still reaches the rows.
    view.rerender({ threads: [{ ...thread("a", 1), inbox: { inInbox: true } } as NavigationThreadSummary, thread("b", 10)] });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get("codex:a")).toBe("moved");
  });
});
