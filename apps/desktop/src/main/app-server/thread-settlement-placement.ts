import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

type ThreadRef = { backend: AppServerBackendKind; threadId: string };

/** Resolve the current owner placement without listing providers or reading
 * checkout metadata. Share ancestor observations only within one read. */
export function createThreadSettlementReader(
  store: Pick<ReturnType<typeof getDesktopOverlayStore>, "readThreadSettlementPlacement"> = getDesktopOverlayStore(),
) {
  const placements = new Map<string, ReturnType<typeof store.readThreadSettlementPlacement>>();
  return (ref: ThreadRef): "settled" | "active" | "unknown" | undefined => {
    const seen = new Set<string>();
    let current = ref;
    for (let depth = 0; depth <= 32; depth++) {
      const key = buildThreadIdentityKey(current.backend, current.threadId);
      if (seen.has(key)) return "unknown";
      seen.add(key);
      if (!placements.has(key)) placements.set(key, store.readThreadSettlementPlacement?.(current));
      const row = placements.get(key);
      if (!row) return depth === 0 ? undefined : "unknown";
      if (row.settledAt !== undefined && row.pinnedRank === undefined) return "settled";
      if (!row.parentThreadId || row.parentThreadInstanceId) return "active";
      current = { backend: row.parentThreadBackend ?? current.backend, threadId: row.parentThreadId };
    }
    return "unknown";
  };
}
