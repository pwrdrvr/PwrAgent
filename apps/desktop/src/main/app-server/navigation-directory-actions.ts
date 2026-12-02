import {
  buildThreadIdentityKey,
  type MarkNavigationDirectorySeenRequest,
  type MarkNavigationDirectorySeenResponse,
} from "@pwragent/shared/contracts/navigation";
import { directoryIncludesCheckout } from "@pwragent/shared/directory-navigation";
import { navigationDirectoryMembershipRevision } from "@pwragent/owner-core/navigation-query-projection";
import {
  NAVIGATION_DIRECTORY_SET_CHANGED_METHOD,
  NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
  navigationInvalidationMayChangeMembership,
  navigationQueryEventRequiresRefresh,
} from "@pwragent/shared/navigation-query-events";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  ArchiveThreadRequest,
  ArchiveThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  RemoveNavigationDirectoryRequest,
  RemoveNavigationDirectoryResponse,
} from "@pwragent/shared/contracts/navigation";
import { getDesktopBackendRegistry } from "./backend-registry";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { loadLocalNavigationQueryIndex, loadSidebarNavigationQueryIndex } from "./navigation-query-source";

const MAX_DIRECTORY_CHECK_ATTEMPTS = 3;

// Events that never change which threads belong to a local directory or whether
// a directory registration exists. Unknown future methods remain conservative.
const NON_DIRECTORY_MEMBERSHIP_METHODS = new Set([
  "federation/eventStream/changed",
  "navigation/remoteThreadPins/changed",
  "navigation/directory/seen",
  "directory/pin/added",
  "directory/pin/removed",
  "directory/pin/reordered",
  "directory/threadsCollapsed/updated",
  "directory/settledCollapsed/updated",
  "directory/snoozedCollapsed/updated",
  "directory/forgeAutomation/updated",
  "thread/pin/added",
  "thread/pin/removed",
  "thread/pin/reordered",
  "thread/settled/updated",
  "thread/snooze/updated",
  "thread/rewound",
  "thread/stackHold/updated",
  "thread/subthreadOrder/updated",
  "thread/subthreadsCollapsed/updated",
  "thread/prAutoDispatch/updated",
  "thread/prAutoDispatch/pendingUpdated",
  "thread/automations/updated",
  "automation/run/updated",
  "serverRequest/resolved",
  "item/tool/requestUserInput",
]);

type DirectoryCheckMode = "archive" | "remove-empty" | "mark-seen";

