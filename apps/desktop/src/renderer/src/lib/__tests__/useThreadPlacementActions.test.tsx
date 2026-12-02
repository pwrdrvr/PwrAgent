import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import type { ThreadUndoAction } from "../useThreadActionUndo";
import type { useThreadNavigation } from "../useThreadNavigation";
import { useThreadPlacementActions } from "../useThreadPlacementActions";

it("restores a settled remote thread's viewer mount on Undo and reopens it when selected", async () => {
  const ref = { backend: "codex" as const, threadId: "peer-thread", target: { scope: "remote" as const, instanceId: "peer" } };
  const thread: NavigationThreadSummary = {
    id: ref.threadId, source: ref.backend, title: "Peer thread", titleSource: "explicit",
    inbox: { inInbox: false }, linkedDirectories: [], federation: { ref, instanceLabel: "Peer" },
  };
  const viewerMount = { ref, addedAt: 1, instanceLabel: "Peer", localPinnedRank: "100" };
  const addRemoteThreadPin = vi.fn<NonNullable<DesktopApi["addRemoteThreadPin"]>>(async () => ({ pin: viewerMount }));
  const desktopApi: DesktopApi = {
    undoThreadPlacement: async () => ({ restored: [{ backend: ref.backend, threadId: ref.threadId }], skipped: 0 }),
    addRemoteThreadPin,
  };
  const navigation = { selectedItemKey: federatedThreadIdentityKey(ref) } as ReturnType<typeof useThreadNavigation>;
  const offer = vi.fn<(action: ThreadUndoAction) => void>();
  const open = vi.fn();
  const { result } = renderHook(() => useThreadPlacementActions(desktopApi, navigation, offer, open));
  result.current.offer("settle", [{
    token: "placement", count: 1, federationTarget: ref.target, thread,
    viewerMount,
  }]);
  await offer.mock.calls[0]![0].run();
  expect(addRemoteThreadPin).toHaveBeenCalledExactlyOnceWith({ ref, restoreArchivedMount: viewerMount });
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    instanceId: ref.target.instanceId, threadId: ref.threadId, inThreadList: true,
  }));
});
