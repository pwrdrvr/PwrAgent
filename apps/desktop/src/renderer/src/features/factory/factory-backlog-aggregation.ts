import {
  FACTORY_DELIVERY_LOOP_TERMINAL_STATES,
  mapDeliveryStateToColumn,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopPlannedAction,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryHostRef } from "@pwragent/shared/factory-guided-setup";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";

export function isIssueInDeliveryPipeline(issue: FactoryDeliveryLoopIssueInput): boolean {
  if (FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(issue.state)) return false;
  if (issue.liveTask?.status === "running") return true;
  const col = mapDeliveryStateToColumn(issue.state);
  return col === "in_progress" || col === "in_review";
}

export function selectScopedDeliveryLoopSnapshots(params: {
  snapshots: readonly FactoryDeliveryLoopSnapshot[];
  scope: "all" | string;
  selectedProjectKeys?: ReadonlySet<string>;
}): FactoryDeliveryLoopSnapshot[] {
  const { snapshots, scope, selectedProjectKeys } = params;
  const seen = new Set<string>();
  const matched: FactoryDeliveryLoopSnapshot[] = [];
  for (const snapshot of snapshots) {
    if (seen.has(snapshot.projectKey)) continue;
    const inScope = selectedProjectKeys
      ? selectedProjectKeys.has(snapshot.projectKey)
      : (scope === "all" || scope === snapshot.projectKey);
    if (!inScope) continue;
    seen.add(snapshot.projectKey);
    matched.push(snapshot);
  }
  return matched;
}

export interface ProjectDeliveryLoopMeta {
  projectKey: string;
  enrolled: boolean;
  live: boolean;
  liveAvailable: boolean;
  wipCap: number;
  pipelineIssues: FactoryDeliveryLoopIssueInput[];
  pipelineIssueIds: ReadonlySet<string>;
  wipFull: boolean;
  dispatchNote?: string;
  plannedByIssueId: ReadonlyMap<string, FactoryDeliveryLoopPlannedAction>;
}

export function computeProjectDeliveryLoopMeta(
  snapshot: FactoryDeliveryLoopSnapshot,
): ProjectDeliveryLoopMeta {
  const enrolled = Boolean(snapshot.config.enrolled);
  const wipCap = Math.max(1, Math.min(9, snapshot.config.caps.perTick.implement ?? 2));
  const pipelineIssues = enrolled
    ? snapshot.issues.filter((issue) => {
      if (issue.adoptedThread && issue.state === "todo") return true;
      const hold = snapshot.dispatchHoldsByIssueId?.[issue.id];
      return (!hold || hold.kind === "adopted_thread") && isIssueInDeliveryPipeline(issue);
    })
    : [];
  const pipelineIssueIds = new Set(pipelineIssues.map((issue) => issue.id));
  const wipFull = enrolled && pipelineIssues.length >= wipCap;
  const live = enrolled && snapshot.config.mode === "live";
  const liveAvailable = Boolean(snapshot.liveExecutionAvailable);
  const dispatchNote = live
    ? undefined
    : !enrolled
      ? "Enroll the loop to dispatch"
      : liveAvailable
        ? "Dry run · switch the loop to Live to dispatch"
        : "Dry run · Live dispatch isn't available on this host";
  const plannedByIssueId = new Map<string, FactoryDeliveryLoopPlannedAction>();
  for (const action of snapshot.lastTick?.actions ?? []) {
    plannedByIssueId.set(action.issueId, action);
  }
  return {
    projectKey: snapshot.projectKey,
    enrolled,
    live,
    liveAvailable,
    wipCap,
    pipelineIssues,
    pipelineIssueIds,
    wipFull,
    dispatchNote,
    plannedByIssueId,
  };
}

/**
 * Counts open, non-terminal delivery-loop intake issues across all scoped
 * project snapshots, deduplicating local to-dos already counted in `todoIds`.
 */
export function countOpenDeliveryLoopIssues(
  snapshots: readonly FactoryDeliveryLoopSnapshot[],
  renderedTodoIds?: ReadonlySet<string>,
): number {
  let count = 0;
  for (const snapshot of snapshots) {
    for (const issue of snapshot.issues) {
      if (FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(issue.state)) continue;
      if (
        issue.source === "local_todo"
        && issue.sourceTodoId
        && renderedTodoIds?.has(issue.sourceTodoId)
      ) {
        continue;
      }
      count += 1;
    }
  }
  return count;
}

export function formatDeliveryLoopClockTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export type ConfirmedGoLiveTargetResolution =
  | {
    ok: true;
    projectKey: string;
    projectLabel: string;
  }
  | {
    ok: false;
    error: string;
  };

/**
 * Validates that a confirmed Go-live activation names an explicit tracked project
 * matching the previewed dry-run plan — never defaulting silently to `projects[0]`.
 */
export function resolveConfirmedGoLiveTarget(params: {
  confirmedProjectKey: string | undefined;
  planProjectKey?: string;
  projects: readonly Pick<FactoryProjectOption, "key" | "label">[];
  fallbackLabel?: string;
}): ConfirmedGoLiveTargetResolution {
  const confirmedKey = params.confirmedProjectKey?.trim();
  if (!confirmedKey) {
    return { ok: false, error: "Select a repository before switching the delivery loop to Live." };
  }
  const planKey = params.planProjectKey?.trim();
  if (planKey && planKey !== confirmedKey) {
    return {
      ok: false,
      error: "Dry-run preview does not match the selected repository. Re-run dry-run before going live.",
    };
  }
  const matched = params.projects.find((project) => project.key === confirmedKey);
  if (!matched) {
    return { ok: false, error: "Selected repository is no longer tracked in Factory." };
  }
  return {
    ok: true,
    projectKey: matched.key,
    projectLabel: matched.label || params.fallbackLabel || matched.key,
  };
}

/**
 * Resolves the federation repository policy summary for a project using its
 * normalized `repositoryKey` or GitHub origin slug, falling back to an optional
 * single-project summary when provided.
 */
export function resolveFactoryProjectFederationPolicy(params: {
  project: Pick<FactoryProjectOption, "repositoryKey" | "origin"> | undefined;
  federationPoliciesByRepo?: Readonly<Record<string, FactoryFederationRepositoryPolicySummary | undefined>>;
  fallbackPolicy?: FactoryFederationRepositoryPolicySummary;
}): FactoryFederationRepositoryPolicySummary | undefined {
  const { project, federationPoliciesByRepo, fallbackPolicy } = params;
  if (federationPoliciesByRepo && project) {
    const repoKey = project.repositoryKey?.toLowerCase()
      ?? (project.origin ? `github.com/${project.origin.owner}/${project.origin.repository}`.toLowerCase() : undefined);
    if (repoKey && repoKey in federationPoliciesByRepo) {
      return federationPoliciesByRepo[repoKey];
    }
  }
  return fallbackPolicy;
}

/**
 * Resolves the executing owner host for a tracked project using the same
 * `federationPoliciesByRepo` -> `project.peers[0]` -> `localHost` precedence
 * across both `FactoryBacklogView` (Go-live preview/confirm) and `FactoryWindow`
 * (Go-live ActionReceipt).
 */
export function resolveFactoryProjectOwnerHost(params: {
  project: Pick<FactoryProjectOption, "remoteOnly" | "repositoryKey" | "origin" | "peers"> | undefined;
  federationPoliciesByRepo?: Readonly<Record<string, FactoryFederationRepositoryPolicySummary | undefined>>;
  fallbackPolicy?: FactoryFederationRepositoryPolicySummary;
  localHost: FactoryHostRef;
}): FactoryHostRef {
  const { project, federationPoliciesByRepo, fallbackPolicy, localHost } = params;
  if (project?.remoteOnly) {
    const fed = resolveFactoryProjectFederationPolicy({
      project,
      federationPoliciesByRepo,
      fallbackPolicy,
    });
    const peerHost = fed?.hosts.find((h) => !h.isLocal && h.hasCheckout)
      ?? fed?.hosts.find((h) => !h.isLocal);
    if (peerHost) {
      return {
        hostId: peerHost.instanceId,
        label: peerHost.instanceLabel,
        local: false,
        online: peerHost.status === "connected",
      };
    }
    const peer = project.peers?.[0];
    if (peer) {
      return {
        hostId: peer.instanceId,
        label: peer.instanceLabel,
        local: false,
        online: true,
      };
    }
  }
  return localHost;
}