function eventThreadIds(event: AgentEvent): string[] {
  const params = event.notification.params as {
    threadId?: unknown;
    thread?: { id?: unknown };
    threadIds?: unknown;
  } | undefined;
  const ids: string[] = [];
  if (typeof params?.threadId === "string" && params.threadId) ids.push(params.threadId);
  if (typeof params?.thread?.id === "string" && params.thread.id && !ids.includes(params.thread.id)) {
    ids.push(params.thread.id);
  }
  if (Array.isArray(params?.threadIds)) {
    for (const id of params.threadIds) {
      if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function eventThreadId(event: AgentEvent): string | undefined {
  return eventThreadIds(event)[0];
}

function eventDirectoryKey(event: AgentEvent): string | undefined {
  const params = event.notification.params as { directoryKey?: unknown } | undefined;
  return typeof params?.directoryKey === "string" && params.directoryKey ? params.directoryKey : undefined;
}

function eventSourceMethod(event: AgentEvent): unknown {
  const { method, params } = event.notification;
  return method === "navigation/invalidated"
    ? (params as { sourceMethod?: unknown } | undefined)?.sourceMethod : method;
}

function eventMayChangeDirectoryMembership(event: AgentEvent): boolean {
  if (event.federationTarget?.scope === "remote") return false;
  const { method, params } = event.notification;
  const sourceMethod = eventSourceMethod(event);
  if (sourceMethod === NAVIGATION_LIVE_INDEX_RECONCILED_METHOD) return false;
  if (method !== NAVIGATION_DIRECTORY_SET_CHANGED_METHOD && !navigationQueryEventRequiresRefresh(method, params)) {
    return false;
  }
  if (!navigationInvalidationMayChangeMembership(sourceMethod)) return false;
  if (typeof sourceMethod === "string"
    && (NON_DIRECTORY_MEMBERSHIP_METHODS.has(sourceMethod) || sourceMethod.endsWith("/requestApproval"))) {
    return false;
  }
  return true;
}

function directoryCheckChangeDescription(event: AgentEvent): string {
  const threadId = eventThreadId(event);
  const thread = threadId ? `, thread ${threadId}` : ", no thread ID in event";
  const instance = event.federationTarget?.scope === "remote" ? `, event instance ${event.federationTarget.instanceId}` : "";
  return `${event.backend}, ${event.notification.method}${thread}${instance}`;
}

function eventAffectsDirectoryCheck(params: {
  event: AgentEvent;
  mode: DirectoryCheckMode;
  directoryKey: string;
  relatedDirectoryKeys: ReadonlySet<string>;
  directoryThreadKeys: ReadonlySet<string>;
  hasDisplayedRevision: boolean;
}): boolean {
  const sourceMethod = eventSourceMethod(params.event);
  if (sourceMethod === "navigation/directory/removed") {
    const removedKey = eventDirectoryKey(params.event);
    return !removedKey || params.relatedDirectoryKeys.has(removedKey);
  }
  if (sourceMethod === "thread/archived" || sourceMethod === "thread/deleted") {
    // Archiving or deleting a thread never adds a member to an empty directory.
    if (params.mode === "remove-empty") return false;
    const threadId = eventThreadId(params.event);
    if (!threadId) return true;
    const threadKey = buildThreadIdentityKey(params.event.backend, threadId);
    if (params.directoryThreadKeys.has(threadKey)) return true;
    // With a displayed revision, matchesDisplayedMembership verifies exact membership
    // against what the user saw; an archive outside directoryThreadKeys is unrelated.
    return !params.hasDisplayedRevision;
  }
  return true;
}

function recordRetryableInterruption(params: {
  relevantEvents: readonly AgentEvent[];
  mode: DirectoryCheckMode;
  hasDisplayedRevision: boolean;
  touchedThreadKeys: Set<string>;
}): AgentEvent | undefined {
  for (const event of params.relevantEvents) {
    const ids = eventThreadIds(event);
    if (ids.length === 0 && !params.hasDisplayedRevision && params.mode !== "remove-empty") {
      // Without a displayed revision, an unscoped membership event (e.g. provider refresh
      // or directory-set change) cannot be ruled out on retry because a non-lagging first
      // read may already include newly added target members.
      return event;
    }
    for (const id of ids) {
      params.touchedThreadKeys.add(buildThreadIdentityKey(event.backend, id));
    }
  }
  return undefined;
}

function sameThreadKeySet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((key) => right.has(key));
}

function relatedDirectoryKeysFor(
  directoryKey: string,
  index: Awaited<ReturnType<typeof loadLocalNavigationQueryIndex>>,
  directory: Awaited<ReturnType<typeof loadLocalNavigationQueryIndex>>["directories"][number] | undefined,
): Set<string> {
  const keys = new Set<string>([directoryKey]);
  for (const alias of index.worktreeProjectAliases?.[directoryKey] ?? []) keys.add(alias);
  for (const alias of index.directoryCaseAliases?.[directoryKey] ?? []) keys.add(alias);
  for (const checkoutPath of directory?.checkoutPaths ?? []) keys.add(`directory:${checkoutPath}`);
  return keys;
}

async function matchesDisplayedMembership(directoryKey: string, keys: ReadonlySet<string>, callerReason: string,
  displayedMembershipRevision?: string): Promise<boolean> {
  if (displayedMembershipRevision !== undefined) {
    return displayedMembershipRevision === navigationDirectoryMembershipRevision(directoryKey, keys);
  }
  // Older viewers do not echo a revision. Use the same display policy for
  // their check rather than comparing two newly rebuilt owner inventories.
  const visible = await loadSidebarNavigationQueryIndex({ callerReason });
  const displayed = visible.directories.find((directory) => directory.key === directoryKey);
  return (!visible.coverage || visible.coverage.state === "complete")
    && displayed?.threadKeys.length === keys.size
    && displayed.threadKeys.every((key) => keys.has(key));
}

/** No renderer membership assertion authorizes removing a registration. */
export async function removeLocalNavigationDirectory(
  request: RemoveNavigationDirectoryRequest,
  archiveThread?: (request: ArchiveThreadRequest) => Promise<ArchiveThreadResponse | void>,
): Promise<RemoveNavigationDirectoryResponse> {
  const archiveWorkspace = request.archiveThreads === true && typeof request.directoryKey === "string" && request.directoryKey.startsWith("workspace:");
  if (typeof request.directoryKey !== "string" || (!request.directoryKey.startsWith("directory:") && !archiveWorkspace)) {
    throw new Error("Only a registered project directory can be removed.");
  }
  const mode: DirectoryCheckMode = request.archiveThreads ? "archive" : "remove-empty";
  const hasDisplayedRevision = request.displayedMembershipRevision !== undefined;
  const registry = getDesktopBackendRegistry();
  let observedEvents: AgentEvent[] = [];
  const unsubscribe = registry.onEvent((event) => {
    if (eventMayChangeDirectoryMembership(event)) observedEvents.push(event);
  });
  let members: ArchiveThreadRequest[] = [];
  let checkoutProject = false;
  try {
    let baselineKeys: Set<string> | undefined;
    const touchedThreadKeys = new Set<string>();
    for (let attempt = 0; ; attempt += 1) {
      observedEvents = [];
      const index = await loadLocalNavigationQueryIndex({ callerReason: "remove-navigation-directory", requireVerifiedDirectories: true });
      if (index.coverage && index.coverage.state !== "complete") throw new Error("Owner directory membership is still checking or unavailable. Try again after providers are ready.");
      const directory = index.directories.find((candidate) => directoryIncludesCheckout(candidate, request.directoryKey));
      const keys = new Set(directory?.threadKeys ?? []);
      const relatedKeys = relatedDirectoryKeysFor(request.directoryKey, index, directory);
      const relevantEvents = observedEvents.filter((event) => eventAffectsDirectoryCheck({
        event, mode, directoryKey: request.directoryKey, relatedDirectoryKeys: relatedKeys,
        directoryThreadKeys: keys, hasDisplayedRevision,
      }));
      if (relevantEvents.length > 0) {
        baselineKeys ??= keys;
        const unscopedEvent = recordRetryableInterruption({ relevantEvents, mode, hasDisplayedRevision, touchedThreadKeys });
        if (!unscopedEvent && attempt + 1 < MAX_DIRECTORY_CHECK_ATTEMPTS) continue;
        const reportedEvent = unscopedEvent ?? relevantEvents[0]!;
        throw new Error(`Owner state changed during the directory check (${directoryCheckChangeDescription(reportedEvent)}). Refresh navigation and try again.`);
      }
      if (Object.values(index.directoryCaseAliases ?? {}).some((aliases) => aliases.includes(request.directoryKey))) {
        throw new Error("This directory is shown under another spelling. Choose the project from Directories.");
      }
      if (directory && directory.key !== request.directoryKey) {
        throw new Error("This checkout belongs to a group. Choose the project from Directories.");
      }
      checkoutProject = Boolean(directory?.checkoutPaths);
      if (checkoutProject && !request.archiveThreads) {
        throw new Error("Use Project Checkouts to ungroup this project.");
      }
      if (archiveWorkspace && directory?.kind !== "workspace") throw new Error("This workspace is no longer available on its owner.");
      if (request.archiveThreads && !directory) {
        throw new Error("Directory membership changed. Refresh navigation and try again.");
      }
      if (request.archiveThreads && directory) {
        if (!hasDisplayedRevision && baselineKeys
          && (!sameThreadKeySet(baselineKeys, keys) || [...touchedThreadKeys].some((key) => keys.has(key)))) {
          throw new Error("Directory membership changed. Refresh navigation and try again.");
        }
        const matches = await matchesDisplayedMembership(request.directoryKey, keys, "remove-navigation-directory", request.displayedMembershipRevision);
        const postMatchEvents = observedEvents.filter((event) => eventAffectsDirectoryCheck({
          event, mode, directoryKey: request.directoryKey, relatedDirectoryKeys: relatedKeys,
          directoryThreadKeys: keys, hasDisplayedRevision,
        }));
        if (postMatchEvents.length > 0) {
          baselineKeys ??= keys;
          const unscopedEvent = recordRetryableInterruption({ relevantEvents: postMatchEvents, mode, hasDisplayedRevision, touchedThreadKeys });
          if (!unscopedEvent && attempt + 1 < MAX_DIRECTORY_CHECK_ATTEMPTS) continue;
          throw new Error("Directory membership changed. Refresh navigation and try again.");
        }
        if (!matches) {
          throw new Error("Directory membership changed. Refresh navigation and try again.");
        }
        const threads = new Map(index.threads.map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread]));
        members = [...keys].map((key) => {
          const thread = threads.get(key);
          if (!thread || thread.federation?.ref.target.scope === "remote") {
            throw new Error("Directory membership could not be resolved completely on this owner.");
          }
          return { backend: thread.source, threadId: thread.id };
        });
        if (members.length && !archiveThread) throw new Error("Directory archiving is unavailable on this instance.");
      }
      if (directory && ((!archiveWorkspace && directory.kind !== "directory") || (!request.archiveThreads && directory.threadKeys.length > 0))) {
        throw new Error("This directory contains threads. Refresh navigation before removing it.");
      }
      if (!request.archiveThreads) {
        const worktreeKeys = index.worktreeProjectAliases?.[request.directoryKey];
        const caseAliases = index.directoryCaseAliases?.[request.directoryKey];
        await getDesktopOverlayStore().removeDirectoryRegistration({
          directoryKey: request.directoryKey,
          worktreeKeys,
          caseAliasKeys: caseAliases,
        });
      }
      break;
    }
  } finally { unsubscribe(); }
  if (request.archiveThreads) {
    const cleanup: ArchiveThreadResponse["cleanup"] = [];
    let skippedBusy = 0;
    for (const member of members) {
      const response = await archiveThread!(member);
      // A working thread is skipped, never forced, as Settle Unpinned… does.
      if (response?.refusal) skippedBusy += 1;
      cleanup.push(...(response?.cleanup ?? []));
    }
    const skipped = skippedBusy > 0 ? { skippedBusy } : {};
    // Workspaces is a permanent navigation group, not a project registration.
    if (archiveWorkspace) return { directoryKey: request.directoryKey, cleanup, ...skipped };
    // The project stays while it still holds a working thread.
    if (checkoutProject || skippedBusy > 0) return { directoryKey: request.directoryKey, cleanup, registrationRetained: true, ...skipped };
    // Archiving can race new threads. Never hide a directory that still owns work.
    const response = await removeLocalNavigationDirectory({ ...request, archiveThreads: false });
    return { ...response, cleanup };
  }
  await getDesktopBackendRegistry().publishLocalEvent({ backend: "codex", notification: {
    method: "navigation/directory/removed", params: { directoryKey: request.directoryKey },
  } });
  return { directoryKey: request.directoryKey };
}

