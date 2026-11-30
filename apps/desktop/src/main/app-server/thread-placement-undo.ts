import { randomUUID } from "node:crypto";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { SETTLE_DIRECTORY_UNPINNED_MAX_THREADS, type UndoThreadPlacementResponse } from "@pwragent/shared/contracts/thread-settle";
import { navigationThreadDescendantsResolver } from "@pwragent/owner-core/navigation-query-projection";
import { getDesktopBackendRegistry } from "./backend-registry";
import { loadLocalNavigationQueryIndex } from "./navigation-query-source";
import { getDesktopOverlayStore, type DesktopOwnerStorage, type ThreadPlacementChange } from "../storage/desktop-overlay-store";

const MAX_RETAINED_CHANGES = 4_000;

type OwnerUndo = {
  count: number;
  receipts: Map<string, ThreadPlacementChange[]>;
};

const ownerHistory = new WeakMap<DesktopOwnerStorage, OwnerUndo>();

export function capturePlacementUndo(changed: readonly { undo?: ThreadPlacementChange }[]): string | undefined {
  const changes = changed.flatMap(({ undo }) => undo ? [undo] : []);
  if (!changes.length) return undefined;
  const store = getDesktopOverlayStore();
  let history = ownerHistory.get(store);
  if (!history) {
    history = { count: 0, receipts: new Map() };
    ownerHistory.set(store, history);
  }
  while (history.count + changes.length > MAX_RETAINED_CHANGES && history.receipts.size) {
    const oldest = history.receipts.keys().next().value!;
    history.count -= history.receipts.get(oldest)!.length;
    history.receipts.delete(oldest);
  }
  const token = randomUUID();
  history.receipts.set(token, changes);
  history.count += changes.length;
  return token;
}

export async function undoLocalThreadPlacement(tokens: readonly string[]): Promise<UndoThreadPlacementResponse> {
  const store = getDesktopOverlayStore();
  const history = ownerHistory.get(store);
  if (!history) return { restored: [], skipped: tokens.length };
  const receipts = tokens.map((token) => ({ token, changes: history.receipts.get(token) }));
  if (receipts.reduce((count, { changes }) => count + (changes?.length ?? 0), 0) > SETTLE_DIRECTORY_UNPINNED_MAX_THREADS) {
    throw new Error("Too many threads to undo together.");
  }
  const registry = getDesktopBackendRegistry();
  const needsTrayCheck = receipts.some(({ changes }) => changes?.some(({ before }) => before.settledAt !== undefined));
  const index = needsTrayCheck ? await loadLocalNavigationQueryIndex({ callerReason: "undo-thread-placement", registry }) : undefined;
  const descendantsOf = index && navigationThreadDescendantsResolver(index);
  const busyRows = new Set(index?.threads.filter((row) => !row.federation
    && (row.hasActiveSubAgent || row.hasBackgroundTasks
      || registry.threadSettleBusy({ backend: row.source, threadId: row.id }) !== undefined)));
  const busyKeys = new Set([...busyRows].map((row) => buildThreadIdentityKey(row.source, row.id)));
  const eligible: ThreadPlacementChange[] = [];
  let attempted = 0;
  const now = Date.now();
  for (const { token, changes } of receipts) {
    if (!changes || history.receipts.get(token) !== changes) {
      attempted += 1;
      continue;
    }
    attempted += changes.length;
    for (const change of changes) {
      if ((change.before.settledAt !== undefined || (change.before.snoozedUntil ?? 0) > now)
        && (registry.threadSettleBusy(change) || busyKeys.has(buildThreadIdentityKey(change.backend, change.threadId))
          || (change.before.settledAt !== undefined && descendantsOf?.(change).some((row) => busyRows.has(row))))) continue;
      eligible.push(change);
    }
  }
  const restored = store.restoreThreadPlacements(eligible, now);
  for (const { token, changes } of receipts) {
    if (!changes || history.receipts.get(token) !== changes) continue;
    history.receipts.delete(token);
    history.count -= changes.length;
  }
  await announcePlacementRestore(restored);
  return {
    restored: restored.map(({ backend, threadId }) => ({ backend, threadId })),
    skipped: attempted - restored.length,
  };
}

async function announcePlacementRestore(changed: readonly ThreadPlacementChange[]): Promise<void> {
  if (!changed.length) return;
  const registry = getDesktopBackendRegistry();
  const byBackend = new Map<ThreadPlacementChange["backend"], ThreadPlacementChange[]>();
  for (const thread of changed) {
    const group = byBackend.get(thread.backend);
    if (group) group.push(thread);
    else byBackend.set(thread.backend, [thread]);
  }
  for (const [backend, threads] of byBackend) {
    const pinRanks = Object.fromEntries(threads.flatMap(({ threadId, before, after }) =>
      after.pinnedRank !== undefined && before.pinnedRank !== after.pinnedRank
        ? [[buildThreadIdentityKey(backend, threadId), after.pinnedRank]] : []));
    if (Object.keys(pinRanks).length) {
      await registry.publishLocalEvent({ backend, notification: {
        method: "thread/pin/reordered", params: { pinnedRanks: pinRanks },
      } });
    }
    const settled = threads.filter(({ before, after }) => before.settledAt !== after.settledAt);
    if (settled.length) {
      await registry.publishLocalEvent({ backend, notification: { method: "thread/settled/updated", params: {
        threadId: settled[0]!.threadId,
        threadIds: settled.map(({ threadId }) => threadId),
      } } });
    }
    const snoozed = threads.filter(({ before, after }) => before.snoozedAt !== after.snoozedAt
      || before.snoozedUntil !== after.snoozedUntil);
    if (snoozed.length) {
      await registry.publishLocalEvent({ backend, notification: { method: "thread/snooze/updated", params: {
        threadId: snoozed[0]!.threadId,
        threadIds: snoozed.map(({ threadId }) => threadId),
      } } });
    }
    for (const thread of settled) {
      if (thread.after.settledAt !== undefined) void registry.releaseSettledThreadSession(thread);
    }
  }
}
