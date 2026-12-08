import type { BoundaryTripwireRegistry } from "@pwragent/shared/boundary-tripwire";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { safeNavigationDiagnosticTrigger } from "../../../shared/navigation-diagnostic-cause";
import { rendererBoundaryTripwire } from "./boundary-tripwire";
import type { NavigationLoadedRows, NavigationPresentedThread } from "./navigation-loaded-rows";
import { navigationPagePredates, type NavigationPageState } from "./navigation-query-state";

export type NavigationPageAcceptanceSnapshot = {
  state: NavigationPageState;
  restoredFromCache?: boolean;
  lastAcceptedTrigger?: string;
};

function ownerKey(rows: NavigationLoadedRows | undefined): string {
  const target = rows?.federationTarget;
  return target?.scope === "remote" ? `remote:${target.instanceId}` : "local";
}

function sameThreadOwner(
  previous: NavigationPresentedThread,
  next: NavigationPresentedThread,
): boolean {
  return previous.source === next.source
    && (previous.ref?.ownerInstanceId ?? null) === (next.ref?.ownerInstanceId ?? null);
}

function prIdentityKey(pr: PrSummary): string {
  return `${pr.provider.toLowerCase()}/${pr.org.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
}

function hasMergedPrLifecycleRollback(
  previousPrs: readonly PrSummary[] | undefined,
  nextPrs: readonly PrSummary[] | undefined,
): boolean {
  if (!previousPrs?.length || !nextPrs?.length) return false;
  let mergedKeys: Set<string> | undefined;
  for (const pr of previousPrs) {
    if (pr.lifecycleState === "merged") {
      mergedKeys ??= new Set();
      mergedKeys.add(prIdentityKey(pr));
    }
  }
  if (!mergedKeys) return false;
  for (const pr of nextPrs) {
    if (
      pr.lifecycleState === "open"
      && mergedKeys.has(prIdentityKey(pr))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Picks the first sanitized diagnostic trigger across newly landed navigation
 * pages so `NavigationWiggleTripwire` can attribute drops and restores.
 */
export function pickNavigationChangedPageTrigger(
  changedPageIds: readonly string[],
  resources: ReadonlyMap<string, Pick<NavigationPageAcceptanceSnapshot, "lastAcceptedTrigger">>,
): string | undefined {
  for (const id of changedPageIds) {
    const trigger = safeNavigationDiagnosticTrigger(resources.get(id)?.lastAcceptedTrigger);
    if (trigger) return trigger;
  }
  return changedPageIds.length > 0 ? "navigation/refresh" : undefined;
}

/**
 * Guards monotonic page-level acceptance invariants in `NavigationWindowQueries`:
 * - `acceptedSequence` must never regress for the same request object.
 * - `page.observation` must never regress within the same `ownerEpoch`.
 *
 * Baseline upgrades over `restoredFromCache` and owner epoch changes are valid
 * and stay silent.
 */
export function observeNavigationPageAcceptance(
  previous: NavigationPageAcceptanceSnapshot | undefined,
  next: NavigationPageAcceptanceSnapshot,
  registry: BoundaryTripwireRegistry = rendererBoundaryTripwire,
): void {
  if (!previous || previous.restoredFromCache || next.restoredFromCache) {
    return;
  }
  const prevState = previous.state;
  const nextState = next.state;
  if (
    prevState.request === nextState.request
    && prevState.acceptedSequence !== undefined
    && nextState.acceptedSequence !== undefined
    && nextState.acceptedSequence < prevState.acceptedSequence
  ) {
    registry.record({
      kind: "stale-read-overwrite",
      surface: "renderer",
      reason: "stale-page-regression",
      detailCode: "accepted-sequence",
    });
  }
  const prevPage = prevState.page;
  const nextPage = nextState.page;
  if (
    prevPage
    && nextPage
    && !nextPage.unchanged
    && navigationPagePredates(nextPage, prevPage)
  ) {
    registry.record({
      kind: "stale-read-overwrite",
      surface: "renderer",
      reason: "stale-page-regression",
      detailCode: "owner-observation",
    });
  }
}

export type ObserveNavigationStaleReadsOptions = {
  restoredFromCache?: boolean;
  trigger?: string;
  registry?: BoundaryTripwireRegistry;
};

/**
 * Detects one-way stale-read rollbacks on committed `NavigationLoadedRows`
 * transitions (including rollbacks that never bounce back within the 2 s
 * wiggle window):
 * - Under `restoredFromCache`, rolling an existing row's `updatedAt` backward.
 * - On any same-owner transition, rolling an already-`merged` PR lifecycle
 *   back to `open` (`closed -> open` reopen is legitimate and silent).
 */
export function observeNavigationLoadedRowStaleReads(
  previous: NavigationLoadedRows | undefined,
  next: NavigationLoadedRows,
  options: ObserveNavigationStaleReadsOptions = {},
): void {
  if (!previous || previous === next) return;
  if (ownerKey(previous) !== ownerKey(next)) return;

  const trigger = safeNavigationDiagnosticTrigger(options.trigger);
  if (trigger === "thread/rewound") return;

  const registry = options.registry ?? rendererBoundaryTripwire;
  const restoredFromCache = options.restoredFromCache === true;

  let updatedAtRollbacks = 0;
  let prLifecycleRollbacks = 0;

  for (const [key, prevRow] of previous.threadRows) {
    const nextRow = next.threadRows.get(key);
    if (!nextRow || prevRow === nextRow) continue;
    if (!sameThreadOwner(prevRow, nextRow)) continue;

    if (
      restoredFromCache
      && typeof prevRow.updatedAt === "number"
      && typeof nextRow.updatedAt === "number"
      && Number.isFinite(prevRow.updatedAt)
      && Number.isFinite(nextRow.updatedAt)
      && nextRow.updatedAt < prevRow.updatedAt
    ) {
      updatedAtRollbacks += 1;
    }

    if (hasMergedPrLifecycleRollback(prevRow.prs, nextRow.prs)) {
      prLifecycleRollbacks += 1;
    }
  }

  if (updatedAtRollbacks > 0) {
    registry.record({
      kind: "stale-read-overwrite",
      surface: "renderer",
      reason: "cache-restore-rollback",
      count: updatedAtRollbacks,
      detailCode: "updated-at",
    });
  }

  if (prLifecycleRollbacks > 0) {
    registry.record({
      kind: "stale-read-overwrite",
      surface: "renderer",
      reason: restoredFromCache ? "cache-restore-rollback" : "stale-page-regression",
      count: prLifecycleRollbacks,
      detailCode: "pr-lifecycle",
    });
  }
}
