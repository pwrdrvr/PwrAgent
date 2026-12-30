import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { SETTLE_DIRECTORY_UNPINNED_MAX_THREADS } from "@pwragent/shared/contracts/thread-settle";
import { readDirectoryGitRevisions } from "@pwragent/shared/navigation-metadata-dependencies";
import {
  NAVIGATION_INVALIDATION_IDENTITY_MAX_LENGTH,
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD,
  navigationQueryEventRequiresRefresh,
  readNavigationSidebarEnrichmentRows,
} from "@pwragent/shared/navigation-query-events";

export const NAVIGATION_EVENT_METHODS = new Set<string>([
  NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD,
  "thread/rewound",
  "thread/dependencies/updated",
  "thread/scheduledAction/updated",
  "automation/run/transcript/updated",
  "automation/run/updated",
  "directory/pin/added",
  "directory/pin/removed",
  "directory/pin/reordered",
  "directory/threadsCollapsed/updated",
  "directory/settledCollapsed/updated",
  "directory/snoozedCollapsed/updated",
  "directory/forgeAutomation/updated",
  "navigation/directoryGitStatus/updated",
  "navigation/threadDirectories/updated",
  "navigation/threadGitWorkingState/updated",
  "navigation/providerThreads/refreshed",
  "navigation/thread/seen",
  "navigation/directory/seen",
  "navigation/directory/removed",
  "pullRequest/status/updated",
  "thread/acpRuntime/updated",
  "thread/agent/updated",
  "thread/archived",
  "thread/automations/updated",
  "thread/backgroundTasks/updated",
  "thread/checkoutHibernation/updated",
  "thread/codexEnvironment/updated",
  "thread/codexInvalidIdRecovery/updated",
  "thread/executionMode/queueCleared",
  "thread/executionMode/queued",
  "thread/executionMode/updated",
  "thread/lock/updated",
  "thread/modelSettings/updated",
  "thread/name/updated",
  "thread/parent/cleared",
  "thread/parent/set",
  "thread/pin/added",
  "thread/pin/removed",
  "thread/pin/reordered",
  "thread/reactions/updated",
  "thread/settled/updated",
  "thread/snooze/updated",
  "thread/prAutoDispatch/pendingUpdated",
  "thread/prAutoDispatch/updated",
  "thread/prWatches/updated",
  "thread/pullRequests/updated",
  "thread/sessionWakes/updated",
  "thread/started",
  "thread/status/changed",
  "thread/subAgents/updated",
  "thread/taskMonitorWakeGuard/updated",
  "thread/subthreadOrder/updated",
  "thread/subthreadsCollapsed/updated",
  "thread/turnQueue/reordered",
  "thread/turnQueue/updated",
  "thread/unarchived",
  "turn/cancelled",
  "turn/completed",
  "turn/failed",
  "turn/started",
]);

/**
 * The `navigation/invalidated` a local event sends navigation subscribers,
 * if any. Never the source payload: turn output, queue input, agent
 * configuration and complete child orders belong to exact detail demand.
 * Identity fields are bounded independently of the provider's payload.
 */
export function navigationInvalidationForLocalEvent(event: AgentEvent): AgentEvent | undefined {
  if (!NAVIGATION_EVENT_METHODS.has(event.notification.method)
    || (event.notification.method === "thread/subAgents/updated"
      && !navigationQueryEventRequiresRefresh(event.notification.method, event.notification.params))) {
    return undefined;
  }
  const params = event.notification.params as Record<string, unknown>;
  const thread = params.thread as Record<string, unknown> | undefined;
  const action = params.action as Record<string, unknown> | undefined;
  const identity = (value: unknown): string | undefined =>
    typeof value === "string" && value.length <= NAVIGATION_INVALIDATION_IDENTITY_MAX_LENGTH ? value : undefined;
  return {
    backend: event.backend,
    ...(event.navigationDirectoryScope ? { navigationDirectoryScope: event.navigationDirectoryScope } : {}),
    notification: {
      method: "navigation/invalidated",
      params: {
        // Sparse pin consumers can exist without an owner sidebar. They still
        // need a row hint on resume, even when nobody is watching a live index.
        sourceMethod: event.notification.method === "thread/started" && params.navigationChanged === false
          ? NAVIGATION_THREAD_SUMMARY_UPDATED_METHOD : event.notification.method,
        // Older viewers still receive the notice. Current viewers can refresh
        // selected detail without marking collections stale.
        ...(event.notification.method === "thread/prWatches/updated" && event.notification.params.ciWatchMarksChanged === false
          ? { ciWatchMarksChanged: false as const } : {}),
        ...(event.notification.method === "navigation/threadGitWorkingState/updated"
          ? { worktreePath: identity(params.worktreePath) } : {}),
        threadId: identity(params.threadId ?? thread?.id ?? action?.threadId),
        // One Settle or Snooze commit can change many threads; each moves a page anchor.
        ...((event.notification.method === "thread/settled/updated"
          || event.notification.method === "thread/snooze/updated") && Array.isArray(params.threadIds)
          ? { threadIds: params.threadIds.slice(0, SETTLE_DIRECTORY_UNPINNED_MAX_THREADS).map(identity).filter((id): id is string => Boolean(id)) } : {}),
        ...(event.notification.method === "thread/settled/updated" && params.settledAt !== undefined
          ? { settled: true } : {}),
        ...(event.notification.method === "navigation/directoryGitStatus/updated"
          || event.notification.method === "directory/forgeAutomation/updated"
          ? { directoryKey: identity(params.directoryKey) } : {}),
        ...(event.notification.method === "navigation/directoryGitStatus/updated"
          ? { directoryGitRevisions: readDirectoryGitRevisions(params.directoryGitRevisions) } : {}),
        ...(event.notification.method === NAVIGATION_SIDEBAR_ENRICHMENT_UPDATED_METHOD
          ? { sidebarEnrichmentRows: readNavigationSidebarEnrichmentRows(params.sidebarEnrichmentRows) } : {}),
        automationId: identity(params.automationId),
        runId: identity(params.runId),
      },
    },
  };
}
