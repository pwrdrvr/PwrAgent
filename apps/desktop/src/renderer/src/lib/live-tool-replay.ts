import { summarizeActivityLifecycle } from "@pwragent/shared/activity-lifecycle";
import type {
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  isTerminalActivityStatus,
  mergeActivityDetails,
  summarizeLiveActivity,
} from "../features/thread-detail/live-transcript-activity";
import { firstReplayDetailId, hasOpaqueCommandId } from "./activity-detail-match";
import { recordTranscriptPrefix } from "./transcript-append";

type Activity = AppServerThreadActivityEntry;
type Detail = AppServerThreadActivityDetail;
type ReplayDetailOwners = ReadonlyMap<string, readonly Activity[]>;

type Acknowledgements = {
  byBucket: WeakMap<Detail[], Detail[]>;
  byDetail: WeakMap<Detail, boolean>;
};

const acknowledgementsByTurn = new WeakMap<ReadonlySet<string>, Acknowledgements>();

// Each set belongs to one immutable replay snapshot and turn. A new snapshot
// rechecks the live calls, while a growing bucket can reuse earlier results.
export function retainUnacknowledgedLiveToolDetails(
  details: Detail[],
  acknowledged: ReadonlySet<string> | undefined,
): Detail[] {
  if (!acknowledged) return details;
  let memo = acknowledgementsByTurn.get(acknowledged);
  if (!memo) {
    memo = { byBucket: new WeakMap(), byDetail: new WeakMap() };
    acknowledgementsByTurn.set(acknowledged, memo);
  }
  const saved = memo.byBucket.get(details);
  if (saved) return saved;
  const { byBucket, byDetail } = memo;
  let remaining: Detail[] | undefined;
  for (const [index, detail] of details.entries()) {
    let covered = byDetail.get(detail);
    if (covered === undefined) {
      covered = acknowledged.has(detail.id) || acknowledged.has(firstReplayDetailId(detail));
      byDetail.set(detail, covered);
    }
    if (covered) remaining ??= details.slice(0, index);
    else remaining?.push(detail);
  }
  const result = remaining ?? details;
  byBucket.set(details, result);
  return result;
}

type LiveReplayMatch = { live: Detail; owner: Activity };
const matchesByReplay = new WeakMap<ReplayDetailOwners, WeakMap<Activity, LiveReplayMatch[]>>();

function matchLiveToolsToReplay(entry: Activity, owners: ReplayDetailOwners): LiveReplayMatch[] {
  let matches = matchesByReplay.get(owners);
  if (!matches) {
    matches = new WeakMap();
    matchesByReplay.set(owners, matches);
  }
  const saved = matches.get(entry);
  if (saved) return saved;
  const found: LiveReplayMatch[] = [];
  for (const live of entry.details) {
    if (!hasOpaqueCommandId(live)) continue;
    const owner = owners.get(live.id)?.find((row) =>
      row.turn?.id === entry.turn?.id && !row.id.startsWith("live-")
    );
    if (owner) found.push({ live, owner });
  }
  matches.set(entry, found);
  return found;
}

const projectedReplayRows = new WeakMap<Activity, { updates: Detail[]; row: Activity }>();
const detailsByRow = new WeakMap<Activity, ReadonlyMap<string, Detail>>();

function replayDetail(entry: Activity, id: string): Detail | undefined {
  let indexed = detailsByRow.get(entry);
  if (!indexed) {
    indexed = new Map(entry.details.map((detail) => [detail.id, detail]));
    detailsByRow.set(entry, indexed);
  }
  return indexed.get(id);
}

function applyReplayUpdates(entry: Activity, updates: Detail[]): Activity {
  const cached = projectedReplayRows.get(entry);
  if (cached && cached.updates.length === updates.length
    && updates.every((detail, index) => detail === cached.updates[index])) {
    return cached.row;
  }
  const details = mergeActivityDetails(entry.details, updates);
  const row = { ...entry, details, ...summarizeActivityLifecycle(details) };
  projectedReplayRows.set(entry, { updates, row });
  return row;
}

/** Keep exact native updates in their own replay slots after applying buffered output. */
export function projectOpaqueLiveToolReplay(
  entries: AppServerThreadEntry[],
  owners: ReplayDetailOwners,
): AppServerThreadEntry[] {
  if (owners.size === 0) return entries;
  let positions: Map<string, number> | undefined;
  let updates: Map<number, Detail[]> | undefined;
  let removals: Map<number, Set<Detail>> | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.type !== "activity" || !entry.turn?.id || !entry.id.startsWith("live-tools-")) continue;
    for (const { live, owner } of matchLiveToolsToReplay(entry, owners)) {
      positions ??= new Map(entries.map((row, position) => [row.id, position]));
      const position = positions.get(owner.id);
      const visibleOwner = position === undefined ? undefined : entries[position];
      if (position === undefined || visibleOwner?.type !== "activity"
        || visibleOwner.turn?.id !== owner.turn?.id) continue;
      const replayed = replayDetail(visibleOwner, live.id);
      if (!replayed) continue;
      removals ??= new Map();
      const removed = removals.get(index) ?? new Set<Detail>();
      removed.add(live);
      removals.set(index, removed);
      if (isTerminalActivityStatus(replayed.status)) continue;
      updates ??= new Map();
      const pending = updates.get(position) ?? [];
      pending.push(live);
      updates.set(position, pending);
    }
  }
  if (!removals) return entries;
  let firstChanged = entries.length;
  const projected = entries.flatMap<AppServerThreadEntry>((entry, index) => {
    if (entry.type !== "activity") return [entry];
    const pending = updates?.get(index);
    if (pending) {
      firstChanged = Math.min(firstChanged, index);
      return [applyReplayUpdates(entry, pending)];
    }
    const removed = removals.get(index);
    if (!removed) return [entry];
    firstChanged = Math.min(firstChanged, index);
    const details = entry.details.filter((detail) => !removed.has(detail));
    return details.length ? [{
      ...entry, details, summary: summarizeLiveActivity(details), ...summarizeActivityLifecycle(details),
    }] : [];
  });
  return recordTranscriptPrefix(entries, projected, firstChanged);
}
