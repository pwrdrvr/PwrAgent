import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { useThreadNavigation } from "../useThreadNavigation";

afterEach(() => { cleanup(); });

const thread = (id: string): NavigationThreadSummary => ({
  id, title: `Thread ${id}`, titleSource: "explicit", source: "codex", updatedAt: 1,
  inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle",
});

// Oracle: after a selection settles, the settle notice shows the last
// refusal among its threads. A selection settles thread by thread, so a
// later thread's request must not clear an earlier thread's refusal.
it("keeps an earlier thread's refusal while a selection settles the rest", async () => {
  const onThreadActionError = vi.fn();
  const setThreadSettled = vi.fn(async ({ threadId }: { threadId: string }) => threadId === "refused"
    ? { backend: "codex" as const, threadId, refusal: "running" as const }
    : { backend: "codex" as const, threadId, settledAt: 5 });
  const api = { setThreadSettled } as unknown as Parameters<typeof useThreadNavigation>[0];
  const hook = renderHook(() => useThreadNavigation(api, { onThreadActionError }));
  await act(async () => {
    for (const [index, id] of ["refused", "settles"].entries()) {
      await hook.result.current.setThreadSettled!(thread(id), true, index > 0 ? { keepError: true } : undefined);
    }
  });
  expect(setThreadSettled).toHaveBeenCalledTimes(2);
  const settleNotices = onThreadActionError.mock.calls.map(([event]) => event)
    .filter((event: { kind: string }) => event.kind === "settle-thread");
  expect(settleNotices.at(-1)?.message).toEqual(expect.any(String));
  hook.unmount();
});
