import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import {
  buildThreadIdentityKey, isNavigationThreadRunning, navigationThreadInAttentionScope,
  type NavigationAttentionScope, type NavigationBrowseMode, type NavigationQueryPage, type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  AppServerBackendKind,
  AppServerPendingThreadStartReport,
  AppServerPendingThreadStart,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadStartupStage } from "@pwragent/shared/contracts/agent";
import { newerThreadStartupStages } from "@pwragent/shared/thread-startup-stages";
import { applyLaunchpadEnvironmentSetupProgress, type LaunchpadEnvironmentSetupProgress } from "../../lib/launchpad-setup-progress";
import type { NavigationWindowQueriesState } from "../../lib/navigation-window-queries";
import { navigationThreadSelectionKey } from "../../lib/navigation-query-state";
import type { PendingLaunchpadCreation } from "../../lib/useThreadNavigation";

/**
 * Starts the owner reports with `thread/start/pending`: a to-do card's thread
 * while its worktree and environment setup run. The list draws each one as a
 * starting row in the slot its thread will take, and the thread's own row
 * takes over the slot once it renders (`selectUnlandedStartingThreads`).
 *
 * Only this machine's starts arrive here. A launchpad draws its own starting
 * row and does not report one.
 */
export type PendingThreadStart = {
  start: AppServerPendingThreadStart;
  /** The thread, once the owner reports it landed. */
  createdThreadId?: string;
  /**
   * When this window received the owner's `ended` report, on its monotonic
   * clock. A landed start stays until its row is read, or until
   * `LANDED_START_COLLECTION_GRACE_MS` after this.
   */
  endedAt?: number;
  /** The owner's furthest steps; each report carries all of them. */
  stages?: ThreadStartupStage[];
  setupProgress?: LaunchpadEnvironmentSetupProgress;
};

export type PendingThreadStartReport = AppServerPendingThreadStartReport;

/**
 * How long a landed start's row waits, after the owner ends the start, for a
 * collection in the displayed view to admit its thread. A thread can land
 * where the view draws nothing (a collapsed Unpinned section or project,
 * Settled, a filter), and no read will ever admit it there. Measured on the
 * window's monotonic clock from when the window received `ended`.
 */
export const LANDED_START_COLLECTION_GRACE_MS = 15_000;

const SELECTION_PREFIX = "pending-thread-start:";

export function pendingThreadStartSelectionKey(startId: string): string {
  return `${SELECTION_PREFIX}${startId}`;
}

export function isPendingThreadStartSelectionKey(selectionKey: string | undefined): boolean {
  return selectionKey?.startsWith(SELECTION_PREFIX) === true;
}

/**
 * The starts after one report. `retired` holds the starts already gone, so a
 * report that arrives after its start ended never draws the row again.
 * `receivedAt` is the window's monotonic time; an `ended` report keeps the
 * first one.
 */
export function applyPendingThreadStartReport(
  starts: readonly PendingThreadStart[],
  report: PendingThreadStartReport,
  retired: { has: (startId: string) => boolean },
  receivedAt: number,
): readonly PendingThreadStart[] {
  const { start, phase, createdThreadId } = report;
  if (retired.has(start.startId)) return starts;
  const index = starts.findIndex((entry) => entry.start.startId === start.startId);
  const current = index >= 0 ? starts[index] : undefined;
  if (current?.endedAt !== undefined) return starts;
  const landedThreadId = current?.createdThreadId ?? createdThreadId;
  if (phase === "ended" && !landedThreadId) {
    // Nothing was created: the row goes at once.
    return index >= 0 ? starts.filter((_, at) => at !== index) : starts;
  }
  const setupProgress = report.setupProgress
    ? applyLaunchpadEnvironmentSetupProgress(current?.setupProgress, report.setupProgress)
    : current?.setupProgress;
  const stages = newerThreadStartupStages(current?.stages, report.stages);
  const next: PendingThreadStart = {
    start: current?.start ?? start,
    ...(stages ? { stages } : {}),
    ...(setupProgress ? { setupProgress } : {}),
    ...(landedThreadId ? { createdThreadId: landedThreadId } : {}),
    ...(phase === "ended" ? { endedAt: receivedAt } : {}),
  };
  if (index < 0) return [...starts, next];
  return starts.map((entry, at) => (at === index ? next : entry));
}

