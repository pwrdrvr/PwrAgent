import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

type ThreadRef = { backend: AppServerBackendKind; threadId: string };

/** Resolve the current owner placement without listing providers or reading
 * checkout metadata. Settlement is per thread, so one point read suffices. */
export function createThreadSettlementReader(
  store: Pick<ReturnType<typeof getDesktopOverlayStore>, "readThreadSettlementPlacement"> = getDesktopOverlayStore(),
) {
  const placements = new Map<string, ReturnType<typeof store.readThreadSettlementPlacement>>();
  return (ref: ThreadRef): "settled" | "active" | "unknown" | undefined => {
    const key = buildThreadIdentityKey(ref.backend, ref.threadId);
    if (!placements.has(key)) placements.set(key, store.readThreadSettlementPlacement?.(ref));
    const row = placements.get(key);
    if (!row) return undefined;
    if (row.settledAt !== undefined && row.pinnedRank === undefined) return "settled";
    return "active";
  };
}
