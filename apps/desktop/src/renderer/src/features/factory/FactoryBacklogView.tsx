import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  mapDeliveryStateToColumn,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopConfigSource,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopWipStage,
  type FactoryItemPlacementOverride,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import {
  deriveFactoryAuthoritySummary,
  deriveFactoryDryRunPlan,
  deriveFactoryLandingGates,
  type FactoryDryRunPlanRow,
  type FactoryHostRef,
  type FactoryItemAttempt,
  type FactoryReadSourceStatus,
} from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryAuthoritySummary } from "./FactoryAuthoritySummary";
import { FactoryDryRunPlan, FactoryGoLiveConfirm, FactoryPlanChip } from "./FactoryDryRunPlan";
import {
  CheckIcon,
  GitHubIcon,
  HandoffIcon,
  LightningIcon,
  MoreHorizontalIcon,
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

const EMPTY_BACKLOG_STALENESS_MAP: ReadonlyMap<string, ThreadTodoStalenessThreadContext> = new Map();
import type { FactoryDeliveryLoopCommandOutcome } from "./FactoryDeliveryLoopPanel";
import {
  BacklogBlockedReason,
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
} from "./FactoryPlacementControls";
import { FactoryRepoPill } from "./FactoryQueueView";
import {
  buildBacklogStartRequest,
  formatBacklogContinueAfterStatus,
  todoOwnerKey,
  type BacklogStartHostOption,
} from "./factory-federation-todos";
import { formatFactoryError, threadTodoUrl } from "./prepare-for-merge";

type BacklogSourceFilter = "all" | "todo" | "linear" | "github";

export interface UnifiedBacklogRow {
  id: string;
  origin: "todo" | "linear" | "github";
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
              Open in {row.origin === "linear" ? "Linear" : "GitHub"}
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
  deliveryLoopBusy?: boolean;
  deliveryLoopProject?: FactoryProjectOption;
  linearTeamKey?: string;
  availableLinearTeams?: readonly { key: string; label: string }[];
  onChangeLinearTeam?: (teamKey: string) => void;
  onJumpToPr?: (prNumber: number) => void;
  onDeliveryLoopCommand?: (
    command: FactoryDeliveryLoopCommand,
  ) => Promise<FactoryDeliveryLoopCommandOutcome | boolean | void>;
  desktopApi?: DesktopApi;
  onPromoteToBrief?: (card: ThreadTodo) => void;
  onOpenThread: (reference: string) => void;
  onTodosRefresh?: () => void;
  /** Optional loaded thread staleness context map (zero I/O, zero SQLite writes). */
  threadStalenessByKey?: ReadonlyMap<string, ThreadTodoStalenessThreadContext>;
  /** Optional policy, federation, attempt, and read-health context for Who acts + Dry-run plan. */
  autopilotSnapshot?: FactoryAutopilotProjectSnapshot;
  federationPolicySummary?: FactoryFederationRepositoryPolicySummary;
  attemptsByItem?: Readonly<Record<string, readonly FactoryItemAttempt[] | undefined>>;
  readHealthBySource?: Readonly<Record<string, FactoryReadSourceStatus | undefined>>;
  onGoLive?: (params: {
    dispatchedRows: readonly FactoryDryRunPlanRow[];
    linearTeamKey?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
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

function resolveTrackerAvailability(
  snapshot: FactoryDeliveryLoopSnapshot,
): Record<FactoryTrackerKind, boolean> {
  const available = snapshot.availableTrackers;
  return {
    local: available?.local ?? true,
    github: available?.github ?? snapshot.githubConnected ?? false,
    linear: available?.linear ?? snapshot.linearConnected,
  };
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
  if (sources.trackers === "default" && sources.redMain === "default") return undefined;
  const label = sources.trackers === "profile" || sources.redMain === "profile"
    ? "Saved to this profile"
    : "From .pwragent/FACTORY.md";
  return {
    label,
    title: `Sources: ${describeConfigSource(sources.trackers)} · Red main: ${describeConfigSource(sources.redMain)}. Choices saved to this profile override the repository file.`,
  };
}

const TRACKER_FILTER_LABELS: Record<"linear" | "github", string> = {
  linear: "Linear",
  github: "GitHub Issues",
};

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

function isIssueInDeliveryPipeline(issue: FactoryDeliveryLoopIssueInput): boolean {
  if (issue.state === "done" || issue.state === "canceled" || issue.state === "duplicate") return false;
  if (issue.liveTask?.status === "running") return true;
  const col = mapDeliveryStateToColumn(issue.state);
  return col === "in_progress" || col === "in_review";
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
    deliveryLoopBusy,
    deliveryLoopProject,
    linearTeamKey,
    availableLinearTeams,
    onChangeLinearTeam,
    onJumpToPr,
    onDeliveryLoopCommand,
    desktopApi,
    onPromoteToBrief,
    onOpenThread,
    onTodosRefresh,
    threadStalenessByKey,
    autopilotSnapshot,
    federationPolicySummary,
    attemptsByItem,
    readHealthBySource,
    onGoLive,
  } = props;

  const [filter, setFilter] = useState<BacklogSourceFilter>("all");
  const [dispatchedIds, setDispatchedIds] = useState<Record<string, boolean>>({});
  const [doneIds, setDoneIds] = useState<Record<string, boolean>>({});
  const [selectedHostByTodoId, setSelectedHostByTodoId] = useState<Record<string, string>>({});
  const [reclaimExpanded, setReclaimExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string>();
  const [actionError, setActionError] = useState("");
  const [goLiveSubmitting, setGoLiveSubmitting] = useState(false);
  const [staleBusy, setStaleBusy] = useState(false);
  const [staleError, setStaleError] = useState<string>();
  const { keepActiveIds, markKeepActive } = useStaleTodoKeepActiveIds();
  const fullAccessGate = useThreadTodoFullAccessGate({ desktopApi });

  const projectLabelByKey = useMemo(
    () => new Map(projects.map((p) => [p.key, p.label])),
    [projects],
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

  const loopEnrolled = Boolean(deliveryLoopSnapshot?.config.enrolled);
  const wipCap = Math.max(1, Math.min(9, deliveryLoopSnapshot?.config.caps.perTick.implement ?? 2));
  const activeTeamKey = (linearTeamKey ?? deliveryLoopSnapshot?.config.linearTeamKey ?? "").trim();
  const [teamInput, setTeamInput] = useState(activeTeamKey);
  useEffect(() => {
    setTeamInput(activeTeamKey);
  }, [activeTeamKey, deliveryLoopSnapshot?.projectKey]);

  const linearTeamOptions = useMemo(() => {
    if (!availableLinearTeams || availableLinearTeams.length === 0) return [];
    const base = [...availableLinearTeams];
    if (activeTeamKey && !base.some((team) => team.key === activeTeamKey)) {
      base.unshift({ key: activeTeamKey, label: `Linear · ${activeTeamKey}` });
    }
    return base.map((team) => ({ value: team.key, label: team.label }));
  }, [activeTeamKey, availableLinearTeams]);

  const pipelineIssues = useMemo(
    () => (deliveryLoopSnapshot && loopEnrolled
      ? deliveryLoopSnapshot.issues.filter(isIssueInDeliveryPipeline)
      : []),
    [deliveryLoopSnapshot, loopEnrolled],
  );
  const pipelineIssueIds = useMemo(
    () => new Set(pipelineIssues.map((issue) => issue.id)),
    [pipelineIssues],
  );
  const wipFull = loopEnrolled && pipelineIssues.length >= wipCap;
  const loopLive = loopEnrolled && deliveryLoopSnapshot?.config.mode === "live";
  const liveAvailable = Boolean(deliveryLoopSnapshot?.liveExecutionAvailable);
  const [goLiveDialogOpen, setGoLiveDialogOpen] = useState(false);

  const localHostRef = useMemo<FactoryHostRef>(() => ({
    hostId: localInstanceId || "local",
    label: localMachineLabel || "This Mac",
    local: true,
    online: true,
  }), [localInstanceId, localMachineLabel]);

  const dryRunPlan = useMemo(() => {
    if (!deliveryLoopSnapshot) return undefined;
    return deriveFactoryDryRunPlan({
      projectKey: deliveryLoopSnapshot.projectKey,
      snapshot: deliveryLoopSnapshot,
      ownerLabel: localHostRef.label,
      wipCap,
      attemptsByItemKey: attemptsByItem,
      readHealthBySource,
      now: deliveryLoopSnapshot.lastTick?.evaluatedAt ?? Date.now(),
    });
  }, [attemptsByItem, deliveryLoopSnapshot, localHostRef.label, readHealthBySource, wipCap]);

  const planRowByKey = useMemo(() => {
    const map = new Map<string, FactoryDryRunPlanRow>();
    for (const r of dryRunPlan?.rows ?? []) map.set(r.key, r);
    return map;
  }, [dryRunPlan]);

  const loopAuthoritySummary = useMemo(() => {
    if (!deliveryLoopSnapshot) return undefined;
    const summary = deriveFactoryAuthoritySummary({
      projectKey: deliveryLoopSnapshot.projectKey,
      localHost: localHostRef,
      autopilotMode: autopilotSnapshot?.policy.autopilot.mode ?? "off",
      deliveryLoop: {
        enrolled: loopEnrolled,
        live: loopLive,
        wipCap,
        lastEvaluatedAt: deliveryLoopSnapshot.lastTick?.evaluatedAt,
      },
      federationPolicy: federationPolicySummary,
      now: Date.now(),
    });
    // Compact Backlog view shows Autopilot, Delivery loop, and Landing ("Who acts").
    return {
      ...summary,
      rows: summary.rows.filter((r) => r.id === "mode" || r.id === "loop" || r.id === "land" || r.id === "owner"),
    };
  }, [autopilotSnapshot?.policy.autopilot.mode, deliveryLoopSnapshot, federationPolicySummary, localHostRef, loopEnrolled, loopLive, wipCap]);

  const loopLandingGates = useMemo(() => {
    if (!deliveryLoopSnapshot) return undefined;
    const assignment = federationPolicySummary?.assignment;
    const refEnabled = Boolean(assignment && assignment.mode !== "disabled" && federationPolicySummary?.authority.role !== "disabled");
    const refHost = federationPolicySummary?.hosts.find(
      (h) => h.instanceId === (assignment?.hostInstanceId ?? federationPolicySummary.authority.activeHostInstanceId),
    );
    const isRepo = Boolean(autopilotSnapshot?.repoPolicyFound || autopilotSnapshot?.policy.source.found);
    return deriveFactoryLandingGates({
      requiredCheckCount: deliveryLoopSnapshot.config.requiredChecks.length || undefined,
      managedReviewEnabled: (autopilotSnapshot?.policy.review.maxRounds ?? 3) > 0,
      requiredHumanApprovals: autopilotSnapshot?.policy.riskRouting?.allowGithubApprovedReady !== false ? 1 : 0,
      policySource: isRepo ? "factory-md" : "defaults",
      refinery: {
        enabled: refEnabled,
        hostLabel: refHost?.instanceLabel ?? assignment?.hostLabel,
        online: refHost ? (refHost.isLocal || refHost.status === "connected") : true,
      },
    });
  }, [autopilotSnapshot, deliveryLoopSnapshot, federationPolicySummary]);
  const trackerAvailability = useMemo(
    () => (deliveryLoopSnapshot ? resolveTrackerAvailability(deliveryLoopSnapshot) : undefined),
    [deliveryLoopSnapshot],
  );
  const selectedTrackers = useMemo<readonly FactoryTrackerKind[]>(
    () => deliveryLoopSnapshot?.config.enabledTrackers ?? FACTORY_TRACKER_KINDS,
    [deliveryLoopSnapshot],
  );
  const watchedTrackers = useMemo(
    () => FACTORY_TRACKER_KINDS.filter((kind) => trackerAvailability?.[kind] && selectedTrackers.includes(kind)),
    [selectedTrackers, trackerAvailability],
  );
  const redMainOn = Boolean(deliveryLoopSnapshot?.config.redMainEnabled);
  const sourceProvenance = deliveryLoopSnapshot ? formatSourceProvenance(deliveryLoopSnapshot) : undefined;
  const placementUiHosts = useMemo(
    () => toPlacementHostUiOptions(deliveryLoopSnapshot?.placementHosts),
    [deliveryLoopSnapshot?.placementHosts],
  );
  const onlineHostCount = useMemo(
    () => placementUiHosts.filter((host) => host.state !== "offline").length,
    [placementUiHosts],
  );
  const onlineContainedCount = useMemo(
    () => placementUiHosts.filter((host) => host.kind === "outpost" && host.state !== "offline").length,
    [placementUiHosts],
  );
  const effectiveStageCaps = deliveryLoopSnapshot?.config.caps.stageWip
    ?? deliveryLoopSnapshot?.lastTick?.wipOccupancy?.caps;
  const stageOccupancy = useMemo<Record<FactoryDeliveryLoopWipStage, number>>(() => {
    if (deliveryLoopSnapshot?.lastTick?.wipOccupancy?.active) {
      const a = deliveryLoopSnapshot.lastTick.wipOccupancy.active;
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
  }, [deliveryLoopSnapshot?.lastTick?.wipOccupancy?.active, pipelineIssues]);
  const totalStageSlotsUsed = stageOccupancy.implement + stageOccupancy.fix + stageOccupancy.review + stageOccupancy.preflight;
  const totalStageSlotsCap = effectiveStageCaps
    ? (effectiveStageCaps.maxTotalConcurrent
      ?? (effectiveStageCaps.implement
        + effectiveStageCaps.fix
        + effectiveStageCaps.review
        + effectiveStageCaps.preflight))
    : undefined;
  const reclaimEntries = useMemo(
    () => deliveryLoopSnapshot?.lastReclaim?.entries ?? deliveryLoopSnapshot?.lastTick?.reclaimedLeases ?? [],
    [deliveryLoopSnapshot?.lastReclaim?.entries, deliveryLoopSnapshot?.lastTick?.reclaimedLeases],
  );
  const wouldReclaimIssueIds = useMemo(
    () => new Set(
      reclaimEntries
        .filter((entry) => entry.disposition === "would_reclaim")
        .map((entry) => entry.issueId),
    ),
    [reclaimEntries],
  );
  const projectPlacementTarget = deliveryLoopSnapshot?.config.placement?.executionTarget ?? "any";

  const handleSetItemPlacement = (issueId: string, override: FactoryItemPlacementOverride | null) => {
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy) return;
    void onDeliveryLoopCommand({
      action: "set_item_placement",
      projectKey: deliveryLoopSnapshot.projectKey,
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

    if (deliveryLoopSnapshot) {
      const loopProjectLabel = projectLabelByKey.get(deliveryLoopSnapshot.projectKey);
      const loopInScope = selectedProjectKeys
        ? selectedProjectKeys.has(deliveryLoopSnapshot.projectKey)
        : (scope === "all" || scope === deliveryLoopSnapshot.projectKey);
      if (loopInScope) {
        const renderedOrDoneTodoIds = new Set<string>([
          ...backlogTodos.map((card) => card.id),
          ...Object.keys(doneIds).filter((id) => doneIds[id]),
        ]);
        const issueStateById = new Map<string, FactoryDeliveryLoopIssueInput["state"]>();
        const issueStateByKey = new Map<string, FactoryDeliveryLoopIssueInput["state"]>();
        for (const candidate of deliveryLoopSnapshot.issues) {
          issueStateById.set(candidate.id, candidate.state);
          issueStateByKey.set(candidate.key, candidate.state);
        }
        for (const issue of deliveryLoopSnapshot.issues) {
          if (issue.state === "done" || issue.state === "canceled" || issue.state === "duplicate") continue;
          if (pipelineIssueIds.has(issue.id)) continue;
          if (issue.source === "local_todo" && issue.sourceTodoId && renderedOrDoneTodoIds.has(issue.sourceTodoId)) {
            continue;
          }
          const isLocal = issue.source === "local_todo" || issue.source === "local_brief";
          const isGithub = !isLocal && (issue.source === "github" || /^#\d+$/.test(issue.key) || issue.kind === "red_main");
          const origin: "todo" | "linear" | "github" = isLocal ? "todo" : isGithub ? "github" : "linear";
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
              ? (issue.kind === "red_main"
                ? `GitHub CI · ${issue.redMain?.workflowName ?? issue.key}`
                : `Issue ${issue.key}`)
              : `Linear ${issue.key}`;
          const externalUrl = issue.externalUrl ?? issue.redMain?.url;
          list.push({
            id: `loop:${issue.id}`,
            origin,
            originLabel,
            projectKey: deliveryLoopSnapshot.projectKey,
            projectLabel: loopProjectLabel,
            title: issue.title,
            ageMs: issue.updatedAt,
            ready,
            dependencyLabel,
            stopLine,
            issue,
            ...(externalUrl ? { externalUrl } : {}),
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
    deliveryLoopSnapshot,
    disconnectedInstanceIds,
    doneIds,
    localMachineLabel,
    peerLabels,
    pipelineIssueIds,
    projectLabelByKey,
    scope,
    selectedProjectKeys,
    stalenessPartition.active,
  ]);

  const visibleRows = useMemo(
    () => rows.filter((row) => filter === "all" || row.origin === filter),
    [filter, rows],
  );

  async function dispatchTodo(card: ThreadTodo) {
    if (!desktopApi?.runThreadTodoAction || busyId) return;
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
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || !row.issue) return;
    setBusyId(row.id);
    setActionError("");
    try {
      const outcome = await onDeliveryLoopCommand({
        action: "evaluate_tick",
        projectKey: deliveryLoopSnapshot.projectKey,
        issues: [row.issue],
      });
      if (outcome === false) {
        setActionError(`Could not dispatch ${row.issue.key}.`);
        return;
      }
      if (outcome && typeof outcome === "object") {
        if (!outcome.ok) {
          setActionError(outcome.error || `Could not dispatch ${row.issue.key}.`);
          return;
        }
        const snap = outcome.snapshot;
        const updatedIssue = snap.issues.find((entry) => entry.id === row.issue!.id);
        const plannedAction = snap.lastTick?.actions.find((entry) => entry.issueId === row.issue!.id);
        const actuallyDispatched = !snap.lastTick?.dryRun && Boolean(
          updatedIssue?.liveTask?.status === "running"
          || updatedIssue?.state === "in_progress"
          || plannedAction?.action.startsWith("dispatch_"),
        );
        if (!actuallyDispatched) {
          if (snap.lastTick?.dryRun || snap.config.mode === "dry_run") {
            setActionError(`${row.issue.key} wasn't dispatched because the Delivery loop is in dry run. Switch the loop to Live above.`);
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
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy) return;
    if (!loopEnrolled) {
      const candidateTeam = watchedTrackers.includes("linear")
        ? (linearTeamOptions.length > 0 ? activeTeamKey : teamInput).trim().toUpperCase()
        : "";
      const existingTeam = (deliveryLoopSnapshot.config.linearTeamKey ?? "").trim().toUpperCase();
      const explicitTeam = candidateTeam && candidateTeam !== existingTeam ? candidateTeam : "";
      void onDeliveryLoopCommand({
        action: "enroll",
        projectKey: deliveryLoopSnapshot.projectKey,
        ...(explicitTeam ? { linearTeamKey: explicitTeam } : {}),
      });
    } else {
      void onDeliveryLoopCommand({
        action: "set_enrolled",
        projectKey: deliveryLoopSnapshot.projectKey,
        enrolled: false,
      });
    }
  };

  const handleStepWip = (delta: -1 | 1) => {
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy) return;
    const nextWip = Math.max(1, Math.min(9, wipCap + delta));
    if (nextWip === wipCap) return;
    void onDeliveryLoopCommand({
      action: "update_caps",
      projectKey: deliveryLoopSnapshot.projectKey,
      caps: { perTick: { implement: nextWip } },
    });
  };

  const handleSetMode = (mode: "dry_run" | "live") => {
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy) return;
    if (deliveryLoopSnapshot.config.mode === mode) return;
    void onDeliveryLoopCommand({ action: "set_mode", projectKey: deliveryLoopSnapshot.projectKey, mode });
  };

  const handleToggleTracker = (kind: FactoryTrackerKind) => {
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy) return;
    const next = selectedTrackers.includes(kind)
      ? selectedTrackers.filter((entry) => entry !== kind)
      : [...selectedTrackers, kind];
    void onDeliveryLoopCommand({
      action: "set_trackers",
      projectKey: deliveryLoopSnapshot.projectKey,
      enabledTrackers: FACTORY_TRACKER_KINDS.filter((entry) => next.includes(entry)),
    });
  };

  const handleToggleRedMain = () => {
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy) return;
    void onDeliveryLoopCommand({
      action: "set_trackers",
      projectKey: deliveryLoopSnapshot.projectKey,
      redMainEnabled: !redMainOn,
    });
  };

  const handleResetToRepoDefaults = () => {
    const overridesRepo = deliveryLoopSnapshot?.configSources?.overridesRepo;
    if (!onDeliveryLoopCommand || !deliveryLoopSnapshot || deliveryLoopBusy || !overridesRepo) return;
    void onDeliveryLoopCommand({
      action: "set_trackers",
      projectKey: deliveryLoopSnapshot.projectKey,
      ...(overridesRepo.trackers ? { enabledTrackers: null } : {}),
      ...(overridesRepo.redMain ? { redMainEnabled: null } : {}),
    });
  };

  const handleTeamChange = (nextTeamRaw: string) => {
    const nextTeam = nextTeamRaw.trim().toUpperCase();
    if (!nextTeam || nextTeam === activeTeamKey) return;
    onChangeLinearTeam?.(nextTeam);
    if (onDeliveryLoopCommand && deliveryLoopSnapshot) {
      // set_linear_team keeps the loop's mode; enroll would drop a Live loop to dry run.
      void onDeliveryLoopCommand(
        loopEnrolled
          ? { action: "set_linear_team", projectKey: deliveryLoopSnapshot.projectKey, linearTeamKey: nextTeam }
          : { action: "snapshot", projectKey: deliveryLoopSnapshot.projectKey, linearTeamKey: nextTeam },
      );
    }
  };

  return (
    <div className="factory-backlog factory-backlog--v31" data-testid="factory-backlog">
      {loopAuthoritySummary ? (
        <FactoryAuthoritySummary
          summary={loopAuthoritySummary}
          compact
          headingLevel={2}
          title="Who acts"
        />
      ) : null}
      {deliveryLoopSnapshot ? (
        <section className="factory-loop-card" aria-label="Delivery loop" data-testid="factory-delivery-loop">
          <div className="factory-loop-card__head">
            <h2>
              Delivery loop
              {deliveryLoopProject ? <span className="factory-loop-card__proj"> · {deliveryLoopProject.label}</span> : null}
            </h2>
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
            {loopEnrolled ? (
              liveAvailable ? (
                <div className="factory-view-switch factory-loop-card__mode" role="group" aria-label="Loop mode">
                  <button
                    type="button"
                    className="factory-view-switch__button"
                    aria-pressed={!loopLive}
                    disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                    onClick={() => handleSetMode("dry_run")}
                  >
                    Dry run
                  </button>
                  <button
                    type="button"
                    className="factory-view-switch__button"
                    aria-pressed={loopLive}
                    disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                    onClick={() => handleSetMode("live")}
                  >
                    Live
                  </button>
                </div>
              ) : (
                <span
                  className="factory-loop-card__mode-note"
                  title="Live dispatch isn't available on this host, so the loop plans without dispatching."
                >
                  Dry run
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
                    disabled={deliveryLoopBusy || !onDeliveryLoopCommand || wipCap >= 9}
                    onClick={() => handleStepWip(1)}
                  >
                    +
                  </button>
                </div>
              </div>
            ) : null}
            <span className="factory-loop-card__pipe-count factory-num">
              {totalStageSlotsCap !== undefined
                ? `${totalStageSlotsUsed} of ${totalStageSlotsCap} slots in use`
                : `${pipelineIssues.length} of ${wipCap} in pipeline`}
            </span>
          </div>

          {effectiveStageCaps ? (
            <DeliveryLoopCapacityStrip
              occupancy={stageOccupancy}
              caps={effectiveStageCaps}
              hostCount={onlineHostCount}
              containedCount={onlineContainedCount}
            />
          ) : null}

          {dryRunPlan && loopEnrolled && !loopLive && Boolean(deliveryLoopSnapshot.lastTick) ? (
            <FactoryDryRunPlan
              plan={dryRunPlan}
              gates={loopLandingGates}
              variant="backlog"
              live={loopLive}
              busy={deliveryLoopBusy}
              onRerun={onDeliveryLoopCommand && deliveryLoopSnapshot
                ? () => {
                  void onDeliveryLoopCommand({
                    action: "evaluate_tick",
                    projectKey: deliveryLoopSnapshot.projectKey,
                    ...(activeTeamKey ? { linearTeamKey: activeTeamKey } : {}),
                  });
                }
                : undefined}
              onGoLive={liveAvailable && onDeliveryLoopCommand
                ? () => setGoLiveDialogOpen(true)
                : undefined}
              onPauseLoop={onDeliveryLoopCommand
                ? () => handleSetMode("dry_run")
                : undefined}
            />
          ) : null}

          <div className="factory-loop-card__sources">
            <span className="factory-loop-card__sources-lbl" id="factory-loop-sources-label">Watching</span>
            <div className="factory-loop-card__source-list" role="group" aria-labelledby="factory-loop-sources-label">
              {FACTORY_TRACKER_KINDS.filter((kind) => trackerAvailability?.[kind]).map((kind) => {
                const on = watchedTrackers.includes(kind);
                const lastWatched = on && watchedTrackers.length === 1;
                return (
                  <span key={kind} className="factory-loop-card__source">
                    <button
                      type="button"
                      className="factory-filter"
                      aria-pressed={on}
                      disabled={deliveryLoopBusy || !onDeliveryLoopCommand || lastWatched}
                      title={lastWatched ? "The loop needs at least one source." : undefined}
                      onClick={() => handleToggleTracker(kind)}
                    >
                      {kind === "local" ? (
                        <TodoIcon size={12} />
                      ) : kind === "linear" ? (
                        <LightningIcon size={12} />
                      ) : (
                        <GitHubIcon size={12} />
                      )}
                      {kind === "local" ? "To-dos" : kind === "linear" ? "Linear" : "GitHub Issues"}
                    </button>
                    {kind === "github" && on ? (
                      <button
                        type="button"
                        className="factory-filter"
                        aria-pressed={redMainOn}
                        disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                        title="Failed GitHub Actions runs on the default branch become fix work."
                        onClick={handleToggleRedMain}
                      >
                        Red main CI
                      </button>
                    ) : null}
                    {kind === "linear" && on ? (
                      linearTeamOptions.length > 0 ? (
                        <Select
                          className="factory-loop-card__team"
                          aria-label="Linear team"
                          value={activeTeamKey}
                          options={linearTeamOptions}
                          disabled={deliveryLoopBusy}
                          onChange={handleTeamChange}
                        />
                      ) : (
                        <input
                          type="text"
                          className="factory-loop-card__team-input factory-mono"
                          aria-label="Linear team"
                          placeholder="Team key"
                          value={teamInput}
                          disabled={deliveryLoopBusy}
                          onChange={(event) => setTeamInput(event.target.value)}
                          onBlur={() => handleTeamChange(teamInput)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              handleTeamChange(teamInput);
                            }
                          }}
                        />
                      )
                    ) : null}
                  </span>
                );
              })}
            </div>
            {sourceProvenance ? (
              <span className="factory-loop-card__provenance-group">
                <span className="factory-loop-card__provenance" title={sourceProvenance.title}>
                  {sourceProvenance.label}
                </span>
                {deliveryLoopSnapshot.configSources?.overridesRepo ? (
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
              </span>
            ) : null}
          </div>

          {(!loopLive || Boolean(deliveryLoopSnapshot.lastReclaim?.dryRun)) && reclaimEntries.length > 0 ? (
            <ReclaimDisclosure
              entries={reclaimEntries}
              expanded={reclaimExpanded}
              onToggle={() => setReclaimExpanded((prev) => !prev)}
            />
          ) : null}

          {loopEnrolled ? (
            pipelineIssues.length > 0 ? (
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
                      <span className="factory-mono factory-loop-pipe__id">{issue.key}</span>
                      <span className="factory-loop-pipe__title">{issue.title}</span>
                      <span className="factory-loop-pipe__meta">
                        {blockDisplay ? (
                          <>
                            {issue.isExternalContributor || issue.pr?.isCrossRepository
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
                                    onClick={() => onJumpToPr(issue.pr!.number)}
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
            ) : (
              <p className="factory-loop-card__empty">
                {loopLive
                  ? "Live · ready work from these sources starts in new worktrees, up to the WIP cap."
                  : "Dry run · the loop plans each tick from these sources and dispatches nothing."}
              </p>
            )
          ) : (
            <p className="factory-loop-card__empty">
              Not enrolled. Turn on Enrolled to have the loop plan from these sources. It starts in dry run.
            </p>
          )}
        </section>
      ) : null}

      <div className="factory-backlog__intake-head">
        <div className="factory-backlog__intake-title">
          <h2>Intake</h2>
          <span className="factory-num">{visibleRows.length}</span>
        </div>
        <div className="factory-segmented factory-segmented--sm" role="tablist" aria-label="Backlog source">
          {([
            ["all", "All"],
            ["todo", "To-dos"],
            ["linear", "Linear"],
            ["github", "GitHub"],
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

      <div className="factory-backlog__list" role="list">
        {visibleRows.length === 0 ? (
          <div className="factory-backlog__empty">
            {(() => {
              if (filter === "linear" || filter === "github") {
                const label = TRACKER_FILTER_LABELS[filter];
                const projectName = deliveryLoopProject?.label ?? "this project";
                if (trackerAvailability && !trackerAvailability[filter]) {
                  return (
                    <>
                      <h3>{filter === "linear" ? "Linear isn't connected" : "GitHub isn't connected"}</h3>
                      <p>Connect {filter === "linear" ? "Linear" : "GitHub"} in Settings to bring {label} for {projectName} into this Backlog.</p>
                    </>
                  );
                }
                if (trackerAvailability && !watchedTrackers.includes(filter)) {
                  return (
                    <>
                      <h3>The loop isn&apos;t watching {label}</h3>
                      <p>Turn on {label} under Watching to bring its ready work in.</p>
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
          visibleRows.map((row) => {
            const dispatched = Boolean(
              dispatchedIds[row.id]
              || (row.issue && (row.issue.liveTask?.status === "running" || row.issue.state === "in_progress")),
            );
            const nextInLoop = loopLive && !dispatched && wipFull && Boolean(row.issue) && row.ready;
            const planRow = row.issue ? planRowByKey.get(row.issue.id) : undefined;
            const isBusy = busyId === row.id || Boolean(row.issue && deliveryLoopBusy);
            const sourceThreadUrl = row.todo ? threadTodoUrl(row.todo) : row.issue?.sourceThreadUrl;
            const isExternalIssue = Boolean(row.issue?.isExternalContributor || row.issue?.pr?.isCrossRepository);
            const lockedToOutpost = Boolean(
              row.issue && issueRequiresLockedOutpost(row.issue, deliveryLoopSnapshot?.config.placement),
            );
            const rowBlockDisplay = row.issue?.placementBlockedReason
              ? formatPlacementBlockDisplay(row.issue.placementBlockedReason, row.issue.placementBlockedDetail)
              : (lockedToOutpost && placementUiHosts.length > 0 && onlineContainedCount === 0
                ? formatPlacementBlockDisplay("external_pr_requires_contained_outpost")
                : undefined);
            const lockedTooltip = lockedToOutpost
              ? "External contributor · project requires a Contained Outpost"
              : undefined;
            const dispatchBlockedByIsolation = Boolean(rowBlockDisplay);
            return (
              <div key={row.id} className="factory-brow" role="listitem">
                <div className="factory-brow__main">
                  <div className="factory-brow__meta">
                    <span className="factory-brow__origin">
                      {row.origin === "todo" ? (
                        <TodoIcon size={12} />
                      ) : row.origin === "linear" ? (
                        <LightningIcon size={12} />
                      ) : (
                        <GitHubIcon size={12} />
                      )}
                      {row.originLabel}
                    </span>
                    {scope === "all" && row.projectLabel ? <FactoryRepoPill label={row.projectLabel} /> : null}
                    {row.ageMs ? <span className="factory-num">{formatRelativeTime(row.ageMs)}</span> : null}
                    <span className="factory-brow__dep" data-ready={row.ready && !dispatchBlockedByIsolation ? "true" : "false"}>
                      {row.dependencyLabel}
                    </span>
                    {isExternalIssue ? <PlacementBadge kind="external" /> : null}
                    {rowBlockDisplay ? (
                      <PlacementBadge kind="blocked" targetLabel={rowBlockDisplay.targetLabel} />
                    ) : null}
                    {nextInLoop && !dispatchBlockedByIsolation ? (
                      <span className="factory-brow__wip-note">
                        Loop picks this up when a WIP slot opens
                      </span>
                    ) : loopEnrolled && !loopLive && planRow && !dispatched && !dispatchBlockedByIsolation ? (
                      <FactoryPlanChip row={planRow} />
                    ) : null}
                  </div>
                  <div className="factory-brow__title">{row.title}</div>
                  <div className="factory-brow__stop">
                    <HandoffIcon size={12} />
                    <span>{row.stopLine}</span>
                  </div>
                  {rowBlockDisplay ? (
                    <BacklogBlockedReason rowId={row.id}>{rowBlockDisplay.message}</BacklogBlockedReason>
                  ) : null}
                </div>
                <div className="factory-brow__act">
                  {row.issue && deliveryLoopSnapshot && !dispatched ? (
                    <BacklogPlacementSelect
                      rowId={row.id}
                      rowTitle={row.title}
                      override={row.issue.placementOverride}
                      projectTarget={projectPlacementTarget}
                      hosts={placementUiHosts}
                      lockedReason={lockedTooltip}
                      disabled={deliveryLoopBusy || !onDeliveryLoopCommand}
                      onChange={(nextOverride) => handleSetItemPlacement(row.issue!.id, nextOverride)}
                    />
                  ) : row.todo?.action?.type === "start_thread" && startHostOptions.length > 1 && !dispatched ? (
                    <Select
                      className="factory-brow__host"
                      aria-label={`Start host for ${row.title}`}
                      value={
                        selectedHostByTodoId[row.todo.id]
                        && startHostOptions.some((opt) => opt.key === selectedHostByTodoId[row.todo!.id])
                          ? selectedHostByTodoId[row.todo.id]!
                          : (startHostOptions.some((opt) => opt.key === todoOwnerKey(row.todo!))
                            ? todoOwnerKey(row.todo!)
                            : startHostOptions[0]?.key ?? "")
                      }
                      options={startHostOptions.map((opt) => ({ value: opt.key, label: opt.label }))}
                      onChange={(val) => {
                        setSelectedHostByTodoId((prev) => ({ ...prev, [row.todo!.id]: val }));
                      }}
                    />
                  ) : null}
                  {dispatched ? (
                    <span className="factory-rail-row__receipt">
                      <CheckIcon size={13} />
                      Dispatched · in Board
                    </span>
                  ) : row.issue && !loopEnrolled && !dispatchBlockedByIsolation ? (
                    <span className="factory-brow__loop-note">Enroll the loop to dispatch</span>
                  ) : row.issue && !loopLive && !dispatchBlockedByIsolation ? null : row.todo && !row.todo.action ? (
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
                  <BacklogRowMenu
                    row={row}
                    onPromote={row.todo && onPromoteToBrief ? () => onPromoteToBrief(row.todo!) : undefined}
                    onDismiss={row.todo && desktopApi?.resolveThreadTodo ? () => void resolveTodo(row.todo!, "dismissed") : undefined}
                    onOpenThread={sourceThreadUrl ? () => onOpenThread(sourceThreadUrl) : undefined}
                    onOpenExternal={row.externalUrl ? () => openExternalUrl(row.externalUrl!) : undefined}
                  />
                  {!row.todo && !row.externalUrl && !sourceThreadUrl ? <span className="factory-brow__menu-spacer" aria-hidden="true" /> : null}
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
                  for (const item of items) {
                    const card = stalenessPartition.stale.find((entry) => entry.todo.id === item.id)?.todo;
                    await desktopApi.resolveThreadTodo!({
                      id: item.id,
                      status: item.status,
                      allowOpenItems: true,
                      ...(card?.federationTarget?.scope === "remote" ? { federationTarget: card.federationTarget } : {}),
                    });
                    succeeded.push(item.id);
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

      {fullAccessGate.fullAccessRiskDialog}
      {goLiveDialogOpen && dryRunPlan ? (
        <FactoryGoLiveConfirm
          plan={dryRunPlan}
          gates={loopLandingGates}
          ownerLabel={localHostRef.label}
          busy={Boolean(deliveryLoopBusy || goLiveSubmitting)}
          onClose={() => {
            if (!goLiveSubmitting) setGoLiveDialogOpen(false);
          }}
          onConfirm={(dispatchedRows) => {
            if (goLiveSubmitting) return;
            setGoLiveSubmitting(true);
            setActionError("");
            void (async () => {
              try {
                if (onGoLive) {
                  const res = await onGoLive({ dispatchedRows, linearTeamKey: activeTeamKey });
                  setGoLiveDialogOpen(false);
                  if (!res.ok) {
                    setActionError(res.error || "Could not switch delivery loop to Live.");
                  }
                  return;
                }
                if (!onDeliveryLoopCommand || !deliveryLoopSnapshot) {
                  setGoLiveDialogOpen(false);
                  return;
                }
                if (!loopEnrolled) {
                  const enrollOutcome = await onDeliveryLoopCommand({
                    action: "enroll",
                    projectKey: deliveryLoopSnapshot.projectKey,
                    ...(activeTeamKey ? { linearTeamKey: activeTeamKey } : {}),
                  });
                  const enrollFailed = enrollOutcome === false
                    || (typeof enrollOutcome === "object" && enrollOutcome !== null && "ok" in enrollOutcome && !enrollOutcome.ok);
                  if (enrollFailed) {
                    const errText = typeof enrollOutcome === "object" && enrollOutcome !== null && "error" in enrollOutcome && typeof enrollOutcome.error === "string"
                      ? enrollOutcome.error
                      : "Could not enroll the delivery loop.";
                    setActionError(errText);
                    setGoLiveDialogOpen(false);
                    return;
                  }
                }
                const liveOutcome = await onDeliveryLoopCommand({
                  action: "set_mode",
                  projectKey: deliveryLoopSnapshot.projectKey,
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
                setGoLiveDialogOpen(false);
              } catch (cause) {
                setActionError(cause instanceof Error ? cause.message : "Could not switch delivery loop to Live.");
                setGoLiveDialogOpen(false);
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