/** Capture owner membership and seen watermarks together, before one atomic write. */
export async function markLocalNavigationDirectorySeen(
  request: MarkNavigationDirectorySeenRequest,
): Promise<MarkNavigationDirectorySeenResponse> {
  if (typeof request.directoryKey !== "string" || !request.directoryKey) throw new Error("A directory identity is required.");
  const hasDisplayedRevision = request.displayedMembershipRevision !== undefined;
  const registry = getDesktopBackendRegistry();
  let observedEvents: AgentEvent[] = [];
  const unsubscribe = registry.onEvent((event) => {
    // Activity can advance updatedAt while we read; the captured watermark
    // leaves those newer updates unread. Only membership changes invalidate it.
    if (eventMayChangeDirectoryMembership(event)) observedEvents.push(event);
  });
  let changedCount = 0;
  try {
    let baselineKeys: Set<string> | undefined;
    const touchedThreadKeys = new Set<string>();
    for (let attempt = 0; ; attempt += 1) {
      observedEvents = [];
      const index = await loadLocalNavigationQueryIndex({ callerReason: "mark-navigation-directory-seen", requireVerifiedDirectories: true });
      if (index.coverage && index.coverage.state !== "complete") throw new Error("Owner directory membership is still checking or unavailable. Try again after providers are ready.");
      const directory = index.directories.find((candidate) => candidate.key === request.directoryKey);
      const keys = new Set(directory?.threadKeys ?? []);
      const relatedKeys = relatedDirectoryKeysFor(request.directoryKey, index, directory);
      const relevantEvents = observedEvents.filter((event) => eventAffectsDirectoryCheck({
        event, mode: "mark-seen", directoryKey: request.directoryKey, relatedDirectoryKeys: relatedKeys,
        directoryThreadKeys: keys, hasDisplayedRevision,
      }));
      if (relevantEvents.length > 0) {
        baselineKeys ??= keys;
        const unscopedEvent = recordRetryableInterruption({ relevantEvents, mode: "mark-seen", hasDisplayedRevision, touchedThreadKeys });
        if (!unscopedEvent && attempt + 1 < MAX_DIRECTORY_CHECK_ATTEMPTS) continue;
        const reportedEvent = unscopedEvent ?? relevantEvents[0]!;
        throw new Error(`Owner state changed during the directory check (${directoryCheckChangeDescription(reportedEvent)}). Refresh navigation and try again.`);
      }
      if (!directory) throw new Error("This directory is no longer available on its owner.");
      if (!hasDisplayedRevision && baselineKeys
        && (!sameThreadKeySet(baselineKeys, keys) || [...touchedThreadKeys].some((key) => keys.has(key)))) {
        throw new Error("Directory membership changed. Refresh navigation and try again.");
      }
      const matches = await matchesDisplayedMembership(request.directoryKey, keys, "mark-navigation-directory-seen", request.displayedMembershipRevision);
      const postMatchEvents = observedEvents.filter((event) => eventAffectsDirectoryCheck({
        event, mode: "mark-seen", directoryKey: request.directoryKey, relatedDirectoryKeys: relatedKeys,
        directoryThreadKeys: keys, hasDisplayedRevision,
      }));
      if (postMatchEvents.length > 0) {
        baselineKeys ??= keys;
        const unscopedEvent = recordRetryableInterruption({ relevantEvents: postMatchEvents, mode: "mark-seen", hasDisplayedRevision, touchedThreadKeys });
        if (!unscopedEvent && attempt + 1 < MAX_DIRECTORY_CHECK_ATTEMPTS) continue;
        throw new Error("Directory membership changed. Refresh navigation and try again.");
      }
      if (!matches) {
        throw new Error("Directory membership changed. Refresh navigation and try again.");
      }
      const members = new Map(index.threads.filter((thread) => keys.has(buildThreadIdentityKey(thread.source, thread.id)))
        .map((thread) => [buildThreadIdentityKey(thread.source, thread.id), thread]));
      if ([...keys].some((key) => !members.has(key)) || [...members.values()].some((thread) => thread.federation?.ref.target.scope === "remote")) {
        throw new Error("Directory membership could not be resolved completely on this owner.");
      }
      changedCount = getDesktopOverlayStore().markNavigationThreadsSeen([...members.values()]
        .filter((thread) => thread.inbox.inInbox)
        .map((thread) => ({ backend: thread.source, threadId: thread.id, seenUpdatedAt: thread.updatedAt })));
      break;
    }
  } finally { unsubscribe(); }
  const response = { directoryKey: request.directoryKey, changedCount };
  if (changedCount) await registry.publishLocalEvent({ backend: "codex", notification: {
    method: "navigation/directory/seen", params: response,
  } });
  return response;
}
