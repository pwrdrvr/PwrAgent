import { SidebarModelCatalog } from "../DaybreakIndicator";
import type { ThreadPlacementActionOptions, ThreadPlacementUndoEntry, ThreadPlacementUndoKind } from "../../lib/useThreadActionUndo";
import {
  getSubthreadProjectIdentity,
  getThreadNamedBranch,
  getThreadPrimaryDirectory,
  type SubthreadMachine,
  type SubthreadWorktreeBase,
  type ThreadWorktreeAvailability,
} from "../../lib/subthread-launchpads";
import {
  readNavigationPresentationOrder,
  type NavigationPresentationOrder,
} from "./navigation-presentation-order";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import { stackMembershipForPr } from "../stacks/stack-pr-data";
import type { useBoundedNavigationWindow } from "../../lib/useBoundedNavigationWindow";
import { isNavigationPeerUnavailable, navigationThreadSelectionKey } from "../../lib/navigation-query-state";
import {
  DRAFT_REACTIONS_RESOURCE_PREFIX,
  PINNED_GROUP_RESOURCE_ID,
  lensFiltersByReaction,
  lensHasPinnedGroup,
  type ReactionFilterLens,
} from "../../lib/navigation-window-demand";
import {
  countNavigationReactionFacets,
  isNavigationReactionFilterActive,
  passesNavigationReactionFilter,
} from "@pwragent/shared/navigation-reaction-filter";
import { EmojiFilterActiveStrip } from "./EmojiFilterChips";
import { useEventCallback } from "../../lib/useEventCallback";
import { useThreadPullRequestAttachments } from "../../lib/useThreadPullRequestAttachments";
import {
  revealInFileManagerLabel,
  thisMachineLabel,
} from "./project-header-card";
import {
  ProjectHeaderCardHost,
  type ProjectHeaderCardHandle,
} from "./ProjectHeaderCard";
import {
  SidebarThreadCardHost,
  useSidebarThreadCardTriggers,
  type SidebarThreadCardActions,
  type SidebarThreadCardMenuAnchor,
  type SidebarThreadCardHandle,
  type SidebarThreadCardOptions,
} from "./SidebarThreadCard";
import { defaultOpenPullRequest } from "./ThreadRow";
import { getDesktopApi } from "../../lib/desktop-api";
import { formatBackendLabel } from "../../lib/backend-label";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import { resolvePreferredEditor } from "../../lib/preferred-application";
import type { IntegratedTerminalPaneRemote } from "../../lib/useIntegratedTerminals";
import { threadTerminalRequest } from "../../lib/thread-terminal-request";
import {
  threadCardOpenTargets,
  type ThreadCardOpenTarget,
} from "./thread-card-open-targets";
import { ThreadOpenInMenuItems } from "./ThreadOpenInMenuItems";
import {
  threadInfoRowFacts,
  type ThreadInfoContext,
} from "../thread-detail/thread-info";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import { useMousePress } from "../../lib/useMousePress";
import { LENS_KEYBINDING_ACTIONS } from "./useLensHotkeys";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import type {
  PendingLaunchpadCreation,
  SubthreadLaunchpadDraft,
} from "../../lib/useThreadNavigation";
import type { PendingSidebarRow } from "./StartingThreadRow";
import { resolveContextMenuWorktreeState } from "./context-menu-worktree";
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArchiveSettledLauncherContext, ThreadMaintenanceLauncherContext } from "../maintenance/thread-maintenance-launcher";
import type {
  ComponentType,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  RefObject,
} from "react";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  DesktopAppearanceDensity,
  DesktopPwrAgentProfileSummary,
} from "@pwragent/shared/contracts/settings";
import type {
  MessagingThreadBindingSummary,
  NavigationAttentionScope,
  NavigationCounts,
  NavigationDirectoryRow,
  NavigationReactionFacet,
  NavigationReactionFilter,
  NavigationRelativePinMove,
  NavigationThreadFilter,
  NavigationThreadSummary,
  NavigationRelativeChildMove,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  ProjectForgeAutomation,
  ProjectHeldWakeup,
  ResolveProjectHeldWakeupsRequest,
  ResolveProjectHeldWakeupsResponse,
} from "@pwragent/shared/project-forge-automation";
import type { AutomationSchedulingStatus } from "@pwragent/shared/contracts/automations";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  comparePinnedDirectories,
  isPinnedDirectory,
  moveDirectoryKey,
} from "@pwragent/shared/directory-pins";
import { toolWorktreeRootOwner } from "@pwragent/shared/worktree-paths";
import {
  comparePinnedThreads,
  isKeptAtTopThread,
  isPinnedThread,
  moveThreadKey,
} from "@pwragent/shared/thread-pins";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { isSubthreadLaunchpadKey, navigationThreadInAttentionScope } from "@pwragent/shared/contracts/navigation";
import {
  clearNavigationThreadFilterFacet,
  cycleNavigationThreadFilterGit,
  cycleNavigationThreadFilterState,
  normalizeNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import type {
  NavigationGitStateCounts,
  NavigationMachineFilter,
} from "@pwragent/shared/contracts/navigation";
import { useDirectoryThreadFilter } from "./useDirectoryThreadFilter";
import {
  describeDirectoriesFilterLabel,
  DirectoriesFilterDialog,
  DirectoriesFilterStrip,
  type StripMachineOption,
} from "./DirectoriesFilterStrip";
import { AllMachinesTag } from "../federation/AllMachinesControls";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
import {
  isFederationViewerWindow,
  readRendererFederationLabel,
  readRendererFederationTarget,
  resolveThreadOwnerFederationTarget,
} from "../../lib/federation-window";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { announceDirectoriesMarkedRead, announceExplicitMarkRead } from "../../lib/explicit-mark-read-signal";
import { openEvacuation } from "../federation/evacuation-ui-store";
import { countArchiveGroup, countSettleGroup } from "./archive-group-counts";
import { ordinaryChildCountOf } from "./subthread-trays";
import type { RuntimeIdentity } from "../../../../shared/runtime-identity";
import { copyText } from "../../lib/copy-text";
import {
  BranchIcon,
  CalendarPlusIcon,
  CheckIcon,
  DraftIcon,
  FolderIcon,
  HistoryIcon,
  SearchIcon,
  type IconProps,
} from "../../icons";
import { FederationRemoteBadge } from "../chrome/FederationRemoteBadge";
import { SidebarStartActions } from "./SidebarStartActions";
import {
  FEDERATION_PROJECT_STATE_LABEL,
  listedFederationPeerTargets,
  type FederationThreadTarget,
} from "../chrome/federation-thread-targets";
import { FederationTargetMenuSection } from "../chrome/FederationTargetMenuSection";
import {
  placeAnchoredMenu,
  type AnchoredMenuRequest,
} from "../chrome/anchored-menu-placement";
import {
  SubthreadMachineCascade,
  type SubthreadMachineChoice,
} from "./SubthreadMachineCascade";
import { PullRequestCopyMenuItems } from "./PullRequestCopyMenuItems";
import {
  useFederationProjectChecks,
  useFederationProjectStates,
  type CheckFederationTargetProject,
  type FederationProjectCheckResult,
  type FederationProjectDirectory,
} from "../chrome/useFederationProjectStates";
import { AutomationsButton } from "../chrome/AutomationsButton";
import { NewThreadButton, type RemoteProjectMenuActions } from "../chrome/NewThreadButton";
import { SidebarShowMore } from "./SidebarShowMore";
import {
  runSequentialArchiveBatch,
  type ArchivedThreadRef,
  type ArchiveThreadOptions,
  type BrowseMode,
  type ThreadWorkspaceMode,
} from "../../lib/useThreadNavigation";
import {
  formatRuntimeGitRef,
  formatRuntimePath,
  runtimeGitRefCopyValue,
} from "../../lib/runtime-identity";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { useNativeDragInteractionGuard } from "../../lib/native-drag-interaction";
import type { ThreadQueuedMessageState } from "../../lib/useThreadQueuedMessageIndicators";
import {
  ariaKeyShortcutsFor,
  chordLabelFor,
  useKeybindings,
  withChordHint,
} from "../../lib/keybindings-store";
import type { KeybindingActionId } from "../../../../shared/keybindings";
import {
  DetachPullRequestWarning,
  shouldShowDetachPullRequestWarning,
} from "../pr-status/DetachPullRequestWarning";
import { resolvePullRequestMergeOffer } from "@pwragent/shared/pull-request-merge-offer";
import { projectMergesPullRequest } from "@pwragent/shared/project-forge-automation";
import { MergePullRequestDialog } from "../pr-status/MergePullRequestDialog";
import { type PullRequestMergeSubject, usePullRequestMergeService, useThreadPullRequestMerge } from "../pr-status/pull-request-merge-context";
import { PullRequestWatchMenuItems } from "../pr-watches/PullRequestWatchMenuItems";
import { SidebarSearchPopup } from "./SidebarSearchPopup";
import type { JumpPaletteSettingsSource } from "./useJumpPaletteSettings";
import {
  formatRateLimitLine,
  selectVisibleRateLimits,
} from "../../lib/backend-status-format";
import {
  buildLaunchpadSelectionKey,
  DirectoriesList,
  hasPendingLaunchpadState,
  isPinnableDirectoryKind,
  type ProjectRevealRequest,
} from "./DirectoriesList";
import { applyDirectoryDrop, type DirectoryDrop } from "./directory-pin-drop";
import { ProjectIndex, type ProjectIndexEntry } from "./ProjectIndex";
import { projectTurnMarks } from "./project-index";
import { ForgeAutomationDialog } from "../forge-automation/ForgeAutomationDialog";
import { SidebarArchiveSettledOverlays, useSidebarArchiveSettled } from "./ArchiveSettledMenu";
import { SettleUnpinnedDialog } from "./SettleUnpinnedDialog";
import { SidebarSnoozeCustomDialog, SnoozeMenuCascade } from "./SnoozeCustomTimeDialog";
import { buildThreadCardSettleAction } from "./thread-card-settle";
import { bulkSettleTargets } from "./bulk-settle";
import {
  threadArchiveRefusalText,
  threadSettleOffered,
  threadSettleRefusal,
  threadSettleRefusalText,
  type SetThreadSettledResponse,
  type ThreadSettleRefusal,
  type SettleDirectoryUnpinnedCandidate,
  type SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import {
  isThreadSnoozed,
  isThreadWoken,
  threadSnoozeOffered,
  type SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import { messagingUnbindOffered } from "@pwragent/shared/contracts/messaging-binding-revoke";
import { ResumeForgeAutomationDialog } from "../forge-automation/ResumeForgeAutomationDialog";
import { usePublishForgeAutomationOpener } from "../forge-automation/thread-hands-off";
import {
  canEditProjectForgeAutomation,
  findThreadProjectDirectory,
  isProjectForgeActivityPaused,
  withProjectForgePause,
} from "../forge-automation/forge-automation-view";
import { SidebarViewMenu } from "./SidebarViewMenu";
import type { ThreadRowRef } from "./ThreadRow";
import {
  findThreadRowElement,
  focusedThreadRowKey,
  matchThreadHotkey,
  nextThreadAfterArchive,
  readVisibleThreadRowKeys,
  resolveThreadHotkeyTargets,
  threadHotkeyFocusContext,
  threadSupportsRename,
  type RenamingThreadRow,
} from "./thread-action-hotkeys";
import { RecentsList } from "./RecentsList";
import { useHoverStableSnapshot } from "./useHoverStableSnapshot";
import { useRevealPendingCreations } from "./useRevealPendingCreations";
import { ListLeavingContext } from "./list-leaving-context";
import {
  useSidebarLeavingState,
  useSidebarSnapshot,
  useSidebarListChoreography,
} from "./useSidebarListChoreography";
import {
  formatReviewThreadCount,
  getThreadRowMark,
  getThreadRowStatus,
  isAgentCommandRunning,
  isThreadRemoteWorkHere,
} from "./ThreadRowStatus";
import { SelectedThreadDock } from "./SelectedThreadDock";
import { isSettledThread } from "./paged-directory-presentation";
import { buildAllMachinesPresentationOrder } from "./all-machines-presentation-order";
import { completedStartInAttention } from "./pending-thread-starts";
import {
  ATTENTION_SCOPE_LABELS,
  AttentionIndicator,
  DirectoriesTriStateCard,
  AttentionReviewReadout,
  AttentionTurnReadouts,
  attentionScopeIndicator,
  describeAttentionCounts,
  useAttentionCardElement,
} from "./AttentionSignals";
import { LensCardBody, type LensCardReactions, useLensTabCard, useStableReactionFacets } from "./LensCard";

type ThreadCardOpenIn = {
  targets: readonly ThreadCardOpenTarget[];
  run: (target: ThreadCardOpenTarget) => void;
};

type ThreadContextMenuPosition = AnchoredMenuRequest;

/**
 * A callback forwarded to a thread row, with a permanently stable identity.
 *
 * Every row callback this component builds itself is already stable; these
 * are the ones it only passes through. A memoized row must not depend on an
 * ancestor several levels up remembering to memoize an arrow — that is the
 * same class of bug the rows' `memo` exists to stop.
 *
 * Absence is preserved rather than papered over: the lists read presence to
 * decide whether to render the affordance at all, and a wrapper whose backing
 * prop has gone away must no-op rather than call `undefined`.
 */
/**
 * A stacked Archive menu item. A busy thread holds it back, as Settle is held
 * back, and its reason takes the place of the detail line. An item shown only
 * to explain a refusal needs no detail or action.
 */
function ArchiveMenuItem(props: {
  label: string;
  ariaLabel: string;
  detail?: string;
  refusal: ThreadSettleRefusal | undefined;
  onArchive?: () => void;
}) {
  const detail = props.refusal ? threadArchiveRefusalText(props.refusal) : props.detail ?? "";
  return (
    <button
      aria-disabled={props.refusal ? "true" : undefined}
      aria-label={`${props.ariaLabel}. ${detail}`}
      className="thread-context-menu__button--stacked"
      role="menuitem"
      type="button"
      onClick={(event) => {
        if (props.refusal) {
          event.preventDefault();
          return;
        }
        props.onArchive?.();
      }}
    >
      <span>{props.label}</span>
      <span className="thread-context-menu__item-detail">{detail}</span>
    </button>
  );
}

/**
 * Why Archive is held back from a thread, as Settle is held back from busy
 * work. Archiving the thread alone leaves its sub-threads running; the group
 * archive takes them too, so it also waits for its loaded sub-threads.
 */
function archiveRefusals(
  thread: NavigationThreadSummary,
  hasChildThreads: boolean,
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
): { thread: ThreadSettleRefusal | undefined; group: ThreadSettleRefusal | undefined } {
  return {
    thread: threadSettleRefusal(thread),
    group: hasChildThreads ? threadSettleRefusal(thread, loadedDescendants(thread, threadsByKey)) : undefined,
  };
}

/** Why Settle or Archive is held back from a thread, read from its live row. */
function liveSettleRefusal(
  thread: NavigationThreadSummary,
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
): ThreadSettleRefusal | undefined {
  return threadSettleRefusal(threadsByKey.get(threadSummaryIdentityKey(thread)) ?? thread);
}

/** The loaded threads in a row's tray, at any depth, within the 32-level group budget. */
function loadedDescendants(
  thread: NavigationThreadSummary,
  threadsByKey: ReadonlyMap<string, NavigationThreadSummary>,
): NavigationThreadSummary[] {
  const children = new Map<string, NavigationThreadSummary[]>();
  for (const [key, candidate] of threadsByKey) {
    const parentKey = candidate.parentThreadId ? resolveThreadParentKey(candidate, threadsByKey) : undefined;
    if (!parentKey || parentKey === key) continue;
    const siblings = children.get(parentKey) ?? [];
    siblings.push(candidate);
    children.set(parentKey, siblings);
  }
  const result: NavigationThreadSummary[] = [];
  const seen = new Set([threadSummaryIdentityKey(thread)]);
  let level = [...seen];
  for (let depth = 0; depth < 32 && level.length; depth += 1) {
    level = level.flatMap((key) => (children.get(key) ?? []).filter((child) => {
      const childKey = threadSummaryIdentityKey(child);
      if (seen.has(childKey)) return false;
      seen.add(childKey);
      result.push(child);
      return true;
    }).map(threadSummaryIdentityKey));
  }
  return result;
}

function useStableRowCallback<Args extends unknown[], Result>(
  operation: ((...args: Args) => Result) | undefined,
): ((...args: Args) => Result) | undefined {
  const stable = useEventCallback(
    (...args: Args): Result => operation?.(...args) as Result,
  );
  return operation ? stable : undefined;
}

/**
 * Run a list-changing operation so its result shows under a resting pointer,
 * and the hover freeze then holds that result — with a
 * permanently stable identity, because these reach memoized thread rows.
 *
 * The wrapped operation is a prop of this component and so is a new function
 * on most renders; a dependency list naming it would move the wrapper's
 * identity with it, which is the churn the rows' `memo` exists to stop.
 *
 * Presence is decided here rather than by each call site: a caller that
 * forgot its own `props.onX ? … : undefined` would otherwise ship a handler
 * that reveals a result and then throws on the user's first click.
 */
function useRevealListChange<Args extends unknown[], Result>(
  reveal: <Revealed>(operation: () => Revealed) => Revealed,
  operation: (...args: Args) => Result,
): (...args: Args) => Result;
function useRevealListChange<Args extends unknown[], Result>(
  reveal: <Revealed>(operation: () => Revealed) => Revealed,
  operation: ((...args: Args) => Result) | undefined,
): ((...args: Args) => Result) | undefined;
function useRevealListChange<Args extends unknown[], Result>(
  reveal: <Revealed>(operation: () => Revealed) => Revealed,
  operation: ((...args: Args) => Result) | undefined,
): ((...args: Args) => Result) | undefined {
  const released = useEventCallback((...args: Args): Result => {
    // Read at call time, not captured: this identity is permanent, so it can
    // outlive the prop that backed the render which handed it out.
    if (!operation) {
      return undefined as Result;
    }
    return reveal(() => operation(...args));
  });
  return operation ? released : undefined;
}

import type { NavigationDirectoryDisclosure } from "../../lib/useNavigationDirectoryDisclosure";
import { BrandLockup } from "../chrome/BrandLockup";
import { sidebarPrepareMenuSection, SidebarPreparationDialog, type PreparationItem } from "../factory/SidebarPreparationDialog";
import { FactorySidebarButton } from "../factory/FactorySidebarButton";
import { ThreadLockDialog } from "../thread-lock/ThreadLockDialog";
import { ProjectCheckoutsDialog } from "./ProjectCheckoutsDialog";
import type { MoveProjectTarget } from "./MoveProjectDialog";
import type { SetProjectCheckoutGroupRequest } from "@pwragent/shared/contracts/navigation";
import { readThreadDependencyIndicator, useThreadDependencyIndicatorsContext } from "../thread-dependencies/useThreadDependencyIndicators";

type SidebarProps = {
  /** Director voice's mic, rendered first in the masthead; it subscribes to voice itself. */
  mastheadVoiceControl?: ReactNode;
  /** The agent notices bell; it renders nothing while there is none. */
  mastheadNotificationsControl?: ReactNode;
  /** A small status at the rail's foot, such as a Codex update; renders nothing while idle. */
  footerStatus?: ReactNode;
  onOpenFactory?: () => Promise<void>;
  directoryDisclosure?: NavigationDirectoryDisclosure;
  /** True while a full-window layer (Settings, Automations) covers it. */
  inert?: boolean;
  /** Provider catalog of this window's navigation owner. */
  backends: BackendSummary[];
  /** Provider catalogs for rows mounted from other instances; absent means pending. */
  remoteBackends?: ReadonlyMap<string, readonly BackendSummary[]>;
  browseMode: BrowseMode;
  /**
   * `general.pinned_threads_on_top`: Updated and Created gather every pin
   * into a Pinned group. Defaults on, as the setting does.
   */
  pinnedThreadsOnTop?: boolean;
  /** Whether the Pinned group is closed. Persisted per profile. */
  pinnedGroupCollapsed?: boolean;
  onSetPinnedGroupCollapsed?: (collapsed: boolean) => void;
  /**
   * The owner index holds no threads, so every lens but Directories is empty.
   * Those tabs go `aria-disabled` while Directories is shown in their place.
   */
  threadLensesEmpty?: boolean;
  directories: NavigationDirectorySummary[];
  error?: string;
  inboxThreads?: NavigationThreadSummary[];
  pagedNavigation?: ReturnType<typeof useBoundedNavigationWindow>;
  /** Paged resources whose landed page `threads` and `directories` lack. */
  pagesAwaitingRows?: readonly string[];
  directoryIndexReady?: boolean;
  selectedThreadDirectoryKeys?: readonly string[];
  recentThreads?: NavigationThreadSummary[];
  /**
   * Give a thread one last move to the top of the Attention lens when its turn
   * finishes. Defaults on, matching the settings default, so a Sidebar rendered
   * before the settings snapshot arrives does not flip order once it lands.
   */
  attentionPromoteOnTurnEnd?: boolean;
  /** A snapshot exists even if its latest refresh failed. */
  loaded?: boolean;
  loading: boolean;
  providerRefresh?: {
    state: "checking" | "degraded" | "ready";
    failedProviders?: number;
  };
  creatingThread?: {
    backend: AppServerBackendKind;
    executionMode: ThreadExecutionMode;
  };
  runtimeIdentity?: RuntimeIdentity;
  activeProfile?: string;
  onRefreshRateLimits?: () => void;
  onRequestAntigravityQuota?: () => void;
  automationsActive?: boolean;
  automationsSchedulingStatus?: AutomationSchedulingStatus;
  profiles?: DesktopPwrAgentProfileSummary[];
  threadSearchActive?: boolean;
  settingsActive?: boolean;
  approvalRequestThreadKeys?: Record<string, boolean>;
  /** Thread keys with a live integrated terminal in the main process. */
  terminalThreadKeys?: Record<string, boolean>;
  /** Shows a thread's integrated terminal panel, starting one if none is open. */
  onOpenThreadTerminal?: (threadKey: string, cwd?: string, remote?: IntegratedTerminalPaneRemote) => void;
  inputRequestThreadKeys?: Record<string, boolean>;
  /**
   * Identity key → pending outbound-message state, for the
   * "Scheduled"/"Queued" thread-row chip. Absent key = no pending send.
   */
  queuedMessageThreadKeys?: Record<string, ThreadQueuedMessageState>;
  /**
   * Threads holding unsent composer text. Window-local: a draft never
   * leaves the machine it was typed on (see useThreadDraftIndicators).
   */
  draftThreadKeys?: Record<string, boolean>;
  unassignedThreadDraftCount?: number;
  /** Identity key of the card to highlight as the open composer's source. */
  composerSourceThreadKey?: string;
  /** Incremented when the thread title asks the active lens to reveal its row. */
  revealSelectedThreadRequest?: number;
  onRevealSelectedThreadComplete?: (request: number) => void;
  /**
   * Asks for the selected thread's row to be shown: the request comes back
   * as a new `revealSelectedThreadRequest`. The selected thread's dock asks
   * when the thread has no row to scroll to.
   */
  onRevealSelectedThread?: () => void;
  /**
   * Set (to a fresh object) when the thread header's project name asks the
   * Directories lens to show that project. The caller switches the lens.
   */
  projectRevealRequest?: ProjectRevealRequest;
  /**
   * The project index column beside the list (`[ui] project_index_hidden`).
   * Absent handlers leave the column out, toggle and all.
   */
  projectIndexHidden?: boolean;
  onProjectIndexHiddenChange?: (hidden: boolean) => void;
  /**
   * Thread row density (`[general.appearance] density`). With a handler the
   * lens row's view menu offers the three row styles.
   */
  density?: DesktopAppearanceDensity;
  onDensityChange?: (density: DesktopAppearanceDensity) => void;
  onOpenAppearanceSettings?: () => void;
  /** A dragged index width (`[ui] project_index_width`); `null` is natural. */
  projectIndexWidth?: number | null;
  onProjectIndexWidthChange?: (width: number | null) => void;
  selectedItemKey?: string;
  pendingLaunchpadCreations?: PendingLaunchpadCreation[];
  /** Starts this machine reports while it prepares their workspaces. */
  pendingThreadStartRows?: PendingLaunchpadCreation[];
  /** Sub-thread launchpads being written in this window. */
  subthreadLaunchpadDrafts?: SubthreadLaunchpadDraft[];
  onSelectPendingLaunchpad?: (entry: PendingSidebarRow) => void;
  /** The draft row's Discard: the composer's Cancel. */
  onDiscardSubthreadDraft?: (draft: SubthreadLaunchpadDraft) => void;
  /** The draft row's Detach from Parent: the source row's ×. */
  onDetachSubthreadDraft?: (draft: SubthreadLaunchpadDraft) => void;
  thinkingThreadKeys?: Record<string, boolean>;
  agentCommandThreadKeys?: Record<string, boolean>;
  threads: NavigationThreadSummary[];
  onBrowseModeChange: (browseMode: BrowseMode) => void;
  /** The kind of member Attention is narrowed to; undefined lists the whole queue. */
  attentionScope?: NavigationAttentionScope;
  /**
   * Opens Attention narrowed to one kind of member, from the Attention card's
   * rows. Absent, the card stays a plain readout.
   */
  onAttentionScopeChange?: (scope: NavigationAttentionScope | undefined) => void;
  /** The shown lens's emoji selection, from its card's chips. */
  reactionFilter?: NavigationReactionFilter;
  /**
   * Opens `lens` narrowed by `filter`, from a chip on that lens's card or the
   * line over its list. Absent, no lens card offers emoji chips.
   */
  onReactionFilterChange?: (lens: ReactionFilterLens, filter: NavigationReactionFilter | undefined) => void;
  /** The Directories lens's thread filter, from its card. */
  directoryFilter?: NavigationThreadFilter;
  /**
   * Opens Directories filtered by state, working tree, and emoji, from its
   * card's rows and chips or the strip over its list. Absent, the Directories
   * card stays a description.
   */
  onDirectoryFilterChange?: (filter: NavigationThreadFilter | undefined) => void;
  /** Incremented by `⌥⌘F` to open the keyboard Directories filter dialog. */
  directoryFilterDialogRequest?: number;
  /** Consolidated All Machines window mode & data slots. */
  allMachines?: boolean;
  allMachinesHeader?: ReactNode;
  allMachinesOwnerCounts?: NavigationCounts;
  allMachinesAttentionReactionFacets?: readonly NavigationReactionFacet[];
  allMachinesLensReactionFacets?: readonly NavigationReactionFacet[];
  allMachinesFilterMatches?: { keys: ReadonlySet<string>; total: number; countByKey: ReadonlyMap<string, number> };
  /** Each loaded thread's loaded parent across machines, loop-free. */
  allMachinesThreadParents?: ReadonlyMap<string, string>;
  allMachinesPartialCounts?: boolean;
  allMachinesFilterCardNote?: string;
  machineFilter?: NavigationMachineFilter;
  onMachineFilterChange?: (filter: NavigationMachineFilter | undefined) => void;
  allMachinesList?: readonly StripMachineOption[];
  onCreateThread: () => Promise<void>;
  onCreateThreadWithoutDirectory?: () => Promise<void>;
  /**
   * Start a thread on a peer. From a directory row, `directory` names the
   * project to open there; the masthead passes none and gets the peer's
   * Workspaces launchpad.
   */
  onCreateThreadOnFederationTarget?: (
    instanceId: string,
    directory?: FederationProjectDirectory,
  ) => Promise<void>;
  /**
   * Open the Send to Another Machine dialog for a thread this window owns.
   * Absent when no peer could receive one, which hides the menu item.
   */
  onSendThreadToMachine?: (thread: NavigationThreadSummary) => void;
  /**
   * Open Continue After for a thread this window owns. Dependencies run on
   * the owning machine, so a peer's row offers no item. `returnFocus` is
   * where focus goes when the dialog closes, since the menu item is gone.
   */
  onContinueAfter?: (
    thread: NavigationThreadSummary,
    returnFocus: RefObject<HTMLElement | null>,
  ) => void;
  /** Whether a peer has a directory row's project, for its machine menu. */
  checkFederationTargetProject?: CheckFederationTargetProject;
  newThreadFederationTargets?: readonly FederationThreadTarget[];
  remoteProjectActions?: RemoteProjectMenuActions;
  /** This machine's federation label, for the sub-thread machine list. */
  localMachineLabel?: string;
  /** This machine's editors and terminals, for a local thread's card. */
  localApplications?: DesktopApplicationsSnapshot;
  /**
   * The open thread's context reading, for its card. A getter, so a reading
   * that changes every turn does not re-render the sidebar.
   */
  contextWindows?: SidebarThreadCardOptions["contextWindows"];
  readOpenThreadContext?: () => (ThreadInfoContext & { threadKey: string }) | undefined;
  /** `process.platform`, for "Show in Finder" and "This Mac". */
  platform?: string;
  /** Shows a folder in the OS file manager. Absent where it cannot. */
  onRevealPath?: (path: string, label: string) => void;
  onAddProjectDirectory?: () => Promise<void>;
  addingProjectDirectory?: boolean;
  /** Directory the default New Thread action resolves to (flyout label). */
  newThreadDirectoryLabel?: string;
  readThreadWorktreeAvailability?: (thread: NavigationThreadSummary) => Promise<ThreadWorktreeAvailability>;
  /**
   * Where a sub-thread's new worktree would start on a machine other than
   * the parent's (undefined is this machine): undefined when that machine
   * has no such project. Without it the machine list offers workspaces only.
   */
  readSubthreadWorktreeBase?: (
    instanceId: string | undefined,
    project: FederationProjectDirectory,
    parentBranch: string | undefined,
  ) => Promise<SubthreadWorktreeBase | undefined>;
  onCreateSubthread?: (
    thread: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
    machine?: SubthreadMachine,
  ) => Promise<void>;
  onForkThread?: (
    thread: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
  ) => Promise<void>;
  onOpenAutomations?: () => void;
  onOpenWorkflows?: (project?: string) => void;
  onOpenThreadSearch?: () => void;
  /** ⌘K's "search all": run this query in the search screen. */
  onSearchAllThreads?: (query: string) => void;
  /** ⌘K's Settings results: what they search and what choosing one opens. */
  jumpPaletteSettings?: JumpPaletteSettingsSource;
  /** Quick-jump popup (⌘F while the sidebar is focused), owned by App. */
  threadJumpOpen?: boolean;
  onThreadJumpOpenChange?: (open: boolean) => void;
  onJumpToThread?: (thread: NavigationThreadSummary) => void;
  onJumpToProject?: (directory: NavigationDirectorySummary) => void;
  /** ⌘K result owned by another instance: pin it locally, then open it. */
  onJumpToRemoteThread?: (thread: NavigationThreadSummary) => void;
  /**
   * Delete the viewer-side pin for a remote thread row. Local-only: must
   * work while the owning instance is unreachable.
   */
  onRemoveRemoteThreadPin?: (
    thread: NavigationThreadSummary,
  ) => Promise<void> | void;
  onOpenLaunchpad: (
    directory: NavigationDirectorySummary,
    preferredBackend?: AppServerBackendKind
  ) => Promise<void>;
  onOpenSettings?: () => void;
  onOpenProfile?: (profile: string) => Promise<void>;
  /**
   * `focusComposer` is set only for a plain click from a real mouse or
   * trackpad. A keyboard or assistive-technology activation leaves focus on
   * the row, so the list stays navigable from where the operator is.
   */
  onSelectThread: (
    thread: NavigationThreadSummary,
    options?: { focusComposer?: boolean; focusOrigin?: HTMLElement },
  ) => void;
  onRequestComposerFocus?: (origin: HTMLElement) => void;
  onMarkThreadsSeen?: (threads: NavigationThreadSummary[]) => Promise<void>;
  onMarkDirectoriesSeen?: (directoryKeys: string[]) => Promise<void>;
  onArchiveDirectories?: (directoryKeys: string[]) => Promise<void>;
  onMarkThreadUnread?: (thread: NavigationThreadSummary) => Promise<void>;
  onStopThread?: (thread: NavigationThreadSummary) => Promise<void>;
  onArchiveThread?: (
    thread: NavigationThreadSummary,
    options?: ArchiveThreadOptions,
  ) => Promise<ArchivedThreadRef[] | void>;
  onArchiveThreads?: (
    threads: NavigationThreadSummary[],
    options?: ArchiveThreadOptions,
  ) => Promise<ArchivedThreadRef[]>;
  /**
   * Threads left the list through Archive. `reopenKey` is the thread that
   * was open, so an Undo can bring the operator back to it.
   */
  onThreadsArchived?: (
    archived: ArchivedThreadRef[],
    details: { title?: string; reopenKey?: string },
  ) => void;
  onRenameThread?: (thread: NavigationThreadSummary, name: string) => Promise<void>;
  /**
   * Rename the open thread in the title strip: the sidebar is hidden, or the
   * open thread has no row in the current lens.
   */
  onRequestTitleRename?: (thread: NavigationThreadSummary) => void;
  onSetThreadReaction?: (
    thread: NavigationThreadSummary,
    emoji: string,
    present: boolean,
  ) => Promise<void>;
  /** Locks (or re-notes) the thread when `locked`, else unlocks it. */
  /** Keep Checkout Awake, from the thread menu. */
  onSetThreadCheckoutHibernation?: (
    thread: NavigationThreadSummary,
    change: { restore?: boolean; keepAwake?: boolean },
  ) => Promise<unknown>;
  onSetThreadLock?: (
    thread: NavigationThreadSummary,
    locked: boolean,
    note?: string,
  ) => Promise<void>;
  onSetThreadPin?: (
    thread: NavigationThreadSummary,
    pinned: boolean,
  ) => Promise<void>;
  onReorderThreadPins?: (orderedThreadKeys: string[], move?: NavigationRelativePinMove) => Promise<void>;
  /** Resolves false when the owner refused the change. */
  onSetThreadParent?: (
    thread: NavigationThreadSummary,
    parentThreadId?: string,
    parentThreadBackend?: NavigationThreadSummary["source"],
    /** The parent is this machine's own thread, and the thread may be a peer's. */
    parentOnThisMachine?: boolean,
  ) => Promise<boolean | void>;
  onUnlinkThreads?: (
    threads: NavigationThreadSummary[],
  ) => Promise<void>;
  onUpdateSubthreadOrder?: (
    parent: NavigationThreadSummary,
    move: NavigationRelativeChildMove,
  ) => Promise<void>;
  onSetSubthreadsCollapsed?: (
    parent: NavigationThreadSummary,
    collapsed: boolean,
  ) => Promise<void>;
  /**
   * Directory pinning (plan 2026-05-09-002). Mirror of thread-pin
   * props minus the per-backend dimension. Both must be provided
   * for the DirectoriesList to render the pinned section + accept
   * drag-pin gestures; passing only one (e.g. testing) leaves the
   * other path as a no-op.
   */
  onSetDirectoryPin?: (
    directory: NavigationDirectorySummary,
    pinned: boolean,
  ) => Promise<void>;
  onSetProjectCheckoutGroup?: (request: SetProjectCheckoutGroupRequest) => Promise<void>;
  onPickProjectCheckout?: () => Promise<string | undefined>;
  /**
   * Opens Move or Relink Project for a local project. `returnFocus` is where
   * focus goes when the dialog closes: the menu's or card's trigger.
   */
  onMoveProject?: (directory: MoveProjectTarget, returnFocus?: HTMLElement | null) => void;
  onReorderDirectoryPins?: (directoryKeys: string[], move?: NavigationRelativePinMove) => Promise<void>;
  onSetDirectoryThreadsCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  onSetDirectorySettledCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  onSetDirectorySnoozedCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Settle or Unsettle a thread on its owner. Without it no row offers Settle. */
  onSetThreadSettled?: (
    thread: NavigationThreadSummary,
    settled: boolean,
    options?: ThreadPlacementActionOptions,
  ) => Promise<SetThreadSettledResponse | undefined>;
  /** Snooze or unsnooze a thread on its owner. Without it no row offers Snooze. */
  onSetThreadSnooze?: (
    thread: NavigationThreadSummary,
    snoozedUntil: number | null,
    options?: ThreadPlacementActionOptions,
  ) => Promise<SetThreadSnoozeResponse | undefined>;
  onThreadPlacementUndo?: (kind: ThreadPlacementUndoKind, entries: ThreadPlacementUndoEntry[]) => void;
  /** Single renderer snooze wake clock timestamp. */
  snoozeClockNow?: number;
  /** Settle Unpinned… on a project's owner: candidates, then the confirmed list. */
  onSettleDirectoryUnpinned?: (
    directory: Pick<NavigationDirectorySummary, "key" | "label">,
    threads?: SettleDirectoryUnpinnedCandidate[],
  ) => Promise<SettleDirectoryUnpinnedResponse>;
  /**
   * In a peer's window, whether that peer advertises `thread_settle_snooze`
   * and lets this machine change its sidebar. Ignored in this instance's own
   * windows, where each peer row carries its owner's capabilities.
   */
  federationOwnerSettle?: boolean;
  /**
   * Per-project Forge Automation, saved on the instance that owns the
   * project. Without it the project menu offers neither Pause Forge
   * Activity nor Forge Automation….
   */
  onSetProjectForgeAutomation?: (
    directory: NavigationDirectorySummary,
    automation: ProjectForgeAutomation,
    options?: { reportError?: boolean },
  ) => Promise<void>;
  onListProjectHeldWakeups?: (
    directory: NavigationDirectorySummary,
  ) => Promise<ProjectHeldWakeup[]>;
  onResolveProjectHeldWakeups?: (
    directory: NavigationDirectorySummary,
    resolutions: ResolveProjectHeldWakeupsRequest["resolutions"],
  ) => Promise<ResolveProjectHeldWakeupsResponse>;
  /**
   * In a peer's window, whether that peer advertises
   * `project_forge_automation`. Its projects offer no Forge Automation
   * items without it. Ignored in this instance's own windows.
   */
  federationOwnerForgeAutomation?: boolean;
  /**
   * In this instance's own windows, the connected peers that advertise
   * `project_forge_automation` and let this machine control their turns. A
   * placeholder row standing for one of their projects offers its Forge
   * Automation items.
   */
  peerForgeAutomationInstanceIds?: ReadonlySet<string>;
  /**
   * Remove an empty directory (no linked threads) from the Directories list.
   * Offered in the directory context menu only when the directory has no
   * threads; deletes the registered launchpad overlay row that keeps the empty
   * row visible.
   */
  onRemoveDirectory?: (directory: NavigationDirectorySummary) => void | Promise<void>;
  /**
   * Open Settings → Git → Agent forge tools with this repository's project
   * rules showing. The repository is `host/owner/repo` from the project's
   * origin remote. Offered in the directory context menu only for a project
   * with an origin.
   */
  onOpenForgePermissions?: (repository: string) => void;
  /**
   * Called by thread rows when the user hovers a non-merged PR chip
   * (or the row itself, depending on chip strategy). Used to prefetch
   * fresh PR status before they click in.
   */
  onPrefetchPullRequests?: (thread: NavigationThreadSummary) => void;
  onPrefetchGitWorkingState?: (thread: NavigationThreadSummary) => void;
  /** Reads a row's transcript ahead of the click (hover rest or pointerdown). */
  onPrefetchTranscript?: (thread: NavigationThreadSummary) => void;
  onDetachPullRequest?: (
    thread: NavigationThreadSummary,
    pr: PrSummary,
  ) => Promise<void>;
  /**
   * Copies the same report as Help → Copy Diagnostics Info, but for the
   * thread the menu was opened on. It must not select that thread.
   */
  onCopyThreadDiagnostics?: (thread: NavigationThreadSummary) => void;
  /**
   * Called when the user unbinds a messaging conversation from a
   * thread via the binding chip. Receives the thread + binding so the
   * parent can call the IPC and refresh navigation. In a peer's window,
   * absent unless that peer takes Unbind from this machine.
   */
  onUnbindMessagingBinding?: (
    thread: NavigationThreadSummary,
    binding: MessagingThreadBindingSummary,
  ) => Promise<void>;
};

/**
 * Lens order. Attention leads: it is the only lens that reports state rather
 * than just ordering threads, so it is the first thing read on the row and
 * the one worth glancing at without opening.
 */
// One empty list, so a render with nothing starting hands the lists the same
// array and their effects keyed on it stay put.
const NO_STARTING_THREADS: PendingLaunchpadCreation[] = [];

/** The list's reads still in flight: stale pages and pages whose rows have not landed. */
function outstandingListReads(
  resources: Iterable<[string, { id: string; state: { stale?: boolean; error?: unknown } }]> | undefined,
  pagesAwaitingRows: readonly string[] | undefined,
): string[] {
  const reads: string[] = [];
  for (const [, resource] of resources ?? []) {
    // The Drafts card's off-lens counts are no part of the list.
    if (resource.state.stale && !resource.state.error && !resource.id.startsWith(DRAFT_REACTIONS_RESOURCE_PREFIX)) {
      reads.push(resource.id);
    }
  }
  return pagesAwaitingRows ? [...reads, ...pagesAwaitingRows] : reads;
}
/**
 * Stands for this machine among the peers the sub-thread worktree list asks,
 * when the parent runs elsewhere. `isFederationInstanceId` admits no colon.
 */
const SUBTHREAD_THIS_MACHINE = ":this-machine";

const BROWSE_MODES = [
  "attention",
  "drafts",
  "inbox",
  "recents",
  "directories",
] as const satisfies readonly BrowseMode[];

// Each lens tab renders as an icon only, so these labels are no longer visible
// text — they are the tab's accessible name and the first line of its tooltip.
const browseModeLabels = {
  attention: "Attention",
  drafts: "Drafts",
  inbox: "Updated",
  recents: "Created",
  directories: "Directories",
} satisfies Record<BrowseMode, string>;

// The label over a ⌘K-jumped thread's visiting row (see RecentsList). Updated
// and Created hold every thread but load a page at a time, so a thread with
// no row there is further down, not absent.
const visitingThreadLabels = {
  attention: "Not in Attention",
  drafts: "Not in Drafts",
  inbox: "Further down",
  recents: "Further down",
  directories: undefined,
} satisfies Record<BrowseMode, string | undefined>;

// Attention is absent: it renders its two live indicators instead of an icon.
// Typed as `ComponentType`, not `(props) => ReactElement`: every icon is a
// `memo(...)` exotic component, which is a valid element type but not a
// callable function.
const browseModeIcons = {
  drafts: DraftIcon,
  inbox: HistoryIcon,
  recents: CalendarPlusIcon,
  directories: FolderIcon,
} satisfies Record<Exclude<BrowseMode, "attention">, ComponentType<IconProps>>;

// Nothing on the tab spells out what the lens shows now that the labels are
// gone, so its lens card carries the name (the eyebrow) and this line under
// it. Attention's caption lives with its counts in `AttentionLensTab`.
const browseModeCaptions = {
  drafts: "Threads with a reply you started and never sent",
  inbox: "All threads, most recently updated first",
  recents: "All threads, newest created first",
  directories: "Threads grouped by linked Git directory",
} satisfies Record<Exclude<BrowseMode, "attention">, string>;

/**
 * The Drafts tab's count, for the tooltip and the accessible name.
 *
 * Counts *threads*, not drafts, and says so: a launchpad draft is equally
 * unsent but belongs to a directory rather than a thread, so this lens cannot
 * show it and the count must not imply it did.
 *
 * Deliberately does NOT contain the word "reply" — the wording the visible
 * empty state uses. Playwright's `getByLabel` is a substring match and 31 specs
 * drive the composer with `getByLabel("Reply")`, so a singular "1 unsent reply"
 * on this tab turned every one of them into a strict-mode violation the moment
 * a thread had a draft. Same trap the unsent-draft chip hit; see "E2E Locator
 * Hygiene Around Global Chrome" in apps/desktop/AGENTS.md.
 */
/** A directory row as the project a peer should open. */
function federationProjectDirectory(
  directory: NavigationDirectorySummary,
): FederationProjectDirectory {
  return {
    kind: directory.kind,
    label: formatDirectoryDisplayLabel(directory) ?? directory.label,
    ...(directory.path !== undefined ? { path: directory.path } : {}),
    ...(directory.checkoutPaths ? { checkoutPaths: directory.checkoutPaths } : {}),
    ...(directory.repositoryKey !== undefined
      ? { repositoryKey: directory.repositoryKey }
      : {}),
    ...(directory.repositoryKeys !== undefined
      ? { repositoryKeys: directory.repositoryKeys }
      : {}),
  };
}

function formatDraftThreadCount(count: number): string {
  if (count === 0) return "No threads with unsent drafts";
  if (count === 1) return "1 thread with an unsent draft";
  return `${count} threads with unsent drafts`;
}

// The line a thread lens's tooltip gains while no threads exist to show.
const NO_THREADS_TOOLTIP_LINE = "No threads yet";

const attentionScopeEmptyMessages: Record<NavigationAttentionScope, string> = {
  active: "Nothing in progress.",
  "active-local": "Nothing in progress here.",
  "active-remote": "Nothing in progress elsewhere.",
  review: "Nothing to review.",
  approval: "No approvals needed.",
  input: "No input needed.",
  question: "No open questions.",
  failed: "No failed turns.",
  held: "No held messages.",
  delivery: "No deliveries to review.",
  blocked: "Nothing waiting on you.",
  waiting: "Nothing waiting to continue.",
};

/**
 * The lenses that draw pin order: each project's pins in Directories, and the
 * Pinned group in Updated and Created while pinned threads sit on top. There
 * a pin moves a row and Move Up/Down, Keep at Top and ⌘⇧↑/↓ mean something;
 * with the setting off, both are pure time sorts.
 */
function lensShowsPinOrder(mode: BrowseMode, pinnedThreadsOnTop: boolean): boolean {
  return mode === "directories" || lensHasPinnedGroup(mode, pinnedThreadsOnTop);
}

/**
 * Whether a thread can go to another machine from here: one this window owns,
 * on any backend. A peer's row belongs to its owner, a native sub-agent to
 * its parent, and a thread that already moved points at its continuation.
 */
function canSendThreadToMachine(thread: NavigationThreadSummary): boolean {
  return !thread.federation && !thread.codexNativeSubAgent && !thread.archivedAt && !thread.lock?.continuation;
}

/**
 * One thread opens Send to Another Machine; a selection opens Move Work to
 * Another Machine with exactly those threads. False when any cannot go.
 */
function sendThreadsToMachine(
  threads: readonly NavigationThreadSummary[],
  onSend: ((thread: NavigationThreadSummary) => void) | undefined,
): boolean {
  if (!onSend || !threads.length || !threads.every(canSendThreadToMachine)) return false;
  if (threads.length === 1) onSend(threads[0]!);
  else openEvacuation({ threadKeys: threads.map(threadSummaryIdentityKey) });
  return true;
}

function formatThreadCount(count: number): string {
  return `${count} ${count === 1 ? "Thread" : "Threads"}`;
}

function formatDirectoryCount(count: number): string {
  return `${count} ${count === 1 ? "Directory" : "Directories"}`;
}

function uniqueContextMenuValues(
  values: Array<string | undefined>,
): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

export function Sidebar(props: SidebarProps) {
  // These are post-commit events. Render-time readers retain their original
  // identities and remain ordinary memo dependencies. Optional capability
  // changes still reach the content, while events use the latest closure.
  const events = {
    onSelectPendingLaunchpad: useStableRowCallback(props.onSelectPendingLaunchpad),
    onDetachSubthreadDraft: useStableRowCallback(props.onDetachSubthreadDraft),
    onCreateThread: useEventCallback(props.onCreateThread),
    onCreateThreadWithoutDirectory: useStableRowCallback(props.onCreateThreadWithoutDirectory),
    onCreateThreadOnFederationTarget: useStableRowCallback(props.onCreateThreadOnFederationTarget),
    onContinueAfter: useStableRowCallback(props.onContinueAfter),
    onAddProjectDirectory: useStableRowCallback(props.onAddProjectDirectory),
    onCreateSubthread: useStableRowCallback(props.onCreateSubthread),
    onForkThread: useStableRowCallback(props.onForkThread),
    onOpenAutomations: useStableRowCallback(props.onOpenAutomations),
    onOpenWorkflows: useStableRowCallback(props.onOpenWorkflows),
    onOpenThreadSearch: useStableRowCallback(props.onOpenThreadSearch),
    onSearchAllThreads: useStableRowCallback(props.onSearchAllThreads),
    onOpenLaunchpad: useEventCallback(props.onOpenLaunchpad),
    onOpenSettings: useStableRowCallback(props.onOpenSettings),
    onSelectThread: useEventCallback(props.onSelectThread),
    onThreadJumpOpenChange: useStableRowCallback(props.onThreadJumpOpenChange),
    onJumpToProject: useStableRowCallback(props.onJumpToProject),
    onJumpToThread: useStableRowCallback(props.onJumpToThread),
    onJumpToRemoteThread: useStableRowCallback(props.onJumpToRemoteThread),
    onRemoveRemoteThreadPin: useStableRowCallback(props.onRemoveRemoteThreadPin),
    onRemoveDirectory: useStableRowCallback(props.onRemoveDirectory),
    onOpenForgePermissions: useStableRowCallback(props.onOpenForgePermissions),
  };
  return <MemoSidebarContent {...props} {...events} />;
}

const EMPTY_DIRECTORY_KEYS: readonly string[] = [];

function useSidebarRowHandlers(
  props: SidebarProps,
  revealHoverStableSnapshot: <Revealed>(operation: () => Revealed) => Revealed,
  pinnedThreadsOnTop: boolean,
  pinnedGroupShown: boolean,
) {
  const releasedOpenLaunchpad = useRevealListChange(
    revealHoverStableSnapshot,
    props.onOpenLaunchpad,
  );
  const releasedReorderDirectoryPins = useRevealListChange(
    revealHoverStableSnapshot,
    props.onReorderDirectoryPins,
  );
  const releasedReorderThreadPins = useRevealListChange(
    revealHoverStableSnapshot,
    props.onReorderThreadPins,
  );
  const releasedSetDirectoryPin = useRevealListChange(
    revealHoverStableSnapshot,
    props.onSetDirectoryPin,
  );
  const releasedSetDirectoryThreadsCollapsed = useRevealListChange(
    revealHoverStableSnapshot,
    props.onSetDirectoryThreadsCollapsed,
  );
  const releasedSetDirectorySettledCollapsed = useRevealListChange(
    revealHoverStableSnapshot,
    props.onSetDirectorySettledCollapsed,
  );
  const releasedSetDirectorySnoozedCollapsed = useRevealListChange(
    revealHoverStableSnapshot,
    props.onSetDirectorySnoozedCollapsed,
  );
  const releasedSetSubthreadsCollapsed = useRevealListChange(
    revealHoverStableSnapshot,
    props.onSetSubthreadsCollapsed,
  );
  // Directories and a lens with a Pinned group are the ones whose pin action
  // moves a row (into or out of the group), so they have to reveal the
  // result. Elsewhere pins render in place and the freeze must survive the
  // write. One stable wrapper spanning both, rather than a lens-dependent
  // identity: a row's `memo` cannot bail out past a handler that changes
  // when the lens does.
  //
  // A pin also opens a closed Pinned group: selection follows the thread
  // into the group, and a closed group would hide the selected row.
  function revealPinChange<Result>(operation: () => Result): Result {
    return lensShowsPinOrder(props.browseMode, pinnedThreadsOnTop)
      ? revealHoverStableSnapshot(operation)
      : operation();
  }
  const setThreadPin = useStableRowCallback(
    props.onSetThreadPin
      ? (thread: NavigationThreadSummary, pinned: boolean): Promise<void> => {
          if (pinned && pinnedGroupShown && props.pinnedGroupCollapsed) {
            props.onSetPinnedGroupCollapsed?.(false);
          }
          return revealPinChange(() => props.onSetThreadPin!(thread, pinned));
        }
      : undefined,
  );
  const releasedUpdateSubthreadOrder = useRevealListChange(
    revealHoverStableSnapshot,
    props.onUpdateSubthreadOrder,
  );
  // A drop on a row. The tray the thread lands in opens, so the drop shows
  // where the thread went rather than making it vanish. A refused drop
  // closes it again. Resolves the owner's answer, so a drop can follow up.
  const nestThread = useRevealListChange(
    revealHoverStableSnapshot,
    props.onSetThreadParent
      ? (thread: NavigationThreadSummary, parent: NavigationThreadSummary): Promise<boolean | void> => {
          const setCollapsed = parent.subthreadsCollapsed === true
            ? props.onSetSubthreadsCollapsed
            : undefined;
          void setCollapsed?.(parent, false);
          return props.onSetThreadParent!(thread, parent.id, parent.source, !parent.federation).then((saved) => {
            if (saved === false) void setCollapsed?.(parent, true);
            return saved;
          });
        }
      : undefined,
  );
  // The row callbacks this component only forwards. (`onDetachPullRequest`
  // is absent: the rows get this component's own `detachPullRequests`, which
  // owns the confirmation dialog and is already stable.) They are stable in the
  // app today because `App` happens to supply stable references, and that is
  // not a contract a memoized row should rest on — the row's bail-out must
  // hold whatever an ancestor does with its own arrows.
  const forwardedPrefetchPullRequests = useStableRowCallback(
    props.onPrefetchPullRequests,
  );
  const forwardedPrefetchGitWorkingState = useStableRowCallback(
    props.onPrefetchGitWorkingState,
  );
  const forwardedPrefetchTranscript = useStableRowCallback(
    props.onPrefetchTranscript,
  );
  const forwardedRevealSelectedThreadComplete = useStableRowCallback(
    props.onRevealSelectedThreadComplete,
  );
  const forwardedSetThreadReaction = useStableRowCallback(
    props.onSetThreadReaction,
  );
  const forwardedUnbindMessagingBinding = useStableRowCallback(
    props.onUnbindMessagingBinding,
  );
  // Every member is permanently stable, so the object itself needs no memo —
  // nothing reads its identity, only the handlers it carries. Each one is
  // `undefined` exactly when its operation is, because presence is what the
  // lists read to decide whether to render the affordance at all.
  const hoverReleasedListHandlers = {
    openLaunchpad: releasedOpenLaunchpad,
    reorderDirectoryPins: releasedReorderDirectoryPins,
    reorderThreadPins: releasedReorderThreadPins,
    setDirectoryPin: releasedSetDirectoryPin,
    setDirectoryThreadsCollapsed: releasedSetDirectoryThreadsCollapsed,
    setDirectorySettledCollapsed: releasedSetDirectorySettledCollapsed,
    setDirectorySnoozedCollapsed: releasedSetDirectorySnoozedCollapsed,
    setSubthreadsCollapsed: releasedSetSubthreadsCollapsed,
    setThreadPin,
    nestThread,
    updateSubthreadOrder: releasedUpdateSubthreadOrder,
  };
  return {
    hoverReleasedListHandlers,
    revealPinChange,
    forwardedPrefetchPullRequests,
    forwardedPrefetchGitWorkingState,
    forwardedPrefetchTranscript,
    forwardedRevealSelectedThreadComplete,
    forwardedSetThreadReaction,
    forwardedUnbindMessagingBinding,
  };
}

const MemoSidebarContent = memo(SidebarContent);

/**
 * Where the machine menu hangs from a project index name's machine button:
 * from the pair's "+", so it reads as the pair's menu, opening rightward
 * over the list.
 */
function projectIndexMenuPosition(anchor: HTMLElement): ThreadContextMenuPosition {
  const rect = anchor.getBoundingClientRect();
  const plus = anchor.parentElement?.querySelector("button")?.getBoundingClientRect() ?? rect;
  return {
    x: plus.left,
    y: rect.bottom + 4,
    anchorTop: rect.top,
    anchorLeft: plus.left,
    anchorRight: rect.right,
  };
}

/**
 * The project index's actions, which are its project header's: the hover
 * card, the "+" and the machine chevron. The machine menu is shared, so this
 * also says which opener shows it as open, the index's chevron or the
 * header's.
 */
function useProjectIndexActions(
  directories: readonly NavigationDirectorySummary[],
  projectCardRef: RefObject<ProjectHeaderCardHandle | null>,
  startHere: (directory: NavigationDirectorySummary) => void,
  openMachineMenu: (
    directory: NavigationDirectorySummary,
    position: ThreadContextMenuPosition,
    fromIndex?: boolean,
  ) => void,
  hasPeers: boolean,
  openMenu: { directoryKey: string; fromIndex?: boolean } | undefined,
) {
  const directoryFor = useEventCallback((key: string) =>
    directories.find((directory) => directory.key === key));
  const projectCard = useMemo(() => ({
    enter: (key: string, target: HTMLElement): boolean => {
      const card = projectCardRef.current;
      const directory = directoryFor(key);
      if (!card || !directory || !card.applies(directory)) return false;
      card.enter(target, directory);
      return true;
    },
    leave: (target: HTMLElement): void => projectCardRef.current?.leave(target),
    hide: (): void => projectCardRef.current?.hide(),
  }), [directoryFor, projectCardRef]);
  const onNewThread = useEventCallback((key: string): void => {
    const directory = directoryFor(key);
    if (directory) startHere(directory);
  });
  const onOpenMachineMenu = useEventCallback((key: string, anchor: HTMLElement): void => {
    const directory = directoryFor(key);
    if (directory) openMachineMenu(directory, projectIndexMenuPosition(anchor), true);
  });
  const fromIndex = openMenu?.fromIndex === true;
  return {
    projectCard,
    onNewThread,
    onOpenMachineMenu: hasPeers ? onOpenMachineMenu : undefined,
    machineMenuKey: fromIndex ? openMenu?.directoryKey : undefined,
    headerMenuKey: fromIndex ? undefined : openMenu?.directoryKey,
  };
}

type SidebarPageStateResult = {
  visibleKeys: string[];
  order: ReturnType<typeof readNavigationPresentationOrder>;
  attentionReactionFacets: readonly NavigationReactionFacet[];
  lensReactionFacets: readonly NavigationReactionFacet[];
};

type SidebarPageStateCache = {
  pagesById: Map<string, unknown>;
  allMachines: boolean;
  allMachinesThreads: NavigationThreadSummary[] | undefined;
  allMachinesDirectories: SidebarProps["directories"] | undefined;
  allMachinesThreadParents: SidebarProps["allMachinesThreadParents"];
  allMachinesDirectoryFilter: SidebarProps["directoryFilter"];
  browseMode: SidebarProps["browseMode"];
  pinnedGroupShown: boolean;
  rowsByKey: Map<string, NavigationThreadSummary>;
  attentionScope: SidebarProps["attentionScope"];
  reactionFilter: SidebarProps["reactionFilter"];
  snoozeClockNow: SidebarProps["snoozeClockNow"];
  approvalRequestThreadKeys: SidebarProps["approvalRequestThreadKeys"];
  inputRequestThreadKeys: SidebarProps["inputRequestThreadKeys"];
  draftThreadKeys: SidebarProps["draftThreadKeys"];
  result: SidebarPageStateResult;
};

function computeSidebarPageState(params: {
  prev: SidebarPageStateCache | undefined;
  resources: SidebarProps["pagedNavigation"] extends { resources: infer R } | undefined ? R | undefined : undefined;
  isAllMachines: boolean;
  threadParents: SidebarProps["allMachinesThreadParents"];
  directoryFilter: SidebarProps["directoryFilter"];
  directories: SidebarProps["directories"];
  threads: NavigationThreadSummary[];
  browseMode: SidebarProps["browseMode"];
  pinnedGroupShown: boolean;
  rowsByKey: Map<string, NavigationThreadSummary>;
  attentionScope: SidebarProps["attentionScope"];
  reactionFilter: SidebarProps["reactionFilter"];
  snoozeClockNow: SidebarProps["snoozeClockNow"];
  approvalRequestThreadKeys: SidebarProps["approvalRequestThreadKeys"];
  inputRequestThreadKeys: SidebarProps["inputRequestThreadKeys"];
  draftThreadKeys: SidebarProps["draftThreadKeys"];
}): SidebarPageStateCache {
  const {
    prev,
    resources,
    isAllMachines,
    threadParents,
    directoryFilter,
    directories,
    threads,
    browseMode,
    pinnedGroupShown,
    rowsByKey,
    attentionScope,
    reactionFilter,
    snoozeClockNow,
    approvalRequestThreadKeys,
    inputRequestThreadKeys,
    draftThreadKeys,
  } = params;
  let pagesSame = Boolean(
    prev
    && prev.allMachines === isAllMachines
    && (!isAllMachines || (prev.allMachinesThreads === threads && prev.allMachinesDirectories === directories
      && prev.allMachinesThreadParents === threadParents && prev.allMachinesDirectoryFilter === directoryFilter))
    && prev.browseMode === browseMode
    && prev.pinnedGroupShown === pinnedGroupShown
    && prev.rowsByKey === rowsByKey
    && prev.attentionScope === attentionScope
    && prev.reactionFilter === reactionFilter
    && prev.snoozeClockNow === snoozeClockNow
    && prev.approvalRequestThreadKeys === approvalRequestThreadKeys
    && prev.inputRequestThreadKeys === inputRequestThreadKeys
    && prev.draftThreadKeys === draftThreadKeys
    && prev.pagesById.size === (resources?.size ?? 0),
  );
  if (pagesSame && prev && resources) {
    for (const [id, resource] of resources) {
      if (!prev.pagesById.has(id) || prev.pagesById.get(id) !== resource.state.page) {
        pagesSame = false;
        break;
      }
    }
  }
  if (pagesSame && prev) {
    return prev;
  }
  const pagesById = new Map<string, unknown>();
  if (resources) {
    for (const [id, resource] of resources) {
      pagesById.set(id, resource.state.page);
    }
  }
  const scopedResources = [...resources?.values() ?? []]
    .filter((resource) => browseMode === "drafts" ? resource.id.startsWith("drafts:")
      : resource.id === "lens" || (pinnedGroupShown && resource.id === PINNED_GROUP_RESOURCE_ID));
  const keys = new Set<string>();
  const entryNeedsInputByKey = new Map<string, boolean>();
  const entryHasOpenQuestionByKey = new Map<string, boolean>();
  const truncatedReactionKeys = new Set<string>();
  if (isAllMachines && !resources) {
    for (const thread of threads) {
      const key = threadSummaryIdentityKey(thread);
      keys.add(key);
      if ((thread as { needsInput?: boolean }).needsInput === true) entryNeedsInputByKey.set(key, true);
      if (thread.hasOpenQuestion === true) entryHasOpenQuestionByKey.set(key, true);
    }
  } else {
    for (const resource of scopedResources) {
      for (const entry of resource.state.page?.entries ?? []) {
        const key = navigationThreadSelectionKey(entry.row.ref);
        keys.add(key);
        if (entry.row.needsInput === true) entryNeedsInputByKey.set(key, true);
        if (entry.row.hasOpenQuestion === true) entryHasOpenQuestionByKey.set(key, true);
        if (entry.row.reactionsTruncated === true && browseMode !== "drafts") truncatedReactionKeys.add(key);
      }
    }
  }
  const inScope = (key: string) => {
    const row = rowsByKey.get(key);
    if (!row || isSettledThread(row)) return false;
    if (!attentionScope) return true;
    if (attentionScope === "approval" || attentionScope === "input") return true;
    const needsInput = entryNeedsInputByKey.get(key) === true
      || approvalRequestThreadKeys?.[key] === true
      || inputRequestThreadKeys?.[key] === true;
    const hasOpenQuestion = entryHasOpenQuestionByKey.get(key) === true || row.hasOpenQuestion === true;
    return navigationThreadInAttentionScope(row, attentionScope, {
      ...(snoozeClockNow !== undefined ? { now: snoozeClockNow } : {}),
      needsInput,
      hasOpenQuestion,
    });
  };
  const scopedKeys = [...keys].filter(inScope);
  const indexPage = resources?.get("directory-index")?.state.page;
  const ownerFacets = indexPage?.attentionReactionFacets;
  const ownerLensFacets = indexPage?.lensReactionFacets;
  const visibleKeys = reactionFilter
    ? scopedKeys.filter((key) => (browseMode !== "drafts" || draftThreadKeys?.[key] === true)
      && (truncatedReactionKeys.has(key)
        || passesNavigationReactionFilter(rowsByKey.get(key)?.reactions, reactionFilter)))
    : scopedKeys;
  const order = isAllMachines && !resources
    ? buildAllMachinesPresentationOrder({
        directories,
        lensKeys: visibleKeys,
        rowsByKey,
        threadParents: threadParents ?? NO_THREAD_PARENTS,
        flatDirectories: normalizeNavigationThreadFilter(directoryFilter) !== undefined,
        now: snoozeClockNow ?? Date.now(),
      })
    : readNavigationPresentationOrder(resources ?? new Map());
  const kept = visibleKeys === scopedKeys ? undefined : new Set(visibleKeys);
  const result: SidebarPageStateResult = {
    visibleKeys,
    order: kept ? promoteChildrenOfFilteredParents(order, new Set(scopedKeys.filter((key) => !kept.has(key))),
      scopedResources.map((resource) => resource.id)) : order,
    attentionReactionFacets: ownerFacets ?? (browseMode === "attention"
      ? countNavigationReactionFacets(scopedKeys.map((key) => rowsByKey.get(key)?.reactions)) : NO_REACTION_FACETS),
    lensReactionFacets: ownerLensFacets ?? (browseMode === "inbox" || browseMode === "recents"
      ? countNavigationReactionFacets(scopedKeys.map((key) => rowsByKey.get(key)?.reactions)) : NO_REACTION_FACETS),
  };
  return {
    pagesById,
    allMachines: isAllMachines,
    allMachinesThreads: isAllMachines ? threads : undefined,
    allMachinesDirectories: isAllMachines ? directories : undefined,
    allMachinesThreadParents: threadParents,
    allMachinesDirectoryFilter: directoryFilter,
    browseMode,
    pinnedGroupShown,
    rowsByKey,
    attentionScope,
    reactionFilter,
    snoozeClockNow,
    approvalRequestThreadKeys,
    inputRequestThreadKeys,
    draftThreadKeys,
    result,
  };
}

function buildSidebarProjectIndexEntries(params: {
  projectIndexEnabled: boolean;
  directoryFilter: NavigationThreadFilter | undefined;
  effectiveFilterMatches: SidebarProps["allMachinesFilterMatches"];
  indexSelectedItemKey: string | undefined;
  directories: readonly NavigationDirectorySummary[];
  renderedDirectories: readonly NavigationDirectorySummary[];
  selectedThreadDirectoryKeys: readonly string[] | undefined;
}): {
  projectIndexEntries: ProjectIndexEntry[];
  unmatchedProjectIndexEntries: ProjectIndexEntry[];
} {
  if (!params.projectIndexEnabled) {
    return { projectIndexEntries: [], unmatchedProjectIndexEntries: [] };
  }
  const selectedKeys = new Set(params.selectedThreadDirectoryKeys);
  const allProjects = params.directories.filter(
    (directory) => !isSubthreadLaunchpadKey(directory.key),
  );
  const sourceProjects = params.directoryFilter && params.effectiveFilterMatches
    ? allProjects
    : params.renderedDirectories.filter((directory) => !isSubthreadLaunchpadKey(directory.key));
  const pinned = sourceProjects.filter(isPinnedDirectory).sort(comparePinnedDirectories);
  const unpinned = sourceProjects.filter((directory) => !isPinnedDirectory(directory));
  const federationViewer = isFederationViewerWindow();
  const toEntry = (directory: NavigationDirectorySummary, matchCount?: number): ProjectIndexEntry => ({
    key: directory.key,
    label: formatDirectoryDisplayLabel(directory) ?? directory.label,
    containsSelection:
      params.indexSelectedItemKey === buildLaunchpadSelectionKey(directory.key)
      || selectedKeys.has(directory.key),
    ...projectTurnMarks(directory.counts, federationViewer),
    review: (directory.counts?.review ?? 0) > 0,
    ...(matchCount !== undefined ? { matchCount } : {}),
    ...(isProjectForgeActivityPaused(directory) ? { forgeActivityPaused: true } : {}),
    ...(isPinnedDirectory(directory) ? { pinned: true } : {}),
    ...(isPinnableDirectoryKind(directory) ? { movable: true } : {}),
    ...(directory.localAvailability === "unconfigured"
      ? { launch: "remote" as const }
      : {
          launch: "local" as const,
          ...(hasPendingLaunchpadState(directory) ? { launchpadDraft: true } : {}),
        }),
  });
  const ordered = [...pinned, ...unpinned];
  if (params.directoryFilter && params.effectiveFilterMatches) {
    const matched: ProjectIndexEntry[] = [];
    const unmatched: ProjectIndexEntry[] = [];
    for (const directory of ordered) {
      if (params.effectiveFilterMatches.keys.has(directory.key)) {
        matched.push(toEntry(directory, params.effectiveFilterMatches.countByKey.get(directory.key)));
      } else {
        unmatched.push(toEntry(directory));
      }
    }
    return { projectIndexEntries: matched, unmatchedProjectIndexEntries: unmatched };
  }
  return {
    projectIndexEntries: ordered.map((directory) => toEntry(directory)),
    unmatchedProjectIndexEntries: [],
  };
}

function SidebarDirectoriesFilterControls(props: {
  sidebarProps: SidebarProps;
  directoryFilter: NavigationThreadFilter | undefined;
  directoriesTabRef: RefObject<HTMLButtonElement | null>;
  openFilterDialogRef: RefObject<((trigger: HTMLElement | null) => void) | null>;
  effectiveFilterMatches: SidebarProps["allMachinesFilterMatches"];
  ownerCounts: NavigationCounts | undefined;
  effectiveLensReactionFacets: readonly NavigationReactionFacet[];
  keybindings: ReturnType<typeof useKeybindings>;
}) {
  const sp = props.sidebarProps;
  const [filterDialogOpen, setFilterDialogOpen] = useState(false);
  const filterDialogReturnFocusRef = useRef<HTMLElement | null>(null);
  props.openFilterDialogRef.current = (trigger) => {
    filterDialogReturnFocusRef.current = trigger;
    setFilterDialogOpen(true);
  };
  const lastFilterDialogRequestRef = useRef(sp.directoryFilterDialogRequest ?? 0);
  useEffect(() => {
    const req = sp.directoryFilterDialogRequest ?? 0;
    if (req > lastFilterDialogRequestRef.current) {
      lastFilterDialogRequestRef.current = req;
      filterDialogReturnFocusRef.current = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : props.directoriesTabRef.current;
      setFilterDialogOpen(true);
    }
  }, [sp.directoryFilterDialogRequest, props.directoriesTabRef]);
  const showStrip = Boolean(
    (props.directoryFilter && sp.onDirectoryFilterChange)
    || (sp.allMachines && sp.machineFilter?.include?.length),
  );
  return (
    <>
      {showStrip ? (
        <DirectoriesFilterStrip
          filter={props.directoryFilter}
          machineFilter={sp.machineFilter}
          machines={sp.allMachinesList}
          matches={props.effectiveFilterMatches}
          stateCounts={props.ownerCounts?.threadStates}
          gitCounts={props.ownerCounts?.threadGitStates}
          facets={props.effectiveLensReactionFacets}
          onChange={(next) => sp.onDirectoryFilterChange?.(next)}
          onMachineFilterChange={sp.onMachineFilterChange}
          onOpenFilterDialog={sp.onDirectoryFilterChange ? (trigger) => {
            filterDialogReturnFocusRef.current = trigger;
            setFilterDialogOpen(true);
          } : undefined}
          onFocusDirectoriesTab={() => props.directoriesTabRef.current?.focus()}
        />
      ) : null}
      {sp.onDirectoryFilterChange ? (
        <DirectoriesFilterDialog
          open={filterDialogOpen}
          onClose={() => setFilterDialogOpen(false)}
          returnFocusTo={filterDialogReturnFocusRef.current}
          counts={{
            activeLocal: props.ownerCounts?.threadStates?.active ?? 0,
            review: props.ownerCounts?.threadStates?.review ?? 0,
            approval: props.ownerCounts?.threadStates?.approval,
            input: props.ownerCounts?.threadStates?.input,
            question: props.ownerCounts?.threadStates?.question,
            failed: props.ownerCounts?.threadStates?.failed,
            held: props.ownerCounts?.threadStates?.held,
            delivery: props.ownerCounts?.threadStates?.delivery,
            blocked: props.ownerCounts?.threadStates?.blocked,
            waiting: props.ownerCounts?.threadStates?.waiting,
            unknownLocal: !props.ownerCounts?.threadStates,
            unknownReview: !props.ownerCounts?.threadStates,
          }}
          gitCounts={props.ownerCounts?.threadGitStates}
          partialCounts={sp.allMachinesPartialCounts}
          note={sp.allMachinesFilterCardNote}
          title={browseModeLabels.directories}
          caption={
            sp.allMachines
              ? "Projects on every machine, grouped by repository"
              : browseModeCaptions.directories
          }
          footer={withChordHint(
            `Show All ${browseModeLabels.directories}`,
            chordLabelFor(props.keybindings, LENS_KEYBINDING_ACTIONS.directories),
          )}
          filter={props.directoryFilter}
          reactions={{
            facets: props.effectiveLensReactionFacets,
            filter: props.directoryFilter?.reactions,
            onChange: (reactions) =>
              sp.onDirectoryFilterChange?.(
                normalizeNavigationThreadFilter({ ...props.directoryFilter, reactions }),
              ),
          }}
          onChange={(next) => {
            if (sp.browseMode !== "directories") sp.onBrowseModeChange("directories");
            sp.onDirectoryFilterChange?.(next);
          }}
        />
      ) : null}
    </>
  );
}

function SidebarMasthead(props: {
  sidebarProps: SidebarProps;
  federationLabel?: string;
  keybindings: ReturnType<typeof useKeybindings>;
}) {
  const sp = props.sidebarProps;
  const isViewerWindow = Boolean(props.federationLabel || sp.allMachines);
  return (
    <header className="sidebar__masthead">
      <div className="sidebar__brand-group">
        <BrandLockup variant="sidebar" />
        {sp.allMachines ? <AllMachinesTag /> : null}
      </div>

      <div className="sidebar__masthead-actions">
        {isViewerWindow ? null : sp.mastheadVoiceControl}
        <MastheadActionButton
          ariaLabel="Search threads"
          tooltipText={[
            withChordHint("Quick Thread List Search", chordLabelFor(props.keybindings, "navigation.jump_to_thread")),
            withChordHint("Open Search All", chordLabelFor(props.keybindings, "navigation.search_threads")),
            `${withChordHint("Context Search", chordLabelFor(props.keybindings, "navigation.find"))} — Thread List in sidebar, Thread Chat elsewhere`,
          ].join("\n")}
          ariaPressed={sp.threadSearchActive}
          className={`sidebar__icon-button${sp.threadSearchActive ? " is-active" : ""}`}
          onClick={sp.onOpenThreadSearch}
        >
          <SearchIcon size={16} aria-hidden />
        </MastheadActionButton>
        {isViewerWindow ? null : sp.mastheadNotificationsControl}
        {isViewerWindow ? null : (
          <AutomationsButton
            active={sp.automationsActive}
            className="sidebar__masthead-automations"
            schedulingStatus={sp.automationsSchedulingStatus}
            onClick={sp.onOpenAutomations}
          />
        )}
        {isViewerWindow ? null : (
          <MastheadActionButton
            ariaLabel="Open settings"
            ariaPressed={sp.settingsActive}
            className={`sidebar__icon-button sidebar__masthead-settings${sp.settingsActive ? " is-active" : ""}`}
            onClick={sp.onOpenSettings}
          >
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>
          </MastheadActionButton>
        )}
        <NewThreadButton
          addingProjectDirectory={sp.addingProjectDirectory}
          creatingThread={Boolean(sp.creatingThread)}
          directoryLabel={sp.newThreadDirectoryLabel}
          onAddProjectDirectory={sp.onAddProjectDirectory}
          onCreateThread={() => sp.onCreateThread()}
          onCreateThreadWithoutDirectory={sp.onCreateThreadWithoutDirectory}
          onCreateThreadOnTarget={sp.onCreateThreadOnFederationTarget}
          remoteTargets={sp.newThreadFederationTargets}
          remoteProjectActions={sp.remoteProjectActions}
        />
      </div>
    </header>
  );
}

function useSidebarProjectIndexState(params: {
  props: SidebarProps;
  directoryFilter: NavigationThreadFilter | undefined;
  effectiveFilterMatches: SidebarProps["allMachinesFilterMatches"];
  renderedDirectories: readonly NavigationDirectorySummary[];
  threadBrowserRef: RefObject<HTMLElement | null>;
  releaseHoverStableForJump: () => void;
  setProjectReveal: (reveal: ProjectRevealRequest | undefined) => void;
}) {
  const { props, directoryFilter, effectiveFilterMatches, renderedDirectories } = params;
  const projectIndexEnabled = Boolean(
    props.onProjectIndexHiddenChange && props.onProjectIndexWidthChange,
  );
  const selectedThreadDirectoryKeys = props.selectedThreadDirectoryKeys;
  const indexSelectedItemKey = props.selectedItemKey;
  const { projectIndexEntries, unmatchedProjectIndexEntries } = useMemo(
    () => buildSidebarProjectIndexEntries({
      projectIndexEnabled,
      directoryFilter,
      effectiveFilterMatches,
      indexSelectedItemKey,
      directories: props.directories,
      renderedDirectories,
      selectedThreadDirectoryKeys,
    }),
    [
      directoryFilter,
      effectiveFilterMatches,
      indexSelectedItemKey,
      projectIndexEnabled,
      props.directories,
      renderedDirectories,
      selectedThreadDirectoryKeys,
    ],
  );
  const projectIndexShown = projectIndexEnabled
    && !props.projectIndexHidden
    && (projectIndexEntries.length + unmatchedProjectIndexEntries.length) >= 2;
  const projectIndexEntryCount = projectIndexEntries.length;
  const projectIndexUnavailableReason = useCallback((): string | undefined => {
    if (projectIndexEntryCount < 2) return "Shown with two or more projects";
    const pane = params.threadBrowserRef.current?.querySelector(".project-index-pane");
    if (pane && getComputedStyle(pane).display === "none") {
      return "Widen the sidebar to show it";
    }
    return undefined;
  }, [params.threadBrowserRef, projectIndexEntryCount]);
  const onBrowseModeChange = props.onBrowseModeChange;
  const { releaseHoverStableForJump, setProjectReveal } = params;
  const jumpToProject = useCallback((key: string) => {
    releaseHoverStableForJump();
    if (props.browseMode !== "directories") onBrowseModeChange("directories");
    setProjectReveal({ key, jump: true });
  }, [onBrowseModeChange, props.browseMode, releaseHoverStableForJump, setProjectReveal]);
  return {
    projectIndexEnabled,
    projectIndexEntries,
    unmatchedProjectIndexEntries,
    projectIndexShown,
    projectIndexUnavailableReason,
    jumpToProject,
  };
}

function useSidebarDockedThread(params: {
  props: SidebarProps;
  selectedItemKey: string | undefined;
  presentedByKey: Map<string, NavigationThreadSummary>;
  navigationThreadByKey: Map<string, NavigationThreadSummary>;
  renderedThreads: readonly NavigationThreadSummary[];
}) {
  const { props, selectedItemKey, presentedByKey, navigationThreadByKey, renderedThreads } = params;
  const browseMode = props.browseMode;
  const [jumpedThread, setJumpedThread] = useState<NavigationThreadSummary>();
  const jumpedThreadKey = jumpedThread ? threadSummaryIdentityKey(jumpedThread) : undefined;
  const jumpSelectionRef = useRef(selectedItemKey);
  useEffect(() => {
    if (jumpSelectionRef.current === selectedItemKey) return;
    jumpSelectionRef.current = selectedItemKey;
    if (jumpedThreadKey && selectedItemKey !== jumpedThreadKey) setJumpedThread(undefined);
  }, [jumpedThreadKey, selectedItemKey]);
  const visitingCandidate = browseMode !== "directories" && jumpedThreadKey && jumpedThreadKey === selectedItemKey
    ? navigationThreadByKey.get(jumpedThreadKey) ?? jumpedThread
    : undefined;
  const visitingThread = visitingCandidate && !isSettledThread(visitingCandidate) ? visitingCandidate : undefined;
  const dockedThread = selectedItemKey
    ? presentedByKey.get(selectedItemKey) ?? navigationThreadByKey.get(selectedItemKey)
    : undefined;
  const dockedThreadProjectLabel = useEventCallback((directoryKey: string | undefined): string | undefined => {
    const key = directoryKey ?? props.selectedThreadDirectoryKeys?.[0];
    return (key ? props.directories.find((directory) => directory.key === key)?.label : undefined)
      ?? dockedThread?.linkedDirectories[0]?.label;
  });
  const dockedThreadAncestorKeys = useMemo(() => {
    const keys: string[] = [];
    for (let current = dockedThread; current?.parentThreadId;) {
      const parentKey = resolveThreadParentKey(current, navigationThreadByKey);
      if (!parentKey || keys.includes(parentKey)) {
        break;
      }
      keys.push(parentKey);
      current = navigationThreadByKey.get(parentKey);
    }
    return keys;
  }, [dockedThread, navigationThreadByKey]);
  const revealSelectedThread = props.onRevealSelectedThread;
  const onBrowseModeChange = props.onBrowseModeChange;
  const revealDockedThread = useEventCallback((): void => {
    const listedHere = browseMode === "directories"
      || [selectedItemKey, ...dockedThreadAncestorKeys].some((key) =>
        renderedThreads.some((thread) => threadSummaryIdentityKey(thread) === key));
    if (!listedHere) {
      onBrowseModeChange("directories");
    }
    revealSelectedThread?.();
  });
  return {
    setJumpedThread,
    visitingThread,
    dockedThread,
    dockedThreadProjectLabel,
    dockedThreadAncestorKeys,
    revealDockedThread,
  };
}

function SidebarContent(props: SidebarProps) {
  useNativeDragInteractionGuard();
  const pinnedThreadsOnTop = props.pinnedThreadsOnTop ?? true;
  const pinnedGroupShown = lensHasPinnedGroup(props.browseMode, pinnedThreadsOnTop);
  // Under the Pinned group the list is headed by its own tab's name and icon,
  // so the header reads as the lens the operator picked.
  const ListSectionIcon = pinnedGroupShown && props.browseMode !== "attention"
    ? browseModeIcons[props.browseMode] : undefined;
  const listSection = useMemo(
    () =>
      ListSectionIcon
        ? { title: browseModeLabels[props.browseMode], icon: <ListSectionIcon size={12} /> }
        : undefined,
    [ListSectionIcon, props.browseMode],
  );
  const federationLabel = readRendererFederationLabel();
  const federationTarget = readRendererFederationTarget();
  const copyableThreadUrl = (thread: NavigationThreadSummary): string => buildThreadUrl({
    backend: thread.source,
    threadId: thread.id,
    instanceId: resolveThreadOwnerFederationTarget(thread, federationTarget?.instanceId)?.instanceId,
  });
  const openThreadMaintenance = useContext(ThreadMaintenanceLauncherContext);
  const openArchiveSettled = useContext(ArchiveSettledLauncherContext);
  const dependencyIndicators = useThreadDependencyIndicatorsContext();
  const contextMenuRef = useRef<HTMLDivElement>(null);
  // What had focus when the thread context menu opened: the row's ⋮ button,
  // or wherever focus was for a right-click. Escape, Tab and a finished
  // action return focus here, and so does a dialog opened from the menu,
  // since the menu item that opened it is gone.
  const contextMenuOpenerRef = useRef<HTMLElement | null>(null);
  const directoryContextMenuRef = useRef<HTMLDivElement>(null);
  const directoryContextMenuOpenerRef = useRef<HTMLElement | null>(null);
  const directoryTargetMenuRef = useRef<HTMLDivElement>(null);
  const directoryTargetMenuOpenerRef = useRef<HTMLElement | null>(null);
  const subthreadDraftMenuRef = useRef<HTMLDivElement>(null);
  const subthreadDraftMenuOpenerRef = useRef<HTMLElement | null>(null);
  const federationThreadTargets = props.newThreadFederationTargets ?? [];
  // The machines the "New chat on" menu and sub-thread flyout list:
  // connected ones only. `federationThreadTargets` still names a parent's
  // machine when it is offline.
  const listedFederationThreadTargets = useMemo(
    () => listedFederationPeerTargets(props.newThreadFederationTargets ?? []),
    [props.newThreadFederationTargets],
  );
  const keybindings = useKeybindings();
  // A menu row's chord, drawn the way the native menu draws its own.
  const menuShortcut = (actionId: KeybindingActionId) => {
    const label = chordLabelFor(keybindings, actionId);
    return label === undefined ? null : (
      <span className="thread-context-menu__shortcut" aria-hidden="true">
        {label}
      </span>
    );
  };
  const sidebarRef = useRef<HTMLElement>(null);
  const handledRevealRequestRef = useRef(0);
  const selectedItemKey = props.selectedItemKey;
  const selectionAnchorKeyRef = useRef<string | undefined>(
    selectedItemKey,
  );
  const selectionAnchorDirectoryKeyRef = useRef<string | undefined>(undefined);
  const directorySelectionAnchorKeyRef = useRef<string | undefined>(undefined);
  const previousSelectedItemKeyRef = useRef<string | undefined>(
    selectedItemKey,
  );
  const [projectReveal, setProjectReveal] = useState<ProjectRevealRequest>();
  const [directoryRevealRequest, setDirectoryRevealRequest] = useState(0);
  const [threadBatch, setThreadBatch] = useState<{ itemKey?: string; keys: ReadonlySet<string> }>();
  const batchThreadKeys = threadBatch && threadBatch.itemKey === selectedItemKey ? threadBatch.keys : undefined;
  const defaultThreadActionKeys = useMemo(
    () => new Set(selectedItemKey ? [selectedItemKey] : []),
    [selectedItemKey],
  );
  const threadActionKeys = batchThreadKeys ?? defaultThreadActionKeys;
  const [selectedDirectoryKeys, setSelectedDirectoryKeys] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const [contextMenu, setContextMenu] = useState<
    | {
        requestedPosition: ThreadContextMenuPosition;
        position?: { x: number; y: number };
        pullRequest?: PrSummary;
        thread: NavigationThreadSummary;
        threads: NavigationThreadSummary[];
        /** The thread card's open icons past its row, from the card's ⋯. */
        openIn?: ThreadCardOpenIn;
        /** Hangs from the thread card's ⋮, over the card that stays up. */
        overCard?: boolean;
      }
    | undefined
  >();
  // The thread card's ⋮ menu, by its requested position, which a placed menu
  // keeps: told when that menu closes or another takes its place.
  const cardMenuRef = useRef<{ position: ThreadContextMenuPosition; onClose: () => void }>(undefined);
  useEffect(() => {
    const held = cardMenuRef.current;
    if (!held || contextMenu?.requestedPosition === held.position) return;
    cardMenuRef.current = undefined;
    held.onClose();
  }, [contextMenu]);
  /**
   * Directory context menu — parallel to `contextMenu` (the thread
   * context menu) but carries directory-specific actions such as
   * marking contained threads read and pinning. Kept as its own state
   * instead of polymorphizing the thread menu because the thread menu has many
   * thread-shaped actions (Rename / Archive / Copy / Unbind) that
   * don't make sense on directories. Plan 2026-05-09-002 Unit M.
   */
  const [directoryContextMenu, setDirectoryContextMenu] = useState<
    | {
        requestedPosition: ThreadContextMenuPosition;
        position?: { x: number; y: number };
        directory: NavigationDirectorySummary;
        directories: NavigationDirectorySummary[];
      }
    | undefined
  >();
  const [projectCheckoutsDirectory, setProjectCheckoutsDirectory] = useState<NavigationDirectorySummary>();
  /** The project whose Settle Unpinned… confirmation is open. */
  const [settleUnpinnedDirectory, setSettleUnpinnedDirectory] = useState<Pick<NavigationDirectorySummary, "key" | "label">>();
  const archiveSettled = useSidebarArchiveSettled(() => {
    setContextMenu(undefined);
    setDirectoryContextMenu(undefined);
    setDirectoryTargetMenu(undefined);
    setSubthreadDraftMenu(undefined);
  }, openArchiveSettled);
  /** The thread(s) whose custom Snooze time dialog is open. */
  const [snoozeCustomTargets, setSnoozeCustomTargets] = useState<NavigationThreadSummary[]>();
  /** The project whose Forge Automation dialog is open. */
  const [forgeAutomationDialog, setForgeAutomationDialog] = useState<
    { directory: NavigationDirectorySummary; returnFocus?: RefObject<HTMLElement | null> } | undefined
  >();
  /** Projects whose menu pause toggle is still saving or reading held wake-ups. */
  const forgePauseInFlightRef = useRef(new Set<string>());
  /** The project the directory menu is open on, read after an await. */
  const directoryMenuKeyRef = useRef<string | undefined>(undefined);
  directoryMenuKeyRef.current = directoryContextMenu?.directory.key;
  /**
   * Resuming a project that holds wake-ups: what to save once the operator
   * has gone through them.
   */
  const [resumeForgeDialog, setResumeForgeDialog] = useState<
    | {
        directory: NavigationDirectorySummary;
        automation: ProjectForgeAutomation;
        wakeups: ProjectHeldWakeup[];
      }
    | undefined
  >();
  /**
   * A sub-thread draft row's menu. Its own state, like the directory menu:
   * a draft has no thread id, so none of the thread menu's actions apply.
   */
  const [subthreadDraftMenu, setSubthreadDraftMenu] = useState<
    | {
        requestedPosition: ThreadContextMenuPosition;
        position?: { x: number; y: number };
        draft: SubthreadLaunchpadDraft;
      }
    | undefined
  >();
  /**
   * "New chat on <machine>" for one directory row's launchpad button. Hoisted
   * here rather than owned by the row for the same reason the two context
   * menus are: the row lives inside the scrolling thread list, and a popover
   * anchored inside it gets clipped by that scroll container.
   */
  const [directoryTargetMenu, setDirectoryTargetMenu] = useState<
    | {
        requestedPosition: ThreadContextMenuPosition;
        position?: { x: number; y: number };
        directoryKey: string;
        directoryLabel: string;
        directory: FederationProjectDirectory;
        /**
         * Opened from the project index. Its chevron sits at the sidebar's
         * left, so the card hangs from the "+"'s left edge and opens over
         * the list; and only the index's chevron shows it as open.
         */
        fromIndex?: boolean;
      }
    | undefined
  >();
  const directoryTargetProjectStates = useFederationProjectStates({
    check: props.checkFederationTargetProject,
    directory: directoryTargetMenu?.directory,
    open: Boolean(directoryTargetMenu),
    targets: listedFederationThreadTargets,
  });
  const [pendingDetachPullRequest, setPendingDetachPullRequest] = useState<
    | {
        thread: NavigationThreadSummary;
        prs: readonly PrSummary[];
      }
    | undefined
  >();
  const pullRequestMerge = usePullRequestMergeService();
  const [mergingPullRequest, setMergingPullRequest] = useState<
    (PullRequestMergeSubject & { pr: PrSummary; stack?: CompactStackMembership }) | undefined
  >();
  const [renamingRow, setRenamingRow] = useState<RenamingThreadRow>();
  // Another lens unmounts the field without a commit; forget the edit, or it
  // would reopen and take focus when the operator comes back to this lens.
  useEffect(() => {
    setRenamingRow(undefined);
  }, [props.browseMode]);
  const [prepareItems, setPrepareItems] = useState<PreparationItem[]>();
  const submitPreparation = getDesktopApi()?.submitThreadReply;
  const [lockDialog, setLockDialog] = useState<{
    thread: NavigationThreadSummary;
    mode: "lock" | "edit";
  }>();
  const onArchiveThread = props.onArchiveThread ?? (async () => undefined);
  const onRenameThread = props.onRenameThread ?? (async () => undefined);
  const [copiedRuntimeValue, setCopiedRuntimeValue] = useState<"branch" | "cwd">();
  const {
    setProfileMenuOpen,
    closeProfileMenu,
    profileMenuVisible,
    runtimeGitRefLabel,
    runtimeGitRefValue,
    profileLabel,
    profileTooltip,
  } = useSidebarProfileIdentity(props, federationLabel);
  const attentionScope = props.browseMode === "attention" ? props.attentionScope : undefined;
  // The shown lens, when its card has emoji chips; the selection, when one is active.
  const reactionLens = lensFiltersByReaction(props.browseMode) ? props.browseMode : undefined;
  const reactionFilter = reactionLens && isNavigationReactionFilterActive(props.reactionFilter)
    ? props.reactionFilter : undefined;
  const lensResources = [...props.pagedNavigation?.resources.values() ?? []]
    .filter((resource) => props.browseMode === "drafts" ? resource.id.startsWith("drafts:")
      : resource.id === "lens" || (pinnedGroupShown && resource.id === PINNED_GROUP_RESOURCE_ID));
  // The Pinned group pages on its own and renders its own continuation.
  const listResources = lensResources.filter((resource) => resource.id !== PINNED_GROUP_RESOURCE_ID);
  const listResourceIdsKey = listResources.map((resource) => resource.id).join("\0");
  const listResourceIds = useMemo(
    () => (listResourceIdsKey ? listResourceIdsKey.split("\0") : []),
    [listResourceIdsKey],
  );
  const directoryIndexResource = props.pagedNavigation?.resources.get("directory-index");
  const rowsByKey = useMemo(() => new Map(props.threads.map((thread) => [threadSummaryIdentityKey(thread), thread])), [props.threads]);
  // Reuse the previous page-derived presentation snapshot when a navigation
  // update only flips resource loading/stale flags without changing any page.
  const resourcePagesRef = useRef<SidebarPageStateCache | undefined>(undefined);
  const sidebarPageState = useMemo(() => {
    const next = computeSidebarPageState({
      prev: resourcePagesRef.current,
      resources: props.pagedNavigation?.resources,
      isAllMachines: props.allMachines === true,
      threadParents: props.allMachinesThreadParents,
      directoryFilter: props.directoryFilter,
      directories: props.directories,
      threads: props.threads,
      browseMode: props.browseMode,
      pinnedGroupShown,
      rowsByKey,
      attentionScope,
      reactionFilter,
      snoozeClockNow: props.snoozeClockNow,
      approvalRequestThreadKeys: props.approvalRequestThreadKeys,
      inputRequestThreadKeys: props.inputRequestThreadKeys,
      draftThreadKeys: props.draftThreadKeys,
    });
    resourcePagesRef.current = next;
    return next.result;
  }, [
    props.allMachines,
    props.allMachinesThreadParents,
    props.directoryFilter,
    props.directories,
    props.threads,
    props.pagedNavigation?.resources,
    props.browseMode,
    pinnedGroupShown,
    rowsByKey,
    attentionScope,
    reactionFilter,
    props.snoozeClockNow,
    props.approvalRequestThreadKeys,
    props.inputRequestThreadKeys,
    props.draftThreadKeys,
  ]);
  // The Drafts card's emoji: a viewer's drafts are its own, so it counts
  // them, from the draft rows it reads on the Drafts lens and off it alike.
  // Only the drafts themselves count, not an ancestor drawn for context.
  const draftReactionFacets = useMemo(() => {
    const reactionLists: (readonly string[] | undefined)[] = [];
    const seen = new Set<string>();
    if (props.allMachines && !props.pagedNavigation?.resources) {
      for (const row of props.threads) {
        const key = threadSummaryIdentityKey(row);
        if (seen.has(key) || props.draftThreadKeys?.[key] !== true) continue;
        seen.add(key);
        if (!isSettledThread(row)) reactionLists.push(row.reactions);
      }
      return countNavigationReactionFacets(reactionLists);
    }
    for (const [id, resource] of props.pagedNavigation?.resources ?? []) {
      if (!id.startsWith("drafts:") && !id.startsWith(DRAFT_REACTIONS_RESOURCE_PREFIX)) continue;
      for (const entry of resource.state.page?.entries ?? []) {
        const key = navigationThreadSelectionKey(entry.row.ref);
        if (seen.has(key) || props.draftThreadKeys?.[key] !== true) continue;
        seen.add(key);
        const row = rowsByKey.get(key);
        if (row && !isSettledThread(row)) reactionLists.push(row.reactions);
      }
    }
    return countNavigationReactionFacets(reactionLists);
  }, [props.allMachines, props.threads, props.pagedNavigation?.resources, props.draftThreadKeys, rowsByKey]);
  const directoryFilterView = useDirectoryThreadFilter({
    active: props.browseMode === "directories" && Boolean(props.onDirectoryFilterChange),
    filter: props.directoryFilter,
    resources: props.pagedNavigation?.resources,
    externalMatches: props.allMachines ? props.allMachinesFilterMatches : undefined,
    directories: props.directories,
    fromRow: directoryRowAsSummary,
    now: props.snoozeClockNow,
    approvalRequestThreadKeys: props.approvalRequestThreadKeys,
    inputRequestThreadKeys: props.inputRequestThreadKeys,
  });
  const directoryFilter = directoryFilterView.filter;
  const sidebarDirectories = directoryFilterView.directories;
  // The Directories filter's members are structure too: a row that stops
  // matching is held (and marked) with the rest of the list.
  const directoryFilterMatcher = directoryFilterView.matcher;
  const sidebarSnapshot = useSidebarSnapshot({
    directories: sidebarDirectories,
    directoryIndexReady: props.directoryIndexReady ?? Boolean(directoryIndexResource?.state.page),
    threads: props.threads,
    pageState: sidebarPageState,
    matcher: directoryFilterMatcher,
  });
  const { choreography, hydrateFrozenValue, leavingReasonsRef } = useSidebarListChoreography({
    directoriesLens: props.browseMode === "directories",
    selectedItemKey: props.selectedItemKey,
    rowsByKey,
    // A pin moves a row in Directories and, with a Pinned group, in Updated
    // and Created (into or out of the group), so none of them may take a new
    // rank under the pointer.
    refreshThreadPinRanks: !lensShowsPinOrder(props.browseMode, pinnedThreadsOnTop),
    // Read at call time: both mount below.
    scrollRegion: () => scrollRegionRef.current,
    sidebar: () => sidebarRef.current,
  });
  const hoverStableSnapshot = useHoverStableSnapshot({
    hydrateFrozenValue,
    choreography,
    scope: hoverStableScope(props.browseMode, attentionScope, reactionFilter, directoryFilter),
    // A pin or reorder settles with its pages invalidated; their re-read,
    // not the command's reply, carries the new order. A failed read stays
    // stale, so it counts as landed: waiting on it would leave the list
    // following background updates under the pointer until it leaves.
    // A read has landed only once the rows carry it. Freezing in the render
    // where its page arrives would hold the rows from before that page.
    outstandingReads: outstandingListReads(props.pagedNavigation?.resources, props.pagesAwaitingRows),
    value: sidebarSnapshot,
  });
  useRevealPendingCreations(props.pendingLaunchpadCreations, props.pendingThreadStartRows, hoverStableSnapshot.reveal);
  // Held filter membership: a row that stopped matching stays until it departs.
  const heldDirectoryFilter = hoverStableSnapshot.value.filter;
  const { leavingStore, heldMatcher: heldDirectoryThreadFilter } = useSidebarLeavingState({
    leavingKeys: hoverStableSnapshot.leavingKeys,
    latestThreads: props.threads,
    matcher: directoryFilterMatcher,
    heldFilter: heldDirectoryFilter,
    leavingReasonsRef,
  });
  const renderedDirectories = hoverStableSnapshot.value.directories;
  const presentedThreads = hoverStableSnapshot.value.threads;
  const presentedByKey = useMemo(
    () => new Map(presentedThreads.map((thread) => [threadSummaryIdentityKey(thread), thread])),
    [presentedThreads],
  );
  const renderedThreads = useMemo(
    () =>
      props.browseMode === "directories"
        ? presentedThreads
        : hoverStableSnapshot.value.visibleKeys
          .map((key) => presentedByKey.get(key))
          .filter((thread): thread is NavigationThreadSummary => Boolean(thread)),
    [props.browseMode, presentedThreads, hoverStableSnapshot.value.visibleKeys, presentedByKey],
  );
  // A starting thread renders where its thread will land, and a sub-thread
  // being written renders in the same slot. Drafts holds only threads with
  // unsent replies, which a new thread never is, so neither lands there.
  // Drafts splice in last, so a draft leads its parent's tray, above any
  // sibling still starting: the slot the next child takes.
  const startingThreads = useMemo((): PendingSidebarRow[] => {
    if (props.browseMode === "drafts") return NO_STARTING_THREADS;
    const launchpads = props.pendingLaunchpadCreations ?? NO_STARTING_THREADS;
    let creations = props.pendingThreadStartRows?.length
      ? [...launchpads, ...props.pendingThreadStartRows]
      : launchpads;
    if (props.browseMode === "attention" && creations.length) {
      const eligible = creations.filter((creation) => {
        const thread = creation.awaitingCollection && creation.threadKey ? rowsByKey.get(creation.threadKey) : undefined;
        // A missing collection row can also mean the owner has yet to publish
        // it. Only known thread state establishes that the start left Attention.
        return !thread || (!isSettledThread(thread) && completedStartInAttention(thread, attentionScope));
      });
      if (eligible.length !== creations.length) creations = eligible;
    }
    // A start this window did not submit (an agent's, an automation's) keeps
    // the emoji filter, so once its row is known and the filter excludes it,
    // it is hidden like any other excluded thread rather than left starting.
    if (reactionFilter && creations.length) {
      const eligible = creations.filter((creation) => {
        const thread = creation.awaitingCollection && creation.threadKey ? rowsByKey.get(creation.threadKey) : undefined;
        return !thread || passesNavigationReactionFilter(thread.reactions, reactionFilter);
      });
      if (eligible.length !== creations.length) creations = eligible;
    }
    return props.subthreadLaunchpadDrafts?.length
      ? [...creations, ...props.subthreadLaunchpadDrafts]
      : creations;
  }, [attentionScope, props.browseMode, props.pendingLaunchpadCreations, props.pendingThreadStartRows, props.subthreadLaunchpadDrafts, reactionFilter, rowsByKey]);
  const onCreateThreadWithoutDirectory = props.onCreateThreadWithoutDirectory;
  const onAddProjectDirectory = props.onAddProjectDirectory;
  // The list's own way to begin. Not while it loads, and not without a
  // provider: the setup notice owns a provider-less window, and a Start Chat
  // that cannot start would compete with it.
  const canStartFromList = !props.loading
    && props.backends.some((backend) => backend.available)
    && Boolean(onCreateThreadWithoutDirectory || onAddProjectDirectory);
  const draftCount = Object.values(props.draftThreadKeys ?? {}).filter(Boolean).length;
  const onReactionFilterChange = props.onReactionFilterChange;
  const reactionFacetsByLens = useMemo((): Record<ReactionFilterLens, readonly NavigationReactionFacet[]> => ({
    attention: props.allMachinesAttentionReactionFacets ?? sidebarPageState.attentionReactionFacets,
    drafts: draftReactionFacets,
    inbox: props.allMachinesLensReactionFacets ?? sidebarPageState.lensReactionFacets,
    recents: props.allMachinesLensReactionFacets ?? sidebarPageState.lensReactionFacets,
  }), [
    draftReactionFacets,
    props.allMachinesAttentionReactionFacets,
    props.allMachinesLensReactionFacets,
    sidebarPageState,
  ]);
  const lensEmptyMessage = useMemo(
    () => reactionFilter && onReactionFilterChange && reactionLens ? (
      <p className="sidebar-empty">
        No threads here match these emoji.{" "}
        <button
          type="button"
          className="sidebar-empty__action"
          onClick={() => onReactionFilterChange(reactionLens, undefined)}
        >
          Clear
        </button>
      </p>
    ) : (
      <p className="sidebar-empty">
        {props.browseMode === "attention"
          ? attentionScope ? attentionScopeEmptyMessages[attentionScope] : "Nothing running, nothing to review."
          : props.browseMode === "drafts"
            // "replies", not "drafts": launchpad (new-thread) composer
            // text is equally unsent but belongs to a directory rather
            // than a thread, so this lens cannot show it and must not
            // claim there is nothing to find.
            ? props.unassignedThreadDraftCount
              ? "Older drafts are available. Use Recover Draft in a composer to choose one."
              : draftCount ? "No draft threads are visible here. Open a thread under Settled in its project to resume its draft." : "No unsent replies."
            : "No threads yet."}
      </p>
    ),
    [props.browseMode, attentionScope, props.unassignedThreadDraftCount, draftCount, reactionFilter, reactionLens, onReactionFilterChange],
  );
  // Handed to whichever list renders, which places it after its last row,
  // inside the scrolling lane; an empty lens shows it under its empty line.
  const handleStartChat = useEventCallback(() => {
    void onCreateThreadWithoutDirectory?.();
  });
  const handleAddProjectFolder = useEventCallback(() => {
    void onAddProjectDirectory?.();
  });
  const hasStartChat = Boolean(onCreateThreadWithoutDirectory);
  const hasAddProjectFolder = Boolean(onAddProjectDirectory);
  const startActions = useMemo(
    () =>
      canStartFromList ? (
        <SidebarStartActions
          lead={Boolean(props.threadLensesEmpty)}
          creatingThread={Boolean(props.creatingThread)}
          addingProjectDirectory={Boolean(props.addingProjectDirectory)}
          onStartChat={hasStartChat ? handleStartChat : undefined}
          onAddProjectFolder={hasAddProjectFolder ? handleAddProjectFolder : undefined}
        />
      ) : null,
    [
      canStartFromList,
      props.threadLensesEmpty,
      props.creatingThread,
      props.addingProjectDirectory,
      hasStartChat,
      handleStartChat,
      hasAddProjectFolder,
      handleAddProjectFolder,
    ],
  );
  const revealHoverStableForNavigation = hoverStableSnapshot.reveal;
  const revealedPagedNavigation = useMemo(() => {
    const paged = props.pagedNavigation;
    if (!paged) return undefined;
    return {
      ...paged,
      loadMore: (id: string) => revealHoverStableForNavigation(() => paged.loadMore(id)),
      restart: (id: string) => revealHoverStableForNavigation(() => paged.restart(id)),
    };
  }, [props.pagedNavigation, revealHoverStableForNavigation]);
  const pagedNavigationRef = useRef(revealedPagedNavigation);
  pagedNavigationRef.current = revealedPagedNavigation;
  const handleLoadMoreDirectories = useEventCallback(() => {
    void pagedNavigationRef.current?.loadMore("directory-index");
  });
  const directoryIndexHasNextCursor = Boolean(directoryIndexResource?.state.page?.nextCursor);
  const directoryIndexLoadingMore = Boolean(directoryIndexResource?.loadingMore);
  const listPagerKey = listResources
    .filter((resource) => !isNavigationPeerUnavailable(resource.state.error, resource.state.errorCode))
    .flatMap((resource) => {
      if (resource.state.rebaselineRequired) return [`${resource.id}\u0000reload\u00000`];
      const entries: string[] = [];
      if ((resource.state.page?.rangeStart ?? 0) > 0) {
        entries.push(`${resource.id}\u0000start\u0000${resource.loadingMore ? 1 : 0}`);
      }
      if (resource.state.page?.nextCursor) {
        entries.push(`${resource.id}\u0000more\u0000${resource.loadingMore ? 1 : 0}`);
      }
      return entries;
    })
    .join("\u0001");
  // The lens's own continuation, handed to the list beside `startActions` so
  // it sits right under the last row, inside the scrolling lane. It used to
  // render after the list as a sibling in the scroll region. The lane is
  // `flex: 1`, so that put it at the rail's bottom edge, below the start
  // actions' hairline, which already reads as the end of the list. A short
  // list left hundreds of pixels of empty rail between the last row and the
  // control, and a long one parked it under the scroller like a status line.
  const lensPager = useMemo(() => {
    if (props.browseMode === "directories") {
      return directoryIndexHasNextCursor ? (
        <SidebarShowMore
          busy={directoryIndexLoadingMore}
          label="Load more directories"
          onClick={handleLoadMoreDirectories}
        />
      ) : null;
    }
    if (!listPagerKey) return null;
    return listPagerKey.split("\u0001").map((entry) => {
      const [id, kind, busy] = entry.split("\u0000");
      return kind === "reload" ? (
        <SidebarShowMore
          key={`${id}:reload`}
          kind="reload"
          label="Reload this lens"
          onClick={() => void pagedNavigationRef.current?.restart(id!)}
        />
      ) : kind === "start" ? (
        <SidebarShowMore
          key={`${id}:start`}
          kind="reload"
          busy={busy === "1"}
          label="Show threads from beginning"
          onClick={() => void pagedNavigationRef.current?.restart(id!)}
        />
      ) : (
        <SidebarShowMore
          key={`${id}:more`}
          busy={busy === "1"}
          label="Load more threads"
          onClick={() => void pagedNavigationRef.current?.loadMore(id!)}
        />
      );
    });
  }, [
    props.browseMode,
    directoryIndexHasNextCursor,
    directoryIndexLoadingMore,
    handleLoadMoreDirectories,
    listPagerKey,
  ]);
  const directoriesFooter = useMemo(
    () => (
      <>
        {lensPager}
        {startActions}
      </>
    ),
    [lensPager, startActions],
  );
  const handleProjectRevealComplete = useCallback(() => {
    setProjectReveal(undefined);
  }, []);
  // Page reads complete independently. Keep the rows we can already show
  // while a directory or the other half of a split lens reloads.
  const hasListRows = startingThreads.length > 0 || renderedThreads.length > 0;
  const listStatus = hasListRows ? null : props.loading ? (
    <p className="sidebar-empty">Loading threads…</p>
  ) : props.providerRefresh?.state === "checking" ? (
    <p className="sidebar-empty">Checking providers…</p>
  ) : props.error && !props.loaded ? (
    <p className="sidebar-error">{props.error}</p>
  ) : null;
  // The lens region. It only clips; the lane inside it scrolls.
  const scrollRegionRef = useRef<HTMLDivElement>(null);
  // The project index: every project in the order Directories draws them,
  // pinned first. It stays in every lens, so the list keeps one width when
  // the lens changes; only Directories is in project order to follow.
  const scrollRegionId = useId();
  const directoriesTabRef = useRef<HTMLButtonElement | null>(null);
  const openFilterDialogRef = useRef<((trigger: HTMLElement | null) => void) | null>(null);
  const threadBrowserRef = useRef<HTMLElement | null>(null);
  const effectiveFilterMatches = props.allMachinesFilterMatches ?? directoryFilterView.matches;
  const {
    projectIndexEnabled,
    projectIndexEntries,
    unmatchedProjectIndexEntries,
    projectIndexShown,
    projectIndexUnavailableReason,
    jumpToProject,
  } = useSidebarProjectIndexState({
    props,
    directoryFilter,
    effectiveFilterMatches,
    renderedDirectories,
    threadBrowserRef,
    releaseHoverStableForJump: hoverStableSnapshot.release,
    setProjectReveal,
  });
  const onProjectIndexWidthChange = props.onProjectIndexWidthChange;
  /**
   * Hover stability protects a target from background list churn. A command
   * the operator chose must instead reveal its resulting snapshot immediately.
   */
  const releaseHoverStableSnapshot = hoverStableSnapshot.release;
  const revealHoverStableSnapshot = hoverStableSnapshot.reveal;
  const {
    hoverReleasedListHandlers,
    revealPinChange,
    forwardedPrefetchPullRequests,
    forwardedPrefetchGitWorkingState,
    forwardedPrefetchTranscript,
    forwardedRevealSelectedThreadComplete,
    forwardedSetThreadReaction,
    forwardedUnbindMessagingBinding,
  } = useSidebarRowHandlers(
    props,
    revealHoverStableSnapshot,
    pinnedThreadsOnTop,
    pinnedGroupShown,
  );
  // Counts cover the owner's full population, independently of the visible lens range.
  const ownerCountPage = directoryIndexResource?.state.page;
  // Coverage reports discovery progress separately. Suppressing the owner's
  // known counts while checking would make accepted running turns look idle.
  const ownerCounts = props.allMachinesOwnerCounts ?? ownerCountPage?.counts;
  const effectiveAttentionReactionFacets = props.allMachinesAttentionReactionFacets ?? sidebarPageState.attentionReactionFacets;
  const effectiveLensReactionFacets = props.allMachinesLensReactionFacets ?? sidebarPageState.lensReactionFacets;
  const attentionCounts = readAttentionCounts(ownerCounts, Boolean(federationTarget));
  const lingeringRemoteSignalVisible = useLingeringRemoteActiveSignal(
    attentionCounts.activeRemote,
  );
  const remoteSignalVisible = Boolean(props.allMachines) || lingeringRemoteSignalVisible;
  const revealSelectedThreadRequest = props.revealSelectedThreadRequest;
  const navigationThreads = props.threads;
  const navigationThreadByKey = useMemo(
    () => new Map(
      navigationThreads.map((thread) => [
        threadSummaryIdentityKey(thread),
        thread,
      ]),
    ),
    [navigationThreads],
  );
  const setSubthreadsCollapsed = props.onSetSubthreadsCollapsed;
  const pinnedGroupCollapsed = Boolean(props.pinnedGroupCollapsed);
  const setPinnedGroupCollapsed = props.onSetPinnedGroupCollapsed;
  const browseMode = props.browseMode;

  const {
    setJumpedThread,
    visitingThread,
    dockedThread,
    dockedThreadProjectLabel,
    dockedThreadAncestorKeys,
    revealDockedThread,
  } = useSidebarDockedThread({
    props,
    selectedItemKey,
    presentedByKey,
    navigationThreadByKey,
    renderedThreads,
  });

  // A new destination starts a fresh batch. The render above scopes batch
  // paint to its originating destination, even before this effect resets it.
  useLayoutEffect(() => {
    if (selectedItemKey === previousSelectedItemKeyRef.current) {
      return;
    }

    previousSelectedItemKeyRef.current = selectedItemKey;
    // A row click navigates too; keep its occurrence when that selection lands.
    if (selectionAnchorKeyRef.current !== selectedItemKey) {
      selectionAnchorDirectoryKeyRef.current = undefined;
    }
    selectionAnchorKeyRef.current = selectedItemKey;
    directorySelectionAnchorKeyRef.current = undefined;
    setThreadBatch(undefined);
    setSelectedDirectoryKeys((current) =>
      current.size === 0 ? current : new Set<string>(),
    );
  }, [selectedItemKey]);

  // Selection survives page eviction. Exact resolution and owner actions decide existence.


  // Directory selection is a local batch operation, not navigation state. Do
  // not carry its highlighted rows into a different lens where they are no
  // longer actionable or visible.
  useEffect(() => {
    if (browseMode === "directories") {
      return;
    }
    selectionAnchorDirectoryKeyRef.current = undefined;
    directorySelectionAnchorKeyRef.current = undefined;
    setSelectedDirectoryKeys((current) =>
      current.size === 0 ? current : new Set<string>(),
    );
  }, [browseMode]);

  const isMousePress = useMousePress();

  // The four handlers a thread row receives are wrapped in `useEventCallback`
  // rather than declared plainly, because a memoized row cannot bail out past
  // a prop that is a new function on every render of this component — and it
  // renders on every navigation snapshot, which arrives per streamed item.
  const selectThreadFromList = useEventCallback((
    thread: NavigationThreadSummary,
    event: ReactMouseEvent<HTMLElement>,
    selectionOrder: (string | Pick<ThreadRowRef, "directoryKey" | "threadKey">)[],
    row?: ThreadRowRef,
  ): void => {
    const mousePress = isMousePress(event);
    const threadKey = threadSummaryIdentityKey(thread);
    const occurrences = selectionOrder.map((entry) => typeof entry === "string"
      ? { threadKey: entry, directoryKey: undefined } : entry);

    if (!event.metaKey && !event.shiftKey) {
      // Padding, chip gaps, and status indicators select through the row's
      // non-focusable div. Anchor every real mouse selection to its accessible
      // open button so the pending handoff has one concrete focus owner.
      const focusOrigin = mousePress
        ? event.currentTarget.closest(".thread-row")?.querySelector<HTMLButtonElement>(".thread-row__open") ?? undefined
        : undefined;
      focusOrigin?.focus({ preventScroll: true });
      selectionAnchorKeyRef.current = threadKey;
      selectionAnchorDirectoryKeyRef.current = row?.directoryKey;
      setThreadBatch(undefined);
      props.onSelectThread(thread, {
        focusComposer: Boolean(focusOrigin),
        ...(focusOrigin ? { focusOrigin } : {}),
      });
      return;
    }

    const updateBatch = (update: (current: ReadonlySet<string>) => Set<string>) => {
      setThreadBatch((current) => ({
        itemKey: selectedItemKey,
        keys: update(current && current.itemKey === selectedItemKey ? current.keys : defaultThreadActionKeys),
      }));
    };

    if (event.shiftKey) {
      const anchorKey = selectionAnchorKeyRef.current;
      const anchorIndex = occurrences.findIndex((entry) => entry.threadKey === anchorKey
        && entry.directoryKey === selectionAnchorDirectoryKeyRef.current);
      const targetIndex = occurrences.findIndex((entry) => entry.threadKey === threadKey
        && entry.directoryKey === row?.directoryKey);
      if (anchorIndex < 0 || targetIndex < 0) {
        selectionAnchorKeyRef.current = threadKey;
        selectionAnchorDirectoryKeyRef.current = row?.directoryKey;
        updateBatch((current) => {
          const next = event.metaKey ? new Set(current) : new Set<string>();
          next.add(threadKey);
          return next;
        });
        return;
      }

      const rangeStart = Math.min(anchorIndex, targetIndex);
      const rangeEnd = Math.max(anchorIndex, targetIndex);
      // Resolve row occurrences first; only the final selected identities deduplicate.
      const range = occurrences.slice(rangeStart, rangeEnd + 1);
      updateBatch((current) => {
        const next = event.metaKey ? new Set(current) : new Set<string>();
        for (const entry of range) {
          next.add(entry.threadKey);
        }
        return next;
      });
      return;
    }

    selectionAnchorKeyRef.current = threadKey;
    selectionAnchorDirectoryKeyRef.current = row?.directoryKey;
    updateBatch((current) => {
      const next = new Set(current);
      if (next.has(threadKey)) {
        next.delete(threadKey);
      } else {
        next.add(threadKey);
      }
      return next;
    });
  });

  const selectDirectoryFromList = useEventCallback((
    directory: NavigationDirectorySummary,
    event: ReactMouseEvent<HTMLButtonElement>,
    selectionOrder: string[],
  ): void => {
    const directoryKey = directory.key;

    if (!event.metaKey && !event.shiftKey) {
      directorySelectionAnchorKeyRef.current = directoryKey;
      setSelectedDirectoryKeys(new Set([directoryKey]));
      return;
    }

    if (event.shiftKey) {
      const anchorKey = directorySelectionAnchorKeyRef.current;
      const anchorIndex = anchorKey ? selectionOrder.indexOf(anchorKey) : -1;
      const targetIndex = selectionOrder.indexOf(directoryKey);
      if (anchorIndex < 0 || targetIndex < 0) {
        directorySelectionAnchorKeyRef.current = directoryKey;
        setSelectedDirectoryKeys((current) => {
          const next = event.metaKey ? new Set(current) : new Set<string>();
          next.add(directoryKey);
          return next;
        });
        return;
      }

      const rangeStart = Math.min(anchorIndex, targetIndex);
      const rangeEnd = Math.max(anchorIndex, targetIndex);
      const range = selectionOrder.slice(rangeStart, rangeEnd + 1);
      setSelectedDirectoryKeys((current) => {
        const next = event.metaKey ? new Set(current) : new Set<string>();
        for (const key of range) {
          next.add(key);
        }
        return next;
      });
      return;
    }

    directorySelectionAnchorKeyRef.current = directoryKey;
    setSelectedDirectoryKeys((current) => {
      const next = new Set(current);
      if (next.has(directoryKey)) {
        next.delete(directoryKey);
      } else {
        next.add(directoryKey);
      }
      return next;
    });
  });

  useEffect(() => {
    const request = revealSelectedThreadRequest ?? 0;
    if (request <= handledRevealRequestRef.current || !selectedItemKey) {
      return;
    }

    if (browseMode === "directories" && selectedItemKey.startsWith("launchpad:")) {
      handledRevealRequestRef.current = request;
      releaseHoverStableSnapshot();
      setProjectReveal({ key: selectedItemKey.slice("launchpad:".length) });
      return;
    }

    const selectedThread = navigationThreadByKey.get(selectedItemKey);
    if (!selectedThread) {
      return;
    }
    handledRevealRequestRef.current = request;
    if (browseMode === "directories") {
      setDirectoryRevealRequest(request);
    }

    // Child rows are shared by every thread lens. Open each collapsed parent
    // in the selected thread's ancestry here, while DirectoriesList handles
    // its additional directory-only disclosures below.
    const visited = new Set<string>();
    let current = selectedThread;
    while (current.parentThreadId) {
      const parentKey = resolveThreadParentKey(current, navigationThreadByKey);
      if (!parentKey) {
        break;
      }
      if (visited.has(parentKey)) {
        break;
      }
      visited.add(parentKey);
      const parent = navigationThreadByKey.get(parentKey);
      if (!parent) {
        break;
      }
      if (parent.subthreadsCollapsed === true) {
        void setSubthreadsCollapsed?.(parent, false);
      }
      current = parent;
    }
    // A pinned root renders only in the Pinned group, so a closed group
    // opens to reveal it, as a project opens to reveal its thread.
    if (pinnedGroupShown && pinnedGroupCollapsed && isPinnedThread(current)) {
      setPinnedGroupCollapsed?.(false);
    }
  }, [
    browseMode,
    navigationThreadByKey,
    pinnedGroupCollapsed,
    pinnedGroupShown,
    revealSelectedThreadRequest,
    releaseHoverStableSnapshot,
    selectedItemKey,
    setPinnedGroupCollapsed,
    setSubthreadsCollapsed,
  ]);

  useEffect(() => {
    // DirectoriesList unmounts when another lens is active. Clear its event
    // nonce on the way out so remounting the lens later cannot replay a title
    // click that was already handled in an earlier view.
    if (browseMode !== "directories" && directoryRevealRequest !== 0) {
      setDirectoryRevealRequest(0);
    }
  }, [browseMode, directoryRevealRequest]);

  // The request outlives the lens switch that comes with it: it is held here,
  // and DirectoriesList picks it up when it mounts. Each request is taken
  // once, so a completed reveal cannot replay into a later remount of the lens.
  const projectRevealRequest = props.projectRevealRequest;
  const takenProjectRevealRequestRef = useRef<ProjectRevealRequest>(undefined);
  useEffect(() => {
    if (
      !projectRevealRequest
      || takenProjectRevealRequestRef.current === projectRevealRequest
    ) return;
    takenProjectRevealRequestRef.current = projectRevealRequest;
    releaseHoverStableSnapshot();
    setProjectReveal(projectRevealRequest);
  }, [projectRevealRequest, releaseHoverStableSnapshot]);

  useEffect(() => {
    if (!copiedRuntimeValue) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setCopiedRuntimeValue(undefined);
    }, 1200);

    return () => window.clearTimeout(timeoutId);
  }, [copiedRuntimeValue]);

  const threadBackends = useCallback((thread: NavigationThreadSummary): readonly BackendSummary[] => {
    const target = thread.federation?.ref.target;
    return target?.scope === "remote" && target.instanceId !== federationTarget?.instanceId
      ? props.remoteBackends?.get(target.instanceId) ?? []
      : props.backends;
  }, [props.backends, props.remoteBackends, federationTarget?.instanceId]);
  const sidebarModels = useCallback((thread: NavigationThreadSummary) =>
    threadBackends(thread).find((backend) => backend.kind === "codex" && backend.available)?.launchpadOptions?.models,
  [threadBackends]);

  const canRenameThread = (thread: NavigationThreadSummary): boolean =>
    threadBackends(thread).some(
      (backend) =>
        backend.kind === thread.source &&
        backend.available &&
        backend.capabilities.renameThread
    );

  const canArchiveThread = (thread: NavigationThreadSummary): boolean =>
    threadBackends(thread).some(
      (backend) =>
        backend.kind === thread.source &&
        backend.available &&
        backend.capabilities.archiveThread === true
    );

  const canForkThread = (thread: NavigationThreadSummary): boolean =>
    threadBackends(thread).some(
      (backend) =>
        backend.kind === thread.source &&
        backend.available &&
        backend.capabilities.forkThread === true
    );

  // Escape and the rest of the keyboard belong to `useMenuNavigation` below.
  // These effects only close a menu on a click or right-click elsewhere.
  useEffect(() => {
    if (!contextMenu) {
      return;
    }

    const closeMenu = (): void => setContextMenu(undefined);

    window.addEventListener("click", closeMenu);
    window.addEventListener("contextmenu", closeMenu, true);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("contextmenu", closeMenu, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!directoryContextMenu) {
      return;
    }

    const closeMenu = (): void => setDirectoryContextMenu(undefined);

    window.addEventListener("click", closeMenu);
    window.addEventListener("contextmenu", closeMenu, true);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("contextmenu", closeMenu, true);
    };
  }, [directoryContextMenu]);

  useEffect(() => {
    if (!subthreadDraftMenu) {
      return;
    }

    const closeMenu = (): void => setSubthreadDraftMenu(undefined);

    window.addEventListener("click", closeMenu);
    window.addEventListener("contextmenu", closeMenu, true);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("contextmenu", closeMenu, true);
    };
  }, [subthreadDraftMenu]);

  useEffect(() => {
    if (listedFederationThreadTargets.length === 0) {
      // The menu is also gated on this at render time, so without clearing the
      // state a peer reconnecting would pop the menu back open at its old
      // anchor with no operator input.
      setDirectoryTargetMenu(undefined);
    }
  }, [listedFederationThreadTargets.length]);

  useEffect(() => {
    if (!directoryTargetMenu) {
      return;
    }

    const closeMenu = (): void => setDirectoryTargetMenu(undefined);

    window.addEventListener("click", closeMenu);
    window.addEventListener("contextmenu", closeMenu, true);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("contextmenu", closeMenu, true);
    };
  }, [directoryTargetMenu]);

  // The three floating menus measure themselves at `visibility: hidden` and
  // then place themselves, so each opens for the keyboard only once it has a
  // position. Chromium will not focus an element that is still hidden.
  useMenuNavigation({
    open: contextMenu?.position !== undefined,
    menuRef: contextMenuRef,
    triggerRef: contextMenuOpenerRef,
    onClose: () => setContextMenu(undefined),
  });
  useMenuNavigation({
    open: directoryContextMenu?.position !== undefined,
    menuRef: directoryContextMenuRef,
    triggerRef: directoryContextMenuOpenerRef,
    onClose: () => setDirectoryContextMenu(undefined),
  });
  useMenuNavigation({
    open: subthreadDraftMenu?.position !== undefined,
    menuRef: subthreadDraftMenuRef,
    triggerRef: subthreadDraftMenuOpenerRef,
    onClose: () => setSubthreadDraftMenu(undefined),
  });
  useMenuNavigation({
    open:
      directoryTargetMenu?.position !== undefined
      && listedFederationThreadTargets.length > 0,
    menuRef: directoryTargetMenuRef,
    triggerRef: directoryTargetMenuOpenerRef,
    onClose: () => setDirectoryTargetMenu(undefined),
  });

  useLayoutEffect(() => {
    if (!directoryContextMenu) {
      return;
    }

    const menu = directoryContextMenuRef.current;
    if (!menu) {
      return;
    }

    const menuRect = menu.getBoundingClientRect();
    const nextPosition = placeThreadContextMenu(
      directoryContextMenu.requestedPosition,
      menuRect,
    );

    if (
      directoryContextMenu.position?.x === nextPosition.x &&
      directoryContextMenu.position.y === nextPosition.y
    ) {
      return;
    }

    setDirectoryContextMenu({
      ...directoryContextMenu,
      position: nextPosition,
    });
  }, [directoryContextMenu]);

  useLayoutEffect(() => {
    if (!subthreadDraftMenu) {
      return;
    }

    const menu = subthreadDraftMenuRef.current;
    if (!menu) {
      return;
    }

    const nextPosition = placeThreadContextMenu(
      subthreadDraftMenu.requestedPosition,
      menu.getBoundingClientRect(),
    );

    if (
      subthreadDraftMenu.position?.x === nextPosition.x &&
      subthreadDraftMenu.position.y === nextPosition.y
    ) {
      return;
    }

    setSubthreadDraftMenu({
      ...subthreadDraftMenu,
      position: nextPosition,
    });
  }, [subthreadDraftMenu]);

  useLayoutEffect(() => {
    if (!directoryTargetMenu) {
      return;
    }

    const menu = directoryTargetMenuRef.current;
    if (!menu) {
      return;
    }

    // `requestedPosition.x` is the chevron's right edge. Right-align the card
    // to it now that the card has been measured — the directory row sits at
    // the sidebar's right edge, so a left-aligned card would hang over the
    // thread pane instead of reading as this row's menu. The project index
    // sits at the left edge instead and asks for the "+"'s left edge, so its
    // card opens rightward over the list.
    const menuRect = menu.getBoundingClientRect();
    const nextPosition = placeThreadContextMenu(
      {
        ...directoryTargetMenu.requestedPosition,
        x: directoryTargetMenu.fromIndex
          ? directoryTargetMenu.requestedPosition.x
          : directoryTargetMenu.requestedPosition.x - menuRect.width,
      },
      menuRect,
    );

    if (
      directoryTargetMenu.position?.x === nextPosition.x &&
      directoryTargetMenu.position.y === nextPosition.y
    ) {
      return;
    }

    setDirectoryTargetMenu({
      ...directoryTargetMenu,
      position: nextPosition,
    });
  }, [directoryTargetMenu]);

  const resolveContextMenuThreads = (
    thread: NavigationThreadSummary,
  ): NavigationThreadSummary[] => {
    const threadKey = threadSummaryIdentityKey(thread);
    if (!threadActionKeys.has(threadKey)) {
      selectionAnchorKeyRef.current = threadKey;
      selectionAnchorDirectoryKeyRef.current = undefined;
      // Modified clicks after closing the menu start from the row it targeted.
      setThreadBatch({ itemKey: selectedItemKey, keys: new Set([threadKey]) });
      return [thread];
    }

    const selectedThreads = props.threads.filter((candidate) =>
      threadActionKeys.has(
        threadSummaryIdentityKey(candidate),
      ),
    );

    return selectedThreads.length > 0 ? selectedThreads : [thread];
  };

  const resolveDirectoryContextMenuDirectories = (
    directory: NavigationDirectorySummary,
  ): NavigationDirectorySummary[] => {
    if (!selectedDirectoryKeys.has(directory.key)) {
      directorySelectionAnchorKeyRef.current = directory.key;
      setSelectedDirectoryKeys(new Set([directory.key]));
      return [directory];
    }

    const selectedDirectories = props.directories.filter((candidate) =>
      selectedDirectoryKeys.has(candidate.key),
    );

    return selectedDirectories.length > 0 ? selectedDirectories : [directory];
  };

  const rememberMenuOpener = (
    openerRef: RefObject<HTMLElement | null>,
    menuRef: RefObject<HTMLElement | null>,
  ): void => {
    const active = document.activeElement;
    // A second right-click while the menu holds focus keeps the first opener.
    if (menuRef.current?.contains(active)) {
      return;
    }
    openerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
  };

  const openThreadContextMenu = useEventCallback((
    thread: NavigationThreadSummary,
    position: ThreadContextMenuPosition,
    openIn?: ThreadCardOpenIn,
    overCard?: boolean,
  ): void => {
    rememberMenuOpener(contextMenuOpenerRef, contextMenuRef);
    // Symmetric with `openDirectoryContextMenu`'s
    // `setContextMenu(undefined)` — a `contextmenu` event doesn't
    // trigger the document-level `click` listener that normally
    // dismisses menus, so without this explicit clear a user could
    // right-click a directory and then right-click a thread and
    // see both menus stacked on top of each other. The ⋮ button stops its
    // click, so the profile and directory target menus need the same.
    setDirectoryContextMenu(undefined);
    setDirectoryTargetMenu(undefined);
    setProfileMenuOpen(false);
    setContextMenu({
      requestedPosition: position,
      thread,
      threads: resolveContextMenuThreads(thread),
      ...(openIn ? { openIn } : {}),
      ...(overCard ? { overCard } : {}),
    });
  });

  const openPullRequestContextMenu = useEventCallback((
    thread: NavigationThreadSummary,
    pullRequest: PrSummary,
    position: ThreadContextMenuPosition,
  ): void => {
    rememberMenuOpener(contextMenuOpenerRef, contextMenuRef);
    setDirectoryContextMenu(undefined);
    setDirectoryTargetMenu(undefined);
    setProfileMenuOpen(false);
    setContextMenu({
      requestedPosition: position,
      pullRequest,
      thread,
      threads: [thread],
    });
  });

  const requestRenameFromContextMenu = (thread: NavigationThreadSummary): void => {
    setContextMenu(undefined);
    startRename(thread);
  };

  const requestLockFromContextMenu = (
    thread: NavigationThreadSummary,
    mode: "lock" | "edit",
  ): void => {
    setContextMenu(undefined);
    setLockDialog({ thread, mode });
  };

  const unlockFromContextMenu = (thread: NavigationThreadSummary): void => {
    setContextMenu(undefined);
    // A failed unlock leaves the lock glyph and the thread's lock card in
    // place, which is the report: the card's own Unlock shows the error.
    void props.onSetThreadLock?.(thread, false).catch(() => undefined);
  };

  /**
   * Archive, then open the row after the open thread as the list shows it
   * (the one before, when it was last) rather than jumping to the top.
   */
  const archiveThreads = async (
    threads: NavigationThreadSummary[],
    options?: ArchiveThreadOptions,
  ): Promise<number> => {
    const openKey = props.selectedItemKey;
    const archivingKeys = new Set(threads.map(threadSummaryIdentityKey));
    if (options?.includeSubthreads) {
      // The group goes too, so the next row cannot be one of its children.
      let grew = true;
      while (grew) {
        grew = false;
        for (const candidate of props.threads) {
          const key = threadSummaryIdentityKey(candidate);
          const parentKey = resolveThreadParentKey(candidate, navigationThreadByKey);
          if (!archivingKeys.has(key) && parentKey !== undefined && archivingKeys.has(parentKey)) {
            archivingKeys.add(key);
            grew = true;
          }
        }
      }
    }
    const reopenKey = openKey !== undefined && archivingKeys.has(openKey) ? openKey : undefined;
    const nextSelectionKey = reopenKey === undefined
      ? undefined
      : nextThreadAfterArchive(
          readVisibleThreadRowKeys(sidebarRef.current),
          archivingKeys,
          reopenKey,
        );
    const archiveOptions: ArchiveThreadOptions | undefined =
      nextSelectionKey === undefined ? options : { ...options, nextSelectionKey };
    let archivedCount = 0;
    let archived: ArchivedThreadRef[];
    if (props.onArchiveThreads) {
      archived = await props.onArchiveThreads(threads, archiveOptions);
      archivedCount = archived.length;
    } else if (options?.sequential) {
      const batch = await runSequentialArchiveBatch(
        threads,
        archiveOptions?.prerequisiteKeysByThreadKey,
        (thread) => (archiveOptions ? onArchiveThread(thread, archiveOptions) : onArchiveThread(thread)),
      );
      archived = batch.archived;
      archivedCount = batch.archivedCount;
    } else {
      const results = await Promise.all(threads.map((thread) =>
        archiveOptions ? onArchiveThread(thread, archiveOptions) : onArchiveThread(thread)));
      archived = results.flatMap((result) => result ?? []);
      archivedCount = results.reduce((sum, result) => sum + (result ? result.length : 1), 0);
    }
    if (archived.length > 0) {
      props.onThreadsArchived?.(archived, {
        title: threads.length === 1 ? threads[0]!.title : undefined,
        reopenKey,
      });
    }
    return archivedCount;
  };

  const archiveFromContextMenu = (
    thread: NavigationThreadSummary,
    options?: ArchiveThreadOptions,
  ): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => archiveThreads([thread], options));
  };

  const createSubthreadFromContextMenu = (
    thread: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
    machine?: SubthreadMachine,
  ): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => machine
      ? props.onCreateSubthread?.(thread, mode, machine)
      : props.onCreateSubthread?.(thread, mode));
  };

  const forkThreadFromContextMenu = (
    thread: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
  ): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => props.onForkThread?.(thread, mode));
  };

  const unlinkSubthreadFromContextMenu = (thread: NavigationThreadSummary): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => props.onUnlinkThreads
      ? props.onUnlinkThreads([thread])
      : props.onSetThreadParent?.(thread, undefined));
  };

  // Pinned and Keep at Top are checkable items: a toggle leaves the menu
  // open so both can be set before dismissing it.
  const togglePinFromContextMenu = (thread: NavigationThreadSummary): void => {
    void hoverReleasedListHandlers.setThreadPin?.(thread, !thread.pinnedRank);
  };

  const toggleKeepAtTopFromContextMenu = (thread: NavigationThreadSummary): void => {
    const keepAtTop = !isKeptAtTopThread(thread);
    void (async () => {
      // Keep at Top on an unpinned row pins it first; the owner then moves
      // the new pin into the kept tier.
      if (!thread.pinnedRank) {
        if (!hoverReleasedListHandlers.setThreadPin) return;
        await hoverReleasedListHandlers.setThreadPin(thread, true);
      }
      await hoverReleasedListHandlers.reorderThreadPins?.([], {
        key: threadSummaryIdentityKey(thread),
        keepAtTop,
      });
    })();
  };

  // Checkable too: it toggles in place. Turning it on also restores a
  // hibernated checkout, on the thread's owner.
  const toggleKeepCheckoutAwakeFromContextMenu = (thread: NavigationThreadSummary): void => {
    void props.onSetThreadCheckoutHibernation?.(thread, { keepAwake: !thread.keepCheckoutAwake })
      .catch(() => {});
  };

  const markUnreadFromContextMenu = (thread: NavigationThreadSummary): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => props.onMarkThreadUnread?.(thread));
  };

  const markReadFromContextMenu = (threads: NavigationThreadSummary[]): void => {
    setContextMenu(undefined);
    // Unlike a reply's read, Mark Read also takes down the open transcript's
    // "New" line (`useUnreadVisitWatermark`).
    announceExplicitMarkRead(threads.map(threadSummaryIdentityKey));
    void revealHoverStableSnapshot(() => props.onMarkThreadsSeen?.(threads));
  };

  const removeRemotePinsFromContextMenu = (
    threads: NavigationThreadSummary[],
  ): void => {
    setContextMenu(undefined);
    // Viewer-side delete only: works while the owner is unreachable and
    // never archives the owner's thread.
    void revealHoverStableSnapshot(async () => {
      for (const thread of threads) {
        await props.onRemoveRemoteThreadPin?.(thread);
      }
    });
  };

  const openDirectoryContextMenu = useEventCallback((
    directory: NavigationDirectorySummary,
    position: ThreadContextMenuPosition,
  ): void => {
    rememberMenuOpener(directoryContextMenuOpenerRef, directoryContextMenuRef);
    setContextMenu(undefined);
    setDirectoryTargetMenu(undefined);
    setProfileMenuOpen(false);
    setDirectoryContextMenu({
      requestedPosition: position,
      directory,
      // A placeholder's menu holds its peer project's Forge Automation
      // only, so it never acts on a selection.
      directories: directory.localAvailability === "unconfigured"
        ? [directory]
        : resolveDirectoryContextMenuDirectories(directory),
    });
  });

  const peerForgeAutomationInstanceIds = props.peerForgeAutomationInstanceIds;
  const peerAdvertisesForgeAutomation = useCallback(
    (instanceId: string): boolean => peerForgeAutomationInstanceIds?.has(instanceId) === true,
    [peerForgeAutomationInstanceIds],
  );
  // The composer's Auto-fix menu and this sidebar's PR card open this
  // sidebar's dialog, for the projects its own menu offers it on.
  const federationOwnerForgeAutomation = props.federationOwnerForgeAutomation === true;
  const inFederationWindow = federationTarget !== undefined;
  const canOpenForgeAutomation = useCallback(
    (directory: NavigationDirectorySummary): boolean => canEditProjectForgeAutomation(
      directory,
      inFederationWindow,
      federationOwnerForgeAutomation,
      peerAdvertisesForgeAutomation,
    ),
    [inFederationWindow, federationOwnerForgeAutomation, peerAdvertisesForgeAutomation],
  );
  const openForgeAutomationForThread = useEventCallback((
    directory: NavigationDirectorySummary,
    returnFocus?: RefObject<HTMLElement | null>,
  ) => setForgeAutomationDialog({ directory, ...(returnFocus ? { returnFocus } : {}) }));
  usePublishForgeAutomationOpener(
    props.directories,
    props.onSetProjectForgeAutomation ? canOpenForgeAutomation : undefined,
    openForgeAutomationForThread,
  );
  // A placeholder row opens the project menu only for its peer project's
  // Forge Automation items. DirectoriesList asks during render, so this is
  // a real dependency-tracked callback, never an event callback.
  const canSetProjectForgeAutomation = Boolean(props.onSetProjectForgeAutomation);
  const federationWindow = federationTarget !== undefined;
  const placeholderOffersProjectMenu = useCallback(
    (directory: NavigationDirectorySummary): boolean =>
      directory.localAvailability === "unconfigured"
      && canSetProjectForgeAutomation
      && canEditProjectForgeAutomation(
        directory,
        federationWindow,
        false,
        peerAdvertisesForgeAutomation,
      ),
    [canSetProjectForgeAutomation, federationWindow, peerAdvertisesForgeAutomation],
  );

  // The project index's items open the project header's own menu, for the
  // same rows the header offers it on.
  const openProjectIndexContextMenu = useEventCallback((
    key: string,
    position: ThreadContextMenuPosition,
  ): void => {
    const directory = props.directories.find((candidate) => candidate.key === key);
    if (
      !directory
      || (directory.localAvailability === "unconfigured" && !placeholderOffersProjectMenu(directory))
      || (directory.kind !== "directory" && directory.kind !== "workspace")
    ) {
      return;
    }
    openDirectoryContextMenu(directory, position);
  });

  const openSubthreadDraftMenu = useEventCallback((
    draft: SubthreadLaunchpadDraft,
    position: ThreadContextMenuPosition,
  ): void => {
    rememberMenuOpener(subthreadDraftMenuOpenerRef, subthreadDraftMenuRef);
    setContextMenu(undefined);
    setDirectoryContextMenu(undefined);
    setDirectoryTargetMenu(undefined);
    setProfileMenuOpen(false);
    setSubthreadDraftMenu({ requestedPosition: position, draft });
  });

  // A trigger's second click closes the menu it opened. The trigger stops
  // the click, so the window listener that closes the menu never sees it.
  // The card's Other machines… always opens (`reopen`).
  const openDirectoryTargetMenu = useEventCallback((
    directory: NavigationDirectorySummary,
    position: ThreadContextMenuPosition,
    fromIndex?: boolean,
    reopen?: boolean,
  ): void => {
    const open = directoryTargetMenu;
    if (
      !reopen
      && open?.directoryKey === directory.key
      && Boolean(open.fromIndex) === Boolean(fromIndex)
    ) {
      setDirectoryTargetMenu(undefined);
      return;
    }
    rememberMenuOpener(directoryTargetMenuOpenerRef, directoryTargetMenuRef);
    setContextMenu(undefined);
    setDirectoryContextMenu(undefined);
    setProfileMenuOpen(false);
    setDirectoryTargetMenu({
      requestedPosition: position,
      directoryKey: directory.key,
      directoryLabel: formatDirectoryDisplayLabel(directory) ?? directory.label,
      directory: federationProjectDirectory(directory),
      ...(fromIndex ? { fromIndex: true } : {}),
    });
  });

  // The project header card's actions. Stable, so the card's options only
  // change when what it lists does.
  const openProjectCardOtherMachines = useEventCallback((
    directory: NavigationDirectorySummary,
    anchor: HTMLElement,
    trigger?: HTMLElement,
  ): void => {
    // A card opened from a project index name hangs the menu from that
    // name's machine button, as the name's own chevron does.
    const indexMachines = trigger?.closest(".project-index")
      ? trigger.closest("li")?.querySelector<HTMLElement>(
        ":scope > .project-index__launch > [aria-haspopup='menu']",
      )
      : undefined;
    if (indexMachines) {
      openDirectoryTargetMenu(directory, projectIndexMenuPosition(indexMachines), true, true);
      return;
    }
    // The card closes as the menu opens, so the menu hangs from the header's
    // own machine button, which shows it as open. A header scrolled out of
    // the lane is still laid out, so it counts only inside the scroll
    // region; otherwise the card's button, read before the card goes.
    const header = [...sidebarRef.current?.querySelectorAll<HTMLElement>("section.directory-row") ?? []]
      .find((section) => section.dataset.directoryKey === directory.key);
    const machines = header?.querySelector<HTMLElement>(".directory-row__launchpad-cluster [aria-haspopup='menu']");
    const region = scrollRegionRef.current?.getBoundingClientRect();
    const machinesRect = machines?.getClientRects().length ? machines.getBoundingClientRect() : undefined;
    const rect = machinesRect && (!region || (machinesRect.top >= region.top && machinesRect.bottom <= region.bottom))
      ? machinesRect
      : anchor.getBoundingClientRect();
    openDirectoryTargetMenu(directory, {
      x: rect.right,
      y: rect.bottom + 4,
      anchorTop: rect.top,
      anchorLeft: rect.left,
      anchorRight: rect.right,
    }, false, true);
  });
  const startProjectCardThreadOnPeer = useEventCallback((
    instanceId: string,
    directory: NavigationDirectorySummary,
  ): void => {
    void props.onCreateThreadOnFederationTarget?.(
      instanceId,
      federationProjectDirectory(directory),
    );
  });
  const startProjectCardThreadHere = useEventCallback((
    directory: NavigationDirectorySummary,
  ): void => {
    void hoverReleasedListHandlers.openLaunchpad(directory, directory.launchpad?.backend);
  });
  const revealProjectPath = useEventCallback((path: string, label: string): void => {
    props.onRevealPath?.(path, label);
  });
  const federationViewer = federationTarget !== undefined;
  const canRevealPath = Boolean(props.onRevealPath) && !federationViewer;
  const canStartOnPeer = Boolean(props.onCreateThreadOnFederationTarget);
  const projectCard = useMemo(() => ({
    localLabel: federationViewer
      ? federationLabel ?? "This machine"
      : thisMachineLabel(props.platform),
    localDetail: federationViewer ? undefined : props.localMachineLabel,
    remoteMachineLabel: federationViewer
      ? federationLabel ?? "another machine"
      : undefined,
    revealLabel: canRevealPath ? revealInFileManagerLabel(props.platform) : undefined,
    onReveal: canRevealPath ? revealProjectPath : undefined,
    onMoveProject: federationViewer ? undefined : props.onMoveProject,
    onStartLocal: startProjectCardThreadHere,
    peers: listedFederationThreadTargets,
    onStartOnPeer: canStartOnPeer ? startProjectCardThreadOnPeer : undefined,
    onOtherMachines: listedFederationThreadTargets.length > 0
      ? openProjectCardOtherMachines
      : undefined,
  }), [
    canRevealPath,
    canStartOnPeer,
    federationLabel,
    federationViewer,
    listedFederationThreadTargets,
    openProjectCardOtherMachines,
    props.localMachineLabel,
    props.onMoveProject,
    props.platform,
    revealProjectPath,
    startProjectCardThreadHere,
    startProjectCardThreadOnPeer,
  ]);
  // One card for the project headers and the project index lane, so only
  // one is ever up and moving between them swaps it.
  const projectCardRef = useRef<ProjectHeaderCardHandle | null>(null);
  const projectCardOptions = useMemo(
    () => ({ ...projectCard, threads: renderedThreads }),
    [projectCard, renderedThreads],
  );
  const indexLaunch = useProjectIndexActions(
    renderedDirectories,
    projectCardRef,
    startProjectCardThreadHere,
    openDirectoryTargetMenu,
    listedFederationThreadTargets.length > 0,
    directoryTargetMenu,
  );

  // One card for every thread row, opened by delegation from the sidebar
  // root. Its actions are the row's context-menu handlers, bound per thread.
  const threadCardRef = useRef<SidebarThreadCardHandle | null>(null);
  useSidebarThreadCardTriggers(sidebarRef, threadCardRef);
  const readThreadForCard = useEventCallback((key: string) =>
    presentedByKey.get(key) ?? navigationThreadByKey.get(key));
  const threadCardRowFacts = useEventCallback((thread: NavigationThreadSummary) => {
    const target = thread.federation?.ref.target;
    const peerLabel = target?.scope === "remote"
      ? thread.federation?.instanceLabel ?? target.instanceId
      : federationTarget ? federationLabel ?? "another machine" : undefined;
    const openContext = thread.contextWindow ? undefined : props.readOpenThreadContext?.();
    const threadKey = threadSummaryIdentityKey(thread);
    const context = thread.contextWindow
      ?? (openContext?.threadKey === threadKey ? openContext : undefined);
    return threadInfoRowFacts(thread, {
      backendLabel: formatBackendLabel(thread.source, [...threadBackends(thread)]),
      machine: peerLabel
        ? { label: peerLabel, local: false }
        : { label: props.localMachineLabel ?? thisMachineLabel(props.platform), local: true },
      context,
      // What the row's Queued / Held, Draft and `>_` marks say.
      queue: props.queuedMessageThreadKeys?.[threadKey],
      draft: props.draftThreadKeys?.[threadKey] === true,
      commandRunning: isAgentCommandRunning(
        thread,
        threadKey,
        getThreadRowStatus(thread, props.thinkingThreadKeys),
        props.agentCommandThreadKeys,
      ),
    });
  });
  const threadCardActions = useEventCallback((
    thread: NavigationThreadSummary,
    row: HTMLElement,
  ): SidebarThreadCardActions => threadCardActionsFor(thread, row));
  const threadCardOptions = useMemo((): SidebarThreadCardOptions => ({
    contextWindows: props.contextWindows,
    snoozeClockNow: props.snoozeClockNow,
    readThread: readThreadForCard,
    rowFacts: threadCardRowFacts,
    actionsFor: threadCardActions,
    getMenuSurface: () => contextMenuRef.current,
    // Refresh the open card when the row, its owner backend, snooze clock,
    // row marks (queued, draft, command), or handlers change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [
    presentedByKey, props.contextWindows, props.snoozeClockNow, props.backends, props.remoteBackends,
    props.queuedMessageThreadKeys, props.draftThreadKeys, props.thinkingThreadKeys, props.agentCommandThreadKeys,
    props.onStopThread, props.onSetThreadSettled, props.onSetThreadSnooze, props.federationOwnerSettle,
    readThreadForCard, threadCardActions, threadCardRowFacts,
  ]);

  const togglePinDirectoryFromContextMenu = (
    directory: NavigationDirectorySummary,
  ): void => {
    setDirectoryContextMenu(undefined);
    void hoverReleasedListHandlers.setDirectoryPin?.(
      directory,
      !directory.pinnedRank,
    );
  };

  /**
   * Saves `next` as active, or first opens the Resume dialog when the paused
   * project holds wake-ups. A failed read resumes anyway: anything held stays
   * held in its thread. Resolves true once saved, false once the dialog took
   * over, or when wake-ups are held but `stillWanted` says the operator moved
   * on; rejects when the save fails.
   */
  const resumeForgeActivity = async (
    directory: NavigationDirectorySummary,
    next: ProjectForgeAutomation,
    options?: { reportError?: boolean; stillWanted?: () => boolean },
  ): Promise<boolean> => {
    const wakeups = props.onListProjectHeldWakeups
      ? await props.onListProjectHeldWakeups(directory).catch((): ProjectHeldWakeup[] => [])
      : [];
    if (wakeups.length > 0) {
      if (options?.stillWanted && !options.stillWanted()) return false;
      setDirectoryContextMenu(undefined);
      setResumeForgeDialog({ directory, automation: next, wakeups });
      return false;
    }
    await props.onSetProjectForgeAutomation?.(directory, next, options);
    return true;
  };

  // Pause Forge Activity is a checkable item, like Pinned: it toggles in
  // place and the menu stays open. Pausing keeps the per-kind switches and
  // the while-paused choices.
  const toggleForgePauseFromContextMenu = (
    directory: NavigationDirectorySummary,
  ): void => {
    // Saves are not optimistic, so a second press before the owner answers
    // would send the same change again.
    const inFlight = forgePauseInFlightRef.current;
    if (inFlight.has(directory.key)) return;
    const paused = isProjectForgeActivityPaused(directory);
    const next = withProjectForgePause(directory.forgeAutomation, !paused, Date.now());
    const request = paused
      ? resumeForgeActivity(directory, next, {
          // Dismissing the menu while held wake-ups load abandons a resume
          // that would need the dialog, so none opens unasked.
          stillWanted: () => directoryMenuKeyRef.current === directory.key,
        }).then(() => undefined)
      : props.onSetProjectForgeAutomation?.(directory, next);
    if (!request) return;
    inFlight.add(directory.key);
    // The hook raises a failure as a toast.
    void request
      .catch(() => undefined)
      .finally(() => inFlight.delete(directory.key));
  };

  const openForgeAutomationFromContextMenu = (
    directory: NavigationDirectorySummary,
  ): void => {
    setDirectoryContextMenu(undefined);
    setForgeAutomationDialog({ directory });
  };

  const removeDirectoryFromContextMenu = (
    directory: NavigationDirectorySummary,
  ): void => {
    setDirectoryContextMenu(undefined);
    void revealHoverStableSnapshot(() => props.onRemoveDirectory?.(directory));
  };

  const markSelectedDirectoryThreadsRead = (): void => {
    if (!directoryContextMenu) {
      return;
    }

    if (props.onMarkDirectoriesSeen) {
      const keys = directoryContextMenu.directories.map((directory) => directory.key);
      setDirectoryContextMenu(undefined);
      // Takes down the "New" line of an open thread in these projects, as a
      // thread's Mark Read does (`useUnreadVisitWatermark`).
      announceDirectoriesMarkedRead(keys);
      void revealHoverStableSnapshot(() => props.onMarkDirectoriesSeen!(keys));
      return;
    }

  };

  /**
   * Pinned-thread identity keys in stable global order. Pin order is global
   * across backends (mirrors directory pinning), so a single sorted array is
   * enough to compute Move Up / Move Down adjacency for the context menu.
   * Moves stay inside a pin's tier, so adjacency reads `keptAtTopThreadKeys`.
   */
  const pinnedThreadKeysInOrder = useMemo(
    () =>
      [...props.threads]
        .filter(isPinnedThread)
        .sort(comparePinnedThreads)
        .map((thread) => threadSummaryIdentityKey(thread)),
    [props.threads],
  );
  const keptAtTopThreadKeys = useMemo(
    () =>
      new Set(
        props.threads
          .filter(isKeptAtTopThread)
          .map((thread) => threadSummaryIdentityKey(thread)),
      ),
    [props.threads],
  );
  const pinTierKeysInOrder = (threadKey: string): string[] => {
    const keptAtTop = keptAtTopThreadKeys.has(threadKey);
    return pinnedThreadKeysInOrder.filter(
      (key) => keptAtTopThreadKeys.has(key) === keptAtTop,
    );
  };

  /**
   * Pinned-directory keys in stable user-curated order. Directory
   * pinning is global (backend-agnostic, see plan 2026-05-09-002),
   * so a single sorted array is enough to compute Move Up / Move
   * Down adjacency for the directory context menu.
   */
  const pinnedDirectoryKeysInOrder = useMemo(
    () =>
      [...props.directories]
        .filter(isPinnedDirectory)
        .sort(comparePinnedDirectories)
        .map((directory) => directory.key),
    [props.directories],
  );

  const indexState = directoryIndexResource?.state;
  const completeDirectoryIndex = Boolean(indexState?.page?.complete && !indexState.stale
    && (indexState.page.rangeStart ?? 0) === 0 && indexState.page.coverage.state === "complete");
  const completeThreadPinOrder = completeDirectoryIndex && indexState?.page?.counts.pinned !== undefined
    && pinnedThreadKeysInOrder.length === indexState.page.counts.pinned;

  const moveThreadFromContextMenu = (
    thread: NavigationThreadSummary,
    direction: "up" | "down",
  ): void => {
    const threadKey = threadSummaryIdentityKey(thread);
    const ordered = pinTierKeysInOrder(threadKey);
    const currentIndex = ordered.indexOf(threadKey);
    if (currentIndex === -1) return;
    const targetIndex =
      direction === "up" ? currentIndex - 1 : currentIndex + 1;
    const targetKey = ordered[targetIndex];
    const nextKeys = targetKey ? moveThreadKey(
      ordered,
      threadKey,
      targetKey,
      direction === "up" ? "before" : "after",
    ) : [];
    // Intentionally do NOT dismiss the menu after a Move — the
    // user often wants several reorder taps in a row, and
    // re-right-clicking between every one is a UX downgrade vs
    // the keyboard shortcut. The menu re-renders with fresh
    // `pinnedThreadIdsByBackend` on the snapshot reconciliation
    // tick, so subsequent Move clicks see updated adjacency.
    // Pin / Unpin / Rename / Archive are terminal actions and
    // still dismiss the menu.
    void hoverReleasedListHandlers.reorderThreadPins?.(nextKeys, { key: threadKey, direction });
  };

  // A name dropped in the project index, applied as a folder drop in the
  // Directories list is, so the two can never order projects differently.
  const dropProjectFromIndex = useEventCallback((key: string, drop: DirectoryDrop): void => {
    const directory = renderedDirectories.find((candidate) => candidate.key === key);
    if (!directory) return;
    void applyDirectoryDrop({
      directory,
      drop,
      pinnedKeys: pinnedDirectoryKeysInOrder,
      setPin: hoverReleasedListHandlers.setDirectoryPin,
      reorderPins: hoverReleasedListHandlers.reorderDirectoryPins,
    });
  });
  const moveProjectFromIndex = useEventCallback((key: string, direction: "up" | "down"): void => {
    const directory = renderedDirectories.find((candidate) => candidate.key === key);
    if (directory) moveDirectoryFromContextMenu(directory, direction);
  });
  const projectIndexReorders = Boolean(props.onSetDirectoryPin && props.onReorderDirectoryPins);

  const moveDirectoryFromContextMenu = (
    directory: NavigationDirectorySummary,
    direction: "up" | "down",
  ): void => {
    const ordered = pinnedDirectoryKeysInOrder;
    const currentIndex = ordered.indexOf(directory.key);
    if (currentIndex === -1) return;
    const targetIndex =
      direction === "up" ? currentIndex - 1 : currentIndex + 1;
    const targetKey = ordered[targetIndex];
    const nextKeys = targetKey ? moveDirectoryKey(
      ordered,
      directory.key,
      targetKey,
      direction === "up" ? "before" : "after",
    ) : [];
    // See `moveThreadFromContextMenu` for why we don't dismiss
    // the menu here.
    void hoverReleasedListHandlers.reorderDirectoryPins?.(nextKeys, { key: directory.key, direction });
  };

  const archiveThreadsFromContextMenu = (
    threads: NavigationThreadSummary[],
  ): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => archiveThreads(threads));
  };

  const unlinkThreadsFromContextMenu = (
    threads: NavigationThreadSummary[],
  ): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(async () => {
      if (props.onUnlinkThreads) {
        await props.onUnlinkThreads(threads);
        return;
      }
      for (const thread of threads) {
        await props.onSetThreadParent?.(thread, undefined);
      }
    });
  };

  const pinThreadsFromContextMenu = (
    threads: NavigationThreadSummary[],
  ): void => {
    setContextMenu(undefined);
    // Selection follows a pinned thread into the group; a closed group
    // would hide it.
    if (pinnedGroupShown && props.pinnedGroupCollapsed) {
      props.onSetPinnedGroupCollapsed?.(false);
    }
    void revealPinChange(async () => {
      for (const thread of threads) {
        await props.onSetThreadPin?.(thread, true);
      }
    });
  };

  const unpinThreadsFromContextMenu = (
    threads: NavigationThreadSummary[],
  ): void => {
    setContextMenu(undefined);
    void revealPinChange(() => Promise.all(
      threads.map((thread) => props.onSetThreadPin?.(thread, false)),
    ));
  };

  const copyFromContextMenu = (value: string): void => {
    setContextMenu(undefined);
    void copyText(value);
  };

  // One confirmation covers every PR, then they detach one at a time: each
  // detach rewrites the thread's PR list on its owner.
  const detachPullRequests = useEventCallback((
    thread: NavigationThreadSummary,
    prs: readonly PrSummary[],
  ): void => {
    if (!props.onDetachPullRequest || prs.length === 0) {
      return;
    }
    // From a chip or the PR list, not the menu: the dialog returns focus to
    // what holds it now, never to an older menu's opener.
    if (!contextMenu) {
      const active = document.activeElement;
      contextMenuOpenerRef.current =
        active instanceof HTMLElement && active !== document.body ? active : null;
    }
    setContextMenu(undefined);
    if (shouldShowDetachPullRequestWarning()) {
      setPendingDetachPullRequest({ thread, prs });
      return;
    }
    void detachEach(thread, prs);
  });
  const detachEach = async (
    thread: NavigationThreadSummary,
    prs: readonly PrSummary[],
  ): Promise<void> => {
    for (const pr of prs) {
      await props.onDetachPullRequest?.(thread, pr);
    }
  };

  // Per-thread versions of the context menu's gates, for the keyboard
  // shortcuts, which act without a menu open.
  const peerGrantsCapability = (
    thread: NavigationThreadSummary,
    capability: "environment_actions" | "launchpad_metadata" | "thread_navigation" | "turn_control",
  ): boolean => thread.federation?.peerStatus === "connected"
    && thread.federation.capabilities?.includes(capability) === true;
  const threadCanRouteRemoteCapability = (
    thread: NavigationThreadSummary,
    capability: Parameters<typeof peerGrantsCapability>[1],
  ): boolean =>
    !(thread.federation && !federationTarget)
    || peerGrantsCapability(thread, capability);
  const stopActionFor = (thread: NavigationThreadSummary): (() => Promise<void>) | undefined => {
    const { onStopThread } = props;
    // A background task can outlive the parent turn.
    if (!onStopThread || thread.threadStatus !== "active") return undefined;
    if ((thread.federation || federationTarget) && !peerGrantsCapability(thread, "turn_control")) return undefined;
    const backend = threadBackends(thread).find((candidate) => candidate.kind === thread.source);
    return backend?.available && backend.capabilities.interruptTurn ? () => onStopThread(thread) : undefined;
  };
  const threadCanRename = (thread: NavigationThreadSummary): boolean =>
    Boolean(props.onRenameThread)
    && threadSupportsRename(thread, threadBackends(thread), Boolean(federationTarget));
  const snoozeClockNow = props.snoozeClockNow;
  const threadCanMarkRead = (thread: NavigationThreadSummary): boolean =>
    Boolean(props.onMarkThreadsSeen)
    && (thread.inbox.inInbox || isThreadWoken(thread, snoozeClockNow ?? Date.now()))
    && threadCanRouteRemoteCapability(thread, "thread_navigation");
  // Settle and Snooze are the owner's. A peer that predates them gets neither
  // item on its threads, here or in its own window.
  const threadCanSettle = (thread: NavigationThreadSummary): boolean =>
    Boolean(props.onSetThreadSettled)
    && threadSettleOffered(thread, federationTarget ? props.federationOwnerSettle === true : undefined);
  const setThreadSettled = (thread: NavigationThreadSummary, settled: boolean): void => {
    setContextMenu(undefined);
    void revealHoverStableSnapshot(() => props.onSetThreadSettled?.(thread, settled));
  };
  const threadHasWorkspace = (thread: NavigationThreadSummary): boolean => {
    const directory = getThreadPrimaryDirectory(thread);
    return directory?.kind === "worktree" || (directory?.kind === "local" && Boolean(directory.path));
  };
  const threadCanCreateSubthread = (thread: NavigationThreadSummary): boolean =>
    Boolean(props.onCreateSubthread)
    && threadHasWorkspace(thread)
    && threadCanRouteRemoteCapability(thread, "launchpad_metadata")
    && threadCanRouteRemoteCapability(thread, "environment_actions");
  const threadCanFork = (thread: NavigationThreadSummary): boolean =>
    Boolean(props.onForkThread)
    && thread.source === "codex"
    && threadHasWorkspace(thread)
    && threadCanRouteRemoteCapability(thread, "turn_control")
    && canForkThread(thread);
  const threadCanUnlink = (thread: NavigationThreadSummary): boolean =>
    Boolean(thread.parentThreadId && (props.onUnlinkThreads || props.onSetThreadParent))
    && threadCanRouteRemoteCapability(thread, "thread_navigation");

  /**
   * Rename in place: in the thread's sidebar row when the list shows one,
   * else in the title strip. `origin` picks the row when the thread shows
   * more than once (the Directories lens lists it under each directory).
   */
  const startRename = (thread: NavigationThreadSummary, origin?: Element | null): void => {
    if (!threadCanRename(thread)) return;
    const threadKey = threadSummaryIdentityKey(thread);
    const sidebar = sidebarRef.current;
    // Hidden by the layout toggle, unless a reveal is peeking it open.
    const sidebarShown = sidebar !== null
      && (!sidebar.closest("[data-sidebar-hidden='true']") || sidebar.getClientRects().length > 0);
    const row = sidebarShown ? findThreadRowElement(sidebar, threadKey, origin) : null;
    if (row === null) {
      props.onRequestTitleRename?.(thread);
      return;
    }
    setRenamingRow({
      threadKey,
      directoryKey: row.getAttribute("data-thread-directory-key") ?? undefined,
    });
  };

  const requestRenameFromRow = useEventCallback((
    thread: NavigationThreadSummary,
    row: ThreadRowRef,
  ): void => {
    if (!threadCanRename(thread)) return;
    setRenamingRow({ threadKey: row.threadKey, directoryKey: row.directoryKey });
  });

  const commitRenameFromRow = useEventCallback((
    thread: NavigationThreadSummary,
    name: string | null,
  ): void => {
    setRenamingRow(undefined);
    if (name !== null) {
      void onRenameThread(thread, name);
    }
  });

  const runThreadHotkey = useEventCallback((event: KeyboardEvent): void => {
    // Settings or Automations covers the window: the open thread is not what
    // the operator is looking at.
    if (props.inert) return;
    const action = matchThreadHotkey(event);
    if (action === null) return;
    const targets = resolveThreadHotkeyTargets({
      focusedRowKey: focusedThreadRowKey(event),
      selectedKeys: threadActionKeys,
      openThreadKey: props.selectedItemKey,
    });
    const threads = (targets?.keys ?? [])
      .map((key) => navigationThreadByKey.get(key))
      .filter((thread): thread is NavigationThreadSummary => thread !== undefined);
    const thread = threads[0];
    if (thread === undefined) return;
    const single = threads.length === 1;
    const origin = event.target instanceof Element ? event.target : null;
    let handled = true;
    switch (action) {
      case "threads.rename":
        // One name cannot apply to several threads.
        handled = single && threadCanRename(thread);
        if (handled) startRename(thread, origin);
        break;
      case "threads.archive": {
        const routable = threads.filter((candidate) =>
          canArchiveThread(candidate) && threadCanRouteRemoteCapability(candidate, "turn_control"));
        // A busy thread stays, as the menu's Archive refuses it. When every
        // one is busy, the archive's refusal says why.
        const archivable = routable.filter((candidate) => threadSettleRefusal(candidate) === undefined);
        handled = routable.length > 0;
        if (!handled) break;
        if (!archivable.length) {
          void archiveThreads(routable);
          break;
        }
        if (targets?.source === "rows") {
          // Focus moves to the row that takes this one's place, so a run of
          // archives needs no mouse.
          // Measured from the focused row, not the selection's last pick:
          // the selection is in click order, the list in display order.
          const archivingKeys = new Set(archivable.map(threadSummaryIdentityKey));
          const focusedKey = focusedThreadRowKey(event);
          const focusKey = nextThreadAfterArchive(
            readVisibleThreadRowKeys(sidebarRef.current),
            archivingKeys,
            focusedKey !== undefined && archivingKeys.has(focusedKey)
              ? focusedKey
              : threadSummaryIdentityKey(archivable[archivable.length - 1]!),
          );
          window.requestAnimationFrame(() => {
            if (focusKey === undefined) return;
            findThreadRowElement(sidebarRef.current, focusKey)
              ?.querySelector<HTMLElement>(".thread-row__open")
              ?.focus();
          });
        }
        void revealHoverStableSnapshot(() => archiveThreads(archivable));
        break;
      }
      case "threads.toggle_pin": {
        const pinnable = threads.filter((candidate) => !candidate.parentThreadId);
        handled = pinnable.length > 0 && Boolean(props.onSetThreadPin);
        if (!handled) break;
        // Any unpinned thread in the set pins them all, as Finder tags do.
        if (pinnable.some((candidate) => !candidate.pinnedRank)) {
          pinThreadsFromContextMenu(pinnable.filter((candidate) => !candidate.pinnedRank));
        } else {
          unpinThreadsFromContextMenu(pinnable);
        }
        break;
      }
      case "threads.toggle_keep_at_top":
        handled = single
          && !thread.parentThreadId
          && browseMode === "directories"
          && Boolean(props.onReorderThreadPins && props.onSetThreadPin);
        if (handled) toggleKeepAtTopFromContextMenu(navigationThreadByKey.get(threadSummaryIdentityKey(thread)) ?? thread);
        break;
      case "threads.toggle_unread":
        if (single && thread.inbox.inInbox) {
          handled = threadCanMarkRead(thread);
          if (handled) {
            announceExplicitMarkRead([threadSummaryIdentityKey(thread)]);
            void revealHoverStableSnapshot(() => props.onMarkThreadsSeen?.([thread]));
          }
        } else if (single) {
          handled = Boolean(props.onMarkThreadUnread)
            && thread.updatedAt !== undefined
            && threadCanRouteRemoteCapability(thread, "thread_navigation");
          if (handled) void revealHoverStableSnapshot(() => props.onMarkThreadUnread?.(thread));
        } else {
          handled = false;
        }
        break;
      case "threads.lock":
        handled = single
          && Boolean(props.onSetThreadLock)
          && threadCanRouteRemoteCapability(thread, "turn_control");
        if (!handled) break;
        if (thread.lock) {
          unlockFromContextMenu(thread);
        } else {
          setLockDialog({ thread, mode: "lock" });
        }
        break;
      case "threads.copy_link":
        void copyText(uniqueContextMenuValues(threads.map(copyableThreadUrl)).join("\n"));
        break;
      case "threads.send_to_machine":
        handled = sendThreadsToMachine(threads, props.onSendThreadToMachine);
        break;
      case "threads.settle":
        handled = single
          && threadCanSettle(thread)
          && (thread.settledAt === undefined || Boolean(thread.pinnedRank))
          && threadSettleRefusal(thread, loadedDescendants(thread, navigationThreadByKey)) === undefined;
        if (handled) setThreadSettled(thread, true);
        break;
      case "threads.subthread_same_worktree":
      case "threads.subthread_new_worktree":
      case "threads.fork_same_worktree":
      case "threads.fork_new_worktree": {
        const fork = action === "threads.fork_same_worktree" || action === "threads.fork_new_worktree";
        const create = fork ? forkThreadFromContextMenu : createSubthreadFromContextMenu;
        handled = single && (fork ? threadCanFork(thread) : threadCanCreateSubthread(thread));
        if (!handled) break;
        if (action === "threads.fork_new_worktree" || action === "threads.subthread_new_worktree") {
          const check = props.readThreadWorktreeAvailability;
          handled = Boolean(check);
          void check?.(thread).then(({ available }) => {
            if (available) create(thread, "new-worktree");
          }, () => {});
        } else {
          create(thread, getThreadPrimaryDirectory(thread)?.kind === "worktree" ? "same-worktree" : "local");
        }
        break;
      }
      case "threads.unlink_from_parent":
        handled = single && threadCanUnlink(thread);
        if (handled) unlinkSubthreadFromContextMenu(thread);
        break;
    }
    if (handled) event.preventDefault();
  });

  useEffect(() => {
    const captureComposerThreadHotkey = (event: KeyboardEvent): void => {
      // The editor's keymap sees a keydown before the window's bubble
      // listener. ProseMirror consumes native Backspace at a block boundary,
      // and the composer's no-op Mod-U also takes ⇧⌘U, because ProseMirror
      // retries a shifted letter without Shift. Claim every thread chord
      // permitted in the composer here, through the same action/lifecycle
      // owner.
      if (threadHotkeyFocusContext(event) !== "field"
        || matchThreadHotkey(event) === null) return;
      runThreadHotkey(event);
      // Keep the editor from acting on the chord and the bubble listener
      // from dispatching it again. Unhandled chords stay with editing.
      if (event.defaultPrevented) event.stopPropagation();
    };
    window.addEventListener("keydown", captureComposerThreadHotkey, true);
    window.addEventListener("keydown", runThreadHotkey);
    return () => {
      window.removeEventListener("keydown", captureComposerThreadHotkey, true);
      window.removeEventListener("keydown", runThreadHotkey);
    };
  }, [runThreadHotkey]);

  const contextMenuThreads = contextMenu?.threads ?? [];
  const contextMenuIsBulk = contextMenuThreads.length > 1;
  // A remote-owned row pinned into the main window's list can be removed from
  // this viewer independently of owner-routed thread actions.
  const contextMenuIsMainWindowRemoteRow = Boolean(
    contextMenu &&
      !contextMenuIsBulk &&
      contextMenu.thread.federation &&
      !federationTarget,
  );
  const canRemoveRemotePin = (thread: NavigationThreadSummary): boolean => Boolean(
    thread.federation
    && !federationTarget
    && !thread.federation.derivedFromMountedParent
    && props.onRemoveRemoteThreadPin,
  );
  const contextMenuCanRemoveRemotePin = Boolean(
    contextMenu && !contextMenuIsBulk && canRemoveRemotePin(contextMenu.thread),
  );
  const contextMenuCanRouteRemoteCapability = (
    capability: "environment_actions" | "launchpad_metadata" |
      "thread_navigation" | "turn_control",
  ): boolean =>
    !contextMenuIsMainWindowRemoteRow
    || Boolean(
      contextMenu?.thread.federation?.peerStatus === "connected"
      && contextMenu.thread.federation.capabilities?.includes(capability),
    );
  const contextMenuCanRename =
    contextMenu && !contextMenuIsBulk
      ? canRenameThread(contextMenu.thread)
        && contextMenuCanRouteRemoteCapability("turn_control")
      : false;
  // A lock refuses turns on the owner, so a remote row needs the same grant
  // as starting one there.
  const contextMenuCanLock = Boolean(
    contextMenu
      && !contextMenuIsBulk
      && props.onSetThreadLock
      && contextMenuCanRouteRemoteCapability("turn_control"),
  );
  const contextMenuCanArchive =
    contextMenu && !contextMenuIsBulk
      ? canArchiveThread(contextMenu.thread)
        && contextMenuCanRouteRemoteCapability("turn_control")
      : false;
  const contextMenuCanMarkUnread = Boolean(
    contextMenu &&
      !contextMenuIsBulk &&
      !contextMenu.thread.inbox.inInbox &&
      contextMenu.thread.updatedAt !== undefined &&
      contextMenuCanRouteRemoteCapability("thread_navigation") &&
      props.onMarkThreadUnread,
  );
  const contextMenuCanMarkRead = Boolean(
    contextMenu &&
      !contextMenuIsBulk &&
      threadCanMarkRead(contextMenu.thread),
  );
  // A transfer needs a thread this window owns, on any backend: a peer's row
  // belongs to its owner, and a native sub-agent belongs to its parent. A
  // thread that already moved points at its continuation instead.
  const contextMenuCanSendToMachine = Boolean(
    contextMenu &&
      !contextMenuIsBulk &&
      props.onSendThreadToMachine &&
      canSendThreadToMachine(contextMenu.thread),
  );
  const contextMenuCanContinueAfter = Boolean(
    contextMenu &&
      !contextMenuIsBulk &&
      props.onContinueAfter,
  );
  const contextMenuDependencyCount = contextMenu && contextMenuCanContinueAfter
    ? readThreadDependencyIndicator(dependencyIndicators, contextMenu.thread)?.count ?? 0
    : 0;
  // The menu holds the row from when it opened. Stop and Archive need its current state.
  const contextMenuSingleThread = contextMenu && !contextMenuIsBulk
    ? navigationThreadByKey.get(threadSummaryIdentityKey(contextMenu.thread))
      ?? contextMenu.thread
    : undefined;
  const contextMenuStop = contextMenuSingleThread && stopActionFor(contextMenuSingleThread);
  // A collapsed parent's row still reports the count of unloaded sub-threads.
  const contextMenuArchiveGroup = useMemo(
    () => contextMenuSingleThread
      ? countArchiveGroup(contextMenuSingleThread, navigationThreads, navigationThreadByKey)
      : undefined,
    [contextMenuSingleThread, navigationThreadByKey, navigationThreads],
  );
  const contextMenuChildThreadCount = contextMenuArchiveGroup?.childCount ?? 0;
  const contextMenuHasChildThreads = contextMenuChildThreadCount > 0;
  const contextMenuUngroupLabel = `Ungroup ${
    contextMenuChildThreadCount === 1
      ? "1 sub-thread"
      : `${contextMenuChildThreadCount} sub-threads`
  }`;
  const contextMenuArchiveGroupLabel = contextMenuArchiveGroup
    ? `Archive ${contextMenuArchiveGroup.exact ? "" : "at least "}${
        contextMenuArchiveGroup.threadCount
      } threads`
    : "";
  const contextMenuSettleGroup = useMemo(
    () => contextMenuSingleThread
      ? countSettleGroup(contextMenuSingleThread, navigationThreads, navigationThreadByKey, {
          settled: contextMenuSingleThread.settledAt === undefined,
        })
      : undefined,
    [contextMenuSingleThread, navigationThreadByKey, navigationThreads],
  );
  const contextMenuSettleHasSubthreads = (contextMenuSettleGroup?.childCount ?? 0) > 0;
  const contextMenuSettleGroupLabel = contextMenuSettleGroup
    ? `Settle ${contextMenuSettleGroup.exact ? "" : "at least "}${
        contextMenuSettleGroup.threadCount
      } threads`
    : "";
  const contextMenuUnsettleGroupLabel = contextMenuSettleGroup
    ? `Unsettle ${contextMenuSettleGroup.exact ? "" : "at least "}${
        contextMenuSettleGroup.threadCount
      } threads`
    : "";
  const contextMenuPrimaryDirectory = contextMenu
    ? getThreadPrimaryDirectory(contextMenu.thread)
    : undefined;
  const contextMenuLocalPath = contextMenuPrimaryDirectory?.kind === "local"
    ? contextMenuPrimaryDirectory.path
    : undefined;
  const contextMenuWorktreePath = contextMenuPrimaryDirectory?.kind === "worktree"
    ? contextMenuPrimaryDirectory
    : undefined;
  const contextMenuWorktreeCopyPath =
    contextMenuWorktreePath?.worktreePath ?? contextMenuWorktreePath?.path;
  const contextMenuHasWorktreeWorkspace = Boolean(contextMenuWorktreePath);
  // A local directory is not necessarily a Git checkout. Never borrow a
  // local directory's Git status for a thread owned by another instance.
  const contextMenuGitStatus = !contextMenu?.thread.federation
    ? props.directories.find((directory) =>
        Boolean(directory.path) && (
          directory.path === (contextMenuWorktreeCopyPath ?? contextMenuLocalPath)
          || directory.path === contextMenuWorktreePath?.path
        ),
      )?.gitStatus
    : undefined;
  const contextMenuCanCreateWorktree = contextMenuGitStatus?.worktreeCreationAvailable !== false
    && Boolean(
      contextMenuGitStatus?.worktreeCreationAvailable
      || contextMenuGitStatus?.currentBranch
      || contextMenuHasWorktreeWorkspace
      || contextMenu?.thread.observedGitBranch
      || contextMenu?.thread.gitBranch,
    );
  const contextMenuThreadKey = contextMenu ? threadSummaryIdentityKey(contextMenu.thread) : undefined;
  // `contextMenu.thread` is a snapshot from when the menu opened. The pin
  // checks toggle with the menu still open, so pin state reads the live row.
  const contextMenuPinThread = contextMenu
    ? navigationThreadByKey.get(contextMenuThreadKey!) ?? contextMenu.thread
    : undefined;
  const contextMenuArchiveRefusals = contextMenuCanArchive
    ? archiveRefusals(contextMenuPinThread!, contextMenuHasChildThreads, navigationThreadByKey)
    : undefined;
  // Return on a checkable item closes the menu instead of toggling it again.
  const closeContextMenuOnEnter = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    setContextMenu(undefined);
  };
  const closeDirectoryContextMenuOnEnter = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    setDirectoryContextMenu(undefined);
  };
  // The row whose ⋮ button owns the open menu, for its `aria-expanded`. A PR
  // chip's right-click menu is a different menu, so it leaves ⋮ collapsed,
  // and so does the menu hanging from the thread card's own ⋮.
  const actionsMenuThreadKey = contextMenu?.pullRequest || contextMenu?.overCard
    ? undefined
    : contextMenuThreadKey;
  const [worktreeAvailability, setWorktreeAvailability] = useState<{ key: string; available: boolean; thread?: NavigationThreadSummary }>();
  const readThreadWorktreeAvailability = props.readThreadWorktreeAvailability;
  const contextMenuThread = contextMenu?.thread;
  useEffect(() => {
    if (!contextMenuThread || !contextMenuThreadKey || !readThreadWorktreeAvailability) {
      return;
    }
    let cancelled = false;
    setWorktreeAvailability(undefined);
    void readThreadWorktreeAvailability(contextMenuThread).then(
      (availability) => {
        if (!cancelled) setWorktreeAvailability({ key: contextMenuThreadKey, ...availability });
      },
      () => {
        if (!cancelled) setWorktreeAvailability({ key: contextMenuThreadKey, available: false });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [contextMenuThread, contextMenuThreadKey, readThreadWorktreeAvailability]);
  const {
    checking: checkingWorktreeAvailability,
    canCreateWorktree: canCreateContextMenuWorktree,
  } = resolveContextMenuWorktreeState({
    hasAsyncCheck: Boolean(readThreadWorktreeAvailability),
    contextMenuThreadKey,
    resolvedAvailability: worktreeAvailability,
    localCanCreateWorktree: contextMenuCanCreateWorktree,
  });
  const contextMenuBranchName = contextMenu?.thread.gitBranch;
  const contextMenuPullRequest = contextMenu?.pullRequest;
  // A project that never merges this PR's base offers no merge here.
  const contextMenuMerge = useThreadPullRequestMerge(contextMenuPullRequest && pullRequestMerge
    && projectMergesPullRequest(
      findThreadProjectDirectory(contextMenu.thread, props.directories)?.forgeAutomation,
      contextMenuPullRequest.baseRefName,
    )
    ? contextMenu.thread
    : undefined);
  // Opened from the row, not a chip: one item detaches the thread's PRs.
  // Minimal's single chip draws no ✕, so this is its visible way.
  const contextMenuPrThread = contextMenu && !contextMenuIsBulk && !contextMenuPullRequest
    ? contextMenuPinThread : undefined;
  const contextMenuAttachments = useThreadPullRequestAttachments(contextMenuPrThread);
  const contextMenuRowPullRequests = contextMenuAttachments.prs ?? [];
  const contextMenuCopyPullRequests = contextMenuAttachments.prs ?? contextMenuPrThread?.prs ?? [];
  const contextMenuCopyCount = contextMenuCopyPullRequests.length;
  const contextMenuDetachCount = props.onDetachPullRequest ? contextMenuRowPullRequests.length : 0;
  const contextMenuPrStatus = contextMenuAttachments.loading ? "Loading pull requests…"
    : contextMenuAttachments.failed ? "Couldn’t load all pull requests" : undefined;

  useLayoutEffect(() => {
    const menu = contextMenuRef.current;
    if (!contextMenu || !menu) return;
    const position = placeThreadContextMenu(contextMenu.requestedPosition, menu.getBoundingClientRect());
    if (contextMenu.position?.x === position.x && contextMenu.position.y === position.y) return;
    setContextMenu({ ...contextMenu, position });
  }, [contextMenu, contextMenuCopyCount, contextMenuDetachCount, contextMenuPrStatus]);

  const contextMenuIsSubthread = Boolean(
    !contextMenuIsBulk && contextMenu?.thread.parentThreadId,
  );
  // Sub-thread / fork are available from child cards too: spawning from a child
  // re-parents the new thread to the group root (one level deep, inserted below
  // the source), so there is no orphaned-grandchild risk to gate against.
  const contextMenuCanCreateSubthread = Boolean(
    contextMenu && !contextMenuIsBulk && threadCanCreateSubthread(contextMenu.thread),
  );
  // The parent's machine leads, so the first row of the cascade is the one
  // the plain row click would have used.
  const contextMenuParentTarget = contextMenu?.thread.federation?.ref.target;
  const contextMenuParentInstanceId =
    contextMenuParentTarget && isRemoteFederationTarget(contextMenuParentTarget)
      ? contextMenuParentTarget.instanceId
      : undefined;
  const contextMenuParentMachine = contextMenuParentInstanceId
    ? federationThreadTargets.find((target) =>
      target.instanceId === contextMenuParentInstanceId)
    : undefined;
  // A worktree on another machine needs the parent's project there, and the
  // branch it starts from may not be the parent's, so each machine is asked
  // once the flyout is first shown rather than on every right-click.
  const subthreadWorktreeFlyout = Boolean(
    canCreateContextMenuWorktree && props.readSubthreadWorktreeBase,
  );
  const [subthreadFlyoutShownKey, setSubthreadFlyoutShownKey] = useState<string>();
  useEffect(() => {
    setSubthreadFlyoutShownKey(undefined);
  }, [contextMenuThreadKey]);
  const onSubthreadFlyoutOpenChange = useCallback(
    (open: boolean) => {
      if (open && contextMenuThreadKey) {
        setSubthreadFlyoutShownKey(contextMenuThreadKey);
      }
    },
    [contextMenuThreadKey],
  );
  const worktreeParent = (worktreeAvailability?.key === contextMenuThreadKey ? worktreeAvailability?.thread : undefined)
    ?? contextMenuThread;
  const contextMenuParentBranch = worktreeParent
    ? getThreadNamedBranch(worktreeParent)
    : undefined;
  const subthreadProject = worktreeParent
    ? getSubthreadProjectIdentity(worktreeParent, props.directories)
    : undefined;
  // Read through a ref: the provider changes identity whenever this
  // window's directories do, and a new check callback would ask every
  // machine again, flashing each row back to "Checking…" while it is open.
  const readSubthreadWorktreeBaseRef = useRef(props.readSubthreadWorktreeBase);
  readSubthreadWorktreeBaseRef.current = props.readSubthreadWorktreeBase;
  const checkSubthreadWorktreeMachine = useCallback(
    async (
      instanceId: string,
      project: FederationProjectDirectory,
    ): Promise<FederationProjectCheckResult> => {
      const readSubthreadWorktreeBase = readSubthreadWorktreeBaseRef.current;
      if (!readSubthreadWorktreeBase) {
        return true;
      }
      try {
        const base = await readSubthreadWorktreeBase(
          instanceId === SUBTHREAD_THIS_MACHINE ? undefined : instanceId,
          project,
          contextMenuParentBranch,
        );
        if (!base) {
          return false;
        }
        if (base.available) {
          return { present: true, detail: base.baseBranch };
        }
        return base.cause === "no-branch"
          ? {
              present: false,
              detail: "No branch",
              title: `${project.label} there is on no branch to start a worktree from`,
            }
          : {
              present: false,
              detail: "No worktrees",
              ...(base.reason ? { title: base.reason } : {}),
            };
      } catch (error) {
        // Unlike a chat, a worktree cannot start without a branch to show,
        // so a failed read blocks the row instead of reading as present.
        return {
          present: false,
          detail: "Couldn't check",
          title: error instanceof Error ? error.message : String(error),
        };
      }
    },
    [contextMenuParentBranch],
  );
  const subthreadWorktreeChecks = useFederationProjectChecks({
    check: checkSubthreadWorktreeMachine,
    directory: subthreadProject,
    open:
      subthreadWorktreeFlyout
      && !checkingWorktreeAvailability
      && subthreadFlyoutShownKey !== undefined
      && subthreadFlyoutShownKey === contextMenuThreadKey,
    targets: contextMenuParentInstanceId
      ? [
          ...listedFederationThreadTargets.filter((target) =>
            target.instanceId !== contextMenuParentInstanceId),
          { instanceId: SUBTHREAD_THIS_MACHINE, availability: "available" },
        ]
      : listedFederationThreadTargets,
  });
  const subthreadWorktreeChoice = (
    key: string,
    machineLabel: string,
  ): Pick<SubthreadMachineChoice, "baseBranch" | "blocked" | "blockedTitle" | "pending"> => {
    if (!subthreadWorktreeFlyout) {
      return {};
    }
    if (!subthreadProject) {
      // Nothing to look for on another machine, so nothing to start there.
      return { blocked: FEDERATION_PROJECT_STATE_LABEL.missing };
    }
    const check = subthreadWorktreeChecks?.[key];
    if (!check || check.state === "checking") {
      // Disabled until it answers, unlike "New chat on": a worktree's row
      // names the branch it starts from, and there is none to name yet.
      return {
        blocked: FEDERATION_PROJECT_STATE_LABEL.checking,
        blockedTitle: `Looking for ${subthreadProject.label} on ${machineLabel}`,
        pending: true,
      };
    }
    if (check.state === "missing") {
      return check.detail
        ? {
            blocked: check.detail,
            ...(check.title ? { blockedTitle: check.title } : {}),
          }
        : {
            blocked: FEDERATION_PROJECT_STATE_LABEL.missing,
            blockedTitle: `${machineLabel} has no project named ${subthreadProject.label}`,
          };
    }
    return check.detail
      ? { baseBranch: check.detail }
      : { blocked: "Couldn't check" };
  };
  const localMachineLabel = props.localMachineLabel ?? "This machine";
  const subthreadMachines: SubthreadMachineChoice[] | undefined =
    contextMenuCanCreateSubthread && listedFederationThreadTargets.length > 0
      ? [
          ...(contextMenuParentInstanceId
            ? [{
                instanceId: contextMenuParentInstanceId,
                label:
                  contextMenuParentMachine?.shortLabel
                  ?? contextMenuParentMachine?.label
                  ?? contextMenu?.thread.federation?.instanceLabel
                  ?? contextMenuParentInstanceId,
                // A parent on an offline peer is disabled like any offline
                // machine. A parent missing from the target list has already
                // passed this menu's capability gate, so it can host the child.
                availability: contextMenuParentMachine?.availability ?? "available",
                parent: true,
                ...(subthreadWorktreeFlyout && checkingWorktreeAvailability
                  ? { blocked: FEDERATION_PROJECT_STATE_LABEL.checking, pending: true }
                  : subthreadWorktreeFlyout && contextMenuParentBranch
                    ? { baseBranch: contextMenuParentBranch }
                    : {}),
              }]
            : []),
          {
            label: localMachineLabel,
            availability: "available" as const,
            parent: !contextMenuParentInstanceId,
            ...(contextMenuParentInstanceId
              ? subthreadWorktreeChoice(SUBTHREAD_THIS_MACHINE, localMachineLabel)
              : subthreadWorktreeFlyout && checkingWorktreeAvailability
                ? { blocked: FEDERATION_PROJECT_STATE_LABEL.checking, pending: true }
                : subthreadWorktreeFlyout && contextMenuParentBranch
                  ? { baseBranch: contextMenuParentBranch }
                  : {}),
          },
          // Connected machines in the order every machine picker uses, so
          // a row sits where it does in "New chat on".
          ...listedFederationThreadTargets
            .filter((target) => target.instanceId !== contextMenuParentInstanceId)
            .map((target) => ({
              instanceId: target.instanceId,
              label: target.shortLabel ?? target.label,
              availability: target.availability,
              parent: false,
              ...subthreadWorktreeChoice(target.instanceId, target.label),
            })),
        ]
      : undefined;
  const contextMenuCanFork = Boolean(
    contextMenu && !contextMenuIsBulk && threadCanFork(contextMenu.thread),
  );
  const contextMenuCanUnlinkSubthread = Boolean(
    contextMenu && !contextMenuIsBulk && threadCanUnlink(contextMenu.thread),
  );
  // Remote rows CAN pin here: the rank is viewer-owned (stored on the
  // remote_thread_pins row), so the owner's list never learns about it.
  const contextMenuCanPin = Boolean(
    contextMenu &&
      !contextMenuIsBulk &&
      !contextMenuIsSubthread &&
      props.onSetThreadPin,
  );
  /**
   * Move Up / Move Down show as menu items only when the target
   * thread is pinned (reorder only applies inside the pinned
   * section), the reorder IPC is wired, AND the active lens actually
   * renders a pinned section: Directories, or the Pinned group in Updated
   * and Created. With pinned threads kept in place, those two are pure
   * sorts, so a reorder there would move a thread within a list whose
   * order is invisible — the row would not budge and the menu's
   * Move Up / Move Down hint would advertise a shortcut those rows don't
   * carry. Rows below the group are unpinned, so they get none.
   * Each item is then disabled when the thread is at the top / bottom
   * of the global pinned section. We render the items even when
   * disabled so the menu layout doesn't jump as the user walks the
   * list.
   */
  const contextMenuShowMoveItems = Boolean(
    !contextMenuIsBulk &&
      lensShowsPinOrder(browseMode, pinnedThreadsOnTop) &&
      contextMenuPinThread?.pinnedRank &&
      props.onReorderThreadPins,
  );
  const contextMenuPinTierKeys = contextMenu
    ? pinTierKeysInOrder(threadSummaryIdentityKey(contextMenu.thread))
    : [];
  const contextMenuPinnedThreadIndex = contextMenu
    ? contextMenuPinTierKeys.indexOf(
        threadSummaryIdentityKey(contextMenu.thread),
      )
    : -1;
  const contextMenuPinnedThreadCount = contextMenuPinTierKeys.length;
  const contextMenuCanMoveUp =
    contextMenuShowMoveItems && (contextMenuPinnedThreadIndex > 0 || !completeThreadPinOrder);
  const contextMenuCanMoveDown =
    contextMenuShowMoveItems &&
    contextMenuPinnedThreadIndex >= 0 &&
    (contextMenuPinnedThreadIndex < contextMenuPinnedThreadCount - 1 || !completeThreadPinOrder);
  const contextMenuHasPinAction = contextMenuCanPin;
  // Keep Checkout Awake: only a PwrAgent worktree can hibernate. A remote
  // row needs the grant a restore on its owner does.
  const contextMenuCanKeepAwake = Boolean(
    contextMenuPinThread
      && !contextMenuIsBulk
      && props.onSetThreadCheckoutHibernation
      && contextMenuCanRouteRemoteCapability("turn_control")
      && contextMenuPinThread.linkedDirectories.some((directory) =>
        directory.kind === "worktree" && toolWorktreeRootOwner(directory.worktreePath) === "pwragent"),
  );
  // The checkable items share one section and the check column.
  const contextMenuHasCheckSection = contextMenuHasPinAction || contextMenuCanKeepAwake;
  // Keep at Top only means something where pin order is visible.
  const contextMenuCanKeepAtTop = Boolean(
    contextMenuHasPinAction
      && !contextMenuIsBulk
      && lensShowsPinOrder(browseMode, pinnedThreadsOnTop)
      && props.onReorderThreadPins,
  );
  // Settle sits right below the pin items. A settled row offers Unsettle in
  const contextMenuHasCreationActions =
    contextMenuCanCreateSubthread || contextMenuCanFork;
  const contextMenuHasManagementActions =
    contextMenuCanUnlinkSubthread ||
    contextMenuShowMoveItems ||
    contextMenuCanRename ||
    contextMenuCanLock ||
    contextMenuCanContinueAfter ||
    Boolean(contextMenuStop) ||
    contextMenuCanMarkRead ||
    contextMenuCanMarkUnread ||
    contextMenuCanSendToMachine;
  // A peer's row unbinds on its owner, which must take it. In a peer's
  // window the host passes no handler unless that peer does.
  const contextMenuHasBindings = Boolean(
    !contextMenuIsBulk &&
      contextMenu &&
      props.onUnbindMessagingBinding &&
      messagingUnbindOffered(contextMenu.thread, federationTarget ? true : undefined),
  );

  const bulkRemovableRemotePins = contextMenuThreads.filter(canRemoveRemotePin);
  const bulkPinnableThreads = contextMenuThreads.filter(
    (thread) => !thread.parentThreadId,
  );
  const bulkPinnedThreads = bulkPinnableThreads.filter(isPinnedThread);
  const bulkUnpinnedThreads = bulkPinnableThreads.filter(
    (thread) => !isPinnedThread(thread),
  );
  const bulkCanPin = Boolean(
    props.onReorderThreadPins || props.onSetThreadPin,
  );
  const bulkUnlinkableThreads = contextMenuThreads.filter(
    (thread) => Boolean(thread.parentThreadId),
  );
  // Busy state reads the live rows: the selection is a snapshot from when the
  // menu opened, and a thread can start a turn with the menu still open.
  const bulkArchivableThreads = contextMenuThreads.filter((thread) =>
    canArchiveThread(thread) && threadCanRouteRemoteCapability(thread, "turn_control")
    && liveSettleRefusal(thread, navigationThreadByKey) === undefined);
  // A selection settles as the single menu does, tray by tray. Memoize so
  // unrelated Sidebar renders while the menu is open do not re-index all threads.
  const bulkSettle = useMemo(
    () =>
      contextMenuIsBulk && props.onSetThreadSettled
        ? bulkSettleTargets(
            contextMenuThreads,
            navigationThreadByKey,
            (thread) =>
              threadSettleOffered(
                thread,
                federationTarget ? props.federationOwnerSettle === true : undefined,
              ),
          )
        : undefined,
    [
      contextMenuIsBulk,
      contextMenuThreads,
      federationTarget,
      navigationThreadByKey,
      props.federationOwnerSettle,
      props.onSetThreadSettled,
    ],
  );
  const bulkMarkReadableThreads = contextMenuThreads.filter(threadCanMarkRead);
  const bulkCanMarkRead = bulkMarkReadableThreads.length > 0;
  const bulkHasPinActions =
    bulkCanPin &&
    (bulkPinnedThreads.length > 0 || bulkUnpinnedThreads.length > 0);
  // Every selected thread must be one Send to Another Machine offers alone.
  const bulkCanSendToMachine = contextMenuIsBulk && Boolean(props.onSendThreadToMachine)
    && contextMenuThreads.every(canSendThreadToMachine);
  const bulkHasManagementActions = Boolean(
    (bulkUnlinkableThreads.length > 0
      && (props.onUnlinkThreads || props.onSetThreadParent)) ||
      bulkCanMarkRead ||
      bulkCanSendToMachine,
  );
  const bulkThreadLinks = uniqueContextMenuValues(
    contextMenuThreads.map(copyableThreadUrl),
  );
  const bulkThreadIds = uniqueContextMenuValues(
    contextMenuThreads.map((thread) => thread.id),
  );
  const bulkThreadPaths = uniqueContextMenuValues(
    contextMenuThreads.flatMap((thread) =>
      thread.linkedDirectories.map(
        (directory) => directory.worktreePath ?? directory.path,
      ),
    ),
  );
  const bulkBranchNames = uniqueContextMenuValues(
    contextMenuThreads.map((thread) => thread.gitBranch),
  );

  const directoryContextMenuDirectories =
    directoryContextMenu?.directories ?? [];
  const directoryContextMenuIsBulk =
    directoryContextMenuDirectories.length > 1;
  // A placeholder stands for a peer's project: its menu offers that
  // project's Forge Automation and nothing that needs a local checkout.
  const directoryMenuIsPlaceholder =
    directoryContextMenu?.directory.localAvailability === "unconfigured";
  const directoryMenuCanMarkRead = Boolean(props.onMarkDirectoriesSeen && !directoryMenuIsPlaceholder);
  // The project's owner settles its own idle Unpinned roots. A peer window
  // offers it only when that peer advertises Settle.
  const directoryMenuCanSettleUnpinned = Boolean(
    props.onSettleDirectoryUnpinned
      && !directoryContextMenuIsBulk
      && !directoryMenuIsPlaceholder
      && (directoryContextMenu?.directory.kind === "directory" || directoryContextMenu?.directory.kind === "workspace")
      && (!federationTarget || props.federationOwnerSettle === true),
  );
  // Thread maintenance runs on this machine only; a placeholder or a peer
  // window has no provider, so the item hides itself there.
  const directoryMenuCleanUpPath = !directoryContextMenuIsBulk && !directoryMenuIsPlaceholder
    && directoryContextMenu?.directory.kind === "directory"
    ? directoryContextMenu.directory.path
    : undefined;
  const directoryMenuCanCleanUp = Boolean(openThreadMaintenance && directoryMenuCleanUpPath);
  const directoryMenuCanArchive = Boolean(props.onArchiveDirectories
    && !directoryMenuIsPlaceholder
    && directoryContextMenuDirectories.some((directory) => directory.kind === "directory" || directory.kind === "workspace"));
  const directoryMenuCanPin = Boolean(
    !directoryContextMenuIsBulk
      && !directoryMenuIsPlaceholder
      && directoryContextMenu
      && props.onSetDirectoryPin,
  );
  const directoryMenuCanRemove = Boolean(
    !directoryContextMenuIsBulk
      && !directoryMenuIsPlaceholder
      && props.onRemoveDirectory
      && directoryContextMenu?.directory.kind === "directory"
      && !directoryContextMenu.directory.checkoutPaths
      && directoryContextMenu.directory.counts?.total === 0,
  );

  // Same shape as the thread context menu's "Move" items, applied
  // to the directory context menu. Directory pinning is global so
  // a single sorted array drives both adjacency checks.
  const directoryMenuShowMoveItems = Boolean(
    !directoryContextMenuIsBulk
      && directoryContextMenu?.directory.pinnedRank
      && props.onReorderDirectoryPins,
  );
  const directoryMenuPinnedIndex = directoryContextMenu
    ? pinnedDirectoryKeysInOrder.indexOf(directoryContextMenu.directory.key)
    : -1;
  const directoryMenuCanMoveUp =
    directoryMenuShowMoveItems && (directoryMenuPinnedIndex > 0 || !completeDirectoryIndex);
  const directoryMenuCanMoveDown =
    directoryMenuShowMoveItems &&
    directoryMenuPinnedIndex >= 0 &&
    (directoryMenuPinnedIndex < pinnedDirectoryKeysInOrder.length - 1 || !completeDirectoryIndex);
  const directoryMenuHasPinActions =
    directoryMenuCanPin || directoryMenuShowMoveItems;
  // The project's own folder: shown and copied from here by keyboard as well
  // as from its hover card.
  const directoryMenuPath = !directoryContextMenuIsBulk && !directoryMenuIsPlaceholder
    && (directoryContextMenu?.directory.kind === "directory"
      || directoryContextMenu?.directory.kind === "workspace")
    ? directoryContextMenu.directory.path
    : undefined;
  const directoryMenuForgeRepository =
    !directoryContextMenuIsBulk && !directoryMenuIsPlaceholder && props.onOpenForgePermissions
      ? directoryContextMenu?.directory.repositoryKey
        ?? directoryContextMenu?.directory.gitStatus?.originRepository
      : undefined;
  // The live row, so Pause Forge Activity reads what the owner stored after
  // a toggle while the menu stays open.
  const directoryMenuDirectory = directoryContextMenu
    ? props.directories.find((directory) => directory.key === directoryContextMenu.directory.key)
      ?? directoryContextMenu.directory
    : undefined;
  const directoryMenuCanForgeAutomation = Boolean(
    !directoryContextMenuIsBulk
      && directoryMenuDirectory
      && props.onSetProjectForgeAutomation
      && canEditProjectForgeAutomation(
        directoryMenuDirectory,
        federationTarget !== undefined,
        props.federationOwnerForgeAutomation === true,
        peerAdvertisesForgeAutomation,
      ),
  );
  const directoryMenuHasForgeSection =
    directoryMenuCanForgeAutomation || directoryMenuForgeRepository !== undefined;

  /**
   * The thread card's open icons and its "Open in…" overflow, each opening
   * `folder`, the thread's primary one. Apps and the file manager are this
   * machine's, so only a local thread with a folder gets them; the
   * integrated terminal runs wherever the thread does.
   */
  function threadCardOpen(
    thread: NavigationThreadSummary,
    folder: { label: string; path: string } | undefined,
  ): { row: ThreadCardOpenTarget[]; more: ThreadCardOpenTarget[]; run: (target: ThreadCardOpenTarget) => void } | undefined {
    const local = !thread.federation && !federationTarget;
    const applications = props.localApplications;
    const openApplication = getDesktopApi()?.openApplication;
    const localFolder = local && !thread.workspaceMissing ? folder : undefined;
    const terminal = props.onOpenThreadTerminal && !federationViewer ? threadTerminalRequest(thread) : undefined;
    const openable = (candidate: { canOpenWorkspace: boolean }) => candidate.canOpenWorkspace;
    const withApps = localFolder && applications && openApplication ? applications : undefined;
    const targets = threadCardOpenTargets({
      editors: withApps?.editors.filter(openable) ?? [],
      ...(withApps ? { preferredEditorId: resolvePreferredEditor(withApps)?.id } : {}),
      terminals: withApps?.terminals.filter(openable) ?? [],
      ...(withApps ? { preferredTerminalId: withApps.preferredTerminalId.value } : {}),
      integratedTerminal: terminal !== undefined,
      ...(localFolder && canRevealPath ? { fileManagerLabel: revealInFileManagerLabel(props.platform) } : {}),
    });
    if (!targets.row.length) return undefined;
    const run = (target: ThreadCardOpenTarget): void => {
      if (target.kind === "integrated-terminal") {
        if (!terminal) return;
        // The panel belongs to the thread view, so the thread opens first,
        // as a plain row click opens it: a single selection, anchored here.
        selectionAnchorKeyRef.current = threadSummaryIdentityKey(thread);
        selectionAnchorDirectoryKeyRef.current = undefined;
        setThreadBatch(undefined);
        props.onSelectThread(thread);
        props.onOpenThreadTerminal?.(terminal.threadKey, terminal.cwd, terminal.remote);
        return;
      }
      if (!localFolder) return;
      if (target.kind === "file-manager") {
        props.onRevealPath?.(localFolder.path, localFolder.label);
        return;
      }
      void openApplication?.({
        applicationId: target.application.id,
        kind: target.application.kind,
        targetPath: localFolder.path,
      }).catch((error: unknown) => {
        console.warn("[sidebar] Could not open the thread's folder", error);
      });
    };
    return { ...targets, run };
  }

  /**
   * The thread card's actions: the context menu's handlers and gates for one
   * thread, plus the composer's open-in-app request for the owning machine.
   */
  function threadCardActionsFor(
    thread: NavigationThreadSummary,
    row: HTMLElement,
  ): SidebarThreadCardActions {
    const live = navigationThreadByKey.get(threadSummaryIdentityKey(thread)) ?? thread;
    const peer = thread.federation;
    const peerTarget = peer?.ref.target.scope === "remote"
      && !thread.checkoutHibernated
      && peer.peerStatus === "connected"
      && peer.capabilities?.includes("remote_window")
      ? peer.ref.target
      : undefined;
    const openApplication = getDesktopApi()?.openApplication;
    const branch = getThreadNamedBranch(thread);
    const facts = threadCardRowFacts(thread);
    const prUrl = facts.pr?.pr.url;
    const folder = facts.folders[0];
    const open = threadCardOpen(thread, folder);
    // The card's ⋯ holds both archives for a thread with sub-threads. Its
    // row's own count answers here, on every hover and update; the loaded
    // rows, which can run ahead of that count, are walked only on a click.
    const hasChildThreads = ordinaryChildCountOf(live) > 0;
    const openMenu = (from?: SidebarThreadCardMenuAnchor): (() => void) => {
      // From the card's ⋮, the menu hangs from that button over the card,
      // which stays up while it is open. From elsewhere (a parent's Archive)
      // the card closes, so the menu hangs from the row's own ⋮, or the row.
      const rect = (from?.button ?? row.querySelector<HTMLElement>(".thread-row__overflow-button") ?? row)
        .getBoundingClientRect();
      const position: ThreadContextMenuPosition = {
        x: rect.left,
        y: rect.bottom + 4,
        anchorTop: rect.top,
        anchorLeft: rect.left,
        anchorRight: rect.right,
      };
      openThreadContextMenu(
        thread,
        position,
        open?.more.length ? { targets: open.more, run: open.run } : undefined,
        from !== undefined,
      );
      if (from) cardMenuRef.current = { position, onClose: from.onClose };
      // The card's buttons stay out of the Tab order and close with it, so
      // focus goes back to the row when the menu closes.
      contextMenuOpenerRef.current = row.querySelector<HTMLElement>(".thread-row__open");
      // Only the menu this opened: a right-click that ended it has its own
      // menu up by the time the closing card asks.
      return () => setContextMenu((current) => current?.requestedPosition === position ? undefined : current);
    };
    const settleDescendants = loadedDescendants(live, navigationThreadByKey);
    const settleGroup = hasChildThreads || settleDescendants.length > 0
      ? countSettleGroup(live, navigationThreads, navigationThreadByKey, {
          settled: live.settledAt === undefined,
        })
      : undefined;
    const settle = buildThreadCardSettleAction(
      live,
      props.snoozeClockNow ?? Date.now(),
      {
        windowOwnerTakesSettle: federationTarget ? props.federationOwnerSettle === true : undefined,
        canSettle: Boolean(props.onSetThreadSettled),
        canSnooze: Boolean(props.onSetThreadSnooze),
        descendants: settleDescendants,
        ...(settleGroup && settleGroup.childCount > 0 ? { group: settleGroup } : {}),
      },
      {
        onSetSettled: (target, settled) => {
          void revealHoverStableSnapshot(() => props.onSetThreadSettled?.(target, settled));
        },
        onSetSnooze: (target, until) => {
          void revealHoverStableSnapshot(() => props.onSetThreadSnooze?.(target, until));
        },
        onOpenCustomSnooze: (target) => {
          contextMenuOpenerRef.current = row.querySelector<HTMLElement>(".thread-row__open");
          setSnoozeCustomTargets([target]);
        },
      },
    );
    return {
      ...(peerTarget && openApplication && folder && !thread.workspaceMissing ? {
        peerTerminal: {
          instanceId: peerTarget.instanceId,
          label: `Open terminal on ${facts.machine.label}`,
          run: (applicationId: string) => {
            void openApplication({ applicationId, federationTarget: peerTarget, kind: "terminal", targetPath: folder.path })
              .catch((error: unknown) => {
                console.warn("[sidebar] Could not open the thread's folder", error);
              });
          },
        },
      } : {}),
      ...(open?.row.length ? { open: { targets: open.row, run: open.run } } : {}),
      ...(branch ? { copyBranch: () => copyFromContextMenu(branch) } : {}),
      ...(folder ? { copyFolder: () => copyFromContextMenu(folder.path) } : {}),
      ...(prUrl
        ? {
            showPullRequest: () => {
              // The row's own chip shows the PR's card, and its rollup the
              // card of several; a density that hides them opens the lead PR.
              const shown = (element: HTMLElement) => element.getClientRects().length > 0;
              if (facts.pr?.more) {
                const rollup = [...row.querySelectorAll<HTMLElement>("[data-pr-rollup]")].find(shown);
                if (rollup) rollup.click();
                else defaultOpenPullRequest(prUrl);
                return;
              }
              const chip = [...row.querySelectorAll<HTMLElement>("[data-pr-chip]")]
                .find((element) => element.dataset.prUrl === prUrl && shown(element));
              if (chip) chip.focus();
              else defaultOpenPullRequest(prUrl);
            },
          }
        : {}),
      ...(!thread.parentThreadId && props.onSetThreadPin
        ? { pin: { pinned: Boolean(live.pinnedRank), toggle: () => togglePinFromContextMenu(live) } }
        : {}),
      stop: stopActionFor(thread),
      ...(threadCanMarkRead(thread) ? { markRead: () => markReadFromContextMenu([thread]) } : {}),
      ...(!hasChildThreads && canArchiveThread(thread) && threadCanRouteRemoteCapability(thread, "turn_control")
        && threadSettleRefusal(live) === undefined
        ? {
            archive: () => {
              // A sub-thread loaded before its parent's count caught up:
              // the menu offers the two archives instead.
              if (countArchiveGroup(live, navigationThreads, navigationThreadByKey).childCount > 0) openMenu();
              else archiveFromContextMenu(thread);
            },
          }
        : {}),
      ...(settle ? { settle } : {}),
      openMenu,
    };
  }

  // Compile JSX separately from setup so both functions stay optimizable by V8.
  function renderSidebarLayout() {
    return (
      <SidebarModelCatalog.Provider value={sidebarModels}>
      <ListLeavingContext.Provider value={leavingStore}>
      <aside
        ref={sidebarRef}
        className="sidebar"
        aria-label="Threads"
        inert={props.inert ? true : undefined}
        onKeyDown={(event) => {
          const origin = event.target;
          if (event.key !== "Escape" || event.repeat || event.defaultPrevented || event.nativeEvent.isComposing
            || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
            || props.inert || !props.onRequestComposerFocus
            || !(origin instanceof HTMLButtonElement) || origin !== document.activeElement
            || !origin.matches(".thread-row__open[aria-current='true']")
            || !event.currentTarget.contains(origin)) return;
          // Dismissal handlers on document and window run after React's
          // handler. Check the native event after it finishes bubbling.
          const keyboardEvent = event.nativeEvent;
          window.setTimeout(() => {
            if (!keyboardEvent.defaultPrevented && sidebarRef.current?.contains(origin)
              && document.activeElement === origin && origin.getAttribute("aria-current") === "true"
              && !origin.closest("[inert]")) {
              props.onRequestComposerFocus?.(origin);
            }
          }, 0);
        }}
      >
        {/* Mounted here because this is where the thread set and the jump
            handlers already live, but it PORTALS onto document.body — the
            sidebar is a container-query element (a containing block for fixed
            descendants) and ⌘B hides it with `display: none`. */}
        {props.threadJumpOpen ? (
          <SidebarSearchPopup
            threads={props.threads}
            thinkingThreadKeys={props.thinkingThreadKeys}
            projects={props.directories}
            onJumpToProject={(directory) => {
              props.onBrowseModeChange("directories");
              // The reveal leaves focus alone: the launchpad's composer takes
              // it, so the operator can type the new thread straight away.
              setProjectReveal({ key: directory.key });
              if (props.onJumpToProject) props.onJumpToProject(directory);
              else void props.onOpenLaunchpad(directory);
            }}
            onJumpToThread={(thread) => {
              setJumpedThread(thread);
              (props.onJumpToThread ?? props.onSelectThread)(thread);
            }}
            onJumpToRemoteThread={props.onJumpToRemoteThread ? (thread) => {
              setJumpedThread(thread);
              props.onJumpToRemoteThread?.(thread);
            } : undefined}
            onSearchAllThreads={props.onSearchAllThreads}
            settings={props.jumpPaletteSettings}
            onClose={() => props.onThreadJumpOpenChange?.(false)}
          />
        ) : null}
        {/* The resize seam is NOT here — see SidebarResizeHandle, rendered by
            the shell as this aside's sibling so it can straddle the border
            that `overflow: hidden` keeps every child from reaching. */}
        <SidebarMasthead
          sidebarProps={props}
          federationLabel={federationLabel}
          keybindings={keybindings}
        />

        {federationLabel || federationTarget ? (
          // The remote machine's identity gets the same pill treatment as
          // the local profile/runtime rows below (which are hidden in a
          // federation window) — full name visible, tooltip + copy for the
          // instance id, instead of a truncated masthead suffix.
          <div className="runtime-identity" aria-label="Remote instance">
            <FederationRemoteBadge
              className="runtime-identity__button"
              textClassName="runtime-identity__text sidebar__federation-label"
            />
          </div>
        ) : null}

        {!federationLabel && props.runtimeIdentity ? (
          <div className="runtime-identity" aria-label="Runtime identity">
            <RuntimeIdentityButton
              copied={copiedRuntimeValue === "cwd"}
              label={formatRuntimePath(props.runtimeIdentity.cwd)}
              value={props.runtimeIdentity.cwd}
              valueKind="cwd"
              onCopied={setCopiedRuntimeValue}
            />
            {runtimeGitRefLabel && runtimeGitRefValue ? (
              <RuntimeIdentityButton
                copied={copiedRuntimeValue === "branch"}
                copyLabel={
                  props.runtimeIdentity.detachedHead ? "commit SHA" : "branch name"
                }
                label={runtimeGitRefLabel}
                value={runtimeGitRefValue}
                valueKind="branch"
                onCopied={setCopiedRuntimeValue}
              />
            ) : null}
          </div>
        ) : null}

        {props.allMachines && props.allMachinesHeader ? (
          <div className="sidebar__all-machines-bar">
            {props.allMachinesHeader}
          </div>
        ) : null}

        {!props.allMachines && !federationLabel && (props.activeProfile || props.onOpenFactory) ? (
          <SidebarProfileIdentityStrip
            activeProfile={props.activeProfile}
            profiles={props.profiles}
            profileLabel={profileLabel}
            profileTooltip={profileTooltip}
            profileMenuVisible={profileMenuVisible}
            onOpenFactory={props.onOpenFactory}
            onRefreshRateLimits={props.onRefreshRateLimits}
            onRequestAntigravityQuota={props.onRequestAntigravityQuota}
            onOpenProfile={props.onOpenProfile}
            onToggleMenu={(event) => {
              event.stopPropagation();
              setContextMenu(undefined);
              setDirectoryContextMenu(undefined);
              setDirectoryTargetMenu(undefined);
              setProfileMenuOpen((open) => !open);
            }}
            onCloseMenu={closeProfileMenu}
          />
        ) : null}

        {/* The masthead error slot is gone. It rendered five unrelated
            failures through one `? :` chain, so a stale create error masked a
            fresh rename error, none of them could be dismissed or timed out,
            and each one permanently shortened the thread list. Create, rename,
            and archive failures now go to the durable notice stack; the
            directory-picker and launchpad failures render at their own
            controls in the composer, which stay on screen. */}

        <section
          className={`sidebar__section sidebar__section--fill${
            projectIndexShown ? " sidebar__section--with-project-index" : ""
          }`}
          aria-label="Thread browser"
          ref={threadBrowserRef}
        >
          <div className="sidebar__lens-row">
            <div className="lens-switch" role="tablist" aria-label="Thread lenses">
              {BROWSE_MODES.map((mode) =>
                mode === "attention" ? (
                  <AttentionLensTab
                    key={mode}
                    active={props.browseMode === mode}
                    countsReady={Boolean(ownerCounts)}
                    activeThreadCount={attentionCounts.activeLocal}
                    remoteActiveThreadCount={
                      remoteSignalVisible ? attentionCounts.activeRemote : undefined
                    }
                    reviewThreadCount={attentionCounts.review}
                    approvalThreadCount={attentionCounts.approval}
                    inputThreadCount={attentionCounts.input}
                    questionThreadCount={attentionCounts.question}
                    failedThreadCount={attentionCounts.failed}
                    operatorWaitCounts={attentionCounts}
                    disabled={props.threadLensesEmpty}
                    onSelect={() => props.onBrowseModeChange(mode)}
                    scope={attentionScope}
                    onSelectScope={props.onAttentionScopeChange}
                    reactionFacets={effectiveAttentionReactionFacets}
                    reactionFilter={props.browseMode === mode ? reactionFilter : undefined}
                    onReactionFilterChange={onReactionFilterChange
                      ? (filter) => onReactionFilterChange(mode, filter) : undefined}
                  />
                ) : mode === "directories" ? (
                  <DirectoriesLensTab
                    key={mode}
                    tabRef={directoriesTabRef}
                    active={props.browseMode === mode}
                    counts={ownerCounts?.threadStates ?? (ownerCounts ? {} : undefined)}
                    gitCounts={ownerCounts?.threadGitStates}
                    allMachines={props.allMachines}
                    partialCounts={props.allMachinesPartialCounts}
                    note={props.allMachinesFilterCardNote}
                    onSelect={() => props.onBrowseModeChange(mode)}
                    filter={directoryFilter}
                    onFilterChange={props.onDirectoryFilterChange}
                    onOpenFilterDialog={() => {
                      openFilterDialogRef.current?.(directoriesTabRef.current);
                    }}
                    // Updated and Created count every thread outside Settled,
                    // which is Directories' population too.
                    reactionFacets={effectiveLensReactionFacets}
                  />
                ) : (
                  <LensTab
                    key={mode}
                    mode={mode}
                    active={props.browseMode === mode}
                    // Counted off the very list the lens renders, so the badge and
                    // the rows can't disagree. Only Drafts counts: Updated and
                    // Created hold every thread, and Directories is a different
                    // unit — numbers there would say nothing you'd act on.
                    count={mode === "drafts" ? draftCount : undefined}
                    countLabel={
                      mode === "drafts"
                        ? formatDraftThreadCount(draftCount)
                        : undefined
                    }
                    caption={browseModeCaptions[mode]}
                    disabled={props.threadLensesEmpty}
                    onSelect={() => props.onBrowseModeChange(mode)}
                    reactions={onReactionFilterChange && lensFiltersByReaction(mode) ? {
                      facets: reactionFacetsByLens[mode],
                      filter: props.browseMode === mode ? reactionFilter : undefined,
                      onChange: (filter) => onReactionFilterChange(mode, filter),
                    } : undefined}
                  />
                ),
              )}
            </div>
            {projectIndexEnabled || props.onDensityChange ? (
              <SidebarViewMenu
                density={props.density}
                onDensityChange={props.onDensityChange}
                onOpenAppearanceSettings={props.onOpenAppearanceSettings}
                projectIndex={
                  projectIndexEnabled
                    ? {
                        hidden: props.projectIndexHidden ?? false,
                        unavailableReason: projectIndexUnavailableReason,
                        onToggle: () =>
                          props.onProjectIndexHiddenChange?.(!props.projectIndexHidden),
                      }
                    : undefined
                }
              />
            ) : null}
          </div>

          {projectIndexShown && onProjectIndexWidthChange ? (
            <ProjectIndex
              projects={projectIndexEntries}
              unmatchedProjects={unmatchedProjectIndexEntries}
              scrollRegionRef={scrollRegionRef}
              scrollRegionId={scrollRegionId}
              spy={props.browseMode === "directories" && !listStatus}
              width={props.projectIndexWidth ?? null}
              onWidthChange={onProjectIndexWidthChange}
              onJump={jumpToProject}
              onOpenContextMenu={openProjectIndexContextMenu}
              onDropProject={projectIndexReorders && !props.allMachines ? dropProjectFromIndex : undefined}
              onMoveProject={projectIndexReorders && !props.allMachines ? moveProjectFromIndex : undefined}
              projectCard={indexLaunch.projectCard}
              onNewThread={indexLaunch.onNewThread}
              onOpenMachineMenu={indexLaunch.onOpenMachineMenu}
              machineMenuKey={indexLaunch.machineMenuKey}
            />
          ) : null}
          <div
            ref={scrollRegionRef}
            id={scrollRegionId}
            className="sidebar__scroll-region"
            onClickCapture={hoverStableSnapshot.onClickCapture}
            onFocusCapture={hoverStableSnapshot.onFocusCapture}
            onBlurCapture={hoverStableSnapshot.onBlurCapture}
            onPointerCancel={hoverStableSnapshot.onPointerCancel}
            onPointerLeave={hoverStableSnapshot.onPointerLeave}
            onPointerOut={hoverStableSnapshot.onPointerOut}
            onPointerOver={hoverStableSnapshot.onPointerOver}
          >
            {attentionScope && props.onAttentionScopeChange ? (
              <AttentionScopeStrip
                scope={attentionScope}
                count={attentionScopeCount(attentionScope, attentionCounts)}
                onShowAll={() => props.onAttentionScopeChange?.(undefined)}
              />
            ) : null}
            {reactionFilter && onReactionFilterChange && reactionLens ? (
              <EmojiFilterActiveStrip
                facets={reactionFacetsByLens[reactionLens]}
                filter={reactionFilter}
                onChange={(filter) => onReactionFilterChange(reactionLens, filter)}
              />
            ) : null}
            <SidebarDirectoriesFilterControls
              sidebarProps={props}
              directoryFilter={directoryFilter}
              directoriesTabRef={directoriesTabRef}
              openFilterDialogRef={openFilterDialogRef}
              effectiveFilterMatches={effectiveFilterMatches}
              ownerCounts={ownerCounts}
              effectiveLensReactionFacets={effectiveLensReactionFacets}
              keybindings={keybindings}
            />
            {props.browseMode === "drafts" && renderedThreads.length > 0 && Boolean(props.unassignedThreadDraftCount) ? (
              <p className="sidebar-empty">Older drafts are also available. Use Recover Draft in a composer to choose one.</p>
            ) : null}
            {listStatus ? (
              <>
                {listStatus}
                {lensPager}
              </>
            ) : directoryFilter && effectiveFilterMatches?.keys.size === 0
              && !heldDirectoryFilter?.membership.size ? (
              <DirectoryFilterEmpty filter={directoryFilter} onChange={props.onDirectoryFilterChange} />
            ) : props.browseMode === "directories" ? (
              <DirectoriesList
                threadFilter={heldDirectoryThreadFilter}
                // A start the filter would hide waits until it is cleared.
                startingThreads={directoryFilter ? NO_STARTING_THREADS : startingThreads}
                onSelectStartingThread={props.onSelectPendingLaunchpad}
                emptyLabel={props.threadLensesEmpty ? "No threads yet." : undefined}
                footer={directoriesFooter}
                onOpenSubthreadDraftContextMenu={openSubthreadDraftMenu}
                projectReveal={projectReveal}
                onProjectRevealComplete={handleProjectRevealComplete}
                pagedNavigation={revealedPagedNavigation}
                presentationOrder={hoverStableSnapshot.value.order}
                selectedThreadDirectoryKeys={props.selectedThreadDirectoryKeys}
                directoryDisclosure={props.directoryDisclosure}
                approvalRequestThreadKeys={props.approvalRequestThreadKeys}
                terminalThreadKeys={props.terminalThreadKeys}
                inputRequestThreadKeys={props.inputRequestThreadKeys}
                queuedMessageThreadKeys={props.queuedMessageThreadKeys}
                draftThreadKeys={props.draftThreadKeys}
                composerSourceThreadKey={props.composerSourceThreadKey}
                actionsMenuThreadKey={actionsMenuThreadKey}
                renamingRow={renamingRow}
                onRequestRenameThread={requestRenameFromRow}
                onCommitRenameThread={commitRenameFromRow}
                directories={renderedDirectories}
                revealSelectedThreadRequest={directoryRevealRequest}
                selectedItemKey={props.selectedItemKey}
                selectedDirectoryKeys={selectedDirectoryKeys}
                batchThreadKeys={batchThreadKeys}
                thinkingThreadKeys={props.thinkingThreadKeys}
                agentCommandThreadKeys={props.agentCommandThreadKeys}
                threads={renderedThreads}
                onOpenThreadContextMenu={openThreadContextMenu}
                onOpenLaunchpad={hoverReleasedListHandlers.openLaunchpad}
                onOpenFederationTargetMenu={
                  listedFederationThreadTargets.length > 0
                    ? openDirectoryTargetMenu
                    : undefined
                }
                openFederationTargetMenuDirectoryKey={indexLaunch.headerMenuKey}
                projectCardRef={projectCardRef}
                onPrefetchPullRequests={forwardedPrefetchPullRequests}
                onPrefetchGitWorkingState={forwardedPrefetchGitWorkingState}
                onPrefetchTranscript={forwardedPrefetchTranscript}
                onRevealSelectedThreadComplete={
                  forwardedRevealSelectedThreadComplete
                }
                onDetachPullRequests={detachPullRequests}
                // Pins reorder against the whole project, which a filter hides;
                // All Machines spans multiple owners, so cross-owner pin ranks stay read-only.
                onReorderThreadPins={directoryFilter || props.allMachines ? undefined
                  : hoverReleasedListHandlers.reorderThreadPins}
                // A merged tray holds several owners' children and no owner's saved order.
                onUpdateSubthreadOrder={
                  props.allMachines ? undefined : hoverReleasedListHandlers.updateSubthreadOrder
                }
                onNestThread={hoverReleasedListHandlers.nestThread}
                onSetSubthreadsCollapsed={
                  hoverReleasedListHandlers.setSubthreadsCollapsed
                }
                onSetDirectoryPin={hoverReleasedListHandlers.setDirectoryPin}
                onReorderDirectoryPins={
                  hoverReleasedListHandlers.reorderDirectoryPins
                }
                onSetDirectoryThreadsCollapsed={
                  hoverReleasedListHandlers.setDirectoryThreadsCollapsed
                }
                onSetDirectorySettledCollapsed={
                  hoverReleasedListHandlers.setDirectorySettledCollapsed
                }
                onOpenArchiveSettledMenu={
                  // The app's Archive Settled session runs the choice; a host
                  // without one offers no menu.
                  openArchiveSettled
                  && (props.onArchiveThreads || props.onArchiveThread)
                  && (!federationTarget || props.federationOwnerSettle === true)
                    ? archiveSettled.openMenu
                    : undefined
                }
                openArchiveSettledMenuDirectoryKey={archiveSettled.menu?.directory.key}
                onSetDirectorySnoozedCollapsed={
                  hoverReleasedListHandlers.setDirectorySnoozedCollapsed
                }
                snoozeClockNow={snoozeClockNow}
                onOpenDirectoryContextMenu={
                  props.onSetDirectoryPin || props.onMarkDirectoriesSeen || props.onMarkThreadsSeen || props.onArchiveDirectories
                    ? openDirectoryContextMenu
                    : undefined
                }
                placeholderOffersDirectoryContextMenu={placeholderOffersProjectMenu}
                onOpenPullRequestContextMenu={openPullRequestContextMenu}
                onSelectDirectory={selectDirectoryFromList}
                onSelectThread={selectThreadFromList}
                onSetReaction={forwardedSetThreadReaction}
                onSetThreadPin={hoverReleasedListHandlers.setThreadPin}
                onUnbindMessagingBinding={forwardedUnbindMessagingBinding}
              />
            ) : (
              renderedThreads.length === 0 && startingThreads.length === 0 && !visitingThread ? (
                <>
                  {lensEmptyMessage}
                  {lensPager}
                  {startActions}
                </>
              ) : (
                <RecentsList
                  pager={lensPager}
                  footer={startActions}
                  pinnedResourceId={pinnedGroupShown ? PINNED_GROUP_RESOURCE_ID : undefined}
                  pinnedGroupCollapsed={props.pinnedGroupCollapsed}
                  onSetPinnedGroupCollapsed={props.onSetPinnedGroupCollapsed}
                  listSection={listSection}
                  onReorderThreadPins={pinnedGroupShown
                    ? hoverReleasedListHandlers.reorderThreadPins : undefined}
                  emptyMessage={lensEmptyMessage}
                  visitingThread={visitingThread}
                  visitingLabel={visitingThreadLabels[props.browseMode]}
                  startingThreads={startingThreads}
                  onSelectStartingThread={props.onSelectPendingLaunchpad}
                  onOpenSubthreadDraftContextMenu={openSubthreadDraftMenu}
                  pagedNavigation={revealedPagedNavigation}
                  resourceIds={props.allMachines ? undefined : listResourceIds}
                  presentationOrder={hoverStableSnapshot.value.order}
                  loadedThreads={presentedThreads}
                  approvalRequestThreadKeys={props.approvalRequestThreadKeys}
                  terminalThreadKeys={props.terminalThreadKeys}
                  inputRequestThreadKeys={props.inputRequestThreadKeys}
                  queuedMessageThreadKeys={props.queuedMessageThreadKeys}
                  draftThreadKeys={props.draftThreadKeys}
                  composerSourceThreadKey={props.composerSourceThreadKey}
                  snoozeClockNow={snoozeClockNow}
                  actionsMenuThreadKey={actionsMenuThreadKey}
                  renamingRow={renamingRow}
                  onRequestRenameThread={requestRenameFromRow}
                  onCommitRenameThread={commitRenameFromRow}
                  revealSelectedThreadRequest={revealSelectedThreadRequest}
                  selectedThreadKey={props.selectedItemKey}
                  batchThreadKeys={batchThreadKeys}
                  thinkingThreadKeys={props.thinkingThreadKeys}
                  agentCommandThreadKeys={props.agentCommandThreadKeys}
                  threads={renderedThreads}
                  onOpenThreadContextMenu={openThreadContextMenu}
                  onOpenPullRequestContextMenu={openPullRequestContextMenu}
                  onPrefetchPullRequests={forwardedPrefetchPullRequests}
                  onPrefetchGitWorkingState={forwardedPrefetchGitWorkingState}
                  onPrefetchTranscript={forwardedPrefetchTranscript}
                  onRevealSelectedThreadComplete={
                    forwardedRevealSelectedThreadComplete
                  }
                  onDetachPullRequests={detachPullRequests}
                  onUpdateSubthreadOrder={
                    props.allMachines ? undefined : hoverReleasedListHandlers.updateSubthreadOrder
                  }
                  onNestThread={hoverReleasedListHandlers.nestThread}
                  onSetSubthreadsCollapsed={
                    hoverReleasedListHandlers.setSubthreadsCollapsed
                  }
                  onSelectThread={selectThreadFromList}
                  onSetReaction={forwardedSetThreadReaction}
                  onSetThreadPin={hoverReleasedListHandlers.setThreadPin}
                  onUnbindMessagingBinding={forwardedUnbindMessagingBinding}
                />
              )
            )}
            {listStatus ? null : (
              <SelectedThreadDock
                regionRef={scrollRegionRef}
                thread={dockedThread}
                threadKey={dockedThread ? selectedItemKey : undefined}
                status={dockedThread
                  ? getThreadRowMark(dockedThread, getThreadRowStatus(dockedThread, props.thinkingThreadKeys))
                  : undefined}
                remoteWork={dockedThread ? isThreadRemoteWorkHere(dockedThread) : false}
                projectLabel={dockedThreadProjectLabel}
                ancestorThreadKeys={dockedThreadAncestorKeys}
                directoryKeys={props.selectedThreadDirectoryKeys ?? EMPTY_DIRECTORY_KEYS}
                onRevealHiddenThread={revealDockedThread}
              />
            )}
          </div>
        </section>
        {federationLabel ? null : props.footerStatus}

        {(function renderThreadContextMenu() {
          // Always compute menu presets against live wall-clock time when the
          // menu renders rather than `snoozeClockNow`, which only ticks on
          // snooze wake transitions.
          const menuSnoozeNow = Date.now();
          const contextMenuThreadSettled = Boolean(
            contextMenuPinThread && contextMenuPinThread.settledAt !== undefined && !contextMenuPinThread.pinnedRank,
          );
          const contextMenuCanSettle = Boolean(
            contextMenuPinThread && !contextMenuIsBulk && threadCanSettle(contextMenuPinThread),
          );
          const contextMenuSettleRefusal = contextMenuCanSettle && !contextMenuThreadSettled
            ? threadSettleRefusal(contextMenuPinThread!, loadedDescendants(contextMenuPinThread!, navigationThreadByKey))
            : undefined;
          const threadCanSnooze = (thread: NavigationThreadSummary): boolean =>
            Boolean(props.onSetThreadSnooze)
            && threadSnoozeOffered(thread, federationTarget ? props.federationOwnerSettle === true : undefined);
          const contextMenuCanSnooze = Boolean(
            contextMenuPinThread && !contextMenuIsBulk && threadCanSnooze(contextMenuPinThread),
          );
          const snoozeThreads = (threads: NavigationThreadSummary[], until: number | null): void => {
            setContextMenu(undefined);
            let sent = 0;
            const undo: ThreadPlacementUndoEntry[] = [];
            void revealHoverStableSnapshot(async () => {
              for (const thread of threads) {
                const keepError = sent++ > 0;
                await props.onSetThreadSnooze?.(thread, until,
                  props.onThreadPlacementUndo ? { keepError, undo } : keepError ? { keepError } : undefined);
              }
              props.onThreadPlacementUndo?.(until === null ? "wake" : "snooze", undo);
            });
          };
          const openCustomSnoozeDialog = (threads: NavigationThreadSummary[]): void => {
            setContextMenu(undefined);
            setSnoozeCustomTargets(threads);
          };
          const bulkSnoozableThreads = contextMenuIsBulk
            ? contextMenuThreads.filter(threadCanSnooze)
            : [];
          const bulkSnoozedThreads = bulkSnoozableThreads.filter((thread) =>
            isThreadSnoozed(thread, menuSnoozeNow),
          );
          const contextMenuThreadIsSnoozed = Boolean(
            contextMenuPinThread && isThreadSnoozed(contextMenuPinThread, menuSnoozeNow),
          );
          const settleThreads = (threads: NavigationThreadSummary[], settled: boolean): void => {
            setContextMenu(undefined);
            // Only the first request clears the last settle notice, so an
            // earlier thread's refusal stays shown while the rest settle.
            let sent = 0;
            const undo: ThreadPlacementUndoEntry[] = [];
            const settleOne = async (thread: NavigationThreadSummary): Promise<void> => {
              const keepError = sent++ > 0;
              const response = await props.onSetThreadSettled?.(thread, settled,
                props.onThreadPlacementUndo ? { keepError, undo } : keepError ? { keepError } : undefined);
              // Refused, the tray stays out, so the selected threads it held
              // back settle on their own.
              if (settled && (!response || response.refusal)) {
                for (const held of bulkSettle?.held.get(threadSummaryIdentityKey(thread)) ?? []) await settleOne(held);
              }
            };
            void revealHoverStableSnapshot(async () => {
              for (const thread of threads) await settleOne(thread);
              props.onThreadPlacementUndo?.(settled ? "settle" : "unsettle", undo);
            });
          };
          const prepareAction = contextMenu && !federationTarget && submitPreparation
            ? sidebarPrepareMenuSection(
              contextMenuIsBulk ? contextMenuThreads : [contextMenu.thread],
              contextMenu.pullRequest?.url,
              (items) => {
                setContextMenu(undefined);
                setPrepareItems(items);
              },
            )
            : null;
          return (
            contextMenu ? (
              <div
                ref={contextMenuRef}
                className={`thread-context-menu${
                  contextMenuHasCheckSection ? " thread-context-menu--check-column" : ""
                }${contextMenu.pullRequest ? " thread-context-menu--pull-request" : ""}${
                  contextMenu.overCard ? " thread-context-menu--over-card" : ""
                }`}
                role="menu"
                aria-label={
                  contextMenuIsBulk
                    ? `Actions for ${formatThreadCount(contextMenuThreads.length).toLowerCase()} selected`
                    : undefined
                }
                style={{
                  left: contextMenu.position?.x ?? contextMenu.requestedPosition.x,
                  top: contextMenu.position?.y ?? contextMenu.requestedPosition.y,
                  visibility: contextMenu.position ? undefined : "hidden",
                }}
                onClick={(event) => event.stopPropagation()}
              >
                {contextMenuIsBulk ? (
                  joinMenuSections([
                    prepareAction,
                    bulkRemovableRemotePins.length > 0 ? (
                        <div key="remote-pins" className="thread-context-menu__section">
                          <button
                            aria-label={`Remove ${formatThreadCount(bulkRemovableRemotePins.length)} from My List. Threads on their owning instances are untouched.`}
                            className="thread-context-menu__button--stacked"
                            role="menuitem"
                            type="button"
                            onClick={() => removeRemotePinsFromContextMenu(bulkRemovableRemotePins)}
                          >
                            <span>Remove {formatThreadCount(bulkRemovableRemotePins.length)} from My List</span>
                            <span className="thread-context-menu__item-detail">
                              Keeps {bulkRemovableRemotePins.length === 1 ? "the thread on its instance" : "threads on their owning instances"}
                            </span>
                          </button>
                        </div>
                    ) : null,
                    bulkHasPinActions ? (
                      <div key="pin" className="thread-context-menu__section">
                        {bulkPinnedThreads.length > 0 ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => unpinThreadsFromContextMenu(bulkPinnedThreads)}
                          >
                            Unpin {formatThreadCount(bulkPinnedThreads.length)}
                          </button>
                        ) : null}
                        {bulkUnpinnedThreads.length > 0 ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => pinThreadsFromContextMenu(bulkUnpinnedThreads)}
                          >
                            Pin {formatThreadCount(bulkUnpinnedThreads.length)}
                          </button>
                        ) : null}
                      </div>
                    ) : null,
                    // Snooze, Settle, Unsettle and Archive put threads away,
                    // as in the single thread's menu.
                    bulkSnoozableThreads.length > 0 || bulkSettle?.settle.length || bulkSettle?.unsettle.length
                      || bulkSettle?.working || bulkArchivableThreads.length > 0 ? (
                      <div key="put-away" className="thread-context-menu__section">
                        {bulkSnoozedThreads.length > 0 ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => snoozeThreads(bulkSnoozedThreads, null)}
                          >
                            Unsnooze {formatThreadCount(bulkSnoozedThreads.length)}
                          </button>
                        ) : null}
                        {bulkSnoozableThreads.length > 0 ? (
                          <SnoozeMenuCascade
                            label={`Snooze ${formatThreadCount(bulkSnoozableThreads.length)}`}
                            now={menuSnoozeNow}
                            onSelectPreset={(until) => snoozeThreads(bulkSnoozableThreads, until)}
                            onSelectCustom={() => openCustomSnoozeDialog(bulkSnoozableThreads)}
                          />
                        ) : null}
                        {bulkSettle?.settle.length ? (
                          <button
                            aria-label={bulkSettle.working
                              ? `Settle ${formatThreadCount(bulkSettle.settleCount)}. Skips ${formatThreadCount(bulkSettle.working).toLowerCase()} working`
                              : undefined}
                            className={bulkSettle.working ? "thread-context-menu__button--stacked" : undefined}
                            role="menuitem"
                            type="button"
                            onClick={() => settleThreads(bulkSettle.settle, true)}
                          >
                            <span>Settle {formatThreadCount(bulkSettle.settleCount)}</span>
                            {bulkSettle.working ? (
                              <span className="thread-context-menu__item-detail">
                                Skips {formatThreadCount(bulkSettle.working).toLowerCase()} working
                              </span>
                            ) : null}
                          </button>
                        ) : bulkSettle?.working ? (
                          <button
                            aria-disabled="true"
                            className="thread-context-menu__button--stacked"
                            role="menuitem"
                            type="button"
                            onClick={(event) => event.preventDefault()}
                          >
                            <span>Settle</span>
                            <span className="thread-context-menu__item-detail">
                              {formatThreadCount(bulkSettle.working)} working; settle them once idle
                            </span>
                          </button>
                        ) : null}
                        {bulkSettle?.unsettle.length ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => settleThreads(bulkSettle.unsettle, false)}
                          >
                            Unsettle {formatThreadCount(bulkSettle.unsettleCount)}
                          </button>
                        ) : null}
                        {bulkArchivableThreads.length > 0 ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() =>
                              archiveThreadsFromContextMenu(bulkArchivableThreads)
                            }
                          >
                            Archive {formatThreadCount(bulkArchivableThreads.length)}
                          </button>
                        ) : null}
                      </div>
                    ) : null,
                    bulkHasManagementActions ? (
                      <div key="manage" className="thread-context-menu__section">
                        {bulkCanSendToMachine ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => {
                              setContextMenu(undefined);
                              sendThreadsToMachine(contextMenuThreads, props.onSendThreadToMachine);
                            }}
                          >
                            Send {formatThreadCount(contextMenuThreads.length)} to Another Machine…
                          </button>
                        ) : null}
                        {bulkCanMarkRead ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => markReadFromContextMenu(bulkMarkReadableThreads)}
                          >
                            Mark {formatThreadCount(bulkMarkReadableThreads.length)} Read
                          </button>
                        ) : null}
                        {bulkUnlinkableThreads.length > 0
                          && (props.onUnlinkThreads || props.onSetThreadParent) ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() =>
                              unlinkThreadsFromContextMenu(bulkUnlinkableThreads)
                            }
                          >
                            Unlink {formatThreadCount(bulkUnlinkableThreads.length)} from
                            Parent
                          </button>
                        ) : null}
                      </div>
                    ) : null,
                    <div key="copy" className="thread-context-menu__section">
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => copyFromContextMenu(bulkThreadLinks.join("\n"))}
                      >
                        Copy Thread Links
                      </button>
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => copyFromContextMenu(bulkThreadIds.join("\n"))}
                      >
                        Copy Thread IDs
                      </button>
                      {bulkThreadPaths.length > 0 ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() => copyFromContextMenu(bulkThreadPaths.join("\n"))}
                        >
                          Copy Thread Paths
                        </button>
                      ) : null}
                      {bulkBranchNames.length > 0 ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() => copyFromContextMenu(bulkBranchNames.join("\n"))}
                        >
                          Copy Branch Names
                        </button>
                      ) : null}
                    </div>,
                  ])
                ) : (
                  joinMenuSections([
                    prepareAction,
                    contextMenu.openIn?.targets.length ? (
                      <ThreadOpenInMenuItems
                        key="open-in"
                        targets={contextMenu.openIn.targets}
                        run={contextMenu.openIn.run}
                        onDone={() => setContextMenu(undefined)}
                      />
                    ) : null,
                    contextMenuCanRemoveRemotePin ? (
                      <div key="remote-pin" className="thread-context-menu__section">
                        <button
                          aria-label="Remove from My List. The thread on the owning instance is untouched."
                          className="thread-context-menu__button--stacked"
                          role="menuitem"
                          type="button"
                          onClick={() =>
                            removeRemotePinsFromContextMenu([contextMenu.thread])
                          }
                        >
                          <span>Remove from My List</span>
                          <span className="thread-context-menu__item-detail">
                            Keeps the thread on{" "}
                            {contextMenu.thread.federation?.instanceLabel ??
                              "its instance"}
                          </span>
                        </button>
                      </div>
                    ) : null,
                    contextMenuHasCheckSection ? (
                      <div key="checks" className="thread-context-menu__section">
                        {contextMenuHasPinAction ? (
                        <button
                          role="menuitemcheckbox"
                          aria-checked={Boolean(contextMenuPinThread!.pinnedRank)}
                          aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.toggle_pin")}
                          type="button"
                          onClick={() => togglePinFromContextMenu(contextMenuPinThread!)}
                          onKeyDown={closeContextMenuOnEnter}
                        >
                          <span className="thread-context-menu__check" aria-hidden="true">
                            <CheckIcon size={12} strokeWidth={3} />
                          </span>
                          <span>Pinned</span>
                          {menuShortcut("threads.toggle_pin")}
                        </button>
                        ) : null}
                        {contextMenuCanKeepAtTop ? (
                          <button
                            role="menuitemcheckbox"
                            aria-checked={isKeptAtTopThread(contextMenuPinThread!)}
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.toggle_keep_at_top")}
                            type="button"
                            onClick={() => toggleKeepAtTopFromContextMenu(contextMenuPinThread!)}
                            onKeyDown={closeContextMenuOnEnter}
                          >
                            <span className="thread-context-menu__check" aria-hidden="true">
                              <CheckIcon size={12} strokeWidth={3} />
                            </span>
                            <span>Keep at Top</span>
                            {menuShortcut("threads.toggle_keep_at_top")}
                          </button>
                        ) : null}
                        {contextMenuCanKeepAwake ? (
                          <button
                            role="menuitemcheckbox"
                            aria-checked={Boolean(contextMenuPinThread!.keepCheckoutAwake)}
                            type="button"
                            onClick={() => toggleKeepCheckoutAwakeFromContextMenu(contextMenuPinThread!)}
                            onKeyDown={closeContextMenuOnEnter}
                          >
                            <span className="thread-context-menu__check" aria-hidden="true">
                              <CheckIcon size={12} strokeWidth={3} />
                            </span>
                            <span>Keep Checkout Awake</span>
                          </button>
                        ) : null}
                      </div>
                    ) : null,
                    // Snooze, Settle and Archive put a thread away, so they
                    // share a section: Snooze, Settle, Archive.
                    contextMenuCanSnooze || contextMenuCanSettle || contextMenuCanArchive ? (
                      <div key="put-away" className="thread-context-menu__section">
                        {contextMenuCanSnooze && contextMenuThreadIsSnoozed ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => snoozeThreads([contextMenuPinThread!], null)}
                          >
                            Unsnooze
                          </button>
                        ) : null}
                        {contextMenuCanSnooze ? (
                          <SnoozeMenuCascade
                            label="Snooze"
                            now={menuSnoozeNow}
                            onSelectPreset={(until) => snoozeThreads([contextMenuPinThread!], until)}
                            onSelectCustom={() => openCustomSnoozeDialog([contextMenuPinThread!])}
                          />
                        ) : null}
                        {!contextMenuCanSettle ? null : contextMenuSettleRefusal ? (
                            <button
                              aria-disabled="true"
                              className="thread-context-menu__button--stacked"
                              role="menuitem"
                              type="button"
                              onClick={(event) => event.preventDefault()}
                            >
                              <span>
                                {contextMenuSettleHasSubthreads ? "Settle Thread + Sub-Threads" : "Settle"}
                              </span>
                              <span className="thread-context-menu__item-detail">
                                {threadSettleRefusalText(contextMenuSettleRefusal)}
                              </span>
                            </button>
                          ) : contextMenuSettleHasSubthreads ? (
                            <button
                              aria-label={contextMenuThreadSettled
                                ? `Unsettle Thread and Sub-Threads. ${contextMenuUnsettleGroupLabel}`
                                : `Settle Thread and Sub-Threads. ${contextMenuSettleGroupLabel}`}
                              aria-keyshortcuts={contextMenuThreadSettled
                                ? undefined
                                : ariaKeyShortcutsFor(keybindings, "threads.settle")}
                              className="thread-context-menu__button--stacked"
                              role="menuitem"
                              type="button"
                              onClick={() => setThreadSettled(contextMenuPinThread!, !contextMenuThreadSettled)}
                            >
                              <span>
                                {contextMenuThreadSettled
                                  ? "Unsettle Thread + Sub-Threads"
                                  : "Settle Thread + Sub-Threads"}
                              </span>
                              <span className="thread-context-menu__item-detail">
                                {contextMenuThreadSettled
                                  ? contextMenuUnsettleGroupLabel
                                  : contextMenuSettleGroupLabel}
                              </span>
                            </button>
                          ) : (
                            <button
                              role="menuitem"
                              type="button"
                              aria-keyshortcuts={contextMenuThreadSettled
                                ? undefined
                                : ariaKeyShortcutsFor(keybindings, "threads.settle")}
                              onClick={() => setThreadSettled(contextMenuPinThread!, !contextMenuThreadSettled)}
                            >
                              <span>{contextMenuThreadSettled ? "Unsettle" : "Settle"}</span>
                              {contextMenuThreadSettled ? null : menuShortcut("threads.settle")}
                            </button>
                          )}
                        {contextMenuCanArchive && contextMenuHasChildThreads ? (
                          <>
                            <ArchiveMenuItem
                              ariaLabel="Archive Thread Only"
                              detail={contextMenuUngroupLabel}
                              label="Archive Thread Only"
                              refusal={contextMenuArchiveRefusals?.thread}
                              onArchive={() =>
                                archiveFromContextMenu(contextMenu.thread, {
                                  includeSubthreads: false,
                                })
                              }
                            />
                            <ArchiveMenuItem
                              ariaLabel="Archive Thread and Sub-Threads"
                              detail={contextMenuArchiveGroupLabel}
                              label="Archive Thread + Sub-Threads"
                              refusal={contextMenuArchiveRefusals?.group}
                              onArchive={() =>
                                archiveFromContextMenu(contextMenu.thread, {
                                  includeSubthreads: true,
                                })
                              }
                            />
                          </>
                        ) : contextMenuArchiveRefusals?.thread ? (
                          <ArchiveMenuItem
                            ariaLabel="Archive Thread"
                            label="Archive Thread"
                            refusal={contextMenuArchiveRefusals.thread}
                          />
                        ) : contextMenuCanArchive ? (
                          <button
                            role="menuitem"
                            type="button"
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.archive")}
                            onClick={() => archiveFromContextMenu(contextMenu.thread)}
                          >
                            <span>Archive Thread</span>
                            {menuShortcut("threads.archive")}
                          </button>
                        ) : null}
                      </div>
                    ) : null,
                    contextMenuHasCreationActions ? (
                      <div key="create" className="thread-context-menu__section">
                        {contextMenuCanCreateSubthread ? (
                          <>
                            <button
                              role="menuitem"
                              type="button"
                              aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.subthread_same_worktree")}
                              onClick={() => createSubthreadFromContextMenu(
                                contextMenu.thread,
                                contextMenuHasWorktreeWorkspace ? "same-worktree" : "local",
                              )}
                            >
                              <span>
                                {contextMenuHasWorktreeWorkspace
                                  ? "Sub-thread in Same Worktree"
                                  : "Sub-thread in This Directory"}
                              </span>
                              {menuShortcut("threads.subthread_same_worktree")}
                            </button>
                            {subthreadMachines ? (
                              <SubthreadMachineCascade
                                label={canCreateContextMenuWorktree
                                  ? "Sub-thread in New Worktree"
                                  : "Sub-thread in New Workspace"}
                                groupLabel={subthreadWorktreeFlyout
                                  ? "New worktree on"
                                  : "New workspace on"}
                                rowDisabled={checkingWorktreeAvailability}
                                machines={subthreadMachines}
                                onSelect={() => createSubthreadFromContextMenu(
                                  contextMenu.thread,
                                  canCreateContextMenuWorktree ? "new-worktree" : "new-workspace",
                                )}
                                onSelectMachine={(machine) => createSubthreadFromContextMenu(
                                  contextMenu.thread,
                                  subthreadWorktreeFlyout ? "new-worktree" : "new-workspace",
                                  {
                                    ...(machine.instanceId ? { instanceId: machine.instanceId } : {}),
                                    ...(subthreadWorktreeFlyout && machine.baseBranch
                                      ? { baseBranch: machine.baseBranch }
                                      : {}),
                                  },
                                )}
                                onOpenChange={onSubthreadFlyoutOpenChange}
                              />
                            ) : (
                              <button
                                role="menuitem"
                                type="button"
                                disabled={checkingWorktreeAvailability}
                                aria-keyshortcuts={canCreateContextMenuWorktree
                                  ? ariaKeyShortcutsFor(keybindings, "threads.subthread_new_worktree")
                                  : undefined}
                                onClick={() => createSubthreadFromContextMenu(
                                  contextMenu.thread,
                                  canCreateContextMenuWorktree ? "new-worktree" : "new-workspace",
                                )}
                              >
                                <span>
                                  {canCreateContextMenuWorktree
                                    ? "Sub-thread in New Worktree"
                                    : "Sub-thread in New Workspace"}
                                </span>
                                {canCreateContextMenuWorktree
                                  ? menuShortcut("threads.subthread_new_worktree")
                                  : null}
                              </button>
                            )}
                          </>
                        ) : null}
                        {contextMenuCanFork ? (
                          <>
                            <button
                              role="menuitem"
                              type="button"
                              aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.fork_same_worktree")}
                              onClick={() => forkThreadFromContextMenu(
                                contextMenu.thread,
                                contextMenuHasWorktreeWorkspace ? "same-worktree" : "local",
                              )}
                            >
                              <span>
                                {contextMenuHasWorktreeWorkspace
                                  ? "Fork into Same Worktree"
                                  : "Fork in This Directory"}
                              </span>
                              {menuShortcut("threads.fork_same_worktree")}
                            </button>
                            <button
                              role="menuitem"
                              type="button"
                              disabled={checkingWorktreeAvailability}
                              aria-keyshortcuts={canCreateContextMenuWorktree
                                ? ariaKeyShortcutsFor(keybindings, "threads.fork_new_worktree")
                                : undefined}
                              onClick={() => forkThreadFromContextMenu(
                                contextMenu.thread,
                                canCreateContextMenuWorktree ? "new-worktree" : "new-workspace",
                              )}
                            >
                              <span>
                                {canCreateContextMenuWorktree
                                  ? "Fork into New Worktree"
                                  : "Fork in New Workspace"}
                              </span>
                              {canCreateContextMenuWorktree ? menuShortcut("threads.fork_new_worktree") : null}
                            </button>
                          </>
                        ) : null}
                      </div>
                    ) : null,
                    contextMenuHasManagementActions ? (
                      <div key="manage" className="thread-context-menu__section">
                        {contextMenuCanUnlinkSubthread ? (
                          <button
                            role="menuitem"
                            type="button"
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.unlink_from_parent")}
                            onClick={() =>
                              unlinkSubthreadFromContextMenu(contextMenu.thread)
                            }
                          >
                            <span>Unlink from Parent</span>
                            {menuShortcut("threads.unlink_from_parent")}
                          </button>
                        ) : null}
                        {contextMenuShowMoveItems ? (
                          <>
                            <button
                              role="menuitem"
                              type="button"
                              aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.move_up")}
                              disabled={!contextMenuCanMoveUp}
                              onClick={() =>
                                moveThreadFromContextMenu(contextMenu.thread, "up")
                              }
                            >
                              <span>Move Up</span>
                              {menuShortcut("threads.move_up")}
                            </button>
                            <button
                              role="menuitem"
                              type="button"
                              aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.move_down")}
                              disabled={!contextMenuCanMoveDown}
                              onClick={() =>
                                moveThreadFromContextMenu(contextMenu.thread, "down")
                              }
                            >
                              <span>Move Down</span>
                              {menuShortcut("threads.move_down")}
                            </button>
                          </>
                        ) : null}
                        {contextMenuCanRename ? (
                          <button
                            role="menuitem"
                            type="button"
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.rename")}
                            onClick={() =>
                              requestRenameFromContextMenu(contextMenu.thread)
                            }
                          >
                            <span>Rename Thread</span>
                            {menuShortcut("threads.rename")}
                          </button>
                        ) : null}
                        {contextMenuCanLock && contextMenu.thread.lock ? (
                          <>
                            <button
                              role="menuitem"
                              type="button"
                              aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.lock")}
                              onClick={() => unlockFromContextMenu(contextMenu.thread)}
                            >
                              <span>Unlock Thread</span>
                              {menuShortcut("threads.lock")}
                            </button>
                            <button
                              role="menuitem"
                              type="button"
                              onClick={() =>
                                requestLockFromContextMenu(contextMenu.thread, "edit")
                              }
                            >
                              Edit Lock Note…
                            </button>
                          </>
                        ) : contextMenuCanLock ? (
                          <button
                            role="menuitem"
                            type="button"
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.lock")}
                            onClick={() =>
                              requestLockFromContextMenu(contextMenu.thread, "lock")
                            }
                          >
                            <span>Lock Thread…</span>
                            {menuShortcut("threads.lock")}
                          </button>
                        ) : null}
                        {contextMenuCanContinueAfter ? (
                          <button
                            aria-label={contextMenuDependencyCount > 0
                              ? `Continue After, ${contextMenuDependencyCount} waiting`
                              : undefined}
                            role="menuitem"
                            type="button"
                            onClick={() => {
                              const target = contextMenu.thread;
                              setContextMenu(undefined);
                              props.onContinueAfter!(target, contextMenuOpenerRef);
                            }}
                          >
                            <span>Continue After…</span>
                            {contextMenuDependencyCount > 0 ? (
                              <span className="thread-context-menu__aside">
                                {contextMenuDependencyCount} waiting
                              </span>
                            ) : null}
                          </button>
                        ) : null}
                        {contextMenuStop ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => {
                              setContextMenu(undefined);
                              void contextMenuStop();
                            }}
                          >
                            Stop
                          </button>
                        ) : null}
                        {contextMenuCanMarkUnread ? (
                          <button
                            role="menuitem"
                            type="button"
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.toggle_unread")}
                            onClick={() =>
                              markUnreadFromContextMenu(contextMenu.thread)
                            }
                          >
                            <span>Mark Unread</span>
                            {menuShortcut("threads.toggle_unread")}
                          </button>
                        ) : null}
                        {contextMenuCanMarkRead ? (
                          <button
                            role="menuitem"
                            type="button"
                            aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.toggle_unread")}
                            onClick={() =>
                              markReadFromContextMenu([contextMenu.thread])
                            }
                          >
                            <span>Mark Read</span>
                            {menuShortcut("threads.toggle_unread")}
                          </button>
                        ) : null}
                        {contextMenuCanSendToMachine ? (
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => {
                              const target = contextMenu.thread;
                              setContextMenu(undefined);
                              props.onSendThreadToMachine!(target);
                            }}
                          >
                            Send to Another Machine…
                          </button>
                        ) : null}
                      </div>
                    ) : null,
                    contextMenuHasBindings ? (
                      <div key="bindings" className="thread-context-menu__section">
                        {(contextMenu.thread.messagingBindings ?? []).map((binding) => {
                          const action = `Unbind from ${formatPlatformLabel(binding.platform)}`;
                          const name = binding.conversationTitle
                            ? `(${binding.conversationTitle})`
                            : undefined;
                          return (
                            <button
                              key={binding.bindingId}
                              role="menuitem"
                              type="button"
                              className={name ? "tooltip-target" : undefined}
                              data-tooltip={name ? `${action} ${name}` : undefined}
                              onClick={() => {
                                const target = contextMenu.thread;
                                setContextMenu(undefined);
                                void props.onUnbindMessagingBinding!(target, binding);
                              }}
                            >
                              <span className="thread-context-menu__binding-platform">
                                {action}
                              </span>
                              {name ? (
                                <>
                                  {" "}
                                  <span className="thread-context-menu__binding-name">
                                    {name}
                                  </span>
                                </>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    ) : null,
                    <div key="copy" className="thread-context-menu__section">
                      {contextMenuPullRequest ? (
                        <>
                          <button
                            role="menuitem"
                            type="button"
                            onClick={() => copyFromContextMenu(contextMenuPullRequest.url)}
                          >
                            Copy Pull Request URL
                          </button>
                          <PullRequestWatchMenuItems
                            thread={contextMenu.thread}
                            pr={contextMenuPullRequest}
                            onClose={() => setContextMenu(undefined)}
                          />
                          {/* The PR card's merge, for the keyboard. A
                              thread another PwrAgent owns merges there. */}
                          {contextMenuMerge
                            && resolvePullRequestMergeOffer({ pr: contextMenuPullRequest }).kind !== "none" ? (
                            <button
                              role="menuitem"
                              type="button"
                              onClick={() => {
                                const stack = stackMembershipForPr(contextMenu.thread, contextMenuPullRequest);
                                setMergingPullRequest({
                                  thread: contextMenuMerge.thread,
                                  threadLink: contextMenuMerge.threadLink,
                                  pr: contextMenuPullRequest,
                                  ...(stack ? { stack } : {}),
                                });
                                setContextMenu(undefined);
                              }}
                            >
                              Merge Pull Request…
                            </button>
                          ) : null}
                          {props.onDetachPullRequest ? (
                            <button
                              role="menuitem"
                              type="button"
                              onClick={() =>
                                detachPullRequests(contextMenu.thread, [contextMenuPullRequest])
                              }
                            >
                              Detach Pull Request
                            </button>
                          ) : null}
                        </>
                      ) : null}
                      {contextMenuCopyCount > 0 ? (
                        <PullRequestCopyMenuItems
                          thread={contextMenu.thread}
                          prs={contextMenuCopyPullRequests}
                          preview={!contextMenuAttachments.prs}
                          onCopy={copyFromContextMenu}
                        />
                      ) : null}
                      {contextMenuPrStatus ? <span role="status">{contextMenuPrStatus}</span> : null}
                      {contextMenuDetachCount > 0 ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() =>
                            detachPullRequests(contextMenu.thread, contextMenuRowPullRequests)
                          }
                        >
                          {contextMenuRowPullRequests.length === 1
                            ? `Detach Pull Request #${contextMenuRowPullRequests[0]!.number}`
                            : "Detach All Pull Requests"}
                        </button>
                      ) : null}
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() =>
                          copyFromContextMenu(copyableThreadUrl(contextMenu.thread))
                        }
                        aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.copy_link")}
                      >
                        <span>Copy Thread Link</span>
                        {menuShortcut("threads.copy_link")}
                      </button>
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => copyFromContextMenu(contextMenu.thread.id)}
                      >
                        Copy Thread ID
                      </button>
                      {contextMenuWorktreeCopyPath ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() => copyFromContextMenu(contextMenuWorktreeCopyPath)}
                        >
                          Copy Worktree Path
                        </button>
                      ) : null}
                      {contextMenuLocalPath ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() => copyFromContextMenu(contextMenuLocalPath)}
                        >
                          Copy Local Path
                        </button>
                      ) : null}
                      {contextMenuBranchName ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() => copyFromContextMenu(contextMenuBranchName)}
                        >
                          Copy Branch Name
                        </button>
                      ) : null}
                      {props.onCopyThreadDiagnostics ? (
                        <button
                          role="menuitem"
                          type="button"
                          onClick={() => {
                            const thread = contextMenu.thread;
                            setContextMenu(undefined);
                            props.onCopyThreadDiagnostics?.(thread);
                          }}
                        >
                          Copy Diagnostics Info
                        </button>
                      ) : null}
                    </div>,
                  ])
                )}
              </div>
            ) : null
          );
        })()}

        {prepareItems && submitPreparation ? (
          <SidebarPreparationDialog items={prepareItems} submit={submitPreparation}
            returnFocus={contextMenuOpenerRef} onClose={() => setPrepareItems(undefined)} />
        ) : null}

        {mergingPullRequest && pullRequestMerge ? (
          <MergePullRequestDialog
            {...mergingPullRequest}
            service={pullRequestMerge}
            returnFocus={contextMenuOpenerRef}
            onClose={() => setMergingPullRequest(undefined)}
          />
        ) : null}

        {pendingDetachPullRequest ? (
          <DetachPullRequestWarning
            prs={pendingDetachPullRequest.prs}
            returnFocus={contextMenuOpenerRef}
            onCancel={() => setPendingDetachPullRequest(undefined)}
            onConfirm={() => {
              const pending = pendingDetachPullRequest;
              setPendingDetachPullRequest(undefined);
              void detachEach(pending.thread, pending.prs);
            }}
          />
        ) : null}

        <ProjectHeaderCardHost
          ref={projectCardRef}
          options={projectCardOptions}
        />
        <SidebarThreadCardHost
          ref={threadCardRef}
          options={threadCardOptions}
        />

        {directoryTargetMenu && listedFederationThreadTargets.length > 0 ? (
          <div
            ref={directoryTargetMenuRef}
            className="new-thread-menu__card new-thread-menu__card--anchored"
            role="menu"
            aria-label={`Start a new thread in ${directoryTargetMenu.directoryLabel} on another machine`}
            style={{
              left:
                directoryTargetMenu.position?.x ??
                directoryTargetMenu.requestedPosition.x,
              top:
                directoryTargetMenu.position?.y ??
                directoryTargetMenu.requestedPosition.y,
              visibility: directoryTargetMenu.position ? undefined : "hidden",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <FederationTargetMenuSection
              targets={listedFederationThreadTargets}
              projectLabel={directoryTargetMenu.directoryLabel}
              projectStates={directoryTargetProjectStates}
              onSelect={(instanceId) => {
                setDirectoryTargetMenu(undefined);
                void props.onCreateThreadOnFederationTarget?.(
                  instanceId,
                  directoryTargetMenu.directory,
                );
              }}
            />
          </div>
        ) : null}

        {subthreadDraftMenu ? (
          <div
            ref={subthreadDraftMenuRef}
            className="thread-context-menu"
            role="menu"
            aria-label={`Actions for the sub-thread draft under ${subthreadDraftMenu.draft.parentThreadTitle}`}
            style={{
              left:
                subthreadDraftMenu.position?.x ??
                subthreadDraftMenu.requestedPosition.x,
              top:
                subthreadDraftMenu.position?.y ??
                subthreadDraftMenu.requestedPosition.y,
              visibility: subthreadDraftMenu.position ? undefined : "hidden",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="thread-context-menu__section">
              <button
                role="menuitem"
                type="button"
                disabled={!props.onDetachSubthreadDraft}
                onClick={() => {
                  const { draft } = subthreadDraftMenu;
                  setSubthreadDraftMenu(undefined);
                  props.onDetachSubthreadDraft?.(draft);
                }}
              >
                Detach from Parent
              </button>
            </div>
            <div className="thread-context-menu__separator" role="separator" />
            <div className="thread-context-menu__section">
              <button
                role="menuitem"
                type="button"
                disabled={!props.onDiscardSubthreadDraft}
                onClick={() => {
                  const { draft } = subthreadDraftMenu;
                  setSubthreadDraftMenu(undefined);
                  props.onDiscardSubthreadDraft?.(draft);
                }}
              >
                Discard Sub-thread
              </button>
            </div>
          </div>
        ) : null}

        {directoryContextMenu ? (
          <div
            ref={directoryContextMenuRef}
            className={`thread-context-menu${
              directoryMenuCanForgeAutomation ? " thread-context-menu--check-column" : ""
            }`}
            role="menu"
            aria-label={
              directoryContextMenuIsBulk
                ? `Actions for ${formatDirectoryCount(
                    directoryContextMenuDirectories.length,
                  ).toLowerCase()} selected`
                : undefined
            }
            style={{
              left:
                directoryContextMenu.position?.x ??
                directoryContextMenu.requestedPosition.x,
              top:
                directoryContextMenu.position?.y ??
                directoryContextMenu.requestedPosition.y,
              visibility: directoryContextMenu.position ? undefined : "hidden",
            }}
            onClick={(event) => event.stopPropagation()}
          >
            {joinMenuSections([
            directoryMenuCanMarkRead || directoryMenuCanSettleUnpinned ? (
              <div key="read-settle" className="thread-context-menu__section">
                {directoryMenuCanMarkRead ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={markSelectedDirectoryThreadsRead}
                  >
                    Mark Read
                  </button>
                ) : null}
                {directoryMenuCanSettleUnpinned ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => {
                      setDirectoryContextMenu(undefined);
                      setSettleUnpinnedDirectory(directoryContextMenu.directory);
                    }}
                  >
                    Settle Unpinned…
                  </button>
                ) : null}
              </div>
            ) : null,
            directoryMenuHasPinActions ? (
              <div key="pin" className="thread-context-menu__section">
                {directoryMenuCanPin ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() =>
                      togglePinDirectoryFromContextMenu(directoryContextMenu.directory)
                    }
                  >
                    {directoryContextMenu.directory.pinnedRank
                      ? "Unpin Directory"
                      : "Pin Directory"}
                  </button>
                ) : null}
                {directoryMenuShowMoveItems ? (
                  <>
                    <button
                      role="menuitem"
                      type="button"
                      aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.move_up")}
                      disabled={!directoryMenuCanMoveUp}
                      onClick={() =>
                        moveDirectoryFromContextMenu(
                          directoryContextMenu.directory,
                          "up",
                        )
                      }
                    >
                      <span>Move Up</span>
                      {menuShortcut("threads.move_up")}
                    </button>
                    <button
                      role="menuitem"
                      type="button"
                      aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, "threads.move_down")}
                      disabled={!directoryMenuCanMoveDown}
                      onClick={() =>
                        moveDirectoryFromContextMenu(
                          directoryContextMenu.directory,
                          "down",
                        )
                      }
                    >
                      <span>Move Down</span>
                      {menuShortcut("threads.move_down")}
                    </button>
                  </>
                ) : null}
              </div>
            ) : null,
            directoryMenuPath !== undefined ? (
              <div key="path" className="thread-context-menu__section">
                {canRevealPath ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => {
                      setDirectoryContextMenu(undefined);
                      revealProjectPath(
                        directoryMenuPath,
                        formatDirectoryDisplayLabel(directoryContextMenu.directory)
                          ?? directoryContextMenu.directory.label,
                      );
                    }}
                  >
                    {revealInFileManagerLabel(props.platform)}
                  </button>
                ) : null}
                <button
                  role="menuitem"
                  type="button"
                  onClick={() => {
                    setDirectoryContextMenu(undefined);
                    void copyText(directoryMenuPath);
                  }}
                >
                  Copy Path
                </button>
                {props.onSetProjectCheckoutGroup && props.onPickProjectCheckout && !federationViewer
                  && directoryContextMenu.directory.kind === "directory" ? (
                    <button role="menuitem" type="button" onClick={() => {
                      setProjectCheckoutsDirectory(directoryContextMenu.directory);
                      setDirectoryContextMenu(undefined);
                    }}>Project Checkouts…</button>
                  ) : null}
                {props.onMoveProject && !federationViewer && !directoryContextMenuIsBulk
                  && directoryContextMenu.directory.kind === "directory"
                  && directoryContextMenu.directory.localAvailability !== "unconfigured" ? (
                    <button role="menuitem" type="button" onClick={() => {
                      const directory = directoryContextMenu.directory;
                      setDirectoryContextMenu(undefined);
                      props.onMoveProject?.(
                        { ...directory, path: directoryMenuPath },
                        directoryContextMenuOpenerRef.current,
                      );
                    }}>
                      {directoryContextMenu.directory.gitStatus?.directoryMissing
                        ? "Locate Project…"
                        : "Move Project…"}
                    </button>
                  ) : null}
              </div>
            ) : null,
            directoryMenuHasForgeSection ? (
              <div key="forge" className="thread-context-menu__section">
                {directoryMenuCanForgeAutomation ? (
                  <>
                    <button
                      role="menuitemcheckbox"
                      aria-checked={isProjectForgeActivityPaused(directoryMenuDirectory!)}
                      type="button"
                      onClick={() => toggleForgePauseFromContextMenu(directoryMenuDirectory!)}
                      onKeyDown={closeDirectoryContextMenuOnEnter}
                    >
                      <span className="thread-context-menu__check" aria-hidden="true">
                        <CheckIcon size={12} strokeWidth={3} />
                      </span>
                      <span>Pause Forge Activity</span>
                    </button>
                    <button
                      role="menuitem"
                      type="button"
                      onClick={() => openForgeAutomationFromContextMenu(directoryMenuDirectory!)}
                    >
                      Forge Automation…
                    </button>
                  </>
                ) : null}
                {directoryMenuForgeRepository ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => {
                      setDirectoryContextMenu(undefined);
                      props.onOpenForgePermissions?.(directoryMenuForgeRepository);
                    }}
                  >
                    Forge Permissions…
                  </button>
                ) : null}
              </div>
            ) : null,
            directoryMenuCanCleanUp || directoryMenuCanArchive ? (
              <div key="archive" className="thread-context-menu__section">
                {directoryMenuCanCleanUp ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => {
                      const projectKey = directoryMenuCleanUpPath!;
                      setDirectoryContextMenu(undefined);
                      openThreadMaintenance?.({ projectKey });
                    }}
                  >
                    Clean Up Project…
                  </button>
                ) : null}
                {directoryMenuCanArchive ? (
                  <button
                    role="menuitem"
                    type="button"
                    onClick={() => {
                      const keys = directoryContextMenuDirectories
                        .filter((directory) => directory.kind === "directory" || directory.kind === "workspace")
                        .map((directory) => directory.key);
                      setDirectoryContextMenu(undefined);
                      void revealHoverStableSnapshot(() => props.onArchiveDirectories?.(keys));
                    }}
                  >
                    {directoryContextMenuDirectories.some((directory) => directory.checkoutPaths)
                      ? "Archive Project Threads"
                      : directoryContextMenuDirectories.some((directory) => directory.kind === "directory")
                      ? `Archive Threads and Remove ${directoryContextMenuIsBulk ? "Projects" : "Project"}`
                      : "Archive Threads"}
                  </button>
                ) : null}
              </div>
            ) : null,
            directoryMenuCanRemove ? (
              <div key="remove" className="thread-context-menu__section">
                <button
                  role="menuitem"
                  type="button"
                  onClick={() =>
                    removeDirectoryFromContextMenu(directoryContextMenu.directory)
                  }
                >
                  Remove Directory
                </button>
              </div>
            ) : null,
            ])}
          </div>
        ) : null}

        {lockDialog ? (
          <ThreadLockDialog
            initialNote={lockDialog.thread.lock?.note}
            mode={lockDialog.mode}
            returnFocus={contextMenuOpenerRef}
            threadTitle={lockDialog.thread.title}
            onCancel={() => setLockDialog(undefined)}
            onSubmit={async (note) => {
              await props.onSetThreadLock?.(lockDialog.thread, true, note);
              setLockDialog(undefined);
            }}
          />
        ) : null}

        {projectCheckoutsDirectory?.path && props.onSetProjectCheckoutGroup && props.onPickProjectCheckout ? (
          <ProjectCheckoutsDialog
            projectPath={projectCheckoutsDirectory.path}
            checkoutPaths={projectCheckoutsDirectory.checkoutPaths}
            projectLabel={projectCheckoutsDirectory.label}
            repositoryKey={projectCheckoutsDirectory.repositoryKey}
            suggestions={props.directories.flatMap((directory) =>
              projectCheckoutsDirectory.repositoryKey && directory.repositoryKey === projectCheckoutsDirectory.repositoryKey
                && directory.path && !directory.checkoutPaths && !directory.localAvailability ? [directory.path] : [])}
            returnFocus={directoryContextMenuOpenerRef}
            pickCheckout={props.onPickProjectCheckout}
            copyPath={(path) => { void copyText(path); }}
            revealLabel={canRevealPath ? revealInFileManagerLabel(props.platform) : undefined}
            revealPath={canRevealPath ? (path) => revealProjectPath(path, projectCheckoutsDirectory.label) : undefined}
            onSave={props.onSetProjectCheckoutGroup}
            onClose={() => setProjectCheckoutsDirectory(undefined)}
          />
        ) : null}

        {settleUnpinnedDirectory && props.onSettleDirectoryUnpinned ? (
          <SettleUnpinnedDialog
            directory={settleUnpinnedDirectory}
            settle={props.onSettleDirectoryUnpinned}
            returnFocus={directoryContextMenuOpenerRef}
            onClose={() => setSettleUnpinnedDirectory(undefined)}
          />
        ) : null}

        <SidebarArchiveSettledOverlays controller={archiveSettled} />

        <SidebarSnoozeCustomDialog
          targets={snoozeCustomTargets}
          returnFocus={contextMenuOpenerRef}
          onSetThreadSnooze={props.onSetThreadSnooze}
          onThreadPlacementUndo={props.onThreadPlacementUndo}
          revealChange={revealHoverStableSnapshot}
          onClose={() => setSnoozeCustomTargets(undefined)}
        />

        {forgeAutomationDialog ? (() => {
          const directory = props.directories.find((candidate) =>
            candidate.key === forgeAutomationDialog.directory.key) ?? forgeAutomationDialog.directory;
          const desktopApi = getDesktopApi();
          return (
            <ForgeAutomationDialog
              routing={props.onOpenWorkflows && desktopApi && directory.path && !directory.localAvailability
                ? { desktopApi, project: directory.path } : undefined}
              automation={directory.forgeAutomation}
              listHeldWakeups={props.onListProjectHeldWakeups
                ? () => props.onListProjectHeldWakeups!(directory)
                : undefined}
              repositorySuggestions={projectRemoteRepositories(directory)}
              projectDetail={directory.repositoryKey ?? directory.path}
              projectLabel={formatDirectoryDisplayLabel(directory) ?? directory.label}
              returnFocus={forgeAutomationDialog.returnFocus ?? directoryContextMenuOpenerRef}
              onCancel={() => setForgeAutomationDialog(undefined)}
              onOpenWorkflows={props.onOpenWorkflows && directory.path && !directory.localAvailability ? () => {
                setForgeAutomationDialog(undefined);
                props.onOpenWorkflows?.(directory.path);
              } : undefined}
              onSubmit={async (automation) => {
                if (directory.forgeAutomation?.paused && !automation.paused) {
                  // Saved, or handed to the Resume dialog: either way this one closes.
                  await resumeForgeActivity(directory, automation, { reportError: false });
                } else {
                  await props.onSetProjectForgeAutomation?.(directory, automation, { reportError: false });
                }
                setForgeAutomationDialog(undefined);
              }}
            />
          );
        })() : null}

        {resumeForgeDialog ? (
          <ResumeForgeAutomationDialog
            projectLabel={
              formatDirectoryDisplayLabel(resumeForgeDialog.directory)
                ?? resumeForgeDialog.directory.label
            }
            returnFocus={directoryContextMenuOpenerRef}
            wakeups={resumeForgeDialog.wakeups}
            onCancel={() => setResumeForgeDialog(undefined)}
            onResolve={async (resolutions) => {
              if (!props.onResolveProjectHeldWakeups) {
                throw new Error("Held wake-ups cannot be resolved in this window.");
              }
              return await props.onResolveProjectHeldWakeups(resumeForgeDialog.directory, resolutions);
            }}
            onResume={async () => {
              await props.onSetProjectForgeAutomation?.(
                resumeForgeDialog.directory,
                resumeForgeDialog.automation,
                { reportError: false },
              );
              setResumeForgeDialog(undefined);
            }}
          />
        ) : null}

      </aside>
      </ListLeavingContext.Provider>
      </SidebarModelCatalog.Provider>
    );
  }

  return renderSidebarLayout();
}

function formatProfileIdentityLabel(
  activeProfile: string,
  profile?: DesktopPwrAgentProfileSummary,
): string {
  const codexProfile = profile?.codexProfile;
  const codexName =
    codexProfile?.name || (codexProfile ? "default" : undefined);
  return codexName
    ? `profile:${activeProfile}, codex:${codexName}`
    : `profile:${activeProfile}`;
}

function formatProfileIdentityTooltip(params: {
  activeProfile: string;
  codexBackend?: BackendSummary;
  profile?: DesktopPwrAgentProfileSummary;
}): string {
  const lines = [
    `PwrAgent profile: ${params.activeProfile}`,
  ];
  const codexProfile = params.profile?.codexProfile;
  if (codexProfile) {
    lines.push(`Codex profile: ${codexProfile.name || "default"}`);
    lines.push(`Codex home: ${codexProfile.codexHome}`);
  }
  const account = params.codexBackend?.account;
  if (params.codexBackend?.available && account) {
    lines.push(`Codex account: ${account.email ?? "unknown"}`);
    if (account.planType) {
      lines.push(`Plan: ${account.planType}`);
    }
  } else if (params.codexBackend?.unavailableReason) {
    lines.push(`Codex account: unavailable (${params.codexBackend.unavailableReason})`);
  } else if (params.codexBackend) {
    lines.push("Codex account: not reported");
  }
  const limits = params.codexBackend ? selectVisibleRateLimits(params.codexBackend) : [];
  if (limits.length) {
    lines.push("Limits:");
    for (const limit of limits) {
      lines.push(formatRateLimitLine(limit));
    }
  }
  lines.push("Click to open profile menu");
  return lines.join("\n");
}

function formatPlatformLabel(platform: string): string {
  if (!platform) return platform;
  return platform.charAt(0).toUpperCase() + platform.slice(1);
}

/** A menu's present sections, with one separator between each pair. */
function joinMenuSections(sections: readonly ReactNode[]): ReactNode[] {
  return sections.filter(Boolean).flatMap((section, index) => index === 0 ? [section] : [
    <div key={`separator-${index}`} className="thread-context-menu__separator" role="separator" />,
    section,
  ]);
}

function placeThreadContextMenu(
  requestedPosition: ThreadContextMenuPosition,
  menuRect: DOMRect
): { x: number; y: number } {
  return placeAnchoredMenu(
    requestedPosition,
    menuRect,
    { width: window.innerWidth, height: window.innerHeight },
    168,
  );
}

function ProfileIdentityButton(props: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  hasMenu: boolean;
  label: string;
  menuOpen: boolean;
  onRefresh?: () => void;
  onRequestAntigravityQuota?: () => void;
  tooltipText?: string;
  onToggle: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const updateTooltip = tooltip.update;
  useEffect(() => {
    updateTooltip(props.tooltipText);
  }, [props.tooltipText, updateTooltip]);
  const showTooltip = (target: HTMLButtonElement): void => {
    props.onRefresh?.();
    if (props.tooltipText) {
      tooltip.show(target, props.tooltipText);
    }
  };

  return (
    <>
      <button
        ref={props.buttonRef}
        aria-label={`Open PwrAgent profile menu: ${props.label}`}
        aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
        aria-expanded={props.hasMenu ? props.menuOpen : undefined}
        aria-haspopup={props.hasMenu ? "menu" : undefined}
        className="runtime-identity__button"
        type="button"
        onBlur={tooltip.hide}
        onClick={(event) => {
          tooltip.hide();
          props.onToggle(event);
        }}
        onFocus={(event) => showTooltip(event.currentTarget)}
        onMouseEnter={(event) => {
          props.onRequestAntigravityQuota?.();
          showTooltip(event.currentTarget);
        }}
        onMouseLeave={tooltip.hide}
      >
        <span className="runtime-identity__text">{props.label}</span>
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

/**
 * How long the remote-turn readout stays up after the last peer turn ends.
 *
 * The row is not a permanent fixture — an operator with no federation, or none
 * of a peer's work running, gets exactly the tab they had before. But dropping
 * it the instant the count hits zero would take the answer away at the moment
 * it becomes interesting: "the peer just finished" is worth half a minute of
 * a visible 0, and a row that vanishes mid-glance reads as a glitch.
 */
const REMOTE_ACTIVE_SIGNAL_LINGER_MS = 30_000;

/**
 * Whether the Attention tab shows its remote-turn readout: any peer turn
 * running, or one that ended inside the linger window.
 */
function useLingeringRemoteActiveSignal(count: number): boolean {
  const [lingering, setLingering] = useState(count > 0);
  useEffect(() => {
    if (count > 0) {
      setLingering(true);
      return;
    }
    if (!lingering) {
      return;
    }
    const timer = setTimeout(
      () => setLingering(false),
      REMOTE_ACTIVE_SIGNAL_LINGER_MS,
    );
    return () => clearTimeout(timer);
  }, [count, lingering]);
  // A live count shows synchronously rather than one effect tick later: the
  // thread rows colour a peer's turn in the same render it appears, and the
  // tab must not lag them by a frame. State only carries the linger-out.
  return count > 0 || lingering;
}

const NO_REACTION_FACETS: readonly NavigationReactionFacet[] = [];
const NO_THREAD_PARENTS: ReadonlyMap<string, string> = new Map();

/**
 * An older owner files a sub-thread under its parent even when the viewer's
 * emoji filter then drops that parent, and a child filed under a parent that
 * is not drawn never renders. Draw it as its own row instead, as a current
 * owner places it. Only rows this window's own filter removed count: a parent
 * that is simply on a later page keeps its children.
 */
function promoteChildrenOfFilteredParents(
  order: NavigationPresentationOrder,
  removed: ReadonlySet<string>,
  resourceIds: readonly string[],
): NavigationPresentationOrder {
  if (!removed.size) return order;
  const result = new Map(order);
  for (const id of resourceIds) {
    const entries = order.get(id);
    if (!entries?.some((entry) => entry.placement.kind === "child"
      && removed.has(navigationThreadSelectionKey(entry.placement.parent)))) continue;
    result.set(id, entries.map((entry) => entry.placement.kind === "child"
      && removed.has(navigationThreadSelectionKey(entry.placement.parent))
      ? { ...entry, placement: { kind: "root" } } : entry));
  }
  return result;
}

/** A filter-index row the window's list does not hold yet, as the list draws it. */
function directoryRowAsSummary(row: NavigationDirectoryRow): NavigationDirectorySummary {
  return row;
}

/**
 * The Attention tab's and card's numbers, from the owner's counts. A remote
 * window's turns are all on its one owner, so none count as elsewhere.
 */
function readAttentionCounts(ownerCounts: NavigationCounts | undefined, remoteWindow: boolean) {
  const activeTotal = ownerCounts?.active ?? 0;
  const activeRemote = remoteWindow ? 0 : Math.min(activeTotal, ownerCounts?.activeRemote ?? 0);
  return {
    activeLocal: activeTotal - activeRemote,
    activeRemote,
    review: ownerCounts?.review ?? 0,
    approval: ownerCounts?.approval ?? 0,
    input: ownerCounts?.input ?? 0,
    question: ownerCounts?.question ?? 0,
    failed: ownerCounts?.failed ?? 0,
    held: ownerCounts?.held ?? 0,
    delivery: ownerCounts?.delivery ?? 0,
    blocked: ownerCounts?.blocked ?? 0,
    waiting: ownerCounts?.waiting ?? 0,
  };
}

/**
 * The hover-stable snapshot's scope. A narrowed Attention is its own list:
 * rows frozen under the pointer must not carry over from the whole queue, or
 * the reverse. So is an emoji-filtered lens, and a filtered Directories.
 */
function hoverStableScope(
  browseMode: BrowseMode,
  attentionScope: NavigationAttentionScope | undefined,
  reactionFilter: NavigationReactionFilter | undefined,
  directoryFilter: NavigationThreadFilter | undefined,
): string {
  return `${attentionScope ? `attention:${attentionScope}` : browseMode}${
    reactionFilter ? `\0${JSON.stringify(reactionFilter)}` : ""}${
    directoryFilter ? `\0${JSON.stringify(directoryFilter)}` : ""}`;
}

/** The card's number for `scope`: what the narrowed list holds. */
function attentionScopeCount(
  scope: NavigationAttentionScope,
  counts: {
    activeLocal: number;
    activeRemote: number;
    review: number;
    approval: number;
    input: number;
    question: number;
    failed: number;
    held: number;
    delivery: number;
    blocked: number;
    waiting: number;
  },
): number {
  switch (scope) {
    case "active":
      return counts.activeLocal + counts.activeRemote;
    case "active-local":
      return counts.activeLocal;
    case "active-remote":
      return counts.activeRemote;
    case "review":
      return counts.review;
    case "approval":
      return counts.approval;
    case "input":
      return counts.input;
    case "question":
      return counts.question;
    case "failed":
      return counts.failed;
    case "held":
      return counts.held;
    case "delivery":
      return counts.delivery;
    case "blocked":
      return counts.blocked;
    case "waiting":
      return counts.waiting;
  }
}

/**
 * The line over a narrowed Attention list: which kind it shows, how many,
 * and the way back to the whole queue. It exists only while a scope does —
 * an always-on row of scopes would cost the list a row to repeat counts the
 * tab already shows. Show All is also the keyboard's way back, since the
 * card's rows stay out of the Tab order.
 */
function AttentionScopeStrip(props: {
  scope: NavigationAttentionScope;
  count: number;
  onShowAll: () => void;
}) {
  return (
    <div className="attention-scope" data-attention-scope={props.scope}>
      <AttentionIndicator kind={attentionScopeIndicator(props.scope)} count={props.count} />
      <span className="attention-scope__label">{ATTENTION_SCOPE_LABELS[props.scope]}</span>
      <span className="attention-scope__count">{props.count}</span>
      <button type="button" className="attention-scope__show-all" onClick={props.onShowAll}>
        Show All
      </button>
    </div>
  );
}

/**
 * The Attention tab. Where the other three lenses show a static icon, this one
 * shows the numbers it exists for: threads with a live turn, and threads
 * waiting to be reviewed. Each pairs the same indicator its thread rows use —
 * the scanner and the orange cookie.
 *
 * Live turns split in two once a peer is running work this window can see. The
 * accent scanner counts turns on this machine, the neutral one below it counts
 * turns on other instances, and the difference is the one that matters at
 * quitting time: a local turn holds shutdown open and a peer's does not (see
 * `isThreadRemoteWork`). Colour carries it because the question is asked at a
 * glance — an operator should not have to open a tooltip to learn whether the
 * app is safe to close.
 *
 * A zero count stays on the tab and goes grey rather than disappearing. That
 * is the point of the tab: "nothing running, nothing unread" has to be legible
 * at a glance without opening the lens, and a count that vanishes at zero
 * makes an idle tab indistinguishable from a tab that lost its data. Grey is
 * also the honest colour — the accent is a signal here, so only a nonzero
 * count earns it.
 *
 * The readouts and the hover card are `AttentionSignals.tsx`'s, shared with
 * the Star Map's Attention chip so the two windows draw one vocabulary.
 */
function AttentionLensTab(props: {
  active: boolean;
  countsReady?: boolean;
  activeThreadCount: number;
  /**
   * Peer turns this window can see. `undefined` means the readout is not on —
   * no federated work has run recently — and the tab reads exactly as it does
   * on an instance that has never federated.
   */
  remoteActiveThreadCount?: number;
  reviewThreadCount: number;
  approvalThreadCount?: number;
  inputThreadCount?: number;
  questionThreadCount?: number;
  failedThreadCount?: number;
  /** Held, Delivery to review, Waiting on you and Waiting, by the same names as the owner's counts. */
  operatorWaitCounts?: { held?: number; delivery?: number; blocked?: number; waiting?: number };
  /** No threads exist, so the lens would be empty. See `LensTab`'s `disabled`. */
  disabled?: boolean;
  onSelect: () => void;
  /** The kind of member the lens is narrowed to, while it is the active lens. */
  scope?: NavigationAttentionScope;
  /**
   * Narrows the lens from the card's rows. Given, the card is enterable: it
   * shares the sidebar's hover-card bridge, so the pointer can cross the gap
   * from the tab to a row.
   */
  onSelectScope?: (scope: NavigationAttentionScope | undefined) => void;
  /** The emoji Attention's members carry, for the card's chips. */
  reactionFacets?: readonly NavigationReactionFacet[];
  /** The emoji selection, while Attention is the active lens. */
  reactionFilter?: NavigationReactionFilter;
  /** Narrows Attention by emoji from the card. Absent, the card has no chips. */
  onReactionFilterChange?: (filter: NavigationReactionFilter | undefined) => void;
}) {
  const keybindings = useKeybindings();
  const shortcut = chordLabelFor(keybindings, LENS_KEYBINDING_ACTIONS.attention);
  const counts = {
    activeLocal: props.activeThreadCount,
    activeRemote: props.remoteActiveThreadCount,
    review: props.reviewThreadCount,
    approval: props.approvalThreadCount,
    input: props.inputThreadCount,
    question: props.questionThreadCount,
    failed: props.failedThreadCount,
    held: props.operatorWaitCounts?.held,
    delivery: props.operatorWaitCounts?.delivery,
    blocked: props.operatorWaitCounts?.blocked,
    waiting: props.operatorWaitCounts?.waiting,
  };
  const pickable = Boolean(props.onSelectScope) && !props.disabled;
  const onSelectScope = props.onSelectScope;
  const hideRef = useRef<() => void>(() => undefined);
  const card = useAttentionCardElement({
    ...counts,
    title: browseModeLabels.attention,
    caption: "Threads in progress or waiting to be reviewed",
    reviewLabel: ATTENTION_SCOPE_LABELS.review,
    footer: props.disabled ? NO_THREADS_TOOLTIP_LINE
      : shortcut ? withChordHint(pickable ? "Show All Attention" : "Show Attention", shortcut) : undefined,
    scopes: pickable ? {
      selected: props.active ? props.scope : undefined,
      onSelect: (scope) => {
        hideRef.current();
        onSelectScope?.(scope);
      },
    } : undefined,
    // The card stays open through chip clicks: a selection is often several
    // clicks (two includes, or include then exclude), and each one is pushed
    // into the open card through its memo.
    reactions: pickable && props.onReactionFilterChange ? {
      facets: props.reactionFacets ?? NO_REACTION_FACETS,
      filter: props.active ? props.reactionFilter : undefined,
      onChange: props.onReactionFilterChange,
    } : undefined,
  });
  const { tooltip, handlers } = useLensTabCard(card);
  hideRef.current = tooltip.hide;
  const scope = props.active ? props.scope : undefined;
  const accessibleName = `${browseModeLabels.attention}, ${describeAttentionCounts(
    counts,
    formatReviewThreadCount,
  )}${scope ? `, showing ${ATTENTION_SCOPE_LABELS[scope].toLowerCase()} only` : ""}${
    props.active && props.reactionFilter ? ", filtered by emoji" : ""}`;

  return (
    <>
      <button
        role="tab"
        // The card's consequence lines ("Quitting interrupts these") exist
        // nowhere else — without this they are sighted-only, since the portal
        // sits outside this button's subtree. Gated on `visible`: naming an
        // absent element is a dangling reference.
        aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
        aria-selected={props.active}
        aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, LENS_KEYBINDING_ACTIONS.attention)}
        aria-disabled={props.disabled || undefined}
        className={`lens-switch__button lens-switch__button--attention${
          props.active ? " is-active" : ""
        }`}
        data-attention-scope={scope}
        type="button"
        {...handlers}
        onClick={() => {
          if (props.disabled) return;
          tooltip.hide();
          props.onSelect();
        }}
      >
        <span
          role="img"
          aria-label={props.countsReady === false ? "Attention, loading counts" : accessibleName}
          className="signal-count-group"
        >
          {props.countsReady === false ? "…" : <>
            <AttentionTurnReadouts
              activeLocal={props.activeThreadCount}
              activeRemote={props.remoteActiveThreadCount}
            />
            <AttentionReviewReadout count={props.reviewThreadCount} />
          </>}
        </span>
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

/** No project has a match: what the filter shows, and the way back. */
function DirectoryFilterEmpty(props: {
  filter: NavigationThreadFilter;
  onChange?: (filter: NavigationThreadFilter | undefined) => void;
}) {
  return (
    <p className="sidebar-empty">
      No threads in any project match this filter.{" "}
      <button type="button" className="sidebar-empty__action" onClick={() => props.onChange?.(undefined)}>
        Show All
      </button>
    </p>
  );
}

/**
 * The Directories tab. Its card offers tri-state additive State, Working tree,
 * and Emoji filters over every thread outside Settled. Clicking a row or chip
 * cycles include -> exclude -> neutral without closing the card. Pressing Down
 * while focused opens the keyboard filter dialog.
 */
function DirectoriesLensTab(props: {
  tabRef?: RefObject<HTMLButtonElement | null>;
  active: boolean;
  /** Per-state counts over every thread outside Settled (`threadStates`). */
  counts?: Partial<Record<NavigationAttentionScope, number>>;
  /** Per-working-tree counts over every thread outside Settled (`threadGitStates`). */
  gitCounts?: NavigationGitStateCounts;
  allMachines?: boolean;
  partialCounts?: boolean;
  note?: string;
  onSelect: () => void;
  /** The filter, while Directories is the active lens. */
  filter?: NavigationThreadFilter;
  /** Absent, the card stays a description. */
  onFilterChange?: (filter: NavigationThreadFilter | undefined) => void;
  /** Opens the keyboard-accessible filter dialog (Down arrow on focused tab). */
  onOpenFilterDialog?: () => void;
  /** The emoji every thread outside Settled carries. */
  reactionFacets: readonly NavigationReactionFacet[];
}) {
  const keybindings = useKeybindings();
  const actionId = LENS_KEYBINDING_ACTIONS.directories;
  const Icon = browseModeIcons.directories;
  const title = browseModeLabels.directories;
  const filter = props.active ? props.filter : undefined;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const onFilterChangeRef = useRef(props.onFilterChange);
  onFilterChangeRef.current = props.onFilterChange;
  const apply = useCallback((next: NavigationThreadFilter | undefined) => {
    const normalized = normalizeNavigationThreadFilter(next);
    filterRef.current = normalized;
    onFilterChangeRef.current?.(normalized);
  }, []);
  const hideRef = useRef<() => void>(() => undefined);
  // Every owner read hands over new count and facet objects that rarely
  // change what the card shows. Key the card on the values, or an open card
  // is rebuilt and pushed into its portal on every page.
  const counts = props.counts;
  const countsKnown = counts !== undefined;
  const active = counts?.active ?? 0;
  const review = counts?.review ?? 0;
  const approval = counts?.approval;
  const input = counts?.input;
  const question = counts?.question;
  const failed = counts?.failed;
  const held = counts?.held;
  const delivery = counts?.delivery;
  const blocked = counts?.blocked;
  const waiting = counts?.waiting;
  const gitUncommitted = props.gitCounts?.uncommitted;
  const gitUnpushed = props.gitCounts?.unpushed;
  const gitUnknown = props.gitCounts?.unknown;
  const reactionFacets = useStableReactionFacets(props.reactionFacets);
  const pickable = Boolean(props.onFilterChange);
  const caption = props.allMachines
    ? "Projects on every machine, grouped by repository"
    : browseModeCaptions.directories;
  const footer = withChordHint(pickable ? `Show All ${title}` : `Show ${title}`, chordLabelFor(keybindings, actionId));
  const card = useMemo(
    () => (
      <DirectoriesTriStateCard
        counts={{
          activeLocal: active,
          review,
          approval,
          input,
          question,
          failed,
          held,
          delivery,
          blocked,
          waiting,
          unknownLocal: pickable && !countsKnown,
          unknownReview: pickable && !countsKnown,
        }}
        gitCounts={gitUncommitted === undefined || gitUnpushed === undefined || gitUnknown === undefined
          ? undefined
          : { uncommitted: gitUncommitted, unpushed: gitUnpushed, unknown: gitUnknown }}
        partialCounts={props.partialCounts}
        note={props.note}
        title={title}
        caption={caption}
        footer={footer}
        filter={filter}
        onCycleState={pickable ? (kind) => apply(cycleNavigationThreadFilterState(filterRef.current, kind)) : undefined}
        onCycleGit={pickable ? (kind) => apply(cycleNavigationThreadFilterGit(filterRef.current, kind)) : undefined}
        onClearStates={pickable ? () => apply(clearNavigationThreadFilterFacet(filterRef.current, "states")) : undefined}
        onClearGit={pickable ? () => apply(clearNavigationThreadFilterFacet(filterRef.current, "git")) : undefined}
        onClearAll={pickable ? () => {
          hideRef.current();
          apply(undefined);
        } : undefined}
        reactions={pickable ? {
          facets: reactionFacets ?? [],
          filter: filter?.reactions,
          onChange: (reactions) => apply({ ...filterRef.current, reactions }),
        } : undefined}
      />
    ),
    [
      active,
      apply,
      approval,
      blocked,
      caption,
      countsKnown,
      delivery,
      failed,
      filter,
      footer,
      gitUncommitted,
      gitUnknown,
      gitUnpushed,
      held,
      input,
      pickable,
      props.note,
      props.partialCounts,
      question,
      reactionFacets,
      review,
      title,
      waiting,
    ],
  );
  const { tooltip, handlers } = useLensTabCard(card);
  hideRef.current = tooltip.hide;
  const label = describeDirectoriesFilterLabel(title, filter);
  return (
    <>
      <button
        ref={props.tabRef}
        role="tab"
        aria-label={label}
        aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
        aria-selected={props.active}
        aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, actionId)}
        className={`lens-switch__button${props.active ? " is-active" : ""}`}
        data-directory-filter={filter ? "true" : undefined}
        type="button"
        {...handlers}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && pickable && props.onOpenFilterDialog) {
            event.preventDefault();
            tooltip.hide();
            props.onOpenFilterDialog();
          }
        }}
        onClick={() => {
          tooltip.hide();
          props.onSelect();
        }}
      >
        <Icon size={16} />
        {filter ? <span aria-hidden="true" className="lens-switch__filter-dot" /> : null}
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

/**
 * An icon lens tab, optionally carrying a count.
 *
 * The count disappears at zero rather than greying out — the opposite of
 * `AttentionLensTab`, deliberately. Attention reports state, so "0 · 0" is the
 * answer it exists to give and has to stay legible. These lenses just hold a
 * list: an empty one has nothing to say, and a lens row of zeros is noise you
 * learn to stop reading. Absence is the signal — no number means none.
 *
 * Hovering or focusing it opens its lens card under the switch, as the
 * Attention tab does: the lens's name, what it lists, Drafts' count, the
 * emoji its threads carry (Drafts, Updated and Created), and a closing line
 * that opens the lens.
 */
function LensTab(props: {
  mode: Exclude<BrowseMode, "attention" | "directories">;
  active: boolean;
  /** Undefined on lenses that don't count (Updated/Created are "everything"). */
  count?: number;
  /**
   * The count spelled out ("2 threads with unsent drafts"), for the accessible
   * name. Given even when `count` is 0 — the badge vanishing is only readable
   * if you can see the row, so the zero still gets announced.
   */
  countLabel?: string;
  /** The card's line under the lens name: what the lens lists. */
  caption: string;
  /**
   * No threads exist, so the lens would be empty. `aria-disabled` rather than
   * `disabled`: a disabled button takes no focus, so a keyboard user could
   * never reach the card that says why the tab is off.
   */
  disabled?: boolean;
  onSelect: () => void;
  /**
   * The emoji the lens's threads carry, for the card's chips. A chip opens
   * the lens with the selection; `filter` is the selection while this is the
   * active lens. Absent, the card has no Emoji section.
   */
  reactions?: LensCardReactions;
}) {
  const keybindings = useKeybindings();
  const actionId = LENS_KEYBINDING_ACTIONS[props.mode];
  const Icon = browseModeIcons[props.mode];
  // Named as the Attention tab names its own: the active lens says it is
  // filtered, since the selection sits in the line over the list, not here.
  const label = [
    browseModeLabels[props.mode],
    props.countLabel,
    props.active && isNavigationReactionFilterActive(props.reactions?.filter) ? "filtered by emoji" : undefined,
  ].filter(Boolean).join(", ");
  const title = browseModeLabels[props.mode];
  const footer = props.disabled
    ? NO_THREADS_TOOLTIP_LINE
    : withChordHint(`Show ${title}`, chordLabelFor(keybindings, actionId));
  const { caption, disabled, mode } = props;
  const count = props.count ?? 0;
  // Held by ref so the tab's per-render callbacks do not rebuild the card
  // (and push it into an open portal) on every render.
  const onSelectRef = useRef(props.onSelect);
  onSelectRef.current = props.onSelect;
  const onReactionChangeRef = useRef(props.reactions?.onChange);
  onReactionChangeRef.current = props.reactions?.onChange;
  const hideRef = useRef<() => void>(() => undefined);
  const reactionFacets = useStableReactionFacets(props.reactions?.facets);
  const reactionFilter = props.reactions?.filter;
  const hasReactions = props.reactions !== undefined && !disabled;
  const card = useMemo(() => (
    <LensCardBody
      title={title}
      caption={caption}
      footer={footer}
      onFooter={disabled ? undefined : () => {
        hideRef.current();
        onSelectRef.current();
      }}
      // The card stays open through chip clicks, as Attention's does: a
      // selection is often several clicks.
      reactions={hasReactions ? {
        facets: reactionFacets ?? NO_REACTION_FACETS,
        filter: reactionFilter,
        onChange: (filter) => onReactionChangeRef.current?.(filter),
      } : undefined}
    >
      {mode === "drafts" ? (
        <div className="attention-card__section">
          <div className="attention-card__row" data-zero={count === 0 ? "true" : undefined}>
            <span className="lens-card__row-icon" aria-hidden="true"><DraftIcon size={14} /></span>
            <span className="attention-card__row-text">
              <span className="attention-card__row-label">Threads with unsent drafts</span>
            </span>
            <span className="attention-card__row-value">{count}</span>
          </div>
        </div>
      ) : null}
    </LensCardBody>
  ), [caption, count, disabled, footer, hasReactions, mode, reactionFacets, reactionFilter, title]);
  const { tooltip, handlers } = useLensTabCard(card);
  hideRef.current = tooltip.hide;

  return (
    <>
      <button
        // role="tab" + aria-selected is what makes the tablist a valid ARIA
        // composite. Keyboard nav is unchanged (Tab still cycles through every
        // button) since browsers don't auto-wire arrow-key navigation from role
        // alone — adding role here only changes how screen readers announce it.
        role="tab"
        // The tab renders an icon and no visible text, so aria-label is the
        // whole accessible name.
        aria-label={label}
        // The card's description and closing line exist nowhere else. Gated
        // on `visible`: naming an absent element is a dangling reference.
        aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
        aria-selected={props.active}
        aria-keyshortcuts={ariaKeyShortcutsFor(keybindings, actionId)}
        aria-disabled={props.disabled || undefined}
        className={`lens-switch__button${props.active ? " is-active" : ""}`}
        type="button"
        {...handlers}
        onClick={() => {
          if (props.disabled) return;
          tooltip.hide();
          props.onSelect();
        }}
      >
        <Icon size={16} />
        {props.count !== undefined && props.count > 0 ? (
          // aria-hidden: the number is already in the tab's aria-label, and a
          // bare "3" read after the lens name is worse than the phrase.
          <span aria-hidden="true" className="lens-switch__count">
            {props.count}
          </span>
        ) : null}
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

function MastheadActionButton(props: {
  ariaLabel: string;
  ariaPressed?: boolean;
  children: ReactNode;
  className: string;
  disabled?: boolean;
  /** Tooltip text; defaults to ariaLabel. Use to append a shortcut hint. */
  tooltipText?: string;
  onClick?: () => void;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const tooltipLabel = props.tooltipText ?? props.ariaLabel;

  return (
    <>
      <button
        aria-label={props.ariaLabel}
        aria-pressed={props.ariaPressed}
        className={props.className}
        disabled={props.disabled}
        type="button"
        onBlur={tooltip.hide}
        onClick={() => {
          tooltip.hide();
          props.onClick?.();
        }}
        onFocus={(event) => tooltip.show(event.currentTarget, tooltipLabel)}
        onMouseEnter={(event) => tooltip.show(event.currentTarget, tooltipLabel)}
        onMouseLeave={tooltip.hide}
      >
        {props.children}
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

function RuntimeIdentityButton(props: {
  copied: boolean;
  copyLabel?: string;
  label: string;
  value: string;
  valueKind: "branch" | "cwd";
  onCopied: (valueKind: "branch" | "cwd") => void;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const tooltipText = props.copied
    ? "Copied"
    : `${props.value}\nClick to copy to clipboard`;
  const copyName = `Copy ${
    props.copyLabel ?? (props.valueKind === "cwd" ? "working directory" : "branch name")
  }`;

  return (
    <>
      <button
        aria-label={copyName.endsWith(` ${props.label}`) ? copyName : `${copyName}: ${props.label}`}
        className="runtime-identity__button path-copy-target"
        type="button"
        onBlur={tooltip.hide}
        onClick={() => {
          void copyText(props.value).then(() => props.onCopied(props.valueKind));
        }}
        onFocus={(event) => tooltip.show(event.currentTarget, tooltipText)}
        onMouseEnter={(event) => tooltip.show(event.currentTarget, tooltipText)}
        onMouseLeave={tooltip.hide}
      >
        <span aria-hidden="true" className="runtime-identity__icon">
          {props.valueKind === "cwd" ? <FolderIcon size={13} /> : <BranchIcon size={13} />}
        </span>
        <span className="runtime-identity__text">{props.label}</span>
      </button>
      {tooltip.tooltipNode}
    </>
  );
}

/**
 * The project's fetch remotes as `owner/name`, origin first: a fork lists
 * its upstream too, for the Forge Automation hands-off picks. Keys read
 * `host/owner/name`.
 */
function projectRemoteRepositories(
  directory: Pick<NavigationDirectorySummary, "repositoryKey" | "repositoryKeys">,
): string[] {
  const repositories = new Map<string, string>();
  for (const key of [directory.repositoryKey, ...(directory.repositoryKeys ?? [])]) {
    const repository = key?.split("/").slice(1).join("/");
    if (repository?.includes("/") && !repositories.has(repository.toLowerCase())) {
      repositories.set(repository.toLowerCase(), repository);
    }
  }
  return [...repositories.values()].slice(0, 6);
}

function useSidebarProfileIdentity(props: SidebarProps, federationLabel?: string) {
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const closeProfileMenu = useCallback(() => setProfileMenuOpen(false), []);
  const profileMenuVisible =
    profileMenuOpen
    && !federationLabel
    && Boolean(props.activeProfile)
    && Boolean(props.profiles?.length);
  const runtimeGitRefLabel = props.runtimeIdentity
    ? formatRuntimeGitRef(props.runtimeIdentity)
    : undefined;
  const runtimeGitRefValue = props.runtimeIdentity
    ? runtimeGitRefCopyValue(props.runtimeIdentity)
    : undefined;
  const currentActiveProfile = props.activeProfile
    ? props.profiles?.find((profile) => profile.active)
      ?? props.profiles?.find((profile) => profile.name === props.activeProfile)
    : undefined;
  const [startupActiveProfile, setStartupActiveProfile] =
    useState<DesktopPwrAgentProfileSummary>();
  useEffect(() => {
    if (!startupActiveProfile && currentActiveProfile) {
      setStartupActiveProfile(currentActiveProfile);
    }
  }, [currentActiveProfile, startupActiveProfile]);
  const activeProfile = startupActiveProfile ?? currentActiveProfile;
  const codexBackend = props.backends.find((backend) => backend.kind === "codex");
  const profileLabel = props.activeProfile
    ? formatProfileIdentityLabel(props.activeProfile, activeProfile)
    : undefined;
  const profileTooltip = props.activeProfile
    ? formatProfileIdentityTooltip({
      activeProfile: props.activeProfile,
      codexBackend,
      profile: activeProfile,
    })
    : undefined;
  return {
    setProfileMenuOpen,
    closeProfileMenu,
    profileMenuVisible,
    runtimeGitRefLabel,
    runtimeGitRefValue,
    profileLabel,
    profileTooltip,
  };
}

function SidebarProfileIdentityStrip(props: {
  activeProfile?: string;
  profiles?: SidebarProps["profiles"];
  profileLabel?: string;
  profileTooltip?: string;
  profileMenuVisible: boolean;
  onOpenFactory?: () => Promise<void>;
  onRefreshRateLimits?: SidebarProps["onRefreshRateLimits"];
  onRequestAntigravityQuota?: SidebarProps["onRequestAntigravityQuota"];
  onOpenProfile?: SidebarProps["onOpenProfile"];
  onToggleMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onCloseMenu: () => void;
}) {
  const { profileMenuVisible, profiles, onCloseMenu } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number }>();

  useEffect(() => {
    if (!profileMenuVisible) {
      return;
    }
    const closeOnOutsidePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      onCloseMenu();
    };
    document.addEventListener("pointerdown", closeOnOutsidePointerDown, true);
    window.addEventListener("click", onCloseMenu);
    window.addEventListener("contextmenu", onCloseMenu, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown, true);
      window.removeEventListener("click", onCloseMenu);
      window.removeEventListener("contextmenu", onCloseMenu, true);
    };
  }, [profileMenuVisible, onCloseMenu]);

  useMenuNavigation({
    open: profileMenuVisible && menuPosition !== undefined,
    menuRef,
    triggerRef,
    onClose: onCloseMenu,
  });

  useLayoutEffect(() => {
    if (!profileMenuVisible) {
      setMenuPosition((current) => (current === undefined ? current : undefined));
      return;
    }
    const place = (): void => {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;
      const triggerRect = trigger.getBoundingClientRect();
      const placed = placeAnchoredMenu(
        {
          x: triggerRect.left,
          y: triggerRect.bottom + 8,
          anchorTop: triggerRect.top,
          anchorLeft: triggerRect.left,
          anchorRight: triggerRect.right,
        },
        { width: menu.offsetWidth, height: menu.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        208,
      );
      setMenuPosition((current) =>
        current && current.x === placed.x && current.y === placed.y ? current : placed,
      );
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [profileMenuVisible, profiles]);

  return (
    <div className="runtime-identity" aria-label="PwrAgent profile">
      {props.activeProfile ? (
        <ProfileIdentityButton
          buttonRef={triggerRef}
          hasMenu={Boolean(profiles?.length)}
          label={props.profileLabel ?? `profile:${props.activeProfile}`}
          menuOpen={profileMenuVisible}
          tooltipText={props.profileTooltip}
          onRefresh={props.onRefreshRateLimits}
          onRequestAntigravityQuota={props.onRequestAntigravityQuota}
          onToggle={props.onToggleMenu}
        />
      ) : null}
      {props.onOpenFactory ? <FactorySidebarButton open={props.onOpenFactory} /> : null}
      {profileMenuVisible && profiles ? createPortal(
        <div
          ref={menuRef}
          className="sidebar__menu sidebar__menu--profile"
          role="menu"
          // Every profile can be disabled at once: the only one is the
          // current one, or this window cannot open another. Focus then
          // lands on the menu, where Escape and Tab still work.
          tabIndex={-1}
          style={menuPosition
            ? { left: menuPosition.x, top: menuPosition.y }
            : { left: 0, top: 0, visibility: "hidden" }}
          onClick={(event) => event.stopPropagation()}
        >
          {/*
            The operator's Settings → Profiles order, minus the profiles
            switched out of the Profiles menu. The current profile stays,
            because this row is also where it says it is current.
          */}
          {profiles
            .filter((profile) => profile.showInMenu || profile.active)
            .map((profile) => (
              <button
                key={profile.name}
                className="sidebar__menu-item"
                disabled={profile.active || !props.onOpenProfile}
                role="menuitem"
                type="button"
                onClick={() => {
                  props.onCloseMenu();
                  void props.onOpenProfile?.(profile.name);
                }}
              >
                <span className="sidebar__menu-item-title">
                  {profile.displayName || profile.name}
                </span>
                <span className="sidebar__menu-item-detail">
                  {profile.active
                    ? profile.default
                      ? "Current profile - startup default"
                      : "Current profile"
                    : profile.default
                      ? "Startup default - open in new app instance"
                      : "Open in new app instance"}
                </span>
              </button>
            ))}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}