/**
 * Entries whose collection grace ran out by `now`, and the earliest deadline
 * still ahead. `awaitingSince` gives when an entry stopped depending on its
 * owner (undefined while the owner is still working on it, which never
 * expires).
 */
export function expireUncollectedStarts<Entry>(
  entries: readonly Entry[],
  awaitingSince: (entry: Entry) => number | undefined,
  now: number,
): { expired: Entry[]; nextDeadline?: number } {
  const expired: Entry[] = [];
  let nextDeadline: number | undefined;
  for (const entry of entries) {
    const since = awaitingSince(entry);
    if (since === undefined) continue;
    const deadline = since + LANDED_START_COLLECTION_GRACE_MS;
    if (deadline <= now) expired.push(entry);
    else if (nextDeadline === undefined || deadline < nextDeadline) nextDeadline = deadline;
  }
  return { expired, ...(nextDeadline === undefined ? {} : { nextDeadline }) };
}

/** When a landed start stopped waiting on its owner. */
export function pendingThreadStartAwaitingSince(entry: PendingThreadStart): number | undefined {
  return entry.createdThreadId ? entry.endedAt : undefined;
}

/** Removes a start whose thread row has been read since it ended. */
export function retirePendingThreadStart(
  starts: readonly PendingThreadStart[],
  startId: string,
): readonly PendingThreadStart[] {
  return starts.some((entry) => entry.start.startId === startId)
    ? starts.filter((entry) => entry.start.startId !== startId)
    : starts;
}

// The entry array is immutable. Page admission is evaluated separately on
// each read, because the same entries can become stale or leave the window.
const threadKeysByPageEntries = new WeakMap<NavigationQueryPage["entries"], ReadonlySet<string>>();

/** Keep the placeholder while the owner has yet to report usable state. */
export function completedStartInAttention(thread: NavigationThreadSummary, scope?: NavigationAttentionScope): boolean {
  const running = isNavigationThreadRunning(thread);
  if (!running && (!thread.threadStatus || thread.threadStatus === "unknown")) return true;
  return scope ? navigationThreadInAttentionScope(thread, scope) : running || thread.inbox.inInbox;
}

function parentKeyOfLoadedThread(
  thread: NavigationThreadSummary,
  localInstanceId: string | undefined,
): string | undefined {
  if (!thread.parentThreadId) return undefined;
  const backend = thread.parentThreadBackend ?? thread.source;
  const instanceId = thread.parentThreadInstanceId
    ?? (thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined);
  return threadKeyOnThisMachine(backend, thread.parentThreadId, instanceId, localInstanceId);
}

function collapsedAncestorsWithoutChildrenQuery(
  threadKey: string,
  params: {
    loadedRows: ReadonlyMap<string, NavigationThreadSummary> | undefined;
    localInstanceId: string | undefined;
    parentKeysByThreadKey: ReadonlyMap<string, string> | undefined;
    openChildrenParentKeys: ReadonlySet<string>;
  },
): string[] | undefined {
  if (!params.loadedRows?.size) return undefined;
  const row = params.loadedRows.get(threadKey);
  let parentKey = params.parentKeysByThreadKey?.get(threadKey)
    ?? (row ? parentKeyOfLoadedThread(row, params.localInstanceId) : undefined);
  const seen = new Set<string>([threadKey]);
  let collapsed: string[] | undefined;
  while (parentKey && !seen.has(parentKey)) {
    seen.add(parentKey);
    const parentRow = params.loadedRows.get(parentKey);
    if (!parentRow) break;
    if (parentRow.subthreadsCollapsed === true && !params.openChildrenParentKeys.has(parentKey)) {
      collapsed ??= [];
      collapsed.push(parentKey);
    }
    parentKey = parentKeyOfLoadedThread(parentRow, params.localInstanceId);
  }
  return collapsed;
}

