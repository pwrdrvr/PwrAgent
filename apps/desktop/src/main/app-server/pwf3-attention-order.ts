import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { getExistingDesktopConfigStore } from "../settings/desktop-settings-singleton";
import { getDesktopNavigationQueryStore } from "./navigation-query-store";

// A dedicated owner view receives the same turn boundaries as the sidebar.
// Read ranks from one retained generation against the exact authorized index.
export async function localAttentionOrder(index: NavigationQueryIndex, signal: AbortSignal) {
  const store = getDesktopNavigationQueryStore();
  const members = new Map<string, { rank: number }>();
  const promoteOnTurnEnd = getExistingDesktopConfigStore()?.read("general").settings?.attentionPromoteOnTurnEnd ?? true;
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await store.readPage({
      scopeKey: "pwf3-local",
      loadIndex: async () => index,
      request: {
        protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "attention" },
        attentionView: { id: "pwf3-local", promoteOnTurnEnd }, cursor,
      },
    });
    for (const { row, attentionRank } of page.entries) {
      if (attentionRank === undefined) continue;
      const ref = row.ref;
      members.set(JSON.stringify([ref.ownerInstanceId ?? null, ref.backend, ref.threadId]), { rank: attentionRank });
    }
    cursor = page.nextCursor;
  } while (cursor);
  return { members };
}
