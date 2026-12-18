import { randomUUID } from "node:crypto";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { SETTLE_DIRECTORY_UNPINNED_MAX_THREADS, type UndoThreadPlacementResponse } from "@pwragent/shared/contracts/thread-settle";
import { navigationThreadDescendantsResolver } from "@pwragent/owner-core/navigation-query-projection";
import { getDesktopBackendRegistry } from "./backend-registry";
import { loadLocalNavigationQueryIndex } from "./navigation-query-source";
import { releaseSettledThreads } from "./settled-thread-release";
import { getDesktopOverlayStore, type DesktopOwnerStorage, type ThreadPlacementChange } from "../storage/desktop-overlay-store";

const MAX_RETAINED_CHANGES = 4_000;

type PlacementReceipt =
  | { count: number; changes: ThreadPlacementChange[] }
  | { count: number; result: UndoThreadPlacementResponse };

type OwnerUndo = {
  count: number;
  receipts: Map<string, PlacementReceipt>;
};

const ownerHistory = new WeakMap<DesktopOwnerStorage, OwnerUndo>();

export function capturePlacementUndo(changed: readonly { undo?: ThreadPlacementChange }[]): string | undefined {
  const changes = changed.flatMap(({ undo }) => undo ? [undo] : []);
  if (!changes.length || changes.length > MAX_RETAINED_CHANGES) return undefined;
  const store = getDesktopOverlayStore();
  let history = ownerHistory.get(store);
  if (!history) {
    history = { count: 0, receipts: new Map() };
    ownerHistory.set(store, history);
  }
  while (history.count + changes.length > MAX_RETAINED_CHANGES && history.receipts.size) {
    const oldest = history.receipts.keys().next().value!;
    history.count -= history.receipts.get(oldest)!.count;
    history.receipts.delete(oldest);
  }
  const token = randomUUID();
  history.receipts.set(token, { count: changes.length, changes });
  history.count += changes.length;
  return token;
}

export async function undoLocalThreadPlacement(tokens: readonly string[]): Promise<UndoThreadPlacementResponse> {
  const store = getDesktopOverlayStore();
  const history = ownerHistory.get(store);
  if (!history) return { restored: [], skipped: tokens.length };
  const uniqueTokens = [...new Set(tokens)];
  if (uniqueTokens.length > SETTLE_DIRECTORY_UNPINNED_MAX_THREADS) {
    throw new Error("Too many threads to undo together.");
  }
  const receipts = uniqueTokens.map((token) => history.receipts.get(token));
  if (receipts.reduce((count, receipt) => count + (receipt?.count ?? 1), 0) > MAX_RETAINED_CHANGES) {
    throw new Error("Too many threads to undo together.");
  }
  const registry = getDesktopBackendRegistry();
  const needsTrayCheck = receipts.some((receipt) => receipt && "changes" in receipt
    && receipt.changes.some(({ before }) => before.settledAt !== undefined));
  const index = needsTrayCheck ? await loadLocalNavigationQueryIndex({ callerReason: "undo-thread-placement", registry }) : undefined;
  const descendantsOf = index && navigationThreadDescendantsResolver(index);
  const busyRows = new Set(index?.threads.filter((row) => !row.federation
    && (row.hasActiveSubAgent || row.hasBackgroundTasks
      || registry.threadSettleBusy({ backend: row.source, threadId: row.id }) !== undefined)));
  const busyKeys = new Set([...busyRows].map((row) => buildThreadIdentityKey(row.source, row.id)));
  const eligible: ThreadPlacementChange[] = [];
  const pending = new Map<string, PlacementReceipt & { changes: ThreadPlacementChange[] }>();
  const results = new Map<string, UndoThreadPlacementResponse>();
  const now = Date.now();
  for (const token of uniqueTokens) {
    // Another request can finish while this one awaits the tray read.
    const receipt = history.receipts.get(token);
    if (!receipt) {
      results.set(token, { restored: [], skipped: 1 });
      continue;
    }
    if ("result" in receipt) {
      results.set(token, receipt.result);
      continue;
    }
    pending.set(token, receipt);
    for (const change of receipt.changes) {
      if (change.before.settledAt !== undefined
        && (registry.threadSettleBusy(change) || busyKeys.has(buildThreadIdentityKey(change.backend, change.threadId))
          || descendantsOf?.(change).some((row) => busyRows.has(row)))) continue;
      eligible.push(change);
    }
  }
  const restored = store.restoreThreadPlacements(eligible, now);
  const restoredRevisions = new Set(restored.map(({ before }) => before.placementRevision));
  for (const [token, receipt] of pending) {
    const members = receipt.changes.flatMap(({ backend, threadId, after }) =>
      restoredRevisions.has(after.placementRevision) ? [{ backend, threadId }] : []);
    const result = { restored: members, skipped: receipt.count - members.length };
    history.receipts.set(token, { count: receipt.count, result });
    results.set(token, result);
  }
  // Save results before awaiting publication, so a lost reply or overlapping
  // request receives the committed outcome without rerunning the mutation.
  await announcePlacementRestore(restored);
  // Undo of an Unsettle settles the threads again, so their wakes stop as Settle's do.
  releaseSettledThreads(restored.flatMap(({ backend, threadId, before, after }) =>
    before.settledAt === undefined && after.settledAt !== undefined
      ? [{ backend, threadId }]
      : []));
  const ordered = uniqueTokens.map((token) => results.get(token)!);
  return {
    restored: ordered.flatMap((result) => result.restored),
    skipped: ordered.reduce((count, result) => count + result.skipped, 0),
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
    const newlySettled = settled.filter(({ after }) => after.settledAt !== undefined);
    const newlyUnsettled = settled.filter(({ after }) => after.settledAt === undefined);
    if (newlySettled.length) {
      await registry.publishLocalEvent({ backend, notification: { method: "thread/settled/updated", params: {
        threadId: newlySettled[0]!.threadId,
        settledAt: newlySettled[0]!.after.settledAt,
        ...(newlySettled.length > 1 ? { threadIds: newlySettled.map(({ threadId }) => threadId) } : {}),
      } } });
    }
    if (newlyUnsettled.length) {
      await registry.publishLocalEvent({ backend, notification: { method: "thread/settled/updated", params: {
        threadId: newlyUnsettled[0]!.threadId,
        ...(newlyUnsettled.length > 1 ? { threadIds: newlyUnsettled.map(({ threadId }) => threadId) } : {}),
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
    for (const thread of newlySettled) {
      void registry.releaseSettledThreadSession(thread);
    }
    if (newlySettled.length) {
      void registry.cleanupMessagingForSettledThreads(newlySettled);
    }
  }
}
