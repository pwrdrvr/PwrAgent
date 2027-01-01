import { isDreamingBuilderKey } from "../thread-todos/dreaming-builder";
import { FactoryFirstWork } from "./FactoryFirstWork";
import { FactoryDispatchBlocker } from "./FactoryDispatchBlocker";
import type { FactoryOpenPrAuthority } from "@pwragent/shared/factory-workflow";
import type { FactoryAuthoritySummary as FactoryAuthoritySummaryModel } from "@pwragent/shared/factory-guided-setup";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  threadTodoBlockingItems,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import {
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import {
  FACTORY_DELIVERY_LOOP_TERMINAL_STATES,
  FACTORY_TRACKER_KINDS,
  resolveFactoryTrackerAvailability,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopConfigSource,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopWipStage,
  type FactoryItemPlacementOverride,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import { isUntrustedExternalWorkItem } from "@pwragent/shared/factory-external-work";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import {
  deriveFactoryAuthoritySummary,
  deriveFactoryDryRunPlan,
  deriveFactoryLandingGates,
  resolveFactoryRefineryDescriptor,
  type FactoryDryRunPlanRow,
  type FactoryHostRef,
  type FactoryItemAttempt,
  type FactoryReadSourceStatus,
} from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryConnectTracker } from "@pwragent/shared/factory-settings-return";
import { FactoryAuthoritySummary } from "./FactoryAuthoritySummary";
import {
  atlassianScopeChanges,
  atlassianScopeFromSnapshot,
  FactoryAtlassianScopeFields,
  FactoryAtlassianStatusCounts,
  isAtlassianConfigured,
  trackersToSave,
  useAtlassianScopeOptions,
  type AtlassianScopeSelection,
} from "./FactoryAtlassianScope";
import { FactoryLinearScopeFields, FactoryLinearScopeWarning, FactoryLinearStatusCounts, isWholeTeamScope, resolveLinearProjectOption, uniqueLinearProjectMatch, useLinearScopeDraft, useLinearScopeOptions, type LinearScopeSelection } from "./FactoryLinearScope";
import { FactoryDryRunPlan, FactoryGoLiveConfirm, FactoryPlanChip } from "./FactoryDryRunPlan";
import { countFactoryExternalRows, FactoryAdoptThreadDialog, FactoryExternalRows, type FactoryAdoptTarget } from "./FactoryExternalThreads";
import { FactorySafeguardsSummary, FactoryTrackersCard } from "./FactoryBacklogAside";
import { FactoryConfluencePrdRow } from "./FactoryTrackerRows";
import { FactoryTrackerLink } from "./FactoryTrackerLink";
import {
  factoryExternalTrackerName,
  factoryIssueExternalTrackerName,
  parseSafeFactoryExternalUrl,
  resolveBacklogRowActions,
  type SafeFactoryExternalUrl,
} from "./factory-external-url";
import {
  deriveFactoryBacklogWhoActs,
  FACTORY_BACKLOG_WHO_ACTS_LABELS,
} from "./factory-backlog-who-acts";
import {
  CheckIcon,
  GitHubIcon,
  HandoffIcon,
  LightningIcon,
  MoreHorizontalIcon,
  PlanIcon,
  TodoIcon,
} from "../../icons";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { formatRelativeTime } from "../navigation/thread-time";
import { useThreadTodoFullAccessGate, withSeenExecutionMode } from "../thread-todos/useThreadTodoFullAccessGate";
import { StaleTodosTray } from "../thread-todos/StaleTodosTray";
import { useStaleTodoKeepActiveIds } from "../thread-todos/stale-todo-keep-active";

import type { FactoryDeliveryLoopCommandOutcome } from "./useFactoryDeliveryLoops";
import {
  computeProjectDeliveryLoopMeta,
  formatDeliveryLoopClockTime,
  resolveFactoryProjectFederationPolicy,
  resolveFactoryProjectOwnerHost,
  selectScopedDeliveryLoopSnapshots,
  type ProjectDeliveryLoopMeta,
} from "./factory-backlog-aggregation";
import {
  BacklogBlockActions,
  BacklogBlockedReason,
  BacklogPlacementExplanation,
  backlogBlockRemedy,
  BacklogPlacementSelect,
  DeliveryLoopCapacityStrip,
  HostPill,
  LeaseIndicator,
  PlacementBadge,
  ReclaimDisclosure,
  deriveIssueLeaseIndicator,
  formatPlacementBlockDisplay,
  issueRequiresLockedOutpost,
  toPlacementHostUiOptions,
  type PlacementHostUiOption,
} from "./FactoryPlacementControls";
import { FactoryRepoPill } from "./FactoryQueueView";
import {
  buildBacklogStartRequest,
  formatBacklogContinueAfterStatus,
  todoOwnerKey,
  type BacklogStartHostOption,
} from "./factory-federation-todos";
import { formatFactoryError, threadTodoUrl } from "./prepare-for-merge";

const EMPTY_BACKLOG_STALENESS_MAP: ReadonlyMap<string, ThreadTodoStalenessThreadContext> = new Map();
const EMPTY_PLACEMENT_HOSTS: readonly PlacementHostUiOption[] = [];

type BacklogSourceFilter = "all" | "todo" | "linear" | "jira" | "github" | "external";

export interface UnifiedBacklogRow {
  id: string;
  origin: "todo" | "linear" | "jira" | "github";
  originLabel: string;
  projectKey?: string;
  projectLabel?: string;
  title: string;
  ageMs?: number;
  ready: boolean;
  dependencyLabel: string;
  stopLine: string;
  todo?: ThreadTodo;
  issue?: FactoryDeliveryLoopIssueInput;
  externalUrl?: string;
  safeExternalUrl?: SafeFactoryExternalUrl;
}

function findVerticalClipAncestor(element: HTMLElement): HTMLElement | null {
  for (let anc = element.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
    const overflowY = getComputedStyle(anc).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
      return anc;
    }
  }
  return element.closest<HTMLElement>(".factory-backlog");
}

