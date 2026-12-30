import { isAppServerBackendKind, type NavigationDirectoryGitRevisions, type NavigationIdentity } from "./contracts/navigation";
import type { AppServerBackendScope } from "./contracts/normalized-app-server";
import { readDirectoryGitRevisions } from "./navigation-metadata-dependencies";

/**
 * An owner's directory identity set (key, kind, label, path, origin and
 * availability) changed, or a viewer just subscribed to the `directory_set`
 * event class (`reason: "subscribed"`), which acknowledges the watch. Only an
 * owner advertising `navigation_directory_set_events` sends it, and only to
 * `directory_set` subscribers. It carries no rows.
 */
export const NAVIGATION_DIRECTORY_SET_CHANGED_METHOD = "navigation/directorySet/changed";
export const NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD = "navigation/sidebarEnrichment/updated";

export const NAVIGATION_SIDEBAR_ENRICHMENT_MAX_ROWS = 32;

/** An omitted or invalid scope requires a refresh of every row-bearing page. */
export function readNavigationSidebarEnrichmentRows(value: unknown): readonly NavigationIdentity[] | undefined {
  return readOwnerRows(value);
}

function readOwnerRows(value: unknown): readonly NavigationIdentity[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > NAVIGATION_SIDEBAR_ENRICHMENT_MAX_ROWS) return undefined;
  const rows: NavigationIdentity[] = [];
  for (const row of value) {
    if (!row || typeof row.backend !== "string" || row.backend.length > 128 || !isAppServerBackendKind(row.backend)
      || typeof row.threadId !== "string" || !row.threadId || row.threadId.length > 128 || row.ownerInstanceId !== undefined) return undefined;
    rows.push({ backend: row.backend, threadId: row.threadId });
  }
  return rows;
}

// A known thread's point summary may have changed without a membership change.
export const NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD = "navigation/threadSummary/updated";
/** Stack projections changed without a locally authoritative PR status. */
export const NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD = "navigation/stackMembership/updated";
// The owner has already published the new observation. Viewers still need to refetch.
export const NAVIGATION_LIVE_INDEX_RECONCILED_METHOD = "navigation/liveIndex/reconciled";

/** Maximum length of an identity carried by a compact navigation invalidation. */
export const NAVIGATION_INVALIDATION_IDENTITY_MAX_LENGTH = 1_024;

export const NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS = 100;
export const NAVIGATION_DIRECTORY_SCOPE_MAX_BYTES = 16 * 1024;

/** Never use a partial reconciliation to exclude a page. Charge keys to the
 * ordinary directory scope budget and allow one fixed-size revision pair per key. */
export function readReconciledDirectoryGit(value: unknown): ReadonlyMap<string, NavigationDirectoryGitRevisions> | undefined {
  if (!Array.isArray(value) || !value.length || value.length > NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS) return undefined;
  const changes = new Map<string, NavigationDirectoryGitRevisions>();
  for (const change of value) {
    const revisions = readDirectoryGitRevisions(change?.revisions);
    if (!revisions || typeof change.key !== "string" || !change.key
      || change.key.length > NAVIGATION_INVALIDATION_IDENTITY_MAX_LENGTH || changes.has(change.key)) return undefined;
    changes.set(change.key, revisions);
  }
  return readNavigationDirectoryScope({ version: 1, directoryKeys: [...changes.keys()] }) ? changes : undefined;
}

/** Everything one reconciliation changed, when no thread changed groups. The
 * directory Git part is nested because an older viewer reads the top-level
 * `directoryGitChanges` as the whole change. */
export type NavigationReconciledRows = {
  backend: AppServerBackendScope;
  rows: readonly NavigationIdentity[];
  directoryGitChanges?: readonly { key: string; revisions: NavigationDirectoryGitRevisions }[];
};