/** A reply, exact lookup or empty refresh cannot replace a starting row.
 * Only an admitted collection page carrying the row, an archive, or a collapsed
 * ancestor rendered on an admitted collection page of this view (with no open
 * children query) can. */
export function settledStartingThreadKeys(keys: ReadonlySet<string>, params: {
  browseMode: NavigationBrowseMode;
  attentionScope?: NavigationAttentionScope;
  resources: NavigationWindowQueriesState["resources"];
  acceptedPages: ReadonlyMap<string, unknown>;
  loadedRows: ReadonlyMap<string, NavigationThreadSummary> | undefined;
  archivedThreadKeys: ReadonlySet<string>;
  parentKeysByThreadKey?: ReadonlyMap<string, string>;
  directoryKeysByThreadKey?: ReadonlyMap<string, string>;
  localInstanceId?: string;
}): Set<string> {
  const settled = new Set<string>();
  const candidates = new Set<string>();
  const collapsedAncestorsByKey = new Map<string, string[]>();
  let openChildrenParentKeys: Set<string> | undefined;
  const getOpenChildrenParentKeys = (): ReadonlySet<string> => {
    if (openChildrenParentKeys) return openChildrenParentKeys;
    openChildrenParentKeys = new Set<string>();
    for (const { state } of params.resources.values()) {
      const query = state.request.query;
      if (query.kind !== "children") continue;
      if (Boolean(query.directoryKey) !== (params.browseMode === "directories")) continue;
      openChildrenParentKeys.add(navigationThreadSelectionKey(query.parent));
    }
    return openChildrenParentKeys;
  };
  for (const key of keys) {
    if (params.archivedThreadKeys.has(key)) {
      settled.add(key);
      continue;
    }
    if (params.browseMode === "drafts") continue;
    const row = params.loadedRows?.get(key);
    if (row && (params.browseMode !== "attention" || completedStartInAttention(row, params.attentionScope))) {
      candidates.add(key);
    }
    const collapsedAncestors = collapsedAncestorsWithoutChildrenQuery(key, {
      loadedRows: params.loadedRows,
      localInstanceId: params.localInstanceId,
      parentKeysByThreadKey: params.parentKeysByThreadKey,
      openChildrenParentKeys: getOpenChildrenParentKeys(),
    });
    if (collapsedAncestors) collapsedAncestorsByKey.set(key, collapsedAncestors);
  }
  if ((!candidates.size && !collapsedAncestorsByKey.size) || params.browseMode === "drafts") return settled;
  for (const [id, { state, restoredFromCache }] of params.resources) {
    const query = state.request.query;
    if (query.kind === "lens") {
      if (query.lens !== params.browseMode || query.attention !== params.attentionScope) continue;
    } else if (query.kind === "directory") {
      if (params.browseMode !== "directories") continue;
    } else if (query.kind === "children") {
      if (Boolean(query.directoryKey) !== (params.browseMode === "directories")) continue;
    } else continue;
    const page = state.page;
    if (!page || restoredFromCache || state.stale || state.error || state.rebaselineRequired
      || params.acceptedPages.get(id) !== page) continue;
    let pageKeys = threadKeysByPageEntries.get(page.entries);
    if (!pageKeys) {
      pageKeys = new Set(page.entries.map(({ row }) => navigationThreadSelectionKey(row.ref)));
      threadKeysByPageEntries.set(page.entries, pageKeys);
    }
    if (candidates.size) {
      const [smaller, larger] = pageKeys.size < candidates.size ? [pageKeys, candidates] : [candidates, pageKeys];
      for (const key of smaller) {
        if (larger.has(key)) {
          settled.add(key);
          candidates.delete(key);
          collapsedAncestorsByKey.delete(key);
        }
      }
    }
    if (collapsedAncestorsByKey.size) {
      const pageDirectoryKey = query.kind === "directory" || query.kind === "children"
        ? query.directoryKey
        : undefined;
      for (const [key, ancestors] of collapsedAncestorsByKey) {
        if (params.browseMode === "directories") {
          const childDirectoryKey = params.directoryKeysByThreadKey?.get(key);
          if (!childDirectoryKey || childDirectoryKey !== pageDirectoryKey) continue;
        }
        if (ancestors.some((ancestorKey) => pageKeys.has(ancestorKey))) {
          settled.add(key);
          candidates.delete(key);
          collapsedAncestorsByKey.delete(key);
        }
      }
    }
    if (!candidates.size && !collapsedAncestorsByKey.size) break;
  }
  return settled;
}

