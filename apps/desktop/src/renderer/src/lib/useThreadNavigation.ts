import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import {
  archiveSkippedBusyText,
  threadArchiveRefusalText,
  threadSettleRefusal,
  threadSettleRefusalText,
  type SetThreadSettledResponse,
  type SettleDirectoryUnpinnedCandidate,
  type SettleDirectoryUnpinnedResponse,
} from "@pwragent/shared/contracts/thread-settle";
import {
  isThreadWoken,
  type SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import { useSnoozeWakeClock } from "../features/navigation/snooze-wake-clock";
import {
  archiveCleanupCoveredByUndo,
  archiveCleanupJobKey,
  assignArchiveCleanupSlots,
  formatArchiveCleanupNotice,
  formatArchiveCleanupProgress,
  type ArchiveCleanupSlots,
  type ArchiveThreadNotice,
} from "./archive-cleanup-notice";
import { newThreadModelSettingsRecent } from "./model-settings-recents";
import { useLockedArchiveWorktreeNotice } from "./useLockedArchiveWorktreeNotice";
import { lockChangedBeforeHandoffNotice } from "./locked-worktree-notice";
import {
  BackgroundArchiveCleanupReport,
  BACKGROUND_CLEANUP_REPORT_INTERVAL_MS,
  BACKGROUND_CLEANUP_SUMMARY_ID,
} from "./background-archive-cleanup-report";
import { ArchiveActionSummary } from "./archive-action-summary";
import { ArchiveBatchRoutes } from "./archive-batch-routes";
import { resolveBackgroundCleanupThread } from "./background-archive-cleanup-thread";
import type { AppNoticeToastNotice } from "../features/notifications/AppNoticeToast";
export type { ArchiveThreadNotice } from "./archive-cleanup-notice";
import type { NavigationDiagnosticCause, NavigationRefreshCaller } from "../../../shared/navigation-diagnostic-cause";
import type { CodexEnvironmentStartupFailure, LaunchpadCreationStatus, ThreadStartupStage } from "@pwragent/shared/contracts/agent";
import type { NavigationAttentionScope, NavigationReactionFilter, NavigationThreadFilter, RemoteThreadPin, RemoteThreadPinPublication } from "@pwragent/shared/contracts/navigation";
import { normalizeNavigationThreadFilter } from "@pwragent/shared/navigation-thread-filter";
import { materializeObservableLaunchpad, LaunchpadFirstTurnError, LaunchpadStartupCancelledError } from "./launchpad-creation-client";
import {
  formatDirectoryDisplayLabel,
  SCRATCH_WORKSPACE_LABEL,
} from "./scratch-workspace-labels";
import { readNavigationQueryRange } from "./read-navigation-query-range";
import { NavigationContextWindows } from "./navigation-context-windows";
import { applyCheckoutHibernationUpdate } from "./navigation-thread-event";
import { readBridgedNavigationResumeState } from "./navigation-resume-state";
import { findPeerCounterpartDirectory, type ProjectIdentity } from "./federation-project-match";
import { FederatedDirectoryIndexCache } from "./federated-directory-index-cache";
import { useBoundedNavigationWindow } from "./useBoundedNavigationWindow";
import { readNavigationArchiveGroup, type NavigationArchiveMember } from "./navigation-archive-group";
import { useNavigationLaunchpadConfiguration } from "./useNavigationLaunchpadConfiguration";
import { navigationQueryEventRequiresRefresh } from "./navigation-query-events";
import {
  isLensCollectionId,
  lensFiltersByReaction,
  projectDisclosedNavigationParents,
  type ReactionFilterLens,
} from "./navigation-window-demand";
import { startLaunchpadComposer } from "../features/composer/launchpad-composer-handoff";
import { buildThreadComposerScopeKey, type ComposerDraftStore } from "../features/composer/useComposerDraftStore";
import { useRecoverableRef, useRecoverableState } from "./RendererRecoveryState";
import {
  buildLaunchpadComposerScopeKey,
  buildStartingLaunchpadComposerScopeKey,
} from "../features/composer/launchpad-composer-scope";
import type { NavigationQueryPage, NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import { DirectoryGitObservations, withDirectoryGitDetails } from "./navigation-directory-git";
import { loadedThreadRows, loadedDirectoryRows, indexLoadedThreadRows, indexLoadedDirectoryRows, type NavigationLoadedRows, type NavigationPresentedThread, type NavigationDirectoryView as NavigationDirectorySummary } from "./navigation-loaded-rows";
import {
  NavigationOptimisticOverlay,
  buildNavigationThreadOverlayKey,
  patchLoadedThreadFields,
  type NavigationThreadFieldPatch,
} from "./navigation-optimistic-overlay";
import { readNavigationUnlinkPlan } from "./navigation-unlink-plan";
import { readNavigationActionDetail, readNavigationActionThread } from "./navigation-action-authority";
import { applyLaunchpadEnvironmentSetupProgress, type LaunchpadEnvironmentSetupProgress } from "./launchpad-setup-progress";
import {
  applyPendingThreadStartReport,
  expireUncollectedStarts,
  pendingThreadStartAwaitingSince,
  isPendingThreadStartSelectionKey,
  pendingThreadStartSelectionKey,
  pendingThreadStartOpenTarget,
  pendingThreadStartRows,
  retirePendingThreadStart,
  settledStartingThreadKeys,
  type PendingThreadStart,
  type PendingThreadStartReport,
} from "../features/navigation/pending-thread-starts";
import { indexStartingThreadHomes } from "../features/navigation/starting-thread-home";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  AppServerBackendKind,
  AppServerRenamedTitleSource,
  AppServerReviewTarget,
  AppServerThreadImagePart,
  AppServerThreadStatus,
  AppServerTurnInputItem,
  ArchiveThreadCleanupResult,
  ArchiveCleanupProgress,
  CodexThreadEnvironmentRuntime,
  HandoffThreadWorkspaceRequest,
  LinkedDirectorySummary,
  MoveThreadToMainCheckoutResponse,
  RecreateThreadWorktreeRequest,
  RecreateThreadWorktreeResponse,
  RestoreThreadResponse,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AppServerCollaborationModeRequest, RegisterDirectoryFromDiskResponse } from "@pwragent/shared/contracts/agent";
import type { DesktopProviderModelDefaults } from "@pwragent/shared/contracts/settings";
import type {
  FederationInstanceId,
  FederationRemoteTarget,
  FederationTarget,
  FederationPeerSummary,
} from "@pwragent/shared/contracts/federation";
import type {
  NavigationBrowseMode,
  NavigationDirectoryGitStatus,
  NavigationDirectoryGitStatusUpdatedNotification,
  NavigationLaunchpadDefaults,
  NavigationLaunchpadDraft,
  NavigationRelativePinMove,
  NavigationThreadGitWorkingStateUpdatedNotification,
  NavigationThreadSummary,
  NavigationRelativeChildMove,
  PrSummary,
  ThreadAgentMetadata,
  ThreadLock,
  SetThreadCheckoutHibernationResponse,
  ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import type {
  ProjectForgeAutomation,
  ProjectHeldWakeup,
  ResolveProjectHeldWakeupsRequest,
  ResolveProjectHeldWakeupsResponse,
} from "@pwragent/shared/project-forge-automation";
import {
  AGENT_PERSONA_INSTRUCTIONS_LINE_GUIDANCE,
  applyNavigationLaunchpadProviderSettingsPatch,
  applyLaunchpadDraftSettingsPatch,
  applyNavigationLaunchpadProviderExecutionModeDefaults,
  applyNavigationLaunchpadProviderModelDefaults,
  changedProviderExecutionModeDefaultBackends,
  changedProviderModelDefaultBackends,
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  DEFAULT_NAVIGATION_BROWSE_MODE,
  isSubthreadLaunchpadKey,
  normalizeNavigationBrowseMode,
} from "@pwragent/shared/contracts/navigation";
import {
  canonicalizeNavigationPath,
  classifyDirectory,
  directoryIncludesCheckout,
} from "@pwragent/shared/directory-navigation";
import { isDefaultProjectForgeAutomation } from "@pwragent/shared/project-forge-automation";
import { parseOwnedComposerScopeKey } from "@pwragent/shared/composer-scope";
import { compareThreadsByCreatedAtDesc } from "@pwragent/shared/thread-pins";
import { federatedThreadIdentityKey, isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import { normalizeNavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import { normalizeRenamedTitleSource } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveThreadParentKey } from "@pwragent/shared/subthreads";
import { shortenDerivedThreadTitle } from "@pwragent/shared/thread-titles";
import type { DesktopApi } from "./desktop-api";
import { useNavigationDirectoryDisclosure, type NavigationDirectoryDisclosure } from "./useNavigationDirectoryDisclosure";
import { type ComposerConfigurationPreview, useComposerConfigurationPreview } from "./useComposerConfigurationPreview";
import { navigationDiagnosticTrigger } from "../../../shared/navigation-diagnostic-cause";
import { useNavigationSelectedDetail } from "./useNavigationSelectedDetail";
import {
  observeNavigationLoadedRowStaleReads,
  pickNavigationChangedPageTrigger,
} from "./navigation-stale-read-tripwire";
import { observeNavigationLoadedRowWiggles } from "./navigation-wiggle-tripwire";
import {
  canonicalizeNavigationSelectionKey,
  navigationIdentityFromThreadKey,
  navigationIdentityKey,
  navigationPageErrorKind,
  navigationPagePredates,
  navigationSelectionAuthorizesComposer,
  navigationThreadSelectionKey,
} from "./navigation-query-state";
import type { ThreadActionErrorEvent, ThreadActionErrorKind } from "../features/notifications/thread-action-error-notice";
import { threadActionErrorContext, type ThreadActionErrorContext } from "./thread-action-error-context";
import { projectForgeAutomationRequestTarget } from "../features/forge-automation/forge-automation-view";
import { fileLabelFromPath } from "./directory-references";
import {
  isAllMachinesViewerWindow,
  readRendererFederationLabel,
  readRendererFederationTarget,
} from "./federation-window";

import { resolveThreadWorkingStatePath } from "./thread-working-state-path";
import {
  agentEventMatchesThread,
  agentEventThreadIdentityKey,
  federationTargetsEqual,
  threadSupportsFederationCapability,
  threadSummaryIdentityKey,
} from "./federated-thread-events";
import {
  buildSubthreadLaunchpadKey,
  getParentThreadIdFromSubthreadLaunchpadKey,
  getSubthreadProjectIdentity,
  type ThreadWorktreeAvailability,
  getThreadNamedBranch,
  getThreadPrimaryDirectory,
  pickSubthreadWorktreeBase,
  type SubthreadMachine,
  type SubthreadWorktreeBase,
  type ThreadForkTurnTarget,
  type ThreadWorkspaceMode,
} from "./subthread-launchpads";

export type BrowseMode = NavigationBrowseMode;
/** The one emoji selection a window holds, with the lens it narrows. */
type ReactionSelection = { lens: ReactionFilterLens; filter: NavigationReactionFilter };
export type { ThreadWorkspaceMode } from "./subthread-launchpads";

export type ArchiveThreadOptions = {
  includeSubthreads?: boolean;
  /**
   * Archive targets one by one in array order (used for pre-expanded
   * descendant-first Archive Settled batches so children finish archiving
   * before their settled parent while still coalescing into one refresh).
   */
  sequential?: boolean;
  /**
   * Prerequisite thread identity keys per dependent thread identity key.
   * In `sequential` mode, if a prerequisite fails to archive (or is itself
   * skipped), the dependent thread is skipped so a settled parent is never
   * archived while a surviving descendant would be ungrouped back to Unpinned.
   */
  prerequisiteKeysByThreadKey?: ReadonlyMap<string, readonly string[]>;
  /**
   * The thread to open when the open thread is archived: the sidebar passes
   * the row after it as the operator sees the list. Without it, selection
   * falls back to the first loaded thread.
   */
  nextSelectionKey?: string;
  /**
   * A bulk archive's own report. Each thread's archive error, cleanup
   * result and later cleanup completion go here instead of the archive
   * notice and error channels, so a batch of hundreds never shows, hides
   * and replaces a toast per thread. A thread archived outside the batch
   * still reports as before.
   */
  reporter?: ArchiveBatchReporter;
};

/** A thread as a bulk archive names it. A sub-thread read for its tray can
 * come without a title. */
export type ArchiveBatchThread = Pick<NavigationThreadSummary, "id" | "source" | "federation"> & {
  title?: string;
  federationTarget?: FederationTarget;
};

/** What a bulk archive hears about each of its threads. */
export type ArchiveBatchReporter = {
  /** The owner accepted the archive. `cleanupPending` means the result
   * comes later through `cleanupCompleted`. */
  archived: (
    thread: ArchiveBatchThread,
    result: { key: string; cleanup: ArchiveThreadCleanupResult[]; cleanupPending: boolean },
  ) => void;
  /** A pending cleanup finished. `error` means it failed outright. `thread`
   * names it as the completion did, which can be before `archived`. */
  cleanupCompleted: (
    key: string,
    completion: { cleanup: ArchiveThreadCleanupResult[]; error?: string; thread: ArchiveBatchThread },
  ) => void;
  /** The thread was not archived. */
  failed: (thread: ArchiveBatchThread, message: string) => void;
  /** A pending cleanup's result will not come through `cleanupCompleted`:
   * its route was dropped, or the batch heard nothing for the idle timeout
   * after archiving finished. It can come before `archived`. */
  cleanupAbandoned?: (key: string) => void;
  /** Read before each sequential archive; true leaves the rest unarchived. */
  stopRequested?: () => boolean;
};

function buildSequentialArchivePrerequisites(
  threads: readonly NavigationThreadSummary[],
  explicit?: ReadonlyMap<string, readonly string[]>,
): Map<string, Set<string>> {
  const byKey = new Map(threads.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  const prerequisites = new Map<string, Set<string>>();
  const add = (dependentKey: string, prerequisiteKey: string): void => {
    if (dependentKey === prerequisiteKey) return;
    let set = prerequisites.get(dependentKey);
    if (!set) {
      set = new Set();
      prerequisites.set(dependentKey, set);
    }
    set.add(prerequisiteKey);
  };
  for (const thread of threads) {
    const key = threadSummaryIdentityKey(thread);
    const parentKey = resolveThreadParentKey(thread, byKey);
    if (parentKey) add(parentKey, key);
  }
  if (explicit) {
    for (const [dependentKey, prereqKeys] of explicit) {
      for (const prereqKey of prereqKeys) add(dependentKey, prereqKey);
    }
  }
  return prerequisites;
}

/**
 * Archives `threads` sequentially in array order, skipping any thread whose
 * prerequisite descendant failed to archive or was skipped.
 */
export async function runSequentialArchiveBatch(
  threads: readonly NavigationThreadSummary[],
  explicitPrerequisites: ReadonlyMap<string, readonly string[]> | undefined,
  archiveOne: (thread: NavigationThreadSummary) => Promise<ArchivedThreadRef[] | void>,
): Promise<{ archived: ArchivedThreadRef[]; archivedCount: number }> {
  const prerequisites = buildSequentialArchivePrerequisites(threads, explicitPrerequisites);
  const failedOrSkipped = new Set<string>();
  const archived: ArchivedThreadRef[] = [];
  let archivedCount = 0;

  for (const thread of threads) {
    const key = threadSummaryIdentityKey(thread);
    const required = prerequisites.get(key);
    let blocked = false;
    if (required) {
      for (const prerequisiteKey of required) {
        if (failedOrSkipped.has(prerequisiteKey)) {
          blocked = true;
          break;
        }
      }
    }
    if (blocked) {
      failedOrSkipped.add(key);
      continue;
    }
    const result = await archiveOne(thread);
    if (result) {
      if (result.length > 0) {
        archived.push(...result);
        archivedCount += result.length;
      } else {
        failedOrSkipped.add(key);
      }
    } else {
      archivedCount += 1;
    }
  }

  return { archived, archivedCount };
}

/** A thread `archiveThread` archived, for an Undo that restores it. */
export type ArchivedThreadRef = {
  backend: NavigationThreadSummary["source"];
  threadId: string;
  remote: boolean;
  federationTarget?: FederationTarget;
  archivedAt?: number;
  viewerMount?: RemoteThreadPin;
  /** Retry the viewer mount alone once the owning instance has restored. */
  ownerRestore?: RestoreThreadResponse;
};

export type PendingForkEnvironmentSetup = {
  backend: AppServerBackendKind;
  command: string;
  cwd?: string;
  directoryKey: string;
  directoryLabel: string;
  environmentId: string;
  environmentName: string;
};

export type CreatingThreadState = {
  backend: AppServerBackendKind;
  executionMode: ThreadExecutionMode;
  pendingForkEnvironmentSetup?: PendingForkEnvironmentSetup;
};

const ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY = "workspace:new-thread";
const ROOT_NEW_THREAD_WORKSPACE_LABEL = SCRATCH_WORKSPACE_LABEL;

/** An owner's directory-less launchpad row, synthesized when it lists none. */
function pickOwnerWorkspaceDirectory(
  ownerDirectories: NavigationDirectorySummary[],
): NavigationDirectorySummary {
  return ownerDirectories.find((directory) => directory.kind === "workspace") ?? {
    key: ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY,
    kind: "workspace",
    label: ROOT_NEW_THREAD_WORKSPACE_LABEL,
  };
}
const FEDERATED_LAUNCHPAD_SELECTION_PREFIX = "federated-launchpad:";
/**
 * A submitted launchpad whose thread is still starting. It has its own
 * selection so the directory's launchpad (`launchpad:<directoryKey>`) is free
 * to compose the next thread meanwhile.
 */
const STARTING_LAUNCHPAD_SELECTION_PREFIX = "starting-launchpad:";
const NAVIGATION_BACKGROUND_REFRESH_INTERVAL_MS = 5 * 60_000;
const NAVIGATION_BACKGROUND_REFRESH_IDLE_AFTER_MS = 30 * 60_000;
const NAVIGATION_ACTIVITY_EVENTS = [
  "input",
  "keydown",
  "paste",
  "pointerdown",
] as const;

const DEFAULT_BROWSE_MODE = DEFAULT_NAVIGATION_BROWSE_MODE;
const normalizeBrowseMode = normalizeNavigationBrowseMode;

function readBridgedBrowseMode(): BrowseMode {
  if (typeof window === "undefined") {
    return DEFAULT_BROWSE_MODE;
  }
  const bridged = (window as unknown as {
    __pwragentNavigationPreferences?: { browseMode?: unknown };
  }).__pwragentNavigationPreferences;
  return normalizeBrowseMode(bridged?.browseMode);
}

function readBridgedPinnedThreadsOnTop(): boolean {
  if (typeof window === "undefined") {
    return true;
  }
  return (window as unknown as {
    __pwragentNavigationPreferences?: { pinnedThreadsOnTop?: unknown };
  }).__pwragentNavigationPreferences?.pinnedThreadsOnTop !== false;
}

function readBridgedPinnedGroupCollapsed(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return (window as unknown as {
    __pwragentNavigationPreferences?: { pinnedGroupCollapsed?: unknown };
  }).__pwragentNavigationPreferences?.pinnedGroupCollapsed === true;
}

function isRendererViewVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function isRendererViewForeground(): boolean {
  if (typeof document === "undefined") {
    return true;
  }

  if (document.visibilityState !== "visible") {
    return false;
  }

  return typeof document.hasFocus !== "function" ? true : document.hasFocus();
}

type NavigationState = {
  loading: boolean;
  refreshing: boolean;
  error?: string;
  rows?: NavigationLoadedRows;
  startupSelectionSettled?: boolean;
};

type NavigationRefreshOptions = {
  diagnosticCause?: NavigationDiagnosticCause;
  diagnosticTrigger?: string;
  includeDirectoryIndex?: boolean;
  invalidatedOnly?: boolean;
  owners?: FederationTarget[];
};

function mergeNavigationRefreshOwners(left: FederationTarget[] | undefined, right: FederationTarget[] | undefined): FederationTarget[] | undefined {
  if (!left || !right) return undefined;
  return [...new Map([...left, ...right].map((owner) => [JSON.stringify(owner), owner])).values()];
}

type FederatedLaunchpadSession = {
  directories: NavigationDirectorySummary[];
  directory: NavigationDirectorySummary;
  launchpad: NavigationLaunchpadDraft;
  target: FederationRemoteTarget;
};

function federatedLaunchpadSessionKey(
  target: FederationRemoteTarget,
  directoryKey: string,
): string {
  return JSON.stringify([target.instanceId, directoryKey]);
}

type ThreadNameObservation = {
  threadName: string;
  // Normalized, not raw: the retire check compares this against a snapshot
  // row's source, so a value no row can carry would never retire.
  titleSource: AppServerRenamedTitleSource;
};

type PrChipLocation = {
  threadIndex: number;
  prIndex: number;
};

type PrChipLocationIndex = {
  snapshot: NavigationLoadedRows;
  byPrKey: Map<string, PrChipLocation[]>;
};

function buildLaunchpadSelectionKey(directoryKey: string): string {
  return `launchpad:${directoryKey}`;
}

function buildFederatedLaunchpadSelectionKey(
  target: FederationRemoteTarget,
): string {
  return `${FEDERATED_LAUNCHPAD_SELECTION_PREFIX}${target.instanceId}`;
}

function isFederatedLaunchpadSelectionKey(selectionKey?: string): boolean {
  return selectionKey?.startsWith(FEDERATED_LAUNCHPAD_SELECTION_PREFIX) === true;
}

function isStartingLaunchpadSelectionKey(selectionKey?: string): boolean {
  return selectionKey?.startsWith(STARTING_LAUNCHPAD_SELECTION_PREFIX) === true;
}

let startingLaunchpadSequence = 0;

function getDirectoryKeyFromLaunchpadSelection(selectionKey?: string): string | undefined {
  if (!selectionKey?.startsWith("launchpad:")) {
    return undefined;
  }

  return selectionKey.slice("launchpad:".length);
}

function selectThreadWorkspace(
  thread: NavigationThreadSummary,
  mode: ThreadWorkspaceMode,
): {
  directoryKind: NavigationDirectorySummary["kind"];
  directoryLabel: string;
  directoryPath?: string;
  gitStatusSourcePath?: string;
  workMode: NavigationLaunchpadDraft["workMode"];
  branchName?: string;
} {
  if (mode === "new-workspace") {
    return {
      directoryKind: "workspace",
      directoryLabel: "New Workspace",
      workMode: "local",
    };
  }
  const primary = getThreadPrimaryDirectory(thread);
  const worktree = primary?.kind === "worktree" ? primary : undefined;
  const local = primary?.kind === "local" ? primary : undefined;
  const preferred = worktree ?? local;
  const namedBranch = getThreadNamedBranch(thread);

  if (mode === "new-worktree") {
    const repository =
      worktree?.worktreePath ?? worktree?.path ?? local?.path ?? thread.projectKey;
    return {
      branchName: namedBranch,
      directoryKind: repository ? "directory" : "workspace",
      directoryLabel: preferred?.label ?? thread.title,
      directoryPath: repository,
      gitStatusSourcePath: worktree?.path ?? local?.path ?? repository,
      workMode: "worktree",
    };
  }

  const sameWorkspacePath =
    mode === "same-worktree"
      ? worktree?.worktreePath ?? worktree?.path ?? local?.path ?? thread.projectKey
      : local?.path ?? thread.projectKey;
  const currentBranch = thread.observedGitBranch ?? thread.gitBranch;
  return {
    directoryKind: sameWorkspacePath ? "directory" : "workspace",
    directoryLabel:
      mode === "local"
        ? local?.label ?? thread.title
        : preferred?.label ?? thread.title,
    directoryPath: sameWorkspacePath,
    // Existing-workspace status must come from the checkout the child uses.
    // The repository root can have a different branch from this worktree.
    gitStatusSourcePath: sameWorkspacePath,
    workMode: "local",
    ...(mode === "same-worktree" && currentBranch ? { branchName: currentBranch } : {}),
  };
}

function compareNavigationDirectoriesByLabel(
  left: NavigationDirectorySummary,
  right: NavigationDirectorySummary
): number {
  const labelDelta = left.label.localeCompare(right.label);
  return labelDelta !== 0 ? labelDelta : left.key.localeCompare(right.key);
}

function sortNavigationDirectories(
  directories: NavigationDirectorySummary[]
): NavigationDirectorySummary[] {
  return [...directories].sort(compareNavigationDirectoriesByLabel);
}

function isInternalDirectoryLabel(value?: string): boolean {
  return Boolean(value?.startsWith("directory:") || value?.startsWith("workspace:"));
}

function displayLaunchpadDirectoryLabel(
  launchpad: NavigationLaunchpadDraft,
  existing?: NavigationDirectorySummary,
): string {
  const launchpadLabel = launchpad.directoryLabel.trim();
  if (launchpadLabel && !isInternalDirectoryLabel(launchpadLabel)) {
    return launchpadLabel;
  }

  const existingLabel = existing?.label.trim();
  if (existingLabel && !isInternalDirectoryLabel(existingLabel)) {
    return existingLabel;
  }

  if (launchpad.directoryKind === "workspace") {
    return ROOT_NEW_THREAD_WORKSPACE_LABEL;
  }

  const directoryPath =
    launchpad.directoryPath?.trim()
    ?? existing?.path?.trim()
    ?? (
      launchpad.directoryKey.startsWith("directory:")
        ? launchpad.directoryKey.slice("directory:".length).trim()
        : undefined
    );
  const normalizedPath = directoryPath?.replace(/[\\/]+$/, "");
  return (
    fileLabelFromPath(normalizedPath ?? "")
    || launchpadLabel
    || "Directory"
  );
}

function findLaunchpadSourceDirectory(
  directories: NavigationDirectorySummary[],
  launchpad: NavigationLaunchpadDraft,
  sourcePath?: string,
): NavigationDirectorySummary[][number] | undefined {
  const normalizedSourcePath = sourcePath?.trim();
  if (normalizedSourcePath) {
    const sourceDirectory = directories.find(
      (directory) =>
        directory.key !== launchpad.directoryKey &&
        directory.path?.trim() === normalizedSourcePath,
    );
    if (sourceDirectory) {
      return sourceDirectory;
    }
  }

  const launchpadPath = launchpad.directoryPath?.trim();
  if (!launchpadPath) {
    return undefined;
  }

  return directories.find(
    (directory) =>
      directory.key !== launchpad.directoryKey &&
      directory.path?.trim() === launchpadPath,
  );
}

function upsertLaunchpadDirectory(
  directories: NavigationDirectorySummary[],
  launchpad: NavigationLaunchpadDraft,
  options?: {
    gitStatus?: NavigationDirectoryGitStatus | null;
    gitStatusSourcePath?: string;
    preserveExistingDirectoryAuthority?: boolean;
  },
): NavigationDirectorySummary[] {
  let foundDirectory = false;
  const exactDirectory = directories.find(
    (directory) => directory.key === launchpad.directoryKey,
  );
  // A viewer can open a directory-less draft before its first owner snapshot
  // arrives. Once the path-backed workspace appears, the temporary
  // `workspace:new-thread` key is an alias for that row, not another project.
  const canonicalWorkspaceDirectory =
    launchpad.directoryKind === "workspace"
    && launchpad.directoryKey === ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY
      ? directories.find(
          (directory) =>
            directory.kind === "workspace"
            && directory.key !== ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY
            && Boolean(directory.path),
        )
      : undefined;
  const existingDirectory = canonicalWorkspaceDirectory ?? exactDirectory;
  const displayLabel = options?.preserveExistingDirectoryAuthority
    && existingDirectory
    ? existingDirectory.label
    : displayLaunchpadDirectoryLabel(launchpad, existingDirectory);
  const detailedGitStatus = options?.preserveExistingDirectoryAuthority && launchpad.branchName
    && existingDirectory?.gitStatus && "branches" in existingDirectory.gitStatus
    ? existingDirectory.gitStatus : undefined;
  const authoritativeBranchNames = detailedGitStatus && new Set([
    ...(detailedGitStatus.branches ?? []),
    ...(detailedGitStatus.branchDetails ?? []).map(
      (branch) => branch.name,
    ),
    ...(detailedGitStatus.baseBranches ?? []),
    ...(detailedGitStatus.baseBranchDetails ?? []).map(
      (branch) => branch.name,
    ),
  ]);
  const branchName =
    authoritativeBranchNames?.size
    && launchpad.branchName
    && !authoritativeBranchNames.has(launchpad.branchName)
      ? detailedGitStatus?.currentBranch
      : launchpad.branchName;
  const normalizedLaunchpad = {
    ...launchpad,
    ...((options?.preserveExistingDirectoryAuthority || canonicalWorkspaceDirectory)
      && existingDirectory
      ? {
          directoryKey: existingDirectory.key,
          directoryKind: existingDirectory.kind,
          directoryLabel: existingDirectory.label,
          directoryPath: existingDirectory.path,
          branchName,
        }
      : { directoryLabel: displayLabel }),
  };
  const sourceDirectory = findLaunchpadSourceDirectory(
    directories,
    normalizedLaunchpad,
    options?.gitStatusSourcePath,
  );
  const hasGitStatusOverride =
    options && Object.prototype.hasOwnProperty.call(options, "gitStatus");
  const inheritedGitStatus = hasGitStatusOverride
    ? options.gitStatus ?? undefined
    : sourceDirectory?.gitStatus;
  const fallbackWorkspaceDirectory =
    normalizedLaunchpad.directoryKind === "workspace"
    && normalizedLaunchpad.directoryKey !== ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY
      ? directories.find(
          (directory) =>
            directory.kind === "workspace"
            && directory.key === ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY,
        )
      : undefined;
  const nextDirectories = directories.flatMap((directory) => {
    if (
      fallbackWorkspaceDirectory
      && directory.key === fallbackWorkspaceDirectory.key
    ) {
      return [];
    }

    if (directory.key !== normalizedLaunchpad.directoryKey) {
      return [directory];
    }

    foundDirectory = true;
    const next: NavigationDirectorySummary[][number] = {
      ...directory,
      kind: normalizedLaunchpad.directoryKind,
      label: displayLabel,
      path: normalizedLaunchpad.directoryPath ?? directory.path,
      launchpad: normalizedLaunchpad,
    };
    if (fallbackWorkspaceDirectory) {
      next.latestUpdatedAt = Math.max(
        directory.latestUpdatedAt ?? 0,
        fallbackWorkspaceDirectory.latestUpdatedAt ?? 0,
      ) || undefined;
    }
    if (hasGitStatusOverride) {
      if (inheritedGitStatus) {
        next.gitStatus = inheritedGitStatus;
      } else {
        delete next.gitStatus;
      }
    } else if (!directory.gitStatus && inheritedGitStatus) {
      next.gitStatus = inheritedGitStatus;
    }
    return [next];
  });

  return sortNavigationDirectories(
    foundDirectory
      ? nextDirectories
      : [
          ...nextDirectories,
          {
            ...(normalizedLaunchpad.directoryKey === ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY
              ? {
                  counts: {
                    total: 0,
                    active: 0,
                    activeRemote: 0,
                    pinned: 0,
                    unread: 0,
                    review: 0,
                  },
                }
              : {}),
            ...(fallbackWorkspaceDirectory ?? {}),
            key: normalizedLaunchpad.directoryKey,
            kind: normalizedLaunchpad.directoryKind,
            label: displayLabel,
            path: normalizedLaunchpad.directoryPath,
            ...(inheritedGitStatus
              ? { gitStatus: inheritedGitStatus }
              : {}),
            launchpad: normalizedLaunchpad,
          },
        ],
  );
}

/** Index checkout aliases once and project each draft against only the
 * rows it can inherit from. Workspaces can rename a root row across keys. */
function projectLaunchpadDirectories(
  directories: NavigationDirectorySummary[],
  launchpads: NavigationLaunchpadDraft[],
  remote: boolean,
): NavigationDirectorySummary[] {
  if (!launchpads.length) return directories;
  const grouped = new Set<string>();
  const byKey = new Map<string, NavigationDirectorySummary>();
  const keysByPath = new Map<string, string[]>();
  function index(directory: NavigationDirectorySummary): void {
    const path = directory.path?.trim();
    if (path && byKey.get(directory.key)?.path?.trim() !== path) {
      const keys = keysByPath.get(path);
      if (keys) keys.push(directory.key);
      else keysByPath.set(path, [directory.key]);
    }
    byKey.set(directory.key, directory);
  }
  for (const directory of directories) {
    index(directory);
    for (const checkout of directory.checkoutPaths ?? []) {
      const key = `directory:${checkout}`;
      if (key !== directory.key) grouped.add(key);
    }
  }
  const workspaces: NavigationLaunchpadDraft[] = [];
  const options = { preserveExistingDirectoryAuthority: remote };
  for (const launchpad of launchpads) {
    const key = launchpad.directoryKey;
    if (grouped.has(key)) continue;
    if (launchpad.directoryKind === "workspace") {
      workspaces.push(launchpad);
      continue;
    }
    const previous = byKey.get(key);
    const path = (remote && previous ? previous.path : launchpad.directoryPath)?.trim();
    const sourceKey = path && keysByPath.get(path)?.find((candidate) => candidate !== key);
    const rows = previous ? [previous] : [];
    if (sourceKey) rows.push(byKey.get(sourceKey)!);
    const projected = upsertLaunchpadDirectory(rows, launchpad, options);
    index(projected.find((directory) => directory.key === key)!);
  }
  return workspaces.reduce((rows, launchpad) => upsertLaunchpadDirectory(rows, launchpad, options),
    sortNavigationDirectories([...byKey.values()]));
}

function directoryKeysForThread(thread?: Pick<NavigationThreadSummary, "linkedDirectories">): string[] {
  if (!thread) return [];
  return thread.linkedDirectories.length
    ? thread.linkedDirectories.map((directory) => classifyDirectory(directory).key)
    : ["unlinked"];
}

function resolveCreateThreadTargetDirectory(args: {
  directories: NavigationDirectorySummary[];
  selectedDirectory?: NavigationDirectorySummary;
  selectedThread?: NavigationThreadSummary;
  /**
   * When true, ignore the selected directory / thread context and resolve
   * straight to the directory-less workspace target. Drives the "New chat
   * without a directory" affordances (New Thread flyout + project picker).
   */
  forceWorkspace?: boolean;
}): {
  directoryKey: string;
  directoryKind: NavigationDirectorySummary["kind"];
  directoryLabel: string;
  directoryPath?: string;
  gitStatus?: NavigationDirectoryGitStatus;
} {
  const { directories, selectedDirectory, selectedThread, forceWorkspace } = args;

  if (!forceWorkspace && selectedDirectory?.kind === "directory") {
    return {
      directoryKey: selectedDirectory.key,
      directoryKind: selectedDirectory.kind,
      directoryLabel: selectedDirectory.label,
      directoryPath: selectedDirectory.path,
      gitStatus: selectedDirectory.gitStatus,
    };
  }

  if (!forceWorkspace && selectedThread) {
    const groupedDirectory = directories.find((directory) => directory.key === selectedThread.checkoutProject?.key);
    const checkoutKeys = directoryKeysForThread(selectedThread);
    const threadDirectories = groupedDirectory ? [groupedDirectory] : directories.filter(
      (directory) =>
        directory.kind === "directory" && checkoutKeys.some((key) => directoryIncludesCheckout(directory, key))
    );
    if (threadDirectories.length === 1) {
      const [threadDirectory] = threadDirectories;
      if (threadDirectory) {
        return {
          directoryKey: threadDirectory.key,
          directoryKind: threadDirectory.kind,
          directoryLabel: formatDirectoryDisplayLabel(threadDirectory) ?? threadDirectory.label,
          directoryPath: threadDirectory.path,
          gitStatus: threadDirectory.gitStatus,
        };
      }
    }
  }

  const workspaceDirectory = directories.find((directory) => directory.kind === "workspace");
  return {
    directoryKey: workspaceDirectory?.key ?? ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY,
    directoryKind: "workspace",
    directoryLabel: formatDirectoryDisplayLabel(workspaceDirectory) ?? ROOT_NEW_THREAD_WORKSPACE_LABEL,
    directoryPath: workspaceDirectory?.path,
    gitStatus: workspaceDirectory?.gitStatus,
  };
}

function linkedDirectoriesEqual(
  left: NavigationThreadSummary["linkedDirectories"],
  right: NavigationThreadSummary["linkedDirectories"]
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((directory, index) => {
    const candidate = right[index];
    return (
      directory?.id === candidate?.id &&
      directory?.label === candidate?.label &&
      directory?.path === candidate?.path &&
      directory?.worktreePath === candidate?.worktreePath &&
      directory?.kind === candidate?.kind
    );
  });
}

function worktreeSnapshotsEqual(
  left: NavigationThreadSummary["worktreeSnapshots"],
  right: NavigationThreadSummary["worktreeSnapshots"]
): boolean {
  const leftSnapshots = left ?? [];
  const rightSnapshots = right ?? [];
  if (leftSnapshots.length !== rightSnapshots.length) {
    return false;
  }

  return leftSnapshots.every((snapshot, index) => {
    const candidate = rightSnapshots[index];
    if (!candidate) {
      return false;
    }

    return (
      snapshot.id === candidate.id &&
      snapshot.worktreePath === candidate.worktreePath &&
      snapshot.repositoryPath === candidate.repositoryPath &&
      snapshot.snapshotRef === candidate.snapshotRef &&
      snapshot.snapshotCommit === candidate.snapshotCommit &&
      snapshot.state === candidate.state &&
      snapshot.archivedAt === candidate.archivedAt &&
      snapshot.restoredAt === candidate.restoredAt
    );
  });
}

function threadInboxEqual(
  left: NavigationThreadSummary["inbox"],
  right: NavigationThreadSummary["inbox"]
): boolean {
  return (
    left.inInbox === right.inInbox &&
    left.reason === right.reason &&
    left.lastSeenAt === right.lastSeenAt &&
    left.lastSeenUpdatedAt === right.lastSeenUpdatedAt
  );
}

function retainedBranchDriftPairsEqual(
  left: NavigationThreadSummary["retainedBranchDriftPairs"],
  right: NavigationThreadSummary["retainedBranchDriftPairs"]
): boolean {
  const leftPairs = left ?? [];
  const rightPairs = right ?? [];
  if (leftPairs.length !== rightPairs.length) {
    return false;
  }

  return leftPairs.every((pair, index) => {
    const candidate = rightPairs[index];
    return (
      candidate?.expectedBranch === pair.expectedBranch &&
      candidate.observedBranch === pair.observedBranch &&
      candidate.retainedAt === pair.retainedAt
    );
  });
}

function messagingBindingsEqual(
  left: NavigationThreadSummary["messagingBindings"],
  right: NavigationThreadSummary["messagingBindings"]
): boolean {
  const leftBindings = left ?? [];
  const rightBindings = right ?? [];
  if (leftBindings.length !== rightBindings.length) {
    return false;
  }

  return leftBindings.every((binding, index) => {
    const candidate = rightBindings[index];
    return (
      candidate?.bindingId === binding.bindingId &&
      candidate.platform === binding.platform &&
      candidate.conversationKind === binding.conversationKind &&
      candidate.conversationTitle === binding.conversationTitle &&
      candidate.parentTitle === binding.parentTitle &&
      candidate.ancestorTitle === binding.ancestorTitle &&
      candidate.activeAt === binding.activeAt
    );
  });
}

function automationSummariesEqual(
  left: NavigationThreadSummary["automationSummary"],
  right: NavigationThreadSummary["automationSummary"]
): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function threadAgentsEqual(
  left: NavigationThreadSummary["agent"],
  right: NavigationThreadSummary["agent"],
): boolean {
  if (!left || !right) {
    return left === right;
  }
  return (
    left.name === right.name &&
    left.instructions === right.instructions &&
    left.instructionLineCount === right.instructionLineCount &&
    left.instructionsTooLong === right.instructionsTooLong &&
    left.updatedAt === right.updatedAt
  );
}

function prSummariesEqual(
  left: NavigationThreadSummary["prs"],
  right: NavigationThreadSummary["prs"]
): boolean {
  const leftPrs = left ?? [];
  const rightPrs = right ?? [];
  if (leftPrs.length !== rightPrs.length) {
    return false;
  }

  return leftPrs.every((pr, index) => {
    const candidate = rightPrs[index];
    return (
      candidate?.number === pr.number &&
      candidate.provider === pr.provider &&
      candidate.org === pr.org &&
      candidate.repo === pr.repo &&
      candidate.sourceRepository?.provider === pr.sourceRepository?.provider &&
      candidate.sourceRepository?.org === pr.sourceRepository?.org &&
      candidate.sourceRepository?.repo === pr.sourceRepository?.repo &&
      candidate.explicitlyAttached === pr.explicitlyAttached &&
      candidate.autoFixOff === pr.autoFixOff &&
      // A label can make a PR hands-off, so a label-only change is a change.
      JSON.stringify(candidate.labels ?? null) === JSON.stringify(pr.labels ?? null) &&
      candidate.title === pr.title &&
      candidate.state === pr.state &&
      candidate.checkState === pr.checkState &&
      candidate.checksStillRunning === pr.checksStillRunning &&
      candidate.lifecycleState === pr.lifecycleState &&
      candidate.reviewState === pr.reviewState &&
      candidate.mergeState === pr.mergeState &&
      JSON.stringify(candidate.commitShas ?? []) === JSON.stringify(pr.commitShas ?? []) &&
      candidate.url === pr.url
    );
  });
}

function threadLocksEqual(
  left: NavigationThreadSummary["lock"],
  right: NavigationThreadSummary["lock"]
): boolean {
  return left === right || (
    left?.note === right?.note
    && left?.lockedAt === right?.lockedAt
    && left?.source === right?.source
    && left?.sourceInstanceId === right?.sourceInstanceId
  );
}

function reactionsEqual(
  left: NavigationThreadSummary["reactions"],
  right: NavigationThreadSummary["reactions"]
): boolean {
  const leftReactions = left ?? [];
  const rightReactions = right ?? [];
  if (leftReactions.length !== rightReactions.length) {
    return false;
  }

  return leftReactions.every(
    (reaction, index) => rightReactions[index] === reaction
  );
}

function subAgentsEqual(
  left: NavigationThreadSummary["subAgents"],
  right: NavigationThreadSummary["subAgents"]
): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

function permissionTransitionLogsEqual(
  left: NavigationThreadSummary["permissionTransitionLog"],
  right: NavigationThreadSummary["permissionTransitionLog"]
): boolean {
  const leftLog = left ?? [];
  const rightLog = right ?? [];
  if (leftLog.length !== rightLog.length) {
    return false;
  }

  return leftLog.every((entry, index) => {
    const candidate = rightLog[index];
    return (
      candidate?.id === entry.id &&
      candidate.fromExecutionMode === entry.fromExecutionMode &&
      candidate.toExecutionMode === entry.toExecutionMode &&
      candidate.fromLabel === entry.fromLabel &&
      candidate.toLabel === entry.toLabel &&
      candidate.status === entry.status &&
      candidate.occurredAt === entry.occurredAt &&
      candidate.queueId === entry.queueId &&
      candidate.note === entry.note
    );
  });
}

function messagingBindingTransitionLogsEqual(
  left: NavigationThreadSummary["messagingBindingTransitionLog"],
  right: NavigationThreadSummary["messagingBindingTransitionLog"]
): boolean {
  const leftLog = left ?? [];
  const rightLog = right ?? [];
  if (leftLog.length !== rightLog.length) {
    return false;
  }

  return leftLog.every((entry, index) => {
    const candidate = rightLog[index];
    return (
      candidate?.id === entry.id &&
      candidate.action === entry.action &&
      candidate.bindingId === entry.bindingId &&
      candidate.platform === entry.platform &&
      candidate.conversationKind === entry.conversationKind &&
      candidate.conversationTitle === entry.conversationTitle &&
      candidate.parentTitle === entry.parentTitle &&
      candidate.ancestorTitle === entry.ancestorTitle &&
      candidate.occurredAt === entry.occurredAt
    );
  });
}

function questionnaireActivityLogsEqual(
  left: NavigationThreadSummary["questionnaireActivityLog"],
  right: NavigationThreadSummary["questionnaireActivityLog"]
): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

function rewindLogsEqual(
  left: NavigationThreadSummary["rewindLog"],
  right: NavigationThreadSummary["rewindLog"]
): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? []);
}

function launchedThreadLogsEqual(
  left: NavigationThreadSummary["launchedThreadLog"],
  right: NavigationThreadSummary["launchedThreadLog"]
): boolean {
  if (left === right) {
    return true;
  }
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index]!;
    const y = b[index]!;
    if (
      x.id !== y.id
      || x.source !== y.source
      || x.occurredAt !== y.occurredAt
      || x.title !== y.title
      || x.detail !== y.detail
      || x.projectLabel !== y.projectLabel
      || x.seedMode !== y.seedMode
      || x.groupingMode !== y.groupingMode
      || x.workspaceMode !== y.workspaceMode
      || x.turnStartFailure !== y.turnStartFailure
      || x.todoId !== y.todoId
      || x.startedThread.backend !== y.startedThread.backend
      || x.startedThread.threadId !== y.startedThread.threadId
      || x.startedThread.instanceId !== y.startedThread.instanceId
      || x.startedThread.instanceLabel !== y.startedThread.instanceLabel
      || x.startedThread.setupFailure !== y.startedThread.setupFailure
    ) {
      return false;
    }
    const xSteps = x.steps;
    const ySteps = y.steps;
    if (xSteps !== ySteps) {
      if (!xSteps || !ySteps || xSteps.length !== ySteps.length) {
        return false;
      }
      for (let stepIndex = 0; stepIndex < xSteps.length; stepIndex += 1) {
        if (xSteps[stepIndex] !== ySteps[stepIndex]) {
          return false;
        }
      }
    }
  }
  return true;
}

function threadSummariesEqual(
  left: NavigationPresentedThread,
  right: NavigationPresentedThread
): boolean {
  return (
    left.rowRevision === right.rowRevision &&
    left.ordinaryChildCount === right.ordinaryChildCount &&
    left.viewerChildCount === right.viewerChildCount &&
    left.ownerOrdinaryChildCount === right.ownerOrdinaryChildCount &&
    left.ownerSiblingPosition?.parentKey === right.ownerSiblingPosition?.parentKey &&
    left.ownerSiblingPosition?.position === right.ownerSiblingPosition?.position &&
    (left.ownerSiblingPosition === undefined) === (right.ownerSiblingPosition === undefined) &&
    left.nativeSubAgentGroupPresent === right.nativeSubAgentGroupPresent &&
    left.nativeSubAgentCount === right.nativeSubAgentCount &&
    left.id === right.id &&
    left.source === right.source &&
    left.title === right.title &&
    left.titleSource === right.titleSource &&
    left.summary === right.summary &&
    left.projectKey === right.projectKey &&
    left.checkoutProject?.key === right.checkoutProject?.key &&
    left.checkoutProject?.label === right.checkoutProject?.label &&
    left.checkoutProject?.repositoryKey === right.checkoutProject?.repositoryKey &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.threadStatus === right.threadStatus &&
    left.hasActiveSubAgent === right.hasActiveSubAgent &&
    left.hasBackgroundTasks === right.hasBackgroundTasks &&
    left.hasAgentCommands === right.hasAgentCommands &&
    left.scheduledReturn?.at === right.scheduledReturn?.at &&
    left.scheduledReturn?.recurring === right.scheduledReturn?.recurring &&
    left.scheduledReturn?.waiting === right.scheduledReturn?.waiting &&
    left.gitBranch === right.gitBranch &&
    left.observedGitBranch === right.observedGitBranch &&
    left.primaryGitRepository === right.primaryGitRepository &&
    // Federation reachability changes independently of owner thread data.
    // Include the whole stamp so a successful reconnect cannot reuse the
    // previous disconnected row and leave it dimmed indefinitely.
    JSON.stringify(left.federation ?? null) ===
      JSON.stringify(right.federation ?? null) &&
    // Working state is probed on its own cadence (background refresh +
    // post-turn invalidation), independent of `updatedAt` — like PRs and
    // messaging bindings below. Without this check the reconciler would
    // reuse the previous thread reference and the dirty/unpushed chips
    // would stay stale until some other field changed.
    JSON.stringify(left.gitWorkingState ?? null) ===
      JSON.stringify(right.gitWorkingState ?? null) &&
    left.executionMode === right.executionMode &&
    left.queuedExecutionMode === right.queuedExecutionMode &&
    left.queuedNativeMode === right.queuedNativeMode &&
    left.queuedExecutionModeAt === right.queuedExecutionModeAt &&
    JSON.stringify(left.queuedTurns ?? []) ===
      JSON.stringify(right.queuedTurns ?? []) &&
    left.contextWindow?.totalTokens === right.contextWindow?.totalTokens &&
    left.contextWindow?.modelContextWindow === right.contextWindow?.modelContextWindow &&
    left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort &&
    left.serviceTier === right.serviceTier &&
    left.fastMode === right.fastMode &&
    left.cyberAccessProgram === right.cyberAccessProgram &&
    left.tokenMiserEnabled === right.tokenMiserEnabled &&
    left.prAutoDispatchEnabled === right.prAutoDispatchEnabled &&
    JSON.stringify(left.prAutoDispatchPending ?? null) ===
      JSON.stringify(right.prAutoDispatchPending ?? null) &&
    left.prAutoDispatchActive === right.prAutoDispatchActive &&
    // A peer row's eye comes from its owner's marks.
    JSON.stringify(left.prCiWatches ?? null) ===
      JSON.stringify(right.prCiWatches ?? null) &&
    JSON.stringify(left.acpRuntime ?? {}) === JSON.stringify(right.acpRuntime ?? {}) &&
    JSON.stringify(left.workspaceHandoff ?? {}) ===
      JSON.stringify(right.workspaceHandoff ?? {}) &&
    left.pinnedRank === right.pinnedRank &&
    left.settledAt === right.settledAt &&
    left.snoozedUntil === right.snoozedUntil &&
    left.snoozedAt === right.snoozedAt &&
    left.lastTurnFailedAt === right.lastTurnFailedAt &&
    left.hasOpenQuestion === right.hasOpenQuestion &&
    left.queueHeld === right.queueHeld &&
    left.dependencyWaiting === right.dependencyWaiting &&
    left.dependencyReview === right.dependencyReview &&
    left.dependencyBlocked === right.dependencyBlocked &&
    left.parentThreadId === right.parentThreadId &&
    left.parentThreadBackend === right.parentThreadBackend &&
    left.parentThreadInstanceId === right.parentThreadInstanceId &&
    JSON.stringify(left.subthreadOrder ?? []) ===
      JSON.stringify(right.subthreadOrder ?? []) &&
    left.subthreadsCollapsed === right.subthreadsCollapsed &&
    retainedBranchDriftPairsEqual(
      left.retainedBranchDriftPairs,
      right.retainedBranchDriftPairs
    ) &&
    linkedDirectoriesEqual(left.linkedDirectories, right.linkedDirectories) &&
    worktreeSnapshotsEqual(left.worktreeSnapshots, right.worktreeSnapshots) &&
    threadInboxEqual(left.inbox, right.inbox) &&
    // Bindings and PRs mutate independently of `updatedAt`: the messaging
    // store revokes a binding row without touching the thread row, and
    // GitHub PR detection runs on its own cadence. Reactions can also be
    // changed by another app instance while the backend thread record is
    // otherwise unchanged. Without these checks the reconciler reuses the
    // previous thread reference whenever nothing else changed and chips on
    // the row stay stale until something else triggers a re-render.
    messagingBindingsEqual(left.messagingBindings, right.messagingBindings) &&
    automationSummariesEqual(left.automationSummary, right.automationSummary) &&
    threadAgentsEqual(left.agent, right.agent) &&
    prSummariesEqual(left.prs, right.prs) &&
    reactionsEqual(left.reactions, right.reactions) &&
    threadLocksEqual(left.lock, right.lock) &&
    subAgentsEqual(left.subAgents, right.subAgents) &&
    subAgentsEqual(left.activeSubAgents, right.activeSubAgents) &&
    left.activeSubAgentsIncomplete === right.activeSubAgentsIncomplete &&
    left.activeSubAgentsMoreInPanel === right.activeSubAgentsMoreInPanel &&
    permissionTransitionLogsEqual(
      left.permissionTransitionLog,
      right.permissionTransitionLog
    ) &&
    messagingBindingTransitionLogsEqual(
      left.messagingBindingTransitionLog,
      right.messagingBindingTransitionLog
    ) &&
    questionnaireActivityLogsEqual(
      left.questionnaireActivityLog,
      right.questionnaireActivityLog
    ) &&
    rewindLogsEqual(left.rewindLog, right.rewindLog) &&
    launchedThreadLogsEqual(left.launchedThreadLog, right.launchedThreadLog)
  );
}

function hasPlaceholderThreadTitle(thread: NavigationThreadSummary): boolean {
  return (
    thread.titleSource === "fallback" &&
    (thread.title === thread.id || thread.title === "Untitled thread")
  );
}

/**
 * This runs for every directory on every accepted page. Most fields keep their
 * reference between pages, so serialize only the ones that do not.
 */
function directorySummariesEqual(
  left: NavigationDirectorySummary,
  right: NavigationDirectorySummary
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<
    keyof NavigationDirectorySummary
  >;
  for (const key of keys) {
    const previous = left[key];
    const next = right[key];
    if (previous === next) continue;
    if (typeof previous !== "object" || typeof next !== "object") return false;
    if (JSON.stringify(previous) !== JSON.stringify(next)) return false;
  }
  return true;
}

export function reconcileLoadedNavigationRows(
  previous: NavigationLoadedRows | undefined,
  next: NavigationLoadedRows
): NavigationLoadedRows {
  if (!previous) {
    return next;
  }

  const previousByThreadKey = new Map(
    loadedThreadRows(previous).map((thread) => [
      threadSummaryIdentityKey(thread),
      thread,
    ])
  );
  const previousByDirectoryKey = new Map(
    loadedDirectoryRows(previous).map((directory) => [directory.key, directory])
  );
  const reconciledDirectories = loadedDirectoryRows(next).map((directory) => {
    const previousDirectory = previousByDirectoryKey.get(directory.key);
    const merged = {
      ...directory,
      ...(previousDirectory?.gitStatus &&
      !Object.prototype.hasOwnProperty.call(directory, "gitStatus")
        ? { gitStatus: previousDirectory.gitStatus }
        : {}),
    };
    return previousDirectory && directorySummariesEqual(previousDirectory, merged)
      ? previousDirectory
      : merged;
  });

  const directories = sortNavigationDirectories(reconciledDirectories);
  const threads = loadedThreadRows(next).map((thread) => {
    const previousThread = previousByThreadKey.get(
      threadSummaryIdentityKey(thread)
    );
    return previousThread && threadSummariesEqual(previousThread, thread)
      ? previousThread
      : thread;
  });
  const previousThreads = loadedThreadRows(previous);
  const previousDirectories = loadedDirectoryRows(previous);
  // Resource readiness can advance without changing a presented row. Keep
  // the baseline identity so all downstream projections do not run again.
  if (previousThreads.length === threads.length
    && previousThreads.every((thread, index) => thread === threads[index])
    && previousDirectories.length === directories.length
    && previousDirectories.every((directory, index) => directory === directories[index])
    && JSON.stringify(previous.launchpadDefaults) === JSON.stringify(next.launchpadDefaults)
    && JSON.stringify(previous.federationTarget) === JSON.stringify(next.federationTarget)) return previous;
  return {
    ...next,
    directoryRows: indexLoadedDirectoryRows(directories),
    threadRows: indexLoadedThreadRows(threads),
  };
}

function applyFederationPeerStatusUpdate(
  snapshot: NavigationLoadedRows | undefined,
  instanceId: string,
  status: FederationPeerSummary["status"],
): NavigationLoadedRows | undefined {
  // Callers patch only a loss of connection. A row held while its owner was
  // away carries the capabilities stamped then, and the event carries none.
  // Marking that row connected would undim it while its menu still withholds
  // every owner action. A reconnect refresh brings the owner's status and
  // capabilities in one stamp instead.
  if (!snapshot) {
    return snapshot;
  }
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      !thread.federation
      || !isRemoteFederationTarget(thread.federation.ref.target)
      || thread.federation.ref.target.instanceId !== instanceId
      || thread.federation.peerStatus === status
    ) {
      return thread;
    }
    changed = true;
    return {
      ...thread,
      federation: {
        ...thread.federation,
        peerStatus: status,
      },
    };
  });
  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function applyDirectoryGitStatusUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: NavigationDirectoryGitStatusUpdatedNotification["params"],
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const directory = snapshot.directoryRows.get(params.directoryKey);
  if (!directory || JSON.stringify(directory.gitStatus ?? null) === JSON.stringify(params.gitStatus)) return snapshot;
  const directoryRows = new Map(snapshot.directoryRows);
  directoryRows.set(params.directoryKey, { ...directory, gitStatus: params.gitStatus ?? undefined });
  return { ...snapshot, directoryRows };
}

function applyThreadGitWorkingStateUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: NavigationThreadGitWorkingStateUpdatedNotification["params"],
  target: FederationTarget | undefined,
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (!federationTargetsEqual(thread.federation?.ref.target, target)
      || (thread.gitWorkingStateFetchedAt ?? 0) > params.fetchedAt
      || resolveThreadWorkingStatePath(thread) !== params.worktreePath) {
      return thread;
    }
    if (
      thread.gitWorkingStateFetchedAt === params.fetchedAt
      && JSON.stringify(thread.gitWorkingState ?? null) ===
        JSON.stringify(params.gitWorkingState)
    ) {
      return thread;
    }

    changed = true;
    if (params.gitWorkingState) {
      return {
        ...thread,
        gitWorkingState: params.gitWorkingState,
        gitWorkingStateFetchedAt: params.fetchedAt,
      };
    }
    const { gitWorkingState: _removed, ...rest } = thread;
    return { ...rest, gitWorkingStateFetchedAt: params.fetchedAt };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateThreadLockInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    lock: ThreadLock | undefined;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      buildThreadIdentityKey(thread.source, thread.id) !== threadKey
      || !federationTargetsEqual(thread.federation?.ref.target, params.federationTarget)
      || threadLocksEqual(thread.lock, params.lock)
    ) {
      return thread;
    }
    changed = true;
    const { lock: _previous, ...rest } = thread;
    return params.lock ? { ...rest, lock: params.lock } : rest;
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateThreadCheckoutHibernationInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  update: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    params: Parameters<typeof applyCheckoutHibernationUpdate>[1];
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }
  const threadKey = buildThreadIdentityKey(update.backend, update.params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      buildThreadIdentityKey(thread.source, thread.id) !== threadKey
      || !federationTargetsEqual(thread.federation?.ref.target, update.federationTarget)
    ) {
      return thread;
    }
    const next = applyCheckoutHibernationUpdate(thread, update.params);
    if (next.checkoutHibernated === thread.checkoutHibernated && next.keepCheckoutAwake === thread.keepCheckoutAwake) {
      return thread;
    }
    changed = true;
    // Rows carry only the marks; the card's checkout is selected detail.
    const { workspaceHibernated: _detail, ...row } = next;
    return { ...row, ...(thread.workspaceHibernated ? { workspaceHibernated: thread.workspaceHibernated } : {}) };
  });
  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

export type PendingThreadReactionMutation = {
  id: number;
  emoji: string;
  present: boolean;
};

type PendingThreadReactionQueue = {
  pending: PendingThreadReactionMutation[];
  tail: Promise<void> | undefined;
};

export function applyThreadReactionToggle(
  reactions: readonly string[],
  emoji: string,
  present: boolean,
): string[] {
  return present
    ? [...reactions.filter((existing) => existing !== emoji), emoji]
    : reactions.filter((existing) => existing !== emoji);
}

export function applyPendingThreadReactions(
  serverReactions: readonly string[],
  pending: readonly Pick<PendingThreadReactionMutation, "emoji" | "present">[],
): string[] {
  let next = [...serverReactions];
  for (const mutation of pending) {
    next = applyThreadReactionToggle(next, mutation.emoji, mutation.present);
  }
  return next;
}

function buildThreadReactionMutationKey(
  backend: AppServerBackendKind,
  threadId: string,
  federationTarget?: FederationTarget,
): string {
  return federationTarget && isRemoteFederationTarget(federationTarget)
    ? federatedThreadIdentityKey({
        backend,
        target: federationTarget,
        threadId,
      })
    : buildThreadIdentityKey(backend, threadId);
}

function updateThreadReactionsInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    reactions: string[];
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (buildThreadIdentityKey(thread.source, thread.id) !== threadKey) {
      return thread;
    }
    if (
      !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    const current = thread.reactions ?? [];
    if (
      current.length === params.reactions.length &&
      current.every((emoji, index) => emoji === params.reactions[index])
    ) {
      return thread;
    }
    changed = true;
    return { ...thread, reactions: params.reactions };
  });

  if (!changed) {
    return snapshot;
  }

  return { ...snapshot, threadRows: indexLoadedThreadRows(threads) };
}

function toggleThreadReactionInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    emoji: string;
    present: boolean;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (buildThreadIdentityKey(thread.source, thread.id) !== threadKey) {
      return thread;
    }
    if (
      !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    const current = thread.reactions ?? [];
    const nextReactions = applyThreadReactionToggle(
      current,
      params.emoji,
      params.present,
    );
    if (
      current.length === nextReactions.length
      && current.every((emoji, index) => emoji === nextReactions[index])
    ) {
      return thread;
    }
    changed = true;
    return { ...thread, reactions: nextReactions };
  });

  if (!changed) {
    return snapshot;
  }

  return { ...snapshot, threadRows: indexLoadedThreadRows(threads) };
}

function updateThreadSubAgentsInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    subAgents: ThreadSubAgentSummary[];
    threadId: string;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }
  const threadKey = buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      buildThreadIdentityKey(thread.source, thread.id) !== threadKey
      || !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    changed = true;
    return { ...thread, subAgents: params.subAgents };
  });
  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateThreadPinInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    pinnedRank?: string;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = params.federationTarget
    && isRemoteFederationTarget(params.federationTarget)
    ? federatedThreadIdentityKey({
        backend: params.backend,
        target: params.federationTarget,
        threadId: params.threadId,
      })
    : buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (threadSummaryIdentityKey(thread) !== threadKey) {
      return thread;
    }
    if (thread.pinnedRank === params.pinnedRank) {
      return thread;
    }
    changed = true;
    return { ...thread, pinnedRank: params.pinnedRank };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateThreadAgentInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    agent?: ThreadAgentMetadata;
    agentChange?: NavigationThreadSummary["agentChange"];
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = params.federationTarget
    && isRemoteFederationTarget(params.federationTarget)
    ? federatedThreadIdentityKey({
        backend: params.backend,
        target: params.federationTarget,
        threadId: params.threadId,
      })
    : buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (threadSummaryIdentityKey(thread) !== threadKey) {
      return thread;
    }
    if (threadAgentsEqual(thread.agent, params.agent)
      && JSON.stringify(thread.agentChange) === JSON.stringify(params.agentChange)) {
      return thread;
    }
    changed = true;
    return { ...thread, agent: params.agent, agentChange: params.agentChange };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateThreadPinsInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    /** Thread identity key -> pin rank. Pin order is global across backends. */
    pinnedRanksByThreadKey: Record<string, string>;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    const pinnedRank =
      params.pinnedRanksByThreadKey[
        threadSummaryIdentityKey(thread)
      ];
    if (!pinnedRank || thread.pinnedRank === pinnedRank) {
      return thread;
    }
    changed = true;
    return { ...thread, pinnedRank };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateThreadParentInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    parentThreadId?: string;
    parentThreadBackend?: AppServerBackendKind;
    parentThreadInstanceId?: string;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend || thread.id !== params.threadId) {
      return thread;
    }
    if (
      !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    if (
      thread.parentThreadId === params.parentThreadId
      && thread.parentThreadBackend === params.parentThreadBackend
      && thread.parentThreadInstanceId === params.parentThreadInstanceId
    ) {
      return thread;
    }
    changed = true;
    return {
      ...thread,
      parentThreadId: params.parentThreadId,
      parentThreadBackend: params.parentThreadId
        ? params.parentThreadBackend ?? params.backend
        : undefined,
      parentThreadInstanceId: params.parentThreadId
        ? params.parentThreadInstanceId
        : undefined,
      pinnedRank: params.parentThreadId ? undefined : thread.pinnedRank,
    };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function ungroupChildThreadsInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    parent: NavigationThreadSummary;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threadByKey = new Map(
    loadedThreadRows(snapshot).map((thread) => [
      threadSummaryIdentityKey(thread),
      thread,
    ]),
  );
  const parentKey = threadSummaryIdentityKey(params.parent);
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (resolveThreadParentKey(thread, threadByKey) !== parentKey) {
      return thread;
    }
    changed = true;
    return {
      ...thread,
      parentThreadId: undefined,
      parentThreadBackend: undefined,
      parentThreadInstanceId: undefined,
    };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}


/** This machine's federation identity, or undefined when it cannot be read. */
async function readLocalFederationInstanceId(
  desktopApi: Pick<DesktopApi, "readFederationHealth"> | undefined,
): Promise<string | undefined> {
  try {
    return (await desktopApi?.readFederationHealth?.())?.health.instanceId;
  } catch {
    return undefined;
  }
}

function updateSubthreadOrderInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    parentThreadId: string;
    threadIds: string[];
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend || thread.id !== params.parentThreadId) {
      return thread;
    }
    if (
      !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    if (JSON.stringify(thread.subthreadOrder ?? []) === JSON.stringify(params.threadIds)) {
      return thread;
    }
    changed = true;
    return { ...thread, subthreadOrder: params.threadIds };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function updateSubthreadsCollapsedInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    parentThreadId: string;
    collapsed: boolean;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend || thread.id !== params.parentThreadId) {
      return thread;
    }
    if (
      !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    if (thread.subthreadsCollapsed === params.collapsed) {
      return thread;
    }
    changed = true;
    return { ...thread, subthreadsCollapsed: params.collapsed };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

/**
 * Directory pin patchers — mirror of `updateThreadPin{,s}InSnapshot`
 * minus the per-backend dimension (plan 2026-05-09-002 Units I + J).
 * Both return the same snapshot reference when nothing changes so
 * React skips the re-render. The IPC + bus paths converge on the
 * same patcher so the optimistic update and the authoritative
 * response collapse into a no-op when they agree.
 */
function updateDirectoryPinInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    directoryKey: string;
    pinnedRank?: string;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const directories = loadedDirectoryRows(snapshot).map((directory) => {
    if (directory.key !== params.directoryKey) {
      return directory;
    }
    if (directory.pinnedRank === params.pinnedRank) {
      return directory;
    }
    changed = true;
    return { ...directory, pinnedRank: params.pinnedRank };
  });

  return changed ? { ...snapshot, directoryRows: indexLoadedDirectoryRows(directories) } : snapshot;
}

function updateDirectoryPinsInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    pinnedRanks: Record<string, string>;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const directories = loadedDirectoryRows(snapshot).map((directory) => {
    const pinnedRank = params.pinnedRanks[directory.key];
    if (!pinnedRank || directory.pinnedRank === pinnedRank) {
      return directory;
    }
    changed = true;
    return { ...directory, pinnedRank };
  });

  return changed ? { ...snapshot, directoryRows: indexLoadedDirectoryRows(directories) } : snapshot;
}

function updateDirectoryThreadsCollapsedInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    directoryKey: string;
    collapsed: boolean;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const directories = loadedDirectoryRows(snapshot).map((directory) => {
    if (directory.key !== params.directoryKey) {
      return directory;
    }
    if (directory.directoryThreadsCollapsed === params.collapsed) {
      return directory;
    }
    changed = true;
    return {
      ...directory,
      directoryThreadsCollapsed: params.collapsed,
    };
  });

  return changed ? { ...snapshot, directoryRows: indexLoadedDirectoryRows(directories) } : snapshot;
}

function updateDirectoryForgeAutomationInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    directoryKey: string;
    /** Null returns the project to the defaults. */
    automation: ProjectForgeAutomation | null;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const directories = loadedDirectoryRows(snapshot).map((directory) => {
    if (directory.key !== params.directoryKey) {
      return directory;
    }
    if (
      JSON.stringify(directory.forgeAutomation ?? null)
      === JSON.stringify(params.automation)
    ) {
      return directory;
    }
    changed = true;
    if (params.automation === null) {
      const { forgeAutomation: _cleared, ...rest } = directory;
      return rest;
    }
    return {
      ...directory,
      forgeAutomation: params.automation,
    };
  });

  return changed ? { ...snapshot, directoryRows: indexLoadedDirectoryRows(directories) } : snapshot;
}

function markThreadsSeenInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: Array<{
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    seenUpdatedAt?: number;
  }>,
): NavigationLoadedRows | undefined {
  if (!snapshot || params.length === 0) {
    return snapshot;
  }

  const seenUpdatedAtByThreadKey = new Map(
    params.map((entry) => [
      entry.federationTarget && isRemoteFederationTarget(entry.federationTarget)
        ? federatedThreadIdentityKey({
            backend: entry.backend,
            target: entry.federationTarget,
            threadId: entry.threadId,
          })
        : buildThreadIdentityKey(entry.backend, entry.threadId),
      entry.seenUpdatedAt,
    ]),
  );
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    const threadKey = threadSummaryIdentityKey(thread);
    if (!seenUpdatedAtByThreadKey.has(threadKey)) {
      return thread;
    }
    const seenUpdatedAt = seenUpdatedAtByThreadKey.get(threadKey);

    if (
      seenUpdatedAt !== undefined &&
      thread.updatedAt !== undefined &&
      thread.updatedAt > seenUpdatedAt
    ) {
      return thread;
    }

    const now = Date.now();
    const woke = isThreadWoken(thread, now);
    if (!thread.inbox.inInbox && !woke && thread.inbox.lastSeenUpdatedAt === seenUpdatedAt) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      inbox: {
        ...thread.inbox,
        inInbox: false,
        reason: undefined,
        lastSeenAt: Math.max(now, thread.snoozedUntil ?? 0),
        lastSeenUpdatedAt: seenUpdatedAt,
      },
    };
  });

  if (!changed) {
    return snapshot;
  }


  return {
    ...snapshot,
    threadRows: indexLoadedThreadRows(threads),
  };
}

function markThreadSeenInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    seenUpdatedAt?: number;
  },
): NavigationLoadedRows | undefined {
  return markThreadsSeenInLoadedRows(snapshot, [params]);
}

function markThreadUnreadInLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    seenUpdatedAt: number;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = params.federationTarget
    && isRemoteFederationTarget(params.federationTarget)
    ? federatedThreadIdentityKey({
        backend: params.backend,
        target: params.federationTarget,
        threadId: params.threadId,
      })
    : buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (threadSummaryIdentityKey(thread) !== threadKey) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      inbox: {
        ...thread.inbox,
        inInbox: true,
        reason: "updated-since-seen" as const,
        lastSeenUpdatedAt: params.seenUpdatedAt,
      },
    };
  });

  if (!changed) {
    return snapshot;
  }


  return {
    ...snapshot,
    threadRows: indexLoadedThreadRows(threads),
  };
}

function removeThreadFromLoadedRows(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const threadKey = params.federationTarget
    && isRemoteFederationTarget(params.federationTarget)
    ? federatedThreadIdentityKey({
        backend: params.backend,
        target: params.federationTarget,
        threadId: params.threadId,
      })
    : buildThreadIdentityKey(params.backend, params.threadId);
  const threads = loadedThreadRows(snapshot).filter(
    (thread) => threadSummaryIdentityKey(thread) !== threadKey
  );
  if (threads.length === loadedThreadRows(snapshot).length) {
    return snapshot;
  }


  return {
    ...snapshot,
    threadRows: indexLoadedThreadRows(threads),
  };
}

function getFallbackSelectionAfterRemoval(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    optimisticThreadKey?: string;
  }
): string | undefined {
  const nextSnapshot = removeThreadFromLoadedRows(snapshot, params);
  return nextSnapshot
    ? getFallbackSelectionKey(nextSnapshot, params.optimisticThreadKey)
    : undefined;
}

function applyThreadNameUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    threadName?: string;
    titleSource: AppServerRenamedTitleSource;
  }
): NavigationLoadedRows | undefined {
  const threadName = params.threadName?.trim();
  if (!snapshot || !threadName) {
    return snapshot;
  }
  const titleSource = params.titleSource;
  const threadKey = params.federationTarget
    ? federatedThreadIdentityKey({
        backend: params.backend,
        target: params.federationTarget,
        threadId: params.threadId,
      })
    : buildThreadIdentityKey(params.backend, params.threadId);
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (threadSummaryIdentityKey(thread) !== threadKey) {
      return thread;
    }

    if (thread.title === threadName && thread.titleSource === titleSource) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      title: threadName,
      titleSource,
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyThreadRewindUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    updatedAt: number;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    const updatedAt = Math.max(thread.updatedAt ?? 0, params.updatedAt);
    if (thread.updatedAt === updatedAt && thread.threadStatus === "idle") {
      return thread;
    }
    changed = true;
    return {
      ...thread,
      threadStatus: "idle" as const,
      updatedAt,
    };
  });

  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function loadedThreadIdentityKeys(backend: AppServerBackendKind, threadId: string, federationTarget?: FederationTarget) {
  // Local rows can have either an ordinary identity or an explicit local target.
  return federationTarget?.scope === "remote"
    ? [federatedThreadIdentityKey({ backend, threadId, target: federationTarget })]
    : [
        buildThreadIdentityKey(backend, threadId),
        federatedThreadIdentityKey({ backend, threadId, target: { scope: "local" } }),
      ];
}

function applyThreadStatusUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    threadStatus: AppServerThreadStatus;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) return snapshot;
  let threadRows: Map<string, NavigationPresentedThread> | undefined;
  for (const key of loadedThreadIdentityKeys(params.backend, params.threadId, params.federationTarget)) {
    const row = snapshot.threadRows.get(key);
    if (!row || row.threadStatus === params.threadStatus) continue;
    threadRows ??= new Map(snapshot.threadRows);
    threadRows.set(key, { ...row, threadStatus: params.threadStatus });
  }
  return threadRows ? { ...snapshot, threadRows } : snapshot;
}

function applyThreadPullRequestsUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    threadId: string;
    prs: PrSummary[];
    federationTarget?: FederationTarget;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend || thread.id !== params.threadId) {
      return thread;
    }

    // A thread's attachment list is owned by the instance the thread
    // lives on, so match the origin too: in a window that shows local
    // threads alongside pinned remote ones, a peer's event must not
    // rewrite a local thread that happens to share the id, and vice
    // versa.
    if (
      !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }

    // An omitted preview has no attachment evidence. Keep an explicit empty
    // list from the owner so references can distinguish a detach from a gap.
    if (thread.prs !== undefined && !thread.prsTruncated && prSummariesEqual(thread.prs, params.prs)) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      prs: params.prs,
      prsTruncated: undefined,
      prCount: undefined,
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyPullRequestStatusUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: { pr: PrSummary; index?: PrChipLocationIndex }
): { snapshot: NavigationLoadedRows | undefined; index: PrChipLocationIndex | undefined } {
  if (!snapshot) {
    return { snapshot, index: undefined };
  }

  const index =
    params.index && (params.index.snapshot === snapshot || samePrChipMembership(params.index.snapshot, snapshot))
      ? params.index
      : buildPrChipLocationIndex(snapshot);
  // Older peers can label the event with a pre-normalized provider key.
  // The PR observation itself identifies the same canonical forge as its row.
  const prKey = buildPullRequestStatusKey(params.pr);
  const locations = index.byPrKey.get(prKey);
  if (!locations?.length) {
    return { snapshot, index };
  }

  let threads: NavigationThreadSummary[] | undefined;
  const updatedThreadIndexes = new Set<number>();
  for (const location of locations) {
    const sourceThreads = threads ?? loadedThreadRows(snapshot);
    const thread = sourceThreads[location.threadIndex];
    const currentPr = thread?.prs?.[location.prIndex];
    if (!thread || !currentPr) {
      continue;
    }
    if (buildPullRequestStatusKey(currentPr) !== prKey) {
      continue;
    }
    const updatedPr = {
      ...params.pr,
      explicitlyAttached: currentPr.explicitlyAttached,
      autoFixOff: currentPr.autoFixOff,
    };
    if (prSummariesEqual([currentPr], [updatedPr])) {
      continue;
    }

    if (!threads) {
      threads = [...loadedThreadRows(snapshot)];
    }
    if (!updatedThreadIndexes.has(location.threadIndex)) {
      threads[location.threadIndex] = {
        ...thread,
        prs: [...(thread.prs ?? [])],
      };
      updatedThreadIndexes.add(location.threadIndex);
    }
    threads[location.threadIndex]!.prs![location.prIndex] = updatedPr;
  }

  if (!threads) {
    return { snapshot, index };
  }

  const nextSnapshot = {
    ...snapshot,
    threadRows: indexLoadedThreadRows(threads),
  };
  return {
    snapshot: nextSnapshot,
    index: {
      snapshot: nextSnapshot,
      byPrKey: index.byPrKey,
    },
  };
}

function samePrChipMembership(left: NavigationLoadedRows, right: NavigationLoadedRows): boolean {
  const previous = loadedThreadRows(left);
  const current = loadedThreadRows(right);
  return previous.length === current.length && previous.every((thread, index) =>
    threadSummaryIdentityKey(thread) === threadSummaryIdentityKey(current[index]!) && thread.prs === current[index]!.prs);
}

function buildPrChipLocationIndex(
  snapshot: NavigationLoadedRows,
): PrChipLocationIndex {
  const byPrKey = new Map<string, PrChipLocation[]>();
  loadedThreadRows(snapshot).forEach((thread, threadIndex) => {
    thread.prs?.forEach((pr, prIndex) => {
      const prKey = buildPullRequestStatusKey(pr);
      const locations = byPrKey.get(prKey) ?? [];
      locations.push({ threadIndex, prIndex });
      byPrKey.set(prKey, locations);
    });
  });

  return {
    snapshot,
    byPrKey,
  };
}

function applyThreadModelSettingsUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    fastMode?: boolean;
    cyberAccessProgram?: CyberAccessProgram;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(thread.federation?.ref.target, params.federationTarget)) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      ...("model" in params ? { model: params.model } : {}),
      ...("reasoningEffort" in params
        ? { reasoningEffort: params.reasoningEffort }
        : {}),
      ...("serviceTier" in params ? { serviceTier: params.serviceTier } : {}),
      ...("fastMode" in params ? { fastMode: params.fastMode } : {}),
      ...("cyberAccessProgram" in params ? { cyberAccessProgram: params.cyberAccessProgram } : {}),
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyThreadPrAutoDispatchUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    enabled: boolean;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    changed = true;
    return { ...thread, prAutoDispatchEnabled: params.enabled };
  });
  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

/** A pendingUpdated event: the repair, and the row's active marker with it. */
function prAutoDispatchPendingFields(pending: NavigationThreadSummary["prAutoDispatchPending"]): Pick<
  NavigationThreadSummary, "prAutoDispatchPending" | "prAutoDispatchActive"
> {
  return { prAutoDispatchPending: pending, prAutoDispatchActive: pending ? true : undefined };
}

function applyThreadPrAutoDispatchPendingUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    pending: NavigationThreadSummary["prAutoDispatchPending"];
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) return snapshot;
  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (
      thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(
        thread.federation?.ref.target,
        params.federationTarget,
      )
    ) {
      return thread;
    }
    changed = true;
    return { ...thread, ...prAutoDispatchPendingFields(params.pending) };
  });
  return changed ? { ...snapshot, threadRows: indexLoadedThreadRows(threads) } : snapshot;
}

function applyThreadAcpRuntimeUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    acpRuntime?: NavigationThreadSummary["acpRuntime"];
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(thread.federation?.ref.target, params.federationTarget)) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      acpRuntime: {
        ...thread.acpRuntime,
        ...params.acpRuntime,
        configValues: {
          ...(thread.acpRuntime?.configValues ?? {}),
          ...(params.acpRuntime?.configValues ?? {}),
        },
      },
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyThreadCodexEnvironmentUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    codexEnvironmentRuntime?: NavigationThreadSummary["codexEnvironmentRuntime"];
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  const { backend, federationTarget, threadId, codexEnvironmentRuntime } = params;
  let threadRows: Map<string, NavigationPresentedThread> | undefined;
  for (const key of loadedThreadIdentityKeys(backend, threadId, federationTarget)) {
    const row = snapshot.threadRows.get(key);
    if (!row || row.codexEnvironmentRuntime === codexEnvironmentRuntime
      || row.source !== backend || row.id !== threadId || !federationTargetsEqual(row.federation?.ref.target, federationTarget)) continue;
    threadRows ??= new Map(snapshot.threadRows);
    threadRows.set(key, { ...row, codexEnvironmentRuntime });
  }
  return threadRows ? { ...snapshot, threadRows } : snapshot;
}

function applyThreadExecutionModeUpdate(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    executionMode: ThreadExecutionMode;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(thread.federation?.ref.target, params.federationTarget)) {
      return thread;
    }

    if (thread.executionMode === params.executionMode) {
      return thread;
    }

    changed = true;
    return {
      ...thread,
      executionMode: params.executionMode,
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyThreadExecutionModeQueued(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
    queuedExecutionMode: ThreadExecutionMode;
    queuedNativeMode?: string;
    queuedAt: number;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(thread.federation?.ref.target, params.federationTarget)) {
      return thread;
    }
    if (
      thread.queuedExecutionMode === params.queuedExecutionMode &&
      thread.queuedNativeMode === params.queuedNativeMode &&
      thread.queuedExecutionModeAt === params.queuedAt
    ) {
      return thread;
    }
    changed = true;
    return {
      ...thread,
      queuedExecutionMode: params.queuedExecutionMode,
      queuedNativeMode: params.queuedNativeMode,
      queuedExecutionModeAt: params.queuedAt,
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyThreadExecutionModeQueueCleared(
  snapshot: NavigationLoadedRows | undefined,
  params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  let changed = false;
  const threads = loadedThreadRows(snapshot).map((thread) => {
    if (thread.source !== params.backend
      || thread.id !== params.threadId
      || !federationTargetsEqual(thread.federation?.ref.target, params.federationTarget)) {
      return thread;
    }
    if (
      thread.queuedExecutionMode === undefined &&
      thread.queuedNativeMode === undefined &&
      thread.queuedExecutionModeAt === undefined
    ) {
      return thread;
    }
    changed = true;
    return {
      ...thread,
      queuedExecutionMode: undefined,
      queuedNativeMode: undefined,
      queuedExecutionModeAt: undefined,
    };
  });

  return changed
    ? {
        ...snapshot,
        threadRows: indexLoadedThreadRows(threads),
      }
    : snapshot;
}

function applyLaunchpadUpdate(
  snapshot: NavigationLoadedRows | undefined,
  launchpad: NavigationLaunchpadDraft,
  defaults: NavigationLaunchpadDefaults | undefined,
  options?: {
    gitStatus?: NavigationDirectoryGitStatus | null;
    gitStatusSourcePath?: string;
    preserveExistingDirectoryAuthority?: boolean;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return {
      threadRows: indexLoadedThreadRows([]),
      
      directoryRows: indexLoadedDirectoryRows(upsertLaunchpadDirectory([], launchpad, options)),
      launchpadDefaults: defaults,
    };
  }

  return {
    ...snapshot,
    directoryRows: indexLoadedDirectoryRows(upsertLaunchpadDirectory(loadedDirectoryRows(snapshot), launchpad, options)),
    launchpadDefaults: defaults,
  };
}

function applyRegisteredLaunchpad(
  rows: NavigationLoadedRows | undefined,
  result: Extract<RegisterDirectoryFromDiskResponse, { ok: true }>,
): NavigationLoadedRows | undefined {
  // Older owners can omit Git status. A successful registration still
  // confirms the path exists, before any navigation refresh can arrive.
  const previous = rows?.directoryRows.get(result.launchpad.directoryKey)?.gitStatus;
  const gitStatus = result.gitStatus === undefined && !previous?.directoryMissing ? previous : result.gitStatus;
  return applyLaunchpadUpdate(rows, result.launchpad, result.defaults, { gitStatus: gitStatus ?? null });
}

function applyLaunchpadUpdateIfMissing(
  snapshot: NavigationLoadedRows | undefined,
  launchpad: NavigationLaunchpadDraft,
  defaults: NavigationLaunchpadDefaults,
  options?: {
    preserveExistingDirectoryAuthority?: boolean;
  },
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return applyLaunchpadUpdate(snapshot, launchpad, defaults, options);
  }

  if (snapshot.directoryRows.get(launchpad.directoryKey)?.launchpad) {
    return snapshot;
  }

  return applyLaunchpadUpdate(snapshot, launchpad, defaults, options);
}

function mergeLaunchpadUpdateResponse(
  current: NavigationLaunchpadDraft | undefined,
  next: NavigationLaunchpadDraft,
  patch: Parameters<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>[0]["patch"],
  options?: {
    preserveOwnerCodexEnvironmentMetadata?: boolean;
  },
): NavigationLaunchpadDraft {
  if (!current || current.directoryKey !== next.directoryKey) {
    return next;
  }

  const merged: NavigationLaunchpadDraft = { ...next };
  merged.pendingModelPreference = current.pendingModelPreference;
  const backendChanged = "backend" in patch;
  const environmentChanged = "codexEnvironmentId" in patch;
  const preserveSetting = <Key extends keyof NavigationLaunchpadDraft>(
    key: Key,
  ): void => {
    const serverResolvesReasoningForModel =
      key === "reasoningEffort" && "model" in patch;
    if (
      !backendChanged
      && !(key in patch)
      && !serverResolvesReasoningForModel
    ) {
      merged[key] = current[key] as NavigationLaunchpadDraft[Key];
    }
  };
  const preserveEnvironment = <Key extends keyof NavigationLaunchpadDraft>(
    key: Key,
  ): void => {
    if (!environmentChanged && !(key in patch)) {
      merged[key] = current[key] as NavigationLaunchpadDraft[Key];
    }
  };

  preserveSetting("executionMode");
  preserveSetting("model");
  preserveSetting("reasoningEffort");
  preserveSetting("serviceTier");
  preserveSetting("fastMode");
  preserveSetting("cyberAccessProgram");
  preserveSetting("workMode");
  preserveSetting("branchName");
  preserveSetting("federationTarget");
  preserveSetting("parentThreadId");
  preserveSetting("parentThreadBackend");
  preserveSetting("parentThreadInstanceId");
  preserveSetting("parentThreadTitle");
  preserveEnvironment("codexEnvironmentId");
  preserveEnvironment("codexEnvironmentExecutionTarget");
  preserveEnvironment("codexEnvironmentActionId");
  preserveEnvironment("codexEnvironmentOptions");

  if (options?.preserveOwnerCodexEnvironmentMetadata) {
    // Remote launchpad drafts are persisted on the viewer, but environment
    // discovery belongs to the owner. The viewer-side update response may
    // legitimately contain an empty environment list because the owner's
    // absolute project path does not exist on this machine. Keep the
    // owner-sourced metadata already held by the renderer while accepting the
    // viewer's persisted settings response for every other field.
    merged.codexEnvironmentId = current.codexEnvironmentId;
    merged.codexEnvironmentExecutionTarget =
      current.codexEnvironmentExecutionTarget;
    merged.codexEnvironmentActionId = current.codexEnvironmentActionId;
    merged.codexEnvironmentOptions = current.codexEnvironmentOptions;
  }

  return merged;
}

function applyLaunchpadReset(
  snapshot: NavigationLoadedRows | undefined,
  directoryKey: string,
  defaults: NavigationLaunchpadDefaults | undefined
): NavigationLoadedRows | undefined {
  if (!snapshot) {
    return snapshot;
  }

  return {
    ...snapshot,
    directoryRows: indexLoadedDirectoryRows(loadedDirectoryRows(snapshot).map((directory) =>
      directory.key === directoryKey ? { ...directory, launchpad: undefined } : directory
    )),
    launchpadDefaults: defaults,
  };
}

function projectOptimisticThreadIntoDirectories(
  directories: NavigationDirectorySummary[],
  optimisticThread?: NavigationThreadSummary,
): NavigationDirectorySummary[] {
  if (!optimisticThread) return directories;
  const nextDirectories = [...directories];
  for (const linkedDirectory of optimisticThread.linkedDirectories) {
    const descriptor = classifyDirectory(linkedDirectory);
    if (nextDirectories.some((directory) => directoryIncludesCheckout(directory, descriptor.key))) continue;
    // A newly accepted thread can reveal a project before its descriptor arrives.
    // Its population remains unknown until the owner query returns.
    nextDirectories.push({
      key: descriptor.key,
      kind: descriptor.kind,
      label: descriptor.label,
      path: descriptor.path,
    });
  }
  return nextDirectories.length === directories.length ? directories : sortNavigationDirectories(nextDirectories);
}

function getFallbackSelectionKey(
  response: NavigationLoadedRows,
  optimisticThreadKey?: string
): string | undefined {
  if (optimisticThreadKey) {
    return optimisticThreadKey;
  }

  if (loadedThreadRows(response)[0]) {
    return threadSummaryIdentityKey(loadedThreadRows(response)[0]);
  }

  const firstLaunchpadDirectory = loadedDirectoryRows(response).find((directory) => directory.launchpadPresent || directory.launchpad);
  return firstLaunchpadDirectory
    ? buildLaunchpadSelectionKey(firstLaunchpadDirectory.key)
    : undefined;
}

function buildOptimisticThreadFromLaunchpad(params: {
  directory?: NavigationDirectorySummary;
  launchpad: NavigationLaunchpadDraft;
  backend: AppServerBackendKind;
  threadId: string;
  executionMode: ThreadExecutionMode;
  workMode: NavigationLaunchpadDraft["workMode"];
  codexEnvironmentRuntime?: NavigationThreadSummary["codexEnvironmentRuntime"];
  codexSkillProfile?: NavigationThreadSummary["codexSkillProfile"];
  optimisticUserMessage?: NavigationThreadSummary["optimisticUserMessage"];
  optimisticActiveTurn?: NavigationThreadSummary["optimisticActiveTurn"];
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  parentThreadInstanceId?: string;
  pinnedRank?: string;
  scheduledStart?: NavigationThreadSummary["scheduledStart"];
  federation?: NavigationThreadSummary["federation"];
}): NavigationThreadSummary {
  const titlePrompt =
    params.optimisticUserMessage?.text?.trim() || params.launchpad.prompt.trim();
  const derivedTitle = shortenDerivedThreadTitle(titlePrompt);
  const agentName = params.launchpad.agent?.name.trim();
  const agentInstructions = params.launchpad.agent?.instructions?.trim();
  const agentInstructionLineCount = agentInstructions
    ? agentInstructions.split(/\r?\n/).length
    : 0;

  return {
    id: params.threadId,
    title: agentName || derivedTitle || "Untitled thread",
    titleSource: agentName ? "explicit" : derivedTitle ? "derived" : "fallback",
    summary: titlePrompt || undefined,
    projectKey: params.launchpad.directoryPath,
    source: params.backend,
    executionMode: params.executionMode,
    model: params.launchpad.model,
    reasoningEffort: params.launchpad.reasoningEffort,
    serviceTier: params.launchpad.serviceTier,
    fastMode: params.launchpad.fastMode,
    cyberAccessProgram: params.launchpad.cyberAccessProgram,
    tokenMiserEnabled: params.launchpad.tokenMiserEnabled,
    ...(params.codexSkillProfile ? { codexSkillProfile: params.codexSkillProfile } : {}),
    ...(params.launchpad.agent
      ? {
          agent: {
            name: params.launchpad.agent.name,
            ...(agentInstructions ? { instructions: agentInstructions } : {}),
            instructionLineCount: agentInstructionLineCount,
            instructionsTooLong:
              agentInstructionLineCount > AGENT_PERSONA_INSTRUCTIONS_LINE_GUIDANCE,
            updatedAt: Date.now(),
          },
        }
      : {}),
    parentThreadId: params.parentThreadId,
    parentThreadBackend: params.parentThreadBackend,
    parentThreadInstanceId: params.parentThreadInstanceId,
    pinnedRank: params.pinnedRank,
    federation: params.federation,
    acpRuntime: params.launchpad.acpRuntime,
    codexEnvironmentRuntime: params.codexEnvironmentRuntime,
    optimisticUserMessage: params.optimisticUserMessage,
    optimisticActiveTurn: params.optimisticActiveTurn,
    scheduledStart: params.scheduledStart,
    linkedDirectories:
      params.launchpad.directoryPath && params.launchpad.directoryKind !== "workspace"
        ? [
            {
              id: `launchpad:${params.launchpad.directoryKey}`,
              label: params.launchpad.directoryLabel,
              path: params.launchpad.directoryPath,
              kind: params.workMode === "worktree" ? "worktree" : "local",
            },
          ]
        : [],
    gitBranch:
      params.workMode === "worktree"
        ? "HEAD"
        : params.directory?.gitStatus?.currentBranch ?? params.launchpad.branchName,
    observedGitBranch: params.workMode === "worktree" ? "HEAD" : undefined,
    updatedAt: Date.now(),
    inbox: {
      inInbox: true,
      reason: "new-thread",
    },
  };
}

function mergeHydratedThreadWithOptimisticTitle(
  thread: NavigationThreadSummary,
  optimisticThread: NavigationThreadSummary,
): NavigationThreadSummary {
  if (optimisticThread.titleSource === "fallback") {
    return thread;
  }

  if (!hasPlaceholderThreadTitle(thread)) {
    return thread;
  }

  return {
    ...thread,
    summary: thread.summary ?? optimisticThread.summary,
    title: optimisticThread.title,
    titleSource: optimisticThread.titleSource,
  };
}

function mergeHydratedThreadWithOptimisticState(
  thread: NavigationThreadSummary,
  optimistic: NavigationThreadSummary,
): NavigationThreadSummary {
  return { ...mergeHydratedThreadWithOptimisticTitle(thread, optimistic),
    codexEnvironmentRuntime: thread.codexEnvironmentRuntime ?? optimistic.codexEnvironmentRuntime,
    optimisticActiveTurn: thread.optimisticActiveTurn ?? optimistic.optimisticActiveTurn,
    optimisticUserMessage: thread.optimisticUserMessage ?? optimistic.optimisticUserMessage,
    // An admitted owner row with no rank is authoritatively unpinned.
    pinnedRank: thread.pinnedRank,
    // Absence on an owner row means the scheduled start has cleared.
    scheduledStart: thread.scheduledStart,
  };
}

function buildOptimisticUserMessage(
  input: AppServerTurnInputItem[] | undefined,
  submittedAt: number,
): NavigationThreadSummary["optimisticUserMessage"] {
  if (!input?.length) {
    return undefined;
  }

  const text = input
    .filter((item): item is Extract<AppServerTurnInputItem, { type: "text" }> =>
      item.type === "text" && typeof item.text === "string"
    )
    .map((item) => item.text.trim())
    .filter(Boolean)
    .join("\n\n");
  const imageParts: AppServerThreadImagePart[] = input
    .filter((item): item is Extract<AppServerTurnInputItem, { type: "image" }> =>
      item.type === "image" && typeof item.url === "string"
    )
    .map((item) => ({
      type: "image",
      url: item.url,
    }));

  if (!text && imageParts.length === 0) {
    return undefined;
  }

  return {
    text,
    ...(imageParts.length > 0 ? { imageParts } : {}),
    createdAt: submittedAt,
  };
}

type PendingEnvironmentFailure = Pick<
  NavigationThreadSummary,
  "codexEnvironmentRuntime" | "optimisticUserMessage"
>;

function restorePendingEnvironmentFailure(
  thread: NavigationThreadSummary,
  pending: PendingEnvironmentFailure | undefined,
): NavigationThreadSummary {
  if (!pending || thread.codexEnvironmentRuntime?.setupFailureAcknowledgedAt !== undefined) {
    return thread;
  }
  return {
    ...thread,
    codexEnvironmentRuntime: thread.codexEnvironmentRuntime ?? pending.codexEnvironmentRuntime,
    optimisticUserMessage: thread.optimisticUserMessage ?? pending.optimisticUserMessage,
  };
}

function buildPendingForkEnvironmentSetup(params: {
  directoryLabel: string;
  directoryPath?: string | undefined;
  mode: ThreadWorkspaceMode;
  parent: NavigationThreadSummary;
  runtime?: CodexThreadEnvironmentRuntime | undefined;
}): PendingForkEnvironmentSetup | undefined {
  const { mode, runtime } = params;
  if (
    mode !== "new-worktree" ||
    runtime?.executionTarget !== "local" ||
    !runtime.environmentId ||
    !runtime.setupCommand
  ) {
    return undefined;
  }

  return {
    backend: params.parent.source,
    command: runtime.setupCommand,
    directoryKey: `fork:${params.parent.source}:${params.parent.id}:${mode}`,
    directoryLabel: params.directoryLabel,
    environmentId: runtime.environmentId,
    environmentName: runtime.environmentName ?? runtime.environmentId,
    ...(params.directoryPath ? { cwd: params.directoryPath } : {}),
  };
}

function reviewDisplayTextFromTarget(
  target: AppServerReviewTarget | undefined
): string | undefined {
  if (!target) {
    return undefined;
  }

  switch (target.type) {
    case "uncommittedChanges":
      return "Review current changes";
    case "baseBranch":
      return `Review changes against ${target.branch}`;
    case "commit":
      return `Review commit ${target.sha}`;
    case "custom":
      return "Review custom instructions";
  }
}

export type PendingLaunchpadCreation = {
  operationId: string;
  submittedAt: number;
  target?: FederationTarget;
  startup?: LaunchpadCreationStatus;
  /** This machine's clock minus the owner's, measured when `startup` arrived. */
  ownerClockOffsetMs?: number;
  cancelling?: boolean;
  cancelError?: string;
  connectionLost?: boolean;
  onCancel?: () => void;
  federatedSession?: FederatedLaunchpadSession;
  setupProgress?: LaunchpadEnvironmentSetupProgress;
  /** An owner-reported start's steps. A launchpad's own are in `startup`. */
  stages?: ThreadStartupStage[];
  selectionKey: string;
  directoryKey: string;
  directoryLabel: string;
  /** The submitted draft, which the starting view renders from. */
  launchpad: NavigationLaunchpadDraft;
  /** Follow-ups belong to this start even when it retains the peer's launchpad selection. */
  composerScopeKey?: string;
  /** Matches this creation's setup progress events. */
  setupProgressKey: string;
  /**
   * The row a sub-thread launchpad's thread nests under, and the card it lands
   * directly below. Keys as `threadSummaryIdentityKey` spells them.
   */
  parentThreadKey?: string;
  sourceThreadKey?: string;
  /**
   * The created thread, once the owner answers. Its row takes over this
   * creation's slot as soon as it renders there.
   */
  threadKey?: string;
  /** Startup finished, and the row is holding its place until a collection admits it. */
  awaitingCollection?: boolean;
  /**
   * When this window's launch finished, on its monotonic clock. The row
   * holds its place at most `LANDED_START_COLLECTION_GRACE_MS` after it.
   */
  landedAt?: number;
  /** Status-only until an owner start has a view or an openable thread. */
  selectable?: boolean;
  title: string;
  input: AppServerTurnInputItem[];
};

/**
 * A sub-thread launchpad still being written, drawn as a draft row in the
 * slot its thread will take. It carries the same placement keys as a
 * `PendingLaunchpadCreation`, so a list files both the same way and the
 * starting row that replaces it on send lands where the draft was.
 *
 * Built from this window's own launchpads: draft text never federates, so a
 * peer sees nothing until the thread starts.
 */
export type SubthreadLaunchpadDraft = {
  kind: "subthread-draft";
  /** The launchpad's selection key: the row is selected while it is. */
  selectionKey: string;
  directoryKey: string;
  directoryLabel: string;
  launchpad: NavigationLaunchpadDraft;
  /** Keys as `threadSummaryIdentityKey` spells them. */
  parentThreadKey: string;
  sourceThreadKey?: string;
  parentThreadTitle: string;
  /** A draft has no thread yet. Typed so lists can treat both alike. */
  threadKey?: undefined;
};

/**
 * A thread the launchpad names, keyed as its row is. A row on a peer carries
 * that peer's ref, including every row of a peer's window, where the launchpad
 * leaves the instance implicit in the window's own target.
 */
function buildLaunchpadRelativeThreadKey(
  backend: AppServerBackendKind,
  threadId: string | undefined,
  instanceId: FederationInstanceId | undefined,
  launchpadTarget: FederationTarget | undefined,
  localInstanceId?: FederationInstanceId,
): string | undefined {
  if (!threadId) return undefined;
  // A peer's child of a thread on this machine names this machine as the
  // parent's owner, and this machine keys its own threads locally.
  if (instanceId && instanceId === localInstanceId) {
    return buildThreadIdentityKey(backend, threadId);
  }
  const target: FederationTarget | undefined = instanceId
    ? { scope: "remote", instanceId }
    : launchpadTarget && isRemoteFederationTarget(launchpadTarget) ? launchpadTarget : undefined;
  return target
    ? federatedThreadIdentityKey({ backend, target, threadId })
    : buildThreadIdentityKey(backend, threadId);
}

function scheduleNavigationRefreshTask(callback: () => void): () => void {
  const timer = setTimeout(callback, 0);
  return () => clearTimeout(timer);
}

type UseThreadNavigationOptions = {
  enabled?: boolean;
  /** Confirm the complete identity snapshot before any group archive mutation. */
  confirmArchiveGroup?: (members: readonly NavigationArchiveMember[]) => Promise<boolean>;
  /** Event-triggered reads use a timer task by default; tests inject a task queue. */
  scheduleNavigationRefresh?: (callback: () => void) => () => void;
  providerModelDefaults?: Record<string, DesktopProviderModelDefaults>;
  /**
   * This machine's federation instance id. A sub-thread started on a peer
   * names its local parent by it, and a parent link back to this machine
   * resolves to the local thread rather than a federated one.
   */
  localFederationInstanceId?: FederationInstanceId;
  composerDraftStore?: ComposerDraftStore;
  attentionPromoteOnTurnEnd?: boolean;
  /**
   * `general.pinned_threads_on_top` from the settings snapshot. Undefined
   * until the snapshot loads; the window's bootstrap hint answers until then.
   */
  pinnedThreadsOnTop?: boolean;
  progressiveInitialRefresh?: boolean;
  threadViewVisible?: boolean;
  /**
   * Publishes create / rename / archive / discard failures to the app's
   * notice stack. A `message` of `undefined` means the slot cleared — the
   * next attempt started, or it succeeded — and the notice should come down.
   *
   * These actions used to render into a shared static slot at the top of the
   * sidebar, which had no dismiss, no timeout, a fixed priority order that
   * let one stale error mask the other four, and a permanent layout cost.
   */
  onThreadActionError?: (event: ThreadActionErrorEvent) => void;
};

export function useThreadNavigation(
  desktopApi?: DesktopApi,
  options: UseThreadNavigationOptions = {}
): {
  /** The lens the sidebar shows: the saved lens, or Directories while `threadLensesEmpty`. */
  browseMode: BrowseMode;
  /** Whether Updated and Created gather their pins into a Pinned group. */
  pinnedThreadsOnTop: boolean;
  /** Whether the Pinned group is closed; persisted per profile, shared by both lenses. */
  pinnedGroupCollapsed: boolean;
  setPinnedGroupCollapsed: (collapsed: boolean) => void;
  /** The owner index has settled on zero threads, so every thread lens would be empty. */
  threadLensesEmpty: boolean;
  /** Total threads reported by the owner index once loaded. */
  totalThreadCount?: number;
  directoryDisclosure: NavigationDirectoryDisclosure;
  /** Identity key of the card to highlight as the open composer's source. */
  composerSourceThreadKey?: string;
  createThread: (
    backend?: AppServerBackendKind,
    executionMode?: ThreadExecutionMode,
    options?: { forceWorkspace?: boolean }
  ) => Promise<void>;
  readThreadWorktreeAvailability: (thread: NavigationThreadSummary) => Promise<ThreadWorktreeAvailability>;
  createSubthread: (
    parent: NavigationThreadSummary,
    mode?: ThreadWorkspaceMode,
    machine?: SubthreadMachine,
  ) => Promise<boolean>;
  /** Returns true when cancellation restores a sub-thread source selection. */
  discardLaunchpad: (directoryKey: string) => boolean;
  forkThread: (
    parent: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
    target?: ThreadForkTurnTarget,
  ) => Promise<boolean>;
  creatingThread?: CreatingThreadState;
  directories: NavigationDirectorySummary[];
  error?: string;
  /** Instance that owns the active navigation snapshot. */
  federationTarget?: FederationTarget;
  inboxThreads: NavigationThreadSummary[];
  recentThreads: NavigationThreadSummary[];
  launchpadError?: string;
  clearLaunchpadError: () => void;
  pendingLaunchpadCreations: PendingLaunchpadCreation[];
  /** Launchpad rows waiting on setup or on a collection to publish their threads. */
  sidebarLaunchpadCreations: PendingLaunchpadCreation[];
  /** This owner's in-flight starts, shown as sidebar rows. */
  pendingThreadStartRows: PendingLaunchpadCreation[];
  selectedPendingThreadStartFailure?: CodexEnvironmentStartupFailure;
  dismissPendingThreadStartFailure: () => void;
  /** The thread a pending start's row opens; see `pendingThreadStartOpenTarget`. */
  pendingThreadStartTarget: (selectionKey: string) => { backend: AppServerBackendKind; threadId: string } | undefined;
  /** Sub-thread launchpads being written in this window, in no set order. */
  subthreadLaunchpadDrafts: SubthreadLaunchpadDraft[];
  /** Drop a sub-thread launchpad's parent link and keep its draft. */
  detachSubthreadLaunchpad: (directoryKey: string) => void;
  /** Open a sub-thread launchpad's parent. The launchpad and its row stay. */
  selectSubthreadLaunchpadParent: (directoryKey: string) => void;
  selectPendingLaunchpad: (selectionKey: string) => void;
  /** Explicit archives, independent of the bounded navigation page population. */
  archivedThreadKeys: ReadonlySet<string>;
  archiveThreadNotice?: ArchiveThreadNotice;
  dismissArchiveThreadNotice: () => void;
  archiveCleanupProgressNotice?: AppNoticeToastNotice;
  /** The owner's cleanup queue as the progress notice draws it: counts, and
   * each running job in the row it keeps. A bulk archive's own view draws it
   * in place of that notice. */
  archiveCleanupProgress?: { progress: ArchiveCleanupProgress; slots: ArchiveCleanupSlots };
  /** The threads the visible Undo card announces as archived. A lone cleanup
   * of one of them shows no progress card while that card names it. */
  setArchiveUndoShownKeys: (keys: readonly string[]) => void;
  archiveCleanupSummaryNotice?: AppNoticeToastNotice;
  dismissArchiveCleanupSummaryNotice: () => void;
  dismissArchiveCleanupProgressNotice: () => void;
  worktreeArchiveError?: string;
  loading: boolean;
  loaded: boolean;
  providerRefresh?: { state: "checking" | "degraded" | "ready"; failedProviders?: number };
  refreshing: boolean;
  refresh: (caller?: NavigationRefreshCaller, pinPublication?: RemoteThreadPinPublication) => Promise<void>;
  refreshThreadMetadata: (thread: NavigationThreadSummary) => Promise<void>;
  materializeDirectoryLaunchpad: (
    directoryKey: string,
    input?: AppServerTurnInputItem[],
    collaborationMode?: AppServerCollaborationModeRequest,
    reviewTarget?: AppServerReviewTarget,
    parentThreadId?: string,
    extraDirectoryPaths?: string[],
    scheduledFor?: number,
    onMaterialized?: (
      thread: NavigationThreadSummary,
      composerScopeKey: string,
    ) => void,
  ) => Promise<void>;
  /** Directory the New Thread button resolves to by default, or undefined for the directory-less workspace. */
  newThreadDirectoryLabel?: string;
  /** Directories available to the project picker for the active launchpad. */
  launchpadDirectories: NavigationDirectorySummary[];
  openDirectoryLaunchpad: (
    directory: NavigationDirectorySummary,
    preferredBackend?: AppServerBackendKind
  ) => Promise<boolean>;
  /** Open a project launchpad addressed to a remote federation instance. */
  openFederatedDirectoryLaunchpad: (
    target: FederationRemoteTarget,
    directory: NavigationDirectorySummary,
  ) => Promise<void>;
  /** Switch the composer to the directory-less ("workspace") launchpad. */
  openWorkspaceLaunchpad: (
    preferredBackend?: AppServerBackendKind
  ) => Promise<void>;
  /** Open a directory-free launchpad and populate its picker from a peer. */
  openFederatedWorkspaceLaunchpad: (
    target: FederationRemoteTarget,
  ) => Promise<void>;
  /**
   * Open the peer's counterpart of a local directory row: its Workspaces
   * launchpad for the Workspaces row, else its project of the same name. A
   * peer without that project reports it instead of opening Workspaces.
   */
  openFederatedProjectLaunchpad: (
    target: FederationRemoteTarget,
    localDirectory: ProjectIdentity,
    targetLabel?: string,
  ) => Promise<void>;
  openRegisteredFederatedProject: (target: FederationRemoteTarget, project: import("@pwragent/shared/contracts/remote-projects").RegisteredRemoteProject) => Promise<void>;
  /**
   * The branch a sub-thread's new worktree would start from on `instanceId`
   * (undefined is this machine); undefined when it has no such project.
   */
  readSubthreadWorktreeBase: (
    instanceId: string | undefined,
    project: ProjectIdentity,
    parentBranch: string | undefined,
  ) => Promise<SubthreadWorktreeBase | undefined>;
  /** Whether the peer has the counterpart `openFederatedProjectLaunchpad` opens. */
  federatedTargetHasProject: (
    target: FederationRemoteTarget,
    localDirectory: ProjectIdentity,
  ) => Promise<boolean>;
  /** The peer's own directory row for a local project, or undefined. */
  findFederatedCounterpartDirectory: (
    target: FederationRemoteTarget,
    localDirectory: ProjectIdentity,
  ) => Promise<NavigationDirectorySummary | undefined>;
  /** Back/Forward into a peer launchpad recorded by directory key. */
  restoreFederatedLaunchpad: (
    target: FederationRemoteTarget,
    directoryKey: string,
    options?: { offline?: boolean; targetLabel?: string },
  ) => Promise<void>;
  /** The peer the selected launchpad session is addressed to, if any. */
  selectedFederatedLaunchpadTarget?: FederationRemoteTarget;
  /** The same project's launchpad on another machine, for the machine chip. */
  planLaunchpadMachineRetarget: (
    project: ProjectIdentity,
    instanceId: string | undefined,
    targetLabel?: string,
  ) => Promise<{ directoryKey: string; open: () => Promise<void> } | undefined>;
  /** Project-directory picker (issue #223): OS dialog → validate → seed launchpad → focus it. */
  pickAndRegisterDirectory: (
    preferredBackend?: AppServerBackendKind,
  ) => Promise<string | undefined>;
  /** Register a project, select its new-thread composer, and reveal the Directories lens. */
  addProjectDirectory: () => Promise<string | undefined>;
  /** Existing-thread picker: OS dialog -> validate -> attach as an extra linked directory. */
  pickAndAttachDirectoryToSelectedThread: () => Promise<void>;
  /**
   * No-navigation variant of `pickAndRegisterDirectory` for the composer's
   * reference pickers ("@ → Add directory…", the "+" menu): OS dialog →
   * validate/register → fold the new launchpad into the snapshot so the
   * tracked set knows it, then resolve with the picked directory's
   * label/path for the caller to mint a chip. Never changes the selected
   * item. Resolves undefined on cancel or failure (failures also surface
   * via `pickDirectoryError`).
   */
  pickDirectoryForReference: () => Promise<
    { label: string; path: string } | undefined
  >;
  /**
   * Attach known directory paths (composer `@`-references) to a specific
   * thread. The target is explicit — the composer resolves it from the
   * turn it just sent — so a selection change while the turn request was
   * in flight (or a queued turn firing later) cannot link the directories
   * to the wrong thread. Per-path failures are non-fatal — the turn
   * already carries the path as text, so a failed link only loses the
   * sidebar association.
   */
  attachDirectoryPathsToThread: (
    target: {
      backend: AppServerBackendKind;
      federationTarget?: FederationTarget;
      threadId: string;
    },
    paths: string[],
  ) => Promise<void>;
  pickDirectoryError?: string;
  pickingDirectory: boolean;
  clearPickDirectoryError: () => void;
  resetDirectoryLaunchpad: (directoryKey: string) => Promise<void>;
  removeDirectory: (directoryKey: string) => Promise<void>;
  markDirectoriesSeen: (directoryKeys: string[]) => Promise<void>;
  archiveDirectories: (directoryKeys: string[]) => Promise<void>;
  /** Select an existing launchpad without creating or resetting its draft. */
  selectDirectoryLaunchpad: (directoryKey: string) => void;
  selectedDirectory?: NavigationDirectorySummary;
  /** The owner's read of each of the selected thread's folders. */
  selectedWorkspaceDirectories?: NavigationSelectedDetailResponse["workspaceDirectories"];
  selectedItemKey?: string;
  selectedLaunchpad?: NavigationLaunchpadDraft;
  selectedThread?: NavigationThreadSummary;
  selectedThreadConfigurationReady: boolean;
  composerConfigurationPreview?: ComposerConfigurationPreview;
  /** The current selection has an authorized owner configuration. */
  selectedThreadDetailReady: boolean;
  selectedWorkspaceHandoffPending: boolean;
  selectedThreadConfigurationError?: string;
  /** The owner reports the selected thread archived: history only, no composer. */
  selectedThreadArchived: boolean;
  refreshSelectedThreadConfiguration: () => Promise<void>;
  selectedThreadKey?: string;
  setThreadExecutionMode: (
    thread: NavigationThreadSummary,
    executionMode: ThreadExecutionMode,
    acpMode?: {
      source: "configOption" | "mode";
      optionId: string;
      value: string;
    },
  ) => Promise<void>;
  setThreadExecutionModeError?: string;
  clearSetThreadExecutionModeError: () => void;
  cancelThreadExecutionModeQueue: (
    thread: NavigationThreadSummary
  ) => Promise<void>;
  setAcpSessionRuntimeOption: (
    thread: NavigationThreadSummary,
    params: {
      source: "configOption" | "mode";
      optionId: string;
      value: string;
    }
  ) => Promise<void>;
  setThreadModelSettings: (
    thread: NavigationThreadSummary,
    patch: Partial<
      Pick<
      NavigationThreadSummary,
      "model" | "reasoningEffort" | "serviceTier" | "fastMode" | "cyberAccessProgram"
      >
    >
  ) => Promise<void>;
  /** With `prKey`, switches Auto-fix for that one PR and leaves the thread's. */
  setThreadPrAutoDispatch: (
    thread: NavigationThreadSummary,
    enabled: boolean,
    prKey?: string,
  ) => Promise<void>;
  cancelThreadPrAutoDispatch: (
    thread: NavigationThreadSummary,
    fingerprint: string,
  ) => Promise<void>;
  sendThreadPrAutoDispatchNow: (
    thread: NavigationThreadSummary,
    fingerprint: string,
  ) => Promise<void>;
  setThreadModelSettingsError?: string;
  clearSetThreadModelSettingsError: () => void;
  updatingThreadExecutionMode?: ThreadExecutionMode;
  updateDirectoryLaunchpad: (
    directoryKey: string,
    patch: Parameters<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>[0]["patch"],
    options?: { stickySettingsChanged?: boolean; explicitModelSelection?: boolean; owner?: FederationTarget }
  ) => Promise<void>;
  setBrowseMode: (browseMode: BrowseMode) => void;
  /** The kind of member Attention is narrowed to; undefined lists the whole queue. */
  attentionScope?: NavigationAttentionScope;
  /** Opens Attention narrowed to `scope`, or the whole queue when undefined. */
  setAttentionScope: (scope: NavigationAttentionScope | undefined) => void;
  /** The shown lens's emoji selection, from its card; undefined on Directories. */
  reactionFilter?: NavigationReactionFilter;
  /** Opens `lens` narrowed by `filter`, or clears the selection when undefined. */
  setReactionFilter: (lens: ReactionFilterLens, filter: NavigationReactionFilter | undefined) => void;
  /** The Directories lens's thread filter, while Directories is shown. */
  directoryFilter?: NavigationThreadFilter;
  /** Opens Directories filtered by `filter`, or shows every project when undefined. */
  setDirectoryFilter: (filter: NavigationThreadFilter | undefined) => void;
  selectThread: (thread: NavigationThreadSummary) => void;
  markThreadsSeen: (threads: NavigationThreadSummary[]) => Promise<void>;
  markThreadUnread: (thread: NavigationThreadSummary) => Promise<void>;
  showThread: (params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: string;
  }) => Promise<void>;
  archiveThread: (
    thread: NavigationThreadSummary,
    options?: ArchiveThreadOptions,
  ) => Promise<ArchivedThreadRef[]>;
  archiveThreads: (
    threads: NavigationThreadSummary[],
    options?: ArchiveThreadOptions,
  ) => Promise<ArchivedThreadRef[]>;
  restoreArchivedThreads: (
    threads: readonly ArchivedThreadRef[],
    reopenKey?: string,
    /** Report failures to the calling surface when it owns retry. */
    options?: { rethrow?: boolean; onFailure?: (thread: ArchivedThreadRef, error: unknown) => void },
  ) => Promise<RestoreThreadResponse[]>;
  archiveWorktree: (
    thread: NavigationThreadSummary,
    directory: LinkedDirectorySummary
  ) => Promise<void>;
  restoreWorktree: (
    thread: NavigationThreadSummary,
    snapshotRef: string,
    worktreePath: string
  ) => Promise<void>;
  handoffThreadWorkspace: (
    thread: NavigationThreadSummary,
    request: Omit<HandoffThreadWorkspaceRequest, "backend" | "threadId">
  ) => Promise<void>;
  recreateThreadWorktree: (
    thread: NavigationThreadSummary,
    request: Pick<RecreateThreadWorktreeRequest, "worktreePath" | "skipCheckpoint" | "detached">
  ) => Promise<RecreateThreadWorktreeResponse>;
  moveThreadToMainCheckout: (
    thread: NavigationThreadSummary,
    worktreePath: string,
    options?: { approvedLockReason?: string },
  ) => Promise<MoveThreadToMainCheckoutResponse>;
  renameThread: (thread: NavigationThreadSummary, name: string) => Promise<void>;
  setThreadReaction: (
    thread: NavigationThreadSummary,
    emoji: string,
    present: boolean,
  ) => Promise<void>;
  /**
   * Locks (or re-notes) the thread when `locked`, else unlocks it. Rejects
   * with the owner's error so the caller can report it; the row is patched
   * only from the owner's answer, since a lock that silently failed would
   * leave the operator believing the thread is parked.
   */
  setThreadLock: (
    thread: NavigationThreadSummary,
    locked: boolean,
    note?: string,
  ) => Promise<void>;
  /**
   * Restore a hibernated checkout now, or set Keep it awake (which also
   * restores). Runs on the thread's owner. Resolves the owner's answer; a
   * refused restore resolves with `restoreError`, and the missing-worktree
   * card takes over from the next detail read.
   */
  setThreadCheckoutHibernation?: (
    thread: NavigationThreadSummary,
    change: { restore?: boolean; keepAwake?: boolean },
  ) => Promise<SetThreadCheckoutHibernationResponse>;
  setThreadPin: (
    thread: NavigationThreadSummary,
    pinned: boolean,
  ) => Promise<void>;
  setThreadAgent: (
    thread: NavigationThreadSummary,
    agent: Parameters<NonNullable<DesktopApi["setThreadAgent"]>>[0]["agent"],
  ) => Promise<void>;
  /**
   * Reorder pinned threads globally. `orderedThreadKeys` is the complete
   * pinned order across all backends (thread identity keys), top first.
   */
  reorderThreadPins: (orderedThreadKeys: string[], move?: NavigationRelativePinMove) => Promise<void>;
  /** Resolves false when the owner refused the change. */
  setThreadParent: (
    thread: NavigationThreadSummary,
    parentThreadId?: string,
    parentThreadBackend?: AppServerBackendKind,
    /** The parent is this machine's own thread, and `thread` may be a peer's. */
    parentOnThisMachine?: boolean,
  ) => Promise<boolean>;
  unlinkThreads: (threads: NavigationThreadSummary[]) => Promise<void>;
  updateSubthreadOrder: (
    parent: NavigationThreadSummary,
    move: NavigationRelativeChildMove,
  ) => Promise<void>;
  setSubthreadsCollapsed: (
    parent: NavigationThreadSummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Directory pin: optimistic patch → IPC → reconcile. Plan Unit J. */
  setDirectoryPin: (
    directory: NavigationDirectorySummary,
    pinned: boolean,
  ) => Promise<void>;
  reorderDirectoryPins: (directoryKeys: string[], move?: NavigationRelativePinMove) => Promise<void>;
  setDirectoryThreadsCollapsed: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Fold or open a project's Settled section; absent means folded. */
  setDirectorySettledCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /** Fold or open a project's Snoozed section; absent means folded. */
  setDirectorySnoozedCollapsed?: (
    directory: NavigationDirectorySummary,
    collapsed: boolean,
  ) => Promise<void>;
  /**
   * Settle or Unsettle a thread on its owner. Settling a peer thread from
   * the main window also drops this viewer's pin of it. An owner's refusal
   * is shown as a notice and resolved. `keepError` leaves the last notice
   * up, for each request after a selection's first.
   */
  setThreadSettled?: (
    thread: NavigationThreadSummary,
    settled: boolean,
    options?: { keepError?: boolean },
  ) => Promise<SetThreadSettledResponse | undefined>;
  /**
   * Snooze or unsnooze a thread on its owner. Passing `null` clears the snooze.
   * Snooze keeps the thread's pin and restores its pinned slot on wake.
   */
  setThreadSnooze?: (
    thread: NavigationThreadSummary,
    snoozedUntil: number | null,
    options?: { keepError?: boolean },
  ) => Promise<SetThreadSnoozeResponse | undefined>;
  /** Current timestamp maintained by the single renderer snooze wake clock. */
  snoozeClockNow?: number;
  /** Settle Unpinned…: without `threads`, the owner's candidates; with them, settles exactly those. */
  settleDirectoryUnpinned?: (
    directory: Pick<NavigationDirectorySummary, "key">,
    threads?: SettleDirectoryUnpinnedCandidate[],
  ) => Promise<SettleDirectoryUnpinnedResponse>;
  /**
   * The owner's Forge Automation for a local project, applied on the
   * response. Rejects with the owner's message; a failure is also raised as
   * a toast unless `reportError` is false, as from a dialog that shows it.
   */
  setProjectForgeAutomation: (
    directory: NavigationDirectorySummary,
    automation: ProjectForgeAutomation,
    options?: { reportError?: boolean },
  ) => Promise<void>;
  listProjectHeldWakeups: (
    directory: NavigationDirectorySummary,
  ) => Promise<ProjectHeldWakeup[]>;
  resolveProjectHeldWakeups: (
    directory: NavigationDirectorySummary,
    resolutions: ResolveProjectHeldWakeupsRequest["resolutions"],
  ) => Promise<ResolveProjectHeldWakeupsResponse>;
  loadedRows?: NavigationLoadedRows;
  contextWindows: NavigationContextWindows;
  pagedNavigation: ReturnType<typeof useBoundedNavigationWindow>;
  /**
   * Paged resources whose landed page `threads` and `directories` do not
   * carry yet. The rows take a page one render after it lands.
   */
  pagesAwaitingRows: readonly string[];
  /** The displayed directory rows include an accepted index, not just selection reads. */
  directoryIndexReady: boolean;
  selectedLaunchpadConfigurationReady: boolean;
  selectedLaunchpadConfigurationError?: string;
  refreshSelectedLaunchpadConfiguration: () => Promise<void>;
  threads: NavigationThreadSummary[];
} {
  const [resumeState] = useState(readBridgedNavigationResumeState);
  const directoryDisclosure = useNavigationDirectoryDisclosure(resumeState);
  const [loadedRowsByQuery, setLoadedRowsByQuery] = useRecoverableState<Record<string, number>>(
    "navigation.loadedRowsByQuery", () => resumeState?.loadedRowsByQuery ?? {});
  const rememberLoadedRows = useCallback((key: string, rows: number) => {
    setLoadedRowsByQuery((current) => current[key] === rows ? current : { ...current, [key]: rows });
  }, [setLoadedRowsByQuery]);
  const forgetLoadedRows = useCallback((key: string) => {
    setLoadedRowsByQuery((current) => {
      if (current[key] === undefined) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, [setLoadedRowsByQuery]);
  const { setUnpinnedExpandedByKey, setSettledExpandedByKey, setSnoozedExpandedByKey } = directoryDisclosure;
  const markThreadSeen = desktopApi?.markThreadSeen;
  const forkThreadRequest = desktopApi?.forkThread;
  const archiveThreadRequest = desktopApi?.archiveThread;
  const optionsConfirmArchiveGroup = options.confirmArchiveGroup;
  const removeRemoteThreadPinRequest = desktopApi?.removeRemoteThreadPin;
  const archiveWorktreeRequest = desktopApi?.archiveWorktree;
  const restoreWorktreeRequest = desktopApi?.restoreWorktree;
  const handoffThreadWorkspaceRequest = desktopApi?.handoffThreadWorkspace;
  const recreateThreadWorktreeRequest = desktopApi?.recreateThreadWorktree;
  const moveThreadToMainCheckoutRequest = desktopApi?.moveThreadToMainCheckout;
  const renameThreadRequest = desktopApi?.renameThread;
  const setThreadExecutionMode = desktopApi?.setThreadExecutionMode;
  const setAcpSessionRuntimeOption = desktopApi?.setAcpSessionRuntimeOption;
  const cancelThreadExecutionModeQueueRequest =
    desktopApi?.cancelThreadExecutionModeQueue;
  const setThreadModelSettings = desktopApi?.setThreadModelSettings;
  const setThreadPrAutoDispatchRequest = desktopApi?.setThreadPrAutoDispatch;
  const cancelThreadPrAutoDispatchRequest =
    desktopApi?.cancelThreadPrAutoDispatch;
  const sendThreadPrAutoDispatchNowRequest =
    desktopApi?.sendThreadPrAutoDispatchNow;
  const setNavigationBrowseModeRequest = desktopApi?.setNavigationBrowseMode;
  const setPinnedGroupCollapsedRequest = desktopApi?.setPinnedGroupCollapsed;
  const enabled = options.enabled ?? true;
  const rendererFederationTarget = useMemo(readRendererFederationTarget, []);
  const isRendererFederationWindow = Boolean(rendererFederationTarget);
  // The All Machines viewer is a second local window: its selection and
  // disclosure are view state and must not overwrite the main window's resume.
  const isAllMachinesWindow = useMemo(isAllMachinesViewerWindow, []);
  const threadViewVisible = options.threadViewVisible ?? true;
  const [browseMode, setBrowseMode] = useRecoverableState<BrowseMode>("navigation.browseMode", readBridgedBrowseMode);
  // Window-local, like the lens itself, and never persisted: a narrowed
  // queue is a glance, and relaunching into one would hide work the
  // operator did not ask to hide.
  const [attentionScope, setAttentionScopeState] = useRecoverableState<NavigationAttentionScope | undefined>(
    "navigation.attentionScope", undefined);
  // The emoji selection, from a lens card's chips. Window-local and never
  // persisted for the same reason, and like the scope it is cleared by
  // choosing a lens. One selection, for one lens: it carries that lens, so a
  // list still showing the previous lens mid-switch never takes it.
  const [reactionSelection, setReactionSelection] = useRecoverableState<ReactionSelection | undefined>(
    "navigation.reactionSelection", undefined);
  const reactionFilterFor = (lens: BrowseMode): NavigationReactionFilter | undefined =>
    reactionSelection?.lens === lens ? reactionSelection.filter : undefined;
  // Directories' card filter: a state kind and emoji, window-local and never
  // persisted like Attention's scope, and cleared by choosing a lens.
  const [directoryFilterState, setDirectoryFilterState] = useRecoverableState<NavigationThreadFilter | undefined>(
    "navigation.directoryFilter", undefined);
  const [pinnedGroupCollapsed, setPinnedGroupCollapsedState] = useRecoverableState<boolean>(
    "navigation.pinnedGroupCollapsed", readBridgedPinnedGroupCollapsed);
  const [bridgedPinnedThreadsOnTop] = useState(readBridgedPinnedThreadsOnTop);
  const pinnedThreadsOnTop = options.pinnedThreadsOnTop ?? bridgedPinnedThreadsOnTop;
  const canonicalizeSelectionKey = useCallback(
    (key: string | undefined): string | undefined =>
      isPendingThreadStartSelectionKey(key)
        ? key
        : canonicalizeNavigationSelectionKey(key, rendererFederationTarget),
    [rendererFederationTarget],
  );
  const [rawSelectedItemKey, setRawSelectedItemKey] = useRecoverableState<string | undefined>(
    "navigation.selection", () => canonicalizeSelectionKey(
      resumeState?.selection ? navigationThreadSelectionKey(resumeState.selection) : undefined,
    ),
    // Materialization remains main-owned, but its old hook's pending row and
    // completion callback cannot be rebound to the recovered subtree. Return
    // to the ordinary empty selection instead of retaining an unresolved key.
    (saved) => isStartingLaunchpadSelectionKey(saved) || isPendingThreadStartSelectionKey(saved)
      ? undefined
      : canonicalizeSelectionKey(saved),
  );
  const selectedItemKey = useMemo(
    () => canonicalizeSelectionKey(rawSelectedItemKey),
    [canonicalizeSelectionKey, rawSelectedItemKey],
  );
  // Tracks the latest pending canonical selection synchronously so functional
  // updaters evaluate without deferring `selectionEpochRef` increments into
  // React state updaters (which are async and double-invoked in StrictMode).
  const pendingSelectedItemKeyRef = useRef<string | undefined>(selectedItemKey);
  const selectionEpochRef = useRef(0);
  const setSelectedItemKey = useCallback(
    (
      next:
        | string
        | undefined
        | ((current: string | undefined) => string | undefined),
    ): void => {
      const canonicalCurrent = canonicalizeSelectionKey(pendingSelectedItemKeyRef.current);
      const canonicalNext = canonicalizeSelectionKey(
        typeof next === "function" ? next(canonicalCurrent) : next,
      );
      if (canonicalNext !== canonicalCurrent) {
        pendingSelectedItemKeyRef.current = canonicalNext;
        selectionEpochRef.current += 1;
      }
      setRawSelectedItemKey(canonicalNext);
    },
    [canonicalizeSelectionKey, setRawSelectedItemKey],
  );
  const initialSelectionEstablishedRef = useRecoverableRef("navigation.initialSelectionEstablished", Boolean(resumeState));
  const restoringSelectionKeyRef = useRef(resumeState?.selection ? navigationThreadSelectionKey(resumeState.selection) : undefined);
  const [pendingSeenThreadKey, setPendingSeenThreadKey] = useState<string>();
  const [retainedUnreadThread, setRetainedUnreadThread] =
    useState<NavigationThreadSummary>();
  const [selectedSummarySnapshot, setSelectedSummarySnapshot] = useState<NavigationThreadSummary>();
  const [optimisticThread, setOptimisticThread] = useState<NavigationThreadSummary>();
  // A failed launch still owns its unsent input after another thread starts.
  // The single optimistic selection below is replaced on every materialization.
  const [pendingEnvironmentFailures, setPendingEnvironmentFailures] = useState<
    Record<string, PendingEnvironmentFailure>
  >({});
  const [creatingThread, setCreatingThread] = useState<CreatingThreadState>();
  const [localLaunchpads, setLocalLaunchpads] = useRecoverableState<
    Record<string, NavigationLaunchpadDraft>
  >("navigation.launchpads", {});
  const localLaunchpadsRef = useRef(localLaunchpads);
  localLaunchpadsRef.current = localLaunchpads;
  // Sub-thread launchpads the operator detached from their parent. Their
  // `subthread:` key still spells the parent, so materialization must not
  // fall back to reading the parent from it.
  const detachedSubthreadLaunchpadKeysRef = useRecoverableRef(
    "navigation.detachedSubthreadLaunchpads",
    () => new Set<string>(),
  );
  const [federatedLaunchpad, setFederatedLaunchpad] = useRecoverableState<
    FederatedLaunchpadSession | undefined
  >("navigation.federatedLaunchpad", undefined);
  // A peer snapshot and the subsequent launchpad ensure both cross the
  // network. Keep only the most recent launch intent so a slow prior peer or
  // project selection cannot replace the launchpad the operator just chose.
  const federatedLaunchpadOpenRevisionRef = useRef(0);
  // The last session per peer launchpad, so Back can bring back a composer
  // whose machine has since gone offline instead of failing to reopen it.
  // An ending session (sent, discarded, reset) leaves the cache with it.
  const federatedLaunchpadSessionsRef = useRef(
    new Map<string, FederatedLaunchpadSession>(),
  );
  // Each peer's directory index as the machine menus last read it.
  const [federatedDirectoryIndexes] = useState(
    () => new FederatedDirectoryIndexCache(),
  );
  useEffect(
    () => desktopApi?.onAgentEvent?.((event) => federatedDirectoryIndexes.observe(event)),
    [desktopApi, federatedDirectoryIndexes],
  );
  const previousFederatedLaunchpadRef = useRef<FederatedLaunchpadSession | undefined>(undefined);
  useEffect(() => {
    const previous = previousFederatedLaunchpadRef.current;
    previousFederatedLaunchpadRef.current = federatedLaunchpad;
    if (federatedLaunchpad) {
      federatedLaunchpadSessionsRef.current.set(
        federatedLaunchpadSessionKey(
          federatedLaunchpad.target,
          federatedLaunchpad.launchpad.directoryKey,
        ),
        federatedLaunchpad,
      );
    } else if (previous) {
      federatedLaunchpadSessionsRef.current.delete(
        federatedLaunchpadSessionKey(previous.target, previous.launchpad.directoryKey),
      );
    }
  }, [federatedLaunchpad]);
  // Create / rename / archive keep their single error slot here — every
  // producer already clears it when the next attempt starts — but the slot
  // is now published to the notice stack instead of rendered inline. See
  // `onThreadActionError`.
  const [createThreadError, setCreateThreadError] = useState<string>();
  const displaySelectionKeyRef = useRef<string | undefined>(undefined);
  const [launchpadErrorState, setLaunchpadErrorState] = useState<{
    selectionKey: string | undefined;
    message: string;
  }>();
  const setLaunchpadError = useCallback((message?: string, selectionKey?: string): void => {
    setLaunchpadErrorState(
      message === undefined
        ? undefined
        : { selectionKey: selectionKey ?? displaySelectionKeyRef.current, message },
    );
  }, []);
  const pendingLaunchpadCreationsRef = useRef(new Map<string, PendingLaunchpadCreation>());
  const [pendingLaunchpadCreations, setPendingLaunchpadCreations] =
    useState<PendingLaunchpadCreation[]>([]);
  const [landingLaunchpadRows, setLandingLaunchpadRows] = useState<PendingLaunchpadCreation[]>([]);
  // A completed launch keeps its place among overlapping starts while the
  // list catches up, regardless of the order the owners answered.
  const sidebarLaunchpadCreations = useMemo(() => [...pendingLaunchpadCreations, ...landingLaunchpadRows]
    .sort((left, right) => left.submittedAt - right.submittedAt || left.operationId.localeCompare(right.operationId)),
  [landingLaunchpadRows, pendingLaunchpadCreations]);
  // Starts the owner reports while it prepares their workspaces (to-do cards).
  const [pendingThreadStarts, setPendingThreadStarts] = useState<readonly PendingThreadStart[]>([]);
  const retiredPendingThreadStartIdsRef = useRef(new Set<string>());
  const [pendingThreadStartFailures, setPendingThreadStartFailures] =
    useState<ReadonlyMap<string, CodexEnvironmentStartupFailure>>(() => new Map());
  // The directory whose launchpad a selection shows, including a thread that
  // is still starting from one.
  const getLaunchpadSelectionDirectoryKey = useCallback(
    (selectionKey?: string): string | undefined =>
      getDirectoryKeyFromLaunchpadSelection(selectionKey)
      ?? (isStartingLaunchpadSelectionKey(selectionKey)
        ? pendingLaunchpadCreationsRef.current.get(selectionKey!)?.directoryKey
        : undefined),
    [],
  );
  useEffect(() => desktopApi?.onCodexEnvironmentSetupProgress?.((event) => {
    let changed = false;
    for (const [key, creation] of pendingLaunchpadCreationsRef.current) {
      if (creation.setupProgressKey !== event.directoryKey) continue;
      if (event.operationId && creation.operationId !== event.operationId) continue;
      if (!federationTargetsEqual(creation.target, event.federationTarget)) continue;
      pendingLaunchpadCreationsRef.current.set(key, {
        ...creation,
        setupProgress: applyLaunchpadEnvironmentSetupProgress(creation.setupProgress, event),
      });
      changed = true;
    }
    if (changed) setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
  }), [desktopApi]);
  const [archiveThreadError, setArchiveThreadError] = useState<string | (ThreadActionErrorContext & { message: string })>();
  const [archiveThreadNotice, setArchiveThreadNotice] = useState<ArchiveThreadNotice>();
  const {
    present: presentArchiveCleanup,
    collect: collectLockedWorktrees,
    showCollected: showCollectedLockedArchiveWorktrees,
    reset: resetLockedArchiveWorktrees,
  } = useLockedArchiveWorktreeNotice({ desktopApi, setNotice: setArchiveThreadNotice });
  const archiveCleanupContexts = useRef(new Map<string, ThreadActionErrorContext>());
  // A bulk archive's reporter for each of its threads whose cleanup has not
  // completed, by the same key as the cleanup contexts. Its completion goes
  // to the reporter, never to a notice. A route given up on tells its
  // reporter, so the batch still settles and reports.
  const [archiveBatchReporters] = useState(() => new ArchiveBatchRoutes<ArchiveBatchReporter>());
  useEffect(() => () => archiveBatchReporters.dispose(), [archiveBatchReporters]);
  // Progress keeps its rows across updates: a job stays in its slot until it
  // ends, so a card that runs for minutes never reshuffles or resizes.
  // `ownerKeys` names each running job by its thread identity key, in the
  // order of `progress.active`.
  const [archiveCleanupProgress, setArchiveCleanupProgress] = useState<{
    progress: ArchiveCleanupProgress;
    slots: ArchiveCleanupSlots;
    ownerKeys: readonly string[];
  }>();
  const [archiveUndoShownKeys, setArchiveUndoShownKeysState] = useState<ReadonlySet<string>>(() => new Set());
  const setArchiveUndoShownKeys = useCallback((keys: readonly string[]) => {
    setArchiveUndoShownKeysState((current) =>
      current.size === new Set(keys).size && keys.every((key) => current.has(key)) ? current : new Set(keys));
  }, []);
  // Threads this window is archiving whose archive has not returned yet. The
  // owner reports cleanup progress as soon as it queues the job, but the
  // caller offers the Undo card only after the archive (and its refresh)
  // returns; until then the coming card stands for the cleanup.
  const [archivesAwaitingUndo, setArchivesAwaitingUndo] = useState<ReadonlySet<string>>(() => new Set());
  // One choice for the session: a later batch opens the way the last was left.
  const [archiveCleanupProgressMinimized, setArchiveCleanupProgressMinimized] = useState(false);
  const toggleArchiveCleanupProgressMinimized = useCallback(() => {
    setArchiveCleanupProgressMinimized((minimized) => !minimized);
  }, []);
  const archiveCleanupProgressNotice = useMemo(() => {
    if (!archiveCleanupProgress) return undefined;
    const undoKeys = archivesAwaitingUndo.size
      ? new Set([...archiveUndoShownKeys, ...archivesAwaitingUndo])
      : archiveUndoShownKeys;
    if (archiveCleanupCoveredByUndo(archiveCleanupProgress.progress, archiveCleanupProgress.ownerKeys, undoKeys)) return undefined;
    return formatArchiveCleanupProgress(archiveCleanupProgress.progress, {
      slots: archiveCleanupProgress.slots,
      minimized: archiveCleanupProgressMinimized,
      onToggleMinimized: toggleArchiveCleanupProgressMinimized,
    });
  }, [
    archiveCleanupProgress,
    archiveCleanupProgressMinimized,
    archiveUndoShownKeys,
    archivesAwaitingUndo,
    toggleArchiveCleanupProgressMinimized,
  ]);
  const [archiveCleanupSummaryNotice, setArchiveCleanupSummaryNotice] = useState<AppNoticeToastNotice>();
  const [backgroundCleanupReport] = useState(() => new BackgroundArchiveCleanupReport());
  const backgroundCleanupReportTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => { window.clearTimeout(backgroundCleanupReportTimer.current); }, []);
  const dismissedArchiveCleanupBatch = useRef<string | undefined>(undefined);
  const [worktreeArchiveError, setWorktreeArchiveError] = useState<string>();
  const [renameThreadError, setRenameThreadError] = useState<string>();
  // Held in a ref so a caller that rebuilds the callback every render cannot
  // re-fire the publish effects below on an unchanged message.
  const onThreadActionErrorRef = useRef(options.onThreadActionError);
  useEffect(() => {
    onThreadActionErrorRef.current = options.onThreadActionError;
  }, [options.onThreadActionError]);
  useEffect(() => {
    onThreadActionErrorRef.current?.({
      kind: "create-thread",
      message: createThreadError,
    });
  }, [createThreadError]);
  useEffect(() => {
    onThreadActionErrorRef.current?.({
      kind: "archive-thread",
      ...(typeof archiveThreadError === "string" ? { message: archiveThreadError } : { message: undefined, ...archiveThreadError }),
    });
  }, [archiveThreadError]);
  useEffect(() => {
    onThreadActionErrorRef.current?.({
      kind: "rename-thread",
      message: renameThreadError,
    });
  }, [renameThreadError]);
  // Publishes one action's failure straight to the notice stack, for actions
  // with no error slot of their own. Pass no error to clear the kind. The
  // sidebar's grouping and ordering actions (unlink, pin, reorder, collapse)
  // use it too: they used to write `setThreadModelSettingsError`, which only
  // an open ThreadView renders, so with the launchpad or another thread open
  // a failed unlink silently did nothing.
  const publishThreadActionError = useCallback((
    kind: ThreadActionErrorKind,
    error?: unknown,
  ): void => {
    onThreadActionErrorRef.current?.({
      kind,
      message:
        error === undefined
          ? undefined
          : error instanceof Error
            ? error.message
            : String(error),
    });
  }, []);
  // Discard has no slot of its own. `discardLaunchpad` clears the selection
  // before it persists the discard, so the launchpad composer that renders
  // `launchpadError` is already unmounted when the persistence call rejects —
  // the message would land on a surface nobody is looking at (or, worse, on
  // the next unrelated launchpad the operator opens). Publish it directly.
  const publishDiscardLaunchpadError = useCallback((error?: unknown): void => {
    publishThreadActionError("discard-launchpad", error);
  }, [publishThreadActionError]);
  // Same shape for the masthead's "Add project directory" entry. It lives in
  // the sidebar / title bar, and `pickDirectoryError`'s only inline surface is
  // the launchpad composer's project picker — not mounted behind that menu, so
  // a rejected pick ("not a git repository") would land nowhere. The ref
  // carries what `pickDirectoryForReference` last recorded, since the state
  // setter cannot be read back inside the same call.
  const lastPickDirectoryErrorRef = useRef<string>(undefined);
  const publishAddDirectoryError = useCallback((message?: string): void => {
    onThreadActionErrorRef.current?.({ kind: "add-directory", message });
  }, []);
  const [updatingThreadExecutionMode, setUpdatingThreadExecutionMode] =
    useState<ThreadExecutionMode>();
  const [setThreadExecutionModeErrorState, setSetThreadExecutionModeErrorState] =
    useState<{ selectionKey: string | undefined; message: string }>();
  const setSetThreadExecutionModeError = useCallback((message?: string): void => {
    setSetThreadExecutionModeErrorState(
      message === undefined
        ? undefined
        : { selectionKey: displaySelectionKeyRef.current, message },
    );
  }, []);
  const [setThreadModelSettingsErrorState, setSetThreadModelSettingsErrorState] =
    useState<{ selectionKey: string | undefined; message: string }>();
  const setSetThreadModelSettingsError = useCallback((message?: string): void => {
    setSetThreadModelSettingsErrorState(
      message === undefined
        ? undefined
        : { selectionKey: displaySelectionKeyRef.current, message },
    );
  }, []);
  // Project-directory picker (issue #223). `pickAndRegisterDirectory`
  // bridges the OS dialog → register flow; while it's in flight we
  // disable the picker's "Add directory…" row, and any validation
  // failure surfaces inline via `pickDirectoryError`. Both reset on the
  // next attempt rather than persisting between renders.
  const [pickDirectoryErrorState, setPickDirectoryErrorState] =
    useState<{ selectionKey: string | undefined; message: string }>();
  const setPickDirectoryError = useCallback((message?: string): void => {
    setPickDirectoryErrorState(
      message === undefined
        ? undefined
        : { selectionKey: displaySelectionKeyRef.current, message },
    );
  }, []);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [state, setState] = useState<NavigationState>({
    loading: enabled,
    refreshing: false,
  });
  const [viewForeground, setViewForeground] = useState(isRendererViewForeground);
  // A visible sidebar must load and refresh even when another app has focus.
  // Keep foreground state separate: background updates must not mark rows read.
  const [viewVisible, setViewVisible] = useState(isRendererViewVisible);
  const previousProviderModelDefaultsRef = useRef(options.providerModelDefaults);
  useLayoutEffect(() => {
    const previous = previousProviderModelDefaultsRef.current;
    const next = options.providerModelDefaults;
    previousProviderModelDefaultsRef.current = next;
    // The first Settings snapshot establishes a baseline. It must not reset
    // a draft's deliberate model selection merely because this window opened.
    if (!previous || !next || rendererFederationTarget) return;
    const changedBackends = changedProviderModelDefaultBackends(previous, next);
    const changedAccessBackends = changedProviderExecutionModeDefaultBackends(
      previous,
      next,
    );
    if (changedBackends.length === 0 && changedAccessBackends.length === 0) {
      return;
    }
    // Mirrors the owner's store update: access reaches every draft.
    const reconcile = (draft: NavigationLaunchpadDraft): NavigationLaunchpadDraft =>
      draft.federationTarget?.scope === "remote"
        ? draft
        : applyNavigationLaunchpadProviderExecutionModeDefaults(
            applyNavigationLaunchpadProviderModelDefaults(draft, next, changedBackends),
            next,
            changedAccessBackends,
            true,
          );
    setLocalLaunchpads((current) => Object.fromEntries(
      Object.entries(current).map(([key, draft]) => [key, reconcile(draft)]),
    ));
    setState((current) => current.rows ? {
      ...current,
      rows: {
        ...current.rows,
        directoryRows: indexLoadedDirectoryRows(loadedDirectoryRows(current.rows).map((directory) =>
          directory.launchpad ? { ...directory, launchpad: reconcile(directory.launchpad) } : directory
        )),
      },
    } : current);
  }, [options.providerModelDefaults, rendererFederationTarget, setLocalLaunchpads]);
  const prChipLocationIndexRef = useRef<PrChipLocationIndex | undefined>(undefined);

  const optimisticThreadRef = useRef<NavigationThreadSummary | undefined>(undefined);
  const retainedUnreadThreadRef = useRef<NavigationThreadSummary | undefined>(undefined);
  const selectedItemKeyRef = useRef<string | undefined>(undefined);
  const manuallySelectedThreadKeysRef = useRecoverableRef("navigation.manualSelections", () => new Set<string>());
  const refreshInFlightRef = useRef(false);
  const refreshCompletionRef = useRef<Promise<void> | undefined>(undefined);
  const archiveRefreshBatchesRef = useRef(0);
  const archiveEventRefreshOwnersRef = useRef(new Map<string, FederationTarget>());
  const mountedRef = useRef(true);
  const actionAbortControllerRef = useRef(new AbortController());
  const queuedRefreshRef = useRef<
    | {
        forcePreferredSelection?: boolean;
        preferredOptimisticThread?: NavigationThreadSummary;
        preferredSelectionKey?: string;
        selectionEpoch?: number;
        owners?: FederationTarget[];
        invalidatedOnly?: boolean;
        diagnosticCause?: NavigationDiagnosticCause;
        diagnosticTrigger?: string;
        includeDirectoryIndex?: boolean;
      }
    | undefined
  >(undefined);
  const suppressedArchivedThreadKeysRef = useRef<Set<string>>(new Set());
  const rowMutationMetaRef = useRef<
    WeakMap<NavigationLoadedRows, { trigger?: string; restoredFromCache: boolean }>
  >(new WeakMap());
  const archivedThreadKeysRef = useRecoverableRef("navigation.archivedThreadKeys", () => new Set<string>());
  const [archivedThreadKeys, setArchivedThreadKeys] = useState<ReadonlySet<string>>(archivedThreadKeysRef.current);
  const updateArchivedThreadKey = useCallback((key: string, archived: boolean): void => {
    if (archivedThreadKeysRef.current.has(key) === archived) return;
    const next = new Set(archivedThreadKeysRef.current);
    if (archived) next.add(key);
    else next.delete(key);
    archivedThreadKeysRef.current = next;
    setArchivedThreadKeys(next);
  }, [archivedThreadKeysRef]);
  const deferredArchiveRemovalsRef = useRef(new Map<string, {
    resourceId: string; request: unknown; sequence: number;
  }>());
  const removedDirectoryKeysRef = useRef(new Set<string>());
  const updateRemovedDirectoryKey = useCallback((key: string, removed: boolean): void => {
    if (removedDirectoryKeysRef.current.has(key) === removed) return;
    const next = new Set(removedDirectoryKeysRef.current);
    if (removed) next.add(key);
    else next.delete(key);
    removedDirectoryKeysRef.current = next;
  }, []);
  const scheduledRefreshTaskRef = useRef<(() => void) | undefined>(undefined);
  const scheduledRefreshRef = useRef<NavigationRefreshOptions | undefined>(undefined);
  const scheduleNavigationRefresh = options.scheduleNavigationRefresh ?? scheduleNavigationRefreshTask;
  const remotePeerDisconnectedRef = useRef(false);
  const lastNavigationActivityAtRef = useRef(Date.now());
  const backgroundRefreshIdleRef = useRef(false);
  const launchpadUpdateRevisionRef = useRef(new Map<string, number>());
  const pendingPickedLaunchpadRef = useRef(new Map<string, NavigationLaunchpadDraft>());
  const [directoryGit] = useState(() => new DirectoryGitObservations());
  const pendingDirectoryGitStatusRef = useRef(
    new Map<string, NavigationDirectoryGitStatus | null>(),
  );
  // A newly-created thread can be named by the helper before the materialize
  // IPC response gives the renderer an optimistic row to update. Retain the
  // authoritative event so that response and a stale first refresh cannot
  // put "Untitled thread" back over the generated name.
  const threadNameObservationsRef = useRef(
    new Map<string, ThreadNameObservation>(),
  );
  const pendingThreadReactionsRef = useRef(
    new Map<string, PendingThreadReactionQueue>(),
  );
  const nextReactionMutationIdRef = useRef(1);
  const setNavigationBrowseModeRequestRef = useRef(setNavigationBrowseModeRequest);
  const stateRef = useRef(state);


  optimisticThreadRef.current = optimisticThread;
  retainedUnreadThreadRef.current = retainedUnreadThread;
  selectedItemKeyRef.current = selectedItemKey;
  stateRef.current = state;

  useEffect(() => {
    mountedRef.current = true;
    if (actionAbortControllerRef.current.signal.aborted) actionAbortControllerRef.current = new AbortController();
    return () => {
      actionAbortControllerRef.current.abort();
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setNavigationBrowseModeRequestRef.current = setNavigationBrowseModeRequest;
  }, [setNavigationBrowseModeRequest]);

  // Choosing a lens, by tab or hotkey, always shows all of it: a narrowed
  // Attention is reached only from the Attention card's rows.
  const updateBrowseMode = useCallback((nextBrowseMode: BrowseMode): void => {
    const normalized = normalizeBrowseMode(nextBrowseMode);
    setBrowseMode(normalized);
    setAttentionScopeState(undefined);
    setReactionSelection(undefined);
    setDirectoryFilterState(undefined);
    void setNavigationBrowseModeRequestRef.current?.({
      browseMode: normalized,
    }).catch(() => undefined);
  }, [setAttentionScopeState, setBrowseMode, setDirectoryFilterState, setReactionSelection]);

  // Already on Attention, only the scope moves: the lens is persisted
  // (a state.db meta write), and re-sending the same lens on every pick
  // would commit an identical row per click.
  const selectAttentionScope = useCallback((scope: NavigationAttentionScope | undefined): void => {
    if (browseMode !== "attention") updateBrowseMode("attention");
    setAttentionScopeState(scope);
  }, [browseMode, setAttentionScopeState, updateBrowseMode]);

  // A chip on a lens card works from any lens, like Attention's scope rows:
  // it opens that card's lens with the selection. The lens switch clears any
  // previous selection first, so the new one lands on a clean lens.
  const selectReactionFilter = useCallback((lens: ReactionFilterLens, filter: NavigationReactionFilter | undefined): void => {
    if (browseMode !== lens) updateBrowseMode(lens);
    setReactionSelection(filter ? { lens, filter } : undefined);
  }, [browseMode, setReactionSelection, updateBrowseMode]);

  // Like a scope row, the Directories card works from any lens: it opens
  // Directories with the filter.
  const selectDirectoryFilter = useCallback((filter: NavigationThreadFilter | undefined): void => {
    if (browseMode !== "directories") updateBrowseMode("directories");
    setDirectoryFilterState(normalizeNavigationThreadFilter(filter));
  }, [browseMode, setDirectoryFilterState, updateBrowseMode]);

  // One write per change: a reveal that finds the group already open, or a
  // repeated toggle to the same value, must not commit.
  const pinnedGroupCollapsedRef = useRef(pinnedGroupCollapsed);
  pinnedGroupCollapsedRef.current = pinnedGroupCollapsed;
  const setPinnedGroupCollapsed = useCallback((collapsed: boolean): void => {
    if (pinnedGroupCollapsedRef.current === collapsed) return;
    pinnedGroupCollapsedRef.current = collapsed;
    setPinnedGroupCollapsedState(collapsed);
    void setPinnedGroupCollapsedRequest?.({ collapsed }).catch(() => undefined);
  }, [setPinnedGroupCollapsedRequest, setPinnedGroupCollapsedState]);

  // Set below, once `markThreadsSeen` exists. Leaving a thread commits its
  // read through the same path as an explicit Mark Read.
  const markThreadsSeenRef = useRef<(threads: NavigationThreadSummary[]) => Promise<void>>(async () => undefined);
  // The operator has left the thread they were reading: write its read
  // watermark now. The watermark is the newest revision this window showed
  // while it was foreground and visible, so activity that landed while the
  // window was away stays unread. Until this runs, the owner still has the
  // thread unread, so every count and filter keeps the thread being read.
  const releaseRetainedUnreadThread = useCallback((nextSelectionKey?: string): void => {
    const retainedThread = retainedUnreadThreadRef.current;
    if (!retainedThread) {
      return;
    }

    const retainedThreadKey = threadSummaryIdentityKey(retainedThread);
    if (nextSelectionKey === retainedThreadKey) {
      return;
    }

    retainedUnreadThreadRef.current = undefined;
    setRetainedUnreadThread(undefined);
    // The retained revision can be old. If another window, peer, or messaging
    // surface already read the thread, the owner holds a newer watermark, and a
    // single-thread write sets it exactly: writing ours would move it back.
    // That holds even when later activity made the thread unread again, so
    // compare watermarks rather than trusting the unread flag alone.
    const latestThread = stateRef.current.rows?.threadRows.get(retainedThreadKey);
    if (latestThread && !isThreadWoken(latestThread, Date.now())) {
      const ownerSeenUpdatedAt = latestThread.inbox.lastSeenUpdatedAt;
      if (
        !latestThread.inbox.inInbox
        || (ownerSeenUpdatedAt !== undefined
          && retainedThread.updatedAt !== undefined
          && ownerSeenUpdatedAt >= retainedThread.updatedAt)
      ) {
        return;
      }
    }
    void markThreadsSeenRef.current([retainedThread]);
  }, []);

  const attentionViewId = useId();
  const selectedIdentity = useMemo(() => selectedItemKey && !isPendingThreadStartSelectionKey(selectedItemKey)
    ? navigationIdentityFromThreadKey(selectedItemKey, rendererFederationTarget)
    : undefined, [selectedItemKey, rendererFederationTarget]);
  const composerPreviews = useMemo(() => desktopApi ? new Map<string, ComposerConfigurationPreview>() : undefined, [desktopApi]);
  const selectedDetail = useNavigationSelectedDetail({
    collections: ["environmentActionRuns", "codexNativeSubAgents", "permissionTransitionLog", "messagingBindingTransitionLog", "turnFailureLog", "questionnaireActivityLog", "rewindLog", "launchedThreadLog", "worktreeSnapshots", "retainedBranchDriftPairs", "subthreadOrder"],
    desktopApi, enabled: enabled && viewVisible,
    ref: selectedIdentity,
    federationTarget: selectedIdentity?.ownerInstanceId
      ? { scope: "remote", instanceId: selectedIdentity.ownerInstanceId }
      : undefined,
  });
  const { refresh: refreshSelectedThreadConfiguration } = selectedDetail;
  const [pendingWorkspaceHandoff, setPendingWorkspaceHandoff] = useState<{
    threadKey: string;
    directory: LinkedDirectorySummary;
  }>();
  const launchpadConfiguration = useNavigationLaunchpadConfiguration({ desktopApi, enabled: enabled && viewVisible,
    directoryKey: getLaunchpadSelectionDirectoryKey(selectedItemKey), federationTarget: rendererFederationTarget,
  });
  const { refresh: refreshSelectedLaunchpadConfiguration } = launchpadConfiguration;
  const draftStore = options.composerDraftStore;
  const localFederationInstanceId = options.localFederationInstanceId;
  const pendingThreadStartTarget = useCallback(
    (selectionKey: string) => pendingThreadStartOpenTarget(pendingThreadStarts, selectionKey),
    [pendingThreadStarts],
  );
  const pendingThreadStartRowList = useMemo(
    () => pendingThreadStartRows(pendingThreadStarts, localFederationInstanceId),
    [localFederationInstanceId, pendingThreadStarts],
  );
  const startingAttentionRefs = useMemo(() => {
    if (browseMode !== "attention") return undefined;
    const keys = new Set<string>();
    for (const row of [...sidebarLaunchpadCreations, ...pendingThreadStartRowList]) {
      if (row.awaitingCollection && row.threadKey && row.threadKey !== selectedItemKey) keys.add(row.threadKey);
    }
    if (!keys.size) return undefined;
    return [...keys].flatMap((key) => navigationIdentityFromThreadKey(key, rendererFederationTarget) ?? []);
  }, [browseMode, pendingThreadStartRowList, rendererFederationTarget, selectedItemKey, sidebarLaunchpadCreations]);
  const draftVersion = useSyncExternalStore(
    useCallback((listener: () => void) => draftStore?.subscribeDraftPresence(listener) ?? (() => undefined), [draftStore]),
    useCallback(() => draftStore?.getDraftPresenceVersion() ?? 0, [draftStore]),
  );
  const draftRefs = useMemo(() => (draftStore?.getDraftScopeKeys() ?? []).flatMap((scope) => {
    const owner = parseOwnedComposerScopeKey(scope);
    if (!owner || (rendererFederationTarget && !federationTargetsEqual(owner.target, rendererFederationTarget))) return [];
    return [{ backend: owner.backend, threadId: owner.threadId,
      ...(owner.target.scope === "remote" ? { ownerInstanceId: owner.target.instanceId } : {}) }];
  }), [draftStore, draftVersion, rendererFederationTarget]);
  const selectedConfiguration = selectedDetail.state?.detail?.thread;
  const selectedLinkedDirectories = selectedConfiguration?.linkedDirectories;
  const selectedDirectoryKeys = useMemo(() => selectedLinkedDirectories ? directoryKeysForThread({ linkedDirectories: selectedLinkedDirectories })
    : (getLaunchpadSelectionDirectoryKey(selectedItemKey) ? [getLaunchpadSelectionDirectoryKey(selectedItemKey)!] : []),
  [selectedLinkedDirectories, selectedItemKey]);
  const attentionView = useMemo(() => ({ id: attentionViewId, promoteOnTurnEnd: options.attentionPromoteOnTurnEnd ?? true }),
    [attentionViewId, options.attentionPromoteOnTurnEnd]);
  const removedDirectoryKeySet = removedDirectoryKeysRef.current;
  const removedDirectoryKeys = useMemo(() => [...removedDirectoryKeySet], [removedDirectoryKeySet]);
  const disclosedParentsRef = useRef<ReturnType<typeof projectDisclosedNavigationParents>>([]);
  const disclosedParents = useMemo(() => projectDisclosedNavigationParents(state.rows?.threadRows, disclosedParentsRef.current, browseMode === "directories"),
    [state.rows?.threadRows, browseMode]);
  disclosedParentsRef.current = disclosedParents;
  const boundedNavigation = useBoundedNavigationWindow({ desktopApi, enabled, visible: viewVisible, observeEvents: false,
    loadedRowsByQuery, onLoadMore: rememberLoadedRows, onRangeReset: forgetLoadedRows,
    browseMode, target: rendererFederationTarget, attentionView,
    attentionScope: browseMode === "attention" ? attentionScope : undefined,
    reactionFilter: lensFiltersByReaction(browseMode) ? reactionFilterFor(browseMode) : undefined,
    directoryFilter: browseMode === "directories" ? directoryFilterState : undefined,
    pinnedThreadsOnTop,
    expandedByKey: directoryDisclosure.expandedByKey, unpinnedExpandedByKey: directoryDisclosure.unpinnedExpandedByKey,
    settledExpandedByKey: directoryDisclosure.settledExpandedByKey,
    snoozedExpandedByKey: directoryDisclosure.snoozedExpandedByKey,
    selectedRef: selectedIdentity, selectedDirectoryKeys, removedDirectoryKeys, disclosedParents,
    draftRefs, startingAttentionRefs,
  });
  const { invalidate: invalidateNavigation, refresh: refreshBoundedNavigation, snapshotReadSequences: boundedReadSequences } = boundedNavigation;
  const snapshotReadSequences = useCallback(() => boundedReadSequences?.() ?? new Map(), [boundedReadSequences]);
  const snoozeWakeTimestamps = useMemo(() => {
    const timestamps: number[] = [];
    for (const directory of boundedNavigation.directories) {
      if (directory.nextSnoozeWakeAt !== undefined) timestamps.push(directory.nextSnoozeWakeAt);
    }
    if (state.rows) {
      for (const thread of state.rows.threadRows.values()) {
        if (thread.snoozedUntil !== undefined && thread.settledAt === undefined) {
          timestamps.push(thread.snoozedUntil);
        }
      }
    }
    return timestamps;
  }, [boundedNavigation.directories, state.rows]);
  const handleSnoozeWake = useCallback(() => {
    invalidateNavigation();
  }, [invalidateNavigation]);
  const snoozeClockNow = useSnoozeWakeClock({
    wakeTimestamps: snoozeWakeTimestamps,
    onWake: handleSnoozeWake,
  });
  // With no threads every thread lens is empty, and an empty saved lens reads
  // as "your threads are gone". Show Directories instead, without saving it:
  // a provider that briefly lists nothing must not move the operator off
  // their lens for good. Unknown counts and providers still checking keep the
  // saved lens, so an ordinary launch never shows Directories and jumps back.
  const ownerIndexPage = boundedNavigation.resources.get("directory-index")?.state.page;
  const coverageState = ownerIndexPage?.coverage.state;
  const failedProviders = ownerIndexPage?.coverage.failedProviders;
  const providerRefresh = useMemo(() => coverageState
    ? { state: coverageState === "complete" ? "ready" as const : coverageState,
        ...(failedProviders !== undefined ? { failedProviders } : {}) }
    : undefined, [coverageState, failedProviders]);
  const threadLensesEmpty = ownerIndexPage?.counts.total === 0 && ownerIndexPage.coverage.state !== "checking";
  const shownBrowseMode: BrowseMode = threadLensesEmpty ? "directories" : browseMode;
  const [acceptedPages, setAcceptedPages] = useState(() => new Map<string, NavigationQueryPage>());
  // Each resource's read when a command or event last patched a directory
  // row. A page from a read that began no later predates that patch.
  const directoryPatchReadsRef = useRef(new Map<string, ReadonlyMap<string, { request: unknown; sequence: number }>>());
  // Causal sequence-watermark fence for optimistic and canonical thread field
  // patches. Replaces ad-hoc reaction patch maps and covers pin, parent,
  // subthreadsCollapsed, settled, snooze, and seen mutations across all resources.
  const optimisticOverlayRef = useRef<NavigationOptimisticOverlay | undefined>(undefined);
  optimisticOverlayRef.current ??= new NavigationOptimisticOverlay();
  const optimisticOverlayOwnerRef = useRef<string | undefined>(undefined);
  // A read started after an optimistic patch can still precede the owner's
  // write. Keep that field until every in-flight pin command has answered.
  const pendingDirectoryPinsRef = useRef(new Map<string, number>());
  const navigationResourcesRef = useRef(boundedNavigation.resources);
  navigationResourcesRef.current = boundedNavigation.resources;
  const deferNestedArchiveRemoval = useCallback((thread: NavigationThreadSummary): boolean => {
    const key = threadSummaryIdentityKey(thread);
    if (suppressedArchivedThreadKeysRef.current.has(key)) return false;
    if (deferredArchiveRemovalsRef.current.has(key)) return true;
    if (!thread.parentThreadId || thread.parentThreadInstanceId || thread.federation) return false;
    const rows = loadedThreadRows(stateRef.current.rows);
    const byKey = new Map(rows.map((row) => [threadSummaryIdentityKey(row), row]));
    if (!rows.some((row) => resolveThreadParentKey(row, byKey) === key)) return false;
    const parentKey = resolveThreadParentKey(thread, byKey);
    const liveReads = snapshotReadSequences();
    const resource = [...navigationResourcesRef.current.values()].find(({ state }) =>
      state.request.query.kind === "children"
      && navigationThreadSelectionKey(state.request.query.parent) === parentKey);
    if (!resource) return false;
    const liveEntry = liveReads.get(resource.id);
    // Keep this row as the tray's bridge until its owning child page can
    // publish the replacement rows together. An eager removal loses the
    // grandchildren even after their durable relationships have been fixed.
    deferredArchiveRemovalsRef.current.set(key, { resourceId: resource.id,
      request: liveEntry?.request ?? resource.state.request,
      sequence: liveEntry?.sequence ?? resource.state.pendingSequence });
    return true;
  }, [snapshotReadSequences]);
  const noteDirectoryPatch = useCallback((directoryKeys: Iterable<string>): void => {
    const reads = snapshotReadSequences();
    for (const key of directoryKeys) directoryPatchReadsRef.current.set(key, reads);
  }, [snapshotReadSequences]);
  const [contextWindows] = useState(() => new NavigationContextWindows());
  const acceptedDefaultsRef = useRef<unknown>(undefined);
  const acceptedDraftHydrationRef = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const currentOverlayOwner = rendererFederationTarget?.scope === "remote" ? rendererFederationTarget.instanceId : undefined;
    if (optimisticOverlayOwnerRef.current !== currentOverlayOwner) {
      optimisticOverlayOwnerRef.current = currentOverlayOwner;
      optimisticOverlayRef.current?.clear();
      directoryGit.resetOwner();
    }
    const pages = new Map([...boundedNavigation.resources].flatMap(([id, resource]) => resource.state.page ? [[id, resource.state.page] as const] : []));
    const changed = pages.size !== acceptedPages.size
      || [...pages].some(([id, page]) => acceptedPages.get(id) !== page)
      || acceptedDefaultsRef.current !== launchpadConfiguration.value
      || acceptedDraftHydrationRef.current !== draftStore?.hydrationVersion;
    const resources = [...boundedNavigation.resources.values()];
    // An offline peer's read is not a navigation failure (navigationPageErrorKind).
    const error = boundedNavigation.connectionError ?? boundedNavigation.admissionError
      ?? resources.find((resource) => navigationPageErrorKind(resource.state.error))?.state.error;
    const refreshing = resources.some((resource) => resource.loading);
    const primary = resources.filter((resource) => browseMode === "directories" ? resource.id === "directory-index"
      : browseMode === "drafts" ? resource.id.startsWith("drafts:") : isLensCollectionId(resource.id));
    const loading = enabled && primary.some((resource) => !resource.state.page && !resource.state.error);
    if (changed && pages.size) {
      const changedPages = [...pages].filter(([id, page]) => acceptedPages.get(id) !== page);
      const changedPagesTrigger = pickNavigationChangedPageTrigger(
        changedPages.map(([id]) => id),
        boundedNavigation.resources,
      );
      const changedPagesAllRestoredFromCache = changedPages.length > 0
        && changedPages.every(
          ([id]) => boundedNavigation.resources.get(id)?.restoredFromCache === true,
        );
      for (const [id, page] of changedPages) {
        const resource = boundedNavigation.resources.get(id);
        // A cursor extends the same immutable owner observation. Its retained
        // prefix cannot confirm a live fill received after that observation.
        if (resource && !resource.restoredFromCache && !resource.extendedFromCursor && !resource.state.stale) {
          contextWindows.observePage(page);
        }
      }
      for (const [key, pending] of deferredArchiveRemovalsRef.current) {
        const resource = boundedNavigation.resources.get(pending.resourceId);
        const page = resource?.state.page;
        if (!resource || !page || resource.state.stale || page.coverage.state !== "complete"
          || acceptedPages.get(pending.resourceId) === page
          || (resource.state.request === pending.request
            && (resource.state.acceptedSequence ?? resource.state.pendingSequence) <= pending.sequence)
          || page.entries.some(({ row }) => threadSummaryIdentityKey(row) === key)) continue;
        suppressedArchivedThreadKeysRef.current.add(key);
        deferredArchiveRemovalsRef.current.delete(key);
      }
      // Keep the eligible descriptor itself: a fresh index and an older
      // selection page can land together. Eligibility of the index must not
      // admit the selection page's pre-command pin or disclosure fields.
      const directoryIndexPage = pages.get("directory-index");
      const config = launchpadConfiguration.value;
      const directoryRows = indexLoadedDirectoryRows(boundedNavigation.directories.filter((directory) => !removedDirectoryKeysRef.current.has(directory.key)).map((directory) => ({ ...directory,
        ...(config?.directoryKey === directory.key
          ? { launchpad: config.launchpad ? { ...config.launchpad,
              prompt: draftStore?.get(buildLaunchpadComposerScopeKey(directory.key))?.draft ?? "",
              imageAttachments: draftStore?.get(buildLaunchpadComposerScopeKey(directory.key))?.imageAttachments,
              fileAttachments: draftStore?.get(buildLaunchpadComposerScopeKey(directory.key))?.fileAttachments } : undefined } : {}),
      })));
      const gitObservations = new Map<string, NavigationDirectoryGitStatus>();
      // A history selection may have only its configuration at first. Do
      // not consume that observation before there is a row to receive it.
      if (config?.directoryKey && directoryRows.has(config.directoryKey) && config.directoryGitStatus && launchpadConfiguration.directoryGitOrder
        && directoryGit.accept(config.directoryKey, launchpadConfiguration.directoryGitOrder, config.gitStatusFetchedAt)) {
        gitObservations.set(config.directoryKey, config.directoryGitStatus);
      }
      const changedDirectoryFields = new Map<string, NavigationDirectorySummary>();
      for (const [id, page] of changedPages) {
        const resource = boundedNavigation.resources.get(id);
        const state = resource?.state;
        if (!state || state.stale || !federationTargetsEqual(state.request.federationTarget, rendererFederationTarget)) continue;
        if (directoryIndexPage && navigationPagePredates(page, directoryIndexPage)) continue;
        for (const directory of [...page.directories ?? [], ...page.selectionDirectory ? [page.selectionDirectory] : []]) {
          // Owners predating sample times cannot establish that their
          // cached index is fresher than a selected checkout probe.
          const preferConfiguration = config?.directoryKey === directory.key && config.directoryGitStatus
            && (config.gitStatusFetchedAt === undefined || directory.gitStatusFetchedAt === undefined
              || config.gitStatusFetchedAt >= directory.gitStatusFetchedAt);
          if (directory.gitStatus && resource.directoryGitOrder && !resource.restoredFromCache && !preferConfiguration
            && directoryGit.accept(directory.key, resource.directoryGitOrder, directory.gitStatusFetchedAt)) {
            const detailed = gitObservations.get(directory.key);
            gitObservations.set(directory.key, withDirectoryGitDetails(directory.gitStatus, detailed) ?? directory.gitStatus);
          }
          const patched = directoryPatchReadsRef.current.get(directory.key)?.get(id);
          if (!patched || patched.request !== state.request
            || (state.acceptedSequence ?? state.pendingSequence) > patched.sequence) {
            changedDirectoryFields.set(directory.key, directory);
          }
        }
      }
      const pendingDirectoryPins = new Set(pendingDirectoryPinsRef.current.keys());
      // A late exact, lens or tray reply can still be current for its own
      // query. Keep its membership but do not use older shared row metadata.
      const observations = new Map<string, NavigationQueryPage>();
      // A retained selection can outlive a serving owner epoch. Keep each
      // epoch's project evidence available for exact replies from that epoch.
      const projectChildCounts = new Map<string, Map<string, { page: NavigationQueryPage; count: number; fromSelection: boolean }>>();
      for (const [id, page] of pages) {
        if (page.observation === undefined || page.coverage.state !== "complete") continue;
        const resource = boundedNavigation.resources.get(id);
        const request = resource?.state.request;
        const prefix = request?.federationTarget?.scope === "remote" ? "owner:" : "local:";
        const query = request?.query;
        // A selected root can be visible while its directory section is folded.
        // Its admitted ancestry is then the only project-scoped count for it.
        const fromSelection = query?.kind === "exact" && query.ancestryScope === "directory"
          && page === boundedNavigation.selectionAncestry && page.selectionDirectory !== undefined
          && !resource?.restoredFromCache;
        const projectScope = browseMode === "directories" && (query?.kind === "directory"
          || (query?.kind === "children" && query.directoryKey !== undefined) || fromSelection);
        let scopedCounts = projectScope ? projectChildCounts.get(page.ownerEpoch) : undefined;
        if (projectScope && !scopedCounts) {
          scopedCounts = new Map();
          projectChildCounts.set(page.ownerEpoch, scopedCounts);
        }
        for (const { row } of page.entries) {
          const key = prefix + threadSummaryIdentityKey(row);
          const previous = observations.get(key);
          if (!previous || navigationPagePredates(previous, page)) observations.set(key, page);
          if (!scopedCounts) continue;
          const scoped = scopedCounts.get(key);
          if (!scoped || navigationPagePredates(scoped.page, page)
            || (scoped.fromSelection && !fromSelection && scoped.page.observation === page.observation)) {
            scopedCounts.set(key, { page, count: row.ordinaryChildCount, fromSelection });
          }
        }
      }
      const retainedKeys = new Set([
        ...[...pages.values(), ...boundedNavigation.selectionAncestry ? [boundedNavigation.selectionAncestry] : []]
          .flatMap((page) => page.entries.map(({ row }) => threadSummaryIdentityKey(row))),
        // An active exact selection read that has not delivered its first page
        // yet (for example right after a lens switch) must not let an unrelated
        // collection refresh drop the selected row for one frame before the
        // exact page lands and restores it.
        ...[...boundedNavigation.resources.values()]
          .filter((resource) => !resource.state.page && !resource.state.error && resource.state.request.query.kind === "exact")
          .flatMap((resource) => resource.state.request.query.kind === "exact"
            ? resource.state.request.query.identities.map((ref) => navigationThreadSelectionKey(ref)) : []),
      ]);
      const hasLoadingCollection = resources.some((resource) =>
        (!resource.state.page || resource.restoredFromCache)
        && !resource.state.error
        && (resource.state.request.query.kind === "lens"
          || resource.state.request.query.kind === "directory"
          || resource.state.request.query.kind === "children"));
      // Acceptance must publish even when reconciliation retains every row
      // and the loading flags are unchanged after a batched refresh.
      setAcceptedPages(pages);
      acceptedDefaultsRef.current = launchpadConfiguration.value;
      acceptedDraftHydrationRef.current = draftStore?.hydrationVersion;
      directoryGit.retain(directoryRows, getLaunchpadSelectionDirectoryKey(selectedItemKeyRef.current));
      // A directory that left the list needs no record of its last patch.
      for (const key of directoryPatchReadsRef.current.keys()) {
        if (!directoryRows.has(key)) directoryPatchReadsRef.current.delete(key);
      }
      const changedResourceIdSet = new Set(changedPages.map(([id]) => id));
      const acceptedResourceIdSet = new Set(pages.keys());
      const applyOptimisticOverlay = optimisticOverlayRef.current?.captureFoldApplier(
        boundedNavigation.resources,
        changedResourceIdSet,
      );
      optimisticOverlayRef.current?.reconcileAcceptedResources(
        boundedNavigation.resources,
        changedResourceIdSet,
        acceptedResourceIdSet,
      );
      const retainedMoveFencedKeys = optimisticOverlayRef.current?.retainedMoveFencedKeys();
      setState((current) => {
        const previousOwner = current.rows?.federationTarget?.scope === "remote" ? current.rows.federationTarget.instanceId : undefined;
        const currentOwner = rendererFederationTarget?.scope === "remote" ? rendererFederationTarget.instanceId : undefined;
        const sameOwner = previousOwner === currentOwner;
        // Unchanged resource pages must not roll back canonical row events or
        // resurrect tombstones when another resource finishes loading. While a
        // newly demanded collection on the same owner has not delivered its
        // first page yet, defer pruning so shared rows never drop for a frame
        // before that collection lands and restores them.
        const threadRows = new Map(
          [...current.rows?.threadRows ?? []].filter(
            ([key]) =>
              !suppressedArchivedThreadKeysRef.current.has(key)
              && ((sameOwner && hasLoadingCollection)
                || retainedKeys.has(key)
                || Boolean(retainedMoveFencedKeys?.has(key))),
          ),
        );
        // Local query resources own viewer pin ranks. Remote exact context
        // supplies thread metadata but cannot import the owner's pin order.
        const orderedPages = [...changedPages].sort(([left], [right]) =>
          Number(boundedNavigation.resources.get(left)?.state.request.federationTarget?.scope !== "remote")
          - Number(boundedNavigation.resources.get(right)?.state.request.federationTarget?.scope !== "remote"));
        const remoteContextKeys = new Set([...boundedNavigation.resources.values()]
          .filter((resource) => resource.state.request.federationTarget?.scope === "remote")
          .flatMap((resource) => [
            ...(resource.state.page?.entries.map(({ row }) => threadSummaryIdentityKey(row)) ?? []),
            // The owner read may still be loading after a selection changes
            // its query membership. A viewer mount is not authoritative for
            // owner metadata during that gap; retain the last owner row.
            ...(resource.state.request.query.kind === "exact"
              ? resource.state.request.query.identities.map((ref) => navigationThreadSelectionKey(ref)) : []),
          ]));
        const heldEntries = new Map(orderedPages.flatMap(([id, page]) => page.coverage.state === "degraded"
          ? [[id, new Set(acceptedPages.get(id)?.entries)] as const] : []));
        for (const [id, page] of orderedPages) for (const entry of page.entries) {
          const { row, placement, siblingOrder } = entry;
          const key = threadSummaryIdentityKey(row);
          const ownerPage = boundedNavigation.resources.get(id)?.state.request.federationTarget?.scope === "remote";
          const previous = threadRows.get(key);
          if (previous && heldEntries.get(id)?.has(entry)) continue;
          const observationKey = (ownerPage ? "owner:" : "local:") + key;
          const latest = observations.get(observationKey);
          if (latest && navigationPagePredates(page, latest)) continue;
          // Restoring a selection or lens reuses its cached range while a
          // fresh read runs. That range supplies membership, not newer row
          // metadata: it must not roll a live PR chip back to an old status.
          if (previous && boundedNavigation.resources.get(id)?.restoredFromCache) continue;
          let presentedRow: NavigationPresentedThread = rendererFederationTarget?.scope !== "remote" && row.ref.ownerInstanceId
            ? ownerPage ? { ...row, pinnedRank: previous?.pinnedRank,
                ownerOrdinaryChildCount: row.ordinaryChildCount, viewerChildCount: previous?.viewerChildCount,
                ordinaryChildCount: row.ordinaryChildCount + (previous?.viewerChildCount ?? 0) }
              : previous && remoteContextKeys.has(key) ? { ...previous, pinnedRank: row.pinnedRank,
                viewerChildCount: row.viewerChildCount,
                ordinaryChildCount: (previous.ownerOrdinaryChildCount ?? 0) + (row.viewerChildCount ?? 0) } : row
            : row;
          const scoped = projectChildCounts.get(page.ownerEpoch)?.get(observationKey);
          if (scoped && page.observation === scoped.page.observation
            && boundedNavigation.resources.get(id)?.state.request.query.kind === "exact"
            && (!row.ref.ownerInstanceId || currentOwner)) {
            // Exact rows can count children outside the disclosed project.
            presentedRow = { ...presentedRow, ordinaryChildCount: scoped.count };
          }
          // Exact batches turn over when selection or loaded membership
          // changes. Their last accepted sibling positions are row metadata:
          // retain them with the admitted row, not with the transport lease.
          // A new owner observation replaces (or withdraws) that metadata.
          // Directory ancestry can stop before a native parent that belongs
          // to another owner project; the row still carries that relationship.
          const siblingParent = placement.kind === "child" ? placement.parent : row.parentThreadId
            ? { backend: row.parentThreadBackend ?? row.source, threadId: row.parentThreadId,
                ownerInstanceId: row.parentThreadInstanceId ?? row.ref.ownerInstanceId } : undefined;
          const ownerSiblingPosition = ownerPage && boundedNavigation.resources.get(id)?.state.request.query.kind === "exact"
            ? siblingParent && siblingOrder !== undefined
              ? { parentKey: navigationThreadSelectionKey(siblingParent), position: siblingOrder } : null
            : previous?.ownerSiblingPosition;
          if (ownerSiblingPosition !== undefined) presentedRow = { ...presentedRow, ownerSiblingPosition };
          const observedName = threadNameObservationsRef.current.get(key);
          if (observedName) {
            if (row.title === observedName.threadName && row.titleSource === observedName.titleSource) {
              threadNameObservationsRef.current.delete(key);
            } else {
              presentedRow = { ...presentedRow, title: observedName.threadName, titleSource: observedName.titleSource };
            }
          }
          if (applyOptimisticOverlay) {
            presentedRow = applyOptimisticOverlay(key, presentedRow, id);
          }
          if (!suppressedArchivedThreadKeysRef.current.has(key)) threadRows.set(key, presentedRow);
        }
        for (const key of suppressedArchivedThreadKeysRef.current) threadRows.delete(key);
        const nextDirectoryRows = new Map(directoryRows);
        const selectedDirectoryKey = getLaunchpadSelectionDirectoryKey(selectedItemKeyRef.current);
        if (selectedDirectoryKey && sameOwner && !removedDirectoryKeysRef.current.has(selectedDirectoryKey)) {
          const previous = current.rows?.directoryRows.get(selectedDirectoryKey);
          const descriptor = nextDirectoryRows.get(selectedDirectoryKey);
          if (previous) nextDirectoryRows.set(selectedDirectoryKey, descriptor ? { ...previous, ...descriptor } : previous);
        }
        // A command or canonical event patches a directory's pin and
        // disclosure between reads. A page that did not change in this pass
        // predates that patch, so another page landing must not rebuild the
        // directory from it: that showed a removed pin again until the index
        // re-read landed.
        if (previousOwner === currentOwner) {
          for (const [key, directory] of nextDirectoryRows) {
            const previous = current.rows?.directoryRows.get(key);
            const gitStatus = gitObservations.get(key);
            if (!previous) {
              if (gitStatus) nextDirectoryRows.set(key, { ...directory, gitStatus });
              continue;
            }
            const observed = changedDirectoryFields.get(key);
            nextDirectoryRows.set(key, { ...directory,
              gitStatus: gitStatus ? withDirectoryGitDetails(gitStatus, previous.gitStatus) : previous.gitStatus,
              pinnedRank: !observed || pendingDirectoryPins.has(key) ? previous.pinnedRank : observed.pinnedRank,
              directoryThreadsCollapsed: observed ? observed.directoryThreadsCollapsed : previous.directoryThreadsCollapsed,
              forgeAutomation: observed ? observed.forgeAutomation : previous.forgeAutomation });
          }
        }
        const next: NavigationLoadedRows = { threadRows, directoryRows: nextDirectoryRows,
          launchpadDefaults: launchpadConfiguration.value?.defaults, federationTarget: rendererFederationTarget };
        const reconciled = reconcileLoadedNavigationRows(current.rows, next);
        if (!prChipLocationIndexRef.current || !samePrChipMembership(prChipLocationIndexRef.current.snapshot, reconciled)) {
          prChipLocationIndexRef.current = buildPrChipLocationIndex(reconciled);
        }
        const startupSelectionSettled = primary.length > 0 && primary.every((resource) => pages.get(resource.id)?.coverage.state === "complete");
        if (current.rows === reconciled && current.loading === loading && current.refreshing === refreshing
          && current.error === error && current.startupSelectionSettled === startupSelectionSettled) return current;
        if (reconciled !== current.rows) {
          rowMutationMetaRef.current.set(reconciled, {
            trigger: changedPagesTrigger,
            restoredFromCache: changedPagesAllRestoredFromCache,
          });
        }
        return { loading, refreshing, error, rows: reconciled, startupSelectionSettled };
      });
    } else {
      if (optimisticOverlayRef.current?.hasActiveFences()) {
        const acceptedResourceIdSet = new Set(pages.keys());
        optimisticOverlayRef.current.reconcileAcceptedResources(
          boundedNavigation.resources,
          new Set(),
          acceptedResourceIdSet,
        );
      }
      setState((current) => current.loading === loading && current.refreshing === refreshing && current.error === error
        ? current : { ...current, loading, refreshing, error });
    }
  }, [acceptedPages, contextWindows, boundedNavigation.resources, boundedNavigation.selectionAncestry, boundedNavigation.directories, boundedNavigation.admissionError, boundedNavigation.connectionError, directoryGit, launchpadConfiguration.directoryGitOrder, launchpadConfiguration.value, rendererFederationTarget, enabled, browseMode, draftStore, getLaunchpadSelectionDirectoryKey]);
  // Observe wiggle and stale-read transitions on committed renders only (never
  // inside the setState updater, which React StrictMode invokes twice) and
  // include owner-switch frames so pending drops reset across owner boundaries.
  const previousWiggleRowsRef = useRef<NavigationLoadedRows | undefined>(undefined);
  useEffect(() => {
    const nextRows = state.rows;
    if (!nextRows) {
      previousWiggleRowsRef.current = undefined;
      return;
    }
    const previousRows = previousWiggleRowsRef.current;
    if (previousRows === nextRows) return;
    previousWiggleRowsRef.current = nextRows;
    const meta = rowMutationMetaRef.current.get(nextRows);
    observeNavigationLoadedRowWiggles(previousRows, nextRows, meta?.trigger, browseMode);
    observeNavigationLoadedRowStaleReads(previousRows, nextRows, {
      restoredFromCache: meta?.restoredFromCache ?? false,
      trigger: meta?.trigger,
    });
  }, [state.rows, browseMode]);
  // The effect above folds a landed page into the rows, so a render in which
  // a page lands still shows the rows from before it. In that render the page
  // is not stale, yet nothing built from the rows reflects it. A selection's
  // exact page can even hold an older copy of its directory than the index,
  // so the rows can briefly show a pin the owner has already removed.
  const pagesAwaitingRows = useMemo(() => [...boundedNavigation.resources]
    .filter(([id, resource]) => resource.state.page && acceptedPages.get(id) !== resource.state.page)
    .map(([id]) => id), [boundedNavigation.resources, acceptedPages]);

  useLayoutEffect(() => {
    const ownerKeys = new Map<string, string>();
    const parentKeysByThreadKey = new Map<string, string>();
    const directoryKeysByThreadKey = new Map<string, string>();
    const resolveDirectoryHome = indexStartingThreadHomes(boundedNavigation.directories, rendererFederationTarget);
    for (const row of pendingThreadStartRowList) {
      if (row.awaitingCollection && row.threadKey) {
        ownerKeys.set(row.operationId, row.threadKey);
        if (row.parentThreadKey) parentKeysByThreadKey.set(row.threadKey, row.parentThreadKey);
        const home = resolveDirectoryHome(row) ?? (row.directoryKey || undefined);
        if (home) directoryKeysByThreadKey.set(row.threadKey, home);
      }
    }
    for (const row of landingLaunchpadRows) {
      if (row.threadKey) {
        if (row.parentThreadKey) parentKeysByThreadKey.set(row.threadKey, row.parentThreadKey);
        const home = resolveDirectoryHome(row) ?? (row.directoryKey || undefined);
        if (home) directoryKeysByThreadKey.set(row.threadKey, home);
      }
    }
    if (!ownerKeys.size && !landingLaunchpadRows.length) return;
    const keys = new Set([...ownerKeys.values(), ...landingLaunchpadRows.flatMap(({ threadKey }) => threadKey ?? [])]);
    const admitted = settledStartingThreadKeys(keys, {
      browseMode: shownBrowseMode, attentionScope: shownBrowseMode === "attention" ? attentionScope : undefined,
      resources: boundedNavigation.resources, acceptedPages, loadedRows: state.rows?.threadRows, archivedThreadKeys,
      parentKeysByThreadKey, directoryKeysByThreadKey, localInstanceId: localFederationInstanceId,
    });
    if (admitted.size === 0) return;
    const retired = retiredPendingThreadStartIdsRef.current;
    for (const [startId, key] of ownerKeys) if (admitted.has(key)) retired.add(startId);
    if (ownerKeys.size) {
      setPendingThreadStarts((current) => current.filter(({ start }) => !retired.has(start.startId)));
    }
    if (landingLaunchpadRows.length) {
      setLandingLaunchpadRows((current) => current.filter(({ threadKey }) => !threadKey || !admitted.has(threadKey)));
    }
  }, [acceptedPages, archivedThreadKeys, attentionScope, boundedNavigation.directories, boundedNavigation.resources, landingLaunchpadRows, localFederationInstanceId, pendingThreadStartRowList, rendererFederationTarget, shownBrowseMode, state.rows?.threadRows]);

  // A landed start whose thread never reaches this view (it lands in a
  // collapsed section, Settled, or under a filter) is never admitted above.
  // Once its owner is done, stop holding its slot after a bounded grace so
  // the row cannot stay Starting indefinitely.
  const [collectionGraceTick, setCollectionGraceTick] = useState(0);
  useEffect(() => {
    if (!pendingThreadStarts.length && !landingLaunchpadRows.length) return;
    const now = performance.now();
    const starts = expireUncollectedStarts(pendingThreadStarts, pendingThreadStartAwaitingSince, now);
    const landings = expireUncollectedStarts(landingLaunchpadRows, (row) => row.landedAt, now);
    if (starts.expired.length) {
      const retired = retiredPendingThreadStartIdsRef.current;
      for (const { start } of starts.expired) retired.add(start.startId);
      setPendingThreadStarts((current) => current.filter(({ start }) => !retired.has(start.startId)));
    }
    if (landings.expired.length) {
      const expired = new Set(landings.expired);
      setLandingLaunchpadRows((current) => current.filter((row) => !expired.has(row)));
    }
    const deadlines = [starts.nextDeadline, landings.nextDeadline].filter((deadline) => deadline !== undefined);
    if (!deadlines.length) return;
    const timer = setTimeout(() => setCollectionGraceTick((tick) => tick + 1), Math.max(0, Math.min(...deadlines) - now));
    return () => clearTimeout(timer);
  }, [collectionGraceTick, landingLaunchpadRows, pendingThreadStarts]);

  useLayoutEffect(() => {
    if (!state.refreshing && !pagesAwaitingRows.length) contextWindows.settlePages(state.rows?.threadRows);
  }, [contextWindows, pagesAwaitingRows, state.refreshing, state.rows?.threadRows]);

  const performRefresh = useCallback(async (
    preferredSelectionKey?: string, preferredOptimisticThread?: NavigationThreadSummary, forcePreferredSelection = false,
    options?: NavigationRefreshOptions & { selectionEpoch?: number },
  ): Promise<void> => {
    const selectionCurrent = options?.selectionEpoch === undefined
      || options.selectionEpoch === selectionEpochRef.current;
    if (preferredOptimisticThread && selectionCurrent) setOptimisticThread(preferredOptimisticThread);
    if (preferredSelectionKey && selectionCurrent) {
      setSelectedItemKey((current) => forcePreferredSelection || !current ? preferredSelectionKey : current);
    }
    await refreshBoundedNavigation(options?.owners, options?.invalidatedOnly === true, options?.diagnosticCause,
      options?.diagnosticTrigger, options?.includeDirectoryIndex, true);
  }, [refreshBoundedNavigation, setSelectedItemKey]);

  const refresh = useCallback(
    async (
      preferredSelectionKey?: string,
      preferredOptimisticThread?: NavigationThreadSummary,
      forcePreferredSelection = false,
      options?: NavigationRefreshOptions
    ): Promise<void> => {
      const initialRequest = {
        diagnosticCause: options?.diagnosticCause,
        diagnosticTrigger: options?.diagnosticTrigger,
        includeDirectoryIndex: options?.includeDirectoryIndex,
        forcePreferredSelection,
        preferredOptimisticThread,
        preferredSelectionKey,
        selectionEpoch: selectionEpochRef.current,
        owners: options?.owners,
        invalidatedOnly: options?.invalidatedOnly === true,
      };

      if (refreshInFlightRef.current) {
        const queued = queuedRefreshRef.current;
        queuedRefreshRef.current = { ...initialRequest,
          includeDirectoryIndex: initialRequest.includeDirectoryIndex || queued?.includeDirectoryIndex,
          invalidatedOnly: initialRequest.invalidatedOnly && (!queued || queued.invalidatedOnly === true), owners: queued
          ? mergeNavigationRefreshOwners(queued.owners, initialRequest.owners) : initialRequest.owners };
        return refreshCompletionRef.current;
      }

      refreshInFlightRef.current = true;
      let complete!: () => void;
      let fail!: (error: unknown) => void;
      const completion = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
      // The initiating caller owns the outer async result; concurrent callers
      // join this same completion, including the coalesced follow-up wave.
      void completion.catch(() => undefined);
      refreshCompletionRef.current = completion;
      let nextRequest: typeof initialRequest | undefined = initialRequest;

      try {
        while (nextRequest) {
          queuedRefreshRef.current = undefined;
          await performRefresh(
            nextRequest.preferredSelectionKey,
            nextRequest.preferredOptimisticThread,
            nextRequest.forcePreferredSelection,
            {
              diagnosticCause: nextRequest.diagnosticCause,
              diagnosticTrigger: nextRequest.diagnosticTrigger,
              includeDirectoryIndex: nextRequest.includeDirectoryIndex,
              selectionEpoch: nextRequest.selectionEpoch,
              owners: nextRequest.owners,
              invalidatedOnly: nextRequest.invalidatedOnly,
            }
          );
          nextRequest = queuedRefreshRef.current;
        }
      } catch (error) {
        fail(error);
        throw error;
      } finally {
        refreshInFlightRef.current = false;
        refreshCompletionRef.current = undefined;
        complete();
      }
    },
    [performRefresh]
  );
  const refreshNavigation = useCallback(async (
    caller: NavigationRefreshCaller = "navigation/refresh", pinPublication?: RemoteThreadPinPublication,
  ): Promise<void> => {
    // The receipt can establish discovery even before the broadcast arrives.
    // Both use the same fence, and a settled publication needs no second wave.
    const owners: FederationTarget[] | undefined = pinPublication ? [{ scope: "local" }] : undefined;
    if (pinPublication) invalidateNavigation(owners, { backend: pinPublication.backend, notification: {
      method: "navigation/remoteThreadPins/changed", params: pinPublication,
    } });
    await refresh(undefined, undefined, false, { diagnosticTrigger: caller, owners,
      invalidatedOnly: Boolean(pinPublication) || caller === "action/remote-pin-remove" });
    await Promise.all([refreshSelectedThreadConfiguration(), refreshSelectedLaunchpadConfiguration()]);
  }, [invalidateNavigation, refresh, refreshSelectedThreadConfiguration, refreshSelectedLaunchpadConfiguration]);
  const refreshThreadMetadata = useCallback(async (thread: NavigationThreadSummary): Promise<void> => {
    const target = thread.federation?.ref.target ?? rendererFederationTarget;
    const owners: FederationTarget[] = [target ?? { scope: "local" }];
    if (target?.scope === "remote" && rendererFederationTarget?.scope !== "remote") owners.push({ scope: "local" });
    // PR discovery may finish after selection moved. Revalidate the request's
    // original identity, including off-page descriptor/count dependencies.
    invalidateNavigation(owners, { backend: thread.source, federationTarget: target, notification: {
      method: "navigation/invalidated", params: { sourceMethod: "thread/pullRequests/updated", threadId: thread.id },
    } });
    await refresh(undefined, undefined, false, { owners, invalidatedOnly: true,
      diagnosticTrigger: "action/pull-request-refresh" });
  }, [invalidateNavigation, refresh, rendererFederationTarget]);

  const takePendingDirectoryGitStatus = useCallback(
    (directoryKey: string): NavigationDirectoryGitStatus | null | undefined => {
      if (!pendingDirectoryGitStatusRef.current.has(directoryKey)) {
        return undefined;
      }
      const gitStatus = pendingDirectoryGitStatusRef.current.get(directoryKey);
      pendingDirectoryGitStatusRef.current.delete(directoryKey);
      return gitStatus ?? null;
    },
    [],
  );

  const scheduleRefresh = useCallback(
    (options?: NavigationRefreshOptions): void => {
      const owners = options?.owners ?? [readRendererFederationTarget() ?? { scope: "local" }];
      const scheduled = scheduledRefreshRef.current;
      scheduledRefreshRef.current = {
        diagnosticCause: options?.diagnosticCause ?? scheduled?.diagnosticCause,
        diagnosticTrigger: options?.diagnosticTrigger ?? scheduled?.diagnosticTrigger,
        includeDirectoryIndex: options?.includeDirectoryIndex || scheduled?.includeDirectoryIndex,
        invalidatedOnly: options?.invalidatedOnly === true && (!scheduled || scheduled.invalidatedOnly === true),
        owners: scheduled ? mergeNavigationRefreshOwners(scheduled.owners, owners) : owners,
      };

      if (scheduledRefreshTaskRef.current !== undefined) {
        return;
      }

      scheduledRefreshTaskRef.current = scheduleNavigationRefresh(() => {
        scheduledRefreshTaskRef.current = undefined;
        const nextRequest = scheduledRefreshRef.current;
        scheduledRefreshRef.current = undefined;
        // The page controller already joins queued and in-flight reads.
        // Scheduled observations don't need the mutation receipt queue.
        if (nextRequest) void refreshBoundedNavigation(nextRequest.owners, nextRequest.invalidatedOnly,
          nextRequest.diagnosticCause, nextRequest.diagnosticTrigger, nextRequest.includeDirectoryIndex);
      });
    },
    [refreshBoundedNavigation, scheduleNavigationRefresh]
  );

  const markNavigationActivity = useCallback(
    (options: { refreshOnIdleResume?: boolean } = {}): void => {
      const wasIdle = backgroundRefreshIdleRef.current;
      lastNavigationActivityAtRef.current = Date.now();
      backgroundRefreshIdleRef.current = false;

      if (!wasIdle || options.refreshOnIdleResume === false) {
        return;
      }

      if (
        !enabled ||
        !desktopApi?.getNavigationQueryPage ||
        !isRendererViewVisible()
      ) {
        return;
      }

      scheduleRefresh();
    },
    [
      desktopApi?.getNavigationQueryPage,
      enabled,
      scheduleRefresh,
    ]
  );

  useEffect(() => {
    return () => {
      if (scheduledRefreshTaskRef.current !== undefined) {
        scheduledRefreshTaskRef.current();
        scheduledRefreshTaskRef.current = undefined;
        scheduledRefreshRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const updateForegroundState = () => {
      setViewForeground(isRendererViewForeground());
      setViewVisible(isRendererViewVisible());
    };

    updateForegroundState();
    window.addEventListener("focus", updateForegroundState);
    window.addEventListener("blur", updateForegroundState);
    document.addEventListener("visibilitychange", updateForegroundState);

    return () => {
      window.removeEventListener("focus", updateForegroundState);
      window.removeEventListener("blur", updateForegroundState);
      document.removeEventListener("visibilitychange", updateForegroundState);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const handleNavigationActivity = () => {
      markNavigationActivity();
    };

    for (const eventName of NAVIGATION_ACTIVITY_EVENTS) {
      window.addEventListener(eventName, handleNavigationActivity, { capture: true });
    }

    return () => {
      for (const eventName of NAVIGATION_ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, handleNavigationActivity, {
          capture: true,
        });
      }
    };
  }, [markNavigationActivity]);

  useEffect(() => {
    if (
      !enabled ||
      !desktopApi?.getNavigationQueryPage ||
      !viewVisible
    ) {
      return;
    }

    const timer = setInterval(() => {
      const idleMs = Date.now() - lastNavigationActivityAtRef.current;
      if (idleMs >= NAVIGATION_BACKGROUND_REFRESH_IDLE_AFTER_MS) {
        backgroundRefreshIdleRef.current = true;
        return;
      }

      scheduleRefresh({ diagnosticCause: "timer" });
    }, NAVIGATION_BACKGROUND_REFRESH_INTERVAL_MS);

    return () => {
      clearInterval(timer);
    };
  }, [
    desktopApi?.getNavigationQueryPage,
    enabled,
    scheduleRefresh,
    viewVisible,
  ]);

  useEffect(() => {
    if (!enabled || !desktopApi?.onWindowFocus) {
      return;
    }

    return desktopApi.onWindowFocus(() => {
      markNavigationActivity({ refreshOnIdleResume: false });
      scheduleRefresh();
    });
  }, [
    desktopApi,
    enabled,
    markNavigationActivity,
    scheduleRefresh,
  ]);

  useEffect(() => {
    if (!enabled || !desktopApi?.onAgentEvent) {
      return;
    }

    const applyNavigationState = setState;
    return desktopApi.onAgentEvent((event) => {
      const eventTrigger = navigationDiagnosticTrigger(event);
      const setState: typeof applyNavigationState = (update) => {
        applyNavigationState((current) => {
          const next = typeof update === "function" ? update(current) : update;
          if (next !== current && next.rows && next.rows !== current.rows) {
            rowMutationMetaRef.current.set(next.rows, {
              trigger: eventTrigger,
              restoredFromCache: false,
            });
          }
          return next;
        });
      };
      const windowTarget = readRendererFederationTarget();
      const method = event.notification.method as string;
      const owners: FederationTarget[] = [event.federationTarget ?? { scope: "local" }];
      if (event.federationTarget?.scope === "remote" && windowTarget?.scope !== "remote") owners.push({ scope: "local" });
      const scheduleEventRefresh = () => {
        if (archiveRefreshBatchesRef.current > 0
          && (method === "thread/archived" || method === "navigation/remoteThreadPins/changed")) {
          // Archive replies and their notifications are one sidebar action.
          // Keep invalidation and row patches immediate; read these owners
          // with the action's final refresh, including any concurrent archive.
          for (const owner of owners) archiveEventRefreshOwnersRef.current.set(JSON.stringify(owner), owner);
          return;
        }
        scheduleRefresh({ owners,
          invalidatedOnly: navigationQueryEventRequiresRefresh(method, event.notification.params) });
      };
      if (federationTargetsEqual(event.federationTarget, windowTarget) && navigationQueryEventRequiresRefresh(method, event.notification.params)) {
        invalidateNavigation(owners, event);
        // These notifications contain the complete replacement for every
        // affected chip. Keep the patched baseline stale for the next query,
        // without reading a new page for each working-state probe.
        if (method !== "navigation/threadGitWorkingState/updated" && method !== "navigation/directoryGitStatus/updated") {
          scheduleEventRefresh();
        }
      }
      if (event.notification.method === "thread/contextWindow/updated" || event.notification.method === "thread/tokenUsage/updated") {
        if (windowTarget && !federationTargetsEqual(event.federationTarget, windowTarget)) return;
        const notification = event.notification;
        const key = event.federationTarget?.scope === "remote"
          ? agentEventThreadIdentityKey(event, notification.params.threadId)
          : buildThreadIdentityKey(event.backend, notification.params.threadId);
        contextWindows.observe(key, event.backend, notification, stateRef.current.rows?.threadRows.get(key)?.contextWindow);
        return;
      }
      if (method === "thread/start/pending") {
        // This machine's starts, drawn only in a window listing this machine.
        if (event.federationTarget || (windowTarget && isRemoteFederationTarget(windowTarget))) return;
        const report = event.notification.params as PendingThreadStartReport;
        const startId = report.start.startId;
        const retired = retiredPendingThreadStartIdsRef.current;
        if (retired.has(startId)) return;
        if (report.phase === "ended") {
          if (report.createdThreadId && report.setupFailure) {
            const threadKey = buildThreadIdentityKey(report.start.backend, report.createdThreadId);
            const setupFailure = report.setupFailure;
            setPendingThreadStartFailures((current) => new Map(current).set(threadKey, setupFailure));
          }
          const destination = report.createdThreadId
            ? buildThreadIdentityKey(report.start.backend, report.createdThreadId)
            : report.start.progressThread && buildThreadIdentityKey(report.start.progressThread.backend, report.start.progressThread.threadId);
          setSelectedItemKey((current) => current === pendingThreadStartSelectionKey(startId) ? destination : current);
          if (!report.createdThreadId) {
            retired.add(startId);
            setPendingThreadStarts((current) => retirePendingThreadStart(current, startId));
            return;
          }
        }
        const receivedAt = performance.now();
        setPendingThreadStarts((current) => applyPendingThreadStartReport(current, report, retired, receivedAt));
        if (report.phase !== "ended") return;
        void refresh(undefined, undefined, false, {
          invalidatedOnly: true, includeDirectoryIndex: true, diagnosticTrigger: "event/thread-start-ended",
        }).catch((error: unknown) => console.warn("Refreshing a newly started thread failed.", error));
        return;
      }
      if (method === "navigation/thread/seen" && federationTargetsEqual(event.federationTarget, windowTarget)) {
        const params = event.notification.params as { threadId: string; seenUpdatedAt?: number };
        const threadKey = buildNavigationThreadOverlayKey({
          backend: event.backend,
          federationTarget: event.federationTarget,
          threadId: params.threadId,
        });
        const existingThread = stateRef.current.rows?.threadRows.get(threadKey);
        const marksUnread = Boolean(
          optimisticOverlayRef.current?.hasUnreadSeenFence(threadKey, params.seenUpdatedAt)
          || (params.seenUpdatedAt !== undefined
            && existingThread?.updatedAt !== undefined
            && existingThread.updatedAt > params.seenUpdatedAt),
        );
        optimisticOverlayRef.current?.recordEventPatch(
          threadKey,
          marksUnread
            ? { field: "seen", inInbox: true, seenUpdatedAt: params.seenUpdatedAt }
            : {
                field: "seen",
                inInbox: false,
                seenUpdatedAt: params.seenUpdatedAt,
                lastSeenAt: Math.max(Date.now(), existingThread?.snoozedUntil ?? 0),
              },
          snapshotReadSequences(),
        );
        setState((current) => {
          const rows = markThreadSeenInLoadedRows(current.rows, {
            backend: event.backend, federationTarget: event.federationTarget, ...params,
          });
          return rows === current.rows ? current : { ...current, rows };
        });
        return;
      }
      if (method === "navigation/directory/seen") {
        scheduleEventRefresh();
        return;
      }
      if (method === "navigation/directory/removed") {
        scheduleEventRefresh();
        return;
      }
      // A peer's row-state events carry its own remote target, which never
      // matches the main window's absent target — yet this window
      // hosts that peer's threads as viewer-side remote pins. Let row-state
      // and lifecycle updates past the target filter and into their
      // origin-scoped appliers below.
      //
      // Safe against duelling monitors: the main process drops a peer
      // observation for any PR this instance monitors itself, so whatever
      // arrives here has no local poller to contradict. When we do own the
      // PR, our own local event patches the pinned row instead — status
      // updates match by prKey across every thread in the snapshot.
      const remoteThreadStatePassthrough =
        !windowTarget
        && Boolean(event.federationTarget)
        && (method === "navigation/invalidated"
          || method === "federation/eventStream/changed"
          || method === "pullRequest/status/updated"
          || method === "thread/agent/updated"
          || method === "thread/modelSettings/updated"
          || method === "thread/acpRuntime/updated"
          || method === "thread/codexEnvironment/updated"
          || method === "thread/executionMode/updated"
          || method === "thread/executionMode/queued"
          || method === "thread/executionMode/queueCleared"
          || method === "thread/archived"
          || method === "thread/unarchived"
          || method === "thread/name/updated"
          || method === "thread/pullRequests/updated"
          || method === "thread/reactions/updated"
          || method === "thread/lock/updated"
          || method === "thread/checkoutHibernation/updated"
          || method === "thread/prAutoDispatch/pendingUpdated"
          || method === "thread/prAutoDispatch/updated"
          || method === "thread/status/changed"
          || method === "thread/subAgents/updated"
          || method === "turn/cancelled"
          || method === "turn/completed"
          || method === "turn/failed"
          || method === "thread/parent/set"
          || method === "thread/parent/cleared"
          || method === "thread/subthreadOrder/updated"
          || method === "thread/subthreadsCollapsed/updated"
          || method === "thread/settled/updated"
          || method === "thread/snooze/updated");
      if (remoteThreadStatePassthrough && navigationQueryEventRequiresRefresh(method, event.notification.params)) {
        // Viewer pages also contain mounted remote identities. A peer event
        // invalidates their in-flight baseline before its canonical patch lands.
        invalidateNavigation(owners, event);
        scheduleEventRefresh();
      }
      if (
        !remoteThreadStatePassthrough
        && !federationTargetsEqual(event.federationTarget, windowTarget)
      ) {
        // Peer-status events are stamped with the peer's own remote target,
        // which never matches the main window's (absent) window target. The
        // main window still hosts that peer's threads via viewer-side remote
        // pins, so let those events through to dim/refresh the pinned rows.
        if (method !== "federation/peerStatus/changed" || windowTarget) {
          return;
        }
        const params = event.notification.params as {
          instanceId: string;
          status: string;
        };
        const status = params.status as FederationPeerSummary["status"];
        markNavigationActivity({ refreshOnIdleResume: false });
        if (params.status === "connected") {
          // The pinned rows stay dimmed until this refresh restamps them.
          // The dimming was patched here, not read, so an owner whose
          // revision did not move would answer `unchanged` and keep it.
          // Invalidating first makes every page read in full.
          invalidateNavigation(owners, event);
          scheduleRefresh({ owners, invalidatedOnly: true });
          return;
        }
        setState((current) => ({
          ...current,
          rows: applyFederationPeerStatusUpdate(
            current.rows,
            params.instanceId,
            status,
          ),
        }));
        return;
      }

      markNavigationActivity({ refreshOnIdleResume: false });
      if (method === "navigation/providerThreads/refreshed") {
        // Startup served the durable provider snapshot first. The background
        // revalidation has now populated the registry caches, so consume that
        // publication without forcing a second provider walk.
        scheduleEventRefresh();
        return;
      }
      if (method === "navigation/remoteThreadPins/changed") {
        // Viewer-side pin membership or rank changed (possibly in another
        // window) — the merged snapshot is the source of truth for the row
        // set, so refresh rather than patch.
        scheduleEventRefresh();
        return;
      }
      if (method === "federation/peerStatus/changed") {
        const params = event.notification.params as {
          instanceId: string;
          status: string;
          unavailableReason?: string;
        };
        const status = params.status as FederationPeerSummary["status"];
        if (params.status === "connected") {
          remotePeerDisconnectedRef.current = false;
          // The bounded window owns this remote connection lifetime and
          // resumes its resources exactly once, even for duplicate events.
          // Its read restamps the rows; until then they stay dimmed.
          return;
        }
        remotePeerDisconnectedRef.current = true;
        setState((current) => ({
          ...current,
          // Patch the live peer status onto the affected rows so surfaces
          // keyed off it (the remote terminal toggle) disable immediately
          // instead of waiting for the next snapshot refresh.
          rows: applyFederationPeerStatusUpdate(
            current.rows,
            params.instanceId,
            status,
          ),
          loading: false,
          refreshing: false,
          error: params.unavailableReason ??
            `${readRendererFederationLabel() ?? "The remote peer"} is ${params.status}.`,
        }));
        return;
      }
      if (method === "navigation/directoryGitStatus/updated") {
        const params = event.notification
          .params as NavigationDirectoryGitStatusUpdatedNotification["params"];
        const hasDirectoryNow = stateRef.current.rows?.directoryRows.has(params.directoryKey);
        if (!directoryGit.live(params, Boolean(hasDirectoryNow) || pendingPickedLaunchpadRef.current.has(params.directoryKey))) return;
        if (!hasDirectoryNow) {
          pendingDirectoryGitStatusRef.current.set(
            params.directoryKey,
            params.gitStatus,
          );
        }
        setState((current) => {
          if (!current.rows?.directoryRows.has(params.directoryKey)) {
            return current;
          }
          pendingDirectoryGitStatusRef.current.delete(params.directoryKey);
          return {
            ...current,
            rows: applyDirectoryGitStatusUpdate(current.rows, params),
          };
        });
        return;
      }

      if (method === "navigation/threadGitWorkingState/updated") {
        const params = event.notification
          .params as NavigationThreadGitWorkingStateUpdatedNotification["params"];
        setState((current) => ({
          ...current,
          rows: applyThreadGitWorkingStateUpdate(current.rows, params, event.federationTarget),
        }));
        return;
      }

      if (method === "navigation/threadDirectories/updated") {
        return;
      }

      if (method === "thread/pullRequests/updated") {
        const { threadId, prs } = event.notification.params as {
          threadId: string;
          prs: PrSummary[];
        };
        setState((current) => {
          const nextResponse = applyThreadPullRequestsUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            prs,
          });
          prChipLocationIndexRef.current = nextResponse
            ? buildPrChipLocationIndex(nextResponse)
            : undefined;
          if (nextResponse === current.rows) {
            return current;
          }
          return {
            ...current,
            rows: nextResponse,
          };
        });
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/lock/updated") {
        const { threadId, lock } = event.notification.params as {
          threadId: string;
          lock?: ThreadLock;
        };
        setState((current) => ({
          ...current,
          rows: updateThreadLockInLoadedRows(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            lock,
          }),
        }));
        return;
      }

      if (method === "thread/checkoutHibernation/updated") {
        const params = event.notification.params as Parameters<typeof applyCheckoutHibernationUpdate>[1];
        setState((current) => ({
          ...current,
          rows: updateThreadCheckoutHibernationInLoadedRows(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            params,
          }),
        }));
        return;
      }

      if (method === "thread/reactions/updated") {
        const { threadId, reactions } = event.notification.params as {
          threadId: string;
          reactions: string[];
        };
        const mutationKey = buildThreadReactionMutationKey(
          event.backend,
          threadId,
          event.federationTarget,
        );
        const pendingReactions =
          pendingThreadReactionsRef.current.get(mutationKey)?.pending;
        const effectiveReactions =
          pendingReactions && pendingReactions.length > 0
            ? applyPendingThreadReactions(reactions, pendingReactions)
            : reactions;
        const threadKey = buildNavigationThreadOverlayKey({
          backend: event.backend,
          federationTarget: event.federationTarget,
          threadId,
        });
        optimisticOverlayRef.current?.recordEventPatch(
          threadKey,
          { field: "reactions", reactions: effectiveReactions },
          snapshotReadSequences(),
        );
        setState((current) => ({
          ...current,
          rows: updateThreadReactionsInLoadedRows(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            reactions: effectiveReactions,
          }),
        }));
        return;
      }

      if (method === "pullRequest/status/updated") {
        const { pr } = event.notification.params as { pr: PrSummary };
        setState((current) => {
          const result = applyPullRequestStatusUpdate(current.rows, {
            pr,
            index: prChipLocationIndexRef.current,
          });
          prChipLocationIndexRef.current = result.index;
          if (result.snapshot === current.rows) {
            return current;
          }
          return {
            ...current,
            rows: result.snapshot,
          };
        });
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/status/changed") {
        const { threadId, status } = event.notification.params as {
          threadId: string;
          status?: { type?: string };
        };
        const threadStatus = status?.type;
        if (
          threadStatus !== "active"
          && threadStatus !== "idle"
          && threadStatus !== "notLoaded"
          && threadStatus !== "unknown"
        ) {
          return;
        }


        setState((current) => ({
          ...current,
          rows: applyThreadStatusUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            threadStatus,
          }),
        }));
        setOptimisticThread((current) =>
          current?.source === event.backend && current.id === threadId
            ? { ...current, threadStatus }
            : current
        );
        return;
      }

      if (method === "thread/name/updated") {
        const { threadId, threadName, titleSource } = event.notification
          .params as {
          threadId: string;
          threadName?: string;
          titleSource?: unknown;
        };
        const nextThreadName = threadName?.trim();
        if (!nextThreadName) {
          return;
        }
        // An emitter that knows the provenance says so; silence means an
        // operator rename, which is what this assumed for every rename before
        // the notification carried the field. Asserting `explicit` here is
        // what made a generated title suppress the placeholder-title paths in
        // `mergeHydratedThreadWithOptimisticTitle`.
        //
        // Normalized rather than trusted: federation forwards a peer's params
        // verbatim, so this is the one recorder reading another instance's
        // JSON. A value outside the union would match no snapshot row, and the
        // observation below retires by comparison — it would never retire, and
        // would re-pin this title on every refresh for the life of the hook.
        const nextTitleSource = normalizeRenamedTitleSource(titleSource);
        threadNameObservationsRef.current.set(
          agentEventThreadIdentityKey(event, threadId),
          { threadName: nextThreadName, titleSource: nextTitleSource },
        );
        setState((current) => ({
          ...current,
          rows: applyThreadNameUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            threadName: nextThreadName,
            titleSource: nextTitleSource,
          }),
        }));
        setOptimisticThread((current) => {
          if (!current || !agentEventMatchesThread(event, current, threadId)) {
            return current;
          }

          return {
            ...current,
            title: nextThreadName,
            titleSource: nextTitleSource,
          };
        });
        return;
      }

      if (method === "thread/rewound") {
        const { threadId, updatedAt } = event.notification.params as {
          threadId: string;
          updatedAt: number;
        };
        setState((current) => ({
          ...current,
          rows: applyThreadRewindUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            updatedAt,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? {
                ...current,
                threadStatus: "idle",
                updatedAt: Math.max(current.updatedAt ?? 0, updatedAt),
              }
            : current
        );
        scheduleEventRefresh();
        return;
      }

      if (method === "archiveCleanup/progress") {
        const progress = event.notification.params as ArchiveCleanupProgress;
        // A cleanup still running or queued is not lost, however long it
        // takes, even behind another archive's cleanups.
        if (progress.active.length > 0 || progress.queued > 0) archiveBatchReporters.touchAll();
        if (dismissedArchiveCleanupBatch.current === progress.batchId) return;
        if (progress.active.length === 0 && progress.queued === 0) {
          setArchiveCleanupProgress(undefined);
          return;
        }
        // The owner publishes progress as "codex" for every backend; the job
        // carries the archived thread's own.
        const jobKey = (job: ArchiveCleanupProgress["active"][number]) =>
          agentEventThreadIdentityKey({ ...event, backend: job.backend }, job.threadId);
        // The owner names each thread from its cache; this window's archive
        // context and loaded rows cover a thread the owner had not cached.
        const active = progress.active.map((job) => {
          if (job.threadTitle) return job;
          const key = jobKey(job);
          const threadTitle = archiveCleanupContexts.current.get(key)?.threadLink?.title
            ?? stateRef.current.rows?.threadRows.get(key)?.title;
          // An error context titles an untitled thread with its id.
          return threadTitle && threadTitle !== job.threadId ? { ...job, threadTitle } : job;
        });
        setArchiveCleanupProgress((current) => ({
          progress: { ...progress, active },
          slots: assignArchiveCleanupSlots(current?.progress.batchId === progress.batchId ? current.slots : [],
            active.map(archiveCleanupJobKey)),
          ownerKeys: active.map(jobKey),
        }));
        return;
      }

      if (method === "thread/archiveCleanup/completed") {
        const completion = event.notification.params as {
          threadId: string; archivedAt: number; cleanup: ArchiveThreadCleanupResult[]; error?: string; reporting?: "background";
          threadTitle?: string;
        };
        const background = completion.reporting === "background";
        const completedKey = agentEventThreadIdentityKey(event, completion.threadId);
        // One completion answers every batch waiting on this cleanup.
        const batchReporters = background ? [] : archiveBatchReporters.take(completedKey);
        if (batchReporters.length > 0) {
          const title = completion.threadTitle ?? archiveCleanupContexts.current.get(completedKey)?.threadLink?.title;
          archiveCleanupContexts.current.delete(completedKey);
          for (const batchReporter of batchReporters) {
            batchReporter.cleanupCompleted(completedKey, {
              cleanup: completion.cleanup,
              ...(completion.error ? { error: completion.error } : {}),
              thread: { id: completion.threadId, source: event.backend,
                ...(title && title !== completion.threadId ? { title } : {}),
                ...(event.federationTarget ? { federationTarget: event.federationTarget } : {}) },
            });
          }
          return;
        }
        const completedThread = stateRef.current.rows?.threadRows.get(completedKey)
          ?? { id: completion.threadId, source: event.backend };
        const context = archiveCleanupContexts.current.get(completedKey)
          ?? threadActionErrorContext(completedThread, event.federationTarget ?? readRendererFederationTarget());
        archiveCleanupContexts.current.delete(completedKey);
        const recorded = background && backgroundCleanupReport.record(event.backend, completion, context,
          (ref) => resolveBackgroundCleanupThread(ref, loadedThreadRows(stateRef.current.rows), windowTarget));
        if (recorded && backgroundCleanupReportTimer.current === undefined) {
          // A fixed window cannot be postponed indefinitely by a busy queue.
          // Stable identity also keeps the report out of transient toast history.
          backgroundCleanupReportTimer.current = window.setTimeout(() => {
            backgroundCleanupReportTimer.current = undefined;
            // Nothing to report keeps a bulk archive's summary on screen.
            const notice = backgroundCleanupReport.notice();
            if (notice) setArchiveCleanupSummaryNotice(notice);
          }, BACKGROUND_CLEANUP_REPORT_INTERVAL_MS);
        }
        if (!background && completion.error) setArchiveThreadError({ message: completion.error, ...context,
          worktreePaths: [...new Set([
            ...(context.worktreePaths ?? []),
            ...completion.cleanup.flatMap((item) => item.worktreePath ? [item.worktreePath] : []),
          ])] });
        const notice = !background && presentArchiveCleanup(completion.cleanup, context, {
          backend: event.backend, threadId: completion.threadId,
          threadTitle: completion.threadTitle ?? context.threadLink?.title, federationTarget: event.federationTarget,
        });
        const receivedAt = Date.now();
        void desktopApi.logRendererDiagnostic?.({
          level: "info", message: "archive cleanup completion received",
          details: { backend: event.backend, threadId: completion.threadId, archivedAt: completion.archivedAt,
            reporting: background ? "background-summary" : "archive-action",
            receivedAt, archiveAgeMs: receivedAt - completion.archivedAt, noticeRaised: Boolean(notice), failed: Boolean(completion.error) },
        }).catch(() => {});
        return;
      }

      if (method === "thread/archived") {
        const { threadId } = event.notification.params as {
          threadId: string;
        };
        const threadKey = agentEventThreadIdentityKey(event, threadId);
        contextWindows.forget(threadKey);
        updateArchivedThreadKey(threadKey, true);
        const row = stateRef.current.rows?.threadRows.get(threadKey);
        const deferRemoval = row && deferNestedArchiveRemoval(row);
        if (!deferRemoval) suppressedArchivedThreadKeysRef.current.add(threadKey);
        setPendingEnvironmentFailures((current) => {
          if (!current[threadKey]) return current;
          const next = { ...current };
          delete next[threadKey];
          return next;
        });

        setState((current) => ({
          ...current,
          rows: deferRemoval ? current.rows : removeThreadFromLoadedRows(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
          }),
        }));
        setSelectedItemKey((current) =>
          current === threadKey
            ? getFallbackSelectionAfterRemoval(state.rows, {
                backend: event.backend,
                federationTarget: event.federationTarget,
                threadId,
                optimisticThreadKey: optimisticThreadRef.current
                  ? threadSummaryIdentityKey(optimisticThreadRef.current)
                  : undefined,
              })
            : current
        );
        setRetainedUnreadThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? undefined
            : current
        );
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? undefined
            : current
        );
        return;
      }

      if (method === "thread/executionMode/updated") {
        const { threadId, executionMode } = event.notification.params as {
          threadId: string;
          executionMode: ThreadExecutionMode;
        };
        setState((current) => ({
          ...current,
          rows: applyThreadExecutionModeUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            executionMode,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? { ...current, executionMode }
            : current
        );
        // Refresh so the persisted permissionTransitionLog (which the
        // registry just appended an `applied` entry to) flows back into
        // the snapshot for transcript rendering.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/executionMode/queued") {
        const { threadId, queuedExecutionMode, queuedNativeMode, queuedAt } = event.notification
          .params as {
          threadId: string;
          queuedExecutionMode: ThreadExecutionMode;
          queuedNativeMode?: string;
          queuedAt: number;
        };
        setState((current) => ({
          ...current,
          rows: applyThreadExecutionModeQueued(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            queuedExecutionMode,
            queuedNativeMode,
            queuedAt,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? {
                ...current,
                queuedExecutionMode,
                queuedNativeMode,
                queuedExecutionModeAt: queuedAt,
              }
            : current
        );
        // The registry already persisted a `queued` audit entry; pull
        // the snapshot so the transcript renders it.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/executionMode/queueCleared") {
        const { threadId } = event.notification.params as {
          threadId: string;
          reason: "applied" | "cancelled";
        };
        setState((current) => ({
          ...current,
          rows: applyThreadExecutionModeQueueCleared(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? {
                ...current,
                queuedExecutionMode: undefined,
                queuedNativeMode: undefined,
                queuedExecutionModeAt: undefined,
              }
            : current
        );
        // Pull the snapshot so the matching `applied` / `cancelled`
        // transition entry shows up in the transcript.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/codexEnvironment/updated") {
        const { threadId, codexEnvironmentRuntime } = event.notification
          .params as {
          threadId: string;
          codexEnvironmentRuntime?: NavigationThreadSummary["codexEnvironmentRuntime"];
        };
        if (composerPreviews?.size) {
          const key = navigationIdentityKey({ backend: event.backend, threadId,
            ownerInstanceId: event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined });
          const preview = composerPreviews.get(key);
          if (preview && preview.codexEnvironmentRuntime !== codexEnvironmentRuntime) {
            composerPreviews.set(key, { ...preview, codexEnvironmentRuntime });
          }
        }
        setState((current) => {
          const rows = applyThreadCodexEnvironmentUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            codexEnvironmentRuntime,
          });
          return rows === current.rows ? current : { ...current, rows };
        });
        setOptimisticThread((current) =>
          current && current.codexEnvironmentRuntime !== codexEnvironmentRuntime
            && agentEventMatchesThread(event, current, threadId)
            ? { ...current, codexEnvironmentRuntime }
            : current
        );
        return;
      }

      if (method === "thread/modelSettings/updated") {
        const params = event.notification.params as {
          threadId: string;
          model?: string;
          reasoningEffort?: string;
          serviceTier?: string;
          fastMode?: boolean;
          cyberAccessProgram?: CyberAccessProgram | null;
        };
        const modelSettingsPatch = {
          ...("model" in params ? { model: params.model } : {}),
          ...("reasoningEffort" in params
            ? { reasoningEffort: params.reasoningEffort }
            : {}),
          ...("serviceTier" in params
            ? { serviceTier: params.serviceTier }
            : {}),
          ...("fastMode" in params ? { fastMode: params.fastMode } : {}),
          ...("cyberAccessProgram" in params ? { cyberAccessProgram: params.cyberAccessProgram ?? undefined } : {}),
        };
        setState((current) => ({
          ...current,
          rows: applyThreadModelSettingsUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId: params.threadId,
            ...modelSettingsPatch,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, params.threadId)
            ? { ...current, ...modelSettingsPatch }
            : current
        );
        return;
      }

      if (method === "thread/prAutoDispatch/updated") {
        const params = event.notification.params as {
          threadId: string;
          enabled: boolean;
        };
        setState((current) => ({
          ...current,
          rows: applyThreadPrAutoDispatchUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            ...params,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, params.threadId)
            ? { ...current, prAutoDispatchEnabled: params.enabled }
            : current
        );
        return;
      }

      if (method === "thread/prAutoDispatch/pendingUpdated") {
        const params = event.notification.params as {
          threadId: string;
          pending: NavigationThreadSummary["prAutoDispatchPending"] | null;
        };
        const pending = params.pending ?? undefined;
        setState((current) => ({
          ...current,
          rows: applyThreadPrAutoDispatchPendingUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId: params.threadId,
            pending,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, params.threadId)
            ? { ...current, ...prAutoDispatchPendingFields(pending) }
            : current
        );
        return;
      }

      if (method === "thread/acpRuntime/updated") {
        const { threadId, acpRuntime } = event.notification.params as {
          threadId: string;
          acpRuntime?: NavigationThreadSummary["acpRuntime"];
        };
        setState((current) => ({
          ...current,
          rows: applyThreadAcpRuntimeUpdate(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId,
            acpRuntime,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, threadId)
            ? {
                ...current,
                acpRuntime: {
                  ...current.acpRuntime,
                  ...acpRuntime,
                  configValues: {
                    ...(current.acpRuntime?.configValues ?? {}),
                    ...(acpRuntime?.configValues ?? {}),
                  },
                },
              }
            : current
        );
        scheduleEventRefresh();
        return;
      }

      if (method === "turn/failed") {
        // The backend registry appended a durable turn-failure entry to the
        // thread overlay before broadcasting this event. Refresh so the
        // navigation snapshot carries `turnFailureLog` into the transcript;
        // without it the failure would never surface as a durable entry.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/questionnaireActivity/updated") {
        // Completed questionnaire answers are persisted in the thread overlay
        // because App Server replay does not include request-user-input items.
        // Refresh so the sanitized Q/A summary appears in the transcript now.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/codexInvalidIdRecovery/updated") {
        // Recovery audit metadata is persisted on the failed turn before each
        // status event. Refresh so repair and automatic-resubmission markers
        // appear inline and survive transcript reconciliation.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/subAgents/updated") {
        const params = event.notification.params as {
          navigationChanged?: false;
          subAgents?: ThreadSubAgentSummary[];
          threadId: string;
        };
        if (params.navigationChanged === false) return;
        if (!params.subAgents) {
          scheduleEventRefresh();
          return;
        }
        setState((current) => ({
          ...current,
          rows: updateThreadSubAgentsInLoadedRows(current.rows, {
            backend: event.backend,
            federationTarget: event.federationTarget,
            subAgents: params.subAgents ?? [],
            threadId: params.threadId,
          }),
        }));
        setOptimisticThread((current) =>
          current && agentEventMatchesThread(event, current, params.threadId)
            ? { ...current, subAgents: params.subAgents }
            : current
        );
        return;
      }

      if (
        method === "thread/automations/updated" ||
        method === "automation/run/updated" ||
        method === "thread/turnQueue/updated" ||
        method === "thread/agent/updated"
      ) {
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/pin/added") {
        const { threadId, pinnedRank } = event.notification.params as {
          threadId: string;
          pinnedRank: string;
        };
        const admitted = optimisticOverlayRef.current?.recordEventPatch(
          buildNavigationThreadOverlayKey({ backend: event.backend, federationTarget: event.federationTarget, threadId }),
          { field: "pin", pinnedRank },
          snapshotReadSequences(),
        ) ?? true;
        if (admitted) {
          setState((current) => ({
            ...current,
            rows: updateThreadPinInLoadedRows(current.rows, {
              backend: event.backend,
              federationTarget: event.federationTarget,
              threadId,
              pinnedRank,
            }),
          }));
        }
        return;
      }

      if (method === "thread/pin/removed") {
        const { threadId } = event.notification.params as {
          threadId: string;
        };
        const admitted = optimisticOverlayRef.current?.recordEventPatch(
          buildNavigationThreadOverlayKey({ backend: event.backend, federationTarget: event.federationTarget, threadId }),
          { field: "pin", pinnedRank: undefined },
          snapshotReadSequences(),
        ) ?? true;
        if (admitted) {
          setState((current) => ({
            ...current,
            rows: updateThreadPinInLoadedRows(current.rows, {
              backend: event.backend,
              federationTarget: event.federationTarget,
              threadId,
              pinnedRank: undefined,
            }),
          }));
        }
        return;
      }

      if (method === "thread/pin/reordered") {
        const { pinnedRanks } = event.notification.params as {
          pinnedRanks: Record<string, string>;
        };
        const reads = snapshotReadSequences();
        const admittedRanks: Record<string, string> = {};
        for (const [key, pinnedRank] of Object.entries(pinnedRanks)) {
          if (optimisticOverlayRef.current?.recordEventPatch(key, { field: "pin", pinnedRank }, reads) ?? true) {
            admittedRanks[key] = pinnedRank;
          }
        }
        if (Object.keys(admittedRanks).length > 0) {
          setState((current) => ({
            ...current,
            rows: updateThreadPinsInLoadedRows(current.rows, {
              pinnedRanksByThreadKey: admittedRanks,
            }),
          }));
        }
        return;
      }

      if (method === "thread/parent/set") {
        const {
          threadId,
          parentThreadId,
          parentThreadBackend,
          parentThreadInstanceId,
        } = event.notification.params as {
          threadId: string;
          parentThreadId: string;
          parentThreadBackend?: AppServerBackendKind;
          parentThreadInstanceId?: string;
        };
        const admitted = optimisticOverlayRef.current?.recordEventPatch(
          buildNavigationThreadOverlayKey({ backend: event.backend, federationTarget: event.federationTarget, threadId }),
          { field: "parent", parentThreadId, parentThreadBackend, parentThreadInstanceId },
          snapshotReadSequences(),
        ) ?? true;
        if (admitted) {
          setState((current) => ({
            ...current,
            rows: updateThreadParentInLoadedRows(current.rows, {
              backend: event.backend,
              federationTarget: event.federationTarget,
              threadId,
              parentThreadId,
              parentThreadBackend,
              parentThreadInstanceId,
            }),
          }));
        }
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/parent/cleared") {
        const { threadId } = event.notification.params as {
          threadId: string;
        };
        const admitted = optimisticOverlayRef.current?.recordEventPatch(
          buildNavigationThreadOverlayKey({ backend: event.backend, federationTarget: event.federationTarget, threadId }),
          { field: "parent", parentThreadId: undefined, parentThreadBackend: undefined, parentThreadInstanceId: undefined },
          snapshotReadSequences(),
        ) ?? true;
        if (admitted) {
          setState((current) => ({
            ...current,
            rows: updateThreadParentInLoadedRows(current.rows, {
              backend: event.backend,
              federationTarget: event.federationTarget,
              threadId,
              parentThreadId: undefined,
              parentThreadBackend: undefined,
            }),
          }));
        }
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/subthreadOrder/updated") {
        // The independently paged child collection owns placement/order.
        // Exact selected detail consumes this event's complete configuration.
        scheduleEventRefresh();
        return;
      }

      if (method === "thread/subthreadsCollapsed/updated") {
        const { parentThreadId, collapsed } = event.notification.params as {
          parentThreadId: string;
          collapsed: boolean;
        };
        const admitted = optimisticOverlayRef.current?.recordEventPatch(
          buildNavigationThreadOverlayKey({ backend: event.backend, federationTarget: event.federationTarget, threadId: parentThreadId }),
          { field: "subthreadsCollapsed", collapsed },
          snapshotReadSequences(),
        ) ?? true;
        if (admitted) {
          setState((current) => ({
            ...current,
            rows: updateSubthreadsCollapsedInLoadedRows(current.rows, {
              backend: event.backend,
              federationTarget: event.federationTarget,
              parentThreadId,
              collapsed,
            }),
          }));
        }
        return;
      }

      if (method === "thread/settled/updated") {
        const params = event.notification.params as {
          threadId: string;
          settledAt?: number;
          threadIds?: string[];
        };
        const ids = params.threadIds?.length ? params.threadIds : [params.threadId];
        const reads = snapshotReadSequences();
        const patchesByKey = new Map<string, NavigationThreadFieldPatch[]>();
        for (const id of ids) {
          const threadKey = buildNavigationThreadOverlayKey({
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId: id,
          });
          const patches: NavigationThreadFieldPatch[] = [{ field: "settled", settledAt: params.settledAt }];
          if (params.settledAt !== undefined) {
            patches.push(
              { field: "pin", pinnedRank: undefined },
              { field: "snooze", snoozedUntil: undefined, snoozedAt: undefined },
            );
          }
          for (const patch of patches) {
            optimisticOverlayRef.current?.recordEventPatch(threadKey, patch, reads);
          }
          patchesByKey.set(threadKey, patches);
        }
        setState((current) => {
          const rows = patchLoadedThreadFields(current.rows, patchesByKey);
          return rows === current.rows ? current : { ...current, rows };
        });
        return;
      }

      if (method === "thread/snooze/updated") {
        const params = event.notification.params as {
          threadId: string;
          snoozedUntil?: number;
          snoozedAt?: number;
          threadIds?: string[];
        };
        const ids = params.threadIds?.length ? params.threadIds : [params.threadId];
        const reads = snapshotReadSequences();
        const patchesByKey = new Map<string, NavigationThreadFieldPatch[]>();
        for (const id of ids) {
          const threadKey = buildNavigationThreadOverlayKey({
            backend: event.backend,
            federationTarget: event.federationTarget,
            threadId: id,
          });
          const patches: NavigationThreadFieldPatch[] = [
            { field: "snooze", snoozedUntil: params.snoozedUntil, snoozedAt: params.snoozedAt },
          ];
          if (params.snoozedUntil !== undefined) {
            patches.push({ field: "settled", settledAt: undefined });
          }
          for (const patch of patches) {
            optimisticOverlayRef.current?.recordEventPatch(threadKey, patch, reads);
          }
          patchesByKey.set(threadKey, patches);
        }
        setState((current) => {
          const rows = patchLoadedThreadFields(current.rows, patchesByKey);
          return rows === current.rows ? current : { ...current, rows };
        });
        return;
      }

      // Directory pin bus events (plan 2026-05-09-002, Unit I).
      // Patcher short-circuits when the rank already matches so the
      // IPC response → patch → bus event → patch chain collapses
      // into a single React render.
      if (method === "directory/pin/added") {
        const { directoryKey, pinnedRank } = event.notification.params as {
          directoryKey: string;
          pinnedRank: string;
        };
        noteDirectoryPatch([directoryKey]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryPinInLoadedRows(current.rows, {
            directoryKey,
            pinnedRank,
          }),
        }));
        return;
      }

      if (method === "directory/pin/removed") {
        const { directoryKey } = event.notification.params as {
          directoryKey: string;
        };
        noteDirectoryPatch([directoryKey]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryPinInLoadedRows(current.rows, {
            directoryKey,
            pinnedRank: undefined,
          }),
        }));
        return;
      }

      if (method === "directory/pin/reordered") {
        const { pinnedRanks } = event.notification.params as {
          pinnedRanks: Record<string, string>;
        };
        noteDirectoryPatch(Object.keys(pinnedRanks));
        setState((current) => ({
          ...current,
          rows: updateDirectoryPinsInLoadedRows(current.rows, {
            pinnedRanks,
          }),
        }));
        return;
      }

      if (method === "directory/forgeAutomation/updated") {
        const { directoryKey, automation } = event.notification.params as {
          directoryKey: string;
          automation: ProjectForgeAutomation | null;
        };
        noteDirectoryPatch([directoryKey]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryForgeAutomationInLoadedRows(
            current.rows,
            {
              directoryKey,
              automation,
            },
          ),
        }));
        return;
      }

      if (method === "directory/threadsCollapsed/updated") {
        const { directoryKey, collapsed } = event.notification.params as {
          directoryKey: string;
          collapsed: boolean;
        };
        noteDirectoryPatch([directoryKey]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryThreadsCollapsedInLoadedRows(
            current.rows,
            {
              directoryKey,
              collapsed,
            },
          ),
        }));
        return;
      }

      if (method === "thread/unarchived") {
        const { threadId } = event.notification.params as {
          threadId: string;
        };
        updateArchivedThreadKey(agentEventThreadIdentityKey(event, threadId), false);
        suppressedArchivedThreadKeysRef.current.delete(
          agentEventThreadIdentityKey(event, threadId)
        );
        deferredArchiveRemovalsRef.current.delete(agentEventThreadIdentityKey(event, threadId));
        scheduleEventRefresh();
        return;
      }

      if (
        method === "turn/completed" ||
        method === "turn/failed" ||
        method === "turn/cancelled"
      ) {
        scheduleEventRefresh();
      }
    });
  }, [
    desktopApi,
    enabled,
    markNavigationActivity,
    refresh,
    scheduleRefresh,
    state.rows,
    invalidateNavigation,
    deferNestedArchiveRemoval,
    composerPreviews,
    contextWindows,
    updateArchivedThreadKey,
    noteDirectoryPatch,
    directoryGit,
    snapshotReadSequences,
    setSelectedItemKey,
    backgroundCleanupReport,
    presentArchiveCleanup,
    archiveBatchReporters,
  ]);

  // Subscribe before reading. Live reports may overtake the IPC reply, so
  // merge it through the same reducer, including its retired-start guard.
  useEffect(() => {
    if (!enabled || isRendererFederationWindow || !desktopApi?.listPendingThreadStarts) return;
    let active = true;
    void desktopApi.listPendingThreadStarts().then((reports) => {
      if (!active) return;
      const receivedAt = performance.now();
      setPendingThreadStarts((current) => reports.reduce(
        (starts, report) => applyPendingThreadStartReport(starts, report, retiredPendingThreadStartIdsRef.current, receivedAt),
        current,
      ));
    }).catch((error: unknown) => {
      if (active) console.warn("Reading pending thread starts failed.", error);
    });
    return () => { active = false; };
  }, [desktopApi, enabled, isRendererFederationWindow]);

  // Binding chips are projected in row pages but can be mutated outside
  // the agent-event bus (a Telegram callback creates a binding, a
  // /sync name renames it, a /detach revokes it — none of those emit
  // backend notifications). Without this hook the binding chip stays
  // stale until the next backend tick. See issue #191.
  useEffect(() => {
    if (!enabled || !desktopApi?.onMessagingBindingsChanged) {
      return;
    }
    return desktopApi.onMessagingBindingsChanged(() => {
      markNavigationActivity({ refreshOnIdleResume: false });
      const owners: FederationTarget[] = [readRendererFederationTarget() ?? { scope: "local" }];
      invalidateNavigation(owners);
      scheduleRefresh({ owners, invalidatedOnly: true });
    });
  }, [desktopApi, enabled, invalidateNavigation, markNavigationActivity, scheduleRefresh]);

  const threads = useMemo(() => {
    const currentThreads = loadedThreadRows(state.rows).map((row) =>
      restorePendingEnvironmentFailure(row, pendingEnvironmentFailures[threadSummaryIdentityKey(row)]));
    if (!optimisticThread) {
      return currentThreads;
    }

    const optimisticThreadKey = threadSummaryIdentityKey(optimisticThread);

    const hasHydratedThread = currentThreads.some(
      (thread) => threadSummaryIdentityKey(thread) === optimisticThreadKey
    );
    if (hasHydratedThread) {
      return currentThreads.map((thread) =>
        threadSummaryIdentityKey(thread) === optimisticThreadKey
          ? mergeHydratedThreadWithOptimisticState(thread, optimisticThread)
          : thread
      );
    }

    return [optimisticThread, ...currentThreads];
  }, [optimisticThread, pendingEnvironmentFailures, state.rows]);

  const directories = useMemo(
    () => {
      const ownerDirectories = loadedDirectoryRows(state.rows);
      const currentDirectories = projectLaunchpadDirectories(
        ownerDirectories.map((directory) => {
          const expanded = directoryDisclosure.unpinnedExpandedByKey[directory.key];
          const settledExpanded = directoryDisclosure.settledExpandedByKey?.[directory.key];
          const snoozedExpanded = directoryDisclosure.snoozedExpandedByKey?.[directory.key];
          if (expanded === undefined && settledExpanded === undefined && snoozedExpanded === undefined) return directory;
          return {
            ...directory,
            ...(expanded === undefined ? {} : { directoryThreadsCollapsed: !expanded }),
            ...(settledExpanded === undefined ? {} : { settledCollapsed: !settledExpanded }),
            ...(snoozedExpanded === undefined ? {} : { snoozedCollapsed: !snoozedExpanded }),
          };
        }),
        Object.values(localLaunchpads),
        Boolean(rendererFederationTarget),
      );

      if (!optimisticThread) {
        return currentDirectories;
      }

      const optimisticThreadKey = threadSummaryIdentityKey(optimisticThread);
      const hasHydratedThread = loadedThreadRows(state.rows).some(
        (thread) => threadSummaryIdentityKey(thread) === optimisticThreadKey
      );

      return projectOptimisticThreadIntoDirectories(
        currentDirectories,
        hasHydratedThread ? undefined : optimisticThread
      );
    },
    [
      localLaunchpads,
      optimisticThread,
      state.rows,
      rendererFederationTarget,
      directoryDisclosure.unpinnedExpandedByKey,
      directoryDisclosure.settledExpandedByKey,
      directoryDisclosure.snoozedExpandedByKey,
    ]
  );

  useEffect(() => {
    // Move the renderer-local fallback draft and its selection onto the
    // authoritative workspace key. Keeping the alias in localLaunchpads would
    // reintroduce it after every snapshot refresh.
    const canonicalWorkspace = loadedDirectoryRows(state.rows).find(
      (directory) =>
        directory.kind === "workspace"
        && directory.key !== ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY
        && Boolean(directory.path),
    );
    if (!canonicalWorkspace) {
      return;
    }

    setLocalLaunchpads((current) => {
      const fallbackLaunchpad = current[ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY];
      if (!fallbackLaunchpad) {
        return current;
      }

      const next = { ...current };
      delete next[ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY];
      const canonicalLaunchpad =
        current[canonicalWorkspace.key]
        ?? fallbackLaunchpad
        ?? canonicalWorkspace.launchpad;
      next[canonicalWorkspace.key] = {
        ...canonicalLaunchpad,
        directoryKey: canonicalWorkspace.key,
        directoryKind: "workspace",
        directoryLabel: canonicalWorkspace.label,
        directoryPath: canonicalWorkspace.path,
      };
      return next;
    });

    setSelectedItemKey((current) =>
      current === buildLaunchpadSelectionKey(ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY)
        ? buildLaunchpadSelectionKey(canonicalWorkspace.key)
        : current
    );
  }, [state.rows, setLocalLaunchpads, setSelectedItemKey]);

  const inboxThreads = threads;
  const recentThreads = useMemo(
    () => [...threads].sort(compareThreadsByCreatedAtDesc),
    [threads],
  );

  const initialFallbackSelectionKey = useMemo(() => {
    if (
      selectedItemKey
      || initialSelectionEstablishedRef.current
      || !state.rows
      || !state.startupSelectionSettled
    ) {
      return undefined;
    }

    return getFallbackSelectionKey(
      {
        ...state.rows,
        directoryRows: indexLoadedDirectoryRows(directories),
        threadRows: indexLoadedThreadRows(threads),
      },
      optimisticThread
        ? threadSummaryIdentityKey(optimisticThread)
        : undefined,
    );
  }, [
    directories,
    optimisticThread,
    selectedItemKey,
    state.rows,
    state.startupSelectionSettled,
    threads,
    initialSelectionEstablishedRef,
  ]);
  const displaySelectionKey = useMemo(
    () => canonicalizeSelectionKey(selectedItemKey ?? initialFallbackSelectionKey),
    [canonicalizeSelectionKey, initialFallbackSelectionKey, selectedItemKey],
  );
  displaySelectionKeyRef.current = displaySelectionKey;
  const launchpadError =
    launchpadErrorState && launchpadErrorState.selectionKey === displaySelectionKey
      ? launchpadErrorState.message
      : undefined;
  const setThreadExecutionModeError =
    setThreadExecutionModeErrorState
    && setThreadExecutionModeErrorState.selectionKey === displaySelectionKey
      ? setThreadExecutionModeErrorState.message
      : undefined;
  const setThreadModelSettingsError =
    setThreadModelSettingsErrorState
    && setThreadModelSettingsErrorState.selectionKey === displaySelectionKey
      ? setThreadModelSettingsErrorState.message
      : undefined;
  const pickDirectoryError =
    pickDirectoryErrorState
    && pickDirectoryErrorState.selectionKey === displaySelectionKey
      ? pickDirectoryErrorState.message
      : undefined;
  useEffect(() => {
    setLaunchpadErrorState((current) =>
      current && current.selectionKey !== displaySelectionKey ? undefined : current,
    );
    setSetThreadExecutionModeErrorState((current) =>
      current && current.selectionKey !== displaySelectionKey ? undefined : current,
    );
    setSetThreadModelSettingsErrorState((current) =>
      current && current.selectionKey !== displaySelectionKey ? undefined : current,
    );
    setPickDirectoryErrorState((current) =>
      current && current.selectionKey !== displaySelectionKey ? undefined : current,
    );
  }, [displaySelectionKey]);
  useEffect(() => {
    if (selectedItemKey) {
      initialSelectionEstablishedRef.current = true;
      return;
    }
    if (!initialFallbackSelectionKey) {
      if (
        state.rows
        && state.startupSelectionSettled
      ) {
        // Readiness belongs to the same accepted primary page as these rows.
        // A newer resource response must not certify the previous empty rows
        // as a settled empty selection while their replacement is publishing.
        // Once an empty primary page settles, later additions must not cause
        // implicit navigation.
        initialSelectionEstablishedRef.current = true;
      }
      return;
    }

    // The startup snapshot and its selection are separate React state writes.
    // Under a loaded renderer the selectable rows can commit first, leaving a
    // visible but unselected thread or launchpad until the selection update is
    // scheduled. Derive the first display selection from the published rows,
    // then commit it for subsequent user-driven navigation. Once a real
    // selection has existed, an intentional clear (for example Cancel on a
    // launchpad) remains clear instead of being auto-selected again.
    initialSelectionEstablishedRef.current = true;
    setSelectedItemKey(initialFallbackSelectionKey);
  }, [
    initialFallbackSelectionKey,
    selectedItemKey,
    state.rows,
    state.startupSelectionSettled,
    initialSelectionEstablishedRef,
    setSelectedItemKey,
  ]);

  const initialSavedResume = useMemo(() => resumeState ? JSON.stringify(resumeState) : undefined, [resumeState]);
  const lastSavedResumeRef = useRef(initialSavedResume);
  const lastResumeSelectionRef = useRef(resumeState?.selection ?? null);
  useEffect(() => {
    const restoring = restoringSelectionKeyRef.current;
    if (!restoring) return;
    if (restoring !== selectedItemKey) {
      restoringSelectionKeyRef.current = undefined;
      return;
    }
    const detail = selectedDetail.state?.detail;
    const exact = boundedNavigation.resources.get("selected-context");
    const query = exact?.state.request.query;
    const missing = detail?.identity === "unresolved" && exact?.state.page?.coverage.state === "complete"
      && exact.state.page.complete && !exact.loading && !exact.state.stale && !exact.state.error
      && query?.kind === "exact" && query.identities.some((ref) => navigationThreadSelectionKey(ref) === restoring)
      && !exact.state.page.entries.some((entry) => navigationThreadSelectionKey(entry.row.ref) === restoring);
    if (!detail || navigationThreadSelectionKey(detail.ref) !== restoring
      || (detail.identity !== "archived" && detail.identity !== "deleted" && !missing)) return;
    restoringSelectionKeyRef.current = undefined;
    initialSelectionEstablishedRef.current = false;
    setSelectedItemKey(undefined);
  }, [selectedItemKey, selectedDetail.state?.detail, boundedNavigation.resources, initialSelectionEstablishedRef, setSelectedItemKey]);
  useEffect(() => {
    if (!enabled || isRendererFederationWindow || isAllMachinesWindow || !desktopApi?.setNavigationResumeState
      || !initialSelectionEstablishedRef.current || initialFallbackSelectionKey) return;
    if (!isPendingThreadStartSelectionKey(selectedItemKey)) {
      lastResumeSelectionRef.current = selectedItemKey ? navigationIdentityFromThreadKey(selectedItemKey) ?? null : null;
    }
    const snapshot = normalizeNavigationResumeState({
      version: 1, selection: lastResumeSelectionRef.current,
      expandedByKey: directoryDisclosure.expandedByKey,
      unpinnedExpandedByKey: directoryDisclosure.unpinnedExpandedByKey,
      loadedRowsByQuery,
    } satisfies NavigationResumeState);
    if (!snapshot) return;
    const serialized = JSON.stringify(snapshot);
    if (serialized === lastSavedResumeRef.current) return;
    lastSavedResumeRef.current = serialized;
    void desktopApi.setNavigationResumeState(snapshot).catch((error: unknown) => {
      if (lastSavedResumeRef.current === serialized) lastSavedResumeRef.current = undefined;
      console.warn("Saving navigation state failed.", error);
    });
  }, [enabled, isRendererFederationWindow, isAllMachinesWindow, desktopApi, selectedItemKey, initialFallbackSelectionKey,
    directoryDisclosure.expandedByKey, directoryDisclosure.unpinnedExpandedByKey, loadedRowsByQuery,
    initialSelectionEstablishedRef]);

  const activeFederatedLaunchpad =
    federatedLaunchpad
    && displaySelectionKey === buildFederatedLaunchpadSelectionKey(
      federatedLaunchpad.target,
    )
      ? federatedLaunchpad
      : undefined;
  const launchpadDirectories = activeFederatedLaunchpad?.directories ?? directories;

  const selectedThreadKey = useMemo(() => {
    if (
      displaySelectionKey
      && !getDirectoryKeyFromLaunchpadSelection(displaySelectionKey)
      && !isFederatedLaunchpadSelectionKey(displaySelectionKey)
      && !isStartingLaunchpadSelectionKey(displaySelectionKey)
      && !isPendingThreadStartSelectionKey(displaySelectionKey)
    ) {
      return displaySelectionKey;
    }

    return undefined;
  }, [displaySelectionKey]);

  const dismissPendingThreadStartFailure = useCallback(() => {
    if (!selectedThreadKey) return;
    setPendingThreadStartFailures((current) => {
      if (!current.has(selectedThreadKey)) return current;
      const next = new Map(current);
      next.delete(selectedThreadKey);
      return next;
    });
  }, [selectedThreadKey]);

  // An owner that answers deleted, denied, or unresolved retires the snapshot.
  const selectedDetailAnswer = selectedDetail.state?.detail;
  const selectedDetailIdentity = selectedDetailAnswer
    && navigationThreadSelectionKey(selectedDetailAnswer.ref) === selectedThreadKey
    ? selectedDetailAnswer.identity
    : undefined;
  const selectedSnapshotIdentityLive = selectedDetailIdentity === undefined
    || selectedDetailIdentity === "present"
    || selectedDetailIdentity === "archived";
  // A surface listing rows this hook did not load (the All Machines fan-out)
  // hands selectThread the whole summary. It answers for the row until the
  // owner's selected-detail read does, so the thread frame never blanks.
  const selectedRow = useMemo<NavigationThreadSummary | undefined>(
    () =>
      selectedThreadKey
        ? threads.find(
            (thread) => threadSummaryIdentityKey(thread) === selectedThreadKey
          ) ?? (
            selectedSummarySnapshot
            && threadSummaryIdentityKey(selectedSummarySnapshot) === selectedThreadKey
            && selectedSnapshotIdentityLive
              ? selectedSummarySnapshot
              : undefined
          )
        : undefined,
    [selectedSnapshotIdentityLive, selectedSummarySnapshot, selectedThreadKey, threads]
  );

  useEffect(() => {
    const detailThread = selectedDetail.state?.detail?.thread;
    const acknowledgedKeys = [
      ...loadedThreadRows(state.rows),
      ...(detailThread ? [detailThread] : []),
    ].filter((thread) => thread.codexEnvironmentRuntime?.setupFailureAcknowledgedAt !== undefined)
      .map(threadSummaryIdentityKey);
    // Do not dispatch a no-op for every arriving navigation page. Even an
    // updater that returns the same state consumes React's nested-update budget.
    if (!acknowledgedKeys.some((key) => pendingEnvironmentFailures[key])) return;
    setPendingEnvironmentFailures((current) => {
      if (!acknowledgedKeys.some((key) => current[key])) return current;
      const next = { ...current };
      for (const key of acknowledgedKeys) delete next[key];
      return next;
    });
  }, [pendingEnvironmentFailures, selectedDetail.state?.detail?.thread, state.rows]);

  const selectedWorkspaceHandoffPending = Boolean(
    pendingWorkspaceHandoff
    && selectedThreadKey === pendingWorkspaceHandoff.threadKey
    && !selectedDetail.state?.detail?.thread?.linkedDirectories.some((directory) =>
      directory.id === pendingWorkspaceHandoff.directory.id
      && directory.kind === pendingWorkspaceHandoff.directory.kind
      && directory.path === pendingWorkspaceHandoff.directory.path
      && directory.worktreePath === pendingWorkspaceHandoff.directory.worktreePath
    )
  );
  useEffect(() => {
    if (pendingWorkspaceHandoff
      && selectedThreadKey === pendingWorkspaceHandoff.threadKey
      && !selectedWorkspaceHandoffPending) {
      setPendingWorkspaceHandoff(undefined);
    }
  }, [pendingWorkspaceHandoff, selectedThreadKey, selectedWorkspaceHandoffPending]);
  const composerConfigurationPreview = useComposerConfigurationPreview(composerPreviews, selectedDetail.identityKey, selectedDetail.state, selectedRow);
  const selectedThreadDetailReady = navigationSelectionAuthorizesComposer(selectedDetail.state);
  const selectedThreadConfigurationReady =
    selectedThreadDetailReady
    && !selectedWorkspaceHandoffPending;
  const selectedThread = useMemo(() => {
    const candidateDetail = selectedDetail.state?.detail?.thread;
    // Never surface a thread detail whose identity disagrees with the sidebar's
    // selected key; the thread frame and thread list must share one identity.
    const authoritativeThread =
      candidateDetail
      && selectedThreadKey !== undefined
      && threadSummaryIdentityKey(candidateDetail) === selectedThreadKey
        ? candidateDetail
        : undefined;
    if (!authoritativeThread) return selectedRow;
    const detailThread = restorePendingEnvironmentFailure(
      authoritativeThread,
      pendingEnvironmentFailures[threadSummaryIdentityKey(authoritativeThread)],
    );
    const hydrated = optimisticThread && threadSummaryIdentityKey(detailThread) === threadSummaryIdentityKey(optimisticThread)
      ? mergeHydratedThreadWithOptimisticState(detailThread, optimisticThread) : detailThread;
    // The loaded row carries cross-thread projections. Pricing reads its
    // child count and Pull requests reads its stack membership.
    const row: NavigationPresentedThread | undefined = selectedRow;
    const configured: NavigationPresentedThread = row
      && threadSummaryIdentityKey(row) === threadSummaryIdentityKey(hydrated)
      ? {
          ...hydrated,
          ...(row.ordinaryChildCount !== undefined ? { ordinaryChildCount: row.ordinaryChildCount } : {}),
          stacks: row.stacks,
          stackMemberships: row.stackMemberships,
          stackLeadPrKey: row.stackLeadPrKey,
        }
      : hydrated;
    return rendererFederationTarget?.scope !== "remote" && configured.federation?.ref.target.scope === "remote"
      ? { ...configured, pinnedRank: selectedRow?.pinnedRank } : configured;
  }, [selectedDetail.state?.detail?.thread, selectedRow, selectedThreadKey, optimisticThread, pendingEnvironmentFailures, rendererFederationTarget]);

  const selectedDirectory = useMemo(() => {
    if (activeFederatedLaunchpad) {
      return activeFederatedLaunchpad.directory;
    }

    const launchpadDirectoryKey = getDirectoryKeyFromLaunchpadSelection(
      displaySelectionKey,
    ) ?? pendingLaunchpadCreations.find(
      (creation) => creation.selectionKey === displaySelectionKey,
    )?.directoryKey;
    if (launchpadDirectoryKey) {
      const indexed = directories.find((directory) => directory.key === launchpadDirectoryKey);
      if (indexed) return indexed;
      // A saved worktree composer keeps its exact local key in history even
      // after its project row folds into the primary checkout.
      const config = launchpadConfiguration.value?.launchpad;
      if (rendererFederationTarget?.scope !== "remote" && launchpadDirectoryKey.startsWith("directory:")
        && !removedDirectoryKeysRef.current.has(launchpadDirectoryKey) && config?.directoryKey === launchpadDirectoryKey) {
        const draft = draftStore?.get(buildLaunchpadComposerScopeKey(launchpadDirectoryKey));
        return {
          key: launchpadDirectoryKey, kind: config.directoryKind, label: config.directoryLabel, path: config.directoryPath,
          gitStatus: launchpadConfiguration.value?.directoryGitStatus,
          launchpad: { ...config, prompt: draft?.draft ?? "", imageAttachments: draft?.imageAttachments, fileAttachments: draft?.fileAttachments },
        };
      }
      return undefined;
    }

    if (!selectedThreadKey) {
      return undefined;
    }

    // Match the primary workspace, as project grouping does. Directory-list
    // ordering must not let a secondary link become the selected project.
    const primaryDirectoryKey = directoryKeysForThread(selectedDetail.state?.detail?.thread)[0];
    const directory = directories.find((directory) => primaryDirectoryKey !== undefined
      && directoryIncludesCheckout(directory, primaryDirectoryKey));
    // Workspace detail retains native paths; navigation rows canonicalize
    // separators. Compare them in the same form before applying branch data.
    const workspace = selectedDetail.state?.detail?.workspaceDirectories?.find((candidate) =>
      candidate.path !== undefined && directory?.path !== undefined
      && canonicalizeNavigationPath(candidate.path) === canonicalizeNavigationPath(directory.path),
    );
    return directory && workspace?.gitStatus ? { ...directory, gitStatus: workspace.gitStatus } : directory;
  }, [
    activeFederatedLaunchpad,
    directories,
    displaySelectionKey,
    draftStore,
    draftStore?.hydrationVersion,
    launchpadConfiguration.value,
    pendingLaunchpadCreations,
    rendererFederationTarget?.scope,
    selectedThreadKey,
    selectedDetail.state?.detail?.thread,
    selectedDetail.state?.detail?.workspaceDirectories,
  ]);
  const selectedLaunchpad = useMemo(() => {
    if (activeFederatedLaunchpad) {
      return activeFederatedLaunchpad.launchpad;
    }

    const startingCreation = pendingLaunchpadCreations.find(
      (creation) => creation.selectionKey === displaySelectionKey,
    );
    if (startingCreation) {
      return startingCreation.launchpad;
    }

    const launchpadDirectoryKey = getDirectoryKeyFromLaunchpadSelection(
      displaySelectionKey,
    );
    if (!launchpadDirectoryKey) {
      return undefined;
    }

    return selectedDirectory?.key === launchpadDirectoryKey ? selectedDirectory.launchpad : undefined;
  }, [activeFederatedLaunchpad, displaySelectionKey, pendingLaunchpadCreations, selectedDirectory]);

  // The directory label the New Thread button would resolve to with its
  // default (context-aware) behavior, or undefined when that resolves to the
  // directory-less workspace. Drives the "New chat in <directory>" item in the
  // New Thread flyout, and lets callers hide that item when there's no
  // directory to contrast against the "without a directory" choice.
  const newThreadDirectoryLabel = useMemo(() => {
    const target = resolveCreateThreadTargetDirectory({
      directories,
      selectedDirectory: activeFederatedLaunchpad ? undefined : selectedDirectory,
      selectedThread: selectedDetail.state?.detail?.thread,
    });
    return target.directoryKind === "directory" ? target.directoryLabel : undefined;
  }, [activeFederatedLaunchpad, directories, selectedDirectory, selectedThreadKey, selectedDetail.state?.detail?.thread]);
  // The thread card to render as the orange "composing" source while a
  // sub-thread launchpad is open. Plain new-thread launchpads have no source.
  const composerSourceThreadKey = useMemo(() => {
    if (!selectedLaunchpad?.sourceThreadId || !selectedLaunchpad.backend) {
      return undefined;
    }
    // A sub-thread's own draft or starting row sits under its parent and
    // says where it goes. Filling the parent too would compete with the
    // selected row right below it.
    if (selectedLaunchpad.parentThreadId && isSubthreadLaunchpadKey(selectedLaunchpad.directoryKey)) {
      return undefined;
    }
    return buildLaunchpadRelativeThreadKey(
      selectedLaunchpad.backend,
      selectedLaunchpad.sourceThreadId,
      undefined,
      selectedLaunchpad.federationTarget ?? rendererFederationTarget,
      localFederationInstanceId,
    );
  }, [localFederationInstanceId, rendererFederationTarget, selectedLaunchpad]);

  const subthreadLaunchpadDrafts = useMemo((): SubthreadLaunchpadDraft[] => {
    const drafts: SubthreadLaunchpadDraft[] = [];
    for (const [directoryKey, launchpad] of Object.entries(localLaunchpads)) {
      if (!launchpad || !isSubthreadLaunchpadKey(directoryKey) || !launchpad.parentThreadId) {
        continue;
      }
      const selectionKey = buildLaunchpadSelectionKey(directoryKey);
      // A launchpad that keeps its slot while it starts (one sent to another
      // machine) is already drawn as its starting row.
      if (pendingLaunchpadCreations.some((creation) => creation.selectionKey === selectionKey)) {
        continue;
      }
      // Keyed exactly as materialization keys the starting row, so the two
      // file under the same parent.
      const federationTarget = launchpad.federationTarget ?? rendererFederationTarget;
      const parentBackend = launchpad.parentThreadBackend ?? launchpad.backend;
      const parentThreadKey = buildLaunchpadRelativeThreadKey(
        parentBackend,
        launchpad.parentThreadId,
        launchpad.parentThreadInstanceId,
        federationTarget,
        localFederationInstanceId,
      );
      if (!parentThreadKey) continue;
      drafts.push({
        kind: "subthread-draft",
        selectionKey,
        directoryKey,
        directoryLabel: launchpad.directoryLabel,
        launchpad,
        parentThreadKey,
        sourceThreadKey: buildLaunchpadRelativeThreadKey(
          parentBackend,
          launchpad.sourceThreadId ?? launchpad.parentThreadId,
          launchpad.parentThreadInstanceId,
          federationTarget,
          localFederationInstanceId,
        ),
        parentThreadTitle: launchpad.parentThreadTitle ?? launchpad.parentThreadId,
      });
    }
    return drafts;
  }, [localFederationInstanceId, localLaunchpads, pendingLaunchpadCreations, rendererFederationTarget]);

  useEffect(() => {
    releaseRetainedUnreadThread(selectedItemKey);
  }, [releaseRetainedUnreadThread, retainedUnreadThread, selectedItemKey]);

  // Sidebar unread state can advance independently of selected detail when an
  // unrelated thread event refreshes the population. Track the row's revision;
  // the detail snapshot remains authoritative for thread configuration.
  const selectedThreadForSeen = selectedRow ?? selectedThread;

  // A thread the operator just created here (a fork, or a launchpad send)
  // starts read: like a reply, writing it was the operator's own act. Its
  // first row revision is written once it lands. Opening an existing thread
  // never uses this path (see the retention effect below).
  useEffect(() => {
    if (
      !pendingSeenThreadKey ||
      !selectedThreadForSeen ||
      pendingSeenThreadKey !== threadSummaryIdentityKey(selectedThreadForSeen) ||
      !markThreadSeen
    ) {
      return;
    }

    const markThreadSeenRequest = markThreadSeen;
    const threadToMarkSeen = selectedThreadForSeen;

    async function markSeen(): Promise<void> {
      const threadKey = threadSummaryIdentityKey(threadToMarkSeen);

      try {
        await markThreadSeenRequest({
          backend: threadToMarkSeen.source,
          ...(threadToMarkSeen.federation?.ref.target
            ? { federationTarget: threadToMarkSeen.federation.ref.target }
            : {}),
          threadId: threadToMarkSeen.id,
          seenUpdatedAt: threadToMarkSeen.updatedAt,
        });
        if (mountedRef.current) {
          setState((current) => ({
            ...current,
            rows: markThreadSeenInLoadedRows(current.rows, {
              backend: threadToMarkSeen.source,
              federationTarget: threadToMarkSeen.federation?.ref.target,
              threadId: threadToMarkSeen.id,
              seenUpdatedAt: threadToMarkSeen.updatedAt,
            }),
          }));
        }
      } catch {
        // A remote owner can become unreachable before the new row lands.
        // The thread then stays unread like any other.
      } finally {
        if (mountedRef.current) {
          setPendingSeenThreadKey((current) =>
            current === threadKey ? undefined : current
          );
        }
      }
    }

    void markSeen();
  }, [markThreadSeen, pendingSeenThreadKey, selectedThreadForSeen]);

  const refreshThreadDirectoryGitStatuses = useCallback(
    (threadKey: string): void => {
      if (!desktopApi?.refreshDirectoryGitStatuses) return;
      const ref = navigationIdentityFromThreadKey(threadKey, rendererFederationTarget);
      if (!ref) return;
      const target: FederationTarget = ref.ownerInstanceId
        ? { scope: "remote", instanceId: ref.ownerInstanceId } : { scope: "local" };
      void readNavigationActionThread({ api: desktopApi, thread: { source: ref.backend, id: ref.threadId }, target })
        .then(async (thread) => {
          const directoryKeys = directoryKeysForThread(thread).filter((key) => key !== "unlinked");
          if (directoryKeys.length) await desktopApi.refreshDirectoryGitStatuses!({ directoryKeys, federationTarget: target, force: true });
        })
        .catch((error: unknown) => setState((current) => ({ ...current,
          error: error instanceof Error ? error.message : "Unable to refresh directory Git status from the owning instance." })));
    },
    [desktopApi, rendererFederationTarget],
  );

  // Reading a thread never changes it while the operator is still on it, in
  // any lens: the owner keeps it unread, so it keeps its cookie, its counts,
  // and its place in Attention and in a filtered list. This effect only
  // records the newest unread revision shown here while the window is
  // foreground and the thread view visible; leaving the thread writes that
  // revision (`releaseRetainedUnreadThread`). Replying and Mark Read still
  // write at once (`markThreadsSeen`).
  useEffect(() => {
    if (
      !selectedThreadForSeen ||
      !viewForeground ||
      !threadViewVisible ||
      (!selectedThreadForSeen.inbox.inInbox
        && !isThreadWoken(selectedThreadForSeen, snoozeClockNow))
    ) {
      return;
    }

    const threadKey = threadSummaryIdentityKey(selectedThreadForSeen);
    // An automatic selection (launch restore, the fallback after an archive)
    // was never opened by the operator, so leaving it reads nothing.
    if (!manuallySelectedThreadKeysRef.current.has(threadKey)) {
      return;
    }
    if (selectedItemKeyRef.current !== threadKey) {
      return;
    }

    setRetainedUnreadThread((current) =>
      current
        && threadSummaryIdentityKey(current) === threadKey
        && current.updatedAt === selectedThreadForSeen.updatedAt
        && current.snoozedUntil === selectedThreadForSeen.snoozedUntil
        ? current
        : selectedThreadForSeen
    );
  }, [
    selectedThreadForSeen,
    snoozeClockNow,
    threadViewVisible,
    viewForeground,
    manuallySelectedThreadKeysRef,
  ]);

  const selectThread = useCallback((thread: NavigationThreadSummary): void => {
    const threadKey = threadSummaryIdentityKey(thread);
    manuallySelectedThreadKeysRef.current.add(threadKey);
    releaseRetainedUnreadThread(threadKey);
    refreshThreadDirectoryGitStatuses(threadKey);
    setCreateThreadError(undefined);
    setLaunchpadError(undefined);
    setArchiveThreadError(undefined);
    setSetThreadExecutionModeError(undefined);
    setSetThreadModelSettingsError(undefined);
    setSelectedSummarySnapshot(thread);
    setSelectedItemKey(threadKey);
    // The operator opened it, so this window is showing it: leaving will read
    // the revision they opened. The retention effect advances that revision
    // only while the window stays foreground and the thread view visible.
    if (thread.inbox.inInbox || isThreadWoken(thread, snoozeClockNow)) {
      retainedUnreadThreadRef.current = thread;
      setRetainedUnreadThread(thread);
    }
  }, [
    refreshThreadDirectoryGitStatuses,
    releaseRetainedUnreadThread,
    manuallySelectedThreadKeysRef,
    setSelectedItemKey,
    snoozeClockNow,
  ]);

  const markThreadsSeen = useCallback(
    async (candidateThreads: NavigationThreadSummary[]): Promise<void> => {
      if (!markThreadSeen) {
        return;
      }

      const unreadThreadsByKey = new Map<string, NavigationThreadSummary>();
      for (const thread of candidateThreads) {
        if (!thread.inbox.inInbox && !isThreadWoken(thread, snoozeClockNow)) {
          continue;
        }
        unreadThreadsByKey.set(
          threadSummaryIdentityKey(thread),
          thread,
        );
      }
      const unreadThreads = [...unreadThreadsByKey.values()];
      if (unreadThreads.length === 0) {
        return;
      }

      const results = await Promise.allSettled(
        unreadThreads.map(async (thread) => {
          await markThreadSeen({
            backend: thread.source,
            ...(thread.federation?.ref.target
              ? { federationTarget: thread.federation.ref.target }
              : {}),
            threadId: thread.id,
            seenUpdatedAt: thread.updatedAt,
          });
          return thread;
        }),
      );
      const markedThreads = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      if (!mountedRef.current || markedThreads.length === 0) {
        return;
      }

      const markedThreadKeys = new Set(
        markedThreads.map((thread) =>
          threadSummaryIdentityKey(thread),
        ),
      );
      const seenThreads = markedThreads.map((thread) => ({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target,
        threadId: thread.id,
        seenUpdatedAt: thread.updatedAt,
      }));
      const seenReads = snapshotReadSequences();
      const seenAt = Date.now();
      for (const thread of markedThreads) {
        optimisticOverlayRef.current?.recordEventPatch(
          threadSummaryIdentityKey(thread),
          {
            field: "seen",
            inInbox: false,
            seenUpdatedAt: thread.updatedAt,
            lastSeenAt: Math.max(seenAt, thread.snoozedUntil ?? 0),
          },
          seenReads,
        );
      }
      setState((current) => ({
        ...current,
        rows: markThreadsSeenInLoadedRows(current.rows, seenThreads),
      }));
      setRetainedUnreadThread((current) => {
        if (
          current
          && markedThreadKeys.has(
            threadSummaryIdentityKey(current),
          )
        ) {
          return undefined;
        }
        return current;
      });
      setPendingSeenThreadKey((current) =>
        current && markedThreadKeys.has(current) ? undefined : current,
      );
    },
    [markThreadSeen, snapshotReadSequences, snoozeClockNow],
  );

  markThreadsSeenRef.current = markThreadsSeen;

  const markThreadUnread = useCallback(
    async (thread: NavigationThreadSummary): Promise<void> => {
      if (!markThreadSeen || thread.updatedAt === undefined) {
        return;
      }

      const threadKey = threadSummaryIdentityKey(thread);
      const seenUpdatedAt = Math.max(0, thread.updatedAt - 1);
      // Stop holding the thread before the write: leaving it while this
      // request is in flight must not send a read that lands after it.
      manuallySelectedThreadKeysRef.current.delete(threadKey);
      if (
        retainedUnreadThreadRef.current
        && threadSummaryIdentityKey(retainedUnreadThreadRef.current) === threadKey
      ) {
        retainedUnreadThreadRef.current = undefined;
      }
      setRetainedUnreadThread((current) =>
        current && threadSummaryIdentityKey(current) === threadKey
          ? undefined
          : current,
      );
      await markThreadSeen({
        backend: thread.source,
        ...(thread.federation?.ref.target
          ? { federationTarget: thread.federation.ref.target }
          : {}),
        threadId: thread.id,
        seenUpdatedAt,
      });
      if (!mountedRef.current) {
        return;
      }

      setPendingSeenThreadKey((current) =>
        current === threadKey ? undefined : current,
      );
      optimisticOverlayRef.current?.recordEventPatch(
        threadKey,
        { field: "seen", inInbox: true, seenUpdatedAt },
        snapshotReadSequences(),
      );
      setState((current) => ({
        ...current,
        rows: markThreadUnreadInLoadedRows(current.rows, {
          backend: thread.source,
          federationTarget: thread.federation?.ref.target,
          threadId: thread.id,
          seenUpdatedAt,
        }),
      }));
    },
    [markThreadSeen, manuallySelectedThreadKeysRef, snapshotReadSequences],
  );

  const showThread = useCallback(
    async (params: {
      backend: AppServerBackendKind;
      federationTarget?: FederationTarget;
      threadId: string;
    }): Promise<void> => {
      const effectiveTarget = params.federationTarget ?? rendererFederationTarget;
      const threadKey = effectiveTarget
        && isRemoteFederationTarget(effectiveTarget)
        ? federatedThreadIdentityKey({
            backend: params.backend,
            target: effectiveTarget,
            threadId: params.threadId,
          })
        : buildThreadIdentityKey(params.backend, params.threadId);
      const thread = loadedThreadRows(state.rows).find(
        (candidate) =>
          candidate.source === params.backend
          && candidate.id === params.threadId
          && federationTargetsEqual(
            candidate.federation?.ref.target,
            effectiveTarget,
          ),
      );
      if (thread) {
        selectThread(thread);
        return;
      }
      setSelectedItemKey(threadKey);
      await refresh(threadKey, undefined, true, { invalidatedOnly: true, includeDirectoryIndex: true,
        diagnosticTrigger: "action/show-thread" });
    },
    [refresh, rendererFederationTarget, selectThread, state.rows, setSelectedItemKey],
  );

  const selectSubthreadLaunchpadParent = useCallback((directoryKey: string): void => {
    const draft = subthreadLaunchpadDrafts.find((candidate) => candidate.directoryKey === directoryKey);
    if (!draft) return;
    const parent = loadedThreadRows(state.rows).find(
      (thread) => threadSummaryIdentityKey(thread) === draft.parentThreadKey,
    );
    if (parent) {
      selectThread(parent);
      return;
    }
    setSelectedItemKey(draft.parentThreadKey);
    void refresh(draft.parentThreadKey, undefined, true, { invalidatedOnly: true, includeDirectoryIndex: true,
      diagnosticTrigger: "action/select-subthread-parent" });
  }, [refresh, selectThread, state.rows, subthreadLaunchpadDrafts, setSelectedItemKey]);

  const selectDirectoryLaunchpad = useCallback((directoryKey: string): void => {
    setCreateThreadError(undefined);
    setLaunchpadError(undefined);
    setArchiveThreadError(undefined);
    setSetThreadExecutionModeError(undefined);
    setSetThreadModelSettingsError(undefined);
    setSelectedItemKey(buildLaunchpadSelectionKey(directoryKey));
  }, [setSelectedItemKey]);

  const selectPendingLaunchpad = useCallback((selectionKey: string): void => {
    if (isPendingThreadStartSelectionKey(selectionKey)) {
      if (pendingThreadStartRowList.some((row) => row.selectionKey === selectionKey)) setSelectedItemKey(selectionKey);
      return;
    }
    const creation = pendingLaunchpadCreationsRef.current.get(selectionKey);
    if (!creation) {
      const landed = landingLaunchpadRows.find((row) => row.selectionKey === selectionKey)?.threadKey;
      const ref = landed ? navigationIdentityFromThreadKey(landed, rendererFederationTarget) : undefined;
      if (ref) void showThread({
        backend: ref.backend, threadId: ref.threadId,
        federationTarget: ref.ownerInstanceId ? { scope: "remote", instanceId: ref.ownerInstanceId } : undefined,
      }).catch((error: unknown) => console.warn("Opening a newly created thread failed.", error));
      return;
    }
    if (creation.federatedSession) setFederatedLaunchpad(creation.federatedSession);
    setSelectedItemKey(creation.selectionKey);
  }, [landingLaunchpadRows, pendingThreadStartRowList, rendererFederationTarget, setFederatedLaunchpad, setSelectedItemKey, showThread]);

  const createThread = useCallback(
    async (
      backend?: AppServerBackendKind,
      executionMode?: ThreadExecutionMode,
      options?: { forceWorkspace?: boolean }
    ): Promise<void> => {
      if (!desktopApi?.ensureDirectoryLaunchpad) {
        setCreateThreadError("Desktop bridge is missing ensureDirectoryLaunchpad().");
        return;
      }

      setCreatingThread({ backend: backend ?? "codex", executionMode: executionMode ?? "default" });
      setCreateThreadError(undefined);
      setLaunchpadError(undefined);
      setArchiveThreadError(undefined);
      setSetThreadModelSettingsError(undefined);

      const selectionAtStart = selectedItemKeyRef.current;
      try {
        let selectedConfiguration = selectedDetail.state?.detail?.thread;
        if (!options?.forceWorkspace && selectedIdentity && selectedDetail.state?.readiness !== "ready") {
          selectedConfiguration = await readNavigationActionThread({ api: desktopApi,
            thread: { source: selectedIdentity.backend, id: selectedIdentity.threadId },
            target: selectedIdentity.ownerInstanceId ? { scope: "remote", instanceId: selectedIdentity.ownerInstanceId } : rendererFederationTarget,
            signal: actionAbortControllerRef.current.signal });
          if (selectedItemKeyRef.current !== selectionAtStart) return;
        }
        const targetDirectory = resolveCreateThreadTargetDirectory({
          directories,
          selectedDirectory: activeFederatedLaunchpad
            ? undefined
            : selectedDirectory,
          selectedThread: selectedConfiguration,
          forceWorkspace: options?.forceWorkspace,
        });
        const directoryKey = targetDirectory.directoryKey;
        const response = await desktopApi.ensureDirectoryLaunchpad({
          federationTarget: rendererFederationTarget,
          directoryKey,
          directoryKind: targetDirectory.directoryKind,
          directoryLabel: targetDirectory.directoryLabel,
          directoryPath: targetDirectory.directoryPath,
          ...(targetDirectory.gitStatus
            ? { gitStatus: targetDirectory.gitStatus }
            : {}),
          currentBranch: targetDirectory.gitStatus?.currentBranch,
          preferredBackend: backend,
        });
        let launchpad = response.launchpad;
        let defaults: NavigationLaunchpadDefaults = response.defaults;
        if (
          executionMode !== undefined &&
          executionMode !== response.launchpad.executionMode &&
          desktopApi.updateDirectoryLaunchpad
        ) {
          const updated = await desktopApi.updateDirectoryLaunchpad({
            directoryKey,
            patch: { executionMode },
          });
          launchpad = updated.launchpad;
          defaults = updated.defaults;
        }
        detachedSubthreadLaunchpadKeysRef.current.delete(directoryKey);
        setLocalLaunchpads((current) => ({
          ...current,
          [directoryKey]: launchpad,
        }));
        const pendingGitStatus = takePendingDirectoryGitStatus(directoryKey);
        const ensuredGitStatus =
          response.gitStatus !== undefined
            ? response.gitStatus
            : pendingGitStatus;
        setState((current) => ({
          ...current,
          rows: applyLaunchpadUpdate(
            current.rows,
            launchpad,
            defaults,
            {
              preserveExistingDirectoryAuthority: Boolean(
                rendererFederationTarget,
              ),
              ...(ensuredGitStatus !== undefined
                ? { gitStatus: ensuredGitStatus }
                : {}),
            },
          ),
        }));
        const selectionKey = buildLaunchpadSelectionKey(directoryKey);
        pendingPickedLaunchpadRef.current.set(directoryKey, launchpad);
        setSelectedItemKey(selectionKey);
        await refresh(selectionKey, undefined, true, { invalidatedOnly: true, includeDirectoryIndex: true,
          diagnosticTrigger: "action/create-thread" });
        const pendingLaunchpad =
          pendingPickedLaunchpadRef.current.get(directoryKey) ?? launchpad;
        setState((current) => ({
          ...current,
          rows: applyLaunchpadUpdateIfMissing(
            current.rows,
            pendingLaunchpad,
            defaults,
            {
              preserveExistingDirectoryAuthority: Boolean(
                rendererFederationTarget,
              ),
            },
          ),
        }));
        setSelectedItemKey(selectionKey);
      } catch (error) {
        setCreateThreadError(error instanceof Error ? error.message : String(error));
      } finally {
        const targetDirectory = resolveCreateThreadTargetDirectory({
          directories,
          selectedDirectory: activeFederatedLaunchpad
            ? undefined
            : selectedDirectory,
          selectedThread: selectedDetail.state?.detail?.thread,
          forceWorkspace: options?.forceWorkspace,
        });
        pendingPickedLaunchpadRef.current.delete(targetDirectory.directoryKey);
        setCreatingThread(undefined);
      }
    },
    [
      desktopApi,
      directories,
      refresh,
      activeFederatedLaunchpad,
      selectedDirectory,
      selectedThreadKey,
      selectedIdentity,
      selectedDetail.state?.detail?.thread,
      selectedDetail.state?.readiness,
      takePendingDirectoryGitStatus,
      rendererFederationTarget,
      detachedSubthreadLaunchpadKeysRef,
      setLocalLaunchpads,
      setSelectedItemKey,
    ]
  );

  /**
   * Place a freshly created child directly below the card it was spawned from.
   * The owner inserts into its complete current order, preserving unloaded
   * siblings, then expands the group so the new child is visible.
   *
   * `parentThreadId` is the thread the child is actually a child of, which is
   * also the card the operator clicked. It used to be that group's *root*
   * instead, which recorded a grandparent as the parent whenever the clicked
   * card was itself a child.
   */
  const insertSubthreadBelowSource = useCallback(
    async (
      parentBackend: AppServerBackendKind,
      parentThreadId: string,
      sourceThreadId: string,
      newThreadId: string,
      federationTarget?: FederationTarget,
    ): Promise<void> => {
      let parentThread: NavigationThreadSummary;
      try {
        parentThread = await readNavigationActionThread({ api: desktopApi,
          thread: { source: parentBackend, id: parentThreadId }, target: federationTarget,
          signal: actionAbortControllerRef.current.signal });
      } catch (error) {
        // Creation has already succeeded. Preserve its selection even if the
        // owner's group configuration is no longer available for insertion.
        console.warn("Could not load the group order for the created child:", error);
        return;
      }
      const parentKey = threadSummaryIdentityKey(parentThread);
      if (federationTarget && !threadSupportsFederationCapability(parentThread, "thread_grouping")) return;
      // Await the persist so callers can sequence the authoritative refresh
      // after it commits — otherwise a refresh racing ahead of this write can
      // momentarily resurrect the pre-insert order.
      const persistOrder = desktopApi?.updateSubthreadOrder;
      if (persistOrder) {
        try {
          const result = await persistOrder({
            backend: parentBackend,
            federationTarget,
            parentThreadId,
            insertAfter: { threadId: newThreadId, sourceThreadId },
          });
          const threadIds = result.threadIds;
          if (threadIds) setState((current) => ({
            ...current,
            rows: updateSubthreadOrderInLoadedRows(current.rows, {
              backend: result.backend,
              federationTarget,
              parentThreadId: result.parentThreadId,
              threadIds,
            }),
          }));
        } catch {
          await refresh(parentKey);
        }
      }

      if (parentThread?.subthreadsCollapsed) {
        setState((current) => ({
          ...current,
          rows: updateSubthreadsCollapsedInLoadedRows(current.rows, {
            backend: parentBackend,
            federationTarget,
            parentThreadId,
            collapsed: false,
          }),
        }));
        void desktopApi?.setSubthreadsCollapsed?.({
          backend: parentBackend,
          federationTarget,
          parentThreadId,
          collapsed: false,
        }).catch(() => {});
      }
    },
    [desktopApi, refresh],
  );

  const readThreadWorktreeAvailability = useCallback(async (thread: NavigationThreadSummary): Promise<ThreadWorktreeAvailability> => {
    const detail = await readNavigationActionDetail({
      api: desktopApi,
      thread,
      target: readRendererFederationTarget(),
      signal: actionAbortControllerRef.current.signal,
      includeWorkspaceConfiguration: true,
      workspaceDirectoryScope: "primary",
    });
    const primary = getThreadPrimaryDirectory(detail.thread);
    const status = detail.workspaceDirectories?.find(
      (candidate) => candidate.key === primary?.id,
    )?.gitStatus;
    return {
      thread: detail.thread,
      available: status?.worktreeCreationAvailable !== false
        && Boolean(status?.worktreeCreationAvailable || status?.currentBranch || status?.branches?.length),
    };
  }, [desktopApi]);

  /**
   * The owner's whole directory index. Callers check the bridge first. An
   * index the owner is still loading throws rather than reading as complete,
   * so a half-loaded peer never answers "no such project".
   */
  const readOwnerDirectoryIndex = useCallback(
    async (
      target: FederationRemoteTarget,
      consumerId: string,
      isCancelled: () => boolean = () => false,
    ): Promise<NavigationDirectorySummary[]> => {
      const page = await readNavigationQueryRange({
        request: { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" }, pageSize: 100, federationTarget: target },
        read: (request) => desktopApi!.getNavigationQueryPage!(request, consumerId),
        isCancelled: () => !mountedRef.current || isCancelled(),
        maxBytes: 8 * 1024 * 1024,
      }).finally(() => desktopApi?.releaseNavigationQuery?.(consumerId));
      if (page.coverage.state !== "complete") {
        throw new Error("The owner is still loading its directories. Retry when it is ready.");
      }
      return page.directories ?? [];
    },
    [desktopApi],
  );

  /**
   * The checkout a sub-thread's new worktree would start from on `instanceId`
   * (undefined is this machine), and the branch it would start from. The
   * machine list and the launch both ask here, so the branch the menu shows
   * is the branch the launch uses. Undefined when that machine has no such
   * project.
   */
  const readSubthreadWorktreeCounterpart = useCallback(
    async (
      instanceId: string | undefined,
      project: ProjectIdentity,
      parentBranch: string | undefined,
    ): Promise<
      | { directory: NavigationDirectorySummary; base: SubthreadWorktreeBase }
      | undefined
    > => {
      let candidates: readonly NavigationDirectorySummary[];
      if (instanceId === undefined) {
        // A sub-thread launchpad row is a composer, not a project, even
        // when it carries the parent's path.
        candidates = directories.filter((directory) =>
          !isSubthreadLaunchpadKey(directory.key));
      } else {
        if (!desktopApi?.getNavigationQueryPage) {
          throw new Error("Desktop bridge requires bounded navigation support. Upgrade this instance.");
        }
        candidates = await readOwnerDirectoryIndex(
          { scope: "remote", instanceId },
          `subthread-worktree:${attentionViewId}:${instanceId}:${project.label}`,
        );
      }
      const directory = findPeerCounterpartDirectory(project, candidates);
      return directory
        ? { directory, base: pickSubthreadWorktreeBase(parentBranch, directory.gitStatus) }
        : undefined;
    },
    [attentionViewId, desktopApi, directories, readOwnerDirectoryIndex],
  );

  const readSubthreadWorktreeBase = useCallback(
    async (
      instanceId: string | undefined,
      project: ProjectIdentity,
      parentBranch: string | undefined,
    ): Promise<SubthreadWorktreeBase | undefined> =>
      (await readSubthreadWorktreeCounterpart(instanceId, project, parentBranch))?.base,
    [readSubthreadWorktreeCounterpart],
  );

  const createSubthread = useCallback(
    async (
      parent: NavigationThreadSummary,
      mode: ThreadWorkspaceMode = "same-worktree",
      machine?: SubthreadMachine,
    ): Promise<boolean> => {
      if (!desktopApi?.ensureDirectoryLaunchpad) {
        setCreateThreadError("Desktop bridge is missing ensureDirectoryLaunchpad().");
        return false;
      }

      let workspaceDirectories: Awaited<ReturnType<typeof readNavigationActionDetail>>["workspaceDirectories"];
      try {
        const detail = await readNavigationActionDetail({ api: desktopApi, thread: parent, target: readRendererFederationTarget(),
          signal: actionAbortControllerRef.current.signal, includeWorkspaceConfiguration: true });
        parent = detail.thread;
        workspaceDirectories = detail.workspaceDirectories;
      } catch (error) {
        setCreateThreadError(error instanceof Error ? error.message : String(error));
        return false;
      }

      const parentOwnerTarget =
        parent.federation?.ref.target ?? rendererFederationTarget;
      const parentOwnerInstanceId =
        parentOwnerTarget && isRemoteFederationTarget(parentOwnerTarget)
          ? parentOwnerTarget.instanceId
          : localFederationInstanceId;
      // By default the new thread is created on whichever instance owns
      // `parent`, so the parent link is instance-local. (This used to carry
      // the *grandparent's* instance id, because the parent recorded here used
      // to be the group root rather than the card the operator clicked.)
      //
      // A new workspace needs nothing from the parent's disk, and a new
      // worktree needs only the parent's project, so those two may start on
      // another machine. The child then names the parent's owner, which is
      // what files it under the parent across machines.
      const machineInstanceId = machine
        ? machine.instanceId ?? localFederationInstanceId
        : undefined;
      const crossMachine =
        (mode === "new-workspace" || mode === "new-worktree")
        && machine !== undefined
        && machineInstanceId !== parentOwnerInstanceId;
      if (crossMachine && !parentOwnerInstanceId) {
        setCreateThreadError("This machine has no federation identity to link the sub-thread to its parent.");
        return false;
      }

      let directory = selectThreadWorkspace(parent, mode);
      let crossMachineGitStatus: NavigationDirectoryGitStatus | undefined;
      if (crossMachine && mode === "new-worktree") {
        // The parent's checkout path means nothing on the other machine:
        // start from that machine's own checkout of the same project.
        const project = getSubthreadProjectIdentity(parent, directories);
        if (!project) {
          setCreateThreadError("This thread has no project to start a worktree from.");
          return false;
        }
        let counterpart: Awaited<ReturnType<typeof readSubthreadWorktreeCounterpart>>;
        try {
          counterpart = await readSubthreadWorktreeCounterpart(
            machine?.instanceId,
            project,
            getThreadNamedBranch(parent),
          );
        } catch (error) {
          setCreateThreadError(error instanceof Error ? error.message : String(error));
          return false;
        }
        if (!counterpart) {
          setCreateThreadError(`That machine has no project named ${project.label}.`);
          return false;
        }
        if (!counterpart.base.available) {
          setCreateThreadError(
            counterpart.base.cause === "no-branch"
              ? `${counterpart.directory.label} on that machine has no branch to start a worktree from.`
              : `${counterpart.directory.label} on that machine cannot start a worktree${counterpart.base.reason ? `: ${counterpart.base.reason}` : ""}.`,
          );
          return false;
        }
        // The menu named the base branch. A checkout that moved since then
        // is reported, never followed.
        if (machine?.baseBranch && machine.baseBranch !== counterpart.base.baseBranch) {
          setCreateThreadError(
            `${counterpart.directory.label} on that machine would now start from ${counterpart.base.baseBranch}, not ${machine.baseBranch}. Choose the machine again to start from ${counterpart.base.baseBranch}.`,
          );
          return false;
        }
        directory = {
          branchName: counterpart.base.baseBranch,
          directoryKind: "directory",
          directoryLabel: counterpart.directory.label,
          directoryPath: counterpart.directory.path,
          gitStatusSourcePath: counterpart.directory.path,
          workMode: "worktree",
        };
        crossMachineGitStatus = counterpart.directory.gitStatus;
      }
      const launchpadDirectoryPath =
        mode === "new-worktree"
          ? directory.gitStatusSourcePath ?? directory.directoryPath
          : directory.directoryPath;
      // Key the launchpad on the clicked card so each source gets its own
      // composer (two children of one parent must not collide), and link the
      // new thread to that same card — the thread it is a child of. A child
      // on another machine is keyed on that machine too, so a second machine
      // opens its own composer rather than replacing the first one's.
      const directoryKey = buildSubthreadLaunchpadKey(
        parent,
        mode,
        crossMachine ? machineInstanceId : undefined,
      );
      const federationTarget: FederationTarget | undefined = crossMachine
        ? machine?.instanceId
          ? { scope: "remote", instanceId: machine.instanceId }
          : undefined
        : parentOwnerTarget;
      const parentThreadInstanceId = crossMachine
        ? parentOwnerInstanceId
        : undefined;
      setCreatingThread({
        backend: parent.source,
        executionMode: parent.executionMode ?? "default",
      });
      setCreateThreadError(undefined);
      setLaunchpadError(undefined);
      setArchiveThreadError(undefined);
      setSetThreadModelSettingsError(undefined);

      try {
        const response = await desktopApi.ensureDirectoryLaunchpad({
          federationTarget,
          directoryKey,
          directoryKind: directory.directoryKind,
          directoryLabel: directory.directoryLabel,
          directoryPath: launchpadDirectoryPath,
          gitStatusSourcePath: directory.gitStatusSourcePath,
          // A peer's paths can equal this machine's (one home layout on two
          // Macs), so a child on another machine takes only that machine's
          // status, never a row found here by path.
          ...(crossMachine
            ? crossMachineGitStatus && federationTarget
              ? { gitStatus: crossMachineGitStatus }
              : {}
            : parent.federation
              ? {
                  gitStatus: loadedDirectoryRows(stateRef.current.rows).find(
                    (entry) =>
                      entry.path === directory.gitStatusSourcePath
                      || entry.path === directory.directoryPath,
                  )?.gitStatus,
                }
              : {}),
          currentBranch: directory.branchName,
          parentThreadId: parent.id,
          parentThreadBackend: parent.source,
          parentThreadTitle: parent.title,
          preferredBackend: parent.source,
        });
        let launchpad: NavigationLaunchpadDraft = {
          ...response.launchpad,
          federationTarget,
          parentThreadId: parent.id,
          parentThreadBackend: parent.source,
          parentThreadInstanceId,
          parentThreadTitle: parent.title,
          sourceThreadId: parent.id,
        };
        let defaults: NavigationLaunchpadDefaults = response.defaults;
        // The child inherits the parent's provider and access only where it
        // can run. An owner that cannot start the parent's provider (a peer
        // without its sign-in) names its own instead, and the draft takes
        // that provider with its own model and access.
        const ownerFallbackBackend = response.preferredBackendFallback;
        const patch: Parameters<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>[0]["patch"] = {
          ...(ownerFallbackBackend
            ? { backend: ownerFallbackBackend }
            : {
                backend: parent.source,
                executionMode: parent.executionMode ?? response.launchpad.executionMode,
              }),
          workMode: directory.workMode,
          directoryLabel: directory.directoryLabel,
          directoryPath: launchpadDirectoryPath,
          federationTarget,
          ...(directory.branchName ? { branchName: directory.branchName } : {}),
          parentThreadId: parent.id,
          parentThreadBackend: parent.source,
          parentThreadInstanceId,
          parentThreadTitle: parent.title,
        };
        if (desktopApi.updateDirectoryLaunchpad) {
          const updated = await desktopApi.updateDirectoryLaunchpad({
            federationTarget,
            directoryKey,
            patch,
          });
          const optimisticLaunchpad = {
            ...applyNavigationLaunchpadProviderSettingsPatch<NavigationLaunchpadDraft>(
              launchpad,
              patch,
            ),
            parentThreadId: parent.id,
            parentThreadBackend: parent.source,
            parentThreadInstanceId,
            parentThreadTitle: parent.title,
            sourceThreadId: parent.id,
          };
          launchpad = {
            ...mergeLaunchpadUpdateResponse(
              optimisticLaunchpad,
              updated.launchpad,
              patch,
              {
                preserveOwnerCodexEnvironmentMetadata: Boolean(federationTarget),
              },
            ),
            parentThreadId: parent.id,
            parentThreadBackend: parent.source,
            parentThreadInstanceId,
            parentThreadTitle: parent.title,
            sourceThreadId: parent.id,
          };
          defaults = updated.defaults;
        }
        setLocalLaunchpads((current) => ({
          ...current,
          [directoryKey]: launchpad,
        }));
        const pendingGitStatus = takePendingDirectoryGitStatus(directoryKey);
        const ensuredGitStatus =
          response.gitStatus !== undefined
            ? response.gitStatus
            : pendingGitStatus ?? (crossMachine
              ? crossMachineGitStatus
              : workspaceDirectories?.find((candidate) =>
                candidate.path === directory.gitStatusSourcePath || candidate.path === launchpadDirectoryPath)?.gitStatus);
        setState((current) => ({
          ...current,
          rows: applyLaunchpadUpdate(current.rows, launchpad, defaults, {
            ...(ensuredGitStatus !== undefined
              ? { gitStatus: ensuredGitStatus }
              : {}),
            gitStatusSourcePath: directory.gitStatusSourcePath,
          }),
        }));
        setSelectedItemKey(buildLaunchpadSelectionKey(directoryKey));
        return true;
      } catch (error) {
        setCreateThreadError(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        setCreatingThread(undefined);
      }
    },
    [
      desktopApi,
      directories,
      localFederationInstanceId,
      readSubthreadWorktreeCounterpart,
      rendererFederationTarget,
      takePendingDirectoryGitStatus,
      setLocalLaunchpads,
      setSelectedItemKey,
    ],
  );

  const forkThread = useCallback(
    async (
      parent: NavigationThreadSummary,
      mode: ThreadWorkspaceMode,
      target?: ThreadForkTurnTarget,
    ): Promise<boolean> => {
      if (!forkThreadRequest) {
        setCreateThreadError("Desktop bridge is missing forkThread().");
        return false;
      }

      try {
        parent = await readNavigationActionThread({ api: desktopApi, thread: parent, target: readRendererFederationTarget(), signal: actionAbortControllerRef.current.signal });
      } catch (error) {
        setCreateThreadError(error instanceof Error ? error.message : String(error));
        return false;
      }

      const directory = selectThreadWorkspace(parent, mode);

      const federationTarget = parent.federation?.ref.target ??
        readRendererFederationTarget();
      // See `createSubthread`: a fork is created on the instance that owns
      // `parent`, so its parent link never needs an instance id.
      const parentThreadInstanceId = undefined;
      const executionMode = parent.executionMode ?? "default";
      const pendingForkEnvironmentSetup = buildPendingForkEnvironmentSetup({
        directoryLabel: directory.directoryLabel,
        directoryPath: directory.directoryPath,
        mode,
        parent,
        runtime: parent.codexEnvironmentRuntime,
      });
      setCreatingThread({
        backend: parent.source,
        executionMode,
        ...(pendingForkEnvironmentSetup ? { pendingForkEnvironmentSetup } : {}),
      });
      setCreateThreadError(undefined);
      setLaunchpadError(undefined);
      setArchiveThreadError(undefined);
      setSetThreadModelSettingsError(undefined);

      try {
        const response = await forkThreadRequest({
          backend: parent.source,
          federationTarget,
          sourceThreadId: parent.id,
          parentThreadId: parent.id,
          parentThreadBackend: parent.source,
          executionMode,
          directoryKind: directory.directoryKind,
          directoryLabel: directory.directoryLabel,
          directoryPath: directory.directoryPath,
          ...(directory.branchName ? { branchName: directory.branchName } : {}),
          workMode: directory.workMode,
          model: parent.model,
          reasoningEffort: parent.reasoningEffort,
          serviceTier: parent.serviceTier,
          fastMode: parent.fastMode,
          cyberAccessProgram: parent.cyberAccessProgram,
          ...(target?.lastTurnId ? { lastTurnId: target.lastTurnId } : {}),
          ...(pendingForkEnvironmentSetup
            ? {
                codexEnvironmentSetupProgressKey:
                  pendingForkEnvironmentSetup.directoryKey,
              }
            : {}),
        });
        const now = Date.now();
        const linkedDirectories = response.linkedDirectory
          ? [response.linkedDirectory]
          : parent.linkedDirectories;
        const optimisticFork: NavigationThreadSummary = {
          id: response.threadId,
          title: parent.title,
          titleSource: parent.titleSource,
          summary: parent.summary,
          source: response.backend,
          projectKey:
            response.linkedDirectory?.worktreePath ??
            response.linkedDirectory?.path ??
            parent.projectKey,
          createdAt: now,
          updatedAt: now,
          inbox: {
            inInbox: true,
            reason: "new-thread",
          },
          executionMode: response.executionMode,
          model: parent.model,
          reasoningEffort: parent.reasoningEffort,
          serviceTier: parent.serviceTier,
          fastMode: parent.fastMode,
          cyberAccessProgram: parent.cyberAccessProgram,
          gitBranch:
            response.gitBranch ??
            (response.workMode === "worktree"
              ? "HEAD"
              : mode === "new-workspace" ? undefined : parent.gitBranch),
          observedGitBranch:
            response.observedGitBranch ??
            (response.workMode === "worktree"
              ? "HEAD"
              : mode === "new-workspace" ? undefined : parent.observedGitBranch),
          codexEnvironmentRuntime: response.codexEnvironmentRuntime,
          linkedDirectories,
          parentThreadId: parent.id,
          parentThreadBackend: parent.source,
          parentThreadInstanceId,
          federation: federationTarget
            && isRemoteFederationTarget(federationTarget)
            ? {
                ref: {
                  backend: response.backend,
                  target: federationTarget,
                  threadId: response.threadId,
                },
                instanceLabel:
                  parent.federation?.instanceLabel ?? federationTarget.instanceId,
              }
            : undefined,
        };
        const nextThreadKey = threadSummaryIdentityKey(optimisticFork);
        // Drop the fork directly below the card it was spawned from, and let
        // the order write land before the refresh below reads it back.
        await insertSubthreadBelowSource(
          parent.source,
          parent.id,
          parent.id,
          response.threadId,
          // The same target the fork was created with. Reading only
          // `parent.federation` would drop the renderer's own target, so a
          // federation window whose rows carry no explicit ref would create
          // the fork on the peer and write its order locally.
          federationTarget,
        );
        if (
          federationTarget
          && isRemoteFederationTarget(federationTarget)
          && !readRendererFederationTarget()
        ) {
          try {
            await desktopApi?.addRemoteThreadPin?.({
              ref: {
                backend: response.backend,
                target: federationTarget,
                threadId: response.threadId,
              },
              summary: optimisticFork,
              instanceLabel:
                parent.federation?.instanceLabel ?? federationTarget.instanceId,
            });
          } catch (error) {
            // The owner already created the fork. A viewer-side pin failure
            // must not report the whole fork as failed and invite a duplicate.
            console.warn("Could not add the remote fork to this thread list:", error);
          }
        }
        setOptimisticThread(optimisticFork);
        setSelectedItemKey(nextThreadKey);
        setPendingSeenThreadKey(nextThreadKey);
        await refresh(nextThreadKey, optimisticFork, true);
        return true;
      } catch (error) {
        setCreateThreadError(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        setCreatingThread(undefined);
      }
    },
    [
      desktopApi,
      forkThreadRequest,
      insertSubthreadBelowSource,
      refresh,
      setSelectedItemKey,
    ],
  );

  const openFederatedDirectoryLaunchpad = useCallback(
    async (
      target: FederationRemoteTarget,
      directory: NavigationDirectorySummary,
      remoteDirectories?: NavigationDirectorySummary[],
      requestRevision?: number,
    ): Promise<void> => {
      const openRevision =
        requestRevision ?? ++federatedLaunchpadOpenRevisionRef.current;
      if (!desktopApi?.ensureDirectoryLaunchpad) {
        if (federatedLaunchpadOpenRevisionRef.current === openRevision) {
          setLaunchpadError("Desktop bridge is missing ensureDirectoryLaunchpad().");
        }
        return;
      }

      setLaunchpadError(undefined);
      setCreateThreadError(undefined);
      setArchiveThreadError(undefined);
      setSetThreadExecutionModeError(undefined);
      setSetThreadModelSettingsError(undefined);

      try {
        const response = await desktopApi.ensureDirectoryLaunchpad({
          federationTarget: target,
          directoryKey: directory.key,
          directoryKind: directory.kind,
          directoryLabel: directory.label,
          directoryPath: directory.path,
          ...(directory.gitStatus ? { gitStatus: directory.gitStatus } : {}),
          currentBranch: directory.gitStatus?.currentBranch,
        });
        if (federatedLaunchpadOpenRevisionRef.current !== openRevision) {
          return;
        }
        const launchpad = {
          ...response.launchpad,
          federationTarget: target,
        };
        const sourceDirectories = remoteDirectories
          ?? (
            federatedLaunchpad
            && federationTargetsEqual(federatedLaunchpad.target, target)
              ? federatedLaunchpad.directories
              : [directory]
          );
        const directoriesWithLaunchpad = upsertLaunchpadDirectory(
          sourceDirectories,
          launchpad,
          {
            ...(response.gitStatus !== undefined
              ? { gitStatus: response.gitStatus }
              : {}),
          },
        );
        const launchpadDirectory = directoriesWithLaunchpad.find(
          (candidate) => candidate.key === launchpad.directoryKey,
        );
        if (!launchpadDirectory) {
          throw new Error("Could not resolve the remote launchpad directory.");
        }

        setFederatedLaunchpad({
          directories: directoriesWithLaunchpad,
          directory: launchpadDirectory,
          launchpad,
          target,
        });
        setSelectedItemKey(buildFederatedLaunchpadSelectionKey(target));
      } catch (error) {
        if (federatedLaunchpadOpenRevisionRef.current === openRevision) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [desktopApi, federatedLaunchpad, setFederatedLaunchpad, setSelectedItemKey],
  );

  /**
   * Read the owner's directory index, pick one row, and open its launchpad.
   * `pick` returns undefined when the owner has no row to offer; the message
   * it names then surfaces as the launchpad error instead of the composer
   * quietly opening somewhere the operator did not ask for.
   */
  const openFederatedLaunchpadFromOwnerIndex = useCallback(
    async (
      target: FederationRemoteTarget,
      pick: (
        ownerDirectories: NavigationDirectorySummary[],
      ) => NavigationDirectorySummary | undefined,
      missingMessage: string,
    ): Promise<void> => {
      const openRevision = ++federatedLaunchpadOpenRevisionRef.current;
      if (!desktopApi?.getNavigationQueryPage) {
        if (federatedLaunchpadOpenRevisionRef.current === openRevision) {
          setLaunchpadError("Desktop bridge requires bounded navigation support. Upgrade this instance.");
        }
        return;
      }

      setLaunchpadError(undefined);
      try {
        const indexRead = federatedDirectoryIndexes.begin(target.instanceId);
        const ownerDirectories = await readOwnerDirectoryIndex(
          target,
          `workspace-launchpad:${attentionViewId}:${openRevision}`,
          () => federatedLaunchpadOpenRevisionRef.current !== openRevision,
        );
        federatedDirectoryIndexes.record(indexRead, ownerDirectories);
        if (federatedLaunchpadOpenRevisionRef.current !== openRevision) {
          return;
        }
        const directory = pick(ownerDirectories);
        if (!directory) {
          throw new Error(missingMessage);
        }
        await openFederatedDirectoryLaunchpad(
          target,
          directory,
          ownerDirectories,
          openRevision,
        );
      } catch (error) {
        if (federatedLaunchpadOpenRevisionRef.current === openRevision) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [
      desktopApi,
      openFederatedDirectoryLaunchpad,
      attentionViewId,
      federatedDirectoryIndexes,
      readOwnerDirectoryIndex,
    ],
  );

  const openFederatedWorkspaceLaunchpad = useCallback(
    async (target: FederationRemoteTarget): Promise<void> => {
      await openFederatedLaunchpadFromOwnerIndex(
        target,
        pickOwnerWorkspaceDirectory,
        "The owner has no workspace launchpad.",
      );
    },
    [openFederatedLaunchpadFromOwnerIndex],
  );

  const openFederatedProjectLaunchpad = useCallback(
    async (
      target: FederationRemoteTarget,
      localDirectory: ProjectIdentity,
      targetLabel?: string,
    ): Promise<void> => {
      await openFederatedLaunchpadFromOwnerIndex(
        target,
        (ownerDirectories) =>
          localDirectory.kind === "workspace"
            ? pickOwnerWorkspaceDirectory(ownerDirectories)
            : findPeerCounterpartDirectory(localDirectory, ownerDirectories),
        `${targetLabel ?? "The remote peer"} has no project named ${localDirectory.label}.`,
      );
    },
    [openFederatedLaunchpadFromOwnerIndex],
  );

  const openRegisteredFederatedProject = useCallback(
    async (target: FederationRemoteTarget, project: import("@pwragent/shared/contracts/remote-projects").RegisteredRemoteProject) => {
      const revision = ++federatedLaunchpadOpenRevisionRef.current;
      await openFederatedDirectoryLaunchpad(target, {
        key: project.directoryKey, label: project.directoryLabel, path: project.directoryPath,
        kind: "directory",
      }, undefined, revision);
      if (federatedLaunchpadOpenRevisionRef.current !== revision || !desktopApi?.getNavigationQueryPage) return;
      const read = federatedDirectoryIndexes.begin(target.instanceId);
      void readOwnerDirectoryIndex(target, `workspace-launchpad:${attentionViewId}:${revision}`,
        () => federatedLaunchpadOpenRevisionRef.current !== revision).then((directories) => {
        if (federatedLaunchpadOpenRevisionRef.current !== revision) return;
        federatedDirectoryIndexes.record(read, directories);
        setFederatedLaunchpad((current) => current && federationTargetsEqual(current.target, target)
          && current.directory.key === project.directoryKey ? {
            ...current,
            directories: upsertLaunchpadDirectory(directories, current.launchpad),
          } : current);
      }).catch(() => { /* The registered project is already open. */ });
    },
    [attentionViewId, desktopApi, federatedDirectoryIndexes, openFederatedDirectoryLaunchpad, readOwnerDirectoryIndex, setFederatedLaunchpad],
  );

  const federatedTargetHasProject = useCallback(
    async (
      target: FederationRemoteTarget,
      localDirectory: ProjectIdentity,
    ): Promise<boolean> => {
      if (localDirectory.kind === "workspace") {
        return true;
      }
      if (!desktopApi?.getNavigationQueryPage) {
        return false;
      }
      // The whole index, not a label filter: the origin match is what lets
      // "PwrAgnt" here find "PwrAgent" there, and a name filter would drop it
      // before the comparison ever ran. One index answers every project.
      const watchDirectorySet = desktopApi.watchFederatedDirectorySet;
      return federatedDirectoryIndexes.hasProject(
        target.instanceId,
        localDirectory,
        (indexRead) => readOwnerDirectoryIndex(
          target,
          `project-target:${attentionViewId}:${target.instanceId}:${indexRead.sequence}`,
        ),
        watchDirectorySet
          ? async () => (await watchDirectorySet({ instanceId: target.instanceId })).watch?.generation
          : undefined,
      );
    },
    [attentionViewId, desktopApi, federatedDirectoryIndexes, readOwnerDirectoryIndex],
  );

  const findFederatedCounterpartDirectory = useCallback(
    async (
      target: FederationRemoteTarget,
      localDirectory: ProjectIdentity,
    ): Promise<NavigationDirectorySummary | undefined> => {
      if (!desktopApi?.getNavigationQueryPage) {
        return undefined;
      }
      const ownerDirectories = await readOwnerDirectoryIndex(
        target,
        `project-counterpart:${attentionViewId}:${target.instanceId}:${localDirectory.label}`,
      );
      return findPeerCounterpartDirectory(localDirectory, ownerDirectories);
    },
    [attentionViewId, desktopApi, readOwnerDirectoryIndex],
  );

  const restoreFederatedLaunchpad = useCallback(
    async (
      target: FederationRemoteTarget,
      directoryKey: string,
      options?: { offline?: boolean; targetLabel?: string },
    ): Promise<void> => {
      // Navigating away does not end the peer session, so the common Back is
      // a pure selection change: same composer, same draft, no peer round trip.
      if (
        federatedLaunchpad
        && federationTargetsEqual(federatedLaunchpad.target, target)
        && federatedLaunchpad.launchpad.directoryKey === directoryKey
      ) {
        ++federatedLaunchpadOpenRevisionRef.current;
        setLaunchpadError(undefined);
        setSelectedItemKey(buildFederatedLaunchpadSelectionKey(target));
        return;
      }
      if (options?.offline) {
        // Nothing can be read from an offline owner. Bring back the session
        // as it was left, draft included; the composer shows the machine as
        // offline and holds sends until it reconnects.
        ++federatedLaunchpadOpenRevisionRef.current;
        const cached = federatedLaunchpadSessionsRef.current.get(
          federatedLaunchpadSessionKey(target, directoryKey),
        );
        if (!cached) {
          setLaunchpadError(
            `${options.targetLabel ?? "The remote peer"} is offline. Try again when it reconnects.`,
          );
          return;
        }
        setLaunchpadError(undefined);
        setFederatedLaunchpad(cached);
        setSelectedItemKey(buildFederatedLaunchpadSelectionKey(target));
        return;
      }
      // The session moved on (another machine, another project, or a send).
      // Reopen the same project on the owner; its draft is viewer-local and
      // comes back with the launchpad. A project the owner has since dropped
      // falls back to its Workspaces launchpad rather than to nothing.
      await openFederatedLaunchpadFromOwnerIndex(
        target,
        (ownerDirectories) =>
          ownerDirectories.find((directory) => directory.key === directoryKey)
          ?? pickOwnerWorkspaceDirectory(ownerDirectories),
        "The owner has no workspace launchpad.",
      );
    },
    [federatedLaunchpad, openFederatedLaunchpadFromOwnerIndex, setFederatedLaunchpad, setSelectedItemKey],
  );

  const openDirectoryLaunchpad = useCallback(
    async (
      directory: NavigationDirectorySummary,
      preferredBackend?: AppServerBackendKind
    ): Promise<boolean> => {
      if (!desktopApi?.ensureDirectoryLaunchpad) {
        setLaunchpadError("Desktop bridge is missing ensureDirectoryLaunchpad().");
        return false;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      setLaunchpadError(undefined);
      setCreateThreadError(undefined);
      setArchiveThreadError(undefined);
      setSetThreadExecutionModeError(undefined);
      setSetThreadModelSettingsError(undefined);

      try {
        const response = await desktopApi.ensureDirectoryLaunchpad({
          federationTarget: rendererFederationTarget,
          directoryKey: directory.key,
          directoryKind: directory.kind,
          directoryLabel: directory.label,
          directoryPath: directory.path,
          ...(directory.gitStatus ? { gitStatus: directory.gitStatus } : {}),
          currentBranch: directory.gitStatus?.currentBranch,
          preferredBackend,
        });
        setLocalLaunchpads((current) => ({
          ...current,
          [directory.key]: response.launchpad,
        }));
        setState((current) => ({
          ...current,
          rows: applyLaunchpadUpdate(
            current.rows,
            response.launchpad,
            response.defaults,
            {
              ...(response.gitStatus !== undefined
                ? { gitStatus: response.gitStatus }
                : {}),
              preserveExistingDirectoryAuthority: Boolean(
                rendererFederationTarget,
              ),
            },
          ),
        }));
        setSelectedItemKey(buildLaunchpadSelectionKey(directory.key));
        return true;
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
        return false;
      }
    },
    [desktopApi, rendererFederationTarget, setLaunchpadError, setLocalLaunchpads, setSelectedItemKey, setSetThreadExecutionModeError, setSetThreadModelSettingsError]
  );

  // Switch the composer to the directory-less "workspace" launchpad. Backs the
  // "Chat without a directory" row in the project picker. Reuses the existing
  // workspace pseudo-directory when the snapshot already has one, otherwise
  // synthesizes the same key/label `resolveCreateThreadTargetDirectory` falls
  // back to so both entry points land on the identical launchpad.
  const openWorkspaceLaunchpad = useCallback(
    async (preferredBackend?: AppServerBackendKind): Promise<void> => {
      const workspaceDirectory = directories.find(
        (directory) => directory.kind === "workspace"
      );
      await openDirectoryLaunchpad(
        workspaceDirectory
          ? {
              ...workspaceDirectory,
              label: formatDirectoryDisplayLabel(workspaceDirectory) ?? ROOT_NEW_THREAD_WORKSPACE_LABEL,
            }
          : {
              key: ROOT_NEW_THREAD_WORKSPACE_LAUNCHPAD_KEY,
              kind: "workspace",
              label: ROOT_NEW_THREAD_WORKSPACE_LABEL,
            },
        preferredBackend
      );
    },
    [directories, openDirectoryLaunchpad]
  );

  /**
   * Resolve where a launchpad lands when its machine chip moves it: the same
   * project on `instanceId` (undefined is this machine). The composer moves
   * its draft to the returned key before `open` switches the selection, so
   * nothing typed is lost on the hop. A machine without the project answers
   * undefined and an error, never that machine's Workspaces.
   */
  const planLaunchpadMachineRetarget = useCallback(
    async (
      project: ProjectIdentity,
      instanceId: string | undefined,
      targetLabel?: string,
    ): Promise<{ directoryKey: string; open: () => Promise<void> } | undefined> => {
      // A later pick supersedes this one, so a slow peer's index read cannot
      // land after a faster one and open the machine the operator left.
      const openRevision = ++federatedLaunchpadOpenRevisionRef.current;
      setLaunchpadError(undefined);
      if (instanceId === undefined) {
        const directory = project.kind === "workspace"
          ? pickOwnerWorkspaceDirectory(directories)
          : findPeerCounterpartDirectory(project, directories);
        if (!directory) {
          setLaunchpadError(`This machine has no project named ${project.label}.`);
          return undefined;
        }
        return {
          directoryKey: directory.key,
          open: async () => {
            await openDirectoryLaunchpad(directory);
          },
        };
      }
      if (!desktopApi?.getNavigationQueryPage) {
        setLaunchpadError("Desktop bridge requires bounded navigation support. Upgrade this instance.");
        return undefined;
      }
      const target = { scope: "remote", instanceId } as const;
      const superseded = () => federatedLaunchpadOpenRevisionRef.current !== openRevision;
      try {
        const indexRead = federatedDirectoryIndexes.begin(instanceId);
        const ownerDirectories = await readOwnerDirectoryIndex(
          target,
          `launchpad-machine:${attentionViewId}:${openRevision}`,
          superseded,
        );
        federatedDirectoryIndexes.record(indexRead, ownerDirectories);
        if (superseded()) {
          return undefined;
        }
        const directory = project.kind === "workspace"
          ? pickOwnerWorkspaceDirectory(ownerDirectories)
          : findPeerCounterpartDirectory(project, ownerDirectories);
        if (!directory) {
          throw new Error(`${targetLabel ?? "The remote peer"} has no project named ${project.label}.`);
        }
        return {
          directoryKey: directory.key,
          open: () => openFederatedDirectoryLaunchpad(target, directory, ownerDirectories, openRevision),
        };
      } catch (error) {
        if (!superseded()) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
        return undefined;
      }
    },
    [
      attentionViewId,
      desktopApi,
      directories,
      federatedDirectoryIndexes,
      openDirectoryLaunchpad,
      openFederatedDirectoryLaunchpad,
      readOwnerDirectoryIndex,
    ],
  );

  const recordPickDirectoryError = useCallback((message?: string): void => {
    lastPickDirectoryErrorRef.current = message;
    setPickDirectoryError(message);
  }, []);

  const pickAndRegisterDirectory = useCallback(
    async (preferredBackend?: AppServerBackendKind): Promise<string | undefined> => {
      // Two-step OS-dialog → register-as-launchpad flow (issue #223).
      // We separate the cancel path (silent — the user closed the
      // dialog) from the validation-failure path (loud — we surface
      // the inline error so the picker can render it). The success
      // path navigates to the new directory's launchpad immediately
      // so the composer focuses the just-added directory without an
      // extra click.
      recordPickDirectoryError(undefined);
      if (rendererFederationTarget) {
        return undefined;
      }
      if (
        !desktopApi?.pickDirectoryFromDisk ||
        !desktopApi?.registerDirectoryFromDisk
      ) {
        recordPickDirectoryError(
          "Desktop bridge is missing the directory picker.",
        );
        return undefined;
      }

      setPickingDirectory(true);

      let pendingPickedDirectoryKey: string | undefined;
      try {
        const pick = await desktopApi.pickDirectoryFromDisk();
        if (pick.canceled) {
          return undefined;
        }
        const result = await directoryGit.register(() => desktopApi.registerDirectoryFromDisk!({
          path: pick.path,
          preferredBackend,
        }));
        if (!result.ok) {
          recordPickDirectoryError(result.message);
          return undefined;
        }
        updateRemovedDirectoryKey(result.directoryKey, false);
        pendingPickedDirectoryKey = result.directoryKey;
        pendingPickedLaunchpadRef.current.set(result.directoryKey, result.launchpad);
        if (result.gitStatus === undefined) directoryGit.patch(result.directoryKey, result.gitStatusFetchedAt);
        pendingDirectoryGitStatusRef.current.delete(result.directoryKey);
        setLocalLaunchpads((current) => ({
          ...current,
          [result.directoryKey]: result.launchpad,
        }));
        setState((current) => ({
          ...current,
          rows: applyRegisteredLaunchpad(current.rows, result),
        }));
        const selectionKey = buildLaunchpadSelectionKey(result.directoryKey);
        setSelectedItemKey(selectionKey);
        const finishRefresh = result.gitStatus !== undefined
          ? directoryGit.beginRegistrationRefresh(result.directoryKey, result.gitStatusFetchedAt) : undefined;
        try {
          await refresh(selectionKey, undefined, true);
        } finally {
          finishRefresh?.();
        }
        const pickedLaunchpad =
          pendingPickedLaunchpadRef.current.get(result.directoryKey) ??
          result.launchpad;
        setState((current) => ({
          ...current,
          rows: applyLaunchpadUpdateIfMissing(current.rows, pickedLaunchpad, result.defaults),
        }));
        await desktopApi.refreshDirectoryGitStatuses?.({
          directoryKeys: [result.directoryKey],
          force: true,
        });
        return result.directoryKey;
      } catch (error) {
        if (pendingPickedDirectoryKey) {
          // Registration committed and its launchpad is already selected.
          // A follow-up metadata failure must not report that adding it failed.
          console.warn("Could not refresh metadata after adding the directory:", error);
        } else {
          recordPickDirectoryError(
            error instanceof Error ? error.message : String(error),
          );
        }
        return pendingPickedDirectoryKey;
      } finally {
        if (pendingPickedDirectoryKey) {
          pendingPickedLaunchpadRef.current.delete(pendingPickedDirectoryKey);
        }
        setPickingDirectory(false);
      }
    },
    [desktopApi, directoryGit, recordPickDirectoryError, refresh, rendererFederationTarget, setLocalLaunchpads, setSelectedItemKey, updateRemovedDirectoryKey],
  );

  const pickDirectoryForReference = useCallback(async (): Promise<
    { label: string; path: string } | undefined
  > => {
    // No-navigation sibling of pickAndRegisterDirectory: the composer's
    // reference pickers register the picked directory (so the tracked set
    // and the `@` autocomplete know it) but keep the current selection —
    // the caller mints a chip in place instead of moving to the new
    // launchpad. Same cancel-vs-failure split as the sibling: cancel is
    // silent, validation failure surfaces via `pickDirectoryError`.
    lastPickDirectoryErrorRef.current = undefined;
    if (rendererFederationTarget) {
      return undefined;
    }
    if (
      !desktopApi?.pickDirectoryFromDisk ||
      !desktopApi?.registerDirectoryFromDisk
    ) {
      recordPickDirectoryError("Desktop bridge is missing the directory picker.");
      return undefined;
    }

    recordPickDirectoryError(undefined);
    setPickingDirectory(true);
    try {
      const pick = await desktopApi.pickDirectoryFromDisk();
      if (pick.canceled) {
        return undefined;
      }
      const result = await directoryGit.register(() => desktopApi.registerDirectoryFromDisk!({
        path: pick.path,
      }));
      if (!result.ok) {
        recordPickDirectoryError(result.message);
        return undefined;
      }
      updateRemovedDirectoryKey(result.directoryKey, false);
      directoryGit.patch(result.directoryKey, result.gitStatusFetchedAt);
      pendingDirectoryGitStatusRef.current.delete(result.directoryKey);
      setLocalLaunchpads((current) => ({
        ...current,
        [result.directoryKey]: result.launchpad,
      }));
      setState((current) => ({
        ...current,
        rows: applyRegisteredLaunchpad(current.rows, result),
      }));
      return {
        label: result.launchpad.directoryLabel,
        path: result.launchpad.directoryPath ?? pick.path,
      };
    } catch (error) {
      recordPickDirectoryError(
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    } finally {
      setPickingDirectory(false);
    }
  }, [desktopApi, directoryGit, recordPickDirectoryError, rendererFederationTarget, setLocalLaunchpads, updateRemovedDirectoryKey]);

  const addProjectDirectory = useCallback(async (): Promise<string | undefined> => {
    const directoryKey = await pickAndRegisterDirectory();
    // Nothing on screen renders `pickDirectoryError` for this entry point,
    // so publish the outcome to the notice stack. A cancel or a success
    // records `undefined`, which takes any prior notice down.
    publishAddDirectoryError(lastPickDirectoryErrorRef.current);
    if (directoryKey) {
      updateBrowseMode("directories");
    }
    return directoryKey;
  }, [
    pickAndRegisterDirectory,
    publishAddDirectoryError,
    updateBrowseMode,
  ]);

  const pickAndAttachDirectoryToSelectedThread = useCallback(async (): Promise<void> => {
    if (rendererFederationTarget) {
      return;
    }
    if (
      !desktopApi?.pickDirectoryFromDisk ||
      !desktopApi.attachDirectoryToThread
    ) {
      setPickDirectoryError("Desktop bridge is missing the directory picker.");
      return;
    }
    if (!selectedThread) {
      setPickDirectoryError("Select a thread before adding a directory.");
      return;
    }

    const selectionAtStart = displaySelectionKeyRef.current;
    setPickDirectoryError(undefined);
    setPickingDirectory(true);
    try {
      const pick = await desktopApi.pickDirectoryFromDisk();
      if (pick.canceled) {
        return;
      }
      const result = await desktopApi.attachDirectoryToThread({
        backend: selectedThread.source,
        threadId: selectedThread.id,
        path: pick.path,
        preferredBackend: selectedThread.source,
      });
      if (!result.ok) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setPickDirectoryError(result.message);
        }
        return;
      }
      await refresh(threadSummaryIdentityKey(selectedThread));
    } catch (error) {
      if (displaySelectionKeyRef.current === selectionAtStart) {
        setPickDirectoryError(
          error instanceof Error ? error.message : String(error),
        );
      }
    } finally {
      setPickingDirectory(false);
    }
  }, [desktopApi, refresh, rendererFederationTarget, selectedThread]);

  const attachDirectoryPathsToThread = useCallback(
    async (
      target: {
        backend: AppServerBackendKind;
        federationTarget?: FederationTarget;
        threadId: string;
      },
      paths: string[],
    ): Promise<void> => {
      // Composer `@`-reference links (no OS dialog — the paths are already
      // known). The caller names the thread explicitly so a selection
      // change during the send cannot misdirect the attach. Failures stay
      // non-fatal: the sent turn carries the path as text either way, so a
      // failed link only loses the association.
      if (!desktopApi?.attachDirectoryToThread || paths.length === 0) {
        return;
      }

      let attachedAny = false;
      for (const path of paths) {
        try {
          const result = await desktopApi.attachDirectoryToThread({
            backend: target.backend,
            federationTarget:
              target.federationTarget ?? rendererFederationTarget,
            threadId: target.threadId,
            path,
            preferredBackend: target.backend,
          });
          if (result.ok) {
            attachedAny = true;
          } else {
            console.warn(
              `Could not link referenced directory ${path}: ${result.message}`,
            );
          }
        } catch (error) {
          console.warn(
            `Could not link referenced directory ${path}:`,
            error,
          );
        }
      }
      if (attachedAny) {
        try {
          const effectiveTarget = target.federationTarget ?? rendererFederationTarget;
          await refresh(
            effectiveTarget && isRemoteFederationTarget(effectiveTarget)
              ? federatedThreadIdentityKey({
                  backend: target.backend,
                  target: effectiveTarget,
                  threadId: target.threadId,
                })
              : buildThreadIdentityKey(target.backend, target.threadId),
          );
        } catch (error) {
          // The attach itself landed and the threadDirectories/updated
          // event will still reach the snapshot; a failed refresh here is
          // not worth surfacing (and the caller fire-and-forgets us).
          console.warn("Could not refresh after linking directories:", error);
        }
      }
    },
    [desktopApi, refresh, rendererFederationTarget],
  );

  const clearPickDirectoryError = useCallback((): void => {
    setPickDirectoryError(undefined);
  }, []);

  const updateDirectoryLaunchpad = useCallback(
    async (
      directoryKey: string,
      changes: Parameters<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>[0]["patch"],
      options?: {
        stickySettingsChanged?: boolean;
        explicitModelSelection?: boolean;
        /**
         * Whose draft this is. A pinned peer's draft and this window's own
         * draft can share a directory key, so the key alone picks whichever
         * one is open. Composer names the owner of the scope it saves.
         */
        owner?: FederationTarget;
      }
    ): Promise<void> => {
      if (!desktopApi?.updateDirectoryLaunchpad) {
        setLaunchpadError("Desktop bridge is missing updateDirectoryLaunchpad().");
        return;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      setLaunchpadError(undefined);
      const draftOwner = localLaunchpadsRef.current[directoryKey]?.federationTarget;
      const owner = options?.owner ?? (isSubthreadLaunchpadKey(directoryKey) ? draftOwner : undefined);
      // This window's own drafts: local in the main window, the peer's in a
      // remote window, where main fills the owner in.
      const ownsWindowDraft = owner !== undefined && (
        owner.scope === "local"
        || federationTargetsEqual(owner, rendererFederationTarget)
        || Boolean(draftOwner && federationTargetsEqual(owner, draftOwner))
      );
      const federatedSelection =
        activeFederatedLaunchpad
        && activeFederatedLaunchpad.launchpad.directoryKey === directoryKey
        && !ownsWindowDraft
        && (!owner || federationTargetsEqual(owner, activeFederatedLaunchpad.target))
          ? activeFederatedLaunchpad
          : undefined;
      // Carry the same edit identity in optimistic state and the eventual owner write,
      // sourcing `syncedOwnerSettingsKey` only from the matching target's draft.
      const syncedOwnerSettingsKey = federatedSelection
        ? federatedSelection.launchpad.syncedOwnerSettingsKey
        : ownsWindowDraft || !owner
          ? localLaunchpadsRef.current[directoryKey]?.syncedOwnerSettingsKey
          : undefined;
      const patch = {
        ...(syncedOwnerSettingsKey !== undefined && !("syncedOwnerSettingsKey" in changes)
          ? { syncedOwnerSettingsKey }
          : {}),
        ...changes,
        draftEditId: crypto.randomUUID(),
      };
      if (owner?.scope === "remote" && !ownsWindowDraft && !federatedSelection) {
        // A peer's draft this window no longer shows: save it, change nothing
        // on screen.
        try {
          await desktopApi.updateDirectoryLaunchpad({
            federationTarget: owner,
            directoryKey,
            patch,
            stickySettingsChanged: options?.stickySettingsChanged,
            explicitModelSelection: options?.explicitModelSelection,
          });
        } catch (error) {
          console.warn("Failed to save off-screen peer launchpad draft:", error);
        }
        return;
      }
      const launchpadUpdateKey = federatedSelection
        ? `${federatedSelection.target.instanceId}:${directoryKey}`
        : directoryKey;
      const revision =
        (launchpadUpdateRevisionRef.current.get(launchpadUpdateKey) ?? 0) + 1;
      launchpadUpdateRevisionRef.current.set(launchpadUpdateKey, revision);
      const draftTarget = federatedSelection?.target ?? owner ?? rendererFederationTarget;
      const rememberModelSettings = options?.explicitModelSelection && draftTarget?.scope === "remote";
      const applyDraftPatch = (launchpad: NavigationLaunchpadDraft) =>
        applyLaunchpadDraftSettingsPatch(launchpad, patch, rememberModelSettings);

      if (federatedSelection) {
        const applyFederatedPatch = (
          launchpad: NavigationLaunchpadDraft,
        ): NavigationLaunchpadDraft => ({
          ...applyDraftPatch(launchpad),
          directoryKey,
          federationTarget: federatedSelection.target,
          updatedAt: Date.now(),
        });
        setFederatedLaunchpad((current) =>
          current
          && federationTargetsEqual(current.target, federatedSelection.target)
          && current.launchpad.directoryKey === directoryKey
            ? {
                ...current,
                launchpad: applyFederatedPatch(current.launchpad),
              }
            : current,
        );

        try {
          const response = await desktopApi.updateDirectoryLaunchpad({
            federationTarget: federatedSelection.target,
            directoryKey,
            patch,
            stickySettingsChanged: options?.stickySettingsChanged,
            explicitModelSelection: options?.explicitModelSelection,
          });
          if (launchpadUpdateRevisionRef.current.get(launchpadUpdateKey) !== revision) {
            return;
          }
          setFederatedLaunchpad((current) =>
            current
            && federationTargetsEqual(current.target, federatedSelection.target)
            && current.launchpad.directoryKey === directoryKey
              ? {
                  ...current,
                  launchpad: {
                    ...mergeLaunchpadUpdateResponse(
                      current.launchpad,
                      response.launchpad,
                      patch,
                      // The response carries no environments: those are
                      // the owner's, already held here.
                      { preserveOwnerCodexEnvironmentMetadata: true },
                    ),
                    federationTarget: federatedSelection.target,
                  },
                }
              : current,
          );
        } catch (error) {
          if (launchpadUpdateRevisionRef.current.get(launchpadUpdateKey) !== revision) {
            return;
          }
          if (displaySelectionKeyRef.current === selectionAtStart) {
            setLaunchpadError(error instanceof Error ? error.message : String(error));
          }
        }
        return;
      }

      setState((current) => {
        const currentResponse = current.rows;
        const currentLaunchpad = loadedDirectoryRows(currentResponse).find(
          (directory) => directory.key === directoryKey
        )?.launchpad;
        if (!currentResponse || !currentLaunchpad) {
          return current;
        }

        return {
          ...current,
          rows: applyLaunchpadUpdate(
            currentResponse,
            {
              ...applyDraftPatch(currentLaunchpad),
              directoryKey,
              updatedAt: Date.now(),
            },
            currentResponse.launchpadDefaults
          ),
        };
      });
      setLocalLaunchpads((current) => {
        const currentLaunchpad = current[directoryKey];
        if (!currentLaunchpad) {
          return current;
        }
        return {
          ...current,
          [directoryKey]: {
            ...applyDraftPatch(currentLaunchpad),
            directoryKey,
            updatedAt: Date.now(),
          },
        };
      });
      const pendingPickedLaunchpad = pendingPickedLaunchpadRef.current.get(directoryKey);
      if (pendingPickedLaunchpad) {
        pendingPickedLaunchpadRef.current.set(directoryKey, {
          ...applyDraftPatch(pendingPickedLaunchpad),
          directoryKey,
          updatedAt: Date.now(),
        });
      }

      try {
        const response = await desktopApi.updateDirectoryLaunchpad({
          ...(draftTarget?.scope === "remote" ? { federationTarget: draftTarget } : {}),
          directoryKey,
          patch,
          stickySettingsChanged: options?.stickySettingsChanged,
          explicitModelSelection: options?.explicitModelSelection,
        });
        if (launchpadUpdateRevisionRef.current.get(launchpadUpdateKey) !== revision) {
          return;
        }
        setLocalLaunchpads((current) =>
          current[directoryKey]
            ? {
                ...current,
                [directoryKey]: mergeLaunchpadUpdateResponse(
                  current[directoryKey],
                  response.launchpad,
                  patch,
                  {
                    preserveOwnerCodexEnvironmentMetadata: draftTarget?.scope === "remote",
                  },
                ),
              }
            : current
        );
        setState((current) => ({
          ...current,
          rows: applyLaunchpadUpdate(
            current.rows,
            mergeLaunchpadUpdateResponse(
              loadedDirectoryRows(current.rows).find(
                (directory) => directory.key === directoryKey
              )?.launchpad,
              response.launchpad,
              patch,
              {
                preserveOwnerCodexEnvironmentMetadata: draftTarget?.scope === "remote",
              },
            ),
            response.defaults
          ),
        }));
        const nextPendingPickedLaunchpad =
          pendingPickedLaunchpadRef.current.get(directoryKey);
        if (nextPendingPickedLaunchpad) {
          pendingPickedLaunchpadRef.current.set(
            directoryKey,
            mergeLaunchpadUpdateResponse(
              nextPendingPickedLaunchpad,
              response.launchpad,
              patch,
              {
                preserveOwnerCodexEnvironmentMetadata: draftTarget?.scope === "remote",
              },
            ),
          );
        }
      } catch (error) {
        if (launchpadUpdateRevisionRef.current.get(launchpadUpdateKey) !== revision) {
          return;
        }
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [activeFederatedLaunchpad, desktopApi, rendererFederationTarget, setFederatedLaunchpad, setLaunchpadError, setLocalLaunchpads]
  );

  const resetDirectoryLaunchpad = useCallback(
    async (directoryKey: string): Promise<void> => {
      if (!desktopApi?.resetDirectoryLaunchpad) {
        setLaunchpadError("Desktop bridge is missing resetDirectoryLaunchpad().");
        return;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      setLaunchpadError(undefined);

      try {
        if (
          activeFederatedLaunchpad
          && activeFederatedLaunchpad.launchpad.directoryKey === directoryKey
        ) {
          await desktopApi.resetDirectoryLaunchpad({
            federationTarget: activeFederatedLaunchpad.target,
            directoryKey,
          });
          setFederatedLaunchpad(undefined);
          setSelectedItemKey((current) =>
            current === buildFederatedLaunchpadSelectionKey(
              activeFederatedLaunchpad.target,
            )
              ? undefined
              : current,
          );
          return;
        }
        const response = await desktopApi.resetDirectoryLaunchpad({ directoryKey });
        setLocalLaunchpads((current) => {
          if (!current[directoryKey]) {
            return current;
          }
          const next = { ...current };
          delete next[directoryKey];
          return next;
        });
        setState((current) => ({
          ...current,
          rows: applyLaunchpadReset(
            current.rows,
            response.directoryKey,
            response.defaults
          ),
        }));
        setSelectedItemKey((current) =>
          current === buildLaunchpadSelectionKey(directoryKey)
            ? getFallbackSelectionKey(
                state.rows
                  ? applyLaunchpadReset(state.rows, response.directoryKey, response.defaults)!
                  : {
                      threadRows: indexLoadedThreadRows(threads),
                      
                      directoryRows: indexLoadedDirectoryRows(directories),
                      launchpadDefaults: response.defaults,
                    },
                optimisticThread
                  ? threadSummaryIdentityKey(optimisticThread)
                  : undefined
              )
            : current
        );
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
      }
    },
    [
      activeFederatedLaunchpad,
      desktopApi,
      directories,
      optimisticThread,
      state.rows,
      threads,
      setFederatedLaunchpad,
      setLaunchpadError,
      setLocalLaunchpads,
      setSelectedItemKey,
    ]
  );

  const markDirectoriesSeen = useCallback(async (directoryKeys: string[]): Promise<void> => {
    onThreadActionErrorRef.current?.({ kind: "mark-directory-read", message: undefined });
    const displayed = stateRef.current.rows?.directoryRows;
    try {
      if (!desktopApi?.markNavigationDirectorySeen) throw new Error("Upgrade this instance to mark directory membership read on its owner.");
      for (const directoryKey of new Set(directoryKeys)) {
        const displayedMembershipRevision = displayed?.get(directoryKey)?.ownerMembershipRevision;
        await desktopApi.markNavigationDirectorySeen({ directoryKey, federationTarget: readRendererFederationTarget(),
          ...(displayedMembershipRevision !== undefined ? { displayedMembershipRevision } : {}),
        });
      }
      await refresh();
    } catch (error) {
      onThreadActionErrorRef.current?.({ kind: "mark-directory-read", message: error instanceof Error ? error.message : String(error) });
    }
  }, [desktopApi, refresh]);

  const archiveDirectories = useCallback(async (directoryKeys: string[]): Promise<void> => {
    setArchiveThreadError(undefined);
    setArchiveThreadNotice(undefined);
    const displayed = stateRef.current.rows?.directoryRows;
    const failures: string[] = [];
    for (const directoryKey of new Set(directoryKeys)) {
      try {
        if (!desktopApi?.removeNavigationDirectory) throw new Error("Upgrade this instance to archive projects through owner navigation.");
        const displayedMembershipRevision = displayed?.get(directoryKey)?.ownerMembershipRevision;
        const response = await desktopApi.removeNavigationDirectory({
          directoryKey, archiveThreads: true, federationTarget: readRendererFederationTarget(),
          ...(displayedMembershipRevision !== undefined ? { displayedMembershipRevision } : {}),
        });
        const notice = formatArchiveCleanupNotice(response.cleanup ?? []);
        if (notice) setArchiveThreadNotice(notice);
        if (response.skippedBusy) {
          failures.push(`${directoryKey.replace(/^directory:/, "")}: ${archiveSkippedBusyText(response.skippedBusy)}`);
        }
        if (!directoryKey.startsWith("directory:") || response.registrationRetained) continue;
        updateRemovedDirectoryKey(directoryKey, true);
        setLocalLaunchpads((current) => {
          const next = { ...current };
          delete next[directoryKey];
          return next;
        });
        setSelectedItemKey((current) =>
          current === buildLaunchpadSelectionKey(directoryKey) ? undefined : current,
        );
      } catch (error) {
        failures.push(`${directoryKey.replace(/^directory:/, "")}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    invalidateNavigation();
    await refresh();
    if (failures.length) setArchiveThreadError(failures.join("\n"));
  }, [desktopApi, invalidateNavigation, refresh, setLocalLaunchpads, setSelectedItemKey, updateRemovedDirectoryKey]);

  /** The owner validates complete membership before local state is removed. */
  const removeDirectory = useCallback(
    async (directoryKey: string): Promise<void> => {
      if (!desktopApi?.removeNavigationDirectory) {
        setLaunchpadError("Upgrade this instance to remove a directory through owner navigation.");
        return;
      }

      const directory = directories.find(
        (candidate) => candidate.key === directoryKey,
      );
      if (
        !directory
        || isSubthreadLaunchpadKey(directoryKey)
      ) {
        return;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      setLaunchpadError(undefined);
      try {
        await desktopApi.removeNavigationDirectory({
          directoryKey, federationTarget: readRendererFederationTarget(),
        });
        updateRemovedDirectoryKey(directoryKey, true);
        invalidateNavigation();
        setLocalLaunchpads((current) => {
          if (!current[directoryKey]) {
            return current;
          }
          const next = { ...current };
          delete next[directoryKey];
          return next;
        });
        setState((current) => {
          if (!current.rows) {
            return current;
          }
          return {
            ...current,
            rows: {
              ...current.rows,
              directoryRows: indexLoadedDirectoryRows(loadedDirectoryRows(current.rows).filter(
                (directory) =>
                  directory.key !== directoryKey,
              )),
            },
          };
        });
        setSelectedItemKey((current) =>
          current === buildLaunchpadSelectionKey(directoryKey) ? undefined : current,
        );
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setLaunchpadError(error instanceof Error ? error.message : String(error));
        }
        await refresh();
      }
    },
    [desktopApi, directories, refresh, invalidateNavigation, setLaunchpadError, setLocalLaunchpads, setSelectedItemKey, updateRemovedDirectoryKey],
  );

  const materializeDirectoryLaunchpad = useCallback(
    async (
      directoryKey: string,
      input?: AppServerTurnInputItem[],
      collaborationMode?: AppServerCollaborationModeRequest,
      reviewTarget?: AppServerReviewTarget,
      parentThreadId?: string,
      extraDirectoryPaths?: string[],
      scheduledFor?: number,
      onMaterialized?: (
        thread: NavigationThreadSummary,
        composerScopeKey: string,
      ) => void,
    ): Promise<void> => {
      if (!desktopApi?.materializeDirectoryLaunchpad) {
        const message = "Desktop bridge is missing materializeDirectoryLaunchpad().";
        setLaunchpadError(message);
        throw new Error(message);
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      let selectionKeyAtMaterializationStart = selectedItemKeyRef.current;
      const federatedSelection =
        activeFederatedLaunchpad
        && activeFederatedLaunchpad.launchpad.directoryKey === directoryKey
          ? activeFederatedLaunchpad
          : undefined;
      const directory = federatedSelection?.directory
        ?? directories.find((candidate) => candidate.key === directoryKey);
      let launchpad = federatedSelection?.launchpad ?? directory?.launchpad;
      const target = federatedSelection?.target ?? launchpad?.federationTarget ?? rendererFederationTarget;
      let initialConfiguration = launchpadConfiguration.ready
        && launchpadConfiguration.value?.directoryKey === directoryKey
        && federationTargetsEqual(rendererFederationTarget, target)
        ? launchpadConfiguration.value
        : undefined;
      if (!launchpad && directory?.launchpadPresent && desktopApi.getNavigationLaunchpadConfig) {
        try {
          initialConfiguration ??= await desktopApi.getNavigationLaunchpadConfig({ protocol: 2, directoryKey,
            federationTarget: federatedSelection?.target ?? rendererFederationTarget });
          if (initialConfiguration.protocol !== 2 || initialConfiguration.unchanged
            || initialConfiguration.directoryKey !== directoryKey || !initialConfiguration.defaults) {
            throw new Error("Launchpad configuration is not ready. The draft has been retained.");
          }
          const saved = draftStore?.get(buildLaunchpadComposerScopeKey(
            directoryKey,
            federatedSelection?.target ?? rendererFederationTarget,
          ));
          if (initialConfiguration.launchpad) launchpad = { ...initialConfiguration.launchpad,
            prompt: saved?.draft ?? "", imageAttachments: saved?.imageAttachments, fileAttachments: saved?.fileAttachments };
        } catch (error) {
          if (displaySelectionKeyRef.current === selectionAtStart) {
            setLaunchpadError(error instanceof Error ? error.message : String(error));
          }
          throw error;
        }
      }
      if (!launchpad) {
        const message = `No launchpad found for ${directoryKey}.`;
        setLaunchpadError(message);
        throw new Error(message);
      }

      setLaunchpadError(undefined);

      const editableSelectionKey = buildLaunchpadSelectionKey(directoryKey);
      const submittedFederationTarget =
        federatedSelection?.target ?? launchpad.federationTarget ?? readRendererFederationTarget();
      // A local launchpad hands its draft slot back as soon as it is
      // submitted, so the operator can start another thread in this directory
      // while this one sets up. A federated launchpad is one session per
      // peer and keeps its slot until the owner answers.
      const releasesLaunchpad = !federatedSelection
        && !(submittedFederationTarget
          && isRemoteFederationTarget(submittedFederationTarget));
      const creationId = `${Date.now().toString(36)}${(++startingLaunchpadSequence).toString(36)}`;
      const launchpadSelectionKey = federatedSelection
        ? buildFederatedLaunchpadSelectionKey(federatedSelection.target)
        : releasesLaunchpad
          ? `${STARTING_LAUNCHPAD_SELECTION_PREFIX}${creationId}`
          : editableSelectionKey;
      if (pendingLaunchpadCreationsRef.current.has(launchpadSelectionKey)) {
        throw new Error("This thread is already starting.");
      }
      // Sharing a selection with a remote launchpad must never share its drafts.
      const composerScopeKey = buildStartingLaunchpadComposerScopeKey(
        creationId, directoryKey, submittedFederationTarget,
      );
      const operationId = crypto.randomUUID();
      const submittedAt = Date.now();
      const setupProgressKey = `${STARTING_LAUNCHPAD_SELECTION_PREFIX}${operationId}`;
      const materializeParentThreadId =
        parentThreadId ??
        launchpad.parentThreadId ??
        (detachedSubthreadLaunchpadKeysRef.current.has(directoryKey)
          ? undefined
          : getParentThreadIdFromSubthreadLaunchpadKey(directoryKey));
      const materializeParentThreadBackend =
        launchpad.parentThreadBackend ?? launchpad.backend;
      const materializeParentThreadInstanceId =
        launchpad.parentThreadInstanceId;
      const pendingCreation: PendingLaunchpadCreation = {
        operationId,
        submittedAt,
        target: submittedFederationTarget,
        onCancel: () => {
          const current = pendingLaunchpadCreationsRef.current.get(launchpadSelectionKey);
          if (!current || current.cancelling || !desktopApi.manageLaunchpadCreation) return;
          pendingLaunchpadCreationsRef.current.set(launchpadSelectionKey, { ...current, cancelling: true, cancelError: undefined });
          setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
          void desktopApi.manageLaunchpadCreation({ operationId, action: "cancel", federationTarget: submittedFederationTarget })
            .then((response) => {
              if (!response.cancellationAccepted) throw new Error("The first turn is already being dispatched. Open the thread to stop it.");
            }).catch((error: unknown) => {
              const latest = pendingLaunchpadCreationsRef.current.get(launchpadSelectionKey);
              if (!latest) return;
              pendingLaunchpadCreationsRef.current.set(launchpadSelectionKey, {
                ...latest, cancelling: false,
                cancelError: `Cancellation was not confirmed: ${error instanceof Error ? error.message : String(error)}`,
              });
              setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
            });
        },
        federatedSession: federatedSelection,
        selectionKey: launchpadSelectionKey,
        directoryKey,
        directoryLabel: directory?.label ?? launchpad.directoryLabel,
        launchpad,
        composerScopeKey,
        setupProgressKey,
        parentThreadKey: buildLaunchpadRelativeThreadKey(
          materializeParentThreadBackend,
          materializeParentThreadId,
          materializeParentThreadInstanceId,
          submittedFederationTarget,
          localFederationInstanceId,
        ),
        sourceThreadKey: buildLaunchpadRelativeThreadKey(
          materializeParentThreadBackend,
          materializeParentThreadId && (launchpad.sourceThreadId ?? materializeParentThreadId),
          materializeParentThreadInstanceId,
          submittedFederationTarget,
          localFederationInstanceId,
        ),
        title: buildOptimisticUserMessage(input, submittedAt)?.text
          ?? launchpad.prompt ?? "New thread",
        input: input ?? [],
      };
      const rollbackComposer = draftStore && startLaunchpadComposer(
        draftStore,
        buildLaunchpadComposerScopeKey(directoryKey, submittedFederationTarget),
        composerScopeKey,
      );
      pendingLaunchpadCreationsRef.current.set(launchpadSelectionKey, pendingCreation);
      setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
      if (releasesLaunchpad) {
        // Follow the submitted message to its starting row, and show the
        // directory's launchpad as empty again — main clears the saved draft
        // when it accepts the request.
        if (selectedItemKeyRef.current === editableSelectionKey) {
          selectionKeyAtMaterializationStart = launchpadSelectionKey;
          // The ref normally follows render. Advance it now: materialization
          // can settle before the next render, and its "is the operator
          // still here?" check must see this move, not the launchpad.
          selectedItemKeyRef.current = launchpadSelectionKey;
          setSelectedItemKey(launchpadSelectionKey);
        }
        setLocalLaunchpads((current) => {
          if (!current[directoryKey]) {
            return current;
          }
          const next = { ...current };
          delete next[directoryKey];
          return next;
        });
        setState((current) => ({
          ...current,
          rows: current.rows
            ? applyLaunchpadReset(
                current.rows,
                directoryKey,
                current.rows.launchpadDefaults
              )
            : current.rows,
        }));
      }
      let materialized = false;
      try {
        const federationTarget = submittedFederationTarget;
        if (!desktopApi.getNavigationLaunchpadConfig) throw new Error("Upgrade this instance to load launchpad configuration before sending.");
        const configuration = initialConfiguration ?? await desktopApi.getNavigationLaunchpadConfig({ protocol: 2, directoryKey, federationTarget });
        if (configuration.protocol !== 2 || configuration.unchanged || !configuration.defaults || configuration.directoryKey !== directoryKey) {
          throw new Error("Launchpad configuration is not ready. The draft has been retained.");
        }
        let response: Awaited<ReturnType<NonNullable<DesktopApi["materializeDirectoryLaunchpad"]>>>;
        try {
          response = await materializeObservableLaunchpad({ api: desktopApi, onConnectionLost: (connectionLost) => {
            const current = pendingLaunchpadCreationsRef.current.get(launchpadSelectionKey);
            if (!current || current.connectionLost === connectionLost) return;
            pendingLaunchpadCreationsRef.current.set(launchpadSelectionKey, { ...current, connectionLost });
            setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
          }, onStatus: (startup) => {
            const current = pendingLaunchpadCreationsRef.current.get(launchpadSelectionKey);
            if (!current) return;
            pendingLaunchpadCreationsRef.current.set(launchpadSelectionKey, {
              ...current, startup,
              ...(startup.observedAt !== undefined ? { ownerClockOffsetMs: Date.now() - startup.observedAt } : {}),
              ...(startup.threadId ? { threadKey: buildLaunchpadRelativeThreadKey(
                startup.backend ?? current.launchpad.backend, startup.threadId, undefined, submittedFederationTarget,
              ) } : {}),
              setupProgress: startup.setupProgress
                ? applyLaunchpadEnvironmentSetupProgress(current.setupProgress, startup.setupProgress)
                : current.setupProgress,
            });
            setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
          }, request: {
            operationId,
            submittedAt,
            codexEnvironmentSetupProgressKey: setupProgressKey,
            directoryKey,
            federationTarget,
            launchpad,
            input,
            collaborationMode,
            reviewTarget,
            scheduledFor,
            ...(releasesLaunchpad
              ? {
                  releaseLaunchpadOnSubmit: true,
                }
              : {}),
            ...(materializeParentThreadId
              ? {
                  parentThreadId: materializeParentThreadId,
                  parentThreadBackend: materializeParentThreadBackend,
                  ...(materializeParentThreadInstanceId
                    ? { parentThreadInstanceId: materializeParentThreadInstanceId }
                    : {}),
                }
              : {}),
          } });
        } catch (error) {
          if (!(error instanceof LaunchpadStartupCancelledError)) {
            const targetSelectionKey =
              releasesLaunchpad && selectedItemKeyRef.current === launchpadSelectionKey
                ? editableSelectionKey
                : displaySelectionKeyRef.current;
            if (
              selectedItemKeyRef.current === launchpadSelectionKey
              || selectedItemKeyRef.current === editableSelectionKey
              || selectedItemKeyRef.current === undefined
            ) {
              setLaunchpadError(
                error instanceof Error ? error.message : String(error),
                targetSelectionKey,
              );
            }
          }
          throw error;
        }
        const optimisticMaterializedThread = buildOptimisticThreadFromLaunchpad({
          directory,
          launchpad,
          backend: response.backend,
          threadId: response.threadId,
          federation: federationTarget
            && isRemoteFederationTarget(federationTarget)
            ? {
                ref: {
                  backend: response.backend,
                  target: federationTarget,
                  threadId: response.threadId,
                },
                instanceLabel:
                  readRendererFederationLabel() ?? federationTarget.instanceId,
              }
            : undefined,
          executionMode: response.executionMode,
          workMode: response.workMode,
          codexEnvironmentRuntime: response.codexEnvironmentRuntime,
          codexSkillProfile: response.codexSkillProfile,
          optimisticUserMessage: response.turnStartFailure
            || response.scheduledAction
            ? undefined
            : buildOptimisticUserMessage(input, submittedAt),
          optimisticActiveTurn: response.turnId && !response.turnStartFailure
            ? {
                id: response.turnId,
                statusText: reviewTarget
                  ? "Reviewing"
                  : collaborationMode
                    ? "Planning"
                    : "Thinking",
                startedAt: Date.now(),
                ...(reviewTarget
                  ? { reviewDisplayText: reviewDisplayTextFromTarget(reviewTarget) }
                  : {}),
              }
            : undefined,
          parentThreadId: materializeParentThreadId,
          parentThreadBackend: materializeParentThreadId
            ? materializeParentThreadBackend
            : undefined,
          parentThreadInstanceId: materializeParentThreadId
            ? materializeParentThreadInstanceId
            : undefined,
          pinnedRank: response.pinnedRank,
          scheduledStart: response.scheduledAction
            ? {
                actionId: response.scheduledAction.id,
                scheduledFor: response.scheduledAction.scheduledFor,
                state: "scheduled",
              }
            : undefined,
        });
        const observedThreadNameEntry = threadNameObservationsRef.current.get(
          federationTarget
            ? federatedThreadIdentityKey({
                backend: response.backend,
                target: federationTarget,
                threadId: response.threadId,
              })
            : buildThreadIdentityKey(response.backend, response.threadId),
        );
        const namedOptimisticMaterializedThread = observedThreadNameEntry
          ? {
              ...optimisticMaterializedThread,
              title: observedThreadNameEntry.threadName,
              titleSource: observedThreadNameEntry.titleSource,
            }
          : optimisticMaterializedThread;
        const nextThreadKey = threadSummaryIdentityKey(
          namedOptimisticMaterializedThread,
        );
        if (federatedSelection) {
          setFederatedLaunchpad((current) =>
            current
            && federationTargetsEqual(current.target, federatedSelection.target)
            && current.launchpad.directoryKey === directoryKey
              ? undefined
              : current,
          );
        } else if (!releasesLaunchpad) {
          setLocalLaunchpads((current) => {
            if (!current[directoryKey]) {
              return current;
            }
            const next = { ...current };
            delete next[directoryKey];
            return next;
          });
        }
        if (response.codexEnvironmentStartupFailure) {
          setPendingEnvironmentFailures((current) => ({
            ...current,
            [nextThreadKey]: {
              codexEnvironmentRuntime: namedOptimisticMaterializedThread.codexEnvironmentRuntime,
              optimisticUserMessage: namedOptimisticMaterializedThread.optimisticUserMessage,
            },
          }));
        }
        materialized = true;
        // The next new-thread panel offers these settings under Recent. The
        // owner keeps the list, since its catalog has to run them.
        void desktopApi.recordModelSettingsRecent?.({
          ...(federationTarget ? { federationTarget } : {}),
          scope: "composer",
          recent: newThreadModelSettingsRecent(launchpad),
        })?.catch(() => undefined);
        const landing = pendingLaunchpadCreationsRef.current.get(launchpadSelectionKey);
        if (landing) {
          pendingLaunchpadCreationsRef.current.set(launchpadSelectionKey, {
            ...landing,
            threadKey: nextThreadKey,
            awaitingCollection: true,
          });
          setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
        }
        onMaterialized?.(namedOptimisticMaterializedThread, composerScopeKey);
        const shouldSelectMaterializedThread =
          selectedItemKeyRef.current === selectionKeyAtMaterializationStart;
        const shouldProjectOptimisticThread =
          shouldSelectMaterializedThread || !optimisticThreadRef.current;
        setOptimisticThread((current) =>
          shouldSelectMaterializedThread || !current
            ? namedOptimisticMaterializedThread
            : current
        );
        if (shouldSelectMaterializedThread) {
          selectedItemKeyRef.current = nextThreadKey;
          displaySelectionKeyRef.current = nextThreadKey;
          setSelectedItemKey(nextThreadKey);
          if (response.turnId && !response.turnStartFailure) setPendingSeenThreadKey(nextThreadKey);
        }
        let localDraftResetFailure: string | undefined;
        let remotePinFailure: string | undefined;
        if (federationTarget && desktopApi.resetDirectoryLaunchpad) {
          try {
            // The viewer owns this draft. Clear its submitted input after the
            // owner creates the thread, retaining the project's environment.
            await desktopApi.resetDirectoryLaunchpad({
              federationTarget,
              directoryKey,
              preserveEnvironment: true,
            });
          } catch (error) {
            localDraftResetFailure =
              error instanceof Error ? error.message : String(error);
          }
        }
        if (
          federationTarget
          && isRemoteFederationTarget(federationTarget)
          && !readRendererFederationTarget()
        ) {
          try {
            await desktopApi.addRemoteThreadPin?.({
              ref: {
                backend: response.backend,
                target: federationTarget,
                threadId: response.threadId,
              },
              summary: namedOptimisticMaterializedThread,
              instanceLabel:
                namedOptimisticMaterializedThread.federation?.instanceLabel
                ?? federationTarget.instanceId,
            });
          } catch (error) {
            // Materialization already succeeded on the owner. Keep the created
            // thread selected even if this viewer cannot persist its list entry.
            console.warn("Could not add the remote thread to this thread list:", error);
            remotePinFailure = error instanceof Error ? error.message : String(error);
          }
        }
        // Sub-thread launchpads drop the new child directly below their source
        // card. Plain new-thread launchpads have no parent and skip this. Await
        // so the order write commits before the refresh below reads it back.
        if (materializeParentThreadId) {
          // The order belongs to the parent's owner. A child started on a peer
          // names its parent's machine, which is this one when the parent is
          // local: that write stays here, where this machine's pin of the
          // new child places it. Federation cannot address this machine.
          const parentOwnerIsThisMachine = materializeParentThreadInstanceId !== undefined
            && materializeParentThreadInstanceId === (localFederationInstanceId
              ?? await readLocalFederationInstanceId(desktopApi));
          const subthreadOrderTarget = parentOwnerIsThisMachine
            ? undefined
            : materializeParentThreadInstanceId
              ? { scope: "remote" as const, instanceId: materializeParentThreadInstanceId }
              : federationTarget;
          await insertSubthreadBelowSource(
            materializeParentThreadBackend,
            materializeParentThreadId,
            launchpad.sourceThreadId ?? materializeParentThreadId,
            response.threadId,
            subthreadOrderTarget,
          );
        }
        const skillProfileFailure = response.codexSkillProfilePersistenceFailure;
        const postMaterializationError =
          skillProfileFailure
            ? undefined
            : response.turnStartFailure
              ? response.turnStartFailure.message
              : response.autoPinFailure
                ? response.autoPinFailure.message
                : remotePinFailure
                  ? `Thread started, but its remote pin could not be saved: ${remotePinFailure}`
                  : localDraftResetFailure
                    ? `Thread started, but the saved launchpad draft could not be cleared: ${localDraftResetFailure}`
                    : undefined;
        if (skillProfileFailure) {
          publishThreadActionError("save-skill-profile", skillProfileFailure.message);
        } else if (
          postMaterializationError !== undefined
          && shouldSelectMaterializedThread
          && displaySelectionKeyRef.current === nextThreadKey
        ) {
          setLaunchpadError(postMaterializationError, nextThreadKey);
        }
        // Link composer `@`-referenced directories to the just-created
        // thread before the refresh below so the snapshot comes back with
        // them. Non-fatal per path — the turn already carries the path as
        // text, so a failed link only loses the sidebar association.
        if (extraDirectoryPaths && extraDirectoryPaths.length > 0) {
          for (const path of extraDirectoryPaths) {
            try {
              const attachResult = await desktopApi.attachDirectoryToThread?.({
                backend: response.backend,
                federationTarget,
                threadId: response.threadId,
                path,
                preferredBackend: response.backend,
              });
              if (attachResult && !attachResult.ok) {
                console.warn(
                  `Could not link referenced directory ${path}: ${attachResult.message}`,
                );
              }
            } catch (error) {
              console.warn(`Could not link referenced directory ${path}:`, error);
            }
          }
        }
        if (!federatedSelection && !releasesLaunchpad) {
          setState((current) => ({
            ...current,
            rows: current.rows
              ? applyLaunchpadReset(
                  current.rows,
                  directoryKey,
                  current.rows.launchpadDefaults
                )
              : current.rows,
          }));
        }
        try {
          // Lifecycle and pin notifications own membership invalidation. The
          // reply discovers directory descriptors and joins those dirty reads;
          // it must not start a second wave through every expanded collection.
          await refresh(
            shouldSelectMaterializedThread && selectedItemKeyRef.current === nextThreadKey ? nextThreadKey : undefined,
            shouldProjectOptimisticThread && (!shouldSelectMaterializedThread || selectedItemKeyRef.current === nextThreadKey)
              ? namedOptimisticMaterializedThread
              : undefined,
            false,
            { invalidatedOnly: true, includeDirectoryIndex: true, diagnosticTrigger: "action/materialize-launchpad" },
          );
        } catch (error) {
          if (shouldSelectMaterializedThread && displaySelectionKeyRef.current === nextThreadKey) {
            setLaunchpadError(error instanceof Error ? error.message : String(error), nextThreadKey);
          }
        }
        const firstTurnFailure = skillProfileFailure ?? response.turnStartFailure;
        if (firstTurnFailure) {
          // Keep the created thread selected and return the unsent draft to its composer.
          throw new LaunchpadFirstTurnError(firstTurnFailure.message,
            buildThreadComposerScopeKey(response.backend, response.threadId, federationTarget));
        }
      } finally {
        const landing = pendingLaunchpadCreationsRef.current.get(launchpadSelectionKey);
        if (materialized && landing?.threadKey) {
          const landedAt = performance.now();
          setLandingLaunchpadRows((current) => [...current, { ...landing, input: [], onCancel: undefined, landedAt }]);
        }
        if (!materialized) rollbackComposer?.();
        pendingLaunchpadCreationsRef.current.delete(launchpadSelectionKey);
        setPendingLaunchpadCreations([...pendingLaunchpadCreationsRef.current.values()]);
        if (releasesLaunchpad && !materialized) {
          // No thread exists. Return the operator to the directory's
          // launchpad, where main has put the draft back unless they had
          // already started another one, and reload that draft.
          setSelectedItemKey((current) =>
            current === launchpadSelectionKey ? editableSelectionKey : current,
          );
          // Put back the local launchpad cleared at submit. A sub-thread
          // launchpad exists nowhere else, so without it there is nothing to
          // return to. A launchpad opened here since then is newer; keep it.
          setLocalLaunchpads((current) =>
            current[directoryKey]
              ? current
              : { ...current, [directoryKey]: launchpad },
          );
          void refreshNavigation().catch(() => undefined);
        }
      }
    },
    [draftStore, rendererFederationTarget, launchpadConfiguration.ready, launchpadConfiguration.value,
      refreshNavigation,
      activeFederatedLaunchpad,
      localFederationInstanceId,
      desktopApi,
      directories,
      insertSubthreadBelowSource,
      publishThreadActionError,
      refresh,
      detachedSubthreadLaunchpadKeysRef,
      setFederatedLaunchpad,
      setLocalLaunchpads,
      setSelectedItemKey,
    ]
  );

  /**
   * Cancel an open launchpad composer (the "Cancel" button next to "Start
   * thread"). Drops the draft and, for a sub-thread composer, returns the
   * selection to the source card the user invoked it from.
   */
  /**
   * Turn a sub-thread launchpad into an ordinary new thread. Only the parent
   * link goes: the draft and every setting the operator chose stay, and the
   * launchpad keeps its key, which is just the composer's address.
   */
  const detachSubthreadLaunchpad = useCallback((directoryKey: string): void => {
    detachedSubthreadLaunchpadKeysRef.current.add(directoryKey);
    // The source card is this window's alone; main never stores it.
    setLocalLaunchpads((current) => {
      const launchpad = current[directoryKey];
      if (!launchpad?.sourceThreadId) return current;
      const { sourceThreadId: _sourceThreadId, ...detached } = launchpad;
      return { ...current, [directoryKey]: detached };
    });
    void updateDirectoryLaunchpad(directoryKey, {
      parentThreadId: undefined,
      parentThreadBackend: undefined,
      parentThreadInstanceId: undefined,
      parentThreadTitle: undefined,
    });
  }, [setLocalLaunchpads, updateDirectoryLaunchpad, detachedSubthreadLaunchpadKeysRef]);

  const discardLaunchpad = useCallback((directoryKey: string): boolean => {
    // A previous discard failure is stale the moment the operator tries
    // again; clear it so a retry that succeeds takes the toast down.
    publishDiscardLaunchpadError();
    detachedSubthreadLaunchpadKeysRef.current.delete(directoryKey);
    if (
      activeFederatedLaunchpad
      && activeFederatedLaunchpad.launchpad.directoryKey === directoryKey
    ) {
      const isRegisteredDirectory =
        activeFederatedLaunchpad.launchpad.registeredAt !== undefined;
      setFederatedLaunchpad(undefined);
      setSelectedItemKey((current) =>
        current === buildFederatedLaunchpadSelectionKey(
          activeFederatedLaunchpad.target,
        )
          ? undefined
          : current,
      );

      const handleDiscardError = (error: unknown): void => {
        publishDiscardLaunchpadError(error);
      };
      if (isRegisteredDirectory) {
        void desktopApi
          ?.updateDirectoryLaunchpad?.({
            federationTarget: activeFederatedLaunchpad.target,
            directoryKey,
            patch: { prompt: "", imageAttachments: [], editorDocument: undefined },
          })
          .catch(handleDiscardError);
      } else {
        void desktopApi
          ?.resetDirectoryLaunchpad?.({
            federationTarget: activeFederatedLaunchpad.target,
            directoryKey,
          })
          .catch(handleDiscardError);
      }
      return false;
    }

    // Read from the merged `directories` memo, not the raw snapshot: the
    // main-process snapshot deliberately omits sub-thread launchpads, so after
    // an authoritative refresh they exist only in `localLaunchpads`. Sourcing
    // from the raw snapshot would lose `sourceThreadId` (which is never
    // persisted anyway) and drop the user to no selection instead of returning
    // them to the card they composed from. Mirrors materializeDirectoryLaunchpad.
    const launchpad = directories.find(
      (candidate) => candidate.key === directoryKey,
    )?.launchpad;
    const sourceThreadId = launchpad?.sourceThreadId;
    const sourceBackend = launchpad?.backend;
    const restoresSourceThread = Boolean(sourceThreadId && sourceBackend);
    // An explicitly-registered directory (user added it, or it already holds
    // threads) must stay in the Directories list — Cancel only discards its
    // un-submitted message. Everything else (sub-thread launchpads, transient
    // launchpad-only rows) exists solely because of the draft, so drop the row
    // entirely instead of leaving it behind as a phantom directory entry.
    const isRegisteredDirectory = launchpad?.registeredAt !== undefined;

    setLocalLaunchpads((current) => {
      if (!current[directoryKey]) {
        return current;
      }
      const next = { ...current };
      delete next[directoryKey];
      return next;
    });
    setState((current) => ({
      ...current,
      rows: current.rows
        ? applyLaunchpadReset(
            current.rows,
            directoryKey,
            current.rows.launchpadDefaults,
          )
        : current.rows,
    }));

    // A sub-thread draft row can discard a launchpad the operator is not
    // looking at. Only the open launchpad hands selection back.
    if (selectedItemKeyRef.current === buildLaunchpadSelectionKey(directoryKey)) {
      setSelectedItemKey(
        sourceThreadId && sourceBackend
          ? buildLaunchpadRelativeThreadKey(
              sourceBackend,
              sourceThreadId,
              launchpad?.parentThreadInstanceId,
              launchpad?.federationTarget ?? rendererFederationTarget,
              localFederationInstanceId,
            )
          : undefined,
      );
    }

    // Persist the discard so the overlay row can't rehydrate the cancelled
    // draft on the next open (or after a refresh / restart / in another window).
    // The in-memory reset above only affects this render.
    const handleDiscardError = (error: unknown): void => {
      publishDiscardLaunchpadError(error);
    };
    if (isRegisteredDirectory) {
      // Keep the registered directory (and its remembered sticky settings);
      // clear just the composed message.
      void desktopApi
        ?.updateDirectoryLaunchpad?.({
          directoryKey,
          patch: { prompt: "", imageAttachments: [], editorDocument: undefined },
        })
        .catch(handleDiscardError);
    } else {
      void desktopApi
        ?.resetDirectoryLaunchpad?.({ directoryKey })
        .catch(handleDiscardError);
    }
    return restoresSourceThread;
  }, [
    activeFederatedLaunchpad,
    desktopApi,
    directories,
    localFederationInstanceId,
    publishDiscardLaunchpadError,
    detachedSubthreadLaunchpadKeysRef,
    rendererFederationTarget,
    setFederatedLaunchpad,
    setLocalLaunchpads,
    setSelectedItemKey,
  ]);

  /**
   * The reporter for an archive of several threads that brought none of its
   * own. A thread's cleanup result is counted instead of raising, clearing
   * and replacing a notice per thread, which strobed while a bulk archive's
   * cleanups finished. `finish` ends archiving; the counts show once every
   * cleanup the action started has reported.
   */
  const startArchiveActionSummary = useCallback(() => {
    setArchiveThreadError(undefined);
    setArchiveThreadNotice(undefined);
    resetLockedArchiveWorktrees();
    const summary = new ArchiveActionSummary((ref) =>
      resolveBackgroundCleanupThread(ref, loadedThreadRows(stateRef.current.rows), readRendererFederationTarget()));
    const notArchived: Array<{ message: string; context: ThreadActionErrorContext }> = [];
    // This action's own, so another archive's reset cannot drop them before
    // the action offers Unlock and Remove.
    const locked: Array<Parameters<typeof collectLockedWorktrees>> = [];
    const describe = (thread: ArchiveBatchThread, cleanup: readonly ArchiveThreadCleanupResult[]) => {
      const federationTarget = thread.federationTarget ?? thread.federation?.ref.target ?? readRendererFederationTarget();
      const isLocked = (item: ArchiveThreadCleanupResult) => Boolean(item.kept) && !item.removedWorktree;
      if (cleanup.some(isLocked)) {
        locked.push([cleanup, { backend: thread.source, threadId: thread.id,
          ...(thread.title ? { threadTitle: thread.title } : {}), ...(federationTarget ? { federationTarget } : {}) }]);
      }
      // The locked-worktree notice reports those; the summary would repeat them.
      return { backend: thread.source, threadId: thread.id, cleanup: cleanup.filter((item) => !isLocked(item)),
        ...(thread.title ? { threadTitle: thread.title } : {}),
        context: threadActionErrorContext(thread, federationTarget) };
    };
    const report = (): void => {
      if (!summary.settled) return;
      const notice = summary.takeNotice();
      if (!notice && !locked.length) return;
      if (notice) setArchiveCleanupSummaryNotice(notice);
      for (const [cleanup, owner] of locked.splice(0)) collectLockedWorktrees(cleanup, owner);
      showCollectedLockedArchiveWorktrees();
    };
    const reporter: ArchiveBatchReporter = {
      archived: (thread, result) => {
        summary.archived(result.key, { ...describe(thread, result.cleanup), cleanupPending: result.cleanupPending });
        report();
      },
      cleanupCompleted: (key, completion) => {
        summary.cleanupCompleted(key, { ...describe(completion.thread, completion.cleanup),
          ...(completion.error ? { error: completion.error } : {}) });
        report();
      },
      failed: (thread, message) => {
        notArchived.push({ message, context: threadActionErrorContext(thread,
          thread.federationTarget ?? thread.federation?.ref.target ?? readRendererFederationTarget()) });
      },
      cleanupAbandoned: (key) => {
        summary.cleanupAbandoned(key);
        report();
      },
    };
    const finish = (): void => {
      summary.finishArchiving();
      const [first] = notArchived;
      if (notArchived.length === 1 && first) setArchiveThreadError({ message: first.message, ...first.context });
      else if (first) {
        // The notice links the first thread that was not archived.
        setArchiveThreadError({ ...first.context, message: [`${notArchived.length} threads were not archived.`,
          ...notArchived.map(({ message, context }) => `${context.threadLink?.title ?? "Thread"}: ${message}`)].join("\n") });
      }
      report();
    };
    return { reporter, finish };
  }, [collectLockedWorktrees, resetLockedArchiveWorktrees, showCollectedLockedArchiveWorktrees]);

  const archiveThread = useCallback(
    async (
      thread: NavigationThreadSummary,
      options?: ArchiveThreadOptions,
      refreshAfterArchive = refresh,
    ): Promise<ArchivedThreadRef[]> => {
      if (!archiveThreadRequest) {
        setArchiveThreadError({ message: "Desktop bridge is missing archiveThread().",
          ...threadActionErrorContext(thread, thread.federation?.ref.target ?? readRendererFederationTarget()) });
        return [];
      }
      // A working thread stays, and the notice says why; the owner checks
      // again, since this row can lag its work.
      let reporter = options?.reporter;
      const refusal = threadSettleRefusal(thread);
      if (refusal) {
        if (reporter) reporter.failed(thread, threadArchiveRefusalText(refusal));
        else setArchiveThreadError({ message: threadArchiveRefusalText(refusal),
          ...threadActionErrorContext(thread, thread.federation?.ref.target ?? readRendererFederationTarget()) });
        return [];
      }

      const threadKey = threadSummaryIdentityKey(thread);
      let targetThreads: readonly NavigationArchiveMember[];
      try {
        targetThreads = Object.freeze(options?.includeSubthreads
          ? await readNavigationArchiveGroup({ api: desktopApi ?? {}, thread, windowTarget: readRendererFederationTarget() })
          : [thread]);
        if (options?.includeSubthreads && optionsConfirmArchiveGroup
          && !await optionsConfirmArchiveGroup(targetThreads)) return [];
      } catch (error) {
        if (reporter) reporter.failed(thread, error instanceof Error ? error.message : String(error));
        else setArchiveThreadError({ message: error instanceof Error ? error.message : String(error),
          ...threadActionErrorContext(thread, thread.federation?.ref.target ?? readRendererFederationTarget()) });
        return [];
      }
      const targetThreadKeys = new Set(
        targetThreads.map((target) =>
          threadSummaryIdentityKey(target)
        )
      );
      // A thread archived with its sub-threads reports like any bulk archive.
      const actionSummary = !reporter && targetThreads.length > 1 ? startArchiveActionSummary() : undefined;
      if (actionSummary) reporter = actionSummary.reporter;
      const deferRemoval = !options?.includeSubthreads && deferNestedArchiveRemoval(thread);
      // Discovery and the operator's confirmation can take minutes. Choose the
      // fallback selection from the rows and launch on screen now.
      const optimisticThreadKey = optimisticThreadRef.current
        ? threadSummaryIdentityKey(optimisticThreadRef.current)
        : undefined;
      const rowsAtRemoval = stateRef.current.rows;
      const ungroupedChildTokens: Array<{ childKey: string; token: number | undefined }> = [];
      if (!options?.includeSubthreads && !deferRemoval && rowsAtRemoval) {
        const rows = loadedThreadRows(rowsAtRemoval);
        const byKey = new Map(rows.map((row) => [threadSummaryIdentityKey(row), row]));
        const reads = snapshotReadSequences();
        for (const row of rows) {
          if (resolveThreadParentKey(row, byKey) !== threadKey) continue;
          const childKey = threadSummaryIdentityKey(row);
          if (targetThreadKeys.has(childKey)) continue;
          const token = optimisticOverlayRef.current?.beginOptimistic(
            childKey,
            { field: "parent", parentThreadId: undefined, parentThreadBackend: undefined, parentThreadInstanceId: undefined },
            reads,
          );
          ungroupedChildTokens.push({ childKey, token });
        }
      }

      for (const targetKey of targetThreadKeys) {
        updateArchivedThreadKey(targetKey, true);
        if (!deferRemoval) suppressedArchivedThreadKeysRef.current.add(targetKey);
      }
      // A batch leaves the notices alone: clearing them per thread is what
      // made a bulk archive flash.
      if (!reporter) {
        setArchiveThreadError(undefined);
        setArchiveThreadNotice(undefined);
        resetLockedArchiveWorktrees();
      }
      setCreateThreadError(undefined);
      setLaunchpadError(undefined);
      setSetThreadExecutionModeError(undefined);
      setSetThreadModelSettingsError(undefined);
      setState((current) => ({
        ...current,
        rows: deferRemoval ? current.rows : targetThreads.reduce(
          (snapshot, target) =>
            removeThreadFromLoadedRows(snapshot, {
              backend: target.source,
              federationTarget: target.federationTarget ?? target.federation?.ref.target
                ?? readRendererFederationTarget(),
              threadId: target.id,
            }),
          options?.includeSubthreads
            ? current.rows
            : ungroupChildThreadsInLoadedRows(current.rows, {
                parent: thread,
              })
        ),
      }));
      const nextSelectionKey = options?.nextSelectionKey !== undefined
        && !targetThreadKeys.has(options.nextSelectionKey)
        ? options.nextSelectionKey
        : undefined;
      setSelectedItemKey((current) =>
        current && targetThreadKeys.has(current)
          ? nextSelectionKey ?? getFallbackSelectionAfterRemoval(rowsAtRemoval, {
              backend: thread.source,
              federationTarget: thread.federation?.ref.target
                ?? readRendererFederationTarget(),
              threadId: thread.id,
              optimisticThreadKey,
            })
          : current
      );
      setRetainedUnreadThread((current) =>
        current && targetThreadKeys.has(threadSummaryIdentityKey(current))
          ? undefined
          : current
      );
      setOptimisticThread((current) =>
        current && targetThreadKeys.has(threadSummaryIdentityKey(current))
          ? undefined
          : current
      );

      const archivedKeys = new Set<string>();
      const archived: ArchivedThreadRef[] = [];
      // Archive changes the target owners and this window's viewer mounts.
      // Refreshing every visible owner also rereads unrelated remote pins;
      // a busy peer can then report a list failure after a local archive.
      const refreshOwners = new Map<string, FederationTarget>();
      const windowTarget = readRendererFederationTarget() ?? { scope: "local" as const };
      refreshOwners.set(JSON.stringify(windowTarget), windowTarget);
      for (const target of targetThreads) {
        const owner = target.federationTarget ?? target.federation?.ref.target ?? windowTarget;
        refreshOwners.set(JSON.stringify(owner), owner);
      }
      const refreshOptions = { owners: [...refreshOwners.values()] };
      let archiveTarget: NavigationArchiveMember | undefined;
      const failures: Array<{ target: NavigationArchiveMember; error: unknown }> = [];
      const awaitingUndoKeys: string[] = [];
      try {
        const archiveMember = async (target: NavigationArchiveMember): Promise<void> => {
          const federationTarget = target.federationTarget ?? target.federation?.ref.target
            ?? readRendererFederationTarget();
          const cleanupContextKey = federationTarget?.scope === "remote"
            ? federatedThreadIdentityKey({ backend: target.source, threadId: target.id, target: federationTarget })
            : buildThreadIdentityKey(target.source, target.id);
          awaitingUndoKeys.push(cleanupContextKey);
          setArchivesAwaitingUndo((current) => new Set(current).add(cleanupContextKey));
          const context = threadActionErrorContext(target, federationTarget);
          archiveCleanupContexts.current.set(cleanupContextKey, context);
          // Lives until the completion, or the batch's idle timeout, ends it.
          if (reporter) archiveBatchReporters.bind(cleanupContextKey, reporter);
          // Optional display metadata must stay bounded if a peer never sends
          // its completion. The event still carries its authoritative id.
          if (archiveCleanupContexts.current.size > 1024) archiveCleanupContexts.current.delete(archiveCleanupContexts.current.keys().next().value!);
          let response: Awaited<ReturnType<typeof archiveThreadRequest>>;
          try {
            response = await archiveThreadRequest({
              backend: target.source,
              threadId: target.id,
              // Remote viewers may drop their last event subscription with the
              // archived pin. Retain the response's completion/errors there.
              ...(federationTarget?.scope === "remote" ? {} : { backgroundCleanup: true }),
              // The operator selected identities, not parent relationships.
              // Group changes after confirmation cannot invalidate that list.
              ...(federationTarget ? { federationTarget } : {}),
              ...(target.federation?.ref && federationTarget?.scope === "remote" ? { captureViewerMount: true } : {}),
            });
          } catch (error) {
            // No archive started, so no completion will ever claim the context.
            archiveCleanupContexts.current.delete(cleanupContextKey);
            if (reporter) archiveBatchReporters.release(cleanupContextKey, reporter);
            throw error;
          }
          // The owner holds a working thread back; nothing was archived.
          if (response.refusal) {
            archiveCleanupContexts.current.delete(cleanupContextKey);
            if (reporter) archiveBatchReporters.release(cleanupContextKey, reporter);
            throw new Error(threadArchiveRefusalText(response.refusal));
          }
          if (!response.cleanupPending) {
            archiveCleanupContexts.current.delete(cleanupContextKey);
            if (reporter) archiveBatchReporters.release(cleanupContextKey, reporter);
          }
          if (reporter) {
            reporter.archived(target, {
              key: cleanupContextKey, cleanup: response.cleanup, cleanupPending: response.cleanupPending === true,
            });
          } else {
            presentArchiveCleanup(response.cleanup, context, {
              backend: target.source, threadId: target.id, threadTitle: target.title, federationTarget,
            });
          }
          archivedKeys.add(threadSummaryIdentityKey(target));
          archived.push({
            backend: target.source,
            threadId: target.id,
            remote: federationTarget?.scope === "remote" || Boolean(target.federation),
            ...(federationTarget?.scope === "remote" ? { federationTarget } : {}),
            ...(response.archivedAt !== undefined ? { archivedAt: response.archivedAt } : {}),
            ...(response.viewerMount ? { viewerMount: response.viewerMount } : {}),
          });
          if (response.viewerMount === undefined && target.federation?.ref && removeRemoteThreadPinRequest) {
            // Archiving succeeds on the owner, but viewer-owned remote pins
            // are deliberately local state. Remove that cached mount too or
            // the next refresh resurrects the archived row from its snapshot.
            await removeRemoteThreadPinRequest({
              ref: target.federation.ref,
            });
          }
        };
        for (const target of targetThreads) {
          archiveTarget = target;
          try {
            await archiveMember(target);
          } catch (error) {
            failures.push({ target, error });
          }
        }
        if (failures.length) {
          archiveTarget = failures[0]!.target;
          const error = failures[0]!.error;
          throw failures.length === 1 ? error : new Error(`${failures.length} archive operations failed. ${error instanceof Error ? error.message : String(error)}`);
        }
        archiveTarget = undefined;
        if (ungroupedChildTokens.length > 0) {
          const settledReads = snapshotReadSequences();
          for (const { childKey, token } of ungroupedChildTokens) {
            optimisticOverlayRef.current?.settleOptimistic(
              childKey,
              { field: "parent", parentThreadId: undefined, parentThreadBackend: undefined, parentThreadInstanceId: undefined },
              settledReads,
              token,
            );
          }
        }
        await refreshAfterArchive(undefined, undefined, false, refreshOptions);
      } catch (error) {
        if (ungroupedChildTokens.length > 0) {
          if (archivedKeys.has(threadKey)) {
            const settledReads = snapshotReadSequences();
            for (const { childKey, token } of ungroupedChildTokens) {
              optimisticOverlayRef.current?.settleOptimistic(
                childKey,
                { field: "parent", parentThreadId: undefined, parentThreadBackend: undefined, parentThreadInstanceId: undefined },
                settledReads,
                token,
              );
            }
          } else {
            for (const { childKey, token } of ungroupedChildTokens) {
              optimisticOverlayRef.current?.abortOptimistic(childKey, "parent", token);
            }
          }
        }
        for (const targetKey of targetThreadKeys) {
          if (!archivedKeys.has(targetKey)) {
            updateArchivedThreadKey(targetKey, false);
            suppressedArchivedThreadKeysRef.current.delete(targetKey);
            deferredArchiveRemovalsRef.current.delete(targetKey);
          }
        }
        if (reporter) {
          // A failure after every archive went through (a refresh) is not a
          // thread the batch failed to archive.
          const failed = failures.length ? failures : archivedKeys.has(threadKey) ? [] : [{ target: archiveTarget ?? thread, error }];
          for (const { target, error: failure } of failed) {
            reporter.failed(target, failure instanceof Error ? failure.message : String(failure));
          }
          if (actionSummary && failed.length === 0) setArchiveThreadError(error instanceof Error ? error.message : String(error));
        } else {
          setArchiveThreadError({ message: error instanceof Error ? error.message : String(error),
            ...(archiveTarget ? threadActionErrorContext(archiveTarget, archiveTarget.federationTarget ?? archiveTarget.federation?.ref.target ?? readRendererFederationTarget()) : {}) });
        }
        await refreshAfterArchive(archivedKeys.has(threadKey) ? undefined : threadKey, undefined, !archivedKeys.has(threadKey), refreshOptions);
      } finally {
        if (actionSummary) {
          actionSummary.finish();
          archiveBatchReporters.watch(actionSummary.reporter);
        }
        // The caller offers the Undo card right after this returns.
        if (awaitingUndoKeys.length) {
          setArchivesAwaitingUndo((current) => {
            const next = new Set(current);
            for (const key of awaitingUndoKeys) next.delete(key);
            return next;
          });
        }
      }
      return archived;
    },
    [
      archiveThreadRequest,
      optionsConfirmArchiveGroup,
      updateArchivedThreadKey,
      deferNestedArchiveRemoval,
      desktopApi,
      presentArchiveCleanup,
      refresh,
      removeRemoteThreadPinRequest,
      resetLockedArchiveWorktrees,
      setSelectedItemKey,
      snapshotReadSequences,
      startArchiveActionSummary,
      archiveBatchReporters,
    ]
  );

  const archiveThreads = useCallback(async (
    threads: NavigationThreadSummary[],
    options?: ArchiveThreadOptions,
  ): Promise<ArchivedThreadRef[]> => {
    let refreshOptions: NavigationRefreshOptions | undefined;
    // Each archive still owns its optimistic removal, rollback and viewer
    // pin cleanup. Only its final read waits for the whole sidebar action.
    const collectRefresh: typeof refresh = async (selectionKey, _thread, forceSelection, requestOptions) => {
      // Roll back selection when the failure arrives, so a later user
      // selection survives batch completion. Only the reads are deferred.
      if (selectionKey) setSelectedItemKey((current) => forceSelection || !current ? selectionKey : current);
      refreshOptions = refreshOptions
        ? { owners: mergeNavigationRefreshOwners(refreshOptions.owners, requestOptions?.owners) }
        : requestOptions;
    };
    archiveRefreshBatchesRef.current++;
    // Several threads report once for the action, never a notice apiece.
    const actionSummary = !options?.reporter && threads.length > 1 ? startArchiveActionSummary() : undefined;
    const memberOptions = actionSummary ? { ...options, reporter: actionSummary.reporter } : options;
    let results: ArchivedThreadRef[][];
    try {
      if (memberOptions?.sequential) {
        const batch = await runSequentialArchiveBatch(
          threads,
          memberOptions.prerequisiteKeysByThreadKey,
          // Stop leaves the rest unarchived; a skip also skips its dependents.
          (thread) => memberOptions.reporter?.stopRequested?.() ? Promise.resolve([]) : archiveThread(thread, memberOptions, collectRefresh),
        );
        results = [batch.archived];
      } else {
        results = await Promise.all(threads.map((thread) => archiveThread(thread, memberOptions, collectRefresh)));
      }
    } finally {
      actionSummary?.finish();
      // Archiving is over for this batch; a cleanup it never hears about
      // must not hold its report open forever.
      if (memberOptions?.reporter) archiveBatchReporters.watch(memberOptions.reporter);
      archiveRefreshBatchesRef.current--;
      const eventOwners = [...archiveEventRefreshOwnersRef.current.values()];
      archiveEventRefreshOwnersRef.current.clear();
      if (eventOwners.length > 0) {
        refreshOptions = { owners: refreshOptions
          ? mergeNavigationRefreshOwners(refreshOptions.owners, eventOwners) : eventOwners };
      }
      if (refreshOptions) {
        try {
          await refresh(undefined, undefined, false, refreshOptions);
        } catch (error) {
          setArchiveThreadError(error instanceof Error ? error.message : String(error));
          await refresh(undefined, undefined, false, refreshOptions);
        }
      }
    }
    return results.flat();
  }, [archiveBatchReporters, archiveThread, refresh, setSelectedItemKey, startArchiveActionSummary]);

  /**
   * Restore every member, even if one fails. Reopen the prior selection only
   * after its own restore succeeds.
   */
  const restoreArchivedThreads = useCallback(
    async (
      threads: readonly ArchivedThreadRef[],
      reopenKey?: string,
      options?: { rethrow?: boolean; onFailure?: (thread: ArchivedThreadRef, error: unknown) => void },
    ): Promise<RestoreThreadResponse[]> => {
      const restoreThreadRequest = desktopApi?.restoreThread;
      if (!restoreThreadRequest) {
        if (options?.rethrow) throw new Error("Desktop bridge is missing restoreThread().");
        setArchiveThreadError("Desktop bridge is missing restoreThread().");
        return [];
      }
      setArchiveThreadError(undefined);
      const responses: RestoreThreadResponse[] = [];
      let restoredSelection: string | undefined;
      const failures: unknown[] = [];
      for (const thread of threads) {
        const { backend, threadId, federationTarget } = thread;
        if (thread.remote && federationTarget?.scope !== "remote") continue;
        const key = federationTarget?.scope === "remote"
          ? federatedThreadIdentityKey({ backend, threadId, target: federationTarget })
          : buildThreadIdentityKey(backend, threadId);
        let ownerRestore = thread.ownerRestore;
        try {
          ownerRestore ??= await restoreThreadRequest({
            backend, threadId, ...(federationTarget ? { federationTarget } : {}),
            ...(thread.archivedAt !== undefined ? { expectedArchivedAt: thread.archivedAt } : {}),
          });
          if (thread.viewerMount) {
            if (!desktopApi?.addRemoteThreadPin) throw new Error("The desktop bridge cannot restore the archived viewer mount.");
            await desktopApi.addRemoteThreadPin({ ref: thread.viewerMount.ref, restoreArchivedMount: thread.viewerMount });
          }
          responses.push(ownerRestore);
          updateArchivedThreadKey(key, false);
          // The `thread/unarchived` event lifts this too; a backend that
          // does not send one would otherwise keep the row hidden.
          suppressedArchivedThreadKeysRef.current.delete(key);
          deferredArchiveRemovalsRef.current.delete(key);
          if (key === reopenKey) restoredSelection = key;
        } catch (error) {
          failures.push(error);
          options?.onFailure?.(ownerRestore ? { ...thread, ownerRestore } : thread, error);
        }
      }
      try {
        await refresh(restoredSelection, undefined, restoredSelection !== undefined);
      } catch (error) {
        setArchiveThreadError(error instanceof Error ? error.message : String(error));
      }
      if (failures.length && options?.rethrow) throw failures[0];
      if (failures.length && !options?.onFailure) {
        const first = failures[0];
        setArchiveThreadError(failures.length === 1
          ? (first instanceof Error ? first.message : String(first))
          : `Could not restore ${failures.length} threads.`);
      }
      return responses;
    },
    [desktopApi, refresh, updateArchivedThreadKey],
  );

  const archiveWorktree = useCallback(
    async (
      thread: NavigationThreadSummary,
      directory: LinkedDirectorySummary
    ): Promise<void> => {
      if (!archiveWorktreeRequest) {
        setWorktreeArchiveError("Desktop bridge is missing archiveWorktree().");
        return;
      }

      setWorktreeArchiveError(undefined);
      setArchiveThreadError(undefined);

      try {
        thread = await readNavigationActionThread({ api: desktopApi, thread, target: readRendererFederationTarget(), signal: actionAbortControllerRef.current.signal });
        if (thread.federation?.ref.target.scope === "remote") {
          throw new Error("Open this thread on its owning instance to manage its worktree archives.");
        }
        const authoritativeDirectory = thread.linkedDirectories.find((candidate) =>
          candidate.path === directory.path && candidate.worktreePath === directory.worktreePath);
        if (!authoritativeDirectory) throw new Error("This worktree is no longer linked to the thread. Refresh before archiving it.");
        const worktreePath = authoritativeDirectory.worktreePath ?? authoritativeDirectory.path;
        await archiveWorktreeRequest({
          backend: thread.source,
          threadId: thread.id,
          repositoryPath: directory.path,
          worktreePath,
        });
        await refresh(threadSummaryIdentityKey(thread));
      } catch (error) {
        setWorktreeArchiveError(error instanceof Error ? error.message : String(error));
      }
    },
    [desktopApi, archiveWorktreeRequest, refresh]
  );

  const restoreWorktree = useCallback(
    async (
      thread: NavigationThreadSummary,
      snapshotRef: string,
      worktreePath: string
    ): Promise<void> => {
      if (!restoreWorktreeRequest) {
        setWorktreeArchiveError("Desktop bridge is missing restoreWorktree().");
        return;
      }

      setWorktreeArchiveError(undefined);
      setArchiveThreadError(undefined);

      try {
        thread = await readNavigationActionThread({ api: desktopApi, thread, target: readRendererFederationTarget(), signal: actionAbortControllerRef.current.signal });
        if (thread.federation?.ref.target.scope === "remote") {
          throw new Error("Open this thread on its owning instance to manage its worktree archives.");
        }
        await restoreWorktreeRequest({
          backend: thread.source,
          threadId: thread.id,
          snapshotRef,
          worktreePath,
        });
        await refresh(threadSummaryIdentityKey(thread));
      } catch (error) {
        setWorktreeArchiveError(error instanceof Error ? error.message : String(error));
      }
    },
    [desktopApi, refresh, restoreWorktreeRequest]
  );

  // The owner has committed the workspace change before it answers. Refresh
  // the thread and, when selected, its detail; workspace actions stay gated
  // until that detail shows the change.
  const refreshAfterWorkspaceChange = useCallback((threadKey: string) => {
    void Promise.all([
      refresh(threadKey),
      selectedItemKeyRef.current === threadKey ? refreshSelectedThreadConfiguration() : Promise.resolve(),
    ]).catch((error: unknown) => {
      setWorktreeArchiveError(error instanceof Error ? error.message : String(error));
    });
  }, [refresh, refreshSelectedThreadConfiguration]);

  const handoffThreadWorkspace = useCallback(
    async (
      thread: NavigationThreadSummary,
      request: Omit<HandoffThreadWorkspaceRequest, "backend" | "threadId">
    ): Promise<void> => {
      if (!handoffThreadWorkspaceRequest) {
        const error = new Error("Desktop bridge is missing handoffThreadWorkspace().");
        setWorktreeArchiveError(error.message);
        throw error;
      }

      setWorktreeArchiveError(undefined);
      setArchiveThreadError(undefined);

      try {
        thread = await readNavigationActionThread({ api: desktopApi, thread, target: readRendererFederationTarget(), signal: actionAbortControllerRef.current.signal });
        const response = await handoffThreadWorkspaceRequest({
          ...request,
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
        });
        const threadKey = threadSummaryIdentityKey(thread);
        setPendingWorkspaceHandoff({ threadKey, directory: response.linkedDirectory });
        const changedLock = request.approvedLockReason !== undefined ? response.keptSourceWorktree : undefined;
        if (changedLock) setArchiveThreadNotice(lockChangedBeforeHandoffNotice(changedLock));
        // The dialog can close before Git-backed reads finish.
        refreshAfterWorkspaceChange(threadKey);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setWorktreeArchiveError(message);
        throw error;
      }
    },
    [desktopApi, handoffThreadWorkspaceRequest, refreshAfterWorkspaceChange]
  );

  const recreateThreadWorktree = useCallback(
    async (
      thread: NavigationThreadSummary,
      request: Pick<RecreateThreadWorktreeRequest, "worktreePath" | "skipCheckpoint" | "detached">
    ): Promise<RecreateThreadWorktreeResponse> => {
      if (!recreateThreadWorktreeRequest) {
        throw new Error("Desktop bridge is missing recreateThreadWorktree().");
      }
      const response = await recreateThreadWorktreeRequest({
        ...request,
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
        threadId: thread.id,
      });
      if (response.status === "recreated") {
        refreshAfterWorkspaceChange(threadSummaryIdentityKey(thread));
      }
      return response;
    },
    [recreateThreadWorktreeRequest, refreshAfterWorkspaceChange]
  );

  const moveThreadToMainCheckout = useCallback(
    async (
      thread: NavigationThreadSummary,
      worktreePath: string,
      options: { approvedLockReason?: string } = {},
    ): Promise<MoveThreadToMainCheckoutResponse> => {
      if (!moveThreadToMainCheckoutRequest) {
        throw new Error("Desktop bridge is missing moveThreadToMainCheckout().");
      }
      const response = await moveThreadToMainCheckoutRequest({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
        threadId: thread.id,
        worktreePath,
        ...(options.approvedLockReason !== undefined ? { approvedLockReason: options.approvedLockReason } : {}),
      });
      const threadKey = threadSummaryIdentityKey(thread);
      // As after a handoff: keep workspace actions gated until the selected
      // detail shows the thread in the main checkout.
      setPendingWorkspaceHandoff({ threadKey, directory: response.linkedDirectory });
      const changedLock = options.approvedLockReason !== undefined ? response.keptWorktree : undefined;
      if (changedLock) setArchiveThreadNotice(lockChangedBeforeHandoffNotice(changedLock));
      refreshAfterWorkspaceChange(threadKey);
      return response;
    },
    [moveThreadToMainCheckoutRequest, refreshAfterWorkspaceChange]
  );

  const renameThread = useCallback(
    async (thread: NavigationThreadSummary, name: string): Promise<void> => {
      const nextName = name.trim();
      const threadKey = threadSummaryIdentityKey(thread);

      if (!nextName) {
        setRenameThreadError("Thread name cannot be blank.");
        return;
      }

      if (!renameThreadRequest) {
        setRenameThreadError("Desktop bridge is missing renameThread().");
        return;
      }

      setRenameThreadError(undefined);
      setArchiveThreadError(undefined);
      setCreateThreadError(undefined);
      setLaunchpadError(undefined);
      setSetThreadExecutionModeError(undefined);
      setSetThreadModelSettingsError(undefined);
      setState((current) => ({
        ...current,
        rows: applyThreadNameUpdate(current.rows, {
          backend: thread.source,
          federationTarget: thread.federation?.ref.target,
          threadId: thread.id,
          threadName: nextName,
          // The operator typed this one.
          titleSource: "explicit",
        }),
      }));
      setRetainedUnreadThread((current) =>
        current
        && threadSummaryIdentityKey(current) === threadSummaryIdentityKey(thread)
          ? {
              ...current,
              title: nextName,
              titleSource: "explicit",
            }
          : current
      );
      setOptimisticThread((current) =>
        current
        && threadSummaryIdentityKey(current) === threadSummaryIdentityKey(thread)
          ? {
              ...current,
              title: nextName,
              titleSource: "explicit",
            }
          : current
      );

      try {
        const federationTarget = thread.federation?.ref.target ??
          readRendererFederationTarget();
        await renameThreadRequest({
          backend: thread.source,
          ...(federationTarget ? { federationTarget } : {}),
          threadId: thread.id,
          name: nextName,
        });
        await refresh(threadKey);
      } catch (error) {
        setRenameThreadError(error instanceof Error ? error.message : String(error));
        await refresh(threadKey);
      } finally {
        if (selectedItemKeyRef.current === threadKey) await refreshSelectedThreadConfiguration();
      }
    },
    [refresh, renameThreadRequest, refreshSelectedThreadConfiguration]
  );

  const setThreadReactionRequest = desktopApi?.setThreadReaction;
  const setThreadLockRequest = desktopApi?.setThreadLock;
  const setThreadCheckoutHibernationRequest = desktopApi?.setThreadCheckoutHibernation;
  const setThreadPinRequest = desktopApi?.setThreadPin;
  const setRemoteThreadLocalPinRequest = desktopApi?.setRemoteThreadLocalPin;
  const setThreadAgentRequest = desktopApi?.setThreadAgent;
  const reorderThreadPinsRequest = desktopApi?.reorderThreadPins;
  const setThreadParentRequest = desktopApi?.setThreadParent;
  const updateSubthreadOrderRequest = desktopApi?.updateSubthreadOrder;
  const setSubthreadsCollapsedRequest = desktopApi?.setSubthreadsCollapsed;
  const setDirectoryPinRequest = desktopApi?.setDirectoryPin;
  const reorderDirectoryPinsRequest = desktopApi?.reorderDirectoryPins;
  const setDirectoryThreadsCollapsedRequest =
    desktopApi?.setDirectoryThreadsCollapsed;
  const setThreadSettledRequest = desktopApi?.setThreadSettled;
  const settleDirectoryUnpinnedRequest = desktopApi?.settleDirectoryUnpinned;
  const setThreadSnoozeRequest = desktopApi?.setThreadSnooze;
  const setProjectForgeAutomationRequest =
    desktopApi?.setProjectForgeAutomation;
  const listProjectHeldWakeupsRequest = desktopApi?.listProjectHeldWakeups;
  const resolveProjectHeldWakeupsRequest =
    desktopApi?.resolveProjectHeldWakeups;
  const setThreadReaction = useCallback(
    async (
      thread: NavigationThreadSummary,
      emoji: string,
      present: boolean,
    ): Promise<void> => {
      if (!setThreadReactionRequest) {
        return;
      }

      const federationTarget = thread.federation?.ref.target
        ?? readRendererFederationTarget();
      const mutationKey = buildThreadReactionMutationKey(
        thread.source,
        thread.id,
        federationTarget,
      );
      const threadKey = buildNavigationThreadOverlayKey({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
      });
      const mutationId = nextReactionMutationIdRef.current++;
      let queue = pendingThreadReactionsRef.current.get(mutationKey);
      if (!queue) {
        queue = { pending: [], tail: undefined };
        pendingThreadReactionsRef.current.set(mutationKey, queue);
      }
      queue.pending.push({ id: mutationId, emoji, present });
      const baseReactions = optimisticOverlayRef.current?.getInFlightReactions(threadKey)
        ?? stateRef.current.rows?.threadRows.get(threadKey)?.reactions
        ?? thread.reactions
        ?? [];
      const optimisticReactions = applyPendingThreadReactions(baseReactions, [{ emoji, present }]);
      const reactionToken = optimisticOverlayRef.current?.beginOptimistic(
        threadKey,
        { field: "reactions", reactions: optimisticReactions },
        snapshotReadSequences(),
      );

      // Optimistic update computed from live loaded rows so rapid multi-select
      // toggles compose cleanly even within the same render tick.
      setState((current) => ({
        ...current,
        rows: toggleThreadReactionInLoadedRows(current.rows, {
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          emoji,
          present,
        }),
      }));

      const removePending = (): readonly PendingThreadReactionMutation[] => {
        const currentQueue = pendingThreadReactionsRef.current.get(mutationKey);
        if (!currentQueue) {
          return [];
        }
        const index = currentQueue.pending.findIndex(
          (item) => item.id === mutationId,
        );
        if (index >= 0) {
          currentQueue.pending.splice(index, 1);
        }
        if (currentQueue.pending.length === 0) {
          pendingThreadReactionsRef.current.delete(mutationKey);
          return [];
        }
        return [...currentQueue.pending];
      };

      const run = async (): Promise<void> => {
        try {
          const result = await setThreadReactionRequest({
            backend: thread.source,
            federationTarget,
            threadId: thread.id,
            emoji,
            present,
          });
          const remaining = removePending();
          if (!mountedRef.current) {
            return;
          }
          // Reconcile with the authoritative server response while preserving
          // any newer toggles still queued behind this mutation.
          const reconciled = remaining.length > 0
            ? applyPendingThreadReactions(result.reactions, remaining)
            : result.reactions;
          optimisticOverlayRef.current?.settleOptimistic(
            threadKey,
            { field: "reactions", reactions: reconciled },
            snapshotReadSequences(),
            reactionToken,
          );
          setState((current) => ({
            ...current,
            rows: updateThreadReactionsInLoadedRows(current.rows, {
              backend: thread.source,
              federationTarget,
              threadId: thread.id,
              reactions: reconciled,
            }),
          }));
        } catch {
          removePending();
          optimisticOverlayRef.current?.abortOptimistic(threadKey, "reactions", reactionToken);
          // On failure, fall back to the next snapshot poll.
        }
      };

      const prevTail = queue.tail;
      const task = prevTail ? prevTail.then(run, run) : run();
      queue.tail = task.then(
        () => undefined,
        () => undefined,
      );
      await task;
    },
    [setThreadReactionRequest, snapshotReadSequences],
  );

  const setThreadLock = useCallback(
    async (
      thread: NavigationThreadSummary,
      locked: boolean,
      note?: string,
    ): Promise<void> => {
      if (!setThreadLockRequest) {
        throw new Error("Locking threads is not available in this window.");
      }
      const federationTarget = thread.federation?.ref.target
        ?? readRendererFederationTarget();
      const result = await setThreadLockRequest({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        locked,
        ...(note !== undefined ? { note } : {}),
      });
      setState((current) => ({
        ...current,
        rows: updateThreadLockInLoadedRows(current.rows, {
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          lock: result.lock,
        }),
      }));
    },
    [setThreadLockRequest],
  );

  const setThreadCheckoutHibernation = useCallback(
    async (
      thread: NavigationThreadSummary,
      change: { restore?: boolean; keepAwake?: boolean },
    ): Promise<SetThreadCheckoutHibernationResponse> => {
      if (!setThreadCheckoutHibernationRequest) {
        throw new Error("Hibernated checkouts cannot be changed in this window.");
      }
      const federationTarget = thread.federation?.ref.target
        ?? readRendererFederationTarget();
      const result = await setThreadCheckoutHibernationRequest({
        backend: thread.source,
        federationTarget,
        threadId: thread.id,
        ...change,
      });
      // The owner's notification may arrive first; the answer settles the row.
      setState((current) => ({
        ...current,
        rows: updateThreadCheckoutHibernationInLoadedRows(current.rows, {
          backend: thread.source,
          federationTarget,
          params: { threadId: thread.id, keepAwake: result.keepAwake },
        }),
      }));
      return result;
    },
    [setThreadCheckoutHibernationRequest],
  );

  const setThreadPin = useCallback(
    async (
      thread: NavigationThreadSummary,
      pinned: boolean,
    ): Promise<void> => {
      if (!setThreadPinRequest) {
        return;
      }

      const federationTarget = thread.federation?.ref.target
        ?? readRendererFederationTarget();
      const threadKey = threadSummaryIdentityKey(thread);
      const applyPinRank = (pinnedRank: string | undefined): void => {
        // A just-materialized thread may exist only in the optimistic row.
        // Keep it in sync so it cannot restore a removed pin during hydration.
        setOptimisticThread((current) => current && threadSummaryIdentityKey(current) === threadKey
          ? { ...current, pinnedRank } : current);
        setState((current) => ({
          ...current,
          rows: updateThreadPinInLoadedRows(current.rows, {
            backend: thread.source,
            federationTarget,
            threadId: thread.id,
            pinnedRank,
          }),
        }));
      };
      const optimisticUnpin = !pinned;
      const pinToken = optimisticUnpin
        ? optimisticOverlayRef.current?.beginOptimistic(
            threadKey,
            { field: "pin", pinnedRank: undefined },
            snapshotReadSequences(),
          )
        : undefined;
      applyPinRank(pinned ? thread.pinnedRank : undefined);

      try {
        // A remote row pinned in the MAIN window takes a VIEWER-owned rank
        // on its remote_thread_pins row — only the viewer knows. In a
        // remote-viewer window (window-level target set) the row pins on
        // its owning instance as before: without that target the write
        // would land in the viewer machine's overlay store and revert on
        // the next remote snapshot.
        if (
          thread.federation
          && !readRendererFederationTarget()
          && setRemoteThreadLocalPinRequest
        ) {
          const result = await setRemoteThreadLocalPinRequest({
            ref: thread.federation.ref,
            pinned,
          });
          invalidateNavigation();
          const isLatest = optimisticUnpin
            ? (optimisticOverlayRef.current?.settleOptimistic(
                threadKey,
                { field: "pin", pinnedRank: result.pinnedRank },
                snapshotReadSequences(),
                pinToken,
              ) ?? true)
            : (optimisticOverlayRef.current?.recordEventPatch(
                threadKey,
                { field: "pin", pinnedRank: result.pinnedRank },
                snapshotReadSequences(),
              ) ?? true);
          if (isLatest) applyPinRank(result.pinnedRank);
          return;
        }
        const result = await setThreadPinRequest({
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          pinned,
        });
        invalidateNavigation();
        const isLatest = optimisticUnpin
          ? (optimisticOverlayRef.current?.settleOptimistic(
              threadKey,
              { field: "pin", pinnedRank: result.pinnedRank },
              snapshotReadSequences(),
              pinToken,
            ) ?? true)
          : (optimisticOverlayRef.current?.recordEventPatch(
              threadKey,
              { field: "pin", pinnedRank: result.pinnedRank },
              snapshotReadSequences(),
            ) ?? true);
        if (isLatest) applyPinRank(result.pinnedRank);
      } catch (error) {
        if (optimisticUnpin) {
          optimisticOverlayRef.current?.abortOptimistic(threadKey, "pin", pinToken);
        }
        // Never cleared at the start of a pin: the sidebar pins a selection
        // one call per thread, and a later success must not hide an earlier
        // failure. A new failure replaces it; the operator dismisses it.
        publishThreadActionError("update-pin", error);
        await refresh(threadSummaryIdentityKey(thread));
      }
    },
    [
      refresh,
      publishThreadActionError,
      setRemoteThreadLocalPinRequest,
      setThreadPinRequest,
      invalidateNavigation,
      snapshotReadSequences,
    ],
  );

  const reorderThreadPins = useCallback(
    async (_orderedThreadKeys: string[], move?: NavigationRelativePinMove): Promise<void> => {
      if (!reorderThreadPinsRequest) {
        return;
      }

      publishThreadActionError("reorder-sidebar");
      if (!move) {
        publishThreadActionError("reorder-sidebar", "A pin move requires an owner-relative destination. Refresh the list and try again.");
        return;
      }

      try {
        const result = await reorderThreadPinsRequest({
          // A federation window reorders the owning instance's pins.
          federationTarget: readRendererFederationTarget(),
          move,
        });
        invalidateNavigation();
        const reads = snapshotReadSequences();
        for (const [key, pinnedRank] of Object.entries(result.pinnedRanks)) {
          optimisticOverlayRef.current?.recordEventPatch(key, { field: "pin", pinnedRank }, reads);
        }
        setState((current) => ({
          ...current,
          rows: updateThreadPinsInLoadedRows(current.rows, {
            pinnedRanksByThreadKey: result.pinnedRanks,
          }),
        }));
      } catch (error) {
        publishThreadActionError("reorder-sidebar", error);
        await refresh();
      }
    },
    [refresh, publishThreadActionError, reorderThreadPinsRequest, invalidateNavigation, snapshotReadSequences],
  );

  const setThreadParent = useCallback(
    async (
      thread: NavigationThreadSummary,
      parentThreadId?: string,
      parentThreadBackend?: AppServerBackendKind,
      parentOnThisMachine?: boolean,
    ): Promise<boolean> => {
      if (!setThreadParentRequest) {
        return false;
      }
      const federationTarget = thread.federation?.ref.target
        ?? readRendererFederationTarget();
      const threadKey = threadSummaryIdentityKey(thread);

      let parentThreadInstanceId: string | undefined;
      if (
        parentThreadId !== undefined && parentOnThisMachine
        && federationTarget?.scope === "remote" && !readRendererFederationTarget()
      ) {
        // A peer stores its thread's link, so it names this machine as the
        // parent's owner, as a sub-thread started here on that peer does.
        try {
          parentThreadInstanceId = desktopApi?.readFederationHealth
            ? (await desktopApi.readFederationHealth()).health.instanceId : undefined;
          if (!parentThreadInstanceId) throw new Error("This machine's federation identity is unavailable.");
        } catch (error) {
          publishThreadActionError("set-thread-parent", error);
          return false;
        }
      }

      const parentToken = optimisticOverlayRef.current?.beginOptimistic(
        threadKey,
        { field: "parent", parentThreadId, parentThreadBackend, parentThreadInstanceId },
        snapshotReadSequences(),
      );
      setState((current) => ({
        ...current,
        rows: updateThreadParentInLoadedRows(current.rows, {
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          parentThreadId,
          parentThreadBackend,
          parentThreadInstanceId,
        }),
      }));

      try {
        const result = await setThreadParentRequest({
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          parentThreadId,
          parentThreadBackend,
          ...(parentThreadInstanceId ? { parentThreadInstanceId } : {}),
        });
        invalidateNavigation();
        const isLatest = optimisticOverlayRef.current?.settleOptimistic(
          threadKey,
          {
            field: "parent",
            parentThreadId: result.parentThreadId,
            parentThreadBackend: result.parentThreadBackend,
            parentThreadInstanceId: result.parentThreadInstanceId,
          },
          snapshotReadSequences(),
          parentToken,
        ) ?? true;
        if (isLatest) {
          setState((current) => ({
            ...current,
            rows: updateThreadParentInLoadedRows(current.rows, {
              backend: result.backend,
              federationTarget,
              threadId: result.threadId,
              parentThreadId: result.parentThreadId,
              parentThreadBackend: result.parentThreadBackend,
              parentThreadInstanceId: result.parentThreadInstanceId,
            }),
          }));
        }
        return true;
      } catch (error) {
        optimisticOverlayRef.current?.abortOptimistic(threadKey, "parent", parentToken);
        // Not cleared at the start: the sidebar's fallback unlinks a
        // selection one call per thread, like a bulk pin.
        publishThreadActionError(
          parentThreadId === undefined ? "unlink-thread" : "set-thread-parent",
          error,
        );
        await refresh(threadSummaryIdentityKey(thread));
        return false;
      }
    },
    [desktopApi, invalidateNavigation, refresh, publishThreadActionError, setThreadParentRequest, snapshotReadSequences],
  );

  const unlinkThreads = useCallback(
    async (threadsToUnlink: NavigationThreadSummary[]): Promise<void> => {
      if (!desktopApi || !setThreadParentRequest || threadsToUnlink.length === 0) return;
      publishThreadActionError("unlink-thread");
      try {
        const windowTarget = readRendererFederationTarget();
        const members = await readNavigationUnlinkPlan({ api: desktopApi, threads: threadsToUnlink,
          windowTarget, signal: actionAbortControllerRef.current.signal });
        if (members.some((member) => member.pinBefore) && (!reorderThreadPinsRequest || !setThreadPinRequest)) {
          throw new Error("Upgrade this instance to preserve group pin placement when unlinking.");
        }
        if (!windowTarget && members.some((member) => member.pinBefore && member.thread.federation)
          && !setRemoteThreadLocalPinRequest) throw new Error("Desktop bridge cannot preserve remote child pins locally.");
        for (const { thread, target, expectedParent, pinBefore } of members) {
          if (thread.federation?.derivedFromMountedParent && !windowTarget) {
            if (!desktopApi.addRemoteThreadPin) throw new Error("Desktop bridge cannot preserve this derived remote child.");
            await desktopApi.addRemoteThreadPin({ ref: thread.federation.ref,
              instanceLabel: thread.federation.instanceLabel, summary: thread });
          }
          await setThreadParentRequest({ backend: thread.source, threadId: thread.id,
            federationTarget: target, expectedParent });
          invalidateNavigation();
          optimisticOverlayRef.current?.recordEventPatch(
            threadSummaryIdentityKey(thread),
            { field: "parent", parentThreadId: undefined, parentThreadBackend: undefined, parentThreadInstanceId: undefined },
            snapshotReadSequences(),
          );
          setState((current) => ({ ...current, rows: updateThreadParentInLoadedRows(current.rows, {
            backend: thread.source, threadId: thread.id, federationTarget: target,
          }) }));
          if (!pinBefore) continue;
          if (thread.federation && !windowTarget) {
            if (!setRemoteThreadLocalPinRequest) throw new Error("Desktop bridge cannot pin this remote child locally.");
            await setRemoteThreadLocalPinRequest({ ref: thread.federation.ref, pinned: true });
          } else {
            await setThreadPinRequest!({ backend: thread.source, threadId: thread.id, federationTarget: target, pinned: true });
          }
          // Each owner resolves the anchor against its complete pin order.
          // Repeating before the parent in canonical sibling order keeps the group together.
          const result = await reorderThreadPinsRequest!({ federationTarget: windowTarget ?? { scope: "local" },
            move: { key: threadSummaryIdentityKey(thread), anchorKey: pinBefore, placement: "before" } });
          invalidateNavigation();
          const pinReads = snapshotReadSequences();
          for (const [key, pinnedRank] of Object.entries(result.pinnedRanks)) {
            optimisticOverlayRef.current?.recordEventPatch(key, { field: "pin", pinnedRank }, pinReads);
          }
          setState((current) => ({ ...current, rows: updateThreadPinsInLoadedRows(current.rows, {
            pinnedRanksByThreadKey: result.pinnedRanks,
          }) }));
        }
      } catch (error) {
        publishThreadActionError("unlink-thread", error);
      }
      await refresh();
    },
    [desktopApi, refresh, invalidateNavigation, publishThreadActionError, reorderThreadPinsRequest,
      setThreadParentRequest, setThreadPinRequest, setRemoteThreadLocalPinRequest, snapshotReadSequences],
  );

  const updateSubthreadOrder = useCallback(
    async (
      parent: NavigationThreadSummary,
      move: NavigationRelativeChildMove,
    ): Promise<void> => {
      if (
        !updateSubthreadOrderRequest
        || !threadSupportsFederationCapability(parent, "thread_grouping")
      ) {
        return;
      }
      const federationTarget = parent.federation?.ref.target
        ?? readRendererFederationTarget();

      publishThreadActionError("reorder-sidebar");
      try {
        await updateSubthreadOrderRequest({
          backend: parent.source,
          federationTarget,
          parentThreadId: parent.id,
          move,
        });
        invalidateNavigation();
      } catch (error) {
        publishThreadActionError("reorder-sidebar", error);
        await refresh(threadSummaryIdentityKey(parent));
      }
    },
    [refresh, invalidateNavigation, publishThreadActionError, updateSubthreadOrderRequest],
  );

  const setSubthreadsCollapsed = useCallback(
    async (
      parent: NavigationThreadSummary,
      collapsed: boolean,
    ): Promise<void> => {
      if (
        !setSubthreadsCollapsedRequest
        || !threadSupportsFederationCapability(parent, "thread_grouping")
      ) {
        return;
      }
      const federationTarget = parent.federation?.ref.target
        ?? readRendererFederationTarget();
      const parentKey = threadSummaryIdentityKey(parent);

      const collapsedToken = optimisticOverlayRef.current?.beginOptimistic(
        parentKey,
        { field: "subthreadsCollapsed", collapsed },
        snapshotReadSequences(),
      );
      setState((current) => ({
        ...current,
        rows: updateSubthreadsCollapsedInLoadedRows(current.rows, {
          backend: parent.source,
          federationTarget,
          parentThreadId: parent.id,
          collapsed,
        }),
      }));

      publishThreadActionError("save-collapsed");
      try {
        const result = await setSubthreadsCollapsedRequest({
          backend: parent.source,
          federationTarget,
          parentThreadId: parent.id,
          collapsed,
        });
        const isLatest = optimisticOverlayRef.current?.settleOptimistic(
          parentKey,
          { field: "subthreadsCollapsed", collapsed: result.collapsed },
          snapshotReadSequences(),
          collapsedToken,
        ) ?? true;
        if (isLatest) {
          setState((current) => ({
            ...current,
            rows: updateSubthreadsCollapsedInLoadedRows(current.rows, {
              backend: result.backend,
              federationTarget,
              parentThreadId: result.parentThreadId,
              collapsed: result.collapsed,
            }),
          }));
        }
      } catch (error) {
        optimisticOverlayRef.current?.abortOptimistic(parentKey, "subthreadsCollapsed", collapsedToken);
        publishThreadActionError("save-collapsed", error);
        await refresh(threadSummaryIdentityKey(parent));
      }
    },
    [refresh, publishThreadActionError, setSubthreadsCollapsedRequest, snapshotReadSequences],
  );

  const setThreadAgent = useCallback(
    async (
      thread: NavigationThreadSummary,
      agent: Parameters<NonNullable<DesktopApi["setThreadAgent"]>>[0]["agent"],
    ): Promise<void> => {
      if (!setThreadAgentRequest) {
        return;
      }

      const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
      try {
        const result = await setThreadAgentRequest({
          backend: thread.source,
          federationTarget,
          threadId: thread.id,
          agent,
        });
        setState((current) => ({
          ...current,
          rows: updateThreadAgentInLoadedRows(current.rows, {
            backend: result.backend,
            federationTarget,
            threadId: result.threadId,
            agent: result.agent,
            agentChange: result.agentChange,
          }),
        }));
      } catch {
        await refresh(threadSummaryIdentityKey(thread));
      }
    },
    [refresh, setThreadAgentRequest],
  );

  /**
   * Directory pin mutators (plan 2026-05-09-002, Unit J). Mirror of
   * setThreadPin / reorderThreadPins — optimistic snapshot patch,
   * IPC call, re-patch with authoritative response, refresh() on
   * throw. The patcher short-circuits when the optimistic rank
   * matches the response so the second patch is a no-op (no
   * double-render).
   */
  const setDirectoryPin = useCallback(
    async (
      directory: NavigationDirectorySummary,
      pinned: boolean,
    ): Promise<void> => {
      if (!setDirectoryPinRequest) {
        return;
      }

      const pinnedRank = pinned ? directory.pinnedRank : undefined;

      pendingDirectoryPinsRef.current.set(directory.key, (pendingDirectoryPinsRef.current.get(directory.key) ?? 0) + 1);
      noteDirectoryPatch([directory.key]);
      setState((current) => ({
        ...current,
        rows: updateDirectoryPinInLoadedRows(current.rows, {
          directoryKey: directory.key,
          pinnedRank,
        }),
      }));

      try {
        const result = await setDirectoryPinRequest({
          directoryKey: directory.key,
          pinned,
          federationTarget: readRendererFederationTarget(),
        });
        noteDirectoryPatch([result.directoryKey]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryPinInLoadedRows(current.rows, {
            directoryKey: result.directoryKey,
            pinnedRank: result.pinnedRank,
          }),
        }));
      } catch (error) {
        publishThreadActionError("update-pin", error);
        const pending = pendingDirectoryPinsRef.current.get(directory.key) ?? 1;
        if (pending === 1) pendingDirectoryPinsRef.current.delete(directory.key);
        else pendingDirectoryPinsRef.current.set(directory.key, pending - 1);
        await refresh();
        return;
      }
      const pending = pendingDirectoryPinsRef.current.get(directory.key) ?? 1;
      if (pending === 1) pendingDirectoryPinsRef.current.delete(directory.key);
      else pendingDirectoryPinsRef.current.set(directory.key, pending - 1);
    },
    [refresh, publishThreadActionError, setDirectoryPinRequest, noteDirectoryPatch],
  );

  const reorderDirectoryPins = useCallback(
    async (_directoryKeys: string[], move?: NavigationRelativePinMove): Promise<void> => {
      if (!reorderDirectoryPinsRequest) {
        return;
      }

      publishThreadActionError("reorder-sidebar");
      if (!move) {
        publishThreadActionError("reorder-sidebar", "A directory pin move requires an owner-relative destination. Refresh the list and try again.");
        return;
      }

      try {
        const result = await reorderDirectoryPinsRequest({ move, federationTarget: readRendererFederationTarget() });
        invalidateNavigation();
        noteDirectoryPatch(Object.keys(result.pinnedRanks));
        setState((current) => ({
          ...current,
          rows: updateDirectoryPinsInLoadedRows(current.rows, {
            pinnedRanks: result.pinnedRanks,
          }),
        }));
      } catch (error) {
        publishThreadActionError("reorder-sidebar", error);
        await refresh();
      }
    },
    [refresh, publishThreadActionError, reorderDirectoryPinsRequest, invalidateNavigation, noteDirectoryPatch],
  );

  const setDirectoryThreadsCollapsed = useCallback(
    async (
      directory: NavigationDirectorySummary,
      collapsed: boolean,
    ): Promise<void> => {
      if (!setDirectoryThreadsCollapsedRequest) {
        return;
      }

      const federationTarget = readRendererFederationTarget();
      setUnpinnedExpandedByKey((current) => ({ ...current, [directory.key]: !collapsed }));

      noteDirectoryPatch([directory.key]);
      setState((current) => ({
        ...current,
        rows: updateDirectoryThreadsCollapsedInLoadedRows(
          current.rows,
          {
            directoryKey: directory.key,
            collapsed,
          },
        ),
      }));

      publishThreadActionError("save-collapsed");
      try {
        const result = await setDirectoryThreadsCollapsedRequest({
          directoryKey: directory.key,
          collapsed,
          ...(federationTarget ? { federationTarget } : {}),
        });
        noteDirectoryPatch([result.directoryKey]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryThreadsCollapsedInLoadedRows(
            current.rows,
            {
              directoryKey: result.directoryKey,
              collapsed: result.collapsed,
            },
          ),
        }));
      } catch (error) {
        // Disclosure still controls this window's query demand if saving the
        // preference fails. Owner configuration cannot undo a viewer choice.
        publishThreadActionError("save-collapsed", error);
      }
    },
    [publishThreadActionError, setDirectoryThreadsCollapsedRequest, setUnpinnedExpandedByKey, noteDirectoryPatch],
  );

  // The Settled fold: window-local first, so the section's pages follow the
  // click, then saved with the project as Unpinned's is.
  const setDirectorySettledCollapsed = useCallback(
    async (directory: NavigationDirectorySummary, collapsed: boolean): Promise<void> => {
      setSettledExpandedByKey?.((current) => ({ ...current, [directory.key]: !collapsed }));
      if (!setDirectoryThreadsCollapsedRequest) return;
      const federationTarget = readRendererFederationTarget();
      publishThreadActionError("save-collapsed");
      try {
        await setDirectoryThreadsCollapsedRequest({
          directoryKey: directory.key,
          collapsed,
          section: "settled",
          ...(federationTarget ? { federationTarget } : {}),
        });
      } catch (error) {
        publishThreadActionError("save-collapsed", error);
      }
    },
    [publishThreadActionError, setDirectoryThreadsCollapsedRequest, setSettledExpandedByKey],
  );

  // The Snoozed fold: window-local first, so the section's pages follow the
  // click, then saved per viewer (absent means folded).
  const setDirectorySnoozedCollapsed = useCallback(
    async (directory: NavigationDirectorySummary, collapsed: boolean): Promise<void> => {
      setSnoozedExpandedByKey?.((current) => ({ ...current, [directory.key]: !collapsed }));
      if (!setDirectoryThreadsCollapsedRequest) return;
      const federationTarget = readRendererFederationTarget();
      publishThreadActionError("save-collapsed");
      try {
        await setDirectoryThreadsCollapsedRequest({
          directoryKey: directory.key,
          collapsed,
          section: "snoozed",
          ...(federationTarget ? { federationTarget } : {}),
        });
      } catch (error) {
        publishThreadActionError("save-collapsed", error);
      }
    },
    [publishThreadActionError, setDirectoryThreadsCollapsedRequest, setSnoozedExpandedByKey],
  );

  const setThreadSettled = useCallback(
    async (
      thread: NavigationThreadSummary,
      settled: boolean,
      options?: { keepError?: boolean },
    ): Promise<SetThreadSettledResponse | undefined> => {
      if (!setThreadSettledRequest) return undefined;
      const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
      const captureViewerMount = settled && !readRendererFederationTarget() && Boolean(thread.federation);
      if (!options?.keepError) publishThreadActionError("settle-thread");
      try {
        const response = await setThreadSettledRequest({
          backend: thread.source,
          threadId: thread.id,
          settled,
          ...(settled && thread.updatedAt !== undefined ? { seenUpdatedAt: thread.updatedAt } : {}),
          ...(federationTarget ? { federationTarget } : {}),
          ...(captureViewerMount ? { captureViewerMount: true } : {}),
        });
        // The owner checks the whole tray, which this window may not have
        // loaded, so a refusal the menu could not foresee still says why.
        if (response.refusal) {
          publishThreadActionError("settle-thread", new Error(threadSettleRefusalText(response.refusal)));
        } else if (captureViewerMount && response.settledAt !== undefined
          && response.viewerMount === undefined && thread.federation?.ref && removeRemoteThreadPinRequest) {
          // Settle retires remote mounts like archive does. Remove the local
          // mount if the bridge did not already capture and remove it.
          try {
            await removeRemoteThreadPinRequest({ ref: thread.federation.ref });
          } catch (error) {
            publishThreadActionError("settle-thread", error);
          }
        }
        invalidateNavigation();
        if (!response.refusal) {
          const threadKey = threadSummaryIdentityKey(thread);
          const reads = snapshotReadSequences();
          const patches: NavigationThreadFieldPatch[] = [{ field: "settled", settledAt: response.settledAt }];
          if (response.settledAt !== undefined) {
            patches.push(
              { field: "pin", pinnedRank: undefined },
              { field: "snooze", snoozedUntil: undefined, snoozedAt: undefined },
              {
                field: "seen",
                inInbox: false,
                seenUpdatedAt: thread.updatedAt,
                lastSeenAt: Math.max(Date.now(), thread.snoozedUntil ?? 0),
              },
            );
          }
          for (const patch of patches) {
            optimisticOverlayRef.current?.recordEventPatch(threadKey, patch, reads);
          }
          const patchesByKey = new Map([[threadKey, patches]]);
          setState((current) => {
            const rows = patchLoadedThreadFields(current.rows, patchesByKey);
            return rows === current.rows ? current : { ...current, rows };
          });
        }
        return response;
      } catch (error) {
        publishThreadActionError("settle-thread", error);
        return undefined;
      }
    },
    [invalidateNavigation, publishThreadActionError, removeRemoteThreadPinRequest, setThreadSettledRequest, snapshotReadSequences],
  );

  const setThreadSnooze = useCallback(
    async (
      thread: NavigationThreadSummary,
      snoozedUntil: number | null,
      options?: { keepError?: boolean },
    ): Promise<SetThreadSnoozeResponse | undefined> => {
      if (!setThreadSnoozeRequest) return undefined;
      const federationTarget = thread.federation?.ref.target ?? readRendererFederationTarget();
      if (!options?.keepError) publishThreadActionError("snooze-thread");
      try {
        const response = await setThreadSnoozeRequest({
          backend: thread.source,
          threadId: thread.id,
          snoozedUntil,
          ...(federationTarget ? { federationTarget } : {}),
        });
        if (response.refusal) {
          const message = response.refusal === "in-past"
            ? "Choose a wake time in the future."
            : "This thread cannot be snoozed.";
          publishThreadActionError("snooze-thread", new Error(message));
        }
        invalidateNavigation();
        if (!response.refusal) {
          const threadKey = threadSummaryIdentityKey(thread);
          const reads = snapshotReadSequences();
          const patches: NavigationThreadFieldPatch[] = [
            { field: "snooze", snoozedUntil: response.snoozedUntil, snoozedAt: response.snoozedAt },
          ];
          if (response.snoozedUntil !== undefined) {
            patches.push({ field: "settled", settledAt: undefined });
          }
          for (const patch of patches) {
            optimisticOverlayRef.current?.recordEventPatch(threadKey, patch, reads);
          }
          const patchesByKey = new Map([[threadKey, patches]]);
          setState((current) => {
            const rows = patchLoadedThreadFields(current.rows, patchesByKey);
            return rows === current.rows ? current : { ...current, rows };
          });
        }
        return response;
      } catch (error) {
        publishThreadActionError("snooze-thread", error);
        return undefined;
      }
    },
    [invalidateNavigation, publishThreadActionError, setThreadSnoozeRequest, snapshotReadSequences],
  );

  const settleDirectoryUnpinned = useCallback(
    async (
      directory: Pick<NavigationDirectorySummary, "key">,
      threads?: SettleDirectoryUnpinnedCandidate[],
    ): Promise<SettleDirectoryUnpinnedResponse> => {
      if (!settleDirectoryUnpinnedRequest) throw new Error("Settle is unavailable in this window.");
      const federationTarget = readRendererFederationTarget();
      const response = await settleDirectoryUnpinnedRequest({
        directoryKey: directory.key,
        ...(threads ? { threads: threads.map((thread) => ({
          backend: thread.backend,
          threadId: thread.threadId,
          ...(thread.updatedAt !== undefined ? { seenUpdatedAt: thread.updatedAt } : {}),
        })) } : {}),
        ...(federationTarget ? { federationTarget } : {}),
      });
      if (threads) invalidateNavigation();
      return response;
    },
    [invalidateNavigation, settleDirectoryUnpinnedRequest],
  );

  // Owner-scoped: a peer window's request names that peer, and so does a
  // placeholder row standing for one peer's project; main sends it there.
  // Not optimistic: a pause changes what the owner polls and dispatches, so
  // the row shows what the owner stored.
  const setProjectForgeAutomation = useCallback(
    async (
      directory: NavigationDirectorySummary,
      automation: ProjectForgeAutomation,
      options?: { reportError?: boolean },
    ): Promise<void> => {
      const reportError = options?.reportError ?? true;
      if (!setProjectForgeAutomationRequest) {
        throw new Error("Forge Automation is not available in this window.");
      }
      if (reportError) publishThreadActionError("forge-automation");
      try {
        const result = await setProjectForgeAutomationRequest({
          ...projectForgeAutomationRequestTarget(directory, readRendererFederationTarget()),
          automation,
        });
        // Patch the row by its own key: a placeholder's differs from the
        // owner's key in the result.
        noteDirectoryPatch([directory.key]);
        setState((current) => ({
          ...current,
          rows: updateDirectoryForgeAutomationInLoadedRows(
            current.rows,
            {
              directoryKey: directory.key,
              automation: isDefaultProjectForgeAutomation(result.automation)
                ? null
                : result.automation,
            },
          ),
        }));
      } catch (error) {
        if (reportError) publishThreadActionError("forge-automation", error);
        throw error;
      }
    },
    [publishThreadActionError, setProjectForgeAutomationRequest, noteDirectoryPatch],
  );

  const listProjectHeldWakeups = useCallback(
    async (directory: NavigationDirectorySummary): Promise<ProjectHeldWakeup[]> => {
      if (!listProjectHeldWakeupsRequest) {
        return [];
      }
      const result = await listProjectHeldWakeupsRequest(
        projectForgeAutomationRequestTarget(directory, readRendererFederationTarget()),
      );
      return result.wakeups;
    },
    [listProjectHeldWakeupsRequest],
  );

  const resolveProjectHeldWakeups = useCallback(
    async (
      directory: NavigationDirectorySummary,
      resolutions: ResolveProjectHeldWakeupsRequest["resolutions"],
    ): Promise<ResolveProjectHeldWakeupsResponse> => {
      if (!resolveProjectHeldWakeupsRequest) {
        throw new Error("Held wake-ups cannot be resolved in this window.");
      }
      return await resolveProjectHeldWakeupsRequest({
        ...projectForgeAutomationRequestTarget(directory, readRendererFederationTarget()),
        resolutions,
      });
    },
    [resolveProjectHeldWakeupsRequest],
  );

  const updateThreadExecutionMode = useCallback(
    async (
      thread: NavigationThreadSummary,
      executionMode: ThreadExecutionMode,
      acpMode?: {
        source: "configOption" | "mode";
        optionId: string;
        value: string;
      },
    ): Promise<void> => {
      if (!setThreadExecutionMode) {
        setSetThreadExecutionModeError(
          "Desktop bridge is missing setThreadExecutionMode()."
        );
        return;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      setUpdatingThreadExecutionMode(executionMode);
      setSetThreadExecutionModeError(undefined);
      // No optimistic flip of `executionMode` here. Two cases:
      //
      // 1. Thread is idle → registry applies immediately. The
      //    `thread/executionMode/updated` bus event arrives within a
      //    network round-trip (~50ms locally) and drives the visible
      //    state via `applyThreadExecutionModeUpdate`.
      //
      // 2. Thread has an active turn → registry queues the change.
      //    The `thread/executionMode/queued` bus event arrives and
      //    carries the queued execution mode and any native mode target,
      //    leaving the applied selection in place. The composer shows
      //    the pending target separately.
      //
      // An optimistic flip of `executionMode` here would break case
      // (2): the user would see the chip flip and assume the change
      // took effect immediately, even though the owner queued it.
      // The `setUpdatingThreadExecutionMode(executionMode)` indicator
      // above gives users a "click registered" signal during the
      // round-trip without lying about applied state.

      try {
        thread = await readNavigationActionThread({ api: desktopApi, thread, target: readRendererFederationTarget(), signal: actionAbortControllerRef.current.signal });
        await setThreadExecutionMode({
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
          executionMode,
          ...(acpMode ? { acpMode } : {}),
        });
        await refresh(threadSummaryIdentityKey(thread));
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadExecutionModeError(error instanceof Error ? error.message : String(error));
        }
        await refresh(threadSummaryIdentityKey(thread));
      } finally {
        setUpdatingThreadExecutionMode(undefined);
      }
    },
    [desktopApi, refresh, setSetThreadExecutionModeError, setThreadExecutionMode]
  );

  const cancelThreadExecutionModeQueue = useCallback(
    async (thread: NavigationThreadSummary): Promise<void> => {
      if (!cancelThreadExecutionModeQueueRequest) {
        setSetThreadExecutionModeError(
          "Desktop bridge is missing cancelThreadExecutionModeQueue()."
        );
        return;
      }
      const selectionAtStart = displaySelectionKeyRef.current;
      setSetThreadExecutionModeError(undefined);
      try {
        await cancelThreadExecutionModeQueueRequest({
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
        });
        await refresh(threadSummaryIdentityKey(thread));
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadExecutionModeError(
            error instanceof Error ? error.message : String(error)
          );
        }
        await refresh(threadSummaryIdentityKey(thread));
      }
    },
    [cancelThreadExecutionModeQueueRequest, refresh, setSetThreadExecutionModeError]
  );

  const updateThreadModelSettings = useCallback(
    async (
      thread: NavigationThreadSummary,
      patch: Partial<
        Pick<
          NavigationThreadSummary,
          "model" | "reasoningEffort" | "serviceTier" | "fastMode" | "cyberAccessProgram"
        >
      >
    ): Promise<void> => {
      if (!setThreadModelSettings) {
        setSetThreadModelSettingsError(
          "Desktop bridge is missing setThreadModelSettings()."
        );
        return;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      try {
        thread = await readNavigationActionThread({ api: desktopApi, thread: thread, target: readRendererFederationTarget() });
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadModelSettingsError(error instanceof Error ? error.message : String(error));
        }
        return;
      }

      const resetCyberAccess = thread.source === "codex" && "cyberAccessProgram" in patch
        && patch.cyberAccessProgram === undefined;
      const nextSettings = {
        ...("model" in patch
          ? { model: patch.model }
          : thread.model && !resetCyberAccess
            ? { model: thread.model }
            : {}),
        ...("reasoningEffort" in patch
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
        ...("serviceTier" in patch ? { serviceTier: patch.serviceTier } : {}),
        ...(thread.source === "codex" && "fastMode" in patch
          ? { fastMode: patch.fastMode }
          : {}),
        ...(thread.source === "codex" && "cyberAccessProgram" in patch
          ? { cyberAccessProgram: patch.cyberAccessProgram }
          : {}),
      };

      setSetThreadModelSettingsError(undefined);
      setOptimisticThread((current) =>
        current && threadSummaryIdentityKey(current) === threadSummaryIdentityKey(thread)
          ? { ...current, ...nextSettings }
          : current
      );
      setState((current) => ({
        ...current,
        rows: applyThreadModelSettingsUpdate(current.rows, {
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
          threadId: thread.id,
          ...nextSettings,
        }),
      }));

      try {
        await setThreadModelSettings({
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
          ...nextSettings,
          ...(resetCyberAccess ? { resetCyberAccess: true } : {}),
        });
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadModelSettingsError(
            error instanceof Error ? error.message : String(error)
          );
        }
        await refresh(threadSummaryIdentityKey(thread));
      }
    },
    [
      desktopApi, refresh, setSetThreadModelSettingsError, setThreadModelSettings]
  );

  const updateThreadPrAutoDispatch = useCallback(
    async (
      thread: NavigationThreadSummary,
      enabled: boolean,
      prKey?: string,
    ): Promise<void> => {
      if (!setThreadPrAutoDispatchRequest) {
        setSetThreadModelSettingsError(
          "Desktop bridge is missing setThreadPrAutoDispatch().",
        );
        return;
      }
      const selectionAtStart = displaySelectionKeyRef.current;
      setSetThreadModelSettingsError(undefined);
      if (prKey !== undefined) {
        // One PR's switch rewrites the thread's attachment list; the owner's
        // thread/pullRequests/updated event carries it to every window.
        try {
          await setThreadPrAutoDispatchRequest({
            backend: thread.source,
            federationTarget: thread.federation?.ref.target ??
              readRendererFederationTarget(),
            threadId: thread.id,
            enabled,
            prKey,
          });
        } catch (error) {
          if (displaySelectionKeyRef.current === selectionAtStart) {
            setSetThreadModelSettingsError(
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        return;
      }
      setOptimisticThread((current) =>
        current
        && threadSummaryIdentityKey(current) === threadSummaryIdentityKey(thread)
          ? { ...current, prAutoDispatchEnabled: enabled }
          : current
      );
      setState((current) => ({
        ...current,
        rows: applyThreadPrAutoDispatchUpdate(current.rows, {
          backend: thread.source,
          federationTarget: thread.federation?.ref.target,
          threadId: thread.id,
          enabled,
        }),
      }));

      try {
        await setThreadPrAutoDispatchRequest({
          backend: thread.source,
          // Remote threads toggle Auto-fix on their owning instance; the
          // owner's thread/prAutoDispatch/updated event converges viewers.
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
          enabled,
        });
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadModelSettingsError(
            error instanceof Error ? error.message : String(error),
          );
        }
        await refresh(threadSummaryIdentityKey(thread));
      }
    },
    [refresh, setSetThreadModelSettingsError, setThreadPrAutoDispatchRequest],
  );

  const cancelPendingThreadPrAutoDispatch = useCallback(
    async (
      thread: NavigationThreadSummary,
      fingerprint: string,
    ): Promise<void> => {
      if (!cancelThreadPrAutoDispatchRequest) return;
      await cancelThreadPrAutoDispatchRequest({
        backend: thread.source,
        // The pending dispatch lives in the owning instance's
        // coordinator, so the cancel has to travel there.
        federationTarget: thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: thread.id,
        fingerprint,
      });
    },
    [cancelThreadPrAutoDispatchRequest],
  );

  const sendPendingThreadPrAutoDispatchNow = useCallback(
    async (
      thread: NavigationThreadSummary,
      fingerprint: string,
    ): Promise<void> => {
      if (!sendThreadPrAutoDispatchNowRequest) return;
      await sendThreadPrAutoDispatchNowRequest({
        backend: thread.source,
        // Promoting the scheduled turn only works on the owner, which is
        // where the pending dispatch was armed.
        federationTarget: thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: thread.id,
        fingerprint,
      });
    },
    [sendThreadPrAutoDispatchNowRequest],
  );

  const updateAcpSessionRuntimeOption = useCallback(
    async (
      thread: NavigationThreadSummary,
      params: {
        source: "configOption" | "mode";
        optionId: string;
        value: string;
      }
    ): Promise<void> => {
      if (!setAcpSessionRuntimeOption) {
        setSetThreadExecutionModeError(
          "Desktop bridge is missing setAcpSessionRuntimeOption()."
        );
        return;
      }

      const selectionAtStart = displaySelectionKeyRef.current;
      setSetThreadExecutionModeError(undefined);
      try {
        thread = await readNavigationActionThread({ api: desktopApi, thread, target: readRendererFederationTarget(), signal: actionAbortControllerRef.current.signal });
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadExecutionModeError(error instanceof Error ? error.message : String(error));
        }
        return;
      }
      const nextAcpRuntime: NavigationThreadSummary["acpRuntime"] = {
        ...thread.acpRuntime,
        configValues:
          params.source === "configOption"
            ? {
                ...(thread.acpRuntime?.configValues ?? {}),
                [params.optionId]: params.value,
              }
            : thread.acpRuntime?.configValues,
        currentModeId:
          params.source === "mode"
            || (params.source === "configOption" && params.optionId !== "permission_mode")
            ? params.value
            : thread.acpRuntime?.currentModeId,
        updatedAt: Date.now(),
      };
      setOptimisticThread((current) =>
        current && threadSummaryIdentityKey(current) === threadSummaryIdentityKey(thread)
          ? { ...current, acpRuntime: nextAcpRuntime }
          : current
      );
      setState((current) => ({
        ...current,
        rows: applyThreadAcpRuntimeUpdate(current.rows, {
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
          threadId: thread.id,
          acpRuntime: nextAcpRuntime,
        }),
      }));
      try {
        await setAcpSessionRuntimeOption({
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
          ...params,
        });
        await refresh(threadSummaryIdentityKey(thread));
      } catch (error) {
        if (displaySelectionKeyRef.current === selectionAtStart) {
          setSetThreadExecutionModeError(
            error instanceof Error ? error.message : String(error)
          );
        }
        await refresh(threadSummaryIdentityKey(thread));
      }
    },
    [desktopApi, refresh, setAcpSessionRuntimeOption, setSetThreadExecutionModeError]
  );

  const clearLaunchpadError = useCallback((): void => {
    setLaunchpadError(undefined);
  }, [setLaunchpadError]);

  const clearSetThreadExecutionModeError = useCallback((): void => {
    setSetThreadExecutionModeError(undefined);
  }, [setSetThreadExecutionModeError]);

  const clearSetThreadModelSettingsError = useCallback((): void => {
    setSetThreadModelSettingsError(undefined);
  }, [setSetThreadModelSettingsError]);

  const dismissArchiveThreadNotice = useCallback((): void => {
    resetLockedArchiveWorktrees();
    setArchiveThreadNotice(undefined);
  }, [resetLockedArchiveWorktrees]);

  const dismissArchiveCleanupProgressNotice = useCallback((): void => {
    if (archiveCleanupProgress) dismissedArchiveCleanupBatch.current = archiveCleanupProgress.progress.batchId;
    setArchiveCleanupProgress(undefined);
  }, [archiveCleanupProgress]);

  const dismissArchiveCleanupSummaryNotice = useCallback((): void => {
    // Dismissing a bulk archive's summary leaves background reports on.
    if (archiveCleanupSummaryNotice?.id === BACKGROUND_CLEANUP_SUMMARY_ID) {
      backgroundCleanupReport.dismiss();
      window.clearTimeout(backgroundCleanupReportTimer.current);
      backgroundCleanupReportTimer.current = undefined;
    }
    setArchiveCleanupSummaryNotice(undefined);
  }, [archiveCleanupSummaryNotice, backgroundCleanupReport]);

  return {
    browseMode: shownBrowseMode,
    attentionScope: shownBrowseMode === "attention" ? attentionScope : undefined,
    setAttentionScope: selectAttentionScope,
    reactionFilter: lensFiltersByReaction(shownBrowseMode) ? reactionFilterFor(shownBrowseMode) : undefined,
    setReactionFilter: selectReactionFilter,
    directoryFilter: shownBrowseMode === "directories" ? directoryFilterState : undefined,
    setDirectoryFilter: selectDirectoryFilter,
    pinnedThreadsOnTop,
    pinnedGroupCollapsed,
    setPinnedGroupCollapsed,
    threadLensesEmpty,
    totalThreadCount: ownerIndexPage?.counts.total,
    directoryDisclosure,
    composerSourceThreadKey,
    createThread,
    createSubthread,
    readThreadWorktreeAvailability,
    discardLaunchpad,
    forkThread,
    creatingThread,
    directories,
    error: state.error ?? selectedDetail.state?.collectionError,
    federationTarget:
      activeFederatedLaunchpad?.target ?? state.rows?.federationTarget,
    inboxThreads,
    recentThreads,
    launchpadError,
    clearLaunchpadError,
    pendingLaunchpadCreations,
    sidebarLaunchpadCreations,
    pendingThreadStartRows: pendingThreadStartRowList,
    selectedPendingThreadStartFailure: selectedThreadKey ? pendingThreadStartFailures.get(selectedThreadKey) : undefined,
    dismissPendingThreadStartFailure,
    pendingThreadStartTarget,
    subthreadLaunchpadDrafts,
    detachSubthreadLaunchpad,
    selectSubthreadLaunchpadParent,
    archivedThreadKeys,
    archiveThreadNotice,
    dismissArchiveThreadNotice,
    setArchiveUndoShownKeys,
    archiveCleanupProgressNotice,
    archiveCleanupProgress,
    archiveCleanupSummaryNotice,
    dismissArchiveCleanupSummaryNotice,
    dismissArchiveCleanupProgressNotice,
    worktreeArchiveError,
    loading: state.loading,
    loaded: Boolean(state.rows),
    providerRefresh,
    refreshing: state.refreshing,
    refresh: refreshNavigation,
    refreshThreadMetadata,
    materializeDirectoryLaunchpad,
    newThreadDirectoryLabel,
    launchpadDirectories,
    openDirectoryLaunchpad,
    openFederatedDirectoryLaunchpad,
    openWorkspaceLaunchpad,
    openFederatedWorkspaceLaunchpad,
    openFederatedProjectLaunchpad,
    openRegisteredFederatedProject,
    federatedTargetHasProject,
    findFederatedCounterpartDirectory,
    readSubthreadWorktreeBase,
    restoreFederatedLaunchpad,
    selectedFederatedLaunchpadTarget: activeFederatedLaunchpad?.target,
    planLaunchpadMachineRetarget,
    pickAndRegisterDirectory,
    addProjectDirectory,
    pickAndAttachDirectoryToSelectedThread,
    pickDirectoryForReference,
    attachDirectoryPathsToThread,
    pickDirectoryError,
    pickingDirectory,
    clearPickDirectoryError,
    resetDirectoryLaunchpad,
    removeDirectory,
    markDirectoriesSeen,
    archiveDirectories,
    selectDirectoryLaunchpad,
    selectPendingLaunchpad,
    selectedDirectory,
    selectedWorkspaceDirectories: selectedDetail.state?.detail?.workspaceDirectories,
    selectedItemKey: displaySelectionKey,
    selectedLaunchpad,
    selectedThread,
    selectedThreadConfigurationReady,
    selectedThreadDetailReady,
    composerConfigurationPreview,
    selectedWorkspaceHandoffPending,
    // An archived thread keeps its history; the archived card stands in for
    // its composer, so archival is not reported as an error.
    selectedThreadConfigurationError: selectedDetail.state?.error
      ?? (selectedDetail.state?.detail
        && selectedDetail.state.detail.identity !== "present"
        && selectedDetail.state.detail.identity !== "archived"
        ? `This thread is ${selectedDetail.state.detail.identity}.` : undefined),
    selectedThreadArchived: selectedDetail.state?.detail?.identity === "archived",
    refreshSelectedThreadConfiguration,
    selectedThreadKey,
    setThreadExecutionMode: updateThreadExecutionMode,
    setAcpSessionRuntimeOption: updateAcpSessionRuntimeOption,
    setThreadExecutionModeError,
    clearSetThreadExecutionModeError,
    cancelThreadExecutionModeQueue,
    setThreadModelSettings: updateThreadModelSettings,
    setThreadPrAutoDispatch: updateThreadPrAutoDispatch,
    cancelThreadPrAutoDispatch: cancelPendingThreadPrAutoDispatch,
    sendThreadPrAutoDispatchNow: sendPendingThreadPrAutoDispatchNow,
    setThreadModelSettingsError,
    clearSetThreadModelSettingsError,
    updatingThreadExecutionMode,
    updateDirectoryLaunchpad,
    setBrowseMode: updateBrowseMode,
    selectThread,
    markThreadsSeen,
    markThreadUnread,
    showThread,
    archiveThread,
    archiveThreads,
    restoreArchivedThreads,
    archiveWorktree,
    restoreWorktree,
    handoffThreadWorkspace,
    recreateThreadWorktree,
    moveThreadToMainCheckout,
    renameThread,
    setThreadReaction,
    setThreadLock,
    ...(setThreadCheckoutHibernationRequest ? { setThreadCheckoutHibernation } : {}),
    setThreadPin,
    setThreadAgent,
    reorderThreadPins,
    setThreadParent,
    unlinkThreads,
    updateSubthreadOrder,
    setSubthreadsCollapsed,
    setDirectoryPin,
    reorderDirectoryPins,
    setDirectoryThreadsCollapsed,
    setDirectorySettledCollapsed,
    setDirectorySnoozedCollapsed,
    setThreadSettled,
    setThreadSnooze,
    snoozeClockNow,
    settleDirectoryUnpinned,
    setProjectForgeAutomation,
    listProjectHeldWakeups,
    resolveProjectHeldWakeups,
    loadedRows: state.rows,
    contextWindows,
    pagedNavigation: boundedNavigation,
    pagesAwaitingRows,
    directoryIndexReady: acceptedPages.has("directory-index"),
    selectedLaunchpadConfigurationReady: Boolean(activeFederatedLaunchpad) || launchpadConfiguration.ready,
    selectedLaunchpadConfigurationError: activeFederatedLaunchpad ? undefined : launchpadConfiguration.error,
    refreshSelectedLaunchpadConfiguration,
    threads,
  };
}