/** Any unreadable part voids the whole list. A partial one could hide a change. */
export function readNavigationReconciledRows(value: unknown): {
  backend: AppServerBackendScope;
  rows: readonly NavigationIdentity[];
  directoryGit?: ReadonlyMap<string, NavigationDirectoryGitRevisions>;
} | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { backend, rows: listed, directoryGitChanges } = value as Partial<NavigationReconciledRows>;
  if (typeof backend !== "string" || (backend !== "all" && !isAppServerBackendKind(backend))) return undefined;
  const rows = readOwnerRows(listed);
  const directoryGit = directoryGitChanges === undefined ? undefined : readReconciledDirectoryGit(directoryGitChanges);
  if (!rows || (directoryGitChanges !== undefined && !directoryGit)) return undefined;
  return { backend, rows, ...(directoryGit ? { directoryGit } : {}) };
}

/** Everything one reconciliation changed when directory activity or launchpad
 * metadata changed without membership changes. Carried separately from
 * `reconciledRows` and `directoryGitChanges` so older peers keep broad refresh. */
export type NavigationReconciledDirectories = {
  backend: AppServerBackendScope;
  directoryKeys: readonly string[];
  rows?: readonly NavigationIdentity[];
  directoryGitChanges?: readonly { key: string; revisions: NavigationDirectoryGitRevisions }[];
};

/** Any unreadable part voids the whole scope. A partial one could hide a change. */
export function readNavigationReconciledDirectories(value: unknown): {
  backend: AppServerBackendScope;
  directoryKeys: ReadonlySet<string>;
  rows?: readonly NavigationIdentity[];
  directoryGit?: ReadonlyMap<string, NavigationDirectoryGitRevisions>;
} | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { backend, directoryKeys: listedKeys, rows: listedRows, directoryGitChanges } = value as Partial<NavigationReconciledDirectories>;
  if (typeof backend !== "string" || (backend !== "all" && !isAppServerBackendKind(backend))) return undefined;
  const scoped = readNavigationDirectoryScope({ version: 1, directoryKeys: listedKeys });
  if (!scoped?.length) return undefined;
  const directoryKeys = new Set(scoped);
  if (directoryKeys.size !== scoped.length) return undefined;
  const rows = listedRows === undefined ? undefined : readOwnerRows(listedRows);
  const directoryGit = directoryGitChanges === undefined ? undefined : readReconciledDirectoryGit(directoryGitChanges);
  if ((listedRows !== undefined && !rows) || (directoryGitChanges !== undefined && !directoryGit)) return undefined;
  return { backend, directoryKeys, ...(rows ? { rows } : {}), ...(directoryGit ? { directoryGit } : {}) };
}

/** Validate once per event, before a viewer uses an owner's exclusion proof. */
export function readNavigationDirectoryScope(value: unknown): readonly string[] | undefined {
  if (!value || typeof value !== "object") return undefined;
  const scope = value as { version?: unknown; directoryKeys?: unknown };
  if (scope.version !== 1 || !Array.isArray(scope.directoryKeys)
    || scope.directoryKeys.length > NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS) return undefined;
  let characters = 0;
  for (const key of scope.directoryKeys) {
    if (typeof key !== "string" || !key || key.length > NAVIGATION_INVALIDATION_IDENTITY_MAX_LENGTH) return undefined;
    characters += key.length;
  }
  if (characters > NAVIGATION_DIRECTORY_SCOPE_MAX_BYTES) return undefined;
  // Shared runs without DOM or Node globals. JSON escapes lone surrogates;
  // iteration counts paired supplementary code points as four UTF-8 bytes.
  let bytes = 0;
  for (const character of JSON.stringify({ version: 1, directoryKeys: scope.directoryKeys })) {
    const point = character.codePointAt(0)!;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes > NAVIGATION_DIRECTORY_SCOPE_MAX_BYTES) return undefined;
  }
  return scope.directoryKeys as string[];
}

