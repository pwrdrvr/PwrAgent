import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import type { ThreadUndoAction } from "../useThreadActionUndo";
import type { useThreadNavigation } from "../useThreadNavigation";
import { useThreadPlacementActions } from "../useThreadPlacementActions";

it.each(["100", "200"])("reopens the selected peer through its existing mount, preserving viewer rank %s", async (rank) => {
  const ref = { backend: "codex" as const, threadId: "peer-thread", target: { scope: "remote" as const, instanceId: "peer" } };
  const thread: NavigationThreadSummary = {
    id: ref.threadId, source: ref.backend, title: "Peer thread", titleSource: "explicit",
    inbox: { inInbox: false }, linkedDirectories: [], federation: { ref, instanceLabel: "Peer" },
  };
  const desktopApi: DesktopApi = {
    undoThreadPlacement: async () => ({ restored: [{ backend: ref.backend, threadId: ref.threadId }], skipped: 0 }),
    setRemoteThreadLocalPin: async () => ({ ref, pinnedRank: rank, applied: rank === "100" }),
  };
  const navigation = { selectedItemKey: federatedThreadIdentityKey(ref) } as ReturnType<typeof useThreadNavigation>;
  const offer = vi.fn<(action: ThreadUndoAction) => void>();
  const open = vi.fn();
  const { result } = renderHook(() => useThreadPlacementActions(desktopApi, navigation, offer, open));
  result.current.offer("settle", [{
    token: "placement", count: 1, federationTarget: ref.target, thread,
    viewerPin: { ref, rank: "100" },
  }]);
  await offer.mock.calls[0]![0].run();
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    instanceId: ref.target.instanceId, threadId: ref.threadId, inThreadList: true,
  }));
});
