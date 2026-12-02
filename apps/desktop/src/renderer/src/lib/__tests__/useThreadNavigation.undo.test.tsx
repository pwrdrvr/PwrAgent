import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation } from "../useThreadNavigation";

afterEach(cleanup);

it.each(["owner refuses", "owner disconnects"] as const)("keeps a peer row's viewer mount when %s during Settle", async (outcome) => {
  const ref = { backend: "codex" as const, threadId: "peer-thread", target: { scope: "remote" as const, instanceId: "audit-peer" } };
  const thread: NavigationThreadSummary = {
    id: ref.threadId, source: ref.backend, title: "Peer pin", titleSource: "explicit",
    updatedAt: 10, inbox: { inInbox: false }, linkedDirectories: [], pinnedRank: "100",
    federation: { ref, instanceLabel: "Peer" },
  };
  const removeRemoteThreadPin = vi.fn<NonNullable<DesktopApi["removeRemoteThreadPin"]>>(async () => ({ removed: true }));
  const setThreadSettled = vi.fn<NonNullable<DesktopApi["setThreadSettled"]>>(async () => {
    if (outcome === "owner disconnects") throw new Error("Peer disconnected.");
    return { backend: ref.backend, threadId: ref.threadId, refusal: "subthread-working" };
  });
  const api = { setThreadSettled, removeRemoteThreadPin } as DesktopApi;
  const hook = renderHook(() => useThreadNavigation(api));
  await act(async () => { await hook.result.current.setThreadSettled!(thread, true); });
  expect(setThreadSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    backend: ref.backend, threadId: ref.threadId, settled: true, captureViewerMount: true,
  }));
  expect(removeRemoteThreadPin).not.toHaveBeenCalled();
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

it("retries a missing viewer mount without repeating guarded archive restore", async () => {
  const federationTarget = { scope: "remote" as const, instanceId: "peer" };
  const ref = { backend: "codex" as const, threadId: "peer-thread", target: federationTarget };
  const viewerMount = { ref, addedAt: 1, instanceLabel: "Peer", localPinnedRank: "100" };
  const restoreThread = vi.fn<NonNullable<DesktopApi["restoreThread"]>>(async () => ({
    backend: ref.backend, threadId: ref.threadId, restoredAt: 20,
  }));
  const addRemoteThreadPin = vi.fn<NonNullable<DesktopApi["addRemoteThreadPin"]>>()
    .mockRejectedValueOnce(new Error("Viewer pin write failed"))
    .mockResolvedValueOnce({ pin: viewerMount });
  const api = { restoreThread, addRemoteThreadPin } as DesktopApi;
  const { result } = renderHook(() => useThreadNavigation(api));
  const onFailure = vi.fn();
  await act(async () => {
    await result.current.restoreArchivedThreads([{
      backend: ref.backend, threadId: ref.threadId, remote: true, federationTarget, archivedAt: 10, viewerMount,
    }], undefined, { onFailure });
  });
  expect(onFailure).toHaveBeenCalledOnce();
  await act(async () => {
    await result.current.restoreArchivedThreads([onFailure.mock.calls[0]![0]]);
  });
  expect(restoreThread).toHaveBeenCalledExactlyOnceWith({
    backend: ref.backend, threadId: ref.threadId, federationTarget, expectedArchivedAt: 10,
  });
  expect(addRemoteThreadPin.mock.calls).toEqual([
    [{ ref, restoreArchivedMount: viewerMount }], [{ ref, restoreArchivedMount: viewerMount }],
  ]);
});