const ROW_CHANGE_METHODS = new Set([
  "navigation/invalidated", "federation/eventStream/changed",
  "thread/started", "thread/archived", "thread/deleted", "thread/unarchived", "thread/status/changed",
  "navigation/thread/seen", "thread/name/updated", "thread/rewound", "thread/stackHold/updated",
  "thread/pullRequests/updated", "pullRequest/status/updated", "thread/reactions/updated", "thread/lock/updated",
  "thread/checkoutHibernation/updated",
  "thread/pin/added", "thread/pin/removed", "thread/pin/reordered", "thread/settled/updated", "thread/snooze/updated",
  "thread/agent/updated", "thread/parent/set", "thread/parent/cleared", "thread/turnQueue/updated",
  // A row's Waiting mark (`dependencyWaiting`) follows its registrations.
  "thread/dependencies/updated",
  "thread/subthreadOrder/updated", "thread/subthreadsCollapsed/updated", "thread/subAgents/updated",
  "thread/backgroundTasks/updated", "thread/sessionWakes/updated", "thread/modelSettings/updated", "thread/executionMode/updated", "thread/executionMode/queued",
  "thread/executionMode/queueCleared", "thread/prAutoDispatch/updated", "thread/prAutoDispatch/pendingUpdated",
  "thread/prWatches/updated",
  "thread/automations/updated", "automation/run/updated",
  "directory/pin/added", "directory/pin/removed", "directory/pin/reordered", "directory/threadsCollapsed/updated",
  "directory/settledCollapsed/updated",
  "directory/snoozedCollapsed/updated",
  "directory/forgeAutomation/updated",
  "navigation/providerThreads/refreshed", "navigation/remoteThreadPins/changed",
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  "navigation/directory/seen", "navigation/directory/removed", "navigation/directoryGitStatus/updated",
  "navigation/threadGitWorkingState/updated", "navigation/threadDirectories/updated",
  "turn/started", "turn/completed", "turn/failed", "turn/cancelled",
  "serverRequest/resolved", "mcpServer/elicitation/request", "mcpServer/elicitation/complete", "item/tool/requestUserInput",
]);

/** Streamed text, token accounting and tool deltas do not refresh collection queries. */
export function navigationQueryEventRequiresRefresh(method: string, params?: unknown): boolean {
  if (method === "thread/sessionWakes/updated" && params && typeof params === "object") {
    return "navigationChanged" in params && params.navigationChanged === true;
  }
  if ((method === "thread/prWatches/updated" || method === "navigation/invalidated") && params && typeof params === "object") {
    const { ciWatchMarksChanged, sourceMethod, threadId } = params as { ciWatchMarksChanged?: unknown; sourceMethod?: unknown; threadId?: unknown };
    if (ciWatchMarksChanged === false && typeof threadId === "string" && threadId
      && (method === "thread/prWatches/updated" || sourceMethod === "thread/prWatches/updated")) return false;
  }
  if (method === "federation/eventStream/changed" && params && typeof params === "object"
    && "navigationContinuous" in params && params.navigationContinuous === true) return false;
  if ((method === "thread/subAgents/updated" || method === "thread/started") && params && typeof params === "object"
    && "navigationChanged" in params && params.navigationChanged === false) return false;
  if (method === "thread/operatorRequests/changed") {
    return Boolean(params && typeof params === "object" && (params as { reason?: unknown }).reason === "questions");
  }
  return ROW_CHANGE_METHODS.has(method) || method.endsWith("/requestApproval");
}