/** A thread's row key, as `threadSummaryIdentityKey` spells it in this machine's list. */
function threadKeyOnThisMachine(
  backend: AppServerBackendKind,
  threadId: string,
  instanceId: string | undefined,
  localInstanceId: string | undefined,
): string {
  return instanceId && instanceId !== localInstanceId
    ? federatedThreadIdentityKey({ backend, target: { scope: "remote", instanceId }, threadId })
    : buildThreadIdentityKey(backend, threadId);
}

function pathLabel(path: string | undefined): string {
  return path?.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

/**
 * The starting rows for this machine's list. Each carries the keys a list
 * files a starting row by: its project, the parent whose tray it lands in,
 * and its thread once landed.
 */
export function pendingThreadStartRows(
  starts: readonly PendingThreadStart[],
  localInstanceId: string | undefined,
): PendingLaunchpadCreation[] {
  return starts.map(({ start, createdThreadId, endedAt, stages, setupProgress }) => {
    const directoryPath = start.cwd?.trim() || undefined;
    const directoryKey = start.directoryKey ?? (directoryPath ? `directory:${directoryPath}` : "");
    const directoryLabel = start.directoryLabel || pathLabel(directoryPath) || "No project";
    const selectionKey = pendingThreadStartSelectionKey(start.startId);
    return {
      operationId: start.startId,
      submittedAt: start.submittedAt,
      selectionKey,
      directoryKey,
      directoryLabel,
      setupProgressKey: start.startId,
      ...(endedAt !== undefined ? { awaitingCollection: true } : {}),
      ...(stages ? { stages } : {}),
      ...(setupProgress ? { setupProgress } : {}),
      launchpad: {
        backend: start.backend,
        // Not shown on a starting row; the thread's own row shows its access.
        executionMode: "default",
        directoryKey,
        directoryKind: "directory",
        directoryLabel,
        ...(directoryPath ? { directoryPath } : {}),
        ...(start.model ? { model: start.model } : {}),
        prompt: "",
        workMode: start.workMode ?? "local",
        createdAt: start.submittedAt,
        updatedAt: start.submittedAt,
      },
      ...(start.parentThreadId
        ? {
            parentThreadKey: threadKeyOnThisMachine(
              start.parentThreadBackend ?? start.backend,
              start.parentThreadId,
              start.parentThreadInstanceId,
              localInstanceId,
            ),
          }
        : {}),
      ...(createdThreadId
        ? { threadKey: buildThreadIdentityKey(start.backend, createdThreadId) }
        : {}),
      selectable: Boolean(createdThreadId || start.progressThread || start.prompt !== undefined),
      title: start.title,
      input: start.prompt === undefined ? [] : [{ type: "text", text: start.prompt }],
    };
  });
}

/**
 * The thread a starting row opens: its own thread once landed, else the
 * thread whose view reports the start (a to-do card's tray). Undefined when
 * there is neither, and the row stays where it is.
 */
export function pendingThreadStartOpenTarget(
  starts: readonly PendingThreadStart[],
  selectionKey: string,
): { backend: AppServerBackendKind; threadId: string } | undefined {
  const entry = starts.find(({ start }) => pendingThreadStartSelectionKey(start.startId) === selectionKey);
  if (!entry) return undefined;
  if (entry.createdThreadId) return { backend: entry.start.backend, threadId: entry.createdThreadId };
  return entry.start.progressThread;
}
