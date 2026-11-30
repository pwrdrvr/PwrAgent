import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation } from "../useThreadNavigation";

afterEach(cleanup);

it.each(["owner refuses", "owner disconnects"] as const)("keeps a peer row's viewer pin when %s during Settle", async (outcome) => {
  const ref = { backend: "codex" as const, threadId: "peer-thread", target: { scope: "remote" as const, instanceId: "audit-peer" } };
  const thread: NavigationThreadSummary = {
    id: ref.threadId, source: ref.backend, title: "Peer pin", titleSource: "explicit",
    updatedAt: 10, inbox: { inInbox: false }, linkedDirectories: [], pinnedRank: "100",
    federation: { ref, instanceLabel: "Peer" },
  };
  let pin = thread.pinnedRank;
  const setRemoteThreadLocalPin = vi.fn<NonNullable<DesktopApi["setRemoteThreadLocalPin"]>>(async (request) => {
    if (request.pinned === false) pin = undefined;
    return { ref, pinnedRank: pin };
  });
  const setThreadSettled = vi.fn<NonNullable<DesktopApi["setThreadSettled"]>>(async () => {
    if (outcome === "owner disconnects") throw new Error("Peer disconnected.");
    return { backend: ref.backend, threadId: ref.threadId, refusal: "subthread-working" };
  });
  const api = { setThreadSettled, setRemoteThreadLocalPin } as DesktopApi;
  const hook = renderHook(() => useThreadNavigation(api));
  await act(async () => { await hook.result.current.setThreadSettled!(thread, true); });
  expect(setThreadSettled).toHaveBeenCalledOnce();
  expect(pin).toBe("100");
});

it.each([0, 1, 2])("attempts every archived member even if restore fails at index %s", async (failedIndex) => {
  const threads = ["a", "b", "c"].map((threadId) => ({ backend: "codex" as const, threadId, remote: false }));
  const restoreThread = vi.fn<NonNullable<DesktopApi["restoreThread"]>>(async ({ backend, threadId }) => {
    if (threadId === threads[failedIndex]!.threadId) throw new Error("Restore refused.");
    return { backend, threadId, restoredAt: 200 };
  });
  const api = { restoreThread } as DesktopApi;
  const hook = renderHook(() => useThreadNavigation(api));
  await act(async () => { await hook.result.current.restoreArchivedThreads(threads); });
  expect(restoreThread.mock.calls.map(([request]) => request.threadId)).toEqual(["a", "b", "c"]);
});