export function normalizedNavigationPullRequestKey(value: string): string | undefined {
  const match = /^([^/#]+)\/([^/#]+(?:\/[^/#]+)+)#(\d+)$/.exec(value.trim().toLowerCase());
  if (!match) return undefined;
  const [, provider, repository, number] = match;
  const host = provider === "github" || provider === "gitlab" ? `${provider}.com` : provider;
  return `${host}/${repository}#${number}`;
}

/** PR numbers identify a request only within its repository. */
export function navigationPullRequestKeysMayMatch(left: string, right: string): boolean {
  if (left === right) return true;
  const leftKey = normalizedNavigationPullRequestKey(left);
  const rightKey = normalizedNavigationPullRequestKey(right);
  // Unknown wire formats cannot exclude an attachment.
  return !leftKey || !rightKey || leftKey === rightKey;
}

// Only these events are known to leave group membership unchanged. Creation,
// archive, reparenting, provider refreshes and unknown future events retain
// discovery coverage even when the new child's identity is not subscribed yet.
// A thread id on one of these also limits the read to that thread's pin batches.
// A notice other threads' rows depend on belongs in SHARED_ROW_RESOURCE_METHODS too.
// Never list one that can move a thread to another worktree: a worktree notice
// reads only the batches whose held rows show its path.
const THREAD_ROW_ONLY_METHODS = new Set([
  NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD,
  NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD,
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  "thread/dependencies/updated", "thread/scheduledAction/updated", "thread/operatorRequests/changed",
  "thread/status/changed", "thread/name/updated", "thread/rewound", "navigation/thread/seen",
  "thread/pullRequests/updated", "pullRequest/status/updated", "thread/reactions/updated", "thread/lock/updated", "thread/agent/updated",
  "thread/acpRuntime/updated", "thread/automations/updated",
  "thread/codexEnvironment/updated", "thread/codexInvalidIdRecovery/updated",
  "thread/modelSettings/updated", "thread/executionMode/updated", "thread/executionMode/queued",
  "thread/executionMode/queueCleared", "thread/prAutoDispatch/updated", "thread/prAutoDispatch/pendingUpdated",
  "thread/turnQueue/updated", "thread/turnQueue/reordered",
  // A row's hibernation marks; hibernating never moves a thread between groups.
  "thread/checkoutHibernation/updated",
  // A row's CI watch marks; watches never move a thread between groups.
  "thread/prWatches/updated",
  "navigation/threadGitWorkingState/updated", "navigation/directoryGitStatus/updated",
  // Subagent detail and native-group presence belong to the named parent.
  // Ordinary child discovery uses thread/started and thread/parent/set.
  "thread/subAgents/updated",
  // Background tasks only toggle the owning row's working marker.
  "thread/backgroundTasks/updated",
  // A backend's own scheduled wakes refresh its row and Waiting for panel.
  "thread/sessionWakes/updated",
  "thread/taskMonitorWakeGuard/updated",
  "turn/started", "turn/completed", "turn/failed", "turn/cancelled",
]);

export function navigationInvalidationMayChangeMembership(sourceMethod: unknown): boolean {
  return typeof sourceMethod !== "string" || !THREAD_ROW_ONLY_METHODS.has(sourceMethod);
}

// Row-only notices that name a worktree, repository or pull request. Any number
// of threads can show it, so a thread id beside it does not bound the change.
const SHARED_ROW_RESOURCE_METHODS = new Set([
  NAVIGATION_STACK_MEMBERSHIP_UPDATED_METHOD,
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  "navigation/threadGitWorkingState/updated", "navigation/directoryGitStatus/updated", "pullRequest/status/updated",
]);

/** The only thread whose row a notice can change, or undefined when it may change others. */
export function navigationInvalidationOnlyThreadId(sourceMethod: unknown, threadId: unknown): string | undefined {
  return typeof threadId === "string" && threadId && !navigationInvalidationMayChangeMembership(sourceMethod)
    && !SHARED_ROW_RESOURCE_METHODS.has(sourceMethod as string) ? threadId : undefined;
}

/** Same path precedence used by owner working-state probes and visible rows. */
export function navigationWorkingStatePath(thread: {
  projectKey?: string;
  linkedDirectories: readonly { kind?: string; path?: string; worktreePath?: string }[];
}): string | undefined {
  return thread.projectKey?.trim()
    || thread.linkedDirectories.find((directory) => directory.worktreePath?.trim())?.worktreePath?.trim()
    || thread.linkedDirectories.find((directory) => directory.kind === "local" && directory.path?.trim())?.path?.trim();
}
