import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { navigationAttentionIdentity } from "@pwragent/owner-core/navigation-attention-order";
import { localAttentionOrder } from "../app-server/pwf3-attention-order";
import { getDesktopNavigationQueryStore, resetDesktopNavigationQueryStore } from "../app-server/navigation-query-store";

vi.mock("../settings/desktop-settings-singleton", () => ({ getExistingDesktopConfigStore: () => undefined }));

it("keeps ranks through inventory reorder and promotes the owner-observed turn", async () => {
  resetDesktopNavigationQueryStore();
  const threads: NavigationThreadSummary[] = ["first", "last"].map((id, i) => ({
    id, source: "codex", title: id, titleSource: "derived", createdAt: i + 1, updatedAt: i + 1,
    linkedDirectories: [], inbox: { inInbox: true },
  }));
  const read = async (inventory: NavigationThreadSummary[]) => {
    const order = await localAttentionOrder({ threads: inventory, directories: [] }, new AbortController().signal);
    return threads.map(thread => order.members.get(navigationAttentionIdentity(thread))?.rank);
  };
  try {
    expect(await read(threads)).toEqual([1, 2]);
    expect(await read([...threads].reverse())).toEqual([1, 2]);
    getDesktopNavigationQueryStore().observeAttentionEvent({ backend: "codex",
      notification: { method: "turn/started", params: { threadId: "first", turnId: "turn-1" } },
    } as AgentEvent);
    expect(await read([{ ...threads[0], threadStatus: "active" }, threads[1]])).toEqual([3, 2]);
  } finally {
    resetDesktopNavigationQueryStore();
  }
});