function BacklogRowMenu(props: {
  row: UnifiedBacklogRow;
  onPromote?: () => void;
  onDismiss?: () => void;
  onOpenThread?: () => void;
  onOpenExternal?: () => void;
}) {
  const { row, onPromote, onDismiss, onOpenThread, onOpenExternal } = props;
  const [open, setOpen] = useState(false);
  const [openAbove, setOpenAbove] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setOpen(false), []);

  useLayoutEffect(() => {
    if (!open) {
      setOpenAbove(false);
      return;
    }
    const triggerEl = triggerRef.current;
    const menuEl = menuRef.current;
    if (!triggerEl || !menuEl) return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuHeight = menuEl.getBoundingClientRect().height;
    const clipHost = findVerticalClipAncestor(triggerEl);
    const hostRect = clipHost?.getBoundingClientRect();
    const hostInnerTop = hostRect && clipHost ? hostRect.top + clipHost.clientTop : 0;
    const hostInnerBottom = hostRect && clipHost
      ? (clipHost.clientHeight > 0 ? hostInnerTop + clipHost.clientHeight : hostRect.bottom)
      : window.innerHeight;
    const clipTop = Math.max(0, hostInnerTop);
    const clipBottom = Math.min(window.innerHeight, hostInnerBottom);
    const spaceBelow = clipBottom - triggerRect.bottom - 4;
    const spaceAbove = triggerRect.top - clipTop - 4;
    setOpenAbove(spaceBelow < menuHeight + 4 && spaceAbove > spaceBelow);
  }, [open]);

  useMenuNavigation({
    open,
    menuRef,
    triggerRef,
    onClose: closeMenu,
  });
  // `useMenuNavigation` owns the keyboard only. A press on the trigger is
  // left to its toggle; one anywhere else closes the menu.
  useDismissOnOutsidePointer(open, menuRef, closeMenu, triggerRef);

  if (!onPromote && !onDismiss && !onOpenThread && !onOpenExternal) return null;

  return (
    <div className="factory-brow-menu-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="button button--ghost factory-icon-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`More actions for ${row.title}`}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontalIcon size={15} />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="factory-brow-menu"
          data-placement={openAbove ? "above" : "below"}
          role="menu"
          tabIndex={-1}
        >
          {onPromote ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onPromote();
              }}
            >
              Promote to Brief
            </button>
          ) : null}
          {onOpenThread ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenThread();
              }}
            >
              Open source thread
            </button>
          ) : null}
          {onOpenExternal ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenExternal();
              }}
            >
              Open in {row.origin === "linear" ? "Linear" : row.origin === "jira" ? "Jira" : "GitHub"}
            </button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onDismiss();
              }}
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface FactoryBacklogViewProps {
  verifyRecovery?: React.ReactNode;
  scope: "all" | string;
  selectedProjectKeys?: ReadonlySet<string>;
  /** When true, `todos` are already filtered for the active project (including federated repositoryKey matches). */
  preFiltered?: boolean;
  projects: readonly FactoryProjectOption[];
  todos: readonly ThreadTodo[];
  peerLabels?: ReadonlyMap<string, string>;
  disconnectedInstanceIds?: ReadonlySet<string>;
  localInstanceId?: string;
  localMachineLabel?: string;
  startHostOptions: readonly BacklogStartHostOption[];
  deliveryLoopSnapshot?: FactoryDeliveryLoopSnapshot;
  deliveryLoopSnapshots?: readonly FactoryDeliveryLoopSnapshot[];
  deliveryLoopBusy?: boolean;
  deliveryLoopProject?: FactoryProjectOption;
  linearTeamKey?: string;
  linearTeamByProject?: Readonly<Record<string, string | undefined>>;
  onJumpToPr?: (prNumber: number, projectKey?: string, prUrl?: string) => void;
  onDeliveryLoopCommand?: (
    command: FactoryDeliveryLoopCommand,
  ) => Promise<FactoryDeliveryLoopCommandOutcome | boolean | void>;
  desktopApi?: DesktopApi;
  onOpenDreaming?: (card: ThreadTodo) => void;
  onPromoteToBrief?: (card: ThreadTodo) => void;
  onOpenThread: (reference: string) => void;
  onTodosRefresh?: () => void;
  /** Optional loaded thread staleness context map (zero I/O, zero SQLite writes). */
  threadStalenessByKey?: ReadonlyMap<string, ThreadTodoStalenessThreadContext>;
  /** Optional policy, federation, attempt, and read-health context for Who acts + Dry-run plan. */
  autopilotSnapshot?: FactoryAutopilotProjectSnapshot;
  autopilotSnapshotsByProject?: Readonly<Record<string, FactoryAutopilotProjectSnapshot | undefined>>;
  federationPolicySummary?: FactoryFederationRepositoryPolicySummary;
  federationPoliciesByRepo?: Readonly<Record<string, FactoryFederationRepositoryPolicySummary | undefined>>;
  attemptsByItem?: Readonly<Record<string, readonly FactoryItemAttempt[] | undefined>>;
  readHealthBySource?: Readonly<Record<string, FactoryReadSourceStatus | undefined>>;
  authority?: FactoryAuthoritySummaryModel;
  onTakeOverOwner?: () => void;
  onActiveProjectChange?: (key: string | undefined) => void;
  openPrAuthorityForProject?: (key: string) => FactoryOpenPrAuthority | undefined;
  onOpenProjectPolicy?: (key: string, section?: "capacity" | "backend") => void;
  onGoLive?: (params: {
    projectKey: string;
    projectLabel?: string;
    planProjectKey: string;
    dispatchedRows: readonly FactoryDryRunPlanRow[];
    linearTeamKey?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  /** Connect deep-links to the Settings section that connects the tracker. */
  onConnectTracker?: (tracker: FactoryConnectTracker) => void;
  /**
   * A pending request to select the External filter (the Fleet popover's
   * "Review in Backlog"). The view applies it on mount or change, then reports
   * it handled so a later remount does not apply it again.
   */
  externalFilterRequest?: number;
  onExternalFilterRequestHandled?: (request: number) => void;
}

function formatPipelineStage(issue: FactoryDeliveryLoopIssueInput): string {
  switch (issue.state) {
    case "in_progress": return "Building";
    case "pending_ci": return "Pending CI";
    case "applying_feedback": return "Applying feedback";
    case "ready_for_owner_review":
    case "external_review_required":
    case "approved":
      return "In review";
    case "requires_human": return "Needs you";
    default: return "Active";
  }
}

function describeConfigSource(source: FactoryDeliveryLoopConfigSource): string {
  if (source === "profile") return "this profile";
  if (source === "repo") return ".pwragent/FACTORY.md";
  return "built-in default";
}

/**
 * One short line that says where the watched sources come from. Nothing is
 * shown while every source is still the built-in default.
 */
function formatSourceProvenance(
  snapshot: FactoryDeliveryLoopSnapshot,
): { label: string; title: string } | undefined {
  const sources = snapshot.configSources;
  if (!sources) return undefined;
  const atlassianScope = isAtlassianConfigured(snapshot) ? sources.atlassianScope : undefined;
  if (sources.trackers === "default" && sources.redMain === "default" && !sources.linearScope && !atlassianScope) return undefined;
  const label = sources.trackers === "profile" || sources.redMain === "profile" || sources.linearScope === "profile"
    || atlassianScope === "profile"
    ? "Saved to this profile"
    : "From .pwragent/FACTORY.md";
  return {
    label,
    title: `Sources: ${describeConfigSource(sources.trackers)} · Red main: ${describeConfigSource(sources.redMain)}${sources.linearScope ? ` · Linear scope: ${describeConfigSource(sources.linearScope)}` : ""}${atlassianScope ? ` · Jira scope: ${describeConfigSource(atlassianScope)}` : ""}. Choices saved to this profile override the repository file.`,
  };
}

const TRACKER_FILTER_LABELS: Record<"linear" | "github", string> = {
  linear: "Linear",
  github: "GitHub Issues",
};

/** "Synced 5m ago", "Synced just now", or "Synced Aug 16" past a week. */
function formatTrackerSync(evaluatedAt: number): string {
  const relative = formatRelativeTime(evaluatedAt);
  if (relative === "now") return "Synced just now";
  return /^\d+[mhd]$/.test(relative) ? `Synced ${relative} ago` : `Synced ${relative}`;
}

/**
 * Each tracker's own sync line. The loop's last evaluation counts as a sync
 * only for a source whose read did not fail on it; a failed Linear or Jira
 * read says so instead of borrowing the evaluation time.
 */
export function factoryTrackerSyncLabels(
  snapshot: Pick<FactoryDeliveryLoopSnapshot, "lastTick" | "linearReadFailed" | "atlassianReadFailed">,
): Partial<Record<FactoryTrackerKind, string>> {
  const evaluatedAt = snapshot.lastTick?.evaluatedAt;
  const synced = evaluatedAt ? formatTrackerSync(evaluatedAt) : undefined;
  const labels: Partial<Record<FactoryTrackerKind, string>> = {};
  for (const kind of FACTORY_TRACKER_KINDS) {
    const failed = kind === "linear" ? snapshot.linearReadFailed
      : kind === "atlassian" ? snapshot.atlassianReadFailed
        : false;
    const label = failed ? "Last read failed" : synced;
    if (label) labels[kind] = label;
  }
  return labels;
}

function formatIssueBacklogDetails(
  issue: FactoryDeliveryLoopIssueInput,
  loopProjectLabel: string | undefined,
  firstBlocker: { key: string } | undefined,
): { ready: boolean; dependencyLabel: string; stopLine: string } {
  if (issue.state === "input_required") {
    return {
      ready: false,
      dependencyLabel: "Input required",
      stopLine: issue.lastDisposition?.question
        ? `Paused · ${issue.lastDisposition.question}`
        : "Paused · Needs operator reply before dispatch",
    };
  }
  if (issue.state === "requires_human") {
    return {
      ready: false,
      dependencyLabel: "Needs human",
      stopLine: issue.intakeTriage?.reason
        ?? issue.lastDisposition?.summary
        ?? "Escalated · Waiting for human review",
    };
  }
  if (issue.state === "deferred") {
    return {
      ready: false,
      dependencyLabel: "Deferred",
      stopLine: issue.lastDisposition?.resumeCondition
        ? `Deferred · ${issue.lastDisposition.resumeCondition}`
        : "Deferred · Preserved until resumed",
    };
  }
  if (issue.state === "waiting_on_subtasks") {
    return {
      ready: false,
      dependencyLabel: firstBlocker ? `Waiting on ${firstBlocker.key}` : "Waiting on subtasks",
      stopLine: "Parent work item · Resumes automatically when subtasks settle",
    };
  }
  const dagBlocked = issue.dagBlocked === true;
  const ready = !dagBlocked && !firstBlocker;
  const dependencyLabel = dagBlocked
    ? (issue.dagBlockedReason ?? (issue.dagBlockerKeys?.[0] ? `Waiting on ${issue.dagBlockerKeys[0]}` : "Blocked"))
    : firstBlocker
      ? `Waiting on ${firstBlocker.key}`
      : "Ready";
  const stopLine = issue.kind === "red_main"
    ? `Red main (${issue.redMain?.branch ?? "main"}) · Isolated fix worktree · Stops at Human Review`
    : `New worktree · ${loopProjectLabel ?? "Project"} · Stops at Human Review`;
  return { ready, dependencyLabel, stopLine };
}

export function FactoryBacklogView(props: FactoryBacklogViewProps) {
  const {
    scope,
    selectedProjectKeys,
    preFiltered,
    projects,
    todos,
    peerLabels,
    disconnectedInstanceIds,
    localInstanceId,
    localMachineLabel,
    startHostOptions,
    deliveryLoopSnapshot,
    deliveryLoopSnapshots,
    deliveryLoopBusy,
    deliveryLoopProject,
    linearTeamKey,
    linearTeamByProject,
    onJumpToPr,
    onDeliveryLoopCommand,
    desktopApi,
    onPromoteToBrief,
    onOpenThread,
    onTodosRefresh,
    threadStalenessByKey,
    autopilotSnapshot,
    autopilotSnapshotsByProject,
    federationPolicySummary,
    federationPoliciesByRepo,
    attemptsByItem,
    readHealthBySource,
    onGoLive,
    onConnectTracker,
    externalFilterRequest,
    onExternalFilterRequestHandled,
  } = props;

  const [selectedFilter, setFilter] = useState<BacklogSourceFilter>("all");
  const [selectedLoopProjectKey, setSelectedLoopProjectKey] = useState<string | undefined>(undefined);
  const [dispatchedIds, setDispatchedIds] = useState<Record<string, boolean>>({});
  const [doneIds, setDoneIds] = useState<Record<string, boolean>>({});
  const [selectedHostByTodoId, setSelectedHostByTodoId] = useState<Record<string, string>>({});
  const [reclaimExpanded, setReclaimExpanded] = useState(false);
  const [addWorkRequest, setAddWorkRequest] = useState<{ projectKey: string; request: number }>();
  const [busyId, setBusyId] = useState<string>();
  const [actionError, setActionError] = useState("");
  const [adoptTarget, setAdoptTarget] = useState<FactoryAdoptTarget>();
  const [adoptReceipt, setAdoptReceipt] = useState("");
  const intakeHeadingRef = useRef<HTMLHeadingElement>(null);
  const [goLiveSubmitting, setGoLiveSubmitting] = useState(false);
  const [staleBusy, setStaleBusy] = useState(false);
  const [staleError, setStaleError] = useState<string>();
  const { keepActiveIds, markKeepActive } = useStaleTodoKeepActiveIds();
  const fullAccessGate = useThreadTodoFullAccessGate({ desktopApi });

  const projectByKey = useMemo(
    () => new Map(projects.map((p) => [p.key, p])),
    [projects],
  );
  const projectLabelByKey = useMemo(
    () => new Map(projects.map((p) => [p.key, p.label])),
    [projects],
  );
  const startHostOptionKeys = useMemo(
    () => new Set(startHostOptions.map((opt) => opt.key)),
    [startHostOptions],
  );
  const startHostSelectOptions = useMemo(
    () => startHostOptions.map((opt) => ({ value: opt.key, label: opt.label })),
    [startHostOptions],
  );

  const selectedRepoKeys = useMemo(() => {
    if (!selectedProjectKeys) return undefined;
    const keys = new Set<string>();
    for (const p of projects) {
      if (!selectedProjectKeys.has(p.key)) continue;
      if (p.repositoryKey) keys.add(p.repositoryKey.toLowerCase());
      for (const rk of p.repositoryKeys ?? []) keys.add(rk.toLowerCase());
      if (p.origin) keys.add(`github.com/${p.origin.owner}/${p.origin.repository}`.toLowerCase());
    }
    return keys;
  }, [projects, selectedProjectKeys]);

  const backlogTodos = useMemo(() => {
    const eligible: ThreadTodo[] = [];
    for (const card of todos) {
      if (card.status && card.status !== "open") continue;
      if (doneIds[card.id]) continue;
      // Merge-PR to-dos are handled directly in Queue; keep start_thread, send_message, and other to-dos here.
      if (card.action?.type === "merge_pull_request") continue;
      const cardProject = card.targetProject ?? card.sourceProject;
      const projectKey = cardProject?.key;
      const repoKey = cardProject?.repositoryKey?.toLowerCase();
      if (!preFiltered) {
        if (selectedProjectKeys) {
          const matchesKey = Boolean(projectKey && selectedProjectKeys.has(projectKey));
          const matchesRepo = Boolean(repoKey && selectedRepoKeys?.has(repoKey));
          if (!matchesKey && !matchesRepo) continue;
        } else if (scope !== "all" && projectKey && projectKey !== scope) {
          continue;
        }
      }
      eligible.push(card);
    }
    return eligible;
  }, [doneIds, preFiltered, scope, selectedProjectKeys, selectedRepoKeys, todos]);

  const stalenessPartition = useMemo(
    () => partitionThreadTodosByStaleness(
      backlogTodos,
      threadStalenessByKey ?? EMPTY_BACKLOG_STALENESS_MAP,
      { now: Date.now(), keepActiveIds },
    ),
    [backlogTodos, keepActiveIds, threadStalenessByKey],
  );

  const scopedLoopSnapshots = useMemo(() => {
    const source = deliveryLoopSnapshots && deliveryLoopSnapshots.length > 0
      ? deliveryLoopSnapshots
      : deliveryLoopSnapshot
        ? [deliveryLoopSnapshot]
        : [];
    return selectScopedDeliveryLoopSnapshots({ snapshots: source, scope, selectedProjectKeys });
  }, [deliveryLoopSnapshot, deliveryLoopSnapshots, scope, selectedProjectKeys]);
  // Jira appears only where a loop reports an Atlassian Rovo MCP connection.
  const jiraVisible = scopedLoopSnapshots.some(isAtlassianConfigured);
  // Threads and issues held outside Factory: a filter of their own, never counted as intake.
  const externalCount = useMemo(() => countFactoryExternalRows(scopedLoopSnapshots), [scopedLoopSnapshots]);
  const filter: BacklogSourceFilter = (selectedFilter === "jira" && !jiraVisible)
    || (selectedFilter === "external" && externalCount === 0)
    ? "all"
    : selectedFilter;
  // The request often arrives with the switch to Backlog, so it applies on mount too.
  const handleExternalFilterRequestRef = useRef(onExternalFilterRequestHandled);
  handleExternalFilterRequestRef.current = onExternalFilterRequestHandled;
  useEffect(() => {
    if (externalFilterRequest === undefined) return;
    setFilter("external");
    handleExternalFilterRequestRef.current?.(externalFilterRequest);
  }, [externalFilterRequest]);

  const snapshotByProject = useMemo(
    () => new Map(scopedLoopSnapshots.map((snap) => [snap.projectKey, snap])),
    [scopedLoopSnapshots],
  );
  const adoptionSnapshot = adoptTarget ? snapshotByProject.get(adoptTarget.projectKey) : undefined;
  const adoptingThread = adoptionSnapshot?.externalThreads?.find((thread) => thread.threadRef === adoptTarget?.threadRef);

  const loopMetaByProject = useMemo(() => {
    const map = new Map<string, ProjectDeliveryLoopMeta>();
    for (const snap of scopedLoopSnapshots) {
      map.set(snap.projectKey, computeProjectDeliveryLoopMeta(snap));
    }
    return map;
  }, [scopedLoopSnapshots]);

  const placementMetaByProject = useMemo(() => {
    const map = new Map<string, {
      hosts: readonly PlacementHostUiOption[];
      onlineHostCount: number;
      onlineContainedCount: number;
      projectPlacementTarget: "any" | "local" | "peer" | "outpost_contained";
    }>();
    for (const snap of scopedLoopSnapshots) {
      const hosts = toPlacementHostUiOptions(snap.placementHosts);
      map.set(snap.projectKey, {
        hosts,
        onlineHostCount: hosts.filter((host) => host.state !== "offline").length,
        onlineContainedCount: hosts.filter((host) => host.kind === "outpost" && host.state !== "offline").length,
        projectPlacementTarget: snap.config.placement?.executionTarget ?? "any",
      });
    }
    return map;
  }, [scopedLoopSnapshots]);

  const activeLoopSnapshot = useMemo(() => {
    if (scopedLoopSnapshots.length === 0) return undefined;
    if (selectedLoopProjectKey) {
      const explicit = scopedLoopSnapshots.find((snap) => snap.projectKey === selectedLoopProjectKey);
      if (explicit) return explicit;
    }
    if (deliveryLoopProject) {
      const primary = scopedLoopSnapshots.find((snap) => snap.projectKey === deliveryLoopProject.key);
      if (primary) return primary;
    }
    return scopedLoopSnapshots[0];
  }, [deliveryLoopProject, scopedLoopSnapshots, selectedLoopProjectKey]);

  const activeLoopProject = activeLoopSnapshot
    ? (projectByKey.get(activeLoopSnapshot.projectKey) ?? deliveryLoopProject)
    : deliveryLoopProject;
  const onActiveProjectChange = props.onActiveProjectChange;
  useEffect(() => {
    onActiveProjectChange?.(activeLoopSnapshot?.projectKey);
  }, [activeLoopSnapshot?.projectKey, onActiveProjectChange]);
  const adoptionTargetsByProject = useMemo(() => {
    const byProject = new Map<string, Map<string, FactoryAdoptTarget>>();
    for (const snapshot of scopedLoopSnapshots) {
      const targets = new Map<string, FactoryAdoptTarget>();
      const byKey = new Map(snapshot.issues.map((issue) => [issue.key.toUpperCase(), issue.id]));
      for (const thread of snapshot.externalThreads ?? []) {
        for (const issueKey of thread.adoptableIssueKeys) {
          const issueId = byKey.get(issueKey);
          if (issueId) targets.set(issueId, { projectKey: snapshot.projectKey, threadRef: thread.threadRef, issueKey });
        }
      }
      byProject.set(snapshot.projectKey, targets);
    }
    return byProject;
  }, [scopedLoopSnapshots]);
  const activeAdoptionTargets = activeLoopSnapshot ? adoptionTargetsByProject.get(activeLoopSnapshot.projectKey) : undefined;
  const activeLoopMeta = activeLoopSnapshot
    ? loopMetaByProject.get(activeLoopSnapshot.projectKey)
    : undefined;

  const loopProjectOptions = useMemo(
    () => scopedLoopSnapshots.map((snap) => ({
      value: snap.projectKey,
      label: projectLabelByKey.get(snap.projectKey) ?? snap.projectKey,
    })),
    [projectLabelByKey, scopedLoopSnapshots],
  );

  const loopEnrolled = Boolean(activeLoopMeta?.enrolled);
  const wipCap = activeLoopMeta?.wipCap ?? 2;
  const pipelineIssues = activeLoopMeta?.pipelineIssues ?? [];
  const loopLive = Boolean(activeLoopMeta?.live);
  const liveAvailable = Boolean(activeLoopMeta?.liveAvailable);
  const [goLiveTargetProjectKey, setGoLiveTargetProjectKey] = useState<string | undefined>(undefined);
  const [goLivePreviewSnapshot, setGoLivePreviewSnapshot] = useState<FactoryDeliveryLoopSnapshot | undefined>(undefined);
  const [goLivePreparing, setGoLivePreparing] = useState(false);

  const scopeFenceKey = useMemo(() => {
    const selected = selectedProjectKeys ? [...selectedProjectKeys].sort().join(",") : "";
    return `${scope}::${selected}`;
  }, [scope, selectedProjectKeys]);
  const goLiveRequestSeqRef = useRef(0);
  const activeLoopContextRef = useRef<{
    projectKey: string | undefined;
    scopeKey: string;
    snapshotByProject: ReadonlyMap<string, FactoryDeliveryLoopSnapshot>;
  }>({
    projectKey: activeLoopSnapshot?.projectKey,
    scopeKey: scopeFenceKey,
    snapshotByProject,
  });
  activeLoopContextRef.current = {
    projectKey: activeLoopSnapshot?.projectKey,
    scopeKey: scopeFenceKey,
    snapshotByProject,
  };

  useEffect(() => {
    goLiveRequestSeqRef.current += 1;
    setGoLiveTargetProjectKey(undefined);
    setGoLivePreviewSnapshot(undefined);
    setGoLivePreparing(false);
  }, [scopeFenceKey, activeLoopSnapshot?.projectKey]);

  const localHostRef = useMemo<FactoryHostRef>(() => ({
    hostId: localInstanceId || "local",
    label: localMachineLabel || "This Mac",
    local: true,
    online: true,
  }), [localInstanceId, localMachineLabel]);

  const resolveProjectAutopilotSnapshot = useCallback((projectKey: string): FactoryAutopilotProjectSnapshot | undefined => {
    if (autopilotSnapshotsByProject && projectKey in autopilotSnapshotsByProject) {
      return autopilotSnapshotsByProject[projectKey];
    }
    return projectKey === deliveryLoopProject?.key ? autopilotSnapshot : undefined;
  }, [autopilotSnapshot, autopilotSnapshotsByProject, deliveryLoopProject?.key]);

  const resolveProjectFederationPolicy = useCallback((projectKey: string): FactoryFederationRepositoryPolicySummary | undefined => (
    resolveFactoryProjectFederationPolicy({
      project: projectByKey.get(projectKey),
      federationPoliciesByRepo,
      fallbackPolicy: projectKey === deliveryLoopProject?.key ? federationPolicySummary : undefined,
    })
  ), [deliveryLoopProject?.key, federationPoliciesByRepo, federationPolicySummary, projectByKey]);

  const resolveProjectOwnerHost = useCallback((projectKey: string): FactoryHostRef => (
    resolveFactoryProjectOwnerHost({
      project: projectByKey.get(projectKey),
      federationPoliciesByRepo,
      fallbackPolicy: projectKey === deliveryLoopProject?.key ? federationPolicySummary : undefined,
      localHost: localHostRef,
    })
  ), [deliveryLoopProject?.key, federationPoliciesByRepo, federationPolicySummary, localHostRef, projectByKey]);

  const dryRunPlanByProject = useMemo(() => {
    const map = new Map<string, ReturnType<typeof deriveFactoryDryRunPlan>>();
    for (const snap of scopedLoopSnapshots) {
      const meta = loopMetaByProject.get(snap.projectKey);
      const ownerHost = resolveProjectOwnerHost(snap.projectKey);
      map.set(
        snap.projectKey,
        deriveFactoryDryRunPlan({
          projectKey: snap.projectKey,
          snapshot: snap,
          localOnly: Boolean(projectByKey.get(snap.projectKey)?.isGitRepository && !projectByKey.get(snap.projectKey)?.origin),
          ownerLabel: ownerHost.label,
          wipCap: meta?.wipCap ?? 2,
          attemptsByItemKey: attemptsByItem,
          readHealthBySource,
          now: snap.lastTick?.evaluatedAt ?? Date.now(),
        }),
      );
    }
    return map;
  }, [attemptsByItem, loopMetaByProject, readHealthBySource, resolveProjectOwnerHost, scopedLoopSnapshots, projectByKey]);

  const dryRunPlan = activeLoopSnapshot ? dryRunPlanByProject.get(activeLoopSnapshot.projectKey) : undefined;

  const planRowByProjectAndKey = useMemo(() => {
    const map = new Map<string, FactoryDryRunPlanRow>();
    for (const [projectKey, plan] of dryRunPlanByProject.entries()) {
      for (const r of plan.rows) map.set(`${projectKey}:${r.key}`, r);
    }
    return map;
  }, [dryRunPlanByProject]);

  const activeAutopilotSnapshot = activeLoopSnapshot
    ? resolveProjectAutopilotSnapshot(activeLoopSnapshot.projectKey)
    : autopilotSnapshot;
  const activeFederationPolicy = activeLoopSnapshot
    ? resolveProjectFederationPolicy(activeLoopSnapshot.projectKey)
    : federationPolicySummary;
  const activeOwnerHost = activeLoopSnapshot
    ? resolveProjectOwnerHost(activeLoopSnapshot.projectKey)
    : localHostRef;

  const loopAuthoritySummary = useMemo(() => {
    if (!activeLoopSnapshot) return undefined;
    if (props.authority?.projectKey === activeLoopSnapshot.projectKey) return props.authority;
    return deriveFactoryAuthoritySummary({
      projectKey: activeLoopSnapshot.projectKey,
      localHost: localHostRef,
      ...(activeOwnerHost.local ? {} : { remoteOwner: activeOwnerHost }),
      autopilotMode: activeAutopilotSnapshot?.policy.autopilot.mode ?? "off",
      openPrAuthority: props.openPrAuthorityForProject?.(activeLoopSnapshot.projectKey)
        ?? (activeLoopProject?.origin && !activeLoopProject.remoteOnly ? "ask" : undefined),
      deliveryLoop: {
        enrolled: loopEnrolled,
        live: loopLive,
        wipCap: activeLoopSnapshot.config.caps.stageWip?.implement ?? wipCap,
        lastEvaluatedAt: activeLoopSnapshot.lastTick?.evaluatedAt,
      },
      federationPolicy: activeFederationPolicy,
      now: Date.now(),
    });
  }, [activeAutopilotSnapshot?.policy.autopilot.mode, activeFederationPolicy, activeLoopProject, activeLoopSnapshot, activeOwnerHost, localHostRef, loopEnrolled, loopLive, props.authority, props.openPrAuthorityForProject, wipCap]);

  const deriveLandingGatesForSnapshot = useCallback((snapshot: FactoryDeliveryLoopSnapshot) => {
    const ap = resolveProjectAutopilotSnapshot(snapshot.projectKey);
    const fed = resolveProjectFederationPolicy(snapshot.projectKey);
    const ownerHost = resolveProjectOwnerHost(snapshot.projectKey);
    const refineryDesc = resolveFactoryRefineryDescriptor(fed, ownerHost);
    const isRepo = Boolean(ap?.repoPolicyFound || ap?.policy.source.found);
    return deriveFactoryLandingGates({
      requiredCheckCount: snapshot.config.requiredChecks.length || undefined,
      managedReviewEnabled: (ap?.policy.review.maxRounds ?? 3) > 0,
      requiredHumanApprovals: ap?.policy.riskRouting?.allowGithubApprovedReady !== false ? 1 : 0,
      policySource: isRepo ? "factory-md" : "defaults",
      refinery: {
        enabled: refineryDesc.enabled,
        hostLabel: refineryDesc.hostLabel,
        online: refineryDesc.healthy,
      },
    });
  }, [resolveProjectAutopilotSnapshot, resolveProjectFederationPolicy, resolveProjectOwnerHost]);

  const loopLandingGates = useMemo(() => {
    if (!activeLoopSnapshot) return undefined;
    return deriveLandingGatesForSnapshot(activeLoopSnapshot);
  }, [activeLoopSnapshot, deriveLandingGatesForSnapshot]);

  const goLiveTargetSnapshot = useMemo(() => {
    if (!goLiveTargetProjectKey) return undefined;
    const current = snapshotByProject.get(goLiveTargetProjectKey);
    if (!current) return undefined;
    if (current.lastTick) return current;
    if (goLivePreviewSnapshot?.projectKey === goLiveTargetProjectKey && goLivePreviewSnapshot.lastTick) {
      return goLivePreviewSnapshot;
    }
    return undefined;
  }, [goLivePreviewSnapshot, goLiveTargetProjectKey, snapshotByProject]);

  const goLiveTargetProject = goLiveTargetProjectKey
    ? (projectByKey.get(goLiveTargetProjectKey) ?? (goLiveTargetProjectKey === deliveryLoopProject?.key ? deliveryLoopProject : undefined))
    : undefined;

  const goLiveTargetPlan = useMemo(() => {
    if (!goLiveTargetProjectKey || !goLiveTargetSnapshot) return undefined;
    const existing = dryRunPlanByProject.get(goLiveTargetProjectKey);
    if (existing && goLiveTargetSnapshot === snapshotByProject.get(goLiveTargetProjectKey)) {
      return existing;
    }
    const meta = computeProjectDeliveryLoopMeta(goLiveTargetSnapshot);
    const ownerHost = resolveProjectOwnerHost(goLiveTargetProjectKey);
    return deriveFactoryDryRunPlan({
      projectKey: goLiveTargetSnapshot.projectKey,
      snapshot: goLiveTargetSnapshot,
      ownerLabel: ownerHost.label,
      wipCap: meta.wipCap,
      attemptsByItemKey: attemptsByItem,
      readHealthBySource,
      now: goLiveTargetSnapshot.lastTick?.evaluatedAt ?? Date.now(),
    });
  }, [attemptsByItem, dryRunPlanByProject, goLiveTargetProjectKey, goLiveTargetSnapshot, readHealthBySource, resolveProjectOwnerHost, snapshotByProject]);

  const goLiveTargetGates = useMemo(() => {
    if (!goLiveTargetSnapshot) return undefined;
    return deriveLandingGatesForSnapshot(goLiveTargetSnapshot);
  }, [deriveLandingGatesForSnapshot, goLiveTargetSnapshot]);

  const goLiveTargetTeamKey = useMemo(() => {
    if (!goLiveTargetProjectKey || !goLiveTargetSnapshot) return "";
    return (
      goLiveTargetSnapshot.config.linearTeamKey === undefined
        ? (linearTeamByProject?.[goLiveTargetProjectKey]
          ?? (goLiveTargetProjectKey === deliveryLoopProject?.key ? linearTeamKey : undefined)
          ?? "")
        : (goLiveTargetSnapshot.config.linearTeamKey ?? "")
    ).trim();
  }, [deliveryLoopProject?.key, goLiveTargetProjectKey, goLiveTargetSnapshot, linearTeamByProject, linearTeamKey]);
  const trackerAvailability = useMemo(
    () => (activeLoopSnapshot ? resolveFactoryTrackerAvailability(activeLoopSnapshot) : undefined),
    [activeLoopSnapshot],
  );
  const selectedTrackers = useMemo<readonly FactoryTrackerKind[]>(
    () => activeLoopSnapshot?.config.enabledTrackers ?? FACTORY_TRACKER_KINDS,
    [activeLoopSnapshot],
  );
  const watchedTrackers = useMemo(
    () => FACTORY_TRACKER_KINDS.filter((kind) => trackerAvailability?.[kind] && selectedTrackers.includes(kind)),
    [selectedTrackers, trackerAvailability],
  );
  const linearScope = {
    linearTeamKey: activeLoopSnapshot?.config.linearTeamKey ?? null,
    linearProjectId: activeLoopSnapshot?.config.linearProjectId ?? null,
  };
  // Scope controls, and the Linear reads behind them, exist only for a connected Linear.
  const showLinearScope = selectedTrackers.includes("linear") && Boolean(trackerAvailability?.linear);
  const saveLinearScope = (next: LinearScopeSelection) => {
    if (!activeLoopSnapshot || !onDeliveryLoopCommand) return;
    const changedTeam = next.linearTeamKey !== linearScope.linearTeamKey;
    void onDeliveryLoopCommand({
      action: "set_linear_scope",
      projectKey: activeLoopSnapshot.projectKey,
      ...(changedTeam ? { linearTeamKey: next.linearTeamKey } : {}),
      ...(changedTeam || next.linearProjectId !== linearScope.linearProjectId ? { linearProjectId: next.linearProjectId } : {}),
    });
  };
  const scopeDraft = useLinearScopeDraft(activeLoopSnapshot?.projectKey, linearScope, saveLinearScope);
  const linearOptions = useLinearScopeOptions(
    showLinearScope,
    scopeDraft.selection.linearTeamKey,
    desktopApi?.readFactoryLinearScopeOptions,
  );
  const showAtlassianScope = Boolean(trackerAvailability?.atlassian && selectedTrackers.includes("atlassian"));
  const atlassianScope: AtlassianScopeSelection = activeLoopSnapshot
    ? atlassianScopeFromSnapshot(activeLoopSnapshot)
    : { atlassianSite: null, atlassianProjectKey: null };
  const atlassianOptions = useAtlassianScopeOptions(
    showAtlassianScope,
    atlassianScope.atlassianSite,
    desktopApi?.readFactoryAtlassianScopeOptions,
  );
  const saveAtlassianScope = (next: AtlassianScopeSelection) => {
    const changes = atlassianScopeChanges(atlassianScope, next);
    if (!activeLoopSnapshot || !onDeliveryLoopCommand || !changes) return;
    void onDeliveryLoopCommand({ action: "set_atlassian_scope", projectKey: activeLoopSnapshot.projectKey, ...changes });
  };
  const wholeTeamWarning = !scopeDraft.awaitingProject && isWholeTeamScope(linearScope, linearOptions);
  const linearScopeWarningId = useId();
  const linearScopeRepo = activeLoopProject?.path.split(/[/\\]/).filter(Boolean).pop() ?? activeLoopProject?.label;
  const suggestedLinearProject = wholeTeamWarning ? uniqueLinearProjectMatch(linearScopeRepo, linearOptions) : undefined;
  const linearTeamTriggerRef = useRef<HTMLButtonElement | HTMLInputElement>(null);
  const chooseLinearTeam = () => {
    const trigger = linearTeamTriggerRef.current;
    trigger?.focus();
    if (trigger instanceof HTMLButtonElement) trigger.click();
  };
  const linearProjectTriggerRef = useRef<HTMLButtonElement>(null);
  const redMainOn = Boolean(activeLoopSnapshot?.config.redMainEnabled);
  const sourceProvenance = activeLoopSnapshot ? formatSourceProvenance(activeLoopSnapshot) : undefined;
  const trackerScopeLabels = useMemo<Partial<Record<FactoryTrackerKind, string>>>(() => {
    if (!activeLoopSnapshot) return {};
    const { config, configSources } = activeLoopSnapshot;
    const linearProject = resolveLinearProjectOption(config.linearProjectId, linearOptions);
    const linearLabel = config.linearTeamKey
      ? [config.linearTeamKey, linearProject?.name ?? (config.linearProjectId ? "1 project" : "whole team")].join(" / ")
      : "Choose a team";
    const atlassianLabel = config.atlassianProjectKey
      ? `${config.atlassianProjectKey}${configSources?.atlassianScope === "repo" ? " · from FACTORY.md" : ""}`
      : "Choose a project";
    const origin = activeLoopProject?.origin;
    return {
      linear: linearLabel,
      atlassian: atlassianLabel,
      github: origin ? `${origin.owner}/${origin.repository}` : activeLoopProject?.label,
      local: activeLoopProject?.label ? `${activeLoopProject.label} to-dos` : "This project's to-dos",
    };
  }, [activeLoopProject, activeLoopSnapshot, linearOptions]);
  const trackerSyncLabels = useMemo(
    () => (activeLoopSnapshot ? factoryTrackerSyncLabels(activeLoopSnapshot) : {}),
    [activeLoopSnapshot],
  );
  const hasAside = Boolean(activeLoopSnapshot || loopAuthoritySummary);
  const showMultiRepoPills = scope === "all"
    || (selectedProjectKeys !== undefined && selectedProjectKeys.size > 1)
    || scopedLoopSnapshots.length > 1;
  const activePlacementMeta = activeLoopSnapshot
    ? placementMetaByProject.get(activeLoopSnapshot.projectKey)
    : undefined;
  const onlineHostCount = activePlacementMeta?.onlineHostCount ?? 0;
  const onlineContainedCount = activePlacementMeta?.onlineContainedCount ?? 0;
  const effectiveStageCaps = activeLoopSnapshot?.config.caps.stageWip
    ?? activeLoopSnapshot?.lastTick?.wipOccupancy?.caps;
  const stageOccupancy = useMemo<Record<FactoryDeliveryLoopWipStage, number>>(() => {
    if (activeLoopSnapshot?.lastTick?.wipOccupancy?.active) {
      const a = activeLoopSnapshot.lastTick.wipOccupancy.active;
      return {
        implement: a.implement,
        fix: a.fix,
        review: a.review,
        preflight: a.preflight,
      };
    }
    const counts: Record<FactoryDeliveryLoopWipStage, number> = {
      implement: 0,
      fix: 0,
      review: 0,
      preflight: 0,
    };
    for (const issue of pipelineIssues) {
      const task = issue.liveTask;
      if (!task || task.status !== "running") continue;
      if (task.role === "reviewer") counts.review += 1;
      else if (task.role === "researcher" || task.category === "preflight") counts.preflight += 1;
      else if (task.role === "fixer") counts.fix += 1;
      else counts.implement += 1;
    }
    return counts;
  }, [activeLoopSnapshot?.lastTick?.wipOccupancy?.active, pipelineIssues]);
  const totalStageSlotsUsed = stageOccupancy.implement + stageOccupancy.fix + stageOccupancy.review + stageOccupancy.preflight;
  const totalStageSlotsCap = effectiveStageCaps
    ? (effectiveStageCaps.maxTotalConcurrent
      ?? (effectiveStageCaps.implement
        + effectiveStageCaps.fix
        + effectiveStageCaps.review
        + effectiveStageCaps.preflight))
    : undefined;
  const reclaimEntries = useMemo(
    () => activeLoopSnapshot?.lastReclaim?.entries ?? activeLoopSnapshot?.lastTick?.reclaimedLeases ?? [],
    [activeLoopSnapshot?.lastReclaim?.entries, activeLoopSnapshot?.lastTick?.reclaimedLeases],
  );
  const wouldReclaimIssueIds = useMemo(
    () => new Set(
      reclaimEntries
        .filter((entry) => entry.disposition === "would_reclaim")
        .map((entry) => entry.issueId),
    ),
    [reclaimEntries],
  );

  const handleSetItemPlacement = (
    projectKey: string,
    issueId: string,
    override: FactoryItemPlacementOverride | null,
  ) => {
    if (!onDeliveryLoopCommand || deliveryLoopBusy) return;
    void onDeliveryLoopCommand({
      action: "set_item_placement",
      projectKey,
      issueId,
      override,
    });
  };

  const rows = useMemo<UnifiedBacklogRow[]>(() => {
    const list: UnifiedBacklogRow[] = [];

    for (const card of stalenessPartition.active) {
      const remoteInstanceId = card.federationTarget?.scope === "remote"
        ? card.federationTarget.instanceId
        : undefined;
      const hostLabel = remoteInstanceId
        ? (peerLabels?.get(remoteInstanceId) ?? remoteInstanceId)
        : (localMachineLabel ?? "This machine");
      const stale = Boolean(remoteInstanceId && disconnectedInstanceIds?.has(remoteInstanceId));
      const continueStatus = formatBacklogContinueAfterStatus(card);
      const blockers = threadTodoBlockingItems(card);
      const ready = !continueStatus.gated && blockers.length === 0 && !stale;
      const cardProject = card.targetProject ?? card.sourceProject;
      const projectKey = cardProject?.key;
      const projectLabel = cardProject?.label ?? (projectKey ? projectLabelByKey.get(projectKey) : undefined);

      const stopLine = stale
        ? `${hostLabel} is disconnected · Reconnect to act on its owning host`
        : card.action?.type === "send_message"
          ? "Message to thread · Stops at its reply"
          : card.action?.type === "start_thread"
            ? `New worktree · ${projectLabel ?? "Project"} · Stops at Human Review`
            : "Decision · Review in thread or mark done";

      list.push({
        id: `todo:${card.id}`,
        origin: "todo",
        originLabel: `To-do · ${hostLabel}`,
        projectKey,
        projectLabel,
        title: card.title,
        ageMs: card.updatedAt ?? card.createdAt,
        ready,
        dependencyLabel: stale
          ? `${hostLabel} offline`
          : continueStatus.gated
            ? continueStatus.label
            : blockers.length > 0
              ? `${blockers.length} ${blockers.length === 1 ? "blocker" : "blockers"}`
              : "Ready",
        stopLine,
        todo: card,
      });
    }

    if (scopedLoopSnapshots.length > 0) {
      const renderedOrDoneTodoIds = new Set<string>([
        ...backlogTodos.map((card) => card.id),
        ...Object.keys(doneIds).filter((id) => doneIds[id]),
      ]);
      for (const snapshot of scopedLoopSnapshots) {
        const loopProjectLabel = projectLabelByKey.get(snapshot.projectKey);
        const snapMeta = loopMetaByProject.get(snapshot.projectKey);
        const snapPipelineIds = snapMeta?.pipelineIssueIds;
        const issueStateById = new Map<string, FactoryDeliveryLoopIssueInput["state"]>();
        const issueStateByKey = new Map<string, FactoryDeliveryLoopIssueInput["state"]>();
        for (const candidate of snapshot.issues) {
          issueStateById.set(candidate.id, candidate.state);
          issueStateByKey.set(candidate.key, candidate.state);
        }
        const atlassianConfigured = isAtlassianConfigured(snapshot);
        for (const issue of snapshot.issues) {
          if (issue.state === "done" || issue.state === "canceled" || issue.state === "duplicate") continue;
          // A Jira row persisted while the connection existed stays hidden on
          // a machine without it.
          if (issue.source === "atlassian" && !atlassianConfigured) continue;
          if (snapPipelineIds?.has(issue.id)) continue;
          const dispatchHold = snapshot.dispatchHoldsByIssueId?.[issue.id];
          if (issue.state === "in_progress" && dispatchHold && dispatchHold.kind !== "adopted_thread") continue;
          if (issue.source === "local_todo" && issue.sourceTodoId && renderedOrDoneTodoIds.has(issue.sourceTodoId)) {
            continue;
          }
          const isLocal = issue.source === "local_todo" || issue.source === "local_brief";
          const isRedMain = issue.kind === "red_main" || Boolean(issue.redMain);
          const isGithub = !isLocal && (issue.source === "github" || /^#\d+$/.test(issue.key) || isRedMain);
          const isJira = !isLocal && !isGithub && issue.source === "atlassian";
          const origin: UnifiedBacklogRow["origin"] = isLocal ? "todo" : isGithub ? "github" : isJira ? "jira" : "linear";
          const firstBlocker = issue.blockedBy?.find((blocker) => {
            const effectiveState = issueStateById.get(blocker.id)
              ?? issueStateByKey.get(blocker.key)
              ?? blocker.state;
            return !FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(effectiveState);
          });
          const { ready, dependencyLabel, stopLine } = formatIssueBacklogDetails(
            issue,
            loopProjectLabel,
            firstBlocker,
          );
          const originLabel = isLocal
            ? `Local ${issue.key}`
            : isGithub
              ? (isRedMain
                ? `GitHub CI · ${issue.redMain?.workflowName ?? issue.key}`
                : `Issue ${issue.key}`)
              : isJira
                ? `Jira ${issue.key}`
                : `Linear ${issue.key}`;
          const externalUrl = issue.externalUrl ?? issue.redMain?.url;
          const safeExternalUrl = parseSafeFactoryExternalUrl(externalUrl);
          list.push({
            id: `loop:${snapshot.projectKey}:${issue.id}`,
            origin,
            originLabel,
            projectKey: snapshot.projectKey,
            projectLabel: loopProjectLabel,
            title: issue.title,
            ageMs: issue.updatedAt,
            ready,
            dependencyLabel,
            stopLine,
            issue,
            ...(externalUrl ? { externalUrl } : {}),
            ...(safeExternalUrl ? { safeExternalUrl } : {}),
          });
        }
      }
    }

    list.sort((a, b) => {
      if (a.ready !== b.ready) return a.ready ? -1 : 1;
      return (a.ageMs ?? 0) - (b.ageMs ?? 0) || a.id.localeCompare(b.id);
    });
    return list;
  }, [
    backlogTodos,
    disconnectedInstanceIds,
    doneIds,
    localMachineLabel,
    loopMetaByProject,
    peerLabels,
    projectLabelByKey,
    scopedLoopSnapshots,
    stalenessPartition.active,
  ]);

  const visibleRows = useMemo(
    () => rows.filter((row) => filter === "all" || row.origin === filter),
    [filter, rows],
  );

  const canPromoteTodo = Boolean(onPromoteToBrief);
  const canDismissTodo = Boolean(desktopApi?.resolveThreadTodo);
  const { visibleRowMeta, anyVisibleRowHasMenu } = useMemo(() => {
    let anyMenu = false;
    const meta = visibleRows.map((row) => {
      const sourceThreadUrl = row.todo ? threadTodoUrl(row.todo) : row.issue?.sourceThreadUrl;
      const actions = resolveBacklogRowActions({
        hasTodo: Boolean(row.todo),
        canPromote: canPromoteTodo && !isDreamingBuilderKey(row.todo?.key),
        canDismiss: canDismissTodo,
        hasSourceThread: Boolean(sourceThreadUrl),
        safeExternalUrl: row.safeExternalUrl,
      });
      if (actions.hasMenu) anyMenu = true;
      return { row, sourceThreadUrl, actions };
    });
    return { visibleRowMeta: meta, anyVisibleRowHasMenu: anyMenu };
  }, [canDismissTodo, canPromoteTodo, visibleRows]);

  async function dispatchTodo(card: ThreadTodo) {
    if (!desktopApi?.runThreadTodoAction || busyId || isDreamingBuilderKey(card.key)) return;
    setActionError("");
    const ownerKey = todoOwnerKey(card);
    const preferred = selectedHostByTodoId[card.id];
    const defaultHost = preferred && startHostOptions.some((opt) => opt.key === preferred)
      ? preferred
      : startHostOptions.some((opt) => opt.key === ownerKey)
        ? ownerKey
        : (startHostOptions[0]?.key ?? ownerKey);
    const request = card.action?.type === "start_thread"
      ? buildBacklogStartRequest({
        card,
        targetHostKey: defaultHost,
        localInstanceId,
      })
      : { id: card.id, ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}) };
    const seen = withSeenExecutionMode(card, undefined);
    const run = async () => {
      setBusyId(`todo:${card.id}`);
      try {
        await desktopApi.runThreadTodoAction!({
          ...request,
          ...(seen?.seenExecutionMode ? { seenExecutionMode: seen.seenExecutionMode } : {}),
          ...(seen?.seenNativeAccessMode ? { seenNativeAccessMode: seen.seenNativeAccessMode } : {}),
        });
        setDispatchedIds((prev) => ({ ...prev, [`todo:${card.id}`]: true }));
        onTodosRefresh?.();
      } catch (cause) {
        setActionError(formatFactoryError(cause, "Could not dispatch to-do item."));
      } finally {
        setBusyId(undefined);
      }
    };
    await fullAccessGate.gateRun(card, seen, run);
  }

  async function resolveTodo(card: ThreadTodo, status: "done" | "dismissed", allowOpenItems = false) {
    if (!desktopApi?.resolveThreadTodo || busyId) return;
    setBusyId(`todo:${card.id}`);
    setActionError("");
    try {
      await desktopApi.resolveThreadTodo({
        id: card.id,
        status,
        ...(allowOpenItems ? { allowOpenItems: true } : {}),
        ...(card.federationTarget ? { federationTarget: card.federationTarget } : {}),
      });
      setDoneIds((prev) => ({ ...prev, [card.id]: true }));
      onTodosRefresh?.();
    } catch (cause) {
      setActionError(formatFactoryError(cause, status === "done" ? "Could not resolve to-do item." : "Could not dismiss to-do item."));
    } finally {
      setBusyId(undefined);
    }
  }

  async function dispatchLoopIssue(row: UnifiedBacklogRow) {
    const targetProjectKey = row.projectKey ?? activeLoopSnapshot?.projectKey;
    if (!onDeliveryLoopCommand || !targetProjectKey || !row.issue) return;
    setBusyId(row.id);
    setActionError("");
    try {
      const outcome = await onDeliveryLoopCommand({
        action: "evaluate_tick",
        projectKey: targetProjectKey,
        issueIds: [row.issue.id],
      });
      if (!outcome) {
        setActionError(`Could not dispatch ${row.issue.key}.`);
        return;
      }
      if (outcome && typeof outcome === "object") {
        if (!outcome.ok) {
          setActionError(outcome.error || `Could not dispatch ${row.issue.key}.`);
          return;
        }
        const snap = outcome.snapshot;
        const plannedAction = snap.lastTick?.actions.find((entry) => entry.issueId === row.issue!.id);
        const actuallyDispatched = snap.lastTick?.dispatchedIssueIds?.includes(row.issue.id);
        if (!actuallyDispatched) {
          if (snap.lastTick?.dryRun || snap.config.mode === "dry_run") {
            setActionError(`${row.issue.key} wasn't dispatched because the Delivery loop is in dry run. Switch the loop to Live above.`);
          } else if (snap.lastTick?.controls.errors[0]) {
            setActionError(snap.lastTick.controls.errors[0]);
          } else if (plannedAction?.reason) {
            setActionError(`${row.issue.key} was not dispatched: ${plannedAction.reason}`);
          } else {
            setActionError(`${row.issue.key} wasn't dispatched. Check the loop's WIP cap above.`);
          }
          return;
        }
      }
      setDispatchedIds((prev) => ({ ...prev, [row.id]: true }));
    } catch (cause) {
      setActionError(formatFactoryError(cause, "Could not dispatch delivery-loop issue."));
    } finally {
      setBusyId(undefined);
    }
  }

  const handleToggleEnrolled = () => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy) return;
    if (!loopEnrolled) {
      void onDeliveryLoopCommand({
        action: "enroll",
        projectKey: activeLoopSnapshot.projectKey,
      });
    } else {
      void onDeliveryLoopCommand({
        action: "set_enrolled",
        projectKey: activeLoopSnapshot.projectKey,
        enrolled: false,
      });
    }
  };

  const handleStepWip = (delta: -1 | 1) => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy) return;
    const nextWip = Math.max(1, Math.min(200, wipCap + delta));
    if (nextWip === wipCap) return;
    void onDeliveryLoopCommand({
      action: "update_caps",
      projectKey: activeLoopSnapshot.projectKey,
      caps: { perTick: { implement: nextWip } },
    });
  };

  // Single activation entry point for BOTH the Delivery loop header `Live` toggle
  // and the Dry-run plan `Go live` button: ensures a preview exists for the exact
  // selected project and opens `FactoryGoLiveConfirm` before any `set_mode live`.
  const handleRequestGoLive = async () => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || !liveAvailable || loopLive || deliveryLoopBusy || goLiveSubmitting || goLivePreparing) {
      return;
    }
    const targetProjectKey = activeLoopSnapshot.projectKey;
    const requestScopeKey = activeLoopContextRef.current.scopeKey;
    const requestSeq = ++goLiveRequestSeqRef.current;
    setActionError("");
    if (activeLoopSnapshot.lastTick) {
      setGoLivePreviewSnapshot(undefined);
      setGoLiveTargetProjectKey(targetProjectKey);
      return;
    }
    setGoLivePreparing(true);
    try {
      const outcome = await onDeliveryLoopCommand({
        action: "evaluate_tick",
        projectKey: targetProjectKey,
        dryRunOverride: true,
      });
      const currentContext = activeLoopContextRef.current;
      if (
        goLiveRequestSeqRef.current !== requestSeq
        || currentContext.projectKey !== targetProjectKey
        || currentContext.scopeKey !== requestScopeKey
        || !currentContext.snapshotByProject.has(targetProjectKey)
      ) {
        return;
      }
      if (outcome === false) {
        setActionError("Could not run delivery-loop dry run before going live.");
        return;
      }
      if (outcome && typeof outcome === "object" && !outcome.ok) {
        setActionError(outcome.error || "Could not run delivery-loop dry run before going live.");
        return;
      }
      if (outcome && typeof outcome === "object" && "snapshot" in outcome) {
        if (outcome.snapshot.projectKey !== targetProjectKey) {
          setActionError("Dry-run preview returned a different repository. Re-run dry-run before going live.");
          return;
        }
        if (!outcome.snapshot.lastTick) {
          setActionError("Dry-run preview did not return a plan. Re-run dry-run before going live.");
          return;
        }
        setGoLivePreviewSnapshot(outcome.snapshot);
      } else if (!currentContext.snapshotByProject.get(targetProjectKey)?.lastTick) {
        setActionError("Dry-run preview did not return a plan. Re-run dry-run before going live.");
        return;
      }
      setGoLiveTargetProjectKey(targetProjectKey);
    } catch (cause) {
      if (goLiveRequestSeqRef.current === requestSeq) {
        setActionError(formatFactoryError(cause, "Could not run delivery-loop dry run before going live."));
      }
    } finally {
      if (goLiveRequestSeqRef.current === requestSeq) {
        setGoLivePreparing(false);
      }
    }
  };

  const handleSetMode = (mode: "dry_run" | "live") => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy || goLivePreparing) return;
    if (activeLoopSnapshot.config.mode === mode) return;
    if (mode === "live") {
      void handleRequestGoLive();
      return;
    }
    void onDeliveryLoopCommand({ action: "set_mode", projectKey: activeLoopSnapshot.projectKey, mode: "dry_run" });
  };

  const handleRunDryRun = async () => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy) return;
    setActionError("");
    try {
      const outcome = await onDeliveryLoopCommand({
        action: "evaluate_tick",
        projectKey: activeLoopSnapshot.projectKey,
        dryRunOverride: true,
      });
      if (outcome === false) {
        setActionError("Could not run delivery-loop dry run.");
      } else if (outcome && typeof outcome === "object" && !outcome.ok) {
        setActionError(outcome.error || "Could not run delivery-loop dry run.");
      }
    } catch (cause) {
      setActionError(formatFactoryError(cause, "Could not run delivery-loop dry run."));
    }
  };

  const handleToggleTracker = (kind: FactoryTrackerKind) => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy) return;
    const next = selectedTrackers.includes(kind)
      ? selectedTrackers.filter((entry) => entry !== kind)
      : [...selectedTrackers, kind];
    // An unconfigured Jira stays out of the saved list unless it was saved there before.
    const toSave = trackersToSave(
      next,
      isAtlassianConfigured(activeLoopSnapshot),
      activeLoopSnapshot.config.enabledTrackers,
    );
    void onDeliveryLoopCommand({
      action: "set_trackers",
      projectKey: activeLoopSnapshot.projectKey,
      enabledTrackers: FACTORY_TRACKER_KINDS.filter((entry) => toSave.includes(entry)),
    });
  };

  const handleToggleRedMain = () => {
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy) return;
    void onDeliveryLoopCommand({
      action: "set_trackers",
      projectKey: activeLoopSnapshot.projectKey,
      redMainEnabled: !redMainOn,
    });
  };

  const handleResetToRepoDefaults = () => {
    const overridesRepo = activeLoopSnapshot?.configSources?.overridesRepo;
    if (!onDeliveryLoopCommand || !activeLoopSnapshot || deliveryLoopBusy || !overridesRepo) return;
    void onDeliveryLoopCommand({
      action: "set_trackers",
      projectKey: activeLoopSnapshot.projectKey,
      ...(overridesRepo.trackers ? { enabledTrackers: null } : {}),
      ...(overridesRepo.redMain ? { redMainEnabled: null } : {}),
    });
  };

  return (
    <div className="factory-backlog factory-backlog--v31" data-testid="factory-backlog">
      {activeLoopProject?.tracked && !activeLoopProject.remoteOnly && onDeliveryLoopCommand ? (
        <FactoryFirstWork
          key={activeLoopProject.key}
          projectKey={activeLoopProject.key}
          projectLabel={activeLoopProject.label}
          snapshot={activeLoopSnapshot}
          busy={deliveryLoopBusy}
          runCommand={onDeliveryLoopCommand}
          localOnly={Boolean(activeLoopProject.isGitRepository && !activeLoopProject.origin)}
          onReviewDispatch={() => void handleRequestGoLive()}
          addWorkRequest={addWorkRequest?.projectKey === activeLoopProject.key ? addWorkRequest.request : undefined}
          onOpenThread={onOpenThread}
        />
      ) : null}

      <div className={`factory-backlog__layout${hasAside ? " factory-backlog__layout--aside" : ""}`}>
        <div className="factory-backlog__main">
          {props.verifyRecovery}
          {adoptReceipt ? <p className="factory-banner" role="status">{adoptReceipt}</p> : null}
          {adoptTarget && adoptionSnapshot && adoptingThread && onDeliveryLoopCommand ? (
            <FactoryAdoptThreadDialog
              key={`${adoptTarget.projectKey}:${adoptTarget.threadRef}:${adoptTarget.issueKey ?? ""}`}
              thread={adoptingThread}
              issues={adoptionSnapshot.issues}
              target={adoptTarget}
              returnFocus={intakeHeadingRef}
              onClose={() => setAdoptTarget(undefined)}
              onAdopt={async (issueKeys) => {
                setAdoptReceipt("");
                const result = await onDeliveryLoopCommand({
                  action: "adopt_thread", projectKey: adoptTarget.projectKey, threadRef: adoptTarget.threadRef, issueKeys,
                });
                if (typeof result === "object" && !result.ok) return { ok: false, error: result.error };
                if (result === false) return { ok: false };
                setAdoptReceipt(`Adopted ${issueKeys.join(", ")} into Factory.`);
                return { ok: true };
              }}
            />
          ) : null}

          <div className="factory-backlog__intake-head">
            <div className="factory-backlog__intake-title">
              <h2 ref={intakeHeadingRef} tabIndex={-1}>Intake</h2>
              <span className="factory-num">{filter === "external" ? externalCount : visibleRows.length}</span>
            </div>
            <div className="factory-segmented factory-segmented--sm" role="tablist" aria-label="Backlog source">
              {([
                ["all", "All"],
                ["todo", "To-dos"],
                ["linear", "Linear"],
                ...(jiraVisible ? [["jira", "Jira"] as const] : []),
                ["github", "GitHub"],
                ...(externalCount > 0 ? [["external", "External"] as const] : []),
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {actionError ? <p className="factory-banner" role="alert">{actionError}</p> : null}

          <div
            className="factory-backlog__list"
            role={visibleRows.length > 0 || filter === "external" ? "list" : undefined}
            aria-label={filter === "external"
              ? "Held outside Factory"
              : visibleRows.length > 0 ? "Intake" : undefined}
          >
            {filter === "external" ? (
              <FactoryExternalRows
                snapshots={scopedLoopSnapshots}
                projectLabels={projectLabelByKey}
                disabled={deliveryLoopBusy}
                onOpenThread={onOpenThread}
                onAdopt={onDeliveryLoopCommand ? setAdoptTarget : undefined}
                onJumpToPr={onJumpToPr}
              />
            ) : visibleRows.length === 0 ? (
              <div className="factory-backlog__empty">
                {(() => {
                  if (filter === "linear") {
                    if (scopedLoopSnapshots.length === 0) return <h3>Waiting for Linear intake status</h3>;
                    const summary = (snapshot: FactoryDeliveryLoopSnapshot) => {
                      const { linearTeamKey: teamKey, linearProjectId: projectId, enabledTrackers } = snapshot.config;
                      if (enabledTrackers && !enabledTrackers.includes("linear")) return <h3>Linear intake is disabled</h3>;
                      if (!resolveFactoryTrackerAvailability(snapshot).linear) return <h3>Linear isn’t connected</h3>;
                      if (!teamKey) return (
                        <>
                          <h3>Linear enabled, but no Team/Project configured</h3>
                          {snapshot === activeLoopSnapshot && showLinearScope ? (
                            <button type="button" className="button button--primary factory-btn--sm"
                              disabled={deliveryLoopBusy || !onDeliveryLoopCommand} onClick={chooseLinearTeam}>
                              Choose team
                            </button>
                          ) : null}
                        </>
                      );
                      const options = snapshot === activeLoopSnapshot && !scopeDraft.awaitingProject ? linearOptions : {};
                      const matchedProject = resolveLinearProjectOption(projectId, options);
                      const project = matchedProject?.name ?? projectId;
                      const scope = <span className="factory-backlog__empty-scope">{teamKey}{project ? ` / ${project}` : ""}</span>;
                      if (snapshot.linearReadFailed) return (
                        <>
                          <h3>Couldn’t read {scope}</h3>
                          <button type="button" className="button button--secondary factory-btn--sm"
                            disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                            onClick={() => void onDeliveryLoopCommand?.({ action: "snapshot", projectKey: snapshot.projectKey, refresh: true })}>
                            Retry
                          </button>
                        </>
                      );
                      return (
                        <>
                          <h3>Connected to {scope}</h3>
                          {snapshot.linearIssueCounts
                            ? <FactoryLinearStatusCounts counts={snapshot.linearIssueCounts} />
                            : <p>{deliveryLoopBusy ? "Checking Linear issues…" : "Waiting for Linear issue counts."}</p>}
                          {(() => {
                            const safeProjectUrl = parseSafeFactoryExternalUrl(matchedProject?.url);
                            return safeProjectUrl && matchedProject ? (
                              <button type="button" className="button button--ghost factory-btn--sm"
                                onClick={() => openExternalUrl(safeProjectUrl)}>
                                Open {matchedProject.name} in Linear
                              </button>
                            ) : null;
                          })()}
                        </>
                      );
                    };
                    return scopedLoopSnapshots.length === 1 ? summary(scopedLoopSnapshots[0]!) : (
                      <ul className="factory-backlog__scope-rows" aria-label="Linear intake by repository">
                        {scopedLoopSnapshots.map((snapshot) => (
                          <li key={snapshot.projectKey} className="factory-backlog__scope-row">
                            <strong>{projectLabelByKey.get(snapshot.projectKey) ?? snapshot.projectKey}</strong>
                            <div>{summary(snapshot)}</div>
                          </li>
                        ))}
                      </ul>
                    );
                  }
                  if (filter === "jira") {
                    const jiraSnapshots = scopedLoopSnapshots.filter(isAtlassianConfigured);
                    const summary = (snapshot: FactoryDeliveryLoopSnapshot) => {
                      const { atlassianSite: site, atlassianProjectKey: projectKey, enabledTrackers } = snapshot.config;
                      if (enabledTrackers && !enabledTrackers.includes("atlassian")) return <h3>Jira intake is off</h3>;
                      if (!site || !projectKey) return <h3>Choose a Jira site and project to start reading issues</h3>;
                      const scope = <span className="factory-backlog__empty-scope">{projectKey}</span>;
                      if (snapshot.atlassianReadFailed) return (
                        <>
                          <h3>Couldn’t read Jira {scope}</h3>
                          <button type="button" className="button button--secondary factory-btn--sm"
                            disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                            onClick={() => void onDeliveryLoopCommand?.({ action: "snapshot", projectKey: snapshot.projectKey, refresh: true })}>
                            Retry
                          </button>
                        </>
                      );
                      return (
                        <>
                          <h3>Connected to Jira {scope}</h3>
                          {snapshot.atlassianIssueCounts
                            ? <FactoryAtlassianStatusCounts counts={snapshot.atlassianIssueCounts} />
                            : <p>{deliveryLoopBusy ? "Checking Jira issues…" : "Waiting for Jira issue counts."}</p>}
                          <FactoryConfluencePrdRow as="div" scope={snapshot.atlassianPrdScope} site={snapshot.config.atlassianSite} />
                        </>
                      );
                    };
                    return jiraSnapshots.length === 1 ? summary(jiraSnapshots[0]!) : (
                      <ul className="factory-backlog__scope-rows" aria-label="Jira intake by repository">
                        {jiraSnapshots.map((snapshot) => (
                          <li key={snapshot.projectKey} className="factory-backlog__scope-row">
                            <strong>{projectLabelByKey.get(snapshot.projectKey) ?? snapshot.projectKey}</strong>
                            <div>{summary(snapshot)}</div>
                          </li>
                        ))}
                      </ul>
                    );
                  }
                  if (filter === "github") {
                    const label = TRACKER_FILTER_LABELS[filter];
                    const projectName = scopedLoopSnapshots.length > 1
                      ? "your tracked projects"
                      : (activeLoopProject?.label ?? "this project");
                    const anyAvailable = scopedLoopSnapshots.length > 0
                      ? scopedLoopSnapshots.some((snap) => resolveFactoryTrackerAvailability(snap)[filter])
                      : undefined;
                    const anyWatched = scopedLoopSnapshots.length > 0
                      ? scopedLoopSnapshots.some((snap) => {
                        const avail = resolveFactoryTrackerAvailability(snap);
                        const enabled = snap.config.enabledTrackers ?? FACTORY_TRACKER_KINDS;
                        return avail[filter] && enabled.includes(filter);
                      })
                      : undefined;
                    if (anyAvailable === false) {
                      return (
                        <>
                          <h3>GitHub isn’t connected</h3>
                          <p>Connect GitHub in Settings to bring {label} for {projectName} into this Backlog.</p>
                        </>
                      );
                    }
                    if (anyAvailable === true && anyWatched === false) {
                      return (
                        <>
                          <h3>The loop isn&apos;t watching {label}</h3>
                          <p>Turn on {label} in Trackers to bring its ready work in.</p>
                        </>
                      );
                    }
                    return (
                      <>
                        <h3>Nothing ready from {label}</h3>
                        <p>New ready work appears here after the next sync.</p>
                      </>
                    );
                  }
                  if (filter === "todo") {
                    return (
                      <>
                        <h3>No to-dos waiting</h3>
                        <p>To-dos you defer from a thread appear here for one-click dispatch.</p>
                      </>
                    );
                  }
                  return (
                    <>
                      <h3>Backlog is clear</h3>
                      <p>
                        Deferred to-dos and ready work from the sources the loop watches appear here for one-click dispatch into isolated worktrees.
                      </p>
                    </>
                  );
                })()}
              </div>
            ) : (
              visibleRowMeta.map(({ row, sourceThreadUrl, actions: rowActions }) => {
                const builder = isDreamingBuilderKey(row.todo?.key);
                const dispatched = Boolean(
                  dispatchedIds[row.id]
                  || (row.issue && (row.issue.liveTask?.status === "running" || row.issue.state === "in_progress")),
                );
                const rowMeta = row.projectKey ? loopMetaByProject.get(row.projectKey) : activeLoopMeta;
                const rowLoopEnrolled = Boolean(rowMeta?.enrolled);
                const rowLoopLive = Boolean(rowMeta?.live);
                const rowWipFull = Boolean(rowMeta?.wipFull);
                const rowPlanned = row.issue ? rowMeta?.plannedByIssueId.get(row.issue.id) : undefined;
                const nextInLoop = rowLoopLive && !dispatched && rowWipFull && Boolean(row.issue) && row.ready;
                const planRow = row.issue && row.projectKey
                  ? planRowByProjectAndKey.get(`${row.projectKey}:${row.issue.id}`)
                  : undefined;
                const loopRowNote = row.issue && !dispatched
                  ? (rowLoopEnrolled && !rowLoopLive && rowPlanned
                    ? `Dry run: ${rowPlanned.dryRunLabel}`
                    : rowMeta?.dispatchNote)
                  : undefined;
                const isBusy = busyId === row.id || Boolean(row.issue && deliveryLoopBusy);
                const rowSnapshot = (row.projectKey ? snapshotByProject.get(row.projectKey) : undefined) ?? activeLoopSnapshot;
                const ownerHold = row.issue ? rowSnapshot?.dispatchHoldsByIssueId?.[row.issue.id] : undefined;
                const rowAdoptTarget = row.issue && rowSnapshot
                  ? adoptionTargetsByProject.get(rowSnapshot.projectKey)?.get(row.issue.id)
                  : undefined;
                const rowPlacementMeta = rowSnapshot ? placementMetaByProject.get(rowSnapshot.projectKey) : undefined;
                const rowPlacementUiHosts = rowPlacementMeta?.hosts ?? EMPTY_PLACEMENT_HOSTS;
                const rowOnlineContainedCount = rowPlacementMeta?.onlineContainedCount ?? 0;
                const rowProjectPlacementTarget = rowPlacementMeta?.projectPlacementTarget ?? "any";
                const isExternalIssue = Boolean(row.issue && isUntrustedExternalWorkItem(row.issue, rowSnapshot?.config ?? {}));
                const lockedToOutpost = Boolean(
                  row.issue && issueRequiresLockedOutpost(row.issue, rowSnapshot?.config),
                );
                const rowBlockDisplay = row.issue?.placementBlockedReason
                  ? formatPlacementBlockDisplay(row.issue.placementBlockedReason, row.issue.placementBlockedDetail)
                  : (lockedToOutpost && rowPlacementUiHosts.length > 0 && rowOnlineContainedCount === 0
                    ? formatPlacementBlockDisplay("external_pr_requires_contained_outpost")
                    : undefined);
                const rowTickAction = row.issue && !dispatched
                  ? rowSnapshot?.lastTick?.actions.find((action) => action.issueId === row.issue!.id)
                  : undefined;
                const rowBlockRemedy = row.issue && onDeliveryLoopCommand && !ownerHold
                  ? backlogBlockRemedy({
                    issue: row.issue,
                    heldBy: rowTickAction?.placementHeldBy,
                    hosts: rowSnapshot?.placementHosts,
                  })
                  : undefined;
                const lockedTooltip = lockedToOutpost
                  ? "External contributor · project requires a Contained Outpost"
                  : undefined;
                const dispatchBlockedByIsolation = Boolean(rowBlockDisplay);
                const whoActs = deriveFactoryBacklogWhoActs({
                  kind: row.todo ? "todo" : "issue",
                  issueState: row.issue?.state,
                  ready: row.ready,
                  dispatched,
                  loopEnrolled: rowLoopEnrolled,
                  loopLive: rowLoopLive,
                  dispatchBlocked: dispatchBlockedByIsolation,
                  holdKind: ownerHold?.kind,
                });
                return (
                  <div key={row.id} className="factory-brow factory-brow--who" role="listitem" data-who-acts={whoActs}>
                    <div className="factory-brow__main">
                      <div className="factory-brow__meta">
                        <FactoryTrackerLink
                          safeUrl={rowActions.directExternalUrl}
                          label={row.originLabel}
                          trackerName={factoryExternalTrackerName(row.origin)}
                          className="factory-brow__origin"
                          icon={row.origin === "todo" ? (
                            <TodoIcon size={12} />
                          ) : row.origin === "linear" ? (
                            <LightningIcon size={12} />
                          ) : row.origin === "jira" ? (
                            <PlanIcon size={12} />
                          ) : (
                            <GitHubIcon size={12} />
                          )}
                        />
                        {showMultiRepoPills && row.projectLabel ? <FactoryRepoPill label={row.projectLabel} /> : null}
                        {row.ageMs ? <span className="factory-num">{formatRelativeTime(row.ageMs)}</span> : null}
                        <span className="factory-brow__dep" data-ready={row.ready && !dispatchBlockedByIsolation && !ownerHold ? "true" : "false"}>
                          {ownerHold ? (ownerHold.kind === "adopted_thread" ? "Adopted" : "Managed outside Factory") : row.dependencyLabel}
                        </span>
                        {isExternalIssue ? <PlacementBadge kind="external" /> : null}
                        {rowBlockDisplay ? (
                          <PlacementBadge kind="blocked" targetLabel={rowBlockDisplay.targetLabel} />
                        ) : null}
                        {ownerHold ? null : nextInLoop && !dispatchBlockedByIsolation ? (
                          <span className="factory-brow__wip-note">
                            Loop picks this up when a WIP slot opens
                          </span>
                        ) : rowLoopEnrolled && !rowLoopLive && planRow && !dispatched && !dispatchBlockedByIsolation ? (
                          <FactoryPlanChip row={planRow} />
                        ) : rowLoopEnrolled && loopRowNote && !dispatchBlockedByIsolation ? (
                          <span className="factory-brow__wip-note">{loopRowNote}</span>
                        ) : null}
                      </div>
                      <div className="factory-brow__title">{row.title}</div>
                      <div className="factory-brow__stop">
                        <HandoffIcon size={12} />
                        <span>{ownerHold?.reason ?? row.stopLine}</span>
                      </div>
                      {rowBlockDisplay ? (
                        <BacklogBlockedReason rowId={row.id}>{rowBlockDisplay.message}</BacklogBlockedReason>
                      ) : null}
                      {row.issue && rowSnapshot && rowBlockRemedy ? (
                        <BacklogBlockActions
                          key={rowBlockRemedy.kind === "take_over" ? rowBlockRemedy.instanceId : rowBlockRemedy.kind}
                          rowTitle={row.title}
                          remedy={rowBlockRemedy}
                          override={row.issue.placementOverride}
                          projectPlacement={rowSnapshot.config.placement}
                          disabled={deliveryLoopBusy}
                          onChange={(next) => handleSetItemPlacement(rowSnapshot.projectKey, row.issue!.id, next)}
                        />
                      ) : null}
                      {rowTickAction?.placementExplanations?.length ? (
                        <BacklogPlacementExplanation explanations={rowTickAction.placementExplanations} />
                      ) : null}
                    </div>
                    <div className="factory-brow__who" data-testid="factory-backlog-who-acts">
                      <span className="factory-sr">Who acts: </span>
                      <span className="factory-chip" data-who={whoActs}>{FACTORY_BACKLOG_WHO_ACTS_LABELS[whoActs]}</span>
                    </div>
                    <div className="factory-brow__act">
                      {row.issue && rowSnapshot && !dispatched && !ownerHold ? (
                        <BacklogPlacementSelect
                          rowId={row.id}
                          rowTitle={row.title}
                          override={row.issue.placementOverride}
                          projectTarget={rowProjectPlacementTarget}
                          hosts={rowPlacementUiHosts}
                          lockedReason={lockedTooltip}
                          disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                          onChange={(nextOverride) => handleSetItemPlacement(rowSnapshot.projectKey, row.issue!.id, nextOverride)}
                        />
                      ) : !builder && row.todo?.action?.type === "start_thread" && startHostOptions.length > 1 && !dispatched ? (
                        <Select
                          className="factory-brow__host"
                          aria-label={`Start host for ${row.title}`}
                          value={
                            selectedHostByTodoId[row.todo.id]
                            && startHostOptionKeys.has(selectedHostByTodoId[row.todo!.id]!)
                              ? selectedHostByTodoId[row.todo.id]!
                              : (startHostOptionKeys.has(todoOwnerKey(row.todo!))
                                ? todoOwnerKey(row.todo!)
                                : startHostOptions[0]?.key ?? "")
                          }
                          options={startHostSelectOptions}
                          onChange={(val) => {
                            setSelectedHostByTodoId((prev) => ({ ...prev, [row.todo!.id]: val }));
                          }}
                        />
                      ) : null}
                      {builder ? (
                        row.todo?.federationTarget || !props.onOpenDreaming ? (
                          <span className="factory-context">Review in Dreaming on the owner</span>
                        ) : (
                          <button type="button" className="button button--secondary factory-btn--sm" onClick={() => props.onOpenDreaming?.(row.todo!)}>
                            Review in Dreaming
                          </button>
                        )
                      ) : ownerHold?.kind === "external_thread" ? (
                        <>
                          <button type="button" className="button button--secondary factory-btn--sm" onClick={() => onOpenThread(ownerHold.threadRef)}>
                            Open thread
                          </button>
                          {onDeliveryLoopCommand && rowAdoptTarget ? (
                            <button
                              type="button"
                              className="button button--secondary factory-btn--sm"
                              disabled={deliveryLoopBusy}
                              onClick={() => setAdoptTarget(rowAdoptTarget)}
                            >
                              Adopt…
                            </button>
                          ) : null}
                        </>
                      ) : ownerHold ? null : dispatched ? (
                        <span className="factory-rail-row__receipt">
                          <CheckIcon size={13} />
                          Dispatched · in Board
                        </span>
                      ) : row.issue && !rowLoopEnrolled && !dispatchBlockedByIsolation ? (
                        <span className="factory-brow__loop-note">Enroll the loop to dispatch</span>
                      ) : row.issue && !rowLoopLive && !dispatchBlockedByIsolation ? null : row.todo && !row.todo.action ? (
                        desktopApi?.resolveThreadTodo ? (
                          <button
                            type="button"
                            className="button button--secondary factory-btn--sm"
                            disabled={isBusy || !row.ready}
                            onClick={() => void resolveTodo(row.todo!, "done")}
                          >
                            {isBusy ? "Saving…" : "Mark done"}
                          </button>
                        ) : null
                      ) : (
                        <button
                          type="button"
                          className={row.ready && !nextInLoop && !dispatchBlockedByIsolation ? "button button--primary factory-btn--sm" : "button button--secondary factory-btn--sm"}
                          disabled={isBusy || !row.ready || dispatchBlockedByIsolation || (row.todo ? !desktopApi?.runThreadTodoAction : !onDeliveryLoopCommand)}
                          onClick={() => {
                            if (row.todo) void dispatchTodo(row.todo);
                            else void dispatchLoopIssue(row);
                          }}
                        >
                          {isBusy ? "Dispatching…" : dispatchBlockedByIsolation ? "Waiting" : nextInLoop ? "Dispatch now" : row.ready ? "Dispatch" : "Waiting"}
                        </button>
                      )}
                      {rowActions.hasMenu ? (
                        <BacklogRowMenu
                          row={row}
                          onPromote={rowActions.menuItems.promote && row.todo && onPromoteToBrief ? () => onPromoteToBrief(row.todo!) : undefined}
                          onDismiss={rowActions.menuItems.dismiss && row.todo && desktopApi?.resolveThreadTodo ? () => void resolveTodo(row.todo!, "dismissed") : undefined}
                          onOpenThread={rowActions.menuItems.openThread && sourceThreadUrl ? () => onOpenThread(sourceThreadUrl) : undefined}
                          onOpenExternal={rowActions.menuItems.openExternal && rowActions.directExternalUrl ? () => openExternalUrl(rowActions.directExternalUrl!) : undefined}
                        />
                      ) : anyVisibleRowHasMenu ? (
                        <span className="factory-brow__menu-spacer" aria-hidden="true" />
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {stalenessPartition.stale.length > 0 && (filter === "all" || filter === "todo") ? (
            <StaleTodosTray
              entries={stalenessPartition.stale}
              busy={staleBusy}
              error={staleError}
              testId="factory-backlog-stale-tray"
              getThreadTitle={(todo) => todo.threadTitle}
              onTidyAll={() => {
                if (!desktopApi?.resolveThreadTodosBatch && !desktopApi?.resolveThreadTodo) return;
                setStaleBusy(true);
                setStaleError(undefined);
                void (async () => {
                  try {
                    const items = stalenessPartition.stale.map(({ todo, assessment }) => ({
                      id: todo.id,
                      status: assessment.suggestedResolution,
                      allowOpenItems: true,
                    }));
                    if (desktopApi.resolveThreadTodosBatch) {
                      const res = await desktopApi.resolveThreadTodosBatch({ items });
                      const succeeded = new Set(res.todos.map((t) => t.id));
                      if (succeeded.size > 0) {
                        setDoneIds((prev) => {
                          const next = { ...prev };
                          for (const id of succeeded) next[id] = true;
                          return next;
                        });
                      }
                      if (res.failed?.length) {
                        setStaleError(`Could not tidy ${res.failed.length} ${res.failed.length === 1 ? "card" : "cards"}: ${res.failed[0]!.error}`);
                      }
                    } else {
                      const succeeded: string[] = [];
                      for (const { todo: card, assessment } of stalenessPartition.stale) {
                        await desktopApi.resolveThreadTodo!({
                          id: card.id,
                          status: assessment.suggestedResolution,
                          allowOpenItems: true,
                          ...(card.federationTarget?.scope === "remote" ? { federationTarget: card.federationTarget } : {}),
                        });
                        succeeded.push(card.id);
                      }
                      setDoneIds((prev) => {
                        const next = { ...prev };
                        for (const id of succeeded) next[id] = true;
                        return next;
                      });
                    }
                    onTodosRefresh?.();
                  } catch (cause) {
                    setStaleError(formatFactoryError(cause, "Could not tidy stale to-dos."));
                  } finally {
                    setStaleBusy(false);
                  }
                })();
              }}
              onMarkDone={(todo) => void resolveTodo(todo, "done", true)}
              onDismiss={(todo) => void resolveTodo(todo, "dismissed")}
              onKeepActive={(todo) => markKeepActive(todo.id)}
              onOpenThread={(todo) => {
                const url = threadTodoUrl(todo);
                if (url) onOpenThread(url);
              }}
            />
          ) : null}

          {activeLoopSnapshot ? (
            <section className="factory-loop-card" aria-label="Delivery loop" data-testid="factory-delivery-loop">
              <div className="factory-loop-card__head">
                <h2>
                  Delivery loop
                  {scopedLoopSnapshots.length <= 1 && activeLoopProject ? (
                    <span className="factory-loop-card__proj"> · {activeLoopProject.label}</span>
                  ) : null}
                </h2>
                {scopedLoopSnapshots.length > 1 ? (
                  <Select
                    className="factory-loop-card__project-select"
                    aria-label="Delivery loop project"
                    value={activeLoopSnapshot.projectKey}
                    options={loopProjectOptions}
                    disabled={deliveryLoopBusy || goLivePreparing}
                    onChange={(nextProjectKey) => {
                      setGoLiveTargetProjectKey(undefined);
                      setGoLivePreviewSnapshot(undefined);
                      setSelectedLoopProjectKey(nextProjectKey);
                    }}
                  />
                ) : null}
                <div className="factory-loop-card__enroll">
                  <button
                    type="button"
                    className="factory-switch"
                    role="switch"
                    aria-checked={loopEnrolled}
                    aria-label="Enrolled"
                    disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                    onClick={handleToggleEnrolled}
                  />
                  <span>Enrolled</span>
                </div>
                {activeLoopProject?.tracked || loopEnrolled ? (
                  liveAvailable ? (
                    <div className="factory-view-switch factory-loop-card__mode" role="group" aria-label="Loop mode">
                      <button
                        type="button"
                        className="factory-view-switch__button"
                        aria-pressed={!loopLive}
                        disabled={deliveryLoopBusy || goLivePreparing || !onDeliveryLoopCommand}
                        onClick={() => handleSetMode("dry_run")}
                      >
                        Paused
                      </button>
                      <button
                        type="button"
                        className="factory-view-switch__button"
                        aria-pressed={loopLive}
                        disabled={deliveryLoopBusy || goLivePreparing || !onDeliveryLoopCommand}
                        onClick={() => void handleRequestGoLive()}
                      >
                        Live
                      </button>
                    </div>
                  ) : (
                    <span
                      className="factory-loop-card__mode-note"
                      title="Live dispatch isn't available on this host, so the loop plans without dispatching."
                    >
                      Paused
                    </span>
                  )
                ) : null}
                {!effectiveStageCaps ? (
                  <div className="factory-loop-card__wip">
                    <span className="factory-loop-card__wip-lbl">WIP cap</span>
                    <div className="factory-stepper" role="group" aria-label="WIP cap">
                      <button
                        type="button"
                        aria-label="Lower WIP cap"
                        disabled={deliveryLoopBusy || !onDeliveryLoopCommand || wipCap <= 1}
                        onClick={() => handleStepWip(-1)}
                      >
                        −
                      </button>
                      <span className="factory-num" aria-live="polite">{wipCap}</span>
                      <button
                        type="button"
                        aria-label="Raise WIP cap"
                        disabled={deliveryLoopBusy || !onDeliveryLoopCommand || wipCap >= 200}
                        onClick={() => handleStepWip(1)}
                      >
                        +
                      </button>
                    </div>
                  </div>
                ) : null}
                <span className="factory-loop-card__pipe-count factory-num">
                  {activeLoopSnapshot.lastTick?.wipOccupancy?.active.total ?? totalStageSlotsUsed} of {totalStageSlotsCap ?? wipCap} running
                  {" · "}{activeLoopSnapshot.readyFrontIds?.length
                    ?? activeLoopSnapshot.issues.filter((item) => item.state === "todo").length} ready
                </span>
              </div>

              {activeLoopSnapshot?.lastTick?.blockedBy
                && (loopLive || activeLoopSnapshot.issues.some((item) => item.state === "todo"))
                && !activeLoopSnapshot.lastTick.dispatchedIssueIds?.length ? (
                  <FactoryDispatchBlocker blocker={activeLoopSnapshot.lastTick.blockedBy} busy={deliveryLoopBusy}
                    onFix={(fix) => {
                      const projectKey = activeLoopSnapshot.projectKey;
                      if (fix === "go_live") void handleRequestGoLive();
                      else if (fix === "take_over") props.onTakeOverOwner?.();
                      else if (fix === "raise_cap") handleStepWip(1);
                      else if (fix === "add_work") {
                        setAddWorkRequest((current) => ({ projectKey, request: (current?.request ?? 0) + 1 }));
                      } else if (fix === "review_capacity") props.onOpenProjectPolicy?.(projectKey, "capacity");
                      else if (fix === "retry_sync") void onDeliveryLoopCommand?.({ action: "evaluate_tick", projectKey });
                      else if (fix === "configure_harness") props.onOpenProjectPolicy?.(projectKey, "backend");
                      else if (fix === "reconnect") props.onOpenProjectPolicy?.(projectKey);
                    }}
                  />
                ) : null}
              {effectiveStageCaps ? (
                <DeliveryLoopCapacityStrip
                  occupancy={stageOccupancy}
                  caps={effectiveStageCaps}
                  hostCount={onlineHostCount}
                  containedCount={onlineContainedCount}
                />
              ) : null}

              {dryRunPlan && loopEnrolled && !loopLive && Boolean(activeLoopSnapshot.lastTick) ? (
                <>
                  {activeLoopSnapshot.lastTick && activeLoopSnapshot.lastTick.controls.errors.length > 0 ? (
                    <p className="factory-loop-dry-run__warn" role="status">
                      {activeLoopSnapshot.lastTick.controls.errors[0]}
                    </p>
                  ) : null}
                  <FactoryDryRunPlan
                    plan={dryRunPlan}
                    authority={loopAuthoritySummary}
                    gates={loopLandingGates}
                    verifyPolicy={activeAutopilotSnapshot?.policy.verify}
                    verifyCommands={activeAutopilotSnapshot?.policy.verify.commands}
                    localBaseBranch={activeAutopilotSnapshot?.policy.source.ref}
                    variant="backlog"
                    live={loopLive}
                    busy={deliveryLoopBusy}
                    onOpenThread={onOpenThread}
                    onAdoptIssue={onDeliveryLoopCommand ? (issueId) => {
                      setAdoptTarget(activeAdoptionTargets?.get(issueId));
                    } : undefined}
                    canAdoptIssue={(issueId) => !deliveryLoopBusy && Boolean(activeAdoptionTargets?.has(issueId))}
                    onRerun={onDeliveryLoopCommand
                      ? () => void handleRunDryRun()
                      : undefined}
                    onGoLive={liveAvailable && onDeliveryLoopCommand
                      ? () => void handleRequestGoLive()
                      : undefined}
                    onPauseLoop={onDeliveryLoopCommand
                      ? () => handleSetMode("dry_run")
                      : undefined}
                  />
                </>
              ) : null}

              {(!loopLive || Boolean(activeLoopSnapshot.lastReclaim?.dryRun)) && reclaimEntries.length > 0 ? (
                <ReclaimDisclosure
                  entries={reclaimEntries}
                  expanded={reclaimExpanded}
                  onToggle={() => setReclaimExpanded((prev) => !prev)}
                />
              ) : null}

              {loopEnrolled ? (
                <>
                  {pipelineIssues.length > 0 ? (
                    <div className="factory-loop-pipe" role="list">
                      {pipelineIssues.map((issue) => {
                        const blockDisplay = issue.placementBlockedReason
                          ? formatPlacementBlockDisplay(issue.placementBlockedReason, issue.placementBlockedDetail)
                          : undefined;
                        const lease = issue.executionLease;
                        const hostKind: "local" | "peer" | "outpost" = (
                          lease?.isContainedOutpost || issue.liveTask?.isContainedOutpost
                        )
                          ? "outpost"
                          : (lease && localInstanceId && lease.hostInstanceId !== localInstanceId && lease.hostInstanceId !== "local")
                            ? "peer"
                            : "local";
                        const hostName = lease?.hostLabel ?? issue.liveTask?.hostLabel ?? lease?.hostInstanceId;
                        const leaseIndicator = lease
                          ? deriveIssueLeaseIndicator(lease, {
                            now: Date.now(),
                            dryRun: !loopLive,
                            wouldReclaim: wouldReclaimIssueIds.has(issue.id),
                          })
                          : undefined;
                        return (
                          <div
                            key={issue.id}
                            className="factory-loop-pipe__row"
                            role="listitem"
                            data-blocked={blockDisplay ? "true" : undefined}
                          >
                            <FactoryTrackerLink
                              url={issue.externalUrl ?? issue.redMain?.url}
                              label={issue.key}
                              trackerName={factoryIssueExternalTrackerName(issue)}
                              className="factory-mono factory-loop-pipe__id"
                            />
                            <span className="factory-loop-pipe__title">{issue.title}</span>
                            <span className="factory-loop-pipe__meta">
                              {issue.adoptedThread && issue.owningThreadId ? (
                                <button
                                  type="button"
                                  className="factory-link-btn"
                                  onClick={() => onOpenThread(issue.owningThreadId!)}
                                >
                                  <HandoffIcon size={12} /> Adopted · Open thread
                                </button>
                              ) : null}
                              {blockDisplay ? (
                                <>
                                  {isUntrustedExternalWorkItem(issue, activeLoopSnapshot.config)
                                    ? <PlacementBadge kind="external" />
                                    : null}
                                  <PlacementBadge kind="blocked" targetLabel={blockDisplay.targetLabel} />
                                </>
                              ) : (
                                <>
                                  <span>{formatPipelineStage(issue)}</span>
                                  {issue.pr ? (
                                    <>
                                      <span>·</span>
                                      {onJumpToPr ? (
                                        <button
                                          type="button"
                                          className="button button--ghost factory-btn--sm factory-mono"
                                          onClick={() => onJumpToPr(issue.pr!.number, activeLoopSnapshot.projectKey)}
                                        >
                                          #{issue.pr.number}
                                        </button>
                                      ) : (
                                        <span className="factory-mono">#{issue.pr.number}</span>
                                      )}
                                    </>
                                  ) : null}
                                  {hostName ? (
                                    <>
                                      <span>·</span>
                                      <span className="factory-loop-pipe__place">
                                        {lease || issue.liveTask?.isContainedOutpost ? (
                                          <HostPill label={hostName} kind={hostKind} />
                                        ) : (
                                          <span>{hostName}</span>
                                        )}
                                        {leaseIndicator ? <LeaseIndicator {...leaseIndicator} /> : null}
                                      </span>
                                    </>
                                  ) : null}
                                </>
                              )}
                            </span>
                            {blockDisplay ? (
                              <span className="factory-loop-pipe__reason">{blockDisplay.message}</span>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : loopLive ? (
                    <p className="factory-loop-card__empty">
                      Live · ready work from these sources starts in new worktrees, up to the WIP cap.
                    </p>
                  ) : null}

                  {!loopLive && (!dryRunPlan || !activeLoopSnapshot.lastTick) ? (
                    <div className="factory-loop-dry-run" data-testid="factory-backlog-dry-run-plan">
                      <div className="factory-loop-dry-run__head">
                        <div className="factory-loop-dry-run__title">
                          <strong>Dry-run plan</strong>
                          <span className="factory-loop-dry-run__meta">
                            {activeLoopSnapshot.lastTick
                              ? `Last tick ${formatDeliveryLoopClockTime(activeLoopSnapshot.lastTick.evaluatedAt)} · planned ${activeLoopSnapshot.lastTick.actions.length}, changed nothing`
                              : "Preview what Live will dispatch without changing external state"}
                          </span>
                        </div>
                        {onDeliveryLoopCommand ? (
                          <button
                            type="button"
                            className="button button--secondary factory-btn--sm"
                            data-testid="factory-backlog-run-dry-run"
                            disabled={deliveryLoopBusy}
                            onClick={() => void handleRunDryRun()}
                          >
                            {deliveryLoopBusy ? "Planning…" : "Run dry-run"}
                          </button>
                        ) : null}
                      </div>
                      <p className="factory-loop-card__empty">
                        Dry run · plans each tick from these sources and dispatches nothing. Click Run dry-run to preview.
                      </p>
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="factory-loop-card__empty">
                  Not enrolled. Turn on Enrolled to have the loop plan from these sources. It starts in dry run.
                </p>
              )}
            </section>
          ) : null}

        </div>
        {hasAside ? (
          <aside className="factory-backlog__aside" aria-label="Loop settings">
            {loopAuthoritySummary ? (
              <FactoryAuthoritySummary
                summary={loopAuthoritySummary}
                compact
                headingLevel={2}
                title="Who acts"
              />
            ) : null}
            {activeLoopSnapshot && loopEnrolled ? (
              <FactorySafeguardsSummary
                key={`safeguards:${activeLoopSnapshot.projectKey}`}
                snapshot={activeLoopSnapshot}
                wipCap={wipCap}
                busy={Boolean(deliveryLoopBusy)}
                onCommand={onDeliveryLoopCommand}
              />
            ) : null}
            {activeLoopSnapshot ? (
              <FactoryTrackersCard
                snapshot={activeLoopSnapshot}
                availability={trackerAvailability}
                selectedTrackers={selectedTrackers}
                watchedTrackers={watchedTrackers}
                disabled={Boolean(deliveryLoopBusy) || !onDeliveryLoopCommand}
                scopeLabels={trackerScopeLabels}
                syncLabels={trackerSyncLabels}
                redMainOn={redMainOn}
                onToggleTracker={handleToggleTracker}
                onToggleRedMain={handleToggleRedMain}
                onConnectTracker={onConnectTracker}
                linearDetail={showLinearScope ? (
                  <FactoryLinearScopeFields
                    key={activeLoopSnapshot.projectKey}
                    selection={scopeDraft.selection}
                    awaitingProject={scopeDraft.awaitingProject}
                    onTeamChange={scopeDraft.changeTeam}
                    options={linearOptions}
                    disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                    teamTriggerRef={(element) => { linearTeamTriggerRef.current = element; }}
                    projectTriggerRef={linearProjectTriggerRef}
                    projectWarningId={wholeTeamWarning ? linearScopeWarningId : undefined}
                    repositoryName={linearScopeRepo}
                    onChange={scopeDraft.save}
                  />
                ) : undefined}
                atlassianDetail={(
                  <FactoryAtlassianScopeFields
                    key={activeLoopSnapshot.projectKey}
                    selection={atlassianScope}
                    options={atlassianOptions}
                    disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                    onChange={saveAtlassianScope}
                  />
                )}
                footer={sourceProvenance || (wholeTeamWarning && linearScope.linearTeamKey) ? (
                  <>
                    {wholeTeamWarning && linearScope.linearTeamKey ? (
                      <div className="factory-loop-card__scope-note">
                        <FactoryLinearScopeWarning teamKey={linearScope.linearTeamKey} id={linearScopeWarningId} />
                        {suggestedLinearProject ? (
                          <button type="button" className="button button--secondary factory-btn--sm"
                            disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                            onClick={() => saveLinearScope({ ...linearScope, linearProjectId: suggestedLinearProject.id })}>
                            Use {suggestedLinearProject.name}
                          </button>
                        ) : null}
                        <button type="button" className="button button--ghost factory-btn--sm"
                          onClick={() => {
                            linearProjectTriggerRef.current?.focus();
                            linearProjectTriggerRef.current?.click();
                          }}>
                          Choose project
                        </button>
                      </div>
                    ) : null}
                    {sourceProvenance ? (
                      <span className="factory-loop-card__provenance-group">
                        <span className="factory-loop-card__provenance" title={sourceProvenance.title}>
                          {sourceProvenance.label}
                        </span>
                        {activeLoopSnapshot.configSources?.overridesRepo ? (
                          <button
                            type="button"
                            className="button button--ghost factory-btn--sm"
                            disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                            title="Clear the choices saved to this profile and use .pwragent/FACTORY.md."
                            onClick={handleResetToRepoDefaults}
                          >
                            Reset to repo defaults
                          </button>
                        ) : null}
                        {activeLoopSnapshot.configSources?.linearScopeOverridesPolicy ? (
                          <button type="button" className="button button--ghost factory-btn--sm"
                            disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                            onClick={() => void onDeliveryLoopCommand?.({
                              action: "set_linear_scope", projectKey: activeLoopSnapshot.projectKey, usePolicyDefaults: true,
                            })}>
                            Reset Linear scope
                          </button>
                        ) : null}
                        {trackerAvailability?.atlassian && activeLoopSnapshot.configSources?.atlassianScopeOverridesPolicy ? (
                          <button type="button" className="button button--ghost factory-btn--sm"
                            disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                            onClick={() => void onDeliveryLoopCommand?.({
                              action: "set_atlassian_scope", projectKey: activeLoopSnapshot.projectKey, usePolicyDefaults: true,
                            })}>
                            Reset Jira scope
                          </button>
                        ) : null}
                      </span>
                    ) : null}
                  </>
                ) : undefined}
              />
            ) : null}
          </aside>
        ) : null}
      </div>

      {fullAccessGate.fullAccessRiskDialog}
      {goLiveTargetProjectKey && goLiveTargetPlan && goLiveTargetSnapshot?.lastTick ? (
        <FactoryGoLiveConfirm
          plan={goLiveTargetPlan}
          projectKey={goLiveTargetProjectKey}
          projectLabel={goLiveTargetProject?.label ?? projectLabelByKey.get(goLiveTargetProjectKey) ?? goLiveTargetProjectKey}
          gates={goLiveTargetGates}
          ownerLabel={resolveProjectOwnerHost(goLiveTargetProjectKey).label}
          busy={Boolean(deliveryLoopBusy || goLiveSubmitting)}
          onClose={() => {
            if (!goLiveSubmitting) {
              setGoLiveTargetProjectKey(undefined);
              setGoLivePreviewSnapshot(undefined);
            }
          }}
          onConfirm={(dispatchedRows, target) => {
            if (goLiveSubmitting) return;
            if (
              target.projectKey !== goLiveTargetProjectKey
              || target.planProjectKey !== goLiveTargetProjectKey
              || goLiveTargetPlan.projectKey !== goLiveTargetProjectKey
            ) {
              setActionError("Dry-run preview does not match the selected repository. Re-run dry-run before going live.");
              setGoLiveTargetProjectKey(undefined);
              setGoLivePreviewSnapshot(undefined);
              return;
            }
            const targetProjectKey = goLiveTargetProjectKey;
            const targetProjectLabel = goLiveTargetProject?.label ?? projectLabelByKey.get(targetProjectKey) ?? targetProjectKey;
            const targetEnrolled = Boolean(goLiveTargetSnapshot.config.enrolled);
            setGoLiveSubmitting(true);
            setActionError("");
            void (async () => {
              try {
                if (onGoLive) {
                  const res = await onGoLive({
                    projectKey: targetProjectKey,
                    projectLabel: targetProjectLabel,
                    planProjectKey: goLiveTargetPlan.projectKey,
                    dispatchedRows,
                    linearTeamKey: goLiveTargetTeamKey,
                  });
                  setGoLiveTargetProjectKey(undefined);
                  setGoLivePreviewSnapshot(undefined);
                  if (!res.ok) {
                    setActionError(res.error || "Could not switch delivery loop to Live.");
                  }
                  return;
                }
                if (!onDeliveryLoopCommand) {
                  setGoLiveTargetProjectKey(undefined);
                  setGoLivePreviewSnapshot(undefined);
                  return;
                }
                if (!targetEnrolled) {
                  const enrollOutcome = await onDeliveryLoopCommand({
                    action: "enroll",
                    projectKey: targetProjectKey,
                    ...(goLiveTargetTeamKey ? { linearTeamKey: goLiveTargetTeamKey } : {}),
                  });
                  const enrollFailed = enrollOutcome === false
                    || (typeof enrollOutcome === "object" && enrollOutcome !== null && "ok" in enrollOutcome && !enrollOutcome.ok);
                  if (enrollFailed) {
                    const errText = typeof enrollOutcome === "object" && enrollOutcome !== null && "error" in enrollOutcome && typeof enrollOutcome.error === "string"
                      ? enrollOutcome.error
                      : "Could not enroll the delivery loop.";
                    setActionError(errText);
                    setGoLiveTargetProjectKey(undefined);
                    setGoLivePreviewSnapshot(undefined);
                    return;
                  }
                }
                const liveOutcome = await onDeliveryLoopCommand({
                  action: "set_mode",
                  projectKey: targetProjectKey,
                  mode: "live",
                });
                const liveFailed = liveOutcome === false
                  || (typeof liveOutcome === "object" && liveOutcome !== null && "ok" in liveOutcome && !liveOutcome.ok);
                if (liveFailed) {
                  const errText = typeof liveOutcome === "object" && liveOutcome !== null && "error" in liveOutcome && typeof liveOutcome.error === "string"
                    ? liveOutcome.error
                    : "Could not switch delivery loop to Live.";
                  setActionError(errText);
                }
                setGoLiveTargetProjectKey(undefined);
                setGoLivePreviewSnapshot(undefined);
              } catch (cause) {
                setActionError(cause instanceof Error ? cause.message : "Could not switch delivery loop to Live.");
                setGoLiveTargetProjectKey(undefined);
                setGoLivePreviewSnapshot(undefined);
              } finally {
                setGoLiveSubmitting(false);
              }
            })();
          }}
        />
      ) : null}
    </div>
  );
}
