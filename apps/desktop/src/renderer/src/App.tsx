import { ARCHIVE_UNDO_SUPERSEDED_MESSAGE } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveActiveDictationProvider } from "../../shared/audio-transcription";
import { useThreadActionUndo } from "./lib/useThreadActionUndo";
import { useThreadPlacementActions } from "./lib/useThreadPlacementActions";
import { ownerTakesSettle } from "@pwragent/shared/contracts/thread-settle";
import { TodoDispatchProvider } from "./features/thread-todos/TodoDispatchProvider";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { type AddRemoteThreadPinResponse } from "@pwragent/shared/contracts/navigation";
import { FederationShutdownNotices } from "./features/notifications/FederationShutdownNotices";
import { AgentThreadRenameNotice } from "./features/notifications/AgentThreadRenameNotice";
import { CloudflareSignInNotice, CLOUDFLARE_SIGN_IN_NOTICE_ID } from "./features/notifications/CloudflareSignInNotice";
import { CloudflareTokenExpiryNotice, CLOUDFLARE_TOKEN_EXPIRY_NOTICE_ID } from "./features/notifications/CloudflareTokenExpiryNotice";
import { CodexAuthProfileLoginDialog } from "./features/settings/CodexAuthProfileSelect";
import { notifyDelegationsFocus } from "./components/personas/ThreadDelegations";
import { FactoryReturnBar } from "./features/settings/FactoryReturnBar";
import { SettingsSheet } from "./features/settings/SettingsSheet";
import { XrayMode } from "./features/navigation/XrayBadge";
import { ThreadRowDensityContext } from "./features/navigation/thread-row-density";
import { navigationIdentityFromThreadKey } from "./lib/navigation-query-state";
import { ensureWindowThreadMounted } from "./lib/ensure-window-thread-mounted";
import { runThreadTodoAndMountStarted } from "./features/thread-todos/thread-todo-started-mount";
import {
  useThreadTodoFullAccessGate,
  withSeenExecutionMode,
} from "./features/thread-todos/useThreadTodoFullAccessGate";
import { formatBackendLabel } from "./lib/backend-label";
import { classifyDirectory, directoryIncludesCheckout } from "@pwragent/shared/directory-navigation";
import { detectProviderResponseBlock } from "@pwragent/shared/provider-response-block";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "./lib/navigation-loaded-rows";
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type Dispatch,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  type NavigationThreadSummary,
  type PrSummary,
  SUBTHREAD_LAUNCHPAD_KEY_PREFIX,
} from "@pwragent/shared/contracts/navigation";
import { DEFAULT_THREAD_TODO_MERGE_METHOD } from "@pwragent/shared/contracts/thread-todos";
import {
  federatedThreadIdentityKey,
  isRemoteFederationTarget,
  type FederationInstanceId,
  type FederationTarget,
} from "@pwragent/shared/contracts/federation";
import {
  DEFAULT_BACKGROUND_PR_POLLING,
  DEFAULT_PR_AUTO_DISPATCH_ALLOWED,
  DEFAULT_WATCH_MERGE_BUILDS,
  DESKTOP_MARKDOWN_RENDERING_DEFAULTS,
  DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT,
  type DesktopBootInfo,
  type DesktopSettingsSnapshot,
  type PrAutoDispatchBudgetStatus,
  DESKTOP_APPEARANCE_FONTS_DEFAULT,
  DESKTOP_CONTEXT_MOON_STYLE_DEFAULT,
} from "@pwragent/shared/contracts/settings";
import { resolveNewThreadBackend } from "@pwragent/shared/backend-selection";
import {
  type AppServerBackendKind,
  type WorktreeSnapshotSummary,
  type ThreadToolAccounting,
  type ThreadToolInvocationAlert,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import {
  type ThreadToolIncidentNoticeState,
  type SetThreadToolIncidentNoticeRequest,
  resolveToolIncidentVisibility,
  toolOutputWarningChars,
} from "@pwragent/shared/contracts/tool-output-incidents";
import { type ThreadSpendAlert, type ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { type SubmitServerRequestRequest } from "@pwragent/shared/contracts/agent";
import { Sidebar } from "./features/navigation/Sidebar";
import { ProjectFolderActionsContext, useProjectMove } from "./features/navigation/useProjectMove";
import type { ProjectRevealRequest } from "./features/navigation/DirectoriesList";
import { isSubthreadLaunchpadDraft, pendingThreadTitleLine } from "./features/navigation/StartingThreadRow";
import { isPendingThreadStartSelectionKey } from "./features/navigation/pending-thread-starts";
import { SidebarResizeHandle } from "./features/navigation/SidebarResizeHandle";
import { useThreadJump } from "./features/navigation/useThreadJump";
import { useLensHotkeys } from "./features/navigation/useLensHotkeys";
import { revealSelectedSidebarThreadRow } from "./features/navigation/reveal-selected-thread-row";
import { AppTitleBar } from "./features/chrome/AppTitleBar";
import {
  buildFederationThreadTargets,
  listedFederationPeerTargets,
} from "./features/chrome/federation-thread-targets";
import { FederationDisplayLabelsProvider, federationLocalDisplayLabel } from "./lib/federation-display-label";
import { buildThreadHandoffTargets } from "./features/federation/thread-handoff-targets";
import { useRemoteProjects } from "./features/federation/useRemoteProjects";
import {
  SendThreadToMachineDialog,
  type FindThreadHandoffRepository,
  type LoadThreadHandoffTargetBackends,
  type SendThreadToMachineRequest,
  type SendThreadToMachineSource,
} from "./features/federation/SendThreadToMachineDialog";
import { EvacuationHost, EvacuationToast } from "./features/federation/EvacuationHost";
import type { ProjectIdentity } from "./lib/federation-project-match";
import {
  ThreadHandoffBandContext,
  LiveThreadHandoff,
  LiveThreadHandoffToastCard,
  type ThreadHandoffBandValue,
} from "./features/federation/ThreadHandoffProgress";
import type { ThreadHandoffChoice } from "./features/federation/thread-handoff-transfer";
import type { ThreadHandoffSummary } from "./features/federation/thread-handoff-store";
import { useThreadHandoffTransfers } from "./features/federation/useThreadHandoffTransfers";
import { flyBetween } from "./lib/fly-between";
import { ContinueAfterDialog } from "./features/thread-dependencies/ContinueAfterDialog";
import { ThreadMaintenanceDialog } from "./features/maintenance/ThreadMaintenanceDialog";
import { ArchiveSettledLauncherContext, ThreadMaintenanceLauncherContext } from "./features/maintenance/thread-maintenance-launcher";
import { ThreadMaintenanceMinimizedNotice } from "./features/maintenance/ThreadMaintenanceMinimizedNotice";
import { useThreadMaintenanceSession } from "./features/maintenance/thread-maintenance-session";
import { threadMaintenanceAccess, useThreadMaintenanceArchiveSettled } from "./features/maintenance/useArchiveSettledRun";
import {
  ThreadDependencyIndicatorsContext,
  useThreadDependencyIndicatorsValue,
} from "./features/thread-dependencies/useThreadDependencyIndicators";
import {
  buildWatchCiRequestText,
  ThreadPrWatchIndicatorsContext,
  useThreadPrWatchIndicators,
} from "./features/pr-watches/useThreadPrWatchIndicators";
import { useThreadPrWatchActions } from "./features/pr-watches/useThreadPrWatchActions";
import { ThreadForgeAutomationProvider } from "./features/forge-automation/thread-hands-off";
import {
  ThreadProvidersContext,
  useStableThreadProviders,
} from "./features/navigation/provider-chip-visibility";
import {
  ThreadProviderCatalogsContext,
  useThreadProviderCatalogs,
} from "./lib/thread-provider-label";
import type { FederationProjectDirectory } from "./features/chrome/useFederationProjectStates";
import type {
  LaunchpadMachineControl,
  MachineChipValue,
} from "./features/composer/LaunchpadMachineChip";
import { findPeerCounterpartDirectory } from "./lib/federation-project-match";
import type { HistoryNavControls } from "./features/chrome/HistoryNavButtons";
import { useFindHotkeys } from "./features/chrome/useFindHotkeys";
import { useHistoryNavHotkeys } from "./features/chrome/useHistoryNavHotkeys";
import { useLayoutChordHotkeys } from "./features/chrome/useLayoutChordHotkeys";
import { pluginsConnectionRoute } from "./features/settings/plugins-route";
import type { SettingsSection } from "./features/settings/SettingsScreen";
import { useFederationPairingDeepLink } from "./features/settings/guided-setup/useFederationPairingDeepLink";
import { useSettingsRouteRequests } from "./features/settings/useSettingsRouteRequests";
import type { JumpPaletteSettingsSource } from "./features/navigation/useJumpPaletteSettings";
import { encodeEnvironmentsRoute } from "./features/settings/environments-route";
import { encodeForgeRulesRoute } from "./features/settings/forge-rules-route";
import { checkForManagedCodexUpdates, refreshManagedCodexModelCatalog } from "./features/settings/managed-codex-actions";
import type { ConfirmSettingsLeave } from "./features/settings/UnsavedSettingsChanges";
import {
  useDesktopSettings,
  type DesktopSettingsState,
} from "./features/settings/useDesktopSettings";
import {
  useDesktopConfigBootstrap,
  type DesktopConfigBootstrapState,
} from "./features/settings/useDesktopConfigBootstrap";
import type { ThreadViewProps } from "./features/thread-detail/ThreadView";
import { ThreadTerminalPanels, useThreadTerminalHost } from "./features/thread-detail/ThreadTerminalPanels";
import { useThreadTerminalDockSetting } from "./features/thread-detail/useThreadTerminalDockSetting";
import { useOpenThreadContextReader } from "./features/thread-detail/useOpenThreadContextReader";
import {
  DEFAULT_CONTEXT_TAB,
  DEFAULT_ACTION_RUNS_DOCK,
  DEFAULT_EDITED_FILES_DOCK,
  DEFAULT_THREAD_PORTS_DOCK,
  isActionRunsDock,
  isContextTabId,
  isEditedFilesDock,
  isLaunchpadConnectionsDock,
  isThreadPortsDock,
  type ActionRunsDock,
  type ContextTabId,
  type EditedFilesDock,
  type LaunchpadConnectionsDock,
  type ThreadPortsDock,
} from "./features/thread-detail/context-panels/context-tab";
import type { ProviderStatusHostContext } from "./features/thread-detail/context-panels/ProviderStatusPanel";
import { ThreadPlaceholderHeader } from "./features/thread-detail/ThreadPlaceholderHeader";
import { handoffLaunchpadComposer } from "./features/composer/launchpad-composer-handoff";
import { hasComposerDraftContent } from "./features/composer/useComposerDraftStore";
import { usePendingComposerInsert } from "./features/composer/usePendingComposerInsert";
import { useRecoverableState, useRecoverableComposerDraftStore } from "./lib/RendererRecoveryState";
import { readBootstrapLayoutPreferences } from "./lib/layout-preferences";
import { useAppearance, type AppearanceController } from "./lib/useAppearance";
import {
  BACKEND_SUMMARIES_REFRESH_EVENT,
  useBackendSummaries,
} from "./lib/useBackendSummaries";
import { useSidebarOwnerBackends } from "./lib/useSidebarOwnerBackends";
import { useDesktopApi, type DesktopApi } from "./lib/desktop-api";
import { remoteApplicationInstanceIdFor, useDesktopApplications } from "./lib/useDesktopApplications";
import { useEventCallback } from "./lib/useEventCallback";
import { useMessagingBindingUnbind } from "./lib/useMessagingBindingUnbind";
import {
  isAllMachinesViewerWindow,
  readRendererFederationLabel,
  readRendererFederationTarget,
} from "./lib/federation-window";
import {
  AllMachinesSelector,
  AllMachinesViewContext,
  type AllMachinesViewContextValue,
} from "./features/federation/AllMachinesControls";
import { useAllMachinesNavigation } from "./features/federation/useAllMachinesNavigation";
import { buildAllMachinesDirectoryActions } from "./features/federation/all-machines-directory-actions";
import { useFederationPeerConnectivity } from "./lib/useFederationPeerConnectivity";
import { resolveRemotePeerOfflineState } from "./lib/federation-peer-offline";
import { useFederationHealth } from "./lib/useFederationHealth";
import { useFederationThreadEventSubscriptions } from "./lib/useFederationThreadEventSubscriptions";
import { useRecentRemoteThreads } from "./lib/useRecentRemoteThreads";
import { scopeDesktopApiToFederationTarget } from "./lib/federation-desktop-api";
import {
  federationTargetsEqual,
  threadOwnerPlatform,
  threadSummaryIdentityKey,
} from "./lib/federated-thread-events";
import { useRuntimeIdentity } from "./lib/runtime-identity";
import {
  useNavigationHistory,
  type NavigationHistoryLocation,
} from "./lib/useNavigationHistory";
import { TranscriptLinkProvider } from "./lib/transcript-links";
import { MarkdownRenderingOptionsProvider } from "./lib/markdown-rendering-options";
import {
  InteractiveSvgPreferencesProvider,
  type InteractiveSvgPreferences,
} from "./lib/interactive-svg-preferences";
import { TerminalPreferencesProvider } from "./lib/terminal-preferences";
import { ContextMoonPreferencesProvider } from "./lib/context-moon-preferences";
import { HtmlPreviewPreferencesProvider } from "./lib/html-preview-preferences";
import {
  useThreadNavigation,
  type ArchivedThreadRef,
  type SubthreadLaunchpadDraft,
} from "./lib/useThreadNavigation";
import { ArchiveGroupConfirmation, useArchiveGroupConfirmation } from "./features/navigation/ArchiveGroupConfirmation";
import { detachedRestoreNotice, detachedRestoreNotices } from "./features/workspace-recovery/detached-restore-notice";
import { usePwrAgentProfiles } from "./lib/usePwrAgentProfiles";
import { WorkflowNavigation, type WorkflowSetupTarget } from "./features/workflows/workflow-navigation";
import { PullRequestMergeProvider } from "./features/pr-status/pull-request-merge-context";
import { usePullRequestRefresh } from "./features/pr-status/usePullRequestRefresh";
import { useThreadGitWorkingStateRefresh } from "./features/navigation/useThreadGitWorkingStateRefresh";
import { useThreadSessionState } from "./lib/useThreadSessionState";
import { DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT } from "./lib/thread-history-limits";
import { setSidebarResizing } from "./lib/sidebar-resize-signal";
import { useIntegratedTerminals } from "./lib/useIntegratedTerminals";
import { useThreadSkills } from "./lib/useThreadSkills";
import { useQueuedTurnRelease } from "./lib/useQueuedTurnRelease";
import { useScheduledThreadActionProjection } from "./lib/useScheduledThreadActionProjection";
import { useIndependentQueueProjection } from "./lib/useIndependentQueueProjection";
import { useThreadQueuedMessageIndicators } from "./lib/useThreadQueuedMessageIndicators";
import { useThreadDraftIndicators, useUnassignedThreadDraftCount } from "./lib/useThreadDraftIndicators";
import {
  ThreadTodoCountsContext,
  useThreadTodos,
} from "./features/thread-todos/useThreadTodos";
import { useInboxFleet } from "./features/thread-todos/useInboxFleet";
import { useThreadTitlesAndProjects } from "./features/thread-todos/useThreadTitlesAndProjects";
import { useThreadTodoStaleness } from "./features/thread-todos/stale-todo-keep-active";
import { newestResolvedFirst } from "./features/thread-todos/busy-thread-todos";
import { StackRailContext } from "./features/stacks/stack-presentation";
import { StackNavigationContext } from "./features/stacks/StackBody";
import { createStackThreadFinder } from "./features/stacks/stack-pr-data";
import { readReviewTranscriptEntryId } from "./features/thread-todos/review-tracking";
import {
  resolveThreadTodoRevealTarget,
  ThreadTodoRevealContext,
  type ThreadTodoRevealRequest,
} from "./features/thread-todos/thread-todo-reveal";
import type {
  ThreadTodoProjectMenu,
  ThreadTodosView,
} from "./features/thread-todos/thread-todos-view";
import {
  OperatorWaitsContext,
} from "./features/operator-requests/useOperatorRequests";
import { useOffscreenQuestionAnswers } from "./features/operator-requests/useOffscreenQuestionAnswers";
import { useApprovalNotices } from "./features/operator-requests/approval-notices";
import type { OperatorWait } from "@pwragent/shared/operator-waits";
import { copyTextAsCodeBlock } from "./lib/copy-text";
import { resolveThreadWorkingStatePath } from "./lib/thread-working-state-path";
import { CodexConfigWarningBanner } from "./features/codex-config/CodexConfigWarningBanner";
import type { AppNoticeToastNotice } from "./features/notifications/AppNoticeToast";
import {
  CODEX_LAUNCH_NOTICE_ID,
  CodexLaunchNotice,
} from "./features/notifications/CodexLaunchNotice";
import { turnFailureAcknowledgements, turnFailureNoticeId, turnFailureScopeKey } from "./features/notifications/turn-failure-acknowledgements";
import { AppNoticeStack } from "./features/notifications/AppNoticeStack";
import { useOperatorQueue, useOperatorQueueNotices } from "./features/thread-dependencies/useContinueAfterRequests";
import { useJobMonitorWakeNotices } from "./features/notifications/useJobMonitorWakeNotices";
import { useAgentNotificationsSurface } from "./features/agent-notifications/useAgentNotificationsSurface";
import { useClaudeSignIn } from "./features/notifications/useClaudeSignIn";
import { useNoAgentLanding } from "./features/onboarding/useNoAgentLanding";
import { usePostOnboardingLaunchpad } from "./features/onboarding/usePostOnboardingLaunchpad";
import { buildModelVerificationNotice } from "./features/notifications/model-verification-notice";
import { QuitBlockerQueueToast } from "./features/notifications/QuitBlockerQueueToast";
import { isStreamNoticeEvent } from "./features/notifications/codex-stream-notice";
import { useCodexSystemErrorGate } from "./features/notifications/useCodexSystemErrorGate";
import {
  appNoticeReducer,
  syncAppNoticeFamily,
  INITIAL_APP_NOTICE_STATE,
} from "./features/notifications/app-notice-state";
import {
  resolveThreadActionErrorNotice,
  threadActionErrorNoticeId,
  type ThreadActionErrorEvent,
} from "./features/notifications/thread-action-error-notice";
import { useNavigationReadErrorNotices } from "./features/notifications/navigation-read-error-notice";
import {
  buildCodexMissingThreadsNotice,
  CODEX_MISSING_THREADS_CONFIRMATION_NOTICE_ID,
} from "./features/notifications/codex-missing-threads-notice";
import type { CodexMissingThreadsSignal } from "./features/notifications/codex-missing-threads-notice";
import { buildPrAutoDispatchBudgetNotice } from "./features/notifications/pr-auto-dispatch-budget-notice";
import { MessagingErrorNotices } from "./features/notifications/MessagingErrorNotices";
import { GROK_UPDATE_NOTICE_ID_PREFIXES } from "./features/notifications/GrokCliUpdateNotice";
import {
  CODEX_VERSION_NOTICE_ID_PREFIXES,
  CodexVersionNotice,
} from "./features/notifications/CodexVersionNotice";
import { ANTIGRAVITY_UPDATE_NOTICE_ID_PREFIXES } from "./features/notifications/AntigravityUpdateNotice";
import { AgentUpdateNotices } from "./features/notifications/AgentUpdateNotices";
import {
  CODEX_RESTART_NOTICE_ID_PREFIXES,
  CodexRestartNotice,
} from "./features/notifications/CodexRestartNotice";
import {
  RESTART_GATE_NOTICE_ID,
  RestartGateNotice,
} from "./features/notifications/RestartGateNotice";
import { buildGithubPrSamlEnforcementNotice } from "./features/notifications/github-pr-saml-notice";
import { buildBundledGitLfsNotice } from "./features/notifications/bundled-git-lfs-notice";
import { resolveProjectRevealNotice } from "./features/notifications/project-reveal-notice";
import {
  AUTO_ACCESS_UPGRADE_NOTICE_ID,
  buildAutoAccessUpgradeNotice,
} from "./features/notifications/auto-access-upgrade-notice";
import {
  AUTOMATIC_ARCHIVE_RETIRED_NOTICE_ID,
  buildAutomaticArchiveRetiredNotice,
} from "./features/notifications/automatic-archive-retired-notice";
import { buildGithubPrAuthenticationNotice } from "./features/notifications/github-pr-authentication-notice";
import {
  buildToolAccountingNotice,
} from "./features/notifications/tool-accounting-notice";
import { buildSpendAlertNotice } from "./features/notifications/spend-alert-notice";
import { scopeThreadCostNoticeId } from "./features/notifications/thread-cost-notice";
import {
  buildThreadIncidentSummary,
  threadIncidentNoticeId,
} from "./features/notifications/thread-incident-summary";
import {
  buildHeapSnapshotHandoffMessage,
  describeHeapSnapshotResult,
  HEAP_SNAPSHOT_SECRET_WARNING,
} from "../../shared/heap-snapshot";
import { useHotCpuProfileNotices } from "./features/notifications/useHotCpuProfileNotices";
import { useMainProcessErrorNotices } from "./features/notifications/main-process-error-notice";
import type { BundledGitLfsAdvisoryEvent } from "../../shared/bundled-git-lfs";
import {
  githubPrAccessTargetKey,
  type GithubPrAuthenticationFailureEvent,
  type GithubPrSamlEnforcementEvent,
} from "../../shared/github-pr-access";
import { buildLocalThreadDiagnosticsInfo } from "../../shared/local-diagnostics-info";
import { AppUpdateBanner } from "./features/update/AppUpdateBanner";
import { CodexUpdatePill } from "./features/update/CodexUpdatePill";
import { isNativeVoiceApi, useNativeVoiceNotices } from "./features/native-voice/NativeVoice";
import {
  DirectorVoiceButton,
  DirectorVoicePanel,
  operatorFocusFor,
  useOperatorFocusPublisher,
} from "./features/native-voice/DirectorVoice";
import { useMainWindowDirectorVoice } from "./features/native-voice/useMainWindowDirectorVoice";
import { ScriptWorkbenchHost } from "./features/scripts/ScriptWorkbenchHost";
import { useAutomationSchedulingStatus } from "./features/automations/useAutomationSchedulingStatus";
import {
  ThreadSearchPanel,
  useThreadSearchPanelState,
} from "./features/thread-search/ThreadSearchPanel";
import { resolvePreferredEditor } from "./lib/preferred-application";
import { planSearchResultOpen } from "./features/thread-search/search-result-open";

const SETTINGS_SECTIONS = new Set<SettingsSection>([
  "general",
  "keyboard",
  "updates",
  "applications",
  "plugins",
  "git",
  "profiles",
  "worktrees",
  "messaging",
  "models",
  "pricing",
  "experimental",
  "about",
]);

/** Which full-window surface the shell shows. */
type MainView = "thread" | "settings" | "search";

/** The views drawn in `.app-shell__settings-layer`, over the whole shell. */
function isLayerView(view: MainView): boolean {
  return view === "settings";
}

/**
 * Hand focus back to the layer's opener once the layer has gone. Only when
 * focus fell to <body> with it: a close that moved focus on purpose (a thread
 * taking the composer) keeps it.
 */
function restoreFocusIfDropped(
  target: HTMLElement | null,
  layer: HTMLElement | null,
): void {
  const active = document.activeElement;
  const dropped =
    active === null
    || active === document.body
    || (layer?.contains(active) ?? false);
  if (!dropped || !target || !target.isConnected || target.closest("[inert]")) {
    return;
  }
  target.focus({ preventScroll: true });
}

const LazySettingsScreen = lazy(async () => ({
  default: (await import("./features/settings/SettingsScreen")).SettingsScreen,
}));

const LazyGetStarted = lazy(async () => ({
  default: (await import("./features/onboarding/GetStarted")).GetStarted,
}));

export function resolveNormalAppEnabled(params: {
  bootstrapCompleted?: boolean;
  bootstrapFailed: boolean;
  bootstrapLoaded: boolean;
  hasBootstrapReader: boolean;
  hasSettingsReader: boolean;
  settingsCompleted?: boolean;
  settingsLoaded: boolean;
}): boolean {
  if (!params.hasSettingsReader) return true;
  // The bootstrap projection only accelerates first paint. Once the live
  // settings snapshot arrives, it is authoritative for wizard completion and
  // must be able to release (or restore) the navigation gate in this process.
  if (params.settingsLoaded) {
    return params.settingsCompleted !== false;
  }
  if (params.hasBootstrapReader && !params.bootstrapFailed) {
    return params.bootstrapLoaded && params.bootstrapCompleted !== false;
  }
  return false;
}

/** Changes when the launched Codex does, so the update pill reads its offer again. */
function codexUpdateIdentity(snapshot: DesktopSettingsSnapshot | undefined): string | undefined {
  const discovery = snapshot?.models?.codex?.discovery;
  if (!discovery?.selectedCommand) return undefined;
  const version = discovery.candidates.find((candidate) => candidate.selected)?.version ?? "";
  return `${discovery.selectedCommand}\0${version}`;
}

export function App() {
  const desktopApi = useDesktopApi();
  const settings = useDesktopSettings(desktopApi);
  const bootstrapConfig = useDesktopConfigBootstrap(desktopApi);
  // Owns live theme + density state. Source of truth is per-profile
  // config.toml; the snapshot pulls it in over IPC, the hook adopts it
  // when available, and setters write back via writeSettingsConfig.
  // The pre-React bootstrap script in index.html already set the initial
  // data-* attributes from the preload-bridged value (same TOML, sync
  // read at window-creation), so first-paint matches and this hook just
  // keeps the React state aligned + handles system-theme flips. Lifted
  // to the App root so a single controller instance is shared across the
  // shell and the Settings → General → Appearance section.
  const appearanceController = useAppearance({
    snapshotPreference: settings.snapshot?.general.appearance
      ? {
        theme: settings.snapshot.general.appearance.theme.value,
        darkTheme: settings.snapshot.general.appearance.darkTheme.value,
        lightTheme: settings.snapshot.general.appearance.lightTheme.value,
        density: settings.snapshot.general.appearance.density.value,
        sidebarTextSize:
          settings.snapshot.general.appearance.sidebarTextSize.value,
        transcriptTextSize:
          settings.snapshot.general.appearance.transcriptTextSize.value,
        calmMotion: settings.snapshot.general.appearance.calmMotion.value,
        fonts:
          settings.snapshot.general.appearance.fonts?.value
          ?? DESKTOP_APPEARANCE_FONTS_DEFAULT,
      }
      : undefined,
    writeConfig: settings.writeConfig,
  });

  if (
    desktopApi?.readSettings
    && !settings.snapshot
    && settings.error
    && !bootstrapConfig.snapshot
  ) {
    return (
      <>
        <AppTitleBar />
        <div className="app-shell app-shell--fatal-settings">
          <main className="app-main">
            <Suspense fallback={null}>
              <LazySettingsScreen
                appearanceController={appearanceController}
                desktopApi={desktopApi}
                settings={settings}
              />
            </Suspense>
          </main>
        </div>
      </>
    );
  }

  return (
    <ThreadRowDensityContext.Provider value={appearanceController.appearance.density}>
      <DesktopAppShell
        appearanceController={appearanceController}
        bootstrapConfig={bootstrapConfig}
        desktopApi={desktopApi}
        settings={settings}
      />
    </ThreadRowDensityContext.Provider>
  );
}

function useDesktopClaudeSignIn(
  desktopApi: DesktopApi | undefined,
  openSettingsSection: (section: SettingsSection, providerFocus?: string) => void,
  suppressToast: boolean,
) {
  const openClaudeSettings = useCallback(() => {
    openSettingsSection("models", "claude");
  }, [openSettingsSection]);
  const federated = Boolean(readRendererFederationTarget());
  return useClaudeSignIn(
    federated ? undefined : desktopApi?.signInClaude,
    openClaudeSettings,
    {
      cancelSignIn: federated ? undefined : desktopApi?.cancelClaudeSignIn,
      suppressToast,
    },
  );
}

function resolveAllMachinesSelectedDirectoryKeys(
  isAllMachinesWindow: boolean,
  selected: NavigationThreadSummary | undefined,
  directories: ReturnType<typeof useAllMachinesNavigation>["directories"],
  consolidatedGroups: ReturnType<typeof useAllMachinesNavigation>["consolidatedGroups"],
  localInstanceId: string | undefined,
): string[] | undefined {
  if (!isAllMachinesWindow) return undefined;
  if (!selected) return [];
  const selectedKey = threadSummaryIdentityKey(selected);
  const matched = new Set<string>();
  for (const dir of directories) {
    if (dir.threadKeys.includes(selectedKey)) {
      matched.add(dir.key);
    }
  }
  if (matched.size === 0) {
    const target = selected.federation?.ref.target;
    const ownerId = target && isRemoteFederationTarget(target)
      ? target.instanceId
      : (localInstanceId ?? "local");
    const linkedPaths = new Set(
      selected.linkedDirectories.flatMap((d) =>
        [d.path, d.worktreePath].filter((value): value is string => Boolean(value)),
      ),
    );
    for (const group of consolidatedGroups) {
      for (const member of group.members) {
        if (member.instanceId !== ownerId) continue;
        if (
          (member.path && linkedPaths.has(member.path))
          || member.checkoutPaths?.some((p) => linkedPaths.has(p))
          || (selected.projectKey && member.directoryKey === selected.projectKey)
          || (selected.linkedDirectories.length === 0 && group.kind === "unlinked")
        ) {
          matched.add(group.groupKey);
          break;
        }
      }
    }
  }
  return [...matched];
}

function buildAllMachinesThreadViewExtras(
  isAllMachinesWindow: boolean,
  thread: NavigationThreadSummary | undefined,
  localMachine: { shortLabel?: string; label: string },
  allMachinesNav: ReturnType<typeof useAllMachinesNavigation>,
  desktopApi: DesktopApi | undefined,
) {
  if (!isAllMachinesWindow || !thread) {
    return {
      replyMachineLabel: undefined,
      openInOwnerWindow: undefined,
      staleOwnerNotice: undefined,
    };
  }
  const target = thread.federation?.ref.target;
  if (!target || !isRemoteFederationTarget(target)) {
    return {
      replyMachineLabel: localMachine.shortLabel ?? localMachine.label,
      openInOwnerWindow: undefined,
      staleOwnerNotice: undefined,
    };
  }
  const machine = allMachinesNav.machinesById.get(target.instanceId);
  const label = machine?.shortLabel
    ?? machine?.label
    ?? thread.federation?.instanceLabel
    ?? target.instanceId;
  return {
    replyMachineLabel: label,
    openInOwnerWindow: {
      label,
      onOpen: () => {
        void desktopApi?.openFederationWindow?.({
          target,
          initialThread: { target, backend: thread.source, threadId: thread.id },
        });
      },
    },
    staleOwnerNotice: allMachinesNav.staleMachineIds.has(target.instanceId)
      ? { machineLabel: label, staleSinceMs: machine?.staleSinceMs }
      : undefined,
  };
}

function buildAllMachinesSidebarExtras(
  isAllMachinesWindow: boolean,
  allMachinesNav: ReturnType<typeof useAllMachinesNavigation>,
  navigation: ReturnType<typeof useThreadNavigation>,
  allMachinesSelectedDirectoryKeys: string[] | undefined,
) {
  if (!isAllMachinesWindow) {
    return {
      allMachines: false,
      allMachinesHeader: undefined,
      allMachinesOwnerCounts: undefined,
      allMachinesAttentionReactionFacets: undefined,
      allMachinesLensReactionFacets: undefined,
      allMachinesFilterMatches: undefined,
      allMachinesPartialCounts: undefined,
      allMachinesFilterCardNote: undefined,
      machineFilter: undefined,
      onMachineFilterChange: undefined,
      allMachinesList: undefined,
      threadLensesEmpty: navigation.threadLensesEmpty,
      pagedNavigation: navigation.pagedNavigation,
      pagesAwaitingRows: navigation.pagesAwaitingRows,
      directoryIndexReady: navigation.directoryIndexReady,
      selectedThreadDirectoryKeys: navigation.pagedNavigation.selectedDirectoryKeys,
      directories: navigation.directories,
      inboxThreads: navigation.inboxThreads,
      recentThreads: navigation.recentThreads,
    };
  }
  return {
    allMachines: true,
    allMachinesHeader: (
      <AllMachinesSelector
        machines={allMachinesNav.machines}
        filter={allMachinesNav.machineFilter}
        onChange={allMachinesNav.setMachineFilter}
      />
    ),
    allMachinesOwnerCounts: allMachinesNav.ownerCounts,
    allMachinesAttentionReactionFacets: allMachinesNav.attentionReactionFacets,
    allMachinesLensReactionFacets: allMachinesNav.lensReactionFacets,
    allMachinesFilterMatches: allMachinesNav.filterMatches,
    allMachinesThreadParents: allMachinesNav.threadParents,
    allMachinesPartialCounts: allMachinesNav.hasPartialCounts,
    allMachinesFilterCardNote: allMachinesNav.filterCardNote,
    machineFilter: allMachinesNav.machineFilter,
    onMachineFilterChange: allMachinesNav.setMachineFilter,
    allMachinesList: allMachinesNav.machines,
    threadLensesEmpty: allMachinesNav.threads.length === 0 && allMachinesNav.directories.length === 0,
    pagedNavigation: undefined,
    pagesAwaitingRows: undefined,
    directoryIndexReady: allMachinesNav.ownerCounts !== undefined,
    selectedThreadDirectoryKeys: allMachinesSelectedDirectoryKeys,
    directories: allMachinesNav.directories,
    inboxThreads: allMachinesNav.threads,
    recentThreads: allMachinesNav.threads,
  };
}

function buildSearchMachineOptions(
  isAllMachinesWindow: boolean,
  allMachinesNav: ReturnType<typeof useAllMachinesNavigation>,
  health: ReturnType<typeof useFederationHealth>["health"],
) {
  if (isAllMachinesWindow) {
    return allMachinesNav.machines.filter((m) => m.status !== "offline");
  }
  if (!health?.peers?.length) return undefined;
  return [
    {
      instanceId: health.instanceId ?? "local",
      label: health.localLabel || "This Mac",
      shortLabel: health.localShortLabel ?? health.localLabel ?? "This Mac",
      isLocal: true,
    },
    ...health.peers
      .filter((peer) => peer.status === "connected")
      .map((peer) => ({
        instanceId: peer.id,
        label: peer.label,
        shortLabel: peer.shortLabel ?? peer.label,
      })),
  ];
}

function useAllMachinesShell(params: {
  enabled: boolean;
  desktopApi: DesktopApi | undefined;
  health: ReturnType<typeof useFederationHealth>["health"];
  composerDraftStore: ReturnType<typeof useRecoverableComposerDraftStore>;
  navigation: ReturnType<typeof useThreadNavigation>;
  attentionPromoteOnTurnEnd: boolean;
}) {
  const isAllMachinesWindow = useMemo(() => isAllMachinesViewerWindow(), []);
  const expandedGroupKeys = useMemo(() => {
    if (!isAllMachinesWindow) return undefined;
    const keys: string[] = [];
    for (const [key, open] of Object.entries(params.navigation.directoryDisclosure.expandedByKey)) {
      if (open) keys.push(key);
    }
    return keys.sort();
  }, [isAllMachinesWindow, params.navigation.directoryDisclosure.expandedByKey]);
  const allMachinesNav = useAllMachinesNavigation({
    enabled: params.enabled && isAllMachinesWindow,
    desktopApi: params.desktopApi,
    health: params.health,
    composerDraftStore: params.composerDraftStore,
    browseMode: params.navigation.browseMode,
    directoryFilter: params.navigation.directoryFilter,
    attentionScope: params.navigation.attentionScope,
    reactionFilter: params.navigation.reactionFilter,
    expandedGroupKeys,
    attentionPromoteOnTurnEnd: params.attentionPromoteOnTurnEnd,
  });
  const selectedDirectoryKeys = useMemo(
    () => resolveAllMachinesSelectedDirectoryKeys(
      isAllMachinesWindow,
      params.navigation.selectedThread,
      allMachinesNav.directories,
      allMachinesNav.consolidatedGroups,
      params.health?.instanceId,
    ),
    [
      isAllMachinesWindow,
      params.navigation.selectedThread,
      allMachinesNav.directories,
      allMachinesNav.consolidatedGroups,
      params.health?.instanceId,
    ],
  );
  const sidebarExtras = buildAllMachinesSidebarExtras(
    isAllMachinesWindow,
    allMachinesNav,
    params.navigation,
    selectedDirectoryKeys,
  );
  const directoryActions = useMemo(
    () => buildAllMachinesDirectoryActions({
      isAllMachinesWindow,
      consolidatedGroups: allMachinesNav.consolidatedGroups,
      navigation: params.navigation,
      refreshLocal: allMachinesNav.refreshLocalNow,
    }),
    [
      isAllMachinesWindow,
      allMachinesNav.consolidatedGroups,
      params.navigation,
      allMachinesNav.refreshLocalNow,
    ],
  );
  const searchExtras = {
    allMachines: isAllMachinesWindow,
    machineOptions: buildSearchMachineOptions(isAllMachinesWindow, allMachinesNav, params.health),
    stateCounts: isAllMachinesWindow ? allMachinesNav.ownerCounts?.threadStates : undefined,
    gitCounts: isAllMachinesWindow ? allMachinesNav.ownerCounts?.threadGitStates : undefined,
  };
  return {
    isAllMachinesWindow,
    allMachinesNav,
    windowThreads: isAllMachinesWindow ? allMachinesNav.threads : params.navigation.threads,
    sidebarExtras,
    directoryActions,
    searchExtras,
  };
}

function buildLaunchpadMachineControl(params: {
  selectedLaunchpad: ReturnType<typeof useThreadNavigation>["selectedLaunchpad"];
  selectedDirectory: ReturnType<typeof useThreadNavigation>["selectedDirectory"];
  directories: ReturnType<typeof useThreadNavigation>["directories"];
  newThreadFederationTargets: ReturnType<typeof useAppFederationProjects>["newThreadFederationTargets"];
  federationMachines: ReturnType<typeof useAppFederationProjects>["federationMachines"];
  localMachine: ReturnType<typeof useShellHostMachines>["localMachine"];
  checkFederationTargetProject: LaunchpadMachineControl["checkProject"];
  planLaunchpadMachineRetarget: ReturnType<typeof useThreadNavigation>["planLaunchpadMachineRetarget"];
}): LaunchpadMachineControl | undefined {
  const windowTarget = readRendererFederationTarget();
  const { selectedLaunchpad } = params;
  if (!selectedLaunchpad || (!windowTarget && params.newThreadFederationTargets.length === 0)) {
    return undefined;
  }
  const windowOwner = windowTarget
    ? params.federationMachines.find((candidate) => candidate.instanceId === windowTarget.instanceId)
    : undefined;
  const launchpadTarget = selectedLaunchpad.federationTarget;
  const currentInstanceId =
    launchpadTarget && isRemoteFederationTarget(launchpadTarget)
      && launchpadTarget.instanceId !== windowTarget?.instanceId
      ? launchpadTarget.instanceId
      : undefined;
  const projectRow = params.selectedDirectory;
  const project: FederationProjectDirectory = projectRow
    ? {
        kind: projectRow.kind,
        label: projectRow.label,
        ...(projectRow.path !== undefined ? { path: projectRow.path } : {}),
        ...(projectRow.repositoryKey !== undefined ? { repositoryKey: projectRow.repositoryKey } : {}),
        ...(projectRow.repositoryKeys !== undefined ? { repositoryKeys: projectRow.repositoryKeys } : {}),
      }
    : {
        kind: selectedLaunchpad.directoryKind,
        label: selectedLaunchpad.directoryLabel,
        ...(selectedLaunchpad.directoryPath !== undefined ? { path: selectedLaunchpad.directoryPath } : {}),
      };
  const movable = !selectedLaunchpad.directoryKey.startsWith(SUBTHREAD_LAUNCHPAD_KEY_PREFIX);
  return {
    ...(currentInstanceId ? { currentInstanceId } : {}),
    local: windowTarget
      ? {
          label: windowOwner?.label ?? readRendererFederationLabel() ?? windowTarget.instanceId,
          ...(windowOwner?.shortLabel ? { shortLabel: windowOwner.shortLabel } : {}),
          instanceId: windowTarget.instanceId,
          remote: true,
          ...(windowOwner ? { availability: windowOwner.availability } : {}),
          ...(windowOwner?.celestialIcon ? { celestialIcon: windowOwner.celestialIcon } : {}),
        }
      : params.localMachine,
    targets: params.newThreadFederationTargets,
    project,
    localHasProject:
      project.kind === "workspace"
      || Boolean(findPeerCounterpartDirectory(project, params.directories)),
    checkProject: params.checkFederationTargetProject,
    ...(movable
      ? {
          planRetarget: (instanceId: string | undefined) =>
            params.planLaunchpadMachineRetarget(
              project,
              instanceId,
              params.newThreadFederationTargets.find((candidate) => candidate.instanceId === instanceId)?.label,
            ),
        }
      : {}),
  };
}

function useDesktopComposerDirectoryHandlers(navigation: ReturnType<typeof useThreadNavigation>) {
  const handleSelectDirectoryFromPicker = useEventCallback((directory: NavigationDirectorySummary) => {
    const federationTarget = navigation.selectedLaunchpad?.federationTarget;
    if (federationTarget && isRemoteFederationTarget(federationTarget)) {
      void navigation.openFederatedDirectoryLaunchpad(federationTarget, directory);
      return;
    }
    void navigation.openDirectoryLaunchpad(directory);
  });
  const handleSelectNoDirectoryFromPicker = useEventCallback(() => {
    const federationTarget = navigation.selectedLaunchpad?.federationTarget;
    if (federationTarget && isRemoteFederationTarget(federationTarget)) {
      void navigation.openFederatedWorkspaceLaunchpad(federationTarget);
      return;
    }
    void navigation.openWorkspaceLaunchpad();
  });
  const handlePickAndRegisterDirectory = useEventCallback(() => {
    void navigation.pickAndRegisterDirectory();
  });
  const handlePickAndAttachDirectoryToThread = useEventCallback(() => {
    void navigation.pickAndAttachDirectoryToSelectedThread();
  });
  const handlePickDirectoryForReference = useEventCallback(() => navigation.pickDirectoryForReference());
  return {
    handleSelectDirectoryFromPicker,
    handleSelectNoDirectoryFromPicker,
    handlePickAndRegisterDirectory,
    handlePickAndAttachDirectoryToThread,
    handlePickDirectoryForReference,
  };
}

function useAllMachinesViewContext(
  isAllMachinesWindow: boolean,
  machinesById: ReturnType<typeof useAllMachinesNavigation>["machinesById"],
  localMachine: ReturnType<typeof useShellHostMachines>["localMachine"],
): AllMachinesViewContextValue | undefined {
  return useMemo<AllMachinesViewContextValue | undefined>(
    () => (isAllMachinesWindow
      ? {
          machinesById,
          localMachine: {
            instanceId: localMachine.instanceId,
            icon: localMachine.celestialIcon,
            label: localMachine.shortLabel ?? localMachine.label,
          },
        }
      : undefined),
    [
      isAllMachinesWindow,
      machinesById,
      localMachine.instanceId,
      localMachine.celestialIcon,
      localMachine.shortLabel,
      localMachine.label,
    ],
  );
}

function useDesktopComposerFocus(params: {
  mainView: MainView;
  selectedItemKey: string | undefined;
}) {
  const { mainView, selectedItemKey } = params;
  const [composerFocusRequest, setComposerFocusRequest] =
    useState<ThreadViewProps["composerFocusRequest"]>();
  const composerFocusRequestIdRef = useRef(0);
  const handleComposerFocusRequestHandled = useEventCallback((id: number) => {
    setComposerFocusRequest((current) => current?.id === id ? undefined : current);
  });
  const requestComposerFocus = (threadKey: string, origin: HTMLElement, trigger?: "sidebar-escape"): void => {
    setComposerFocusRequest({
      threadKey,
      id: ++composerFocusRequestIdRef.current,
      origin,
      trigger,
    });
  };
  const handleSidebarComposerFocus = useEventCallback((origin: HTMLElement) => {
    if (mainView === "thread" && selectedItemKey) {
      requestComposerFocus(selectedItemKey, origin, "sidebar-escape");
    }
  });
  const mainRef = useRef<HTMLElement>(null);
  const parkJumpFocus = (): void => {
    mainRef.current?.focus({ preventScroll: true });
  };
  const handleReceiptComposerFocus = useEventCallback(() => {
    const origin = mainRef.current;
    if (mainView !== "thread" || !selectedItemKey || !origin) return;
    parkJumpFocus();
    requestComposerFocus(selectedItemKey, origin);
  });
  const requestJumpComposerFocus = (thread: NavigationThreadSummary): void => {
    const origin = mainRef.current;
    if (!origin || document.activeElement !== origin) return;
    requestComposerFocus(threadSummaryIdentityKey(thread), origin);
  };
  useEffect(() => {
    if (!composerFocusRequest) {
      return;
    }
    const request = composerFocusRequest;
    if (mainView !== "thread" || selectedItemKey !== request.threadKey
      || document.activeElement !== request.origin) {
      handleComposerFocusRequestHandled(request.id);
      return;
    }
    const handleFocusIn = (event: FocusEvent): void => {
      if (event.target !== request.origin) {
        handleComposerFocusRequestHandled(request.id);
      }
    };
    document.addEventListener("focusin", handleFocusIn, true);
    return () => document.removeEventListener("focusin", handleFocusIn, true);
  }, [composerFocusRequest, mainView, selectedItemKey, handleComposerFocusRequestHandled]);
  return {
    mainRef,
    composerFocusRequest,
    setComposerFocusRequest,
    requestComposerFocus,
    handleComposerFocusRequestHandled,
    handleSidebarComposerFocus,
    handleReceiptComposerFocus,
    parkJumpFocus,
    requestJumpComposerFocus,
  };
}

function buildDesktopMastheadActions(params: {
  voiceControl: ReactNode;
  notificationsControl: ReactNode;
  desktopApi: DesktopApi | undefined;
  navigation: ReturnType<typeof useThreadNavigation>;
  mainView: MainView;
  automationsSchedulingStatus: ReturnType<typeof useAutomationSchedulingStatus>;
  newThreadFederationTargets: ReturnType<typeof useAppFederationProjects>["listedNewThreadFederationTargets"];
  remoteProjectActions: ReturnType<typeof useRemoteProjects>[0];
  addProjectDirectory: () => Promise<void>;
  setMainView: (view: MainView) => void;
  openSettingsSection: (section: SettingsSection | undefined) => void;
  toggleGlobalThreadSearch: () => void;
  createThreadOnFederationTarget: (instanceId: string, directory?: FederationProjectDirectory) => Promise<void>;
}) {
  return {
    voiceControl: params.voiceControl,
    notificationsControl: params.notificationsControl,
    addingProjectDirectory: params.navigation.pickingDirectory,
    automationsActive: false,
    automationsSchedulingStatus: params.automationsSchedulingStatus,
    settingsActive: params.mainView === "settings",
    threadSearchActive: params.mainView === "search",
    creatingThread: Boolean(params.navigation.creatingThread),
    newThreadDirectoryLabel: params.navigation.newThreadDirectoryLabel,
    newThreadFederationTargets: params.newThreadFederationTargets,
    remoteProjectActions: params.remoteProjectActions,
    onAddProjectDirectory: readRendererFederationTarget()
      ? undefined
      : params.addProjectDirectory,
    onOpenAutomations: () => {
      void params.desktopApi?.openAutomationsWindow?.();
    },
    onOpenSettings: () => {
      params.openSettingsSection(undefined);
    },
    onToggleThreadSearch: () => {
      params.toggleGlobalThreadSearch();
    },
    onCreateThread: async () => {
      params.setMainView("thread");
      await params.navigation.createThread();
    },
    onCreateThreadWithoutDirectory: async () => {
      params.setMainView("thread");
      await params.navigation.createThread(undefined, undefined, { forceWorkspace: true });
    },
    onCreateThreadOnFederationTarget: params.createThreadOnFederationTarget,
  };
}

function DesktopAppShell(props: {
  appearanceController: AppearanceController;
  bootstrapConfig: DesktopConfigBootstrapState;
  desktopApi?: DesktopApi;
  settings: DesktopSettingsState;
}) {
  const {
    sidebarWidth,
    sidebarWidthRef,
    appShellRef,
    sidebarMinWidth,
    sidebarMaxWidth,
    sidebarHidden,
    contextRailPinned,
    projectIndexHidden,
    projectIndexWidth,
    activeContextTab,
    editedFilesDock,
    actionRunsDock,
    threadPortsDock,
    launchpadConnectionsDock,
    launchpadConnectionsDockExplicit,
    threadJump,
    closeThreadJump,
    toggleSidebar,
    toggleContextRail,
    setSidebarHiddenPersisted,
    setContextRailPinnedPersisted,
    setProjectIndexHiddenPersisted,
    setProjectIndexWidthPersisted,
    setActiveContextTabPersisted,
    setEditedFilesDockPersisted,
    setActionRunsDockPersisted,
    setThreadPortsDockPersisted,
    setLaunchpadConnectionsDockPersisted,
    resizeSidebar,
    startSidebarResize,
  } = useShellLayout(props.settings, {
    onSidebarOpened: () => windowBackendSummaries.requestAntigravityQuota(),
    onProvidersOpened: () => {
      if (mainView === "thread") backendSummaries.requestAntigravityQuota();
    },
  });
  const [revealSelectedThreadRequest, setRevealSelectedThreadRequest] =
    useState(0);
  // The open thread whose title strip holds a rename field.
  const [titleRenameKey, setTitleRenameKey] = useState<string>();
  const [projectRevealRequest, setProjectRevealRequest] =
    useState<ProjectRevealRequest>();
  const {
    mainView, layerRef, layerView, setMainView, registerSettingsLeaveGuard, openWorkflows,
    settingsInitialSection, settingsInitialSubsection, profileCreateRequested, setProfileCreateRequested, clearProfileCreateRequest, openSettingsSection,
    settingsOpenRequest, openSettingsTarget, openSettingsSearch, settingsResumeMemory,
  } = useMainView(props.desktopApi);
  const settingsSnapshot = props.settings.snapshot;
  const jumpPaletteSettings = useMemo((): JumpPaletteSettingsSource => ({
    snapshot: settingsSnapshot,
    onOpen: openSettingsTarget,
    onSearch: openSettingsSearch,
  }), [openSettingsSearch, openSettingsTarget, settingsSnapshot]);
  // In-thread find bar (⌘F). `manualFindOpen` is the ⌘F toggle; `findRequest`
  // is a deep-link from a search result (seeded query + its target thread).
  // The bar is open when either applies (see `threadFindOpen` below).
  const [manualFindOpen, setManualFindOpen] = useState(false);
  const [findRequest, setFindRequest] = useState<{
    query: string;
    threadKey: string;
    turnId?: string;
  }>();
  const [messageLinkRequest, setMessageLinkRequest] = useState<{
    messageId?: string;
    turnId?: string;
    nonce: number;
    threadKey: string;
  }>();
  const messageLinkNonceRef = useRef(0);
  // Bumped on every ⌘F: an already-open find bar takes focus back, and
  // Settings, while open, focuses its search.
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [threadViewReady, setThreadViewReady] = useState(false);
  // Onboarding wizard overlay state. Three paths into it:
  //  (1) auto-launch on first snapshot if `onboarding.completed` is
  //      false for the active profile;
  //  (2) explicit replay via Help → Replay Onboarding (main process
  //      menu push → renderer subscribes below);
  //  (3) the "Run setup" action on the no-backend startup notice.
  // A completed profile that lands with no provider never gets an
  // unrequested wizard: it has already answered every question the wizard
  // asks. Its main pane shows the agent setup instead (`noAgentLanding`), so
  // the window always carries the next step. The auto-launch leans on
  // `autoOpenSeen` so we don't re-open after the user dismisses without
  // persisting (snapshot refresh case).
  const [onboardingOpen, setOnboardingOpen] = useState<
    "auto" | "replay" | null
  >(null);
  const [autoOpenSeen, setAutoOpenSeen] = useState(false);
  // Boot info is fetched once on mount and is stable across the
  // renderer's lifetime (the main process recorded it before this
  // window opened — see `recordBootDecision` in app-state.ts). The
  // wizard uses this to pick its entry mode: `missing-named-profile`
  // triggers the slim "set up `foo`?" confirmation step; everything
  // else uses the standard first-run / replay flow.
  const [bootInfo, setBootInfo] = useState<DesktopBootInfo | null>(null);
  // Durable notices are retained in arrival order and shown one at a time.
  // This is intentionally a queue rather than one slot per producer: backend
  // failures can arrive while another safety notice is already visible, and
  // every failure must remain individually reviewable and dismissible.
  const [appNotices, dispatchAppNotice] = useReducer(
    appNoticeReducer,
    INITIAL_APP_NOTICE_STATE,
  );
  const {
    codexLoginProfile,
    setCodexLoginProfile,
    showAppNotice,
    dismissAppNotice,
    openCodexLogin,
    openCodexReauthentication,
    handleThreadActionError,
  } = useAppNoticeProducers(props, dispatchAppNotice);
  const [githubPrSamlEvents, setGithubPrSamlEvents] =
    useState<GithubPrSamlEnforcementEvent[]>([]);
  const [githubPrAuthenticationFailure, setGithubPrAuthenticationFailure] =
    useState<GithubPrAuthenticationFailureEvent>();
  const [bundledGitLfsAdvisory, setBundledGitLfsAdvisory] =
    useState<BundledGitLfsAdvisoryEvent>();
  // Latest navigation identity, mirrored into refs so the backend-error toast
  // subscription can resolve a thread's title and configured project label
  // without re-subscribing on every navigation change. Kept fresh by an
  // effect below, once `navigation` is defined.
  const backendErrorThreadsRef = useRef<NavigationThreadSummary[]>([]);
  const backendErrorDirectoriesRef = useRef<NavigationDirectorySummary[]>([]);
  /* Per-thread incident disposition, keyed by notice id. Mirrors what the
     overlay persists so a reply to a live notification does not need to wait
     on a round trip to know whether the operator already silenced this. */
  const toolIncidentStateRef = useRef(new Map<
    string,
    ThreadToolIncidentNoticeState
  >());
  /* Usage rows for the loaded thread only — the renderer's pricing ledger is
     session-scoped. A background thread's card therefore reports replayed
     tokens and no money until the accounting notification carries a spend
     figure of its own. */
  const threadUsageLinesRef = useRef(new Map<
    string,
    readonly ThreadUsageLineRecord[]
  >());
  const showIncidentCostRef = useRef(false);
  const largeOutputThresholdCharsRef = useRef(toolOutputWarningChars(
    props.settings.snapshot?.general.toolOutputAlerts
      ?.repeatedLargeOutputMinimumPercent.value
      ?? DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT
        .repeatedLargeOutputMinimumPercent,
  ));
  const [ThreadViewComponent, setThreadViewComponent] =
    useState<ComponentType<ThreadViewProps>>();
  const desktopApi = props.desktopApi;
  const automationsSchedulingStatus = useAutomationSchedulingStatus(desktopApi);
  const acknowledgedSpendAlertIdsRef = useRef(new Set<string>());
  const acknowledgeThreadSpendAlert = useCallback((params: {
    alert: ThreadSpendAlert;
    backend: AppServerBackendKind;
  }): void => {
    if (
      params.alert.kind !== "thread-spend"
      || acknowledgedSpendAlertIdsRef.current.has(params.alert.alertId)
      || !desktopApi?.acknowledgeThreadSpendAlert
    ) {
      return;
    }
    acknowledgedSpendAlertIdsRef.current.add(params.alert.alertId);
    void desktopApi.acknowledgeThreadSpendAlert({
      alertId: params.alert.alertId,
      backend: params.backend,
      threadId: params.alert.threadId,
    }).catch(() => {
      acknowledgedSpendAlertIdsRef.current.delete(params.alert.alertId);
    });
  }, [desktopApi]);
  const {
    liveFederationHealth, refreshFederationHealth, federationMachines,
    newThreadFederationTargets, listedNewThreadFederationTargets,
    federationOwnerForgeAutomation, peerForgeAutomationInstanceIds,
  } = useAppFederationProjects(desktopApi);
  const federationOwnerSettle = useFederationOwnerSettle(liveFederationHealth);
  const claudeSignIn = useDesktopClaudeSignIn(
    desktopApi,
    openSettingsSection,
    onboardingOpen !== null,
  );
  const noAgentLanding = useNoAgentLanding({
    settings: props.settings,
    desktopApi,
    claudeSignIn: claudeSignIn.controls,
    openSettingsSection,
  });
  const setNoAgentLanding = noAgentLanding.set;
  const {
    openMessagingActivityWindow,
    openMessagingSettings,
    openPluginSettings,
    handleEditEnvironments,
    syncFederationShutdownNotice,
    syncCloudflareSignInNotice,
    syncCloudflareTokenExpiryNotice, openFederationSettings,
    syncMessagingErrorNotice,
    agentUpdateNotices,
    syncCodexVersionNotice,
    syncRestartGateNotice,
    syncCodexRestartNotice,
    openCodexSettings,
    syncCodexLaunchNotice,
    changeCodexManagedBuilds,
    checkCodexManagedBuildUpdates,
    refreshAfterOpenAiCodexInstall,
  } = useAppOwnerNotifications(claudeSignIn.controls.onSignIn);

  function useAppOwnerNotifications(onClaudeLogin: (() => void) | undefined) {
    const codexConfigWarningsDismissed =
      props.settings.snapshot?.experimental.codexConfigWarningsDismissed?.value;
    // Read by the toast subscription without re-subscribing on every settings
    // write, which replaces this array.
    const codexConfigWarningsDismissedRef = useRef(codexConfigWarningsDismissed);
    useEffect(() => {
      codexConfigWarningsDismissedRef.current = codexConfigWarningsDismissed;
    }, [codexConfigWarningsDismissed]);
    const resumePrAutoDispatchBudget = useCallback(() => {
      void desktopApi?.resumePrAutoDispatchBudget?.()
        .then((status) => {
          if (!status.paused) {
            dispatchAppNotice({
              type: "dismiss-prefix",
              prefix: "pr-auto-dispatch-budget-paused:",
            });
          }
        })
        .catch(() => {
          // Keep the safety notice visible when acknowledgement cannot reach the
          // main process; the operator can try again without losing the stop.
        });
    }, [desktopApi]);
    const showPrAutoDispatchBudgetNotice = useCallback(
      (status: PrAutoDispatchBudgetStatus) => {
        const notice = buildPrAutoDispatchBudgetNotice({
          onLeaveDisabled: () => {
            dispatchAppNotice({
              type: "dismiss-prefix",
              prefix: "pr-auto-dispatch-budget-paused:",
            });
          },
          onResume: resumePrAutoDispatchBudget,
          status,
        });
        if (notice) {
          showAppNotice(notice);
        } else {
          dispatchAppNotice({
            type: "dismiss-prefix",
            prefix: "pr-auto-dispatch-budget-paused:",
          });
        }
      },
      [resumePrAutoDispatchBudget, showAppNotice],
    );
    // Spawning / focusing the Messaging Activity window is fire-and-forget
    // — see `apps/desktop/src/main/messaging-activity-window.ts`. The
    // main window stays where it was; the activity surface gets its own
    // OS window with its own lifecycle.
    const openMessagingActivityWindow = useCallback(() => {
      void desktopApi?.openMessagingActivityWindow?.();
    }, [desktopApi]);
    const openMessagingSettings = useCallback(() => {
      openSettingsSection("messaging");
    }, [openSettingsSection]);
    const openPluginSettings = useCallback((connectionId?: string) => {
      openSettingsSection(
        "plugins",
        connectionId ? pluginsConnectionRoute(connectionId) : undefined,
      );
    }, [openSettingsSection]);
    const handleEditEnvironments = useCallback((workspacePath: string) => {
      openSettingsSection("environments", encodeEnvironmentsRoute({ project: workspacePath }));
    }, [openSettingsSection]);
    const dismissGithubPrSamlNotice = useCallback(() => {
      dispatchAppNotice({ type: "dismiss-prefix", prefix: "github-pr-saml:" });
      setGithubPrSamlEvents((current) => current.slice(1));
    }, []);
    const openGitSettings = useCallback(() => {
      dismissGithubPrSamlNotice();
      dispatchAppNotice({
        type: "dismiss-prefix",
        prefix: "github-pr-authentication-failure",
      });
      setGithubPrAuthenticationFailure(undefined);
      dispatchAppNotice({ type: "dismiss-prefix", prefix: "bundled-git-lfs-advisory" });
      setBundledGitLfsAdvisory(undefined);
      openSettingsSection("git");
    }, [dismissGithubPrSamlNotice, openSettingsSection]);
    const githubPrSamlNotice = useMemo(() => {
      const event = githubPrSamlEvents[0];
      return event
        ? buildGithubPrSamlEnforcementNotice({
            event,
            onDismiss: dismissGithubPrSamlNotice,
            onOpenGitSettings: openGitSettings,
          })
        : undefined;
    }, [dismissGithubPrSamlNotice, githubPrSamlEvents, openGitSettings]);

    useEffect(() => {
      if (githubPrSamlNotice) showAppNotice(githubPrSamlNotice);
    }, [githubPrSamlNotice, showAppNotice]);

    const dismissGithubPrAuthenticationNotice = useCallback(() => {
      dispatchAppNotice({
        type: "dismiss-prefix",
        prefix: "github-pr-authentication-failure",
      });
      setGithubPrAuthenticationFailure(undefined);
    }, []);
    const githubPrAuthenticationNotice = useMemo(() => {
      return githubPrAuthenticationFailure
        ? buildGithubPrAuthenticationNotice({
            event: githubPrAuthenticationFailure,
            onDismiss: dismissGithubPrAuthenticationNotice,
            onOpenGitSettings: openGitSettings,
          })
        : undefined;
    }, [
      dismissGithubPrAuthenticationNotice,
      githubPrAuthenticationFailure,
      openGitSettings,
    ]);

    useEffect(() => {
      if (githubPrAuthenticationNotice) {
        showAppNotice(githubPrAuthenticationNotice);
      }
    }, [githubPrAuthenticationNotice, showAppNotice]);

    const dismissBundledGitLfsNotice = useCallback(() => {
      dispatchAppNotice({ type: "dismiss-prefix", prefix: "bundled-git-lfs-advisory" });
      setBundledGitLfsAdvisory(undefined);
    }, []);
    const bundledGitLfsNotice = useMemo(() => {
      return bundledGitLfsAdvisory
        ? buildBundledGitLfsNotice({
            event: bundledGitLfsAdvisory,
            onDismiss: dismissBundledGitLfsNotice,
            onOpenGitSettings: openGitSettings,
          })
        : undefined;
    }, [bundledGitLfsAdvisory, dismissBundledGitLfsNotice, openGitSettings]);

    useEffect(() => {
      if (bundledGitLfsNotice) showAppNotice(bundledGitLfsNotice);
    }, [bundledGitLfsNotice, showAppNotice]);

    // The upgrade that moved new Codex and Claude threads to Auto says so once.
    // The state DB keeps it pending across restarts until the operator closes it.
    // A window fronting a peer shows the peer's threads, not this profile's.
    const [autoAccessUpgradePending, setAutoAccessUpgradePending] = useState(false);
    useEffect(() => {
      if (readRendererFederationTarget()) return;
      let cancelled = false;
      void desktopApi?.readLaunchpadAccessNoticePending?.()
        .then((pending) => {
          if (!cancelled && pending) setAutoAccessUpgradePending(true);
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }, [desktopApi]);
    const dismissAutoAccessUpgradeNotice = useCallback(() => {
      dispatchAppNotice({ type: "dismiss", id: AUTO_ACCESS_UPGRADE_NOTICE_ID });
      setAutoAccessUpgradePending(false);
      void desktopApi?.dismissLaunchpadAccessNotice?.().catch(() => undefined);
    }, [desktopApi]);
    const autoAccessUpgradeNotice = useMemo(() => {
      return autoAccessUpgradePending
        ? buildAutoAccessUpgradeNotice({
            onDismiss: dismissAutoAccessUpgradeNotice,
            onReviewAccess: () => {
              dismissAutoAccessUpgradeNotice();
              openSettingsSection("models");
            },
          })
        : undefined;
    }, [autoAccessUpgradePending, dismissAutoAccessUpgradeNotice, openSettingsSection]);
    useEffect(() => {
      if (autoAccessUpgradeNotice) showAppNotice(autoAccessUpgradeNotice);
    }, [autoAccessUpgradeNotice, showAppNotice]);

    const syncFederationShutdownNotice = useCallback((instanceId: string, notice: AppNoticeToastNotice | undefined): void => {
      if (notice) showAppNotice(notice);
      else dispatchAppNotice({ type: "dismiss", id: `federation-shutdown:${instanceId}` });
    }, [showAppNotice]);

    const syncCloudflareSignInNotice = useCallback((notice: AppNoticeToastNotice | undefined): void => {
      if (notice) showAppNotice(notice);
      else dispatchAppNotice({ type: "dismiss", id: CLOUDFLARE_SIGN_IN_NOTICE_ID });
    }, [showAppNotice]);

    const syncCloudflareTokenExpiryNotice = useCallback((notice: AppNoticeToastNotice | undefined): void => {
      if (notice) showAppNotice(notice);
      else dispatchAppNotice({ type: "dismiss", id: CLOUDFLARE_TOKEN_EXPIRY_NOTICE_ID });
    }, [showAppNotice]);

    const openFederationSettings = useCallback(() => openSettingsSection("federation", "connect"), [openSettingsSection]);

    const syncMessagingErrorNotice = useCallback((
      platform: MessagingChannelKind,
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      if (notice) {
        showAppNotice(notice);
        return;
      }
      dispatchAppNotice({
        type: "dismiss-prefix",
        prefix: `messaging-platform-error:${platform}:`,
      });
    }, [showAppNotice]);
    const syncGrokCliUpdateNotice = useCallback((
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      syncAppNoticeFamily(dispatchAppNotice, GROK_UPDATE_NOTICE_ID_PREFIXES, notice);
    }, [dispatchAppNotice]);

    const syncAntigravityUpdateNotice = useCallback((
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      syncAppNoticeFamily(dispatchAppNotice, ANTIGRAVITY_UPDATE_NOTICE_ID_PREFIXES, notice);
    }, [dispatchAppNotice]);

    const syncCodexVersionNotice = useCallback((
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      syncAppNoticeFamily(dispatchAppNotice, CODEX_VERSION_NOTICE_ID_PREFIXES, notice);
    }, [dispatchAppNotice]);
    const syncRestartGateNotice = useCallback((
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      dispatchAppNotice({ type: "dismiss", id: RESTART_GATE_NOTICE_ID });
      if (notice) {
        showAppNotice(notice);
      }
    }, [showAppNotice]);
    const syncCodexRestartNotice = useCallback((
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      syncAppNoticeFamily(dispatchAppNotice, CODEX_RESTART_NOTICE_ID_PREFIXES, notice);
    }, [dispatchAppNotice]);
    const openCodexSettings = useCallback(() => {
      openSettingsSection("models", "codex");
    }, [openSettingsSection]);
    const openAntigravitySettings = useCallback(() => {
      openSettingsSection("models", "antigravity");
    }, [openSettingsSection]);
    const openGrokSettings = useCallback(() => {
      openSettingsSection("models", "grok");
    }, [openSettingsSection]);
    const continueClaudeThreadInNewSession = useCallback((threadId: string, failureNoticeId: string) => {
      const noticeId = `claude-new-session:${threadId}`;
      void (async () => {
        try {
          if (!desktopApi?.continueClaudeThreadInNewSession) throw new Error("This window cannot continue the thread.");
          await desktopApi.continueClaudeThreadInNewSession({ threadId });
          dispatchAppNotice({ type: "dismiss", id: failureNoticeId });
          showAppNotice({
            id: noticeId,
            title: "Ready for a new Claude session",
            message: "The next message starts a new Claude session with this thread's earlier messages. Earlier tool output is not included.",
            autoDismiss: true,
          });
        } catch (error) {
          showAppNotice({
            id: noticeId,
            title: "Could not continue in a new session",
            message: error instanceof Error ? error.message : String(error),
            autoDismiss: false,
          });
        }
      })();
    }, [desktopApi, showAppNotice]);
    const syncCodexLaunchNotice = useCallback((
      notice: AppNoticeToastNotice | undefined,
    ): void => {
      dispatchAppNotice({ type: "dismiss", id: CODEX_LAUNCH_NOTICE_ID });
      if (notice) showAppNotice(notice);
    }, [showAppNotice]);
    const { writeConfig: writeSettingsConfig, refresh: refreshSettings } = props.settings;
    const changeCodexManagedBuilds = useCallback(async (managedBuilds: boolean) => {
      const saved = await writeSettingsConfig({ models: { codex: { managedBuilds } } });
      if (saved) {
        await refreshSettings();
        await refreshManagedCodexModelCatalog(desktopApi);
      }
      return saved;
    }, [desktopApi, writeSettingsConfig, refreshSettings]);
    const checkCodexManagedBuildUpdates = useCallback(async () => {
      await checkForManagedCodexUpdates(desktopApi);
      await refreshSettings();
    }, [desktopApi, refreshSettings]);
    // Discovery has already selected the new Codex; read it and its models.
    // Codex is installed by now, so a model-list failure is not an install
    // failure: the picker keeps its last list and Settings → Codex can retry.
    const refreshAfterOpenAiCodexInstall = useCallback(async () => {
      await refreshSettings();
      await refreshManagedCodexModelCatalog(desktopApi).catch(() => undefined);
    }, [desktopApi, refreshSettings]);

    useEffect(() => {
      if (readRendererFederationTarget()) return;
      return desktopApi?.onGithubPrSamlEnforcement?.((event) => {
        setGithubPrSamlEvents((current) => {
          const eventKey = githubPrAccessTargetKey(event.target);
          return current.some(
            (queued) => githubPrAccessTargetKey(queued.target) === eventKey,
          )
            ? current
            : [...current, event];
        });
      });
    }, [desktopApi]);

    useEffect(() => {
      if (readRendererFederationTarget()) return;
      return desktopApi?.onGithubPrAuthenticationFailure?.((event) => {
        setGithubPrAuthenticationFailure(event);
      });
    }, [desktopApi]);

    // Raised where it happens rather than in Settings: the operator's own shell
    // is where the push fails, and nothing takes them past Settings first.
    useEffect(() => {
      if (readRendererFederationTarget()) return;
      return desktopApi?.onBundledGitLfsAdvisory?.((event) => {
        setBundledGitLfsAdvisory(event);
      });
    }, [desktopApi]);

    useEffect(() => {
      if (readRendererFederationTarget()) return;
      let cancelled = false;
      const unsubscribe = desktopApi?.onPrAutoDispatchBudgetChanged?.((status) => {
        if (!cancelled) showPrAutoDispatchBudgetNotice(status);
      });
      void desktopApi?.getPrAutoDispatchBudgetStatus?.()
        .then((status) => {
          if (!cancelled) showPrAutoDispatchBudgetNotice(status);
        })
        .catch(() => {
          // Best effort only. A later budget event will still surface the stop.
        });
      return () => {
        cancelled = true;
        unsubscribe?.();
      };
    }, [desktopApi, showPrAutoDispatchBudgetNotice]);

    useHotCpuProfileNotices(desktopApi, dispatchAppNotice);
    useMainProcessErrorNotices(desktopApi, dispatchAppNotice);

    // On-demand heap snapshots. The capture (and its countdown) run in main, so
    // the result can land here even if Settings was closed to stage the scenario.
    useEffect(() => {
      if (readRendererFederationTarget()) return;
      return desktopApi?.onHeapSnapshotCaptured?.((result) => {
        const failed = result.artifacts.length === 0;
        // A capture can half-succeed (main written, renderer window gone). Saying
        // "captured" and hiding the errors would send someone off to analyze a
        // snapshot that is missing the half they cared about.
        const partial = !failed && result.errors.length > 0;
        const title = failed
          ? "Heap snapshot failed"
          : partial
            ? "Heap snapshot partially captured"
            : "Heap snapshot captured";
        const message = failed
          ? result.errors.join("; ")
          : [
              describeHeapSnapshotResult(result),
              partial ? ` Not captured: ${result.errors.join("; ")}.` : "",
              ` ${HEAP_SNAPSHOT_SECRET_WARNING}`,
            ].join("");
        showAppNotice({
          autoDismiss: false,
          copyText: buildHeapSnapshotHandoffMessage(result),
          facts: failed
            ? undefined
            : [{ label: "Session", value: result.sessionDirectoryName }],
          id: `heap-snapshot:${result.capturedAt}`,
          revealOnArrival: failed || partial,
          title,
          message,
        });
      });
    }, [desktopApi, showAppNotice]);

    // On startup, ask the main process whether it skipped any automations it
    // couldn't load. Startup reconciliation runs before this window exists, so a
    // pushed event would be missed — we pull the result once the renderer is up.
    useEffect(() => {
      if (readRendererFederationTarget() || !desktopApi?.listAutomationLoadIssues) {
        return;
      }
      let cancelled = false;
      void desktopApi
        .listAutomationLoadIssues()
        .then((response) => {
          if (cancelled || response.issues.length === 0) {
            return;
          }
          const issues = response.issues;
          const names = issues.map((issue) => issue.name).filter(Boolean);
          const namesSummary =
            names.length > 0 ? names.slice(0, 5).join(", ") : undefined;
          showAppNotice({
            autoDismiss: false,
            id: `automation-load-issues:${issues.map((issue) => issue.id).join(",")}`,
            title:
              issues.length === 1
                ? "1 automation was skipped"
                : `${issues.length} automations were skipped`,
            message:
              "PwrAgent couldn't load some automations, so they did not run this session. They were left unchanged — open them in the newer version of PwrAgent that created them.",
            detail: namesSummary,
          });
        })
        .catch(() => {
          // Best-effort warning; never let it interfere with startup.
        });
      return () => {
        cancelled = true;
      };
    }, [desktopApi, showAppNotice]);

    const codexErrors = useCodexSystemErrorGate(appNotices);

    // Surface backend turn failures + system errors as a durable toast. The
    // matching transcript entry (rendered from the thread overlay's
    // turnFailureLog) is the in-context record; this toast is the window-scoped
    // "something just broke" signal that has to be acknowledged.
    // Notices are keyed by thread and queued so a failure on one thread can't
    // suppress a signal from another.
    useEffect(() => {
      const labelForThread = (backend: string, threadId?: string): string => {
        const match = threadId
          ? backendErrorThreadsRef.current.find(
              (thread) => thread.source === backend && thread.id === threadId,
            )
          : undefined;
        const title = match?.title?.trim();
        if (title) {
          return title;
        }
        return backend === "codex"
          ? `Codex thread${threadId ? ` ${threadId}` : ""}`
          : `${formatBackendLabel(backend as AppServerBackendKind)} thread${threadId ? ` ${threadId}` : ""}`;
      };
      return desktopApi?.onAgentEvent?.(async (event) => {
        if (
          !federationTargetsEqual(
            event.federationTarget,
            readRendererFederationTarget(),
          )
        ) {
          return;
        }
        const instanceId = event.federationTarget?.scope === "remote"
          ? event.federationTarget.instanceId
          : undefined;
        if (isStreamNoticeEvent(event.backend, event.notification.method)) {
          const params = event.notification.params as Record<string, unknown>;
          dispatchAppNotice({
            type: "codex-stream-event",
            backend: event.backend,
            notification: { method: event.notification.method, params },
            errorNoticeContext: event.errorNoticeContext,
            ...(instanceId ? { instanceId } : {}),
            skillQuestionsWarningDismissed:
              props.settings.snapshot?.experimental.codexSkillQuestionsWarningDismissed?.value,
            dismissedWarningIds: codexConfigWarningsDismissedRef.current,
            // Progress reuses the original notice, including its thread link.
            threadLabel: event.notification.method === "error" || event.notification.method === "warning"
              ? labelForThread(
                  event.errorNoticeContext?.backend ?? event.backend,
                  event.errorNoticeContext?.threadId
                    ?? (typeof params.threadId === "string" ? params.threadId : undefined),
                )
              : "",
          });
        }
        if (event.notification.method === "thread/pricing/updated") {
          const params = event.notification.params;
          const spendAlerts = params.triggeredSpendAlerts as
            | ThreadSpendAlert[]
            | undefined;
          if (spendAlerts?.length) {
            const matchingThread = backendErrorThreadsRef.current.find(
              (thread) =>
                thread.source === event.backend
                && thread.id === params.threadId
                && federationTargetsEqual(
                  thread.federation?.ref.target,
                  event.federationTarget,
                ),
            );
            const threadLink = matchingThread
              ? {
                  backend: matchingThread.source,
                  inThreadList: true,
                  ...(instanceId ? { instanceId } : {}),
                  threadId: matchingThread.id,
                  title: matchingThread.title,
                  titleSource: matchingThread.titleSource,
                  gitBranch: matchingThread.gitBranch,
                  linkedDirectories: matchingThread.linkedDirectories,
                }
              : undefined;
            for (const alert of spendAlerts) {
              dispatchAppNotice({
                type: "show",
                notice: buildSpendAlertNotice({
                  alert,
                  backend: event.backend,
                  ...(instanceId ? { instanceId } : {}),
                  ...(threadLink ? { threadLink } : {}),
                }),
              });
              if (!event.federationTarget) {
                acknowledgeThreadSpendAlert({
                  alert,
                  backend: event.backend,
                });
              }
            }
          }
        }
        if (event.notification.method === "thread/toolAccounting/updated") {
          const params = event.notification.params as {
            threadId: string;
            incidentNotice?: ThreadToolIncidentNoticeState;
            toolAccounting?: ThreadToolAccounting;
            displayInvalidated?: true;
            incidentSummary?: import("@pwragent/shared/thread-incident-summary").ThreadIncidentSummary;
            triggeredAlerts?: ThreadToolInvocationAlert[];
          };
          /* One card per thread, folded from the whole accounting snapshot,
             rather than one per triggered alert. The per-alert loop this
             replaces minted a durable notice per turn — a busy thread reached
             "1 of 41" in the stack with no way to clear them in bulk. */
          if (!params.toolAccounting) return;
          /* Only a freshly tripped threshold raises the card. Folding on every
             accounting update would re-alert on last week's calls the first
             time an old thread runs anything, which is history, not an
             incident. The fold still summarizes the whole thread once a new
             alert makes it worth showing. */
          if (!params.triggeredAlerts?.length) return;
          const noticeId = scopeThreadCostNoticeId({
            id: threadIncidentNoticeId({
              backend: event.backend,
              threadId: params.threadId,
            }),
            ...(instanceId ? { instanceId } : {}),
          });
          /* Persisted disposition wins over anything this session inferred: it
             may predate this renderer entirely. Only for a local thread, though:
             the notification is filled from the overlay of whichever instance
             owns the thread, and a peer's dismissal is the peer operator's
             preference, not this viewer's. Adopting it would silently stop
             warning a viewer who never asked to stop being warned. */
          if (params.incidentNotice && !event.federationTarget) {
            toolIncidentStateRef.current.set(noticeId, {
              ...toolIncidentStateRef.current.get(noticeId),
              ...params.incidentNotice,
            });
          }
          let incidentState = toolIncidentStateRef.current.get(noticeId);
          let summary = params.displayInvalidated ? params.incidentSummary : buildThreadIncidentSummary({
            accounting: params.toolAccounting,
            backend: event.backend,
            ...(incidentState?.firstWarningAt !== undefined
              ? { firstWarningAt: incidentState.firstWarningAt }
              : {}),
            largeOutputThresholdChars: largeOutputThresholdCharsRef.current,
            threadId: params.threadId,
            usageLines: threadUsageLinesRef.current.get(
              buildThreadIdentityKey(event.backend, params.threadId),
            ),
          });
          if (params.displayInvalidated && desktopApi?.readThread) {
            try {
              const detail = await desktopApi.readThread({
                backend: event.backend, threadId: params.threadId, federationTarget: event.federationTarget,
                display: { resource: "incident", firstWarningAt: incidentState?.firstWarningAt, largeOutputThresholdChars: largeOutputThresholdCharsRef.current },
                includeTurns: false, viewOnly: true,
              });
              summary = detail.display?.incident ?? summary;
            } catch {
              // The event's owner-computed counts still warn when detail cannot be read.
            }
          }
          if (!summary) return;
          incidentState = toolIncidentStateRef.current.get(noticeId);
          if (
            resolveToolIncidentVisibility({
              severity: summary.severity,
              ...(incidentState ? { state: incidentState } : {}),
            }) === "suppress"
          ) {
            return;
          }
          const matchingThread = backendErrorThreadsRef.current.find(
            (thread) =>
              thread.source === event.backend
              && thread.id === params.threadId
              && federationTargetsEqual(
                thread.federation?.ref.target,
                event.federationTarget,
              ),
          );
          const threadLink = matchingThread
            ? {
                backend: matchingThread.source,
                inThreadList: true,
                ...(instanceId ? { instanceId } : {}),
                threadId: matchingThread.id,
                title: matchingThread.title,
                titleSource: matchingThread.titleSource,
                gitBranch: matchingThread.gitBranch,
                linkedDirectories: matchingThread.linkedDirectories,
              }
            : undefined;
          const persistIncident = (
            patch: Omit<SetThreadToolIncidentNoticeRequest, "backend" | "threadId">,
          ): void => {
            const next: ThreadToolIncidentNoticeState = {
              ...toolIncidentStateRef.current.get(noticeId),
              ...(summary.firstWarningAt !== undefined
                ? { firstWarningAt: summary.firstWarningAt }
                : {}),
              ...(patch.dismissedSeverity
                ? { dismissedSeverity: patch.dismissedSeverity }
                : {}),
              ...(patch.mutedSeverity ? { mutedSeverity: patch.mutedSeverity } : {}),
            };
            toolIncidentStateRef.current.set(noticeId, next);
            /* A remote dismissal belongs to this viewer session. The peer does
               not own that preference, and an unscoped write here could mutate
               a local thread that happens to share its backend/thread id. */
            if (!event.federationTarget) {
              void desktopApi?.setThreadToolIncidentNotice?.({
                backend: event.backend,
                ...(summary.firstWarningAt !== undefined
                  ? { firstWarningAt: summary.firstWarningAt }
                  : {}),
                ...patch,
                threadId: params.threadId,
              }).catch(() => undefined);
            }
          };
          const dismiss = (): void => {
            persistIncident({ dismissedSeverity: summary.severity });
            dispatchAppNotice({ type: "dismiss", id: noticeId });
          };
          const mute = (): void => {
            persistIncident({
              dismissedSeverity: summary.severity,
              mutedSeverity: summary.severity,
            });
            dispatchAppNotice({ type: "dismiss", id: noticeId });
          };
          const examine = (): void => {
            const matchingDirectory =
              backendErrorDirectoriesRef.current.find(
                (directory) =>
                  directory.kind === "directory"
                  && matchingThread?.linkedDirectories.some((linked) => directoryIncludesCheckout(directory, classifyDirectory(linked).key)),
              )
              ?? backendErrorDirectoriesRef.current.find((directory) =>
                matchingThread?.linkedDirectories.some((linked) => directoryIncludesCheckout(directory, classifyDirectory(linked).key))
              );
            const projectLabel =
              matchingDirectory?.label
              ?? matchingThread?.linkedDirectories[0]?.label;
            void desktopApi?.openToolOutputIncidentExplorerWindow?.({
              backend: event.backend,
              /* The event names the owning instance; without it a viewer's
                 explorer reads the peer's thread id locally and finds nothing. */
              ...(event.federationTarget
                ? { federationTarget: event.federationTarget }
                : {}),
              ...(projectLabel ? { projectLabel } : {}),
              threadId: params.threadId,
              title: matchingThread?.title ?? labelForThread(
                event.backend,
                params.threadId,
              ),
            });
          };
          /* Anchor the cost window the first time this thread warns. Recording
             it only on dismissal would date the window to whenever the operator
             happened to click, not to the first warning. */
          if (
            incidentState?.firstWarningAt === undefined
            && summary.firstWarningAt !== undefined
          ) {
            persistIncident({});
          }
          dispatchAppNotice({
            type: "show",
            notice: buildToolAccountingNotice({
              ...(instanceId ? { instanceId } : {}),
              onDismiss: dismiss,
              onExamine: examine,
              onMute: mute,
              showCost: showIncidentCostRef.current,
              summary,
              threadLink,
            }),
          });
          return;
        }
        // A hibernated checkout restored by Restore now or by a send can come
        // back detached; its card is gone by then, so say so here.
        if (event.notification.method === "thread/checkoutHibernation/updated") {
          const params = event.notification.params as {
            threadId: string;
            restoredDetached?: { worktreePath: string; detachedFrom: NonNullable<WorktreeSnapshotSummary["detachedFrom"]> };
          };
          if (params.restoredDetached) {
            dispatchAppNotice({ type: "show", notice: detachedRestoreNotice({
              backend: event.backend as AppServerBackendKind,
              threadId: params.threadId,
              ...params.restoredDetached,
              // Only a real title: labelForThread's fallback is a thread id.
              threadTitle: backendErrorThreadsRef.current.find((thread) =>
                thread.source === event.backend && thread.id === params.threadId)?.title?.trim() || undefined,
            }) });
          }
          return;
        }
        if (event.notification.method === "codex/missingThreads/updated") {
          const signal = event.notification.params as CodexMissingThreadsSignal;
          const resolve = (action: "archive" | "keep") => {
            dispatchAppNotice({
              type: "dismiss",
              id: CODEX_MISSING_THREADS_CONFIRMATION_NOTICE_ID,
            });
            void desktopApi
              .resolveMissingCodexThreads?.({
                action,
                threadIds: signal.threadIds,
              })
              .catch(() => {
                // The main process logs the failure. Re-showing the prompt here
                // would fight the operator's answer; the audit runs again on the
                // next launch if the threads are still missing.
              });
          };
          const notice = buildCodexMissingThreadsNotice({
            onArchive: () => resolve("archive"),
            onKeep: () => resolve("keep"),
            signal,
          });
          if (notice) {
            dispatchAppNotice({ type: "show", notice });
          }
          return;
        }
        if (event.notification.method === "turn/verificationRequested") {
          const params = event.notification.params as {
            threadId: string;
            turnId: string;
            verifications: string[];
          };
          const notice = buildModelVerificationNotice({
            backend: event.backend,
            threadId: params.threadId,
            turnId: params.turnId,
            verifications: params.verifications,
            ...(instanceId ? { instanceId } : {}),
            threadLabel: event.errorNoticeContext?.title?.trim() || labelForThread(
              event.errorNoticeContext?.backend ?? event.backend,
              event.errorNoticeContext?.threadId ?? params.threadId,
            ),
          });
          if (notice) dispatchAppNotice({ type: "show", notice });
          return;
        }
        if (event.backend === "codex" && (event.notification.method === "turn/started"
          || event.notification.method === "turn/completed" || event.notification.method === "turn/cancelled")) {
          const { threadId, turnId, turn } = event.notification.params;
          const id = turnId ?? (turn && typeof turn === "object" && "id" in turn ? turn.id : undefined);
          if (typeof id === "string" && id) {
            const scope = turnFailureScopeKey("codex", threadId, instanceId);
            if (event.notification.method === "turn/started") codexErrors.started(scope, id);
            else codexErrors.finished(scope, id);
          }
        }
        // Params are cast explicitly: the AppServerNotification union is too
        // wide for the discriminant to narrow `params` reliably here.
        if (event.notification.method === "turn/failed") {
          const params = event.notification.params as {
            threadId?: string;
            turnId?: string;
            turn?: { error?: { message?: unknown; recovery?: unknown; block?: unknown; codexErrorInfo?: unknown } };
          };
          const recovery = params.turn?.error?.recovery;
          // A peer on an older build forwards the text without the tag.
          const block = detectProviderResponseBlock(params.turn?.error);
          const rawMessage = params.turn?.error?.message;
          const errorMessage =
            typeof rawMessage === "string" && rawMessage.trim()
              ? rawMessage
              : "The agent turn failed.";
          const identity = {
            backend: event.backend,
            threadId: params.threadId ?? "unknown",
            turnId: params.turnId ?? "unknown",
            ...(instanceId ? { instanceId } : {}),
          };
          const noticeId = turnFailureNoticeId(identity);
          const scope = turnFailureScopeKey(identity.backend, identity.threadId, instanceId);
          // Even an acknowledged replay can explain a pending status. The
          // gate checks the turn ID before touching a newer turn's timer.
          if (event.backend === "codex") codexErrors.detail(scope, identity.turnId);
          if (!turnFailureAcknowledgements.report(scope, noticeId, errorMessage)) return;
          dispatchAppNotice({
            type: "backend-error",
            signal: {
              kind: "turn-failed",
              codexErrorInfo: params.turn?.error?.codexErrorInfo,
              onDismiss: () => {
                if (!turnFailureAcknowledgements.dismiss(noticeId)) {
                  dispatchAppNotice({ type: "dismiss", id: noticeId });
                }
              },
              errorNoticeContext: event.errorNoticeContext,
              originLabel: instanceId ? `Remote instance: ${instanceId}` : "This machine",
              onCodexLogin: openCodexLogin,
              onCodexReauthenticate: openCodexReauthentication,
              onClaudeLogin,
              onOpenCodexSettings: openCodexSettings,
              ...(recovery === "claudeSignIn" || recovery === "codexHardwareKeySignIn"
                ? { recovery }
                : {}),
              ...(recovery === "claudeSessionGone" && params.threadId ? {
                recovery,
                onContinueClaudeSession: () => continueClaudeThreadInNewSession(params.threadId!, noticeId),
              } : {}),
              ...(block ? { block } : {}),
              backend: event.backend,
              threadId: params.threadId ?? "unknown",
              turnId: params.turnId ?? "unknown",
              errorMessage,
              ...(instanceId ? { instanceId } : {}),
              threadLabel: event.errorNoticeContext?.title?.trim() || labelForThread(
                event.errorNoticeContext?.backend ?? event.backend,
                event.errorNoticeContext?.threadId ?? params.threadId,
              ),
            },
          });
          return;
        }
        if (event.notification.method === "thread/turnQueue/updated") {
          const params = event.notification.params;
          if ((params.status === "blocked" || params.status === "failed")
            && typeof params.errorMessage === "string") {
            turnFailureAcknowledgements.reportQueueFailure(
              turnFailureScopeKey(event.backend, params.threadId, instanceId),
              params.errorMessage,
            );
          }
          return;
        }
        if (
          event.notification.method
          === "thread/codexInvalidIdRecovery/updated"
        ) {
          const params = event.notification.params as {
            threadId: string;
            turnId?: string;
            status: "waiting" | "repairing" | "succeeded" | "failed";
            failureMessage: string;
            recoveryError?: string;
            waitingForThreadIds?: string[];
          };
          codexErrors.detail(turnFailureScopeKey("codex", params.threadId, instanceId), params.turnId ?? "unknown");
          dispatchAppNotice({
            type: "backend-error",
            signal: {
              kind: "codex-invalid-id-recovery",
              failureMessage: params.failureMessage,
              ...(instanceId ? { instanceId } : {}),
              recoveryError: params.recoveryError,
              status: params.status,
              ...(params.waitingForThreadIds
                ? { waitingForThreadCount: params.waitingForThreadIds.length }
                : {}),
              threadId: params.threadId,
              threadLabel: labelForThread("codex", params.threadId),
              turnId: params.turnId ?? "unknown",
            },
          });
          return;
        }
        if (event.notification.method === "thread/status/changed") {
          const params = event.notification.params as {
            threadId?: string;
            status?: { type?: string };
          };
          if (params.status?.type !== "systemError") {
            return;
          }
          const scope = event.backend === "codex" && params.threadId
            ? turnFailureScopeKey("codex", params.threadId, instanceId) : undefined;
          const signal = {
            kind: "system-error" as const,
            errorNoticeContext: event.errorNoticeContext,
            originLabel: instanceId ? `Remote instance: ${instanceId}` : "This machine",
            backend: event.backend,
            instanceId,
            threadId: params.threadId ?? "unknown",
            turnId: scope ? codexErrors.activeTurn(scope) : undefined,
            threadLabel: event.errorNoticeContext?.title?.trim() ?? "",
          };
          const show = () => dispatchAppNotice({
            type: "backend-error",
            signal: {
              ...signal,
              threadLabel: signal.threadLabel || labelForThread(
                event.errorNoticeContext?.backend ?? event.backend,
                event.errorNoticeContext?.threadId ?? params.threadId,
              ),
            },
          });
          if (scope) codexErrors.status(scope, signal, show);
          else show();
          return;
        }
      });
    }, [
      acknowledgeThreadSpendAlert,
      codexErrors,
      desktopApi,
      continueClaudeThreadInNewSession,
      onClaudeLogin,
      openCodexLogin,
      openCodexReauthentication,
      openCodexSettings,
      props.settings.snapshot?.experimental.codexSkillQuestionsWarningDismissed?.value,
    ]);
    return {
      openMessagingActivityWindow,
      openMessagingSettings,
      openPluginSettings,
      handleEditEnvironments,
      syncFederationShutdownNotice,
      syncCloudflareSignInNotice,
      syncCloudflareTokenExpiryNotice, openFederationSettings,
      syncMessagingErrorNotice,
      agentUpdateNotices: {
        desktopApi,
        onGrokNoticeChanged: syncGrokCliUpdateNotice,
        onOpenGrokSettings: openGrokSettings,
        onAntigravityNoticeChanged: syncAntigravityUpdateNotice,
        onOpenAntigravitySettings: openAntigravitySettings,
      },
      syncCodexVersionNotice,
      syncRestartGateNotice,
      syncCodexRestartNotice,
      openCodexSettings,
      syncCodexLaunchNotice,
      changeCodexManagedBuilds,
      checkCodexManagedBuildUpdates,
      refreshAfterOpenAiCodexInstall,
    };
  }

  // `instant` is for callers that are about to hide the sidebar (the ⌘K peek):
  // a smooth scroll is animated over several frames, and hiding the sidebar
  // mid-animation abandons it wherever it got to. An instant scroll lands in one
  // frame, and Chromium keeps the offset across `display: none` — so the row is
  // already centered when the sidebar comes back.
  //
  // Takes an options object rather than a bare `behavior` string so a caller
  // that wires this straight to an event handler (which would pass the event as
  // the first argument) still gets the default.
  const revealSelectedThreadInList = useCallback(
    (options?: { instant?: boolean }) => {
      // A selected row can be unmounted behind a collapsed directory,
      // Unpinned divider, overflow cap, or parent-thread group. The
      // request nonce lets the active sidebar lens open those containers
      // before ThreadRow's mount effect performs the final nearest-edge
      // scroll. A mounted row that is off screen is centered right away; one
      // already in full view does not move.
      setRevealSelectedThreadRequest((current) => current + 1);
      revealSelectedSidebarThreadRow(options);
    },
    [],
  );
  const settings = props.settings;
  const markdown = settings.snapshot?.general.markdown;
  // The bootstrap projection can authorize imports while discovery is pending.
  const startupMarkdown = props.bootstrapConfig.snapshot?.markdown
    ?? (settings.snapshot ? DESKTOP_MARKDOWN_RENDERING_DEFAULTS : undefined);

  // Persisted layout setters — update local state immediately and write the
  // new value to config.toml's [ui] section so it survives a relaunch. The
  // writeConfig call is fire-and-forget; a failed write just means the
  // preference isn't remembered next launch.
  const writeConfig = settings.writeConfig;
  // The config banner and the thread warning toast save into one list.
  const suppressCodexWarning = (id: string): Promise<boolean> => writeConfig({
    experimental: {
      addCodexConfigWarningDismissal: id,
    },
  });
  const interactiveSvgSkipNotice =
    settings.snapshot?.general.interactiveSvgSkipNotice?.value ?? false;
  const interactiveSvgAutoOpen =
    settings.snapshot?.general.interactiveSvgAutoOpen?.value ?? false;
  const interactiveSvgPreferences = useMemo<InteractiveSvgPreferences>(() => ({
    skipNotice: interactiveSvgSkipNotice,
    autoOpen: interactiveSvgAutoOpen,
    save: (patch) => writeConfig({ general: patch }),
  }), [interactiveSvgAutoOpen, interactiveSvgSkipNotice, writeConfig]);
  const toggleGlobalThreadSearch = () => {
    threadJump.closeJump();
    setMainView((current) => current === "search" ? "thread" : "search");
  };

  const normalAppEnabled = resolveNormalAppEnabled({
    bootstrapCompleted:
      props.bootstrapConfig.snapshot?.onboarding.completed,
    bootstrapFailed: Boolean(props.bootstrapConfig.error),
    bootstrapLoaded: Boolean(props.bootstrapConfig.snapshot),
    hasBootstrapReader: Boolean(desktopApi?.readConfigBootstrap),
    hasSettingsReader: Boolean(desktopApi?.readSettings),
    settingsCompleted: settings.snapshot?.onboarding?.completed.value,
    settingsLoaded: Boolean(settings.snapshot),
  });
  const profiles = usePwrAgentProfiles(desktopApi);
  const refreshProfiles = profiles.refresh;
  const runtimeIdentity = useRuntimeIdentity(desktopApi);
  const composerDraftStore = useRecoverableComposerDraftStore(desktopApi);
  const providerModelDefaults = useMemo(() => settings.snapshot?.models
    ? settings.snapshot.models.providerDefaults ?? {}
    : undefined, [settings.snapshot]);
  const archiveGroupConfirmation = useArchiveGroupConfirmation();
  const [directoryFilterDialogRequest, setDirectoryFilterDialogRequest] = useState(0);
  const attentionPromoteOnTurnEnd = settings.snapshot?.general.attentionPromoteOnTurnEnd?.value ?? true;
  const navigation = useThreadNavigation(desktopApi, {
    confirmArchiveGroup: archiveGroupConfirmation.confirm,
    enabled: normalAppEnabled,
    composerDraftStore,
    providerModelDefaults,
    attentionPromoteOnTurnEnd,
    pinnedThreadsOnTop: settings.snapshot?.general.pinnedThreadsOnTop?.value,
    onThreadActionError: handleThreadActionError,
    progressiveInitialRefresh: true,
    threadViewVisible: mainView === "thread",
    localFederationInstanceId: liveFederationHealth?.instanceId,
  });
  // The All Machines sidebar lists the fan-out's merged rows, not this owner's
  // pages. Per-row consumers (peer event subscriptions, draft and queued
  // chips, thread links) read the population the sidebar shows, or remote
  // rows there never refresh live and never show their drafts.
  const allMachinesShell = useAllMachinesShell({
    enabled: normalAppEnabled,
    desktopApi,
    health: liveFederationHealth,
    composerDraftStore,
    navigation,
    attentionPromoteOnTurnEnd,
  });
  const { isAllMachinesWindow, allMachinesNav, windowThreads } = allMachinesShell;
  const sidebarThreadActions = useSidebarThreadActions(desktopApi, showAppNotice, navigation.refresh);
  const unbindMessagingBinding = useMessagingBindingUnbind({
    desktopApi,
    health: liveFederationHealth,
    showAppNotice,
    refreshNavigation: navigation.refresh,
  });
  usePendingThreadSpendAlerts({
    acknowledge: acknowledgeThreadSpendAlert,
    desktopApi,
    durableNotices: appNotices.durable,
    // The owner also gates reads made before the settings snapshot arrives.
    enabled: normalAppEnabled && settings.snapshot?.general.spendAlerts?.threadSpendEnabled.value !== false,
    show: showAppNotice,
  });

  // Help → Copy Diagnostics Info reports the selected thread; the sidebar's
  // thread menu reports the thread it was opened on, without selecting it.
  const copyThreadDiagnosticsInfo = useEventCallback(
    (thread: NavigationThreadSummary | undefined): void => {
      const pending = thread ? undefined : navigation.pendingLaunchpadCreations.find(
        (creation) => creation.selectionKey === navigation.selectedItemKey,
      );
      const metadataPromise = desktopApi?.readAppMetadata?.();
      if (!metadataPromise) {
        return;
      }
      const federationHealthPromise = desktopApi?.readFederationHealth
        ? desktopApi.readFederationHealth({})
            .then((response) => response.health)
            .catch(() => undefined)
        : Promise.resolve(undefined);
      void Promise.all([metadataPromise, federationHealthPromise]).then(([
        metadata,
        refreshedFederationHealth,
      ]) => {
        const federationHealth =
          refreshedFederationHealth ?? liveFederationHealth;
        return copyTextAsCodeBlock(
          buildLocalThreadDiagnosticsInfo(
            thread
              ? {
                  backend: thread.source,
                  projectPath: resolveThreadWorkingStatePath(thread),
                  threadId: thread.id,
                  title: thread.title,
                  federation: thread.federation,
                  federationHealth,
                  federationWindowLabel: readRendererFederationLabel(),
                  federationWindowTarget: readRendererFederationTarget(),
                }
              : {
                  backend: pending?.launchpad.backend,
                  projectPath: pending?.startup?.cwd ?? pending?.setupProgress?.cwd ?? pending?.launchpad.directoryPath,
                  title: pending?.title,
                  startup: pending ? {
                    ...pending.startup,
                    operationId: pending.operationId,
                    submittedAt: pending.submittedAt,
                    directoryKey: pending.directoryKey,
                    setupProgress: pending.startup?.setupProgress,
                    targetInstanceId: pending.target?.scope === "remote" ? pending.target.instanceId : federationHealth?.instanceId,
                  } : undefined,
                  federationHealth,
                  federationWindowLabel: readRendererFederationLabel(),
                  federationWindowTarget: readRendererFederationTarget(),
                },
            metadata,
          ),
          desktopApi,
        );
      }).catch((error) => {
        console.warn("Copying diagnostics info failed.", error);
      });
    },
  );
  const copySelectedThreadDiagnosticsInfo = useEventCallback((): void => {
    copyThreadDiagnosticsInfo(navigation.selectedThread);
  });

  useEffect(() => {
    if (!desktopApi?.onCopyLocalDiagnosticsInfoRequested) {
      return;
    }
    return desktopApi.onCopyLocalDiagnosticsInfoRequested(
      copySelectedThreadDiagnosticsInfo,
    );
  }, [copySelectedThreadDiagnosticsInfo, desktopApi]);
  const recentRemoteThreads = useRecentRemoteThreads({
    selectedThread: navigation.selectedThread,
    threads: windowThreads,
  });
  const scheduledActionFederationTargets = useFederationThreadEventSubscriptions({
    desktopApi,
    enabled: true,
    selectedThread: navigation.selectedThread,
    threads: windowThreads,
    retainedRemoteThreads: recentRemoteThreads,
  });
  const { api: directorVoiceApi, openSettings: openDirectorVoiceSettings } =
    useMainWindowDirectorVoice(desktopApi, openSettingsSection);
  useNativeVoiceNotices(
    isNativeVoiceApi(desktopApi) ? desktopApi : undefined,
    showAppNotice,
    dismissAppNotice,
  );
  const [operatorFocusPublishRevision, setOperatorFocusPublishRevision] = useState(0);
  const operatorFocus = useMemo(
    () => operatorFocusFor({
      view: mainView,
      lens: navigation.browseMode,
      thread: navigation.selectedThread,
      launchpad: navigation.selectedLaunchpad,
    }),
    [mainView, navigation.browseMode, navigation.selectedThread, navigation.selectedLaunchpad],
  );
  useOperatorFocusPublisher(directorVoiceApi, operatorFocus, operatorFocusPublishRevision);
  const directorVoiceControl = useMemo(
    () => directorVoiceApi ? <DirectorVoiceButton api={directorVoiceApi} /> : undefined,
    [directorVoiceApi],
  );
  const selectedThreadFederationTarget =
    navigation.selectedThread?.federation?.ref.target;
  const remoteApplicationInstanceId = remoteApplicationInstanceIdFor([
    selectedThreadFederationTarget,
    navigation.selectedLaunchpad?.federationTarget,
    navigation.federationTarget,
  ]);
  const activeFederationTarget = useMemo(
    () => remoteApplicationInstanceId
      ? { scope: "remote" as const, instanceId: remoteApplicationInstanceId }
      : undefined,
    [remoteApplicationInstanceId],
  );
  const activeFederationOwnerLabel = activeFederationTarget
    ? navigation.selectedThread?.federation?.instanceLabel
      ?? navigation.threads.find((thread) => {
        const target = thread.federation?.ref.target;
        return target
          && isRemoteFederationTarget(target)
          && target.instanceId === activeFederationTarget.instanceId;
      })?.federation?.instanceLabel
      ?? readRendererFederationLabel()
      ?? "the remote machine"
    : undefined;
  const threadDesktopApi = useMemo(
    () => scopeDesktopApiToFederationTarget(desktopApi, activeFederationTarget),
    [activeFederationTarget, desktopApi],
  );
  const peerConnectivity = useFederationPeerConnectivity({
    desktopApi,
    target: activeFederationTarget,
  });
  const remoteReadsSuspended = Boolean(
    activeFederationTarget
    && (!peerConnectivity.ready || !peerConnectivity.connected),
  );
  const remotePeerOffline = useRemotePeerOfflineState(
    peerConnectivity,
    liveFederationHealth?.enabled,
    activeFederationOwnerLabel,
  );
  const applications = useDesktopApplications({
    desktopApi,
    localApplications: settings.snapshot?.applications,
    remoteInstanceId: remoteApplicationInstanceId,
    suspended: remoteReadsSuspended,
  });
  // Keep the backend-error toast's thread lookup fresh without making the
  // toast subscription depend on (and re-subscribe to) the thread list.
  useEffect(() => {
    backendErrorThreadsRef.current = navigation.threads;
    backendErrorDirectoriesRef.current = navigation.directories;
  }, [navigation.directories, navigation.threads]);
  useNavigationReadErrorNotices({
    admissionError: navigation.pagedNavigation.admissionError,
    resources: navigation.pagedNavigation.resources,
    instances: federationMachines,
  }, dispatchAppNotice);
  /* Incident-notice inputs the live notification handler reads without
     re-subscribing: which thread is on screen, whether the operator has
     pricing display on, and the loaded thread's usage rows. */
  useEffect(() => {
    showIncidentCostRef.current =
      (settings.snapshot?.experimental.threadPricingSummary?.value ?? true)
      && (
        (settings.snapshot?.experimental.threadPricingDisplayUsd?.value ?? true)
        || (settings.snapshot?.experimental.threadPricingDisplayCodexCredits
          ?.value ?? false)
      );
  }, [settings.snapshot?.experimental]);
  useEffect(() => {
    largeOutputThresholdCharsRef.current = toolOutputWarningChars(
      settings.snapshot?.general.toolOutputAlerts
        ?.repeatedLargeOutputMinimumPercent.value
        ?? DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT
          .repeatedLargeOutputMinimumPercent,
    );
  }, [settings.snapshot?.general.toolOutputAlerts]);
  const { windowFederationTarget, windowBackendSummaries, backendSummaries } = useShellBackendSummaries(
    desktopApi, normalAppEnabled, activeFederationTarget, remoteReadsSuspended, !sidebarHidden,
  );
  const remoteSidebarBackends = useSidebarOwnerBackends(desktopApi, windowThreads, {
    enabled: normalAppEnabled,
    windowInstanceId: windowFederationTarget?.instanceId,
  });
  const startupBackend = useMemo(
    () => resolveNewThreadBackend(backendSummaries.backends),
    [backendSummaries.backends],
  );
  const refreshAcpAgents = backendSummaries.refreshAcpAgents;
  const refreshSelectedAcpProvider = useCallback(
    async (
      backend: AppServerBackendKind,
    ) => {
      if (!backend.startsWith("acp:")) {
        return undefined;
      }
      const refreshedBackends = await refreshAcpAgents();
      return refreshedBackends.find((candidate) => candidate.kind === backend);
    },
    [refreshAcpAgents],
  );
  const pullRequests = usePullRequestRefresh({
    desktopApi,
    onRefreshNavigation: navigation.refreshThreadMetadata,
    selectedThread: navigation.selectedThread,
  });
  const gitWorkingState = useThreadGitWorkingStateRefresh({
    desktopApi,
    selectedThread: navigation.selectedThread,
  });
  // Browser-style back/forward across threads, project launchpads, and the
  // search view. Settings and Automations stay untracked because they're
  // modal-ish chrome. Search query/results live up here so Back lands on a
  // still-populated results list after opening a result unmounts the panel.
  const threadSearchState = useThreadSearchPanelState();
  const searchedThread = selectedThreadFederationTarget && isRemoteFederationTarget(selectedThreadFederationTarget)
    ? undefined : navigation.selectedThread;
  const projectSearchFiles = {
    thread: searchedThread
      ? { backend: searchedThread.source, threadId: searchedThread.id, title: searchedThread.title } : undefined,
    editorApplication: resolvePreferredEditor(applications),
  };
  // Setup progress replaces a creation's object many times a second. Read
  // only the fields history uses, so those updates do not touch history.
  const selectedPendingThreadStart = navigation.pendingThreadStartRows.find(
    (creation) => creation.selectionKey === navigation.selectedItemKey,
  );
  const selectedStartingCreation = selectedPendingThreadStart ?? navigation.pendingLaunchpadCreations.find(
    (creation) => creation.selectionKey === navigation.selectedItemKey,
  );
  const selectedStartingCreationId = selectedStartingCreation?.operationId;
  const ownerReportedStart = selectedPendingThreadStart !== undefined;
  const selectedStartingDirectoryKey = selectedStartingCreation?.directoryKey;
  const selectedStartingLabel = selectedStartingCreation
    ? pendingThreadTitleLine(selectedStartingCreation.title) || "New thread"
    : undefined;
  const historyLocation = useMemo<NavigationHistoryLocation | undefined>(() => {
    if (mainView === "search") {
      return { view: "search", label: "Search" };
    }
    if (mainView === "thread" && (navigation.selectedLaunchpad || selectedStartingCreationId !== undefined)) {
      // A peer's launchpad session is keyed by the peer's own directory key,
      // which only that peer can reopen, so its entry names the machine.
      // Sub-thread launchpads aimed at a peer live in this window's own
      // launchpad table and restore by key like any local launchpad.
      const peerTarget = navigation.selectedFederatedLaunchpadTarget;
      if (selectedStartingCreationId !== undefined && selectedStartingDirectoryKey !== undefined) {
        // A submitted launchpad is a thread on its way, not the directory's
        // draft: history follows it to the thread it becomes.
        return {
          view: "starting",
          creationId: selectedStartingCreationId,
          directoryKey: selectedStartingDirectoryKey,
          ...(ownerReportedStart ? { ownerReported: true } : {}),
          ...(peerTarget ? { instanceId: peerTarget.instanceId } : {}),
          ...(selectedStartingLabel ? { label: selectedStartingLabel } : {}),
        };
      }
      if (!navigation.selectedLaunchpad) return undefined;
      const peerLabel = peerTarget
        ? newThreadFederationTargets.find((target) =>
          target.instanceId === peerTarget.instanceId)?.label
          ?? peerTarget.instanceId
        : undefined;
      return {
        view: "launchpad",
        directoryKey: navigation.selectedLaunchpad.directoryKey,
        ...(peerTarget ? { instanceId: peerTarget.instanceId } : {}),
        label: `New thread in ${navigation.selectedLaunchpad.directoryLabel}${
          peerLabel ? ` on ${peerLabel}` : ""
        }`,
      };
    }
    if (mainView === "thread" && navigation.selectedThreadKey) {
      // The detail can still be the previous thread's for a render after
      // the key moves; its title must not name this entry.
      const selected = navigation.selectedThread;
      const title = selected
        && threadSummaryIdentityKey(selected) === navigation.selectedThreadKey
        ? selected.title
        : undefined;
      return {
        view: "thread",
        threadKey: navigation.selectedThreadKey,
        ...(title ? { label: title } : {}),
      };
    }
    return undefined;
  }, [
    mainView,
    navigation.selectedFederatedLaunchpadTarget,
    navigation.selectedLaunchpad,
    navigation.selectedThread,
    navigation.selectedThreadKey,
    newThreadFederationTargets,
    ownerReportedStart,
    selectedStartingCreationId,
    selectedStartingDirectoryKey,
    selectedStartingLabel,
  ]);
  // Keyed by what history reads, for the same reason as above.
  const historyStartingThreadsSignature = JSON.stringify(
    [...navigation.pendingLaunchpadCreations, ...navigation.pendingThreadStartRows].map((creation) =>
      [creation.operationId, creation.threadKey ?? null]),
  );
  const historyStartingThreads = useMemo(
    () => new Map(
      (JSON.parse(historyStartingThreadsSignature) as [string, string | null][])
        .map(([creationId, threadKey]) => [creationId, threadKey ?? undefined] as const),
    ),
    [historyStartingThreadsSignature],
  );
  const showThread = navigation.showThread;
  const selectDirectoryLaunchpad = navigation.selectDirectoryLaunchpad;
  const postOnboardingLaunchpad = usePostOnboardingLaunchpad({
    desktopApi,
    navigation,
    backendSummaries,
    startupBackend,
    onboardingCompleted: settings.snapshot?.onboarding?.completed.value,
    onboardingOpen,
    mainView,
    remoteReadsSuspended,
    launchpadConnectionsDock,
    launchpadConnectionsDockExplicit,
    settingsFailed: Boolean(settings.error),
    onShowThreadView: () => setMainView("thread"),
    setNoAgentLanding,
    showAppNotice,
    dismissAppNotice,
    openSettingsSection,
    onRunSetup: () => setOnboardingOpen("replay"),
  });
  const queueMessageLinkRequest = useCallback((request: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    instanceId?: FederationInstanceId;
    messageId?: string;
    threadId: string;
  }): void => {
    const target = request.federationTarget
      ?? (request.instanceId
        ? { scope: "remote" as const, instanceId: request.instanceId }
        : readRendererFederationTarget());
    setMessageLinkRequest(request.messageId
      ? {
          messageId: request.messageId,
          nonce: ++messageLinkNonceRef.current,
          threadKey: target && isRemoteFederationTarget(target)
            ? federatedThreadIdentityKey({
                backend: request.backend,
                target,
                threadId: request.threadId,
              })
            : buildThreadIdentityKey(request.backend, request.threadId),
        }
      : undefined);
  }, []);
  // A remote thread link joins the main window's local list before opening,
  // matching Cmd+K federated results. A separate chip action owns the
  // instance-wide remote viewer window, so an ordinary click stays here.
  const showThreadFromLink = useCallback(
    (request: {
      backend: AppServerBackendKind;
      instanceId?: FederationInstanceId;
      instanceLabel?: string;
      inThreadList?: boolean;
      messageId?: string;
      threadId: string;
    }): void => {
      if (request.instanceId) {
        const windowTarget = readRendererFederationTarget();
        if (windowTarget?.instanceId !== request.instanceId) {
          const target = {
            scope: "remote" as const,
            instanceId: request.instanceId,
          };
          // A remote viewer is already scoped to another owner. Keep its
          // cross-instance navigation window-scoped; viewer-owned local pins
          // belong to the unscoped main window only.
          if (windowTarget) {
            void desktopApi?.openFederationWindow?.({
              target,
              initialThread: {
                backend: request.backend,
                ...(request.messageId ? { messageId: request.messageId } : {}),
                target,
                threadId: request.threadId,
              },
            });
            return;
          }
          queueMessageLinkRequest(request);
          if (request.inThreadList) {
            setMainView("thread");
            void showThread({
              backend: request.backend,
              federationTarget: target,
              threadId: request.threadId,
            });
            return;
          }
          void (async () => {
            try {
              await desktopApi?.addRemoteThreadPin?.({
                ref: {
                  backend: request.backend,
                  target,
                  threadId: request.threadId,
                },
                instanceLabel: request.instanceLabel,
              });
            } catch (error) {
              console.warn("Adding the remote thread to this PwrAgent failed.", error);
              return;
            }
            setMainView("thread");
            await showThread({
              backend: request.backend,
              federationTarget: target,
              threadId: request.threadId,
            });
          })();
          return;
        }
      }
      queueMessageLinkRequest(request);
      setMainView("thread");
      void showThread({
        backend: request.backend,
        ...(request.instanceId
          ? {
              federationTarget: {
                scope: "remote" as const,
                instanceId: request.instanceId,
              },
            }
          : {}),
        threadId: request.threadId,
      });
    },
    [desktopApi, queueMessageLinkRequest, setMainView, showThread],
  );
  const openRemoteViewerFromLink = useCallback(
    (request: {
      backend: AppServerBackendKind;
      instanceId: FederationInstanceId;
      messageId?: string;
      threadId: string;
    }): void => {
      const target = {
        scope: "remote" as const,
        instanceId: request.instanceId,
      };
      void desktopApi?.openFederationWindow?.({
        target,
        initialThread: {
          backend: request.backend,
          ...(request.messageId ? { messageId: request.messageId } : {}),
          target,
          threadId: request.threadId,
        },
      });
    },
    [desktopApi],
  );
  const restoreHistoryLocation = useCallback(
    (location: NavigationHistoryLocation): void => {
      if (location.view === "search") {
        setMainView("search");
        return;
      }
      setMainView("thread", () => {
        if (location.view === "starting") {
          const creations = location.ownerReported ? navigation.pendingThreadStartRows : navigation.pendingLaunchpadCreations;
          const creation = creations.find((candidate) => candidate.operationId === location.creationId);
          if (creation) {
            navigation.selectPendingLaunchpad(creation.selectionKey);
            return;
          }
          if (location.ownerReported) return;
        }
        if (location.view === "launchpad" || location.view === "starting") {
          if (location.instanceId) {
            const peer = newThreadFederationTargets.find((target) =>
              target.instanceId === location.instanceId);
            void navigation.restoreFederatedLaunchpad(
              { scope: "remote", instanceId: location.instanceId },
              location.directoryKey,
              {
                offline: peer?.availability === "offline",
                ...(peer ? { targetLabel: peer.label } : {}),
              },
            );
            return;
          }
          selectDirectoryLaunchpad(location.directoryKey);
          return;
        }
        const ref = navigationIdentityFromThreadKey(location.threadKey);
        if (ref) void navigation.showThread({ backend: ref.backend, threadId: ref.threadId,
          federationTarget: ref.ownerInstanceId ? { scope: "remote", instanceId: ref.ownerInstanceId } : undefined });
      });
    },
    [navigation, newThreadFederationTargets, selectDirectoryLaunchpad, setMainView],
  );
  // Loaded pages cannot prove deletion; explicit archive identities can.
  const history = useNavigationHistory({
    current: historyLocation,
    restore: restoreHistoryLocation,
    archivedThreadKeys: navigation.archivedThreadKeys,
    startingThreads: historyStartingThreads,
  });
  useHistoryNavHotkeys({ onBack: history.goBack, onForward: history.goForward });
  useLensHotkeys({
    browseMode: navigation.browseMode,
    onBrowseModeChange: navigation.setBrowseMode,
    threadLensesEmpty: navigation.threadLensesEmpty,
    onOpenDirectoryFilter: () => {
      if (navigation.browseMode !== "directories") {
        navigation.setBrowseMode("directories");
      }
      setDirectoryFilterDialogRequest((count) => count + 1);
    },
    onOpenAllMachines: () => {
      void desktopApi?.openAllMachinesWindow?.();
    },
  });
  // ⌘⇧F / ⌃⇧F opens the global thread search screen; ⌘F is the focus-sensitive
  // context find; ⌘K always lands on the thread-list quick search.
  useFindHotkeys({
    onOpenSearch: toggleGlobalThreadSearch,
    onFind: () => {
      // The thread-list quick search claims ⌘F while the sidebar is focused;
      // anywhere else ⌘F finds within the open thread. Focus decides — which is
      // precisely why ⌘K exists: reaching for the thread list from inside a
      // thread would otherwise open the in-thread find.
      // Settings has its own search; ⌘F there always means that.
      const active = document.activeElement as HTMLElement | null;
      if (mainView !== "settings" && active?.closest(".sidebar")) {
        threadJump.openJump();
        return;
      }
      if (mainView === "thread") setManualFindOpen(true);
      // Re-arm focus: a second ⌘F with the bar already open (operator clicked
      // into the transcript, then reached back for find) must put the caret
      // back in the field, the way a browser's find does. Settings reads the
      // same bump as "focus the search"; outside both, nothing listens.
      setFindFocusNonce((nonce) => nonce + 1);
    },
    // ⌘K toggles, like ⌘⇧F toggles the search screen: pressing it again backs
    // out of a jump you didn't mean to start, without reaching for Escape.
    onThreadJump: threadJump.toggleJump,
  });
  // Manual find is per-thread chrome: drop it when the operator leaves the
  // thread view or switches threads. The deep-link find (findRequest) closes
  // on its own — it's keyed to its target thread (see `threadFindOpen`).
  useEffect(() => {
    if (mainView !== "thread") {
      setManualFindOpen(false);
      setFindRequest(undefined);
    }
  }, [mainView]);
  // Manual find doesn't follow a thread switch. A deep-link find DOES follow to
  // its target thread — but once the operator navigates away from that target,
  // clear the request so returning to the thread later doesn't silently
  // re-open find with the stale query.
  const deepLinkLandedRef = useRef(false);
  useEffect(() => {
    setManualFindOpen(false);
    if (!findRequest) {
      deepLinkLandedRef.current = false;
      return;
    }
    if (navigation.selectedThreadKey === findRequest.threadKey) {
      deepLinkLandedRef.current = true;
    } else if (deepLinkLandedRef.current) {
      setFindRequest(undefined);
    }
  }, [navigation.selectedThreadKey, findRequest]);
  // Find bar is open for a manual ⌘F, or for a search deep-link while its
  // target thread is the one on screen.
  const deepLinkFindActive =
    findRequest !== undefined &&
    findRequest.threadKey === navigation.selectedThreadKey;
  const threadFindOpen = manualFindOpen || deepLinkFindActive;
  const threadFindInitialQuery = deepLinkFindActive ? findRequest.query : undefined;
  const threadFindTurnId = deepLinkFindActive ? findRequest.turnId : undefined;
  const historyNav: HistoryNavControls = useMemo(
    () => ({
      canGoBack: history.canGoBack,
      canGoForward: history.canGoForward,
      ...(history.backLabel ? { backLabel: history.backLabel } : {}),
      ...(history.forwardLabel ? { forwardLabel: history.forwardLabel } : {}),
      onBack: history.goBack,
      onForward: history.goForward,
    }),
    [history],
  );
  const selectedQueue = useIndependentQueueProjection({
    composerDraftStore,
    desktopApi,
    selectedThread: navigation.selectedThread,
    federationTarget: activeFederationTarget,
  });
  const scheduledActionProjectionSources = useMemo(
    () => readRendererFederationTarget()
      ? [{
          federationTarget: activeFederationTarget,
          suspended: remoteReadsSuspended,
        }]
      : [
          { federationTarget: undefined },
          ...scheduledActionFederationTargets.map((federationTarget) => ({
            federationTarget,
          })),
        ],
    [
      activeFederationTarget,
      remoteReadsSuspended,
      scheduledActionFederationTargets,
    ],
  );
  const refreshReplyNavigation = useEventCallback(() => navigation.refresh("action/reply-refresh"));

  useScheduledThreadActionProjection({
    composerDraftStore,
    desktopApi,
    onThreadLifecycleChanged: navigation.refresh,
    sources: scheduledActionProjectionSources,
  });
  // Replying is what clears unread on the Attention lens, where focusing a
  // thread deliberately does not. Harmless elsewhere: every other lens has
  // already marked the thread seen on focus by the time a reply lands. Shared
  // by every surface that can send on the operator's behalf — the composer
  // (send and steer) and the deferred release of a turn they queued earlier.
  const handleUserRepliedToThread = useEventCallback((thread: NavigationThreadSummary) => {
    void navigation.markThreadsSeen([thread]);
  });
  const reportUserRepliedToThread = desktopApi?.markThreadSeen
    ? handleUserRepliedToThread
    : undefined;
  useQueuedTurnRelease({
    backends: backendSummaries.backends,
    composerDraftStore,
    desktopApi,
    onUserRepliedToThread: reportUserRepliedToThread,
    selectedThread: navigation.selectedThread,
  });
  // Per-thread "Scheduled"/"Queued" chip state, derived from the same
  // queued-turn store useQueuedTurnRelease drains. Keyed by thread identity
  // key so it threads down beside approvalRequestThreadKeys.
  const queuedMessageThreadKeys = useThreadQueuedMessageIndicators({
    composerDraftStore,
    threads: windowThreads,
  });
  // Per-thread "Draft" chip state and the Drafts lens's population, from the
  // same store. Local to this window by design — see useThreadDraftIndicators.
  const draftThreadKeys = useThreadDraftIndicators({
    composerDraftStore,
    threads: windowThreads,
  });
  const unassignedThreadDraftCount = useUnassignedThreadDraftCount(composerDraftStore);
  const mountedTodoThreadKeys = useMemo(() => navigation.threads.filter((thread) => thread.federation)
    .map(threadSummaryIdentityKey).sort().join("\n"), [navigation.threads]);
  // A viewer window shows one owner and mounts nothing. Every row there is
  // the owner's, so a row change must not take a new To-do snapshot.
  const selectedTodoThread = navigation.selectedThread;
  const selectedTodoTarget = selectedTodoThread?.federation?.ref.target;
  const threadTodoController = useThreadTodos(desktopApi,
    readRendererFederationTarget() ? "" : mountedTodoThreadKeys,
    !readRendererFederationTarget() && selectedTodoThread && selectedTodoTarget?.scope === "remote"
      ? { backend: selectedTodoThread.source, threadId: selectedTodoThread.id, federationTarget: selectedTodoTarget }
      : undefined);
  const operatorRequests = useOperatorQueue(desktopApi, windowFederationTarget, liveFederationHealth);
  // Providers with threads, from the directory index that counts them all.
  // Keyed by the joined list so a refreshed page keeps one array identity.
  // Each row names a Codex model provider from its owner's catalog.
  const threadProviderCatalogs = useThreadProviderCatalogs(
    windowBackendSummaries.backends,
    remoteSidebarBackends,
    windowFederationTarget?.scope === "remote" ? windowFederationTarget.instanceId : undefined,
  );
  const directoryIndexCounts = navigation.pagedNavigation.resources.get("directory-index")?.state.page?.counts;
  const threadProviders = useStableThreadProviders(
    directoryIndexCounts?.providers ?? directoryIndexCounts?.backends,
  );
  const { titles: localThreadTitles, projects: localThreadProjects } = useThreadTitlesAndProjects(navigation.threads);
  // What the selected thread shows is on screen: its cards in the stack and
  // its waits in the transcript. Marked only while the window has focus, so
  // a thread left selected behind another app still counts what arrives.
  const markOperatorItemsSeen = operatorRequests.markSeen;
  const selectedThreadKey = mainView === "thread" ? navigation.selectedThreadKey : undefined;
  const selectedOpenTodos = selectedThreadKey
    ? threadTodoController.openByThreadKey.get(selectedThreadKey)
    : undefined;
  const selectedWaits = selectedThreadKey
    ? operatorRequests.waitsByThreadKey.get(selectedThreadKey)
    : undefined;
  useEffect(() => {
    const keys = [
      ...(selectedOpenTodos ?? []).map((todo) => operatorTodoItemKey(todo.id)),
      ...(selectedWaits ?? []).map((wait) => wait.key),
    ];
    if (keys.length === 0) return;
    const mark = (): void => {
      if (document.hasFocus()) markOperatorItemsSeen(keys);
    };
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [markOperatorItemsSeen, selectedOpenTodos, selectedWaits]);
  // A pending approval in a thread off screen gets a durable card. Hiding
  // it only closes the card; the request stays in its thread and To-dos.
  // One lookup for every surface that names a wait's thread.
  const waitThreadTitle = useCallback(
    (threadKey: string, title?: string) => localThreadTitles.get(threadKey)
      ?? operatorRequests.waitsByThreadKey.get(threadKey)?.[0]?.threadTitle
      ?? title
      ?? "Untitled thread",
    [localThreadTitles, operatorRequests.waitsByThreadKey],
  );
  const reviewApprovalNotice = useCallback((wait: OperatorWait): void => {
    showThreadFromLink({
      backend: wait.backend,
      threadId: wait.threadId,
      ...(wait.federationTarget ? { instanceId: wait.federationTarget.instanceId } : {}),
    });
  }, [showThreadFromLink]);
  const submitServerRequest = desktopApi?.submitServerRequest;
  const refreshOperatorRequests = operatorRequests.refresh;
  // One answer path for the To-dos rows and the approval notices. It reads
  // the owner queue once the answer is taken: a peer's change event can be
  // lost, and the read is what tells a surface the request is still open.
  const respondToOperatorWait = useCallback(async (
    wait: OperatorWait,
    response: SubmitServerRequestRequest["response"],
  ): Promise<void> => {
    const request = wait.request;
    if (!request || !submitServerRequest) {
      throw new Error("This request can only be answered in its thread.");
    }
    await submitServerRequest({
      backend: wait.backend,
      threadId: wait.threadId,
      federationTarget: wait.federationTarget,
      turnId: typeof request.params.turnId === "string" ? request.params.turnId : undefined,
      requestId: request.params.requestId,
      response,
    });
    await refreshOperatorRequests();
  }, [refreshOperatorRequests, submitServerRequest]);
  const approvalNotices = useApprovalNotices({
    waits: operatorRequests.waits,
    ciApprovalTodos: threadTodoController.openTodos,
    reviewCiDeployment: threadTodoController.reviewCiDeployment,
    runningTodoIds: threadTodoController.runningIds,
    selectedThreadKey,
    threadTitleForKey: waitThreadTitle,
    onReview: reviewApprovalNotice,
    onReviewThread: showThreadFromLink,
    ...(submitServerRequest ? { respond: respondToOperatorWait } : {}),
  });
  const monitorWakeNotices = useJobMonitorWakeNotices(desktopApi, showAppNotice);
  // The durable notice stack: approvals and requests, agent notices, then the rest.
  const agentNotices = useAgentNotificationsSurface(
    desktopApi, localThreadTitles, showThreadFromLink, showAppNotice,
    useOperatorQueueNotices(approvalNotices, operatorRequests, props.settings, waitThreadTitle, reviewApprovalNotice),
    monitorWakeNotices, appNotices.durable,
  );
  const listThreadTodos = desktopApi?.listThreadTodos;
  const listThreadTodoProjects = desktopApi?.listThreadTodoProjects;
  const setThreadTodoProject = desktopApi?.setThreadTodoProject;
  // Its own memo: the card's menu refetches when this object changes, and
  // the to-dos view below rebuilds on every card change.
  const todoProjectMenu = useMemo<ThreadTodoProjectMenu | undefined>(
    () => listThreadTodoProjects && setThreadTodoProject
      ? {
          list: async (todo) => (await listThreadTodoProjects({ federationTarget: todo.federationTarget })).projects,
          set: async (todo, projectKey) =>
            (await setThreadTodoProject({ id: todo.id, projectKey })).todo,
        }
      : undefined,
    [listThreadTodoProjects, setThreadTodoProject],
  );
  const configuredMergeMethod = props.settings.snapshot?.git?.defaultMergeMethod?.value;
  // Every machine a handoff card can name: the new-thread machine chip's
  // peers with their state, the window's owner included so a card it owns
  // can name it. The dispatch picker leaves offline peers out.
  const todoHandoffInstances = useMemo(
    () => federationMachines.map((target) => ({
      instanceId: target.instanceId,
      label: target.shortLabel ?? target.label,
      availability: target.availability,
      dispatchTarget: liveFederationHealth?.peers.find((peer) => peer.id === target.instanceId)
        ?.capabilities.includes("thread_todo_dispatch_target") === true,
      messageTarget: liveFederationHealth?.peers.find((peer) => peer.id === target.instanceId)
        ?.capabilities.includes("thread_todo_message") === true,
      startFromMessage: liveFederationHealth?.peers.find((peer) => peer.id === target.instanceId)
        ?.capabilities.includes("thread_todo_start_from_message") === true,
      placement: liveFederationHealth?.peers.find((peer) => peer.id === target.instanceId)
        ?.capabilities.includes("thread_todo_placement") === true,
      placementSibling: liveFederationHealth?.peers.find((peer) => peer.id === target.instanceId)
        ?.capabilities.includes("thread_todo_placement_sibling") === true,
      access: liveFederationHealth?.peers.find((peer) => peer.id === target.instanceId)
        ?.capabilities.includes("thread_todo_access") === true,
    })),
    [federationMachines, liveFederationHealth],
  );
  // The gateway stays a destination even when this window views a peer.
  // The card's owner, carried by its id, remains the default start target.
  const todoLocalMachine = useMemo(
    () => ({
      ...(liveFederationHealth?.instanceId ? { instanceId: liveFederationHealth.instanceId } : {}),
      label: federationLocalDisplayLabel(liveFederationHealth),
    }),
    [liveFederationHealth],
  );
  // A handoff card asking for Full Access passes the same confirmation as
  // every other escalation: the agent proposed the mode, the operator has
  // not chosen it yet.
  const {
    fullAccessRiskDialog: todoFullAccessRiskDialog,
    gateRun: gateTodoRun,
  } = useThreadTodoFullAccessGate({
    desktopApi,
    dismissed: settings.snapshot?.experimental.fullAccessRiskWarningDismissed.value ?? false,
    onDismiss: () => handleDismissFullAccessRiskWarning(),
  });
  // The thread on screen, read by the To-dos panel's jumps without
  // rebuilding the panel's view on every selection.
  const selectedThreadKeyRef = useRef(navigation.selectedThreadKey);
  useEffect(() => {
    selectedThreadKeyRef.current = navigation.selectedThreadKey;
  }, [navigation.selectedThreadKey]);
  // A thread row's to-do chip: open the thread as its row would, then show
  // its cards, in the rail's To-dos panel when that is open, else as the
  // transcript's stack, expanded.
  const [threadTodoRevealRequest, setThreadTodoRevealRequest] = useState<ThreadTodoRevealRequest>();
  const selectThreadNavigation = navigation.selectThread;
  const openStackRail = useCallback((thread: NavigationThreadSummary) => {
    setMainView("thread");
    if (threadSummaryIdentityKey(thread) !== selectedThreadKeyRef.current) selectThreadNavigation(thread);
    setContextRailPinnedPersisted(true);
    setActiveContextTabPersisted("prs");
  }, [selectThreadNavigation, setActiveContextTabPersisted, setContextRailPinnedPersisted, setMainView]);
  const showStackThread = navigation.showThread;
  const stackNavigation = useMemo(() => ({
    findThread: createStackThreadFinder(windowThreads),
    openThread: (owner: NavigationThreadSummary, key: string) => {
      const target = parseThreadIdentityKey(key);
      if (!target) return;
      setMainView("thread");
      void showStackThread({
        backend: target.backend,
        threadId: target.threadId,
        federationTarget: owner.federation?.ref.target ?? readRendererFederationTarget(),
      }).catch((error) => console.warn("Opening the stack thread failed.", error));
    },
  }), [setMainView, showStackThread, windowThreads]);
  // A request whose thread never came on screen must not fire when the
  // operator opens that thread some other way later.
  useEffect(() => {
    const selected = navigation.selectedThreadKey;
    setThreadTodoRevealRequest((current) =>
      current && selected && current.threadKey !== selected ? undefined : current);
  }, [navigation.selectedThreadKey]);
  // The To-dos panel's rows and the sidebar's Question chip both open here.
  const openOperatorWait = useCallback((wait: OperatorWait) => {
    // A question opens on its card, as a message link does.
    const messageId = wait.question?.messageId;
    if (messageId && wait.threadKey === selectedThreadKeyRef.current) {
      // Already selected: scroll only. Selecting it again would refresh
      // its git status and clear its errors for nothing. The chip is
      // reachable from Search, so bring the thread view back too.
      queueMessageLinkRequest({ backend: wait.backend, threadId: wait.threadId, messageId, instanceId: wait.federationTarget?.instanceId });
      setMainView("thread");
      return;
    }
    showThreadFromLink({
      backend: wait.backend,
      threadId: wait.threadId,
      ...(messageId ? { messageId } : {}),
      ...(wait.federationTarget ? { instanceId: wait.federationTarget.instanceId } : {}),
    });
  }, [queueMessageLinkRequest, setMainView, showThreadFromLink]);
  const openTodoReview = useCallback((todo: ThreadTodo) => {
    const threadKey = threadTodoThreadKey(todo);
    const instanceId = todo.federationTarget?.instanceId;
    const selectedAtClick = selectedThreadKeyRef.current;
    void readReviewTranscriptEntryId(desktopApi, todo)
      .catch(() => undefined)
      .then((messageId) => {
        // The operator went elsewhere while the owner answered.
        if (selectedThreadKeyRef.current !== selectedAtClick) return;
        // On screen already: never select it again, which would refresh its
        // git status and clear its errors. Scroll when there is an entry.
        if (threadKey === selectedThreadKeyRef.current) {
          if (messageId) {
            queueMessageLinkRequest({ backend: todo.backend, threadId: todo.threadId, messageId, instanceId });
          }
          setMainView("thread");
          return;
        }
        showThreadFromLink({
          backend: todo.backend,
          threadId: todo.threadId,
          ...(messageId ? { messageId } : {}),
          ...(instanceId ? { instanceId } : {}),
        });
      });
  }, [desktopApi, queueMessageLinkRequest, setMainView, showThreadFromLink]);
  const operatorWaitsContext = useMemo(
    () => operatorRequests.ready ? {
      waitsByThreadKey: operatorRequests.waitsByThreadKey,
      seenKeys: operatorRequests.seenKeys,
      openWait: openOperatorWait,
    } : undefined,
    [openOperatorWait, operatorRequests.ready, operatorRequests.waitsByThreadKey, operatorRequests.seenKeys],
  );
  const offscreenQuestionAnswers = useOffscreenQuestionAnswers({
    submitThreadReply: desktopApi?.submitThreadReply,
    findThread: (threadKey) => windowThreads.find((candidate) =>
      threadSummaryIdentityKey(candidate) === threadKey),
    onUserRepliedToThread: reportUserRepliedToThread,
  });
  const todoStaleness = useThreadTodoStaleness(
    navigation.threads,
    threadTodoController.openTodos,
    threadTodoController.openByThreadKey,
  );
  // A thread row's to-do/items chip: open the thread as its row would, then
  // show its items — in the rail's To-dos panel when it is already open or
  // when the thread has waits/questions or no active stack cards, else in the
  // transcript's stack, expanded.
  const revealThreadTodos = useEventCallback((thread: NavigationThreadSummary) => {
    const threadKey = threadSummaryIdentityKey(thread);
    const waitCount = operatorRequests.waitsByThreadKey.get(threadKey)?.length ?? 0;
    const activeTodoCount = todoStaleness.activeOpenByThreadKey.get(threadKey)?.length ?? 0;
    const target = resolveThreadTodoRevealTarget({
      contextRailPinned,
      activeContextTab,
      waitCount,
      activeTodoCount,
    });
    setThreadTodoRevealRequest({ threadKey, target });
    setMainView("thread");
    if (target === "rail") {
      if (!contextRailPinned) setContextRailPinnedPersisted(true);
      if (activeContextTab !== "todos") setActiveContextTabPersisted("todos");
    }
    // Already selected: selecting it again would refresh its git status
    // and clear its errors for nothing.
    if (threadKey !== selectedThreadKeyRef.current) selectThreadNavigation(thread);
  });
  const inboxFleet = useInboxFleet(desktopApi, windowFederationTarget, liveFederationHealth, todoHandoffInstances);
  const threadTodosView = useMemo<ThreadTodosView | undefined>(() => {
    if (!listThreadTodos) return undefined;
    const showTodoThread = (todo: ThreadTodo): void => {
      showThreadFromLink({
        backend: todo.backend,
        threadId: todo.threadId,
        ...(todo.federationTarget ? { instanceId: todo.federationTarget.instanceId } : {}),
      });
    };
    // Settings is the live source for the default, so the button relabels
    // as soon as it changes there rather than on the next card change.
    const mergeMethods = threadTodoController.mergeMethods || configuredMergeMethod
      ? {
          defaultMethod: configuredMergeMethod
            ?? threadTodoController.mergeMethods?.defaultMethod
            ?? DEFAULT_THREAD_TODO_MERGE_METHOD,
          byProject: threadTodoController.mergeMethods?.byProject ?? {},
        }
      : undefined;
    return {
      open: threadTodoController.openTodos,
      openByThreadKey: threadTodoController.openByThreadKey,
      revision: threadTodoController.revision,
      runningIds: threadTodoController.runningIds,
      mergeMethods,
      instances: todoHandoffInstances,
      localMachine: todoLocalMachine,
      ...(todoProjectMenu ? { projectMenu: todoProjectMenu } : {}),
      threadTitle: (todo) =>
        localThreadTitles.get(threadTodoThreadKey(todo))
          ?? todo.threadTitle
          ?? "Untitled thread",
      resolve: (todo, status, resolution, options) =>
        threadTodoController.resolve(todo.id, status, resolution, options),
      resolveBatch: (items) => threadTodoController.resolveBatch(items),
      threadStalenessByKey: todoStaleness.threadStalenessByKey,
      keepActiveIds: todoStaleness.keepActiveIds,
      keepActive: todoStaleness.markKeepActive,
      staleIds: todoStaleness.staleIds,
      staleEntries: todoStaleness.staleEntries,
      setItemChecked: (todo, itemId, checked) =>
        threadTodoController.setItemChecked(todo.id, itemId, checked),
      run: (todo, requested, hooks) => {
        const options = withSeenExecutionMode(todo, requested);
        const runAndMount = () => runThreadTodoAndMountStarted(
          () => threadTodoController.runAction(todo.id, options),
          desktopApi,
          {
            localInstanceId: todoLocalMachine.instanceId,
            windowOwnerInstanceId: readRendererFederationTarget()?.instanceId,
            // The full label, as every other mount of that owner stores it.
            instanceLabel: (instanceId) =>
              federationMachines.find((machine) => machine.instanceId === instanceId)?.label,
          },
        );
        return gateTodoRun(todo, options, () => {
          hooks?.onBegin?.();
          return runAndMount();
        });
      },
      reviewCiDeployment: (todo, approval) => threadTodoController.reviewCiDeployment(todo, approval),
      openThread: (todo) => showTodoThread(todo),
      openReview: openTodoReview,
      openStartedThread: (todo) => {
        const started = todo.startedThread;
        if (!started) return;
        const instanceId = started.instanceId ?? todo.federationTarget?.instanceId;
        showThreadFromLink({
          backend: started.backend,
          threadId: started.threadId,
          ...(instanceId
            ? {
                instanceId,
                ...(started.instanceLabel ? { instanceLabel: started.instanceLabel } : {}),
              }
            : {}),
        });
      },
      listResolved: async () => {
        const response = await listThreadTodos({ status: "all" });
        // A failed or busy pinned owner travels beside the cards that did
        // load, so one owner never empties the list.
        return { todos: response.todos.filter((todo) => todo.status !== "open").sort(newestResolvedFirst),
          ...(response.errors?.length ? { errors: response.errors } : {}),
          ...(response.busyThreads?.length ? { busyThreads: response.busyThreads } : {}) };
      },
      queueError: [threadTodoController.error, operatorRequests.error].filter(Boolean).join("\n") || undefined,
      unavailableInstances: [...threadTodoController.unavailableInstances, ...operatorRequests.unavailableInstances],
      waits: operatorRequests.waits,
      waitsByThreadKey: operatorRequests.waitsByThreadKey,
      seenKeys: operatorRequests.seenKeys,
      markSeen: operatorRequests.markSeen,
      respond: respondToOperatorWait,
      dismissQuestion: operatorRequests.dismissQuestion,
      dismissedQuestionKeys: operatorRequests.dismissedQuestionKeys,
      openWait: openOperatorWait,
      ...offscreenQuestionAnswers,
      threadTitleForKey: waitThreadTitle,
      threadProjectForKey: (threadKey) => localThreadProjects.get(threadKey),
      fleet: inboxFleet,
    };
  }, [
    configuredMergeMethod,
    desktopApi,
    federationMachines,
    gateTodoRun,
    inboxFleet,
    listThreadTodos,
    localThreadProjects,
    localThreadTitles,
    offscreenQuestionAnswers,
    openOperatorWait,
    openTodoReview,
    operatorRequests,
    respondToOperatorWait,
    showThreadFromLink,
    threadTodoController,
    todoProjectMenu,
    todoHandoffInstances,
    todoStaleness,
    todoLocalMachine,
    waitThreadTitle,
  ]);
  // Fetch the boot info once at mount. Stable for the renderer's
  // lifetime — the main process records the decision before this
  // window opens, and graduating the bootstrap profile spawns a
  // fresh main window with its own boot decision.
  useEffect(() => {
    if (!desktopApi?.getBootInfo) return;
    let cancelled = false;
    void desktopApi.getBootInfo().then((info) => {
      if (!cancelled) setBootInfo(info);
    });
    return () => {
      cancelled = true;
    };
  }, [desktopApi]);
  useEffect(() => {
    if (
      threadViewReady ||
      mainView !== "thread" ||
      navigation.loading ||
      !navigation.loaded
    ) {
      return;
    }

    let timeoutId: number | undefined;
    let secondFrameId: number | undefined;
    const firstFrameId = window.requestAnimationFrame(() => {
      secondFrameId = window.requestAnimationFrame(() => {
        timeoutId = window.setTimeout(() => {
          setThreadViewReady(true);
        }, 0);
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrameId);
      if (secondFrameId !== undefined) {
        window.cancelAnimationFrame(secondFrameId);
      }
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }
    };
  }, [
    mainView,
    navigation.loaded,
    navigation.loading,
    threadViewReady,
  ]);
  useEffect(() => {
    if (!threadViewReady || ThreadViewComponent) {
      return;
    }

    let cancelled = false;
    desktopApi?.recordStartupProfileEvent?.("thread-view-import:start");
    void import("./features/thread-detail/ThreadView").then((module) => {
      desktopApi?.recordStartupProfileEvent?.("thread-view-import:end");
      if (!cancelled) {
        setThreadViewComponent(() => module.ThreadView);
      }
    }).catch((error) => {
      desktopApi?.recordStartupProfileEvent?.("thread-view-import:error", {
        error: error instanceof Error ? error.message : String(error),
      });
    });

    return () => {
      cancelled = true;
    };
  }, [ThreadViewComponent, desktopApi, threadViewReady]);
  const settingsDeepLink = useFederationPairingDeepLink(
    desktopApi,
    closeThreadJump,
    openSettingsSection,
    setProfileCreateRequested,
    isSettingsSection,
  );
  useEffect(() => {
    // View → Search Threads / View → Automations. The menu opens rather than
    // toggles: the row names a screen, so choosing it again keeps it up.
    if (!desktopApi?.onOpenMainViewRequested) {
      return;
    }
    return desktopApi.onOpenMainViewRequested((view) => {
      // The ⌘K palette sits above every screen, so it would cover either one.
      closeThreadJump();
      if (view === "automations") void desktopApi.openAutomationsWindow?.();
      else setMainView(view);
    });
  }, [closeThreadJump, desktopApi, setMainView]);
  useEffect(() => {
    if (!desktopApi?.onOpenNewThreadRequested) {
      return;
    }
    return desktopApi.onOpenNewThreadRequested(() => {
      setMainView("thread", () => void navigation.createThread());
    });
  }, [desktopApi, navigation, setMainView]);
  useEffect(() => {
    if (!desktopApi?.onShowThreadRequested) {
      return;
    }
    return desktopApi.onShowThreadRequested((request) => {
      setMainView("thread", () => {
        void (async () => {
          // Commands from agents and auxiliary windows can name a peer's
          // thread before this main window has mounted it.
          await ensureWindowThreadMounted(desktopApi, request, navigation.threads, Boolean(readRendererFederationTarget()));
          if (request.turnId) {
            setMessageLinkRequest({
              turnId: request.turnId, nonce: ++messageLinkNonceRef.current,
              threadKey: buildThreadIdentityKey(request.backend, request.threadId),
            });
          } else queueMessageLinkRequest(request);
          await navigation.showThread(request);
          if (request.focusDelegations) {
            notifyDelegationsFocus(buildThreadIdentityKey(request.backend, request.threadId));
          }
          // A command selecting the current thread still needs a fresh UI
          // acknowledgement; main must not accept a stale focus snapshot.
          setOperatorFocusPublishRevision((revision) => revision + 1);
        })().catch((error) => console.warn("Opening the requested thread failed.", error));
      });
    });
  }, [desktopApi, navigation, queueMessageLinkRequest, setMainView]);
  useEffect(() => {
    // Subscribe to Help → Replay Onboarding push from the menu. Forces
    // the wizard overlay open in "replay" mode — dismissal does NOT
    // touch `onboarding.completed`.
    if (!desktopApi?.onReplayOnboardingRequested) {
      return;
    }
    return desktopApi.onReplayOnboardingRequested(() => {
      void refreshProfiles().finally(() => {
        setOnboardingOpen("replay");
      });
    });
  }, [desktopApi, refreshProfiles]);
  useEffect(() => {
    // Auto-launch on the first snapshot where `completed === false`.
    // `autoOpenSeen` blocks re-opens after the user dismissed without
    // persisting (which can happen if they hit ESC). Once shown, the
    // wizard's Skip/Finish path writes `completed = true` and the
    // snapshot path stops triggering us on subsequent refreshes.
    const completed = settings.snapshot?.onboarding?.completed.value;
    if (
      completed === false &&
      onboardingOpen === null &&
      !autoOpenSeen
    ) {
      setOnboardingOpen("auto");
      setAutoOpenSeen(true);
    }
  }, [
    autoOpenSeen,
    onboardingOpen,
    settings.snapshot?.onboarding?.completed.value,
  ]);
  const loadThreadDetail = threadViewReady && mainView === "thread";
  const session = useThreadSessionState({
    desktopApi,
    retainedRemoteThreads: recentRemoteThreads,
    initialHistoryLimit: DEFAULT_INITIAL_THREAD_HISTORY_TURN_LIMIT,
    suspended: remoteReadsSuspended,
    thread: loadThreadDetail ? navigation.selectedThread : undefined,
  });
  const readOpenThreadContext = useOpenThreadContextReader(navigation.selectedThread, session.contextWindow);
  const skills = useThreadSkills({
    desktopApi,
    launchpad: navigation.selectedLaunchpad,
    thread: loadThreadDetail ? navigation.selectedThread : undefined,
  });
  const remoteSkillProfileOwner = navigation.selectedLaunchpad?.federationTarget?.scope === "remote"
    ? navigation.selectedLaunchpad.backend === "codex"
    : Boolean(loadThreadDetail && navigation.selectedThread?.federation
      && navigation.selectedThread.codexSkillProfile);
  const openProviderSettings = useCallback((focus?: string) => {
    openSettingsSection("models", focus);
  }, [openSettingsSection]);
  const openCodexSkillProfiles = useCallback(() => {
    openSettingsSection("models", "codex-skill-profiles");
  }, [openSettingsSection]);
  // Search and pending thread detail replace the slot. Keep the terminal
  // panels and their output subscriptions alive in the window.
  const terminals = useIntegratedTerminals(desktopApi);
  const terminalHost = useThreadTerminalHost();
  const terminalDock = useThreadTerminalDockSetting(settings);
  // Sidebar rows wear a terminal chip when a shell is alive for that thread —
  // without it, a collapsed terminal is unfindable from the thread list.
  const terminalThreadKeys = useMemo(
    () =>
      Object.fromEntries(
        [...terminals.liveThreadKeys].map((threadKey) => [threadKey, true]),
      ),
    [terminals.liveThreadKeys],
  );
  // Window-level masthead actions (Automations / Settings / New Thread).
  // Shared by the sidebar masthead's home (AppTitleBar on Windows) and the
  // thread-header relocation when the sidebar is hidden on macOS/Linux.
  const addProjectDirectory = async (): Promise<void> => {
    setMainView("thread");
    // The hidden-sidebar masthead is the only visible home for this action in
    // that layout. Restore the sidebar before opening the picker so either the
    // newly registered directory or a validation error has a visible result.
    if (sidebarHidden) {
      setSidebarHiddenPersisted(false);
    }
    if (await navigation.addProjectDirectory()) {
      setRevealSelectedThreadRequest((current) => current + 1);
    }
  };
  // A project's "Show in Finder". The hover card or menu that asked has
  // closed by the time the reveal settles, so a missing checkout or a failed
  // reveal is reported as a toast.
  const revealPath = desktopApi?.revealPath;
  const revealProjectPath = useMemo(
    () => revealPath
      ? (path: string, label: string): void => {
          const project = { label, path };
          void revealPath({ path }).then(
            (response) => resolveProjectRevealNotice(project, { response }),
            (error: unknown) => resolveProjectRevealNotice(project, { error }),
          ).then((notice) => {
            if (notice) showAppNotice(notice);
          });
        }
      : undefined,
    [revealPath, showAppNotice],
  );
  // Move or Relink Project: the Directories menu, a project's hover card, a
  // missing folder's card in the composer, and the launchpad's notice.
  const projectMove = useProjectMove(desktopApi, revealProjectPath, dismissAppNotice, navigation);

  const createThreadOnFederationTarget = async (
    instanceId: string,
    directory?: FederationProjectDirectory,
  ): Promise<void> => {
    setMainView("thread");
    const target = { scope: "remote", instanceId } as const;
    if (directory) {
      await navigation.openFederatedProjectLaunchpad(
        target,
        directory,
        newThreadFederationTargets.find((candidate) =>
          candidate.instanceId === instanceId)?.label,
      );
      return;
    }
    await navigation.openFederatedWorkspaceLaunchpad(target);
  };
  // Send to Another Machine. The thread is captured when the dialog opens:
  // a Move archives the source before the request returns, and the dialog
  // must outlive its row. The live row, while it exists, still decides
  // whether a turn is running.
  const [sendToMachineThread, setSendToMachineThread] =
    useState<NavigationThreadSummary>();
  // How the dialog opens: flying in from a toast, or with a failed send's
  // choices to retry.
  const [sendToMachineEntry, setSendToMachineEntry] = useState<{
    flyFrom?: DOMRect;
    initialChoice?: ThreadHandoffChoice;
  }>({});
  // Continue After, from the thread menu or a row's dependency chip.
  // Dependencies run on the owning machine, so a federation window has none.
  const [continueAfter, setContinueAfter] = useState<{
    thread: NavigationThreadSummary;
    returnFocus?: RefObject<HTMLElement | null>;
  }>();
  // Thread maintenance: File → Thread Maintenance…, Settings → Thread Maintenance…, or
  // an agent. It works on this machine's threads, so a remote window has none.
  // One session per window: each launch reopens it, minimized or not, and only
  // the dialog's Close or the notice's Discard ends it.
  const threadMaintenance = useThreadMaintenanceSession();
  const launchThreadMaintenance = threadMaintenance.launch;
  // A remote window runs the sidebar's Archive Settled alone, on the peer.
  const maintenanceAccess = threadMaintenanceAccess(Boolean(desktopApi?.scanThreadMaintenance));
  const { canMaintainThreads } = maintenanceAccess;
  // Archive Settled runs as part of Thread Maintenance. Its run lives in
  // App, so closing, minimizing or changing tabs never drops one still archiving.
  const settledRun = useThreadMaintenanceArchiveSettled(
    threadMaintenance, maintenanceAccess, navigation, windowBackendSummaries.backends, remoteSidebarBackends);
  const { openThreadMaintenance } = settledRun;
  useEffect(() => {
    if (!canMaintainThreads || !desktopApi?.onOpenThreadMaintenanceRequested) return;
    return desktopApi.onOpenThreadMaintenanceRequested((request) => {
      closeThreadJump();
      launchThreadMaintenance(request);
    });
  }, [canMaintainThreads, closeThreadJump, desktopApi, launchThreadMaintenance]);
  // The hourly sweep stopped archiving threads. A profile it used to archive
  // in is told once; the state DB records the dismissal. A window fronting a
  // peer shows the peer's threads, not this profile's.
  const [automaticArchiveRetired, setAutomaticArchiveRetired] = useState<{ hibernationOn: boolean }>();
  useEffect(() => {
    if (readRendererFederationTarget()) return;
    let cancelled = false;
    void desktopApi?.getAutomaticArchiveRetiredNotice?.()
      .then((notice) => {
        if (!cancelled && notice.show) setAutomaticArchiveRetired({ hibernationOn: notice.hibernationOn });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [desktopApi]);
  const dismissAutomaticArchiveRetired = useCallback(() => {
    dispatchAppNotice({ type: "dismiss", id: AUTOMATIC_ARCHIVE_RETIRED_NOTICE_ID });
    setAutomaticArchiveRetired(undefined);
    void desktopApi?.dismissAutomaticArchiveRetiredNotice?.().catch(() => undefined);
  }, [desktopApi]);
  const automaticArchiveRetiredNotice = useMemo(() => automaticArchiveRetired
    ? buildAutomaticArchiveRetiredNotice({
        hibernationOn: automaticArchiveRetired.hibernationOn,
        onDismiss: dismissAutomaticArchiveRetired,
        onOpenHibernation: () => {
          dismissAutomaticArchiveRetired();
          openSettingsSection("worktrees");
        },
        onOpenThreadMaintenance: canMaintainThreads
          ? () => {
              dismissAutomaticArchiveRetired();
              openThreadMaintenance();
            }
          : undefined,
      })
    : undefined, [automaticArchiveRetired, canMaintainThreads, dismissAutomaticArchiveRetired, openSettingsSection, openThreadMaintenance]);
  useEffect(() => {
    if (automaticArchiveRetiredNotice) showAppNotice(automaticArchiveRetiredNotice);
  }, [automaticArchiveRetiredNotice, showAppNotice]);
  // A peer's thread is managed on its owner, from any window.
  const canContinueAfter = Boolean(desktopApi?.manageThreadDependencies);
  const threadDependencyContext = useThreadDependencyIndicatorsValue(
    operatorRequests.dependencyIndicators, canContinueAfter ? setContinueAfter : undefined,
  );
  // PR watches that wake threads. A federation window lists none of this
  // instance's. A peer's thread is stopped and armed on its owner, where
  // `canManageThreadPrWatches` says the owner accepts it.
  const threadPrWatchIndicators = useThreadPrWatchIndicators(desktopApi);
  const canManagePrWatches = Boolean(desktopApi?.manageThreadPrWatches);
  const canAskAgentToWatchCi = canManagePrWatches && !readRendererFederationTarget();
  // Stop and Watch CI, and the merge build watch, as every PR card offers.
  const prWatchActions = useThreadPrWatchActions(desktopApi, showAppNotice);
  // "Ask Agent to Watch CI" drafts into the thread's composer and never
  // sends. It first shows the thread; the composer takes the request once
  // it shows that thread. Showing anything else drops it, so it never lands
  // in a draft the operator comes back to later.
  const {
    request: composerInsertRequest,
    issue: issueComposerInsertRequest,
    handled: handleComposerInsertRequestHandled,
  } = usePendingComposerInsert(mainView === "thread" ? navigation.selectedItemKey : undefined);
  const askAgentToWatchCi = useEventCallback((thread: NavigationThreadSummary, pr: PrSummary) => {
    const threadKey = threadSummaryIdentityKey(thread);
    // Issued with the switch, not before it: Settings may ask to keep
    // editing, and then nothing waits.
    setMainView("thread", () => {
      issueComposerInsertRequest(threadKey, buildWatchCiRequestText(pr));
      if (navigation.selectedItemKey !== threadKey) {
        selectThreadNavigation(thread);
      }
    });
  });
  // Auto-fix rows claim a wake only where main can dispatch one. Until the
  // settings load, or in a federation window, this is unknown.
  const prAutoFixAvailable = settings.snapshot && !readRendererFederationTarget()
    ? (settings.snapshot.git?.backgroundPrPolling?.value ?? DEFAULT_BACKGROUND_PR_POLLING)
      && (settings.snapshot.git?.prAutoDispatchAllowed?.value ?? DEFAULT_PR_AUTO_DISPATCH_ALLOWED)
    : undefined;
  const threadPrWatchContext = useMemo(
    () => ({
      byThreadKey: threadPrWatchIndicators,
      ...(prAutoFixAvailable !== undefined ? { autoFixAvailable: prAutoFixAvailable } : {}),
      ...prWatchActions,
      ...(canAskAgentToWatchCi ? { askAgentToWatchCi } : {}),
    }),
    [
      threadPrWatchIndicators,
      prAutoFixAvailable,
      prWatchActions,
      canAskAgentToWatchCi,
      askAgentToWatchCi,
    ],
  );
  const threadHandoffTargets = useMemo(
    () =>
      desktopApi?.handoffThreadToInstance && !readRendererFederationTarget()
        ? buildThreadHandoffTargets(liveFederationHealth)
        : [],
    [desktopApi?.handoffThreadToInstance, liveFederationHealth],
  );
  const listedThreadHandoffTargets = useMemo(
    () => listedFederationPeerTargets(threadHandoffTargets),
    [threadHandoffTargets],
  );
  const findFederatedCounterpartDirectory =
    navigation.findFederatedCounterpartDirectory;
  const findThreadHandoffRepository = useCallback<FindThreadHandoffRepository>(
    async (instanceId, project) => {
      const counterpart = await findFederatedCounterpartDirectory(
        { scope: "remote", instanceId },
        project,
      );
      if (!counterpart?.path) {
        return undefined;
      }
      const localRepository = project.repositoryKey?.toLowerCase();
      const knownRepository = Boolean(counterpart.repositoryKey || counterpart.repositoryKeys?.length)
        && Boolean(project.repositoryKey || project.repositoryKeys?.length);
      return {
        path: counterpart.path,
        matchedBy:
          localRepository
          && counterpart.repositoryKey?.toLowerCase() === localRepository
            ? "origin"
            : knownRepository ? "remote" : "name",
      };
    },
    [findFederatedCounterpartDirectory],
  );
  /**
   * The thread's Git project as a receiver looks it up, or undefined for a
   * workspace without Git, which travels as an archive.
   */
  const handoffProjectFor = (live: NavigationThreadSummary): ProjectIdentity | undefined => {
    // The primary workspace decides the project, as sidebar grouping does.
    const linked = live.linkedDirectories[0];
    const descriptor = linked ? classifyDirectory(linked) : undefined;
    const directoryRow = descriptor
      ? navigation.directories.find((directory) => directoryIncludesCheckout(directory, descriptor.key))
      : undefined;
    const repositoryKey = directoryRow?.repositoryKey ?? live.primaryGitRepository;
    // Only a Git checkout needs a receiving repository. A directory with no
    // Git evidence travels like a Workspaces thread: history only.
    const isGitProject = descriptor?.kind === "directory" && Boolean(
      repositoryKey
      || live.gitBranch
      || linked?.gitBranch
      || live.gitWorkingState
      || directoryRow?.gitStatus,
    );
    return isGitProject && descriptor
      ? {
          kind: "directory" as const,
          label: directoryRow?.label ?? descriptor.label,
          ...((directoryRow?.path ?? descriptor.path) !== undefined
            ? { path: directoryRow?.path ?? descriptor.path }
            : {}),
          ...(repositoryKey !== undefined ? { repositoryKey } : {}),
          ...(directoryRow?.repositoryKeys !== undefined ? { repositoryKeys: directoryRow.repositoryKeys } : {}),
        }
      : undefined;
  };
  const sendToMachineSource = ((): SendThreadToMachineSource | undefined => {
    if (!sendToMachineThread) {
      return undefined;
    }
    const identityKey = threadSummaryIdentityKey(sendToMachineThread);
    const live = windowThreads.find((thread) =>
      threadSummaryIdentityKey(thread) === identityKey) ?? sendToMachineThread;
    const linked = live.linkedDirectories[0];
    const project = handoffProjectFor(live);
    const backend = windowBackendSummaries.backends.find((summary) => summary.kind === live.source);
    return {
      title: live.title,
      backend: live.source,
      ...(backend ? { backendLabel: backend.label, backendAvailable: backend.available } : {}),
      executionMode: live.executionMode ?? "default",
      ...(live.model ? { model: live.model } : {}),
      ...(live.reasoningEffort ? { reasoningEffort: live.reasoningEffort } : {}),
      ...(project ? { project } : {}),
      ...(live.gitBranch ?? linked?.gitBranch
        ? { gitBranch: live.gitBranch ?? linked?.gitBranch }
        : {}),
      ...(live.gitWorkingState ? { gitWorkingState: live.gitWorkingState } : {}),
      busy: live.threadStatus === "active",
    };
  })();
  // The receiver's agents, models and access levels, for "Continue with".
  const listBackends = desktopApi?.listBackends;
  const loadThreadHandoffTargetBackends = useCallback<LoadThreadHandoffTargetBackends>(
    async (instanceId) => {
      if (!listBackends) return [];
      const response = await listBackends({
        includeUnavailable: true,
        federationTarget: { scope: "remote", instanceId },
      });
      return response.backends;
    },
    [listBackends],
  );
  const threadHandoffs = useThreadHandoffTransfers(desktopApi);
  const handoffTransfers = threadHandoffs.transfers;
  const removeThreadHandoff = threadHandoffs.remove;
  // The source row of each handoff, so a toast can reopen its dialog after
  // the row has changed or (for a Move) left the list.
  const handoffThreadsRef = useRef(new Map<string, NavigationThreadSummary>());
  const sendToMachineKey = sendToMachineThread
    ? threadSummaryIdentityKey(sendToMachineThread)
    : undefined;
  // A handoff is drawn in the dialog only while the dialog is open for its
  // thread and the operator has not minimised it. Every other running one
  // is a card in the toast stack.
  const isHandoffInDialog = (transfer: ThreadHandoffSummary): boolean =>
    transfer.view === "dialog" && transfer.threadKey === sendToMachineKey;
  // The thread's running send, wherever it is drawn, or else the outcome the
  // dialog is still showing. Opening the dialog from the thread menu while
  // the send is minimised brings the send back rather than a fresh form,
  // which the reserved thread would refuse.
  const dialogHandoff = sendToMachineKey
    ? Object.values(handoffTransfers)
      .filter((transfer) =>
        transfer.threadKey === sendToMachineKey
        && (transfer.status === "running" || transfer.view === "dialog"))
      .sort((a, b) => b.startedAt - a.startedAt)[0]
    : undefined;
  const showThreadHandoff = threadHandoffs.show;
  const dialogHandoffId = dialogHandoff?.status === "running" && dialogHandoff.view === "toast"
    ? dialogHandoff.handoffId
    : undefined;
  useEffect(() => {
    if (dialogHandoffId) showThreadHandoff(dialogHandoffId, "dialog");
  }, [dialogHandoffId, showThreadHandoff]);
  const sendThreadToMachine = (
    thread: NavigationThreadSummary,
    request: SendThreadToMachineRequest,
  ): void => {
    const threadKey = threadSummaryIdentityKey(thread);
    // A new send replaces the outcome the dialog was showing.
    for (const transfer of Object.values(handoffTransfers)) {
      if (transfer.threadKey === threadKey && transfer.status !== "running") {
        removeThreadHandoff(transfer.handoffId);
      }
    }
    handoffThreadsRef.current.set(threadKey, thread);
    const targetLabel = threadHandoffTargets.find((target) =>
      target.instanceId === request.targetInstanceId)?.label ?? request.targetInstanceId;
    const agentLabel = windowBackendSummaries.backends.find((summary) => summary.kind === thread.source)?.label;
    void threadHandoffs.start({
      sourceThreadId: thread.id,
      sourceBackend: thread.source,
      threadKey,
      title: thread.title,
      targetLabel,
      ...(agentLabel ? { agentLabel } : {}),
      choice: request,
    });
  };
  const openSendToMachine = useCallback((
    threadKey: string,
    entry: { flyFrom?: DOMRect; initialChoice?: ThreadHandoffChoice },
  ): void => {
    const thread = windowThreads.find((candidate) =>
      threadSummaryIdentityKey(candidate) === threadKey)
      ?? handoffThreadsRef.current.get(threadKey);
    if (!thread) return;
    setSendToMachineEntry(entry);
    setSendToMachineThread(thread);
  }, [windowThreads]);
  const closeSendToMachine = (): void => {
    if (sendToMachineKey) {
      for (const transfer of Object.values(handoffTransfers)) {
        if (transfer.threadKey === sendToMachineKey && transfer.status !== "running") {
          removeThreadHandoff(transfer.handoffId);
        }
      }
    }
    setSendToMachineEntry({});
    setSendToMachineThread(undefined);
  };
  // Minimise flies the dialog into the card that replaces it.
  const [handoffFlight, setHandoffFlight] = useState<{ handoffId: string; from: DOMRect }>();
  useLayoutEffect(() => {
    if (!handoffFlight) return;
    const card = document.querySelector<HTMLElement>(
      `[data-thread-handoff-card="${handoffFlight.handoffId}"]`,
    );
    if (card) flyBetween(handoffFlight.from, card);
    setHandoffFlight(undefined);
  }, [handoffFlight]);
  const minimiseHandoff = (transfer: ThreadHandoffSummary, from: DOMRect | undefined): void => {
    threadHandoffs.show(transfer.handoffId, "toast");
    if (from) setHandoffFlight({ handoffId: transfer.handoffId, from });
    setSendToMachineEntry({});
    setSendToMachineThread(undefined);
  };
  const expandHandoff = (transfer: ThreadHandoffSummary): void => {
    const card = document.querySelector<HTMLElement>(
      `[data-thread-handoff-card="${transfer.handoffId}"]`,
    );
    threadHandoffs.show(transfer.handoffId, "dialog");
    openSendToMachine(transfer.threadKey, card ? { flyFrom: card.getBoundingClientRect() } : {});
  };
  // The composer band of a thread being sent. Its Show Progress expands the
  // send the way the toast's own button does.
  const expandHandoffRef = useRef(expandHandoff);
  expandHandoffRef.current = expandHandoff;
  // The value holds the store, not its contents: the band subscribes to it,
  // and this context never changes while bytes move.
  const threadHandoffStore = threadHandoffs.store;
  const threadHandoffBand = useMemo((): ThreadHandoffBandValue => ({
    store: threadHandoffStore,
    showProgress: (handoffId) => {
      const transfer = threadHandoffStore.getSummaries()[handoffId];
      if (transfer) expandHandoffRef.current(transfer);
    },
  }), [threadHandoffStore]);
  // Each outcome is shown once. One the dialog is showing stays there; any
  // other becomes a notice, because the operator has moved on.
  const settledHandoffsRef = useRef(new Set<string>());
  useEffect(() => {
    // Forget what no handoff needs any more: a removed handoff's id, and the
    // source row of a thread with no handoff left. A failed send's Retry finds
    // its thread in the list, where a source that was not moved still is.
    for (const handoffId of settledHandoffsRef.current) {
      if (!handoffTransfers[handoffId]) settledHandoffsRef.current.delete(handoffId);
    }
    const liveThreadKeys = new Set(Object.values(handoffTransfers).map((transfer) => transfer.threadKey));
    for (const threadKey of handoffThreadsRef.current.keys()) {
      if (!liveThreadKeys.has(threadKey)) handoffThreadsRef.current.delete(threadKey);
    }
    for (const transfer of Object.values(handoffTransfers)) {
      if (transfer.status === "running" || settledHandoffsRef.current.has(transfer.handoffId)) continue;
      settledHandoffsRef.current.add(transfer.handoffId);
      const inDialog = transfer.view === "dialog" && transfer.threadKey === sendToMachineKey;
      const noun = transfer.choice.operation === "move" ? "Move" : "Copy";
      if (transfer.status === "succeeded" && transfer.result) {
        const result = transfer.result;
        // A Move whose archive could not be confirmed is a completed Copy, and
        // says so: the backend returns the ready destination with a warning.
        // A continuation Move locks the source rather than archiving it.
        const moved = transfer.choice.operation === "move"
          && (result.sourceArchived || result.sourceLocked === true);
        const link = {
          backend: result.backend,
          threadId: result.threadId,
          instanceId: result.instanceId,
          instanceLabel: transfer.targetLabel,
        };
        const continuedTitle = result.title ?? transfer.title;
        showAppNotice({
          id: `thread-handoff:${result.handoffId}`,
          title: `${moved ? "Moved" : "Copied"} to ${transfer.targetLabel}`,
          message: transfer.choice.continuation
            ? `\u201c${continuedTitle}\u201d continues there${moved ? "" : " too"}.`
            : moved
              ? `The original thread is archived.${
                transfer.choice.targetRepositoryPath ? " Its worktree stays on disk." : ""
              }`
              : "The original thread is still here.",
          ...(result.warnings.length > 0 ? { detail: result.warnings.join("\n") } : {}),
          tone: result.warnings.length > 0 ? "warning" : "success",
          autoDismiss: result.warnings.length === 0,
          // A minimised send does not take the window to the new thread: the
          // operator went back to work. It offers the way there instead.
          ...(inDialog
            ? {}
            : {
                actions: [{
                  label: `Open on ${transfer.targetLabel}`,
                  tone: "primary" as const,
                  onClick: () => showThreadFromLink(link),
                }],
              }),
        });
        removeThreadHandoff(transfer.handoffId);
        if (inDialog) {
          setSendToMachineEntry({});
          setSendToMachineThread(undefined);
          // The destination is a peer's thread: open it the way a thread link
          // does, which pins the remote row into this window first.
          showThreadFromLink(link);
        }
        continue;
      }
      if (inDialog) continue;
      if (transfer.status === "failed") {
        const error = transfer.error ?? "The transfer failed.";
        const noticeId = `thread-handoff:${transfer.handoffId}`;
        showAppNotice({
          id: noticeId,
          title: `${noun} to ${transfer.targetLabel} failed`,
          message: `\u201c${transfer.title}\u201d is still here.`,
          detail: error,
          copyText: error,
          tone: "error",
          autoDismiss: false,
          actions: [{
            label: "Retry",
            onClick: () => {
              dismissAppNotice(noticeId);
              openSendToMachine(transfer.threadKey, { initialChoice: transfer.choice });
            },
          }],
        });
      } else {
        showAppNotice({
          id: `thread-handoff:${transfer.handoffId}`,
          title: `${noun} cancelled`,
          message: `Nothing was created on ${transfer.targetLabel}.`,
          tone: "neutral",
          autoDismiss: true,
        });
      }
      removeThreadHandoff(transfer.handoffId);
    }
  }, [
    dismissAppNotice,
    handoffTransfers,
    openSendToMachine,
    removeThreadHandoff,
    sendToMachineKey,
    showAppNotice,
    showThreadFromLink,
  ]);
  const federatedTargetHasProject = navigation.federatedTargetHasProject;
  const checkFederationTargetProject = useCallback(
    (instanceId: string, directory: FederationProjectDirectory) =>
      federatedTargetHasProject({ scope: "remote", instanceId }, directory),
    [federatedTargetHasProject],
  );
  // The breadcrumb's project name. Only Directories lists projects, so the
  // click switches to it, the way clicking its lens tab would (leaving
  // Attention clears the selected thread's cookie, as any exit does). A
  // hidden sidebar is shown: the click asks to see the list. The header
  // names the project, since it can link one before the thread's detail
  // (and so `navigation.selectedDirectory`) has loaded.
  const selectedItemKey = navigation.selectedItemKey;
  const browseMode = navigation.browseMode;
  const renameThread = navigation.renameThread;
  const titleRename = useMemo(() => ({
    active: titleRenameKey !== undefined && titleRenameKey === selectedItemKey,
    onStart: () => setTitleRenameKey(selectedItemKey),
    onEnd: (thread: NavigationThreadSummary, name: string | null) => {
      setTitleRenameKey(undefined);
      if (name !== null) void renameThread(thread, name);
    },
  }), [renameThread, selectedItemKey, titleRenameKey]);
  // Opening another thread drops the field without a commit; forget the edit,
  // or the field would reopen when the operator comes back to this thread.
  useEffect(() => {
    setTitleRenameKey((current) => (current === selectedItemKey ? current : undefined));
  }, [selectedItemKey]);
  const requestTitleRename = useCallback((thread: NavigationThreadSummary) => {
    setTitleRenameKey(threadSummaryIdentityKey(thread));
  }, []);
  const restoreArchivedThreads = navigation.restoreArchivedThreads;
  const pushThreadUndo = useThreadActionUndo(desktopApi, showAppNotice, dismissAppNotice,
    navigation.setArchiveUndoShownKeys);
  const threadPlacementActions = useThreadPlacementActions(desktopApi, navigation, pushThreadUndo, showThreadFromLink);
  const offerArchiveUndo = useCallback((
    archived: ArchivedThreadRef[],
    details: { title?: string; reopenKey?: string; onRestored?: () => void },
  ) => {
    let remaining = archived.filter((thread) => !thread.remote || thread.federationTarget?.scope === "remote");
    if (!desktopApi?.restoreThread || !remaining.length) return;
    const single = remaining.length === 1 ? remaining[0] : undefined;
    let reopenKey = details.reopenKey;
    const archivedThreadKey = ({ backend, threadId, federationTarget }: ArchivedThreadRef) =>
      federationTarget?.scope === "remote"
        ? federatedThreadIdentityKey({ backend, threadId, target: federationTarget })
        : buildThreadIdentityKey(backend, threadId);
    pushThreadUndo({
      title: archived.length === 1 ? "Thread archived" : `${archived.length} threads archived`,
      message: details.title,
      archivedThreadKeys: archived.map(archivedThreadKey),
      run: async () => {
        const failures: ArchivedThreadRef[] = [];
        let firstError: string | undefined;
        let skipped = 0;
        const responses = await restoreArchivedThreads(remaining, reopenKey, {
          onFailure: (thread, error) => {
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes(ARCHIVE_UNDO_SUPERSEDED_MESSAGE)) {
              skipped += 1;
              return;
            }
            failures.push(thread);
            firstError ??= message;
          },
        });
        if (responses.length) details.onRestored?.();
        for (const notice of detachedRestoreNotices(responses, single ? details.title : undefined)) showAppNotice(notice);
        remaining = failures;
        if (reopenKey && !failures.some((thread) => archivedThreadKey(thread) === reopenKey)) reopenKey = undefined;
        if (failures.length) return { retry: true, message: firstError };
        if (skipped) return { message: ARCHIVE_UNDO_SUPERSEDED_MESSAGE, undone: responses.length > 0 };
        if (single) return { threadLink: {
          backend: single.backend, threadId: single.threadId, title: details.title ?? "Open thread",
          ...(single.viewerMount ? { inThreadList: true } : {}),
          ...(single.federationTarget?.scope === "remote" ? { instanceId: single.federationTarget.instanceId } : {}),
        } };
      },
    });
  }, [desktopApi?.restoreThread, pushThreadUndo, restoreArchivedThreads, showAppNotice]);
  settledRun.offerArchiveUndoRef.current = offerArchiveUndo;
  const archiveThreadWithUndo = useEventCallback(async (thread: NavigationThreadSummary) => {
    const key = threadSummaryIdentityKey(thread);
    const archived = await navigation.archiveThread(thread);
    if (archived.length) offerArchiveUndo(archived, {
      title: thread.title,
      reopenKey: key === selectedItemKey ? key : undefined,
    });
    return archived;
  });
  const setBrowseMode = navigation.setBrowseMode;
  const revealSelectedProjectInList = useCallback((directory: NavigationDirectorySummary) => {
    if (!selectedItemKey) return;
    if (sidebarHidden) setSidebarHiddenPersisted(false);
    if (browseMode !== "directories") setBrowseMode("directories");
    setProjectRevealRequest({
      key: directory.key,
      selectedThreadKey: selectedItemKey,
    });
  }, [
    browseMode,
    selectedItemKey,
    setBrowseMode,
    setSidebarHiddenPersisted,
    sidebarHidden,
  ]);
  const { localMachine, threadMachine, providerHost } = useShellHostMachines(
    liveFederationHealth,
    navigation.selectedThread,
    newThreadFederationTargets.length,
    federationMachines,
    activeFederationTarget,
    windowFederationTarget,
    windowBackendSummaries,
    desktopApi,
  );
  const allMachinesViewContext = useAllMachinesViewContext(
    isAllMachinesWindow,
    allMachinesNav.machinesById,
    localMachine,
  );
  const launchpadMachine = buildLaunchpadMachineControl({
    selectedLaunchpad: navigation.selectedLaunchpad,
    selectedDirectory: navigation.selectedDirectory,
    directories: navigation.directories,
    newThreadFederationTargets,
    federationMachines,
    localMachine,
    checkFederationTargetProject,
    planLaunchpadMachineRetarget: navigation.planLaunchpadMachineRetarget,
  });
  const [remoteProjectActions, remoteProjectDialog] = useRemoteProjects(
    liveFederationHealth, federationMachines, desktopApi?.remoteProject,
    navigation.openRegisteredFederatedProject, () => setMainView("thread"),
  );
  const mastheadActions = buildDesktopMastheadActions({
    voiceControl: directorVoiceControl,
    notificationsControl: agentNotices.control,
    desktopApi,
    navigation,
    mainView,
    automationsSchedulingStatus,
    newThreadFederationTargets: listedNewThreadFederationTargets,
    remoteProjectActions,
    addProjectDirectory,
    setMainView,
    openSettingsSection,
    toggleGlobalThreadSearch,
    createThreadOnFederationTarget,
  });
  const starMapControls = appStarMapControls(desktopApi, () => openSettingsSection("federation"));
  useEffect(() => {
    const thread = navigation.selectedThread;
    const lines = session.response?.pricing?.lines;
    if (!thread || !lines) return;
    threadUsageLinesRef.current.set(
      buildThreadIdentityKey(thread.source, thread.id),
      lines,
    );
  }, [navigation.selectedThread, session.response?.pricing?.lines]);

  // Keep composer event identities stable across unrelated shell updates.
  const {
    handleSelectDirectoryFromPicker,
    handleSelectNoDirectoryFromPicker,
    handlePickAndRegisterDirectory,
    handlePickAndAttachDirectoryToThread,
    handlePickDirectoryForReference,
  } = useDesktopComposerDirectoryHandlers(navigation);

  const handleDismissFullAccessRiskWarning = useEventCallback(async () => {
    const saved = await settings.writeConfig({
      experimental: {
        fullAccessRiskWarningDismissed: true,
      },
    });
    if (!saved) {
      throw new Error("Could not save the Full Access warning preference.");
    }
  });

  const handleCancelLaunchpad = useEventCallback((directoryKey: string) => {
    const restoredSourceThread = navigation.discardLaunchpad(directoryKey);
    if (!restoredSourceThread) {
      history.goBack();
    }
  });
  // A sub-thread draft row's Discard. The open composer holds the draft
  // live and saves it back to the store when it unmounts, so when it is the
  // draft's composer it runs the discard itself, exactly as Cancel does.
  const [launchpadCancelRequest, setLaunchpadCancelRequest] =
    useState<{ directoryKey: string; id: number }>();
  const {
    mainRef,
    composerFocusRequest,
    setComposerFocusRequest,
    requestComposerFocus,
    handleComposerFocusRequestHandled,
    handleSidebarComposerFocus,
    handleReceiptComposerFocus,
    parkJumpFocus,
    requestJumpComposerFocus,
  } = useDesktopComposerFocus({
    mainView,
    selectedItemKey: navigation.selectedItemKey,
  });
  const handleDiscardSubthreadDraft = useEventCallback((draft: SubthreadLaunchpadDraft) => {
    const composerOwnsDraft =
      navigation.selectedItemKey === draft.selectionKey
      && mainView !== "search"
      && !threadDetailPending
      && Boolean(ThreadViewComponent);
    if (composerOwnsDraft) {
      setLaunchpadCancelRequest((current) => ({
        directoryKey: draft.directoryKey,
        id: (current?.id ?? 0) + 1,
      }));
      return;
    }
    const scopeKey = `launchpad:${draft.directoryKey}`;
    const snapshot = composerDraftStore.get(scopeKey);
    if (snapshot && hasComposerDraftContent(snapshot)) {
      composerDraftStore.recordHistory?.(scopeKey, snapshot, "abandoned");
    }
    composerDraftStore.delete(scopeKey);
    navigation.discardLaunchpad(draft.directoryKey);
  });
  const handleDetachLaunchpadParent = useEventCallback((directoryKey: string) => {
    navigation.detachSubthreadLaunchpad(directoryKey);
  });
  const handleSelectLaunchpadParent = useEventCallback((launchpad: { directoryKey: string }) => {
    navigation.selectSubthreadLaunchpadParent(launchpad.directoryKey);
  });

  // These event props cross the memoized Composer boundary on every shell update.
  const handleAttachDirectoryReferences = useEventCallback((
    paths: string[],
    target: {
      backend: AppServerBackendKind;
      federationTarget?: FederationTarget;
      threadId: string;
    },
  ) => {
    void navigation.attachDirectoryPathsToThread(target, paths);
  });
  const handleHandoffThreadWorkspace = useEventCallback(async (
    request: Parameters<NonNullable<ThreadViewProps["onHandoffThreadWorkspace"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.handoffThreadWorkspace(thread, request);
  });
  const handleRecreateThreadWorktree = useEventCallback(async (
    request: Parameters<NonNullable<ThreadViewProps["onRecreateThreadWorktree"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (!thread) throw new Error("Select the thread again, then try once more.");
    return await navigation.recreateThreadWorktree(thread, request);
  });
  const handleSetThreadCheckoutHibernation = useEventCallback(async (
    change: Parameters<NonNullable<ThreadViewProps["onSetThreadCheckoutHibernation"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (!thread || !navigation.setThreadCheckoutHibernation) throw new Error("Select the thread again, then try once more.");
    return await navigation.setThreadCheckoutHibernation(thread, change);
  });
  // The archived card shows a refused restore itself, so it asks for the error back.
  const handleRestoreArchivedThread = useEventCallback(async () => {
    const thread = navigation.selectedThread;
    if (!thread) throw new Error("Select the thread again, then try once more.");
    const target = thread.federation?.ref.target ?? readRendererFederationTarget();
    const responses = await navigation.restoreArchivedThreads(
      [{
        backend: thread.source, threadId: thread.id,
        remote: target?.scope === "remote", federationTarget: target,
      }],
      threadSummaryIdentityKey(thread),
      { rethrow: true },
    );
    for (const notice of detachedRestoreNotices(responses, thread.title)) showAppNotice(notice);
    // The card waits for the owner to report the thread unarchived; read the
    // detail again so it never waits on a revision that was already current.
    await navigation.refreshSelectedThreadConfiguration().catch(() => undefined);
  });
  const handleMoveThreadToMainCheckout = useEventCallback(async (
    worktreePath: string,
    options?: { approvedLockReason?: string },
  ) => {
    const thread = navigation.selectedThread;
    if (!thread) throw new Error("Select the thread again, then try once more.");
    return await navigation.moveThreadToMainCheckout(thread, worktreePath, options);
  });
  const handleSetExecutionMode = useEventCallback(async (
    executionMode: Parameters<NonNullable<ThreadViewProps["onSetExecutionMode"]>>[0],
    acpMode?: Parameters<NonNullable<ThreadViewProps["onSetExecutionMode"]>>[1],
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.setThreadExecutionMode(thread, executionMode, acpMode);
  });
  const handleSetAcpRuntimeOption = useEventCallback(async (
    params: Parameters<NonNullable<ThreadViewProps["onSetAcpRuntimeOption"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.setAcpSessionRuntimeOption(thread, params);
  });
  const handleCancelExecutionModeQueue = useEventCallback(async () => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.cancelThreadExecutionModeQueue(thread);
  });
  const handleSetThreadModelSettings = useEventCallback(async (
    patch: Parameters<NonNullable<ThreadViewProps["onSetThreadModelSettings"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.setThreadModelSettings(thread, patch);
  });
  const handleSetThreadPrAutoDispatch = useEventCallback(async (
    enabled: Parameters<NonNullable<ThreadViewProps["onSetThreadPrAutoDispatch"]>>[0],
    prKey?: string,
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.setThreadPrAutoDispatch(thread, enabled, prKey);
  });
  const handleSetThreadLock = useEventCallback(async (locked: boolean, note?: string) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.setThreadLock(thread, locked, note);
  });
  const handleCancelThreadPrAutoDispatch = useEventCallback(async (
    fingerprint: Parameters<NonNullable<ThreadViewProps["onCancelThreadPrAutoDispatch"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.cancelThreadPrAutoDispatch(thread, fingerprint);
  });
  const handleSendThreadPrAutoDispatchNow = useEventCallback(async (
    fingerprint: Parameters<NonNullable<ThreadViewProps["onSendThreadPrAutoDispatchNow"]>>[0],
  ) => {
    const thread = navigation.selectedThread;
    if (thread) await navigation.sendThreadPrAutoDispatchNow(thread, fingerprint);
  });

  // In All Machines every thread can live on a different machine, so the
  // selected thread's owner names the reply target, the stale notice, and the
  // jump into that owner's own window.
  const allMachinesThreadExtras = buildAllMachinesThreadViewExtras(
    isAllMachinesWindow,
    navigation.selectedThread,
    localMachine,
    allMachinesNav,
    desktopApi,
  );
  // Keep this builder separate when minifying so the shell stays within the V8 bytecode budget.
  const threadViewProps = buildThreadViewProps.call(undefined);

  function buildThreadViewProps() {
    return (
      {
        ...noAgentLanding.threadViewProps,
        titleRename,
        onForkThread: navigation.forkThread,
        onCreateSubthread: navigation.createSubthread,
        readThreadWorktreeAvailability: navigation.readThreadWorktreeAvailability,
        pendingThreadStart: selectedPendingThreadStart,
        pendingThreadStartFailure: navigation.selectedPendingThreadStartFailure,
        onDismissPendingThreadStartFailure: navigation.dismissPendingThreadStartFailure,
        pendingLaunchpadCreation: navigation.pendingLaunchpadCreations.find(
          (creation) => creation.selectionKey === navigation.selectedItemKey,
        ),
        activeFederationOwnerLabel,
        activeFederationTarget,
        activeTurnConfirmed: session.activeTurnConfirmed,
        activeTurnId: session.activeTurnId,
        activeTurnStartedAt: session.activeTurnStartedAt,
        terminals,
        terminalSlotRef: terminalHost.attach,
        terminalDock: terminalDock.preference,
        onTerminalPlacementChange: terminalDock.setPlacement,
        addOptimisticReviewEntry: session.addOptimisticReviewEntry,
        bindOptimisticReviewEntryToTurn: session.bindOptimisticReviewEntryToTurn,
        beginReviewSubmission: session.beginReviewSubmission,
        addOptimisticUserMessage: session.addOptimisticUserMessage,
        bindOptimisticUserMessageToTurn: session.bindOptimisticUserMessageToTurn,
        backendError: backendSummaries.error,
        backends: backendSummaries.backends,
        providerHost,
        onOpenProviderSettings: openProviderSettings,
        onRequestAntigravityQuota: backendSummaries.requestAntigravityQuota,
        applications,
        codexFastAllowed:
          settings.snapshot?.models?.codex.allowFast?.value ?? true,
        providerModelDefaults: settings.snapshot?.models?.providerDefaults,
        providerThreadMigrations:
          settings.snapshot?.models?.providerThreadMigrations,
        clearPendingRequest: session.clearPendingRequest,
        launchpadConfigurationReady: navigation.selectedLaunchpadConfigurationReady,
        launchpadConfigurationError: navigation.selectedLaunchpadConfigurationError,
        onReloadLaunchpadConfiguration: navigation.refreshSelectedLaunchpadConfiguration,
        threadConfigurationReady: navigation.selectedThreadDetailReady,
        threadConfigurationPreview: navigation.composerConfigurationPreview,
        composerDisabled:
          !navigation.selectedThread ||
          !navigation.selectedThreadConfigurationReady ||
          selectedQueue.readiness !== "ready" ||
          // A remote thread cannot accept input while its owning instance is
          // unreachable — typing would only queue into a dead RPC.
          remoteReadsSuspended ||
          // A locked thread refuses every turn; its lock card says why.
          Boolean(navigation.selectedThread?.lock) ||
          !backendSummaries.backends.some(
            (backend) =>
              backend.kind === navigation.selectedThread?.source &&
              backend.available
          ),
        composerImplementation: settings.composerImplementation,
        composerCovered: layerView !== undefined,
        ...(() => {
          const dictationProvider = resolveActiveDictationProvider({
            enabled: settings.snapshot?.models?.audioTranscriptionEnabled?.value,
            provider: settings.snapshot?.models?.audioTranscriptionProvider?.value,
            appleAvailability: settings.snapshot?.models?.audioTranscriptionAppleStatus?.availability,
            hasOpenAiKey: Boolean(settings.snapshot?.models?.audioTranscriptionApiKey?.configured),
          });
          return {
            dictationAvailable: dictationProvider !== undefined,
            dictationProvider,
          };
        })(),
        composerDraftStore,
        desktopApi: remoteReadsSuspended ? undefined : threadDesktopApi,
        localDesktopApi: desktopApi,
        remotePeerOffline,
        launchpadError: navigation.launchpadError,
        onClearLaunchpadError: navigation.clearLaunchpadError,
        onProviderSelected: refreshSelectedAcpProvider,
        onShowNotice: showAppNotice,
        onReloadThread: async () => {
          await Promise.all([session.reload(), navigation.refreshSelectedThreadConfiguration(), selectedQueue.refresh()]);
        },
        initialLoadDurationMs: session.initialLoadDurationMs,
        loading: session.loading,
        loadingMore: session.loadingMore,
        messageCount: session.messages.length,
        autoCompaction: session.autoCompaction,
        turnRecovery: session.turnRecovery,
        onControlTurnRecovery: desktopApi?.controlThreadTurnRecovery && navigation.selectedThread
          && (!activeFederationTarget || navigation.selectedThread.federation?.capabilities?.includes("turn_control"))
          ? async (action) => {
              const target = navigation.selectedThread;
              if (!target || !desktopApi?.controlThreadTurnRecovery) return;
              await desktopApi.controlThreadTurnRecovery({
                backend: target.source,
                threadId: target.id,
                action,
                ...(activeFederationTarget ? { federationTarget: activeFederationTarget } : {}),
              });
            }
          : undefined,
        contextWindow: session.contextWindow,
        pricing: session.response?.pricing,
        tokenMiserAccounting: session.response?.toolAccounting?.tokenMiser,
        researchEnabled:
          settings.snapshot?.experimental.researchEnabled?.value === true,
        threadPricingSummaryEnabled:
          settings.snapshot?.experimental.threadPricingSummary?.value ?? true,
        pricingDisplayOptions: {
          codexCredits:
            settings.snapshot?.experimental.threadPricingDisplayCodexCredits?.value ??
            false,
          usd: settings.snapshot?.experimental.threadPricingDisplayUsd?.value ?? true,
        },
        pendingAssistantMessage: session.pendingAssistantMessage,
        transientMessage: session.transientMessage,
        transientMessages: session.transientMessages,
        pendingMcpInteraction: session.pendingMcpInteraction,
        pendingRequest: session.pendingRequest,
        pendingUserInput: session.pendingUserInput,
        pendingStatusText: session.pendingStatusText,
        runningTurnUsageText: session.runningTurnUsageText,
        threadBusy: session.threadBusy,
        agentCommandsStatus: session.agentCommandsStatus,
        backgroundTerminals: {
          terminals: session.backgroundTerminals,
          error: session.backgroundTerminalsError,
          stopping: session.stoppingBackgroundTerminal,
          onStop: session.stopBackgroundTerminal,
        },
        pastedImageMaxPatches:
          settings.snapshot?.imageUploads.pastedImageMaxPatches.value,
        pdfAnalysisEnabled: settings.snapshot?.general.pdfAnalysisEnabled?.value,
        reviewAutoFixDefault: settings.snapshot?.general.autoFixReviews?.value,
        tokenMiserCaptureEnabled: settings.snapshot?.runtime?.tokenMiser?.boundedCommandsSupported === true
          && settings.snapshot.experimental.tokenMiserBoundedCommands?.value === true,
        tokenMiserEnabled: settings.snapshot?.experimental.tokenMiserEnabled?.value,
        monitorJobSuggestionsDefaultEnabled:
          settings.snapshot?.general.toolOutputAlerts?.monitorJobSuggestionsEnabled?.value ?? true,
        tokenMiserDefaultEnabled:
          settings.snapshot?.experimental.tokenMiserDefaultEnabled?.value,
        platform: threadOwnerPlatform({
          target: selectedThreadFederationTarget ?? readRendererFederationTarget(),
          peers: liveFederationHealth?.peers,
          localPlatform: desktopApi?.platform,
        }),
        ...(navigation.creatingThread?.pendingForkEnvironmentSetup
          ? {
              pendingForkEnvironmentSetup:
                navigation.creatingThread.pendingForkEnvironmentSetup,
            }
          : {}),
        selectedDirectory: navigation.selectedDirectory,
        selectedWorkspaceDirectories: navigation.selectedWorkspaceDirectories,
        selectedLaunchpad: navigation.selectedLaunchpad,
        launchpadMachine,
        threadMachine,
        replyMachineLabel: allMachinesThreadExtras.replyMachineLabel,
        openInOwnerWindow: allMachinesThreadExtras.openInOwnerWindow,
        staleOwnerNotice: allMachinesThreadExtras.staleOwnerNotice,
        selectedThread: navigation.selectedThread,
        threads: windowThreads,
        suppressBranchDriftDialog: mainView === "settings",
        directories: navigation.launchpadDirectories,
        fullAccessRiskWarningDismissed:
          settings.snapshot?.experimental.fullAccessRiskWarningDismissed.value ?? false,
        backgroundPrPollingEnabled:
          settings.snapshot
            ? settings.snapshot.git?.backgroundPrPolling?.value
              ?? DEFAULT_BACKGROUND_PR_POLLING
            : false,
        prAutoDispatchAllowed:
          settings.snapshot
            ? settings.snapshot.git?.prAutoDispatchAllowed?.value
              ?? DEFAULT_PR_AUTO_DISPATCH_ALLOWED
            : false,
        watchMergeBuildsDefault:
          settings.snapshot?.git?.watchMergeBuilds?.value ?? DEFAULT_WATCH_MERGE_BUILDS,
        pickDirectoryError: navigation.pickDirectoryError,
        pickingDirectory: navigation.pickingDirectory,
        onSelectDirectoryFromPicker: handleSelectDirectoryFromPicker,
        onSelectNoDirectoryFromPicker: handleSelectNoDirectoryFromPicker,
        onPickAndRegisterDirectory: handlePickAndRegisterDirectory,
        onPickAndAttachDirectoryToThread: handlePickAndAttachDirectoryToThread,
        onPickDirectoryForReference: handlePickDirectoryForReference,
        onAttachDirectoryReferences: handleAttachDirectoryReferences,
        onClearPickDirectoryError: navigation.clearPickDirectoryError,
        setExecutionModeError: navigation.setThreadExecutionModeError,
        onClearExecutionModeError: navigation.clearSetThreadExecutionModeError,
        setThreadModelSettingsError: navigation.setThreadModelSettingsError,
        onClearThreadModelSettingsError: navigation.clearSetThreadModelSettingsError,
        skillError: skills.error,
        onClearSkillError: skills.clearError,
        skillCatalogTargetKey: skills.skillCatalogTargetKey,
        skillLoading: skills.loading,
        codexSkillProfiles: remoteSkillProfileOwner
          ? skills.response?.codexSkillProfiles
          : settings.snapshot?.models?.codex?.skillProfiles,
        onOpenCodexSkillProfiles: openCodexSkillProfiles,
        providerCommands: skills.providerCommands,
        skills: skills.skills,
        transcriptEntries: session.entries,
        // The connection banner owns expected peer outages. Independent detail
        // and queue readiness still gate actions without replacing the transcript.
        transcriptError: session.readFailure ?? session.error ?? (remoteReadsSuspended ? undefined
          : navigation.selectedThreadConfigurationError ?? selectedQueue.error),
        expandedTranscriptActivityIds: session.expandedTranscriptActivityIds,
        expandedTranscriptWorkPhaseGroupIds:
          session.expandedTranscriptWorkPhaseGroupIds,
        renderedTranscriptEntryLimit: session.renderedTranscriptEntryLimit,
        transcriptPagination: session.response?.replay.pagination,
        updatingExecutionMode: navigation.updatingThreadExecutionMode,
        worktreeArchiveError: navigation.worktreeArchiveError,
        onActiveTurnIdChange: session.setActiveTurnId,
        onArchiveThread: archiveThreadWithUndo,
        onArchiveWorktree: navigation.archiveWorktree,
        onEnsureSkillsLoaded: skills.ensureLoaded,
        onDismissFullAccessRiskWarning: handleDismissFullAccessRiskWarning,
        onOpenAutomations: () => {
          void desktopApi?.openAutomationsWindow?.();
        },
        onOpenMessagingActivity: openMessagingActivityWindow,
        onOpenMessagingSettings: openMessagingSettings,
        onOpenPluginSettings: openPluginSettings,
        onOpenMcpImport: () => openSettingsSection("plugins", "import"),
        decisionSettings: props.settings,
        onOpenDecisionSettings: (focus?: string) => openSettingsSection("models", focus),
        onOpenSetupSettings: openSettingsSection,
        onFocusComposer: handleReceiptComposerFocus,
        onOpenResearchSettings: () => openSettingsSection("experimental"),
        onRevealSelectedThreadInList: revealSelectedThreadInList,
        onRevealSelectedProjectInList: revealSelectedProjectInList,
        projectThreadActions: {
          onCreateThread: (directory) => {
            setMainView("thread");
            void navigation.openDirectoryLaunchpad(directory, directory.launchpad?.backend);
          },
          federationTargets: listedNewThreadFederationTargets,
          checkFederationTargetProject,
          onCreateThreadOnFederationTarget: (instanceId, directory) => {
            void createThreadOnFederationTarget(instanceId, directory);
          },
        },
        contextRailPinned,
        onToggleContextRail: toggleContextRail,
        onContextRailPinnedChange: setContextRailPinnedPersisted,
        activeContextTab,
        onActiveContextTabChange: setActiveContextTabPersisted,
        editedFilesDock,
        onEditedFilesDockChange: setEditedFilesDockPersisted,
        actionRunsDock,
        onActionRunsDockChange: setActionRunsDockPersisted,
        threadPortsDock,
        onThreadPortsDockChange: setThreadPortsDockPersisted,
        ...postOnboardingLaunchpad.threadViewProps,
        onLaunchpadConnectionsDockChange: setLaunchpadConnectionsDockPersisted,
        sidebarHidden,
        onToggleSidebar: toggleSidebar,
        mastheadActions,
        historyNav,
        starMap: starMapControls,
        threadTodos: threadTodosView,
        threadTodoRevealRequest,
        findOpen: threadFindOpen,
        findInitialQuery: threadFindInitialQuery,
        findTurnId: threadFindTurnId,
        findFocusNonce,
        linkedTurnId: messageLinkRequest?.threadKey === navigation.selectedThreadKey ? messageLinkRequest?.turnId : undefined,
        linkedMessageId:
          messageLinkRequest?.threadKey === navigation.selectedThreadKey
            ? messageLinkRequest?.messageId
            : undefined,
        linkedMessageRequestKey:
          messageLinkRequest?.threadKey === navigation.selectedThreadKey
            ? messageLinkRequest?.nonce
            : undefined,
        onLinkedMessageHandled: () => {
          setMessageLinkRequest(undefined);
        },
        onFindOpenChange: (open: boolean) => {
          // The bar only ever calls this to close itself (Escape / ✕). Clear both
          // the manual toggle and any deep-link request so it stays closed.
          if (!open) {
            setManualFindOpen(false);
            setFindRequest(undefined);
          }
        },
        workspaceActionsBlocked: navigation.selectedWorkspaceHandoffPending,
        onEditEnvironments: handleEditEnvironments,
        onHandoffThreadWorkspace: navigation.selectedThread && !navigation.selectedWorkspaceHandoffPending
          ? handleHandoffThreadWorkspace : undefined,
        onRecreateThreadWorktree: navigation.selectedThread && !navigation.selectedWorkspaceHandoffPending
          ? handleRecreateThreadWorktree : undefined,
        onMoveThreadToMainCheckout: navigation.selectedThread && !navigation.selectedWorkspaceHandoffPending
          ? handleMoveThreadToMainCheckout : undefined,
        onSetThreadCheckoutHibernation: navigation.selectedThread && navigation.setThreadCheckoutHibernation
          ? handleSetThreadCheckoutHibernation : undefined,
        selectedThreadArchived: navigation.selectedThreadArchived,
        onRestoreArchivedThread: desktopApi?.restoreThread && navigation.selectedThread
          && (!activeFederationTarget || navigation.selectedThread.federation?.capabilities?.includes("turn_control"))
          ? handleRestoreArchivedThread : undefined,
        onLoadOlder: session.loadOlder,
        onLoadThreadDetails: session.loadDetails,
        onLiveTranscriptEntry: session.upsertLiveTranscriptEntry,
        onCancelLaunchpad: handleCancelLaunchpad,
        launchpadCancelRequest,
        composerFocusRequest,
        onComposerFocusRequestHandled: handleComposerFocusRequestHandled,
        composerInsertRequest,
        onComposerInsertRequestHandled: handleComposerInsertRequestHandled,
        onDetachLaunchpadParent: handleDetachLaunchpadParent,
        onSelectLaunchpadParent: handleSelectLaunchpadParent,
        // The composer's 5th argument is `extraDirectoryPaths` (draft
        // `@`-references); the hook's 5th is `parentThreadId` (resolved from
        // the launchpad draft internally), so map positions explicitly.
        onMaterializeLaunchpad: (
          directoryKey,
          input,
          collaborationMode,
          reviewTarget,
          extraDirectoryPaths,
          scheduledFor,
        ) =>
          navigation.materializeDirectoryLaunchpad(
            directoryKey,
            input,
            collaborationMode,
            reviewTarget,
            undefined,
            extraDirectoryPaths,
            scheduledFor,
            (thread, composerScopeKey) =>
              handoffLaunchpadComposer(composerDraftStore, composerScopeKey, thread, desktopApi),
          ),
        onPendingStatusChange: session.setPendingStatusText,
        onRefreshNavigation: refreshReplyNavigation,
        onUserRepliedToThread: reportUserRepliedToThread,
        onSetExecutionMode: navigation.selectedThread ? handleSetExecutionMode : undefined,
        onSetAcpRuntimeOption: navigation.selectedThread ? handleSetAcpRuntimeOption : undefined,
        onCancelExecutionModeQueue: navigation.selectedThread ? handleCancelExecutionModeQueue : undefined,
        onSetThreadModelSettings: navigation.selectedThread ? handleSetThreadModelSettings : undefined,
        onSetThreadPrAutoDispatch: navigation.selectedThread ? handleSetThreadPrAutoDispatch : undefined,
        localMachineLabel: localMachine.label,
        onSetThreadLock: navigation.selectedThread ? handleSetThreadLock : undefined,
        onCancelThreadPrAutoDispatch: navigation.selectedThread ? handleCancelThreadPrAutoDispatch : undefined,
        onSendThreadPrAutoDispatchNow: navigation.selectedThread ? handleSendThreadPrAutoDispatchNow : undefined,
        onRestoreWorktree: navigation.restoreWorktree,
        onTranscriptViewportChange: session.setViewport,
        onExpandedTranscriptActivityIdsChange:
          session.setExpandedTranscriptActivityIds,
        onExpandedTranscriptWorkPhaseGroupIdsChange:
          session.setExpandedTranscriptWorkPhaseGroupIds,
        onRenderedTranscriptEntryLimitChange:
          session.setRenderedTranscriptEntryLimit,
        onUpdateLaunchpad: navigation.updateDirectoryLaunchpad,
        onUpdatePendingMcpInteraction: session.updatePendingMcpInteraction,
        onUpdatePendingUserInput: session.updatePendingUserInput,
        removeOptimisticMessage: session.removeOptimisticMessage,
        transcriptViewport: session.viewport,
      } satisfies ThreadViewProps
    );
  }
  const selectedThreadPending =
    Boolean(navigation.selectedThreadKey) &&
    !navigation.selectedThread &&
    !navigation.selectedLaunchpad &&
    (navigation.loading || navigation.refreshing);
  const threadDetailPending =
    mainView === "thread" && (!ThreadViewComponent || selectedThreadPending);

  // Compile JSX separately from setup so both functions stay optimizable by V8.
  function renderAppLayout() {
    return (
      <FederationDisplayLabelsProvider health={liveFederationHealth}>
      <ThreadTodoCountsContext.Provider value={todoStaleness.activeOpenByThreadKey}>
      <ThreadTodoRevealContext.Provider value={threadTodosView ? revealThreadTodos : undefined}>
      <StackRailContext.Provider value={openStackRail}>
      <StackNavigationContext.Provider value={stackNavigation}>
      <TodoDispatchProvider
        api={desktopApi}
        backends={backendSummaries.backends}
        backendsTarget={activeFederationTarget}
        todos={threadTodoController.openTodos}
        localCodexFastAllowed={props.settings.snapshot?.models?.codex.allowFast?.value ?? true}
      >
      <OperatorWaitsContext.Provider value={operatorWaitsContext}>
      <ThreadDependencyIndicatorsContext.Provider value={threadDependencyContext}>
      <ThreadPrWatchIndicatorsContext.Provider value={threadPrWatchContext}>
      <ThreadForgeAutomationProvider directories={navigation.directories}>
      {/* A peer's thread merges on its owner, which holds the thread's
          attachments and merge holds; see threadPullRequestMergeTarget. */}
      <WorkflowNavigation.Provider value={desktopApi?.workflow && !readRendererFederationTarget() ? openWorkflows : undefined}>
      <PullRequestMergeProvider
        desktopApi={desktopApi}
        showNotice={showAppNotice}
      >
      <ThreadProvidersContext.Provider value={threadProviders}>
      <ThreadProviderCatalogsContext.Provider value={threadProviderCatalogs}>
      <ProjectFolderActionsContext.Provider value={projectMove.actions}>
      <ThreadHandoffBandContext.Provider value={threadHandoffBand}>
      <ThreadMaintenanceLauncherContext.Provider value={canMaintainThreads ? openThreadMaintenance : undefined}>
      <ArchiveSettledLauncherContext.Provider value={settledRun.openArchiveSettled}>
      <TranscriptLinkProvider
        localInstanceId={liveFederationHealth?.instanceId}
        activeThread={navigation.selectedThread}
        onOpenRemoteViewer={openRemoteViewerFromLink}
        onShowThread={showThreadFromLink}
        threads={windowThreads}
      >
        <EvacuationHost
          desktopApi={desktopApi}
          threads={navigation.threads}
          queuedMessageThreadKeys={queuedMessageThreadKeys}
          projectFor={handoffProjectFor}
          targets={threadHandoffTargets}
          findRepository={findThreadHandoffRepository}
          loadTargetBackends={loadThreadHandoffTargetBackends}
          showThread={showThreadFromLink}
        />
        {sendToMachineThread && sendToMachineSource ? (
          <LiveThreadHandoff store={threadHandoffStore} handoffId={dialogHandoff?.handoffId}>
            {(liveHandoff) => (
              <SendThreadToMachineDialog
                key={sendToMachineKey}
                source={sendToMachineSource}
                targets={threadHandoffTargets}
                findRepository={findThreadHandoffRepository}
                loadTargetBackends={loadThreadHandoffTargetBackends}
                desktopApi={desktopApi}
                fullAccessWarningDismissed={settings.snapshot?.experimental.fullAccessRiskWarningDismissed.value ?? false}
                onDismissFullAccessWarning={handleDismissFullAccessRiskWarning}
                {...(liveHandoff ? { transfer: liveHandoff } : {})}
                {...(sendToMachineEntry.flyFrom ? { flyFrom: sendToMachineEntry.flyFrom } : {})}
                {...(sendToMachineEntry.initialChoice
                  ? { initialChoice: sendToMachineEntry.initialChoice }
                  : {})}
                onClose={closeSendToMachine}
                onSend={(request) => sendThreadToMachine(sendToMachineThread, request)}
                onMinimise={(from) => {
                  if (dialogHandoff) minimiseHandoff(dialogHandoff, from);
                }}
                onCancelTransfer={() => {
                  if (dialogHandoff) threadHandoffs.cancel(dialogHandoff.handoffId);
                }}
                onRetryNow={() => {
                  if (dialogHandoff) threadHandoffs.retryNow(dialogHandoff.handoffId);
                }}
              />
            )}
          </LiveThreadHandoff>
        ) : null}
        {remoteProjectDialog}
        {projectMove.dialog}
        {continueAfter ? (
          <ContinueAfterDialog
            key={`${continueAfter.thread.federation?.ref.target.scope === "remote" ? continueAfter.thread.federation.ref.target.instanceId : "local"}:${continueAfter.thread.source}:${continueAfter.thread.id}`}
            desktopApi={desktopApi}
            {...(todoLocalMachine.instanceId ? { localInstanceId: todoLocalMachine.instanceId } : {})}
            thread={continueAfter.thread}
            {...(continueAfter.returnFocus ? { returnFocus: continueAfter.returnFocus } : {})}
            onClose={() => setContinueAfter(undefined)}
          />
        ) : null}
        {threadMaintenance.session ? (
          // Mounted for the whole session, hidden while minimized, so a scan or
          // run that ends meanwhile lands in it.
          <ThreadMaintenanceDialog
            key={threadMaintenance.session.id}
            desktopApi={desktopApi}
            policy={settings.snapshot?.worktrees?.archive}
            hibernationPolicy={settings.snapshot?.worktrees?.hibernate}
            {...(threadMaintenance.session.projectKey ? { projectKey: threadMaintenance.session.projectKey } : {})}
            settled={settledRun.dialogSettled}
            settledOnly={settledRun.settledOnly}
            minimized={threadMaintenance.session.minimized}
            onMinimize={threadMaintenance.minimize}
            onStatus={threadMaintenance.report}
            onOpenThread={(thread) => {
              threadMaintenance.minimize();
              showThreadFromLink({ backend: thread.backend as AppServerBackendKind, threadId: thread.threadId });
            }}
            onClose={threadMaintenance.discard}
          />
        ) : null}
        {codexLoginProfile ? (
          <CodexAuthProfileLoginDialog
            desktopApi={desktopApi}
            profile={codexLoginProfile.name}
            displayName={codexLoginProfile.displayName}
            {...(codexLoginProfile.reauthenticate ? { reauthenticate: true } : {})}
            onCancel={() => setCodexLoginProfile(undefined)}
            onAuthenticated={settings.refresh}
          />
        ) : null}
        <AppTitleBar
          desktopApi={desktopApi}
          onOpenMessagingActivity={openMessagingActivityWindow}
          onOpenMessagingSettings={openMessagingSettings}
          layout={{
            sidebarOpen: !sidebarHidden,
            railOpen: contextRailPinned,
            onToggleSidebar: toggleSidebar,
            onToggleRail: toggleContextRail,
          }}
          starMap={starMapControls}
          actions={mastheadActions}
        />
        <AllMachinesViewContext.Provider value={allMachinesViewContext}>
        <ContextMoonPreferencesProvider
          style={
            settings.snapshot?.general.appearance.contextMoon?.value
              ?? DESKTOP_CONTEXT_MOON_STYLE_DEFAULT
          }
          autoCompactionRules={settings.snapshot?.models?.autoCompaction}
        >
        <div
          ref={appShellRef}
          className="app-shell"
          data-sidebar-hidden={sidebarHidden ? "true" : undefined}
          style={{ "--sidebar-width": `${sidebarWidthRef.current}px` } as CSSProperties}
        >
          <Sidebar
            mastheadVoiceControl={directorVoiceControl}
            mastheadNotificationsControl={agentNotices.control}
            onOpenFactory={desktopApi?.openFactoryWindow}
            footerStatus={windowFederationTarget ? undefined : (
              <CodexUpdatePill
                desktopApi={desktopApi}
                codexIdentity={codexUpdateIdentity(settings.snapshot)}
              />
            )}
            inert={layerView !== undefined}
            directoryDisclosure={navigation.directoryDisclosure}
            pendingLaunchpadCreations={navigation.sidebarLaunchpadCreations}
            pendingThreadStartRows={navigation.pendingThreadStartRows}
            subthreadLaunchpadDrafts={navigation.subthreadLaunchpadDrafts}
            onSelectPendingLaunchpad={(entry) => {
              if (isPendingThreadStartSelectionKey(entry.selectionKey)) {
                if (!isSubthreadLaunchpadDraft(entry) && entry.input.length && !entry.threadKey) {
                  setMainView("thread");
                  navigation.selectPendingLaunchpad(entry.selectionKey);
                } else {
                  const target = navigation.pendingThreadStartTarget(entry.selectionKey);
                  if (target) showThreadFromLink(target);
                }
                return;
              }
              setMainView("thread");
              if (isSubthreadLaunchpadDraft(entry)) {
                navigation.selectDirectoryLaunchpad(entry.directoryKey);
              } else {
                navigation.selectPendingLaunchpad(entry.selectionKey);
              }
            }}
            onDiscardSubthreadDraft={handleDiscardSubthreadDraft}
            onDetachSubthreadDraft={(draft) => {
              navigation.detachSubthreadLaunchpad(draft.directoryKey);
            }}
            addingProjectDirectory={navigation.pickingDirectory}
            backends={windowBackendSummaries.backends}
            remoteBackends={remoteSidebarBackends}
            onRefreshRateLimits={windowBackendSummaries.refreshRateLimits}
            onRequestAntigravityQuota={windowBackendSummaries.requestAntigravityQuota}
            browseMode={navigation.browseMode}
            attentionScope={navigation.attentionScope}
            onAttentionScopeChange={navigation.setAttentionScope}
            reactionFilter={navigation.reactionFilter}
            onReactionFilterChange={navigation.setReactionFilter}
            directoryFilter={navigation.directoryFilter}
            onDirectoryFilterChange={navigation.setDirectoryFilter}
            directoryFilterDialogRequest={directoryFilterDialogRequest}
            {...allMachinesShell.sidebarExtras}
            pinnedThreadsOnTop={navigation.pinnedThreadsOnTop}
            pinnedGroupCollapsed={navigation.pinnedGroupCollapsed}
            onSetPinnedGroupCollapsed={navigation.setPinnedGroupCollapsed}
            creatingThread={navigation.creatingThread}
            error={navigation.error}
            attentionPromoteOnTurnEnd={
              settings.snapshot?.general.attentionPromoteOnTurnEnd?.value ?? true
            }
            runtimeIdentity={runtimeIdentity}
            activeProfile={profiles.activeProfile}
            profiles={profiles.profiles}
            loaded={navigation.loaded}
            loading={navigation.loading}
            providerRefresh={navigation.providerRefresh}
            approvalRequestThreadKeys={session.approvalRequestThreadKeys}
            inputRequestThreadKeys={session.inputRequestThreadKeys}
            terminalThreadKeys={terminalThreadKeys}
            onOpenThreadTerminal={terminals.openPanel}
            queuedMessageThreadKeys={queuedMessageThreadKeys}
            draftThreadKeys={draftThreadKeys}
            unassignedThreadDraftCount={unassignedThreadDraftCount}
            composerSourceThreadKey={navigation.composerSourceThreadKey}
            revealSelectedThreadRequest={revealSelectedThreadRequest}
            onRevealSelectedThreadComplete={threadJump.completePeekRestore}
            onRevealSelectedThread={revealSelectedThreadInList}
            projectRevealRequest={projectRevealRequest}
            projectIndexHidden={projectIndexHidden}
            onProjectIndexHiddenChange={setProjectIndexHiddenPersisted}
            density={props.appearanceController.appearance.density}
            onDensityChange={(density) => props.appearanceController.setDensity(density)}
            onOpenAppearanceSettings={() => openSettingsSection("general")}
            projectIndexWidth={projectIndexWidth}
            onProjectIndexWidthChange={setProjectIndexWidthPersisted}
            selectedItemKey={navigation.selectedItemKey}
            thinkingThreadKeys={session.thinkingThreadKeys}
            agentCommandThreadKeys={session.agentCommandThreadKeys}
            threads={windowThreads}
            automationsActive={false}
            automationsSchedulingStatus={automationsSchedulingStatus}
            threadSearchActive={mainView === "search"}
            settingsActive={mainView === "settings"}
            onBrowseModeChange={navigation.setBrowseMode}
            newThreadDirectoryLabel={navigation.newThreadDirectoryLabel}
            onCreateThread={async () => {
              setMainView("thread");
              await navigation.createThread();
            }}
            onCreateThreadWithoutDirectory={async () => {
              setMainView("thread");
              await navigation.createThread(undefined, undefined, {
                forceWorkspace: true,
              });
            }}
            newThreadFederationTargets={newThreadFederationTargets}
            remoteProjectActions={remoteProjectActions}
            localMachineLabel={federationLocalDisplayLabel(liveFederationHealth)}
            localApplications={settings.snapshot?.applications}
            contextWindows={navigation.contextWindows}
            readOpenThreadContext={readOpenThreadContext}
            platform={desktopApi?.platform}
            onRevealPath={revealProjectPath}
            onMoveProject={projectMove.actions.onMoveProject}
            checkFederationTargetProject={checkFederationTargetProject}
            onCreateThreadOnFederationTarget={createThreadOnFederationTarget}
            onSendThreadToMachine={listedThreadHandoffTargets.length > 0
              ? setSendToMachineThread
              : undefined}
            onContinueAfter={canContinueAfter
              ? (thread, returnFocus) => setContinueAfter({ thread, returnFocus })
              : undefined}
            onAddProjectDirectory={readRendererFederationTarget()
              ? undefined
              : addProjectDirectory}
            readThreadWorktreeAvailability={navigation.readThreadWorktreeAvailability}
            readSubthreadWorktreeBase={navigation.readSubthreadWorktreeBase}
            onCreateSubthread={async (thread, mode, machine) => {
              setMainView("thread");
              await navigation.createSubthread(thread, mode, machine);
            }}
            onForkThread={async (thread, mode) => {
              setMainView("thread");
              await navigation.forkThread(thread, mode);
            }}
            onOpenWorkflows={desktopApi?.workflow && !readRendererFederationTarget() ? openWorkflows : undefined}
            onOpenAutomations={() => {
              void desktopApi?.openAutomationsWindow?.();
            }}
            onOpenThreadSearch={() => {
              toggleGlobalThreadSearch();
            }}
            onSearchAllThreads={(query) => {
              threadSearchState.requestSearch(query);
              setMainView("search");
            }}
            jumpPaletteSettings={jumpPaletteSettings}
            onOpenLaunchpad={async (directory, preferredBackend) => {
              setMainView("thread");
              await allMachinesShell.directoryActions.openDirectoryLaunchpad(directory, preferredBackend);
            }}
            onOpenSettings={() => {
              openSettingsSection(undefined);
            }}
            onOpenProfile={profiles.openProfile}
            onRequestComposerFocus={handleSidebarComposerFocus}
            onSelectThread={(thread, options) => {
              setMainView("thread");
              if (options?.focusComposer && options.focusOrigin) {
                requestComposerFocus(threadSummaryIdentityKey(thread), options.focusOrigin);
              } else {
                setComposerFocusRequest(undefined);
              }
              navigation.selectThread(thread);
            }}
            threadJumpOpen={threadJump.open}
            onThreadJumpOpenChange={(open) => {
              // Every close (Escape, scrim click, picking a thread) goes through
              // closeJump, so the toggle state can't drift from what's on screen.
              if (open) {
                threadJump.openJump();
                return;
              }
              threadJump.closeJump();
            }}
            onJumpToProject={(directory) => {
              setSidebarHiddenPersisted(false);
              setMainView("thread");
              void allMachinesShell.directoryActions.openDirectoryLaunchpad(directory);
            }}
            onJumpToThread={(thread) => {
              setMainView("thread");
              parkJumpFocus();
              requestJumpComposerFocus(thread);
              navigation.selectThread(thread);
              // Reveal on the next frame, once the new selection has rendered.
              // Do it even when the sidebar is hidden (⌘B): peek it open for the
              // scroll, because hidden rows reveal asynchronously as their
              // collapsed containers reopen, and hold that peek until ThreadRow
              // reports the selected row mounted and scrolled. The offset
              // survives restoring the hidden preference, and an instant scroll
              // avoids dismissing the peek partway through an animation.
              const instant = threadJump.beginRevealPeek();
              requestAnimationFrame(() => revealSelectedThreadInList({ instant }));
            }}
            onJumpToRemoteThread={(thread) => {
              const ref = thread.federation?.ref;
              if (!ref) {
                return;
              }
              // Pin first (viewer-owned overlay row), then refresh so the
              // merged snapshot carries the new row, then select it — the
              // selection scopes ThreadView's IPC to the owning instance via
              // selectedThreadFederationTarget.
              const instant = threadJump.beginRevealPeek();
              parkJumpFocus();
              void (async () => {
                let pinResponse: AddRemoteThreadPinResponse | undefined;
                try {
                  pinResponse = await desktopApi?.addRemoteThreadPin?.({
                    ref,
                    summary: thread,
                    instanceLabel: thread.federation?.instanceLabel,
                  });
                } catch (error) {
                  console.warn("Pinning the remote thread failed.", error);
                }
                await navigation.refresh("action/remote-pin-add", pinResponse?.publication);
                setMainView("thread");
                requestJumpComposerFocus(thread);
                navigation.selectThread(thread);
                requestAnimationFrame(() =>
                  revealSelectedThreadInList({ instant }),
                );
              })();
            }}
            onRemoveRemoteThreadPin={async (thread) => {
              const ref = thread.federation?.ref;
              if (!ref) {
                return;
              }
              try {
                await desktopApi?.removeRemoteThreadPin?.({ ref });
              } catch (error) {
                console.warn("Removing the remote thread pin failed.", error);
              }
              await navigation.refresh("action/remote-pin-remove");
            }}
            onStopThread={sidebarThreadActions.stopThread}
            onArchiveThread={navigation.archiveThread}
            onArchiveThreads={navigation.archiveThreads}
            onArchiveDirectories={desktopApi?.removeNavigationDirectory ? navigation.archiveDirectories : undefined}
            onMarkDirectoriesSeen={desktopApi?.markNavigationDirectorySeen ? navigation.markDirectoriesSeen : undefined}
            onMarkThreadsSeen={
              desktopApi?.markThreadSeen ? navigation.markThreadsSeen : undefined
            }
            onMarkThreadUnread={
              desktopApi?.markThreadSeen ? navigation.markThreadUnread : undefined
            }
            onRenameThread={navigation.renameThread}
            onRequestTitleRename={requestTitleRename}
            onThreadsArchived={offerArchiveUndo}
            onSetThreadReaction={navigation.setThreadReaction}
            onSetThreadLock={navigation.setThreadLock}
            onSetThreadCheckoutHibernation={navigation.setThreadCheckoutHibernation}
            onSetThreadPin={navigation.setThreadPin}
            onReorderThreadPins={navigation.reorderThreadPins}
            onSetThreadParent={navigation.setThreadParent}
            onUnlinkThreads={navigation.unlinkThreads}
            onUpdateSubthreadOrder={navigation.updateSubthreadOrder}
            onSetSubthreadsCollapsed={navigation.setSubthreadsCollapsed}
            onSetDirectoryPin={allMachinesShell.directoryActions.setDirectoryPin}
            onSetProjectCheckoutGroup={desktopApi?.setProjectCheckoutGroup}
            onPickProjectCheckout={desktopApi?.pickDirectoryFromDisk ? async () => {
              const picked = await desktopApi.pickDirectoryFromDisk!();
              return picked.canceled ? undefined : picked.path;
            } : undefined}
            onReorderDirectoryPins={allMachinesShell.directoryActions.reorderDirectoryPins}
            onSetDirectoryThreadsCollapsed={
              allMachinesShell.directoryActions.setDirectoryThreadsCollapsed
            }
            onSetDirectorySettledCollapsed={allMachinesShell.directoryActions.setDirectorySettledCollapsed}
            onSetDirectorySnoozedCollapsed={allMachinesShell.directoryActions.setDirectorySnoozedCollapsed}
            onSetThreadSettled={desktopApi?.setThreadSettled ? threadPlacementActions.settle : undefined}
            onThreadPlacementUndo={threadPlacementActions.offer}
            onSetThreadSnooze={desktopApi?.setThreadSnooze ? threadPlacementActions.snooze : undefined}
            snoozeClockNow={navigation.snoozeClockNow}
            onSettleDirectoryUnpinned={desktopApi?.settleDirectoryUnpinned ? threadPlacementActions.settleProject : undefined}
            federationOwnerSettle={federationOwnerSettle}
            onSetProjectForgeAutomation={
              desktopApi?.setProjectForgeAutomation
                ? allMachinesShell.directoryActions.setProjectForgeAutomation
                : undefined
            }
            onListProjectHeldWakeups={navigation.listProjectHeldWakeups}
            onResolveProjectHeldWakeups={navigation.resolveProjectHeldWakeups}
            federationOwnerForgeAutomation={federationOwnerForgeAutomation}
            peerForgeAutomationInstanceIds={peerForgeAutomationInstanceIds}
            onRemoveDirectory={(directory) =>
              allMachinesShell.directoryActions.removeDirectory(directory)}
            onOpenForgePermissions={readRendererFederationTarget()
              ? undefined
              : (repository) => openSettingsSection("git", encodeForgeRulesRoute(repository))}
            onPrefetchPullRequests={pullRequests.prefetch}
            onPrefetchGitWorkingState={gitWorkingState.prefetch}
            onPrefetchTranscript={session.prefetch}
            onDetachPullRequest={sidebarThreadActions.detachPullRequest}
            onUnbindMessagingBinding={unbindMessagingBinding}
            onCopyThreadDiagnostics={
              desktopApi?.readAppMetadata ? copyThreadDiagnosticsInfo : undefined
            }
          />
          <XrayMode
            density={props.appearanceController.appearance.density}
            enabled={!sidebarHidden && layerView === undefined}
            platform={desktopApi?.platform}
          />
          {/* Sibling of the sidebar, not a child: the seam straddles the
              sidebar's border, which the aside's overflow clip would cut off. */}
          {sidebarHidden ? null : (
            <SidebarResizeHandle
              inert={layerView !== undefined}
              onResizeStart={startSidebarResize}
              onResizeByKeyboard={(delta) => resizeSidebar(sidebarWidthRef.current + delta)}
              sidebarWidth={sidebarWidth}
              sidebarMinWidth={sidebarMinWidth}
              sidebarMaxWidth={sidebarMaxWidth}
            />
          )}

          <main
            ref={mainRef}
            // Only a resting place for focus between a ⌘K jump and the
            // composer taking it; never a Tab stop.
            tabIndex={-1}
            inert={layerView ? true : undefined}
            className={`app-main${
              threadDetailPending ? " app-main--thread-detail-pending" : ""
            }`}
          >
            {mainView === "search" ? (
              <ThreadSearchPanel
                desktopApi={desktopApi}
                onOpenMessagingActivity={openMessagingActivityWindow}
                onOpenMessagingSettings={openMessagingSettings}
                layout={{
                  sidebarOpen: !sidebarHidden,
                  railOpen: contextRailPinned,
                  onToggleSidebar: toggleSidebar,
                  onToggleRail: toggleContextRail,
                }}
                masthead={mastheadActions}
                history={historyNav}
                remotePeerOffline={remotePeerOffline}
                state={threadSearchState}
                threads={windowThreads}
                files={windowFederationTarget ? undefined : projectSearchFiles}
                {...allMachinesShell.searchExtras}
                onClose={() => {
                  // Esc pops the search screen off the history stack (same as the
                  // title-bar Back button); if there's nowhere to go back to,
                  // just leave the search view.
                  if (history.canGoBack) {
                    history.goBack();
                  } else {
                    setMainView("thread");
                  }
                }}
                onOpenResult={async (result) => {
                  const plan = planSearchResultOpen(result, windowFederationTarget);
                  if (plan.kind === "owner-window") {
                    await desktopApi?.openFederationWindow?.({
                      target: plan.target,
                      initialThread: plan.initialThread,
                    });
                    return;
                  }
                  if (plan.kind === "main-window") {
                    await desktopApi?.openThreadInMainWindow?.({
                      backend: plan.backend,
                      threadId: plan.threadId,
                    });
                    return;
                  }
                  if (plan.federationTarget && !windowFederationTarget) {
                    // A peer's thread joins this window's sidebar first, as a
                    // thread link or Cmd+K adds it.
                    try {
                      await ensureWindowThreadMounted(
                        desktopApi ?? {},
                        plan,
                        navigation.threads,
                        false,
                        result.federation?.instanceLabel,
                      );
                    } catch (error) {
                      // Its owner's window needs no pin here, so the click
                      // still opens the thread.
                      console.warn("Adding the remote thread to this PwrAgent failed.", error);
                      openRemoteViewerFromLink({
                        backend: plan.backend,
                        instanceId: plan.federationTarget.instanceId,
                        threadId: plan.threadId,
                      });
                      return;
                    }
                  }
                  // Deep-link to the match: open the thread with the find bar
                  // seeded with the search query so it highlights + scrolls the
                  // matched message into view (auto-loading older history if the
                  // match lives further up than the first page).
                  // The query that produced the results, not text typed since.
                  const searchSnapshot = threadSearchState.getSnapshot();
                  const seed = (searchSnapshot.response?.query ?? searchSnapshot.query).trim();
                  setFindRequest(
                    seed
                      ? {
                          query: seed,
                          threadKey: plan.threadKey,
                          turnId: result.turnId,
                        }
                      : undefined,
                  );
                  setMainView("thread");
                  await navigation.showThread(plan);
                }}
                onOpenResultInRemoteViewer={windowFederationTarget
                  ? undefined
                  : ({ ref }) => {
                      if (!isRemoteFederationTarget(ref.target)) return;
                      openRemoteViewerFromLink({
                        backend: ref.backend,
                        instanceId: ref.target.instanceId,
                        threadId: ref.threadId,
                      });
                    }}
              />
            ) : threadDetailPending ? (
              <section className="thread-view thread-view--pending">
                <ThreadPlaceholderHeader
                  desktopApi={desktopApi}
                  title="Loading..."
                  onOpenMessagingActivity={openMessagingActivityWindow}
                  onOpenMessagingSettings={openMessagingSettings}
                  layout={{
                    sidebarOpen: !sidebarHidden,
                    railOpen: contextRailPinned,
                    onToggleSidebar: toggleSidebar,
                    onToggleRail: toggleContextRail,
                  }}
                  masthead={mastheadActions}
                  history={historyNav}
                  starMap={starMapControls}
                />
              </section>
            ) : ThreadViewComponent ? (
              <MarkdownRenderingOptionsProvider
                incrementalEnabled={
                  markdown?.incrementalRendering.value ?? startupMarkdown?.incrementalRendering ?? false
                }
                mathEnabled={markdown?.mathRendering.value ?? startupMarkdown?.mathRendering ?? false}
              >
                <InteractiveSvgPreferencesProvider value={interactiveSvgPreferences}>
                  <HtmlPreviewPreferencesProvider
                    runScripts={
                      settings.snapshot?.general.htmlPreviewRunScripts?.value ?? false
                    }
                  >
                    <ThreadViewComponent {...threadViewProps} />
                  </HtmlPreviewPreferencesProvider>
                </InteractiveSvgPreferencesProvider>
              </MarkdownRenderingOptionsProvider>
            ) : null}
            <DesktopThreadTerminalDock
              desktopApi={desktopApi}
              terminals={terminals}
              minimumContrast={
                settings.snapshot?.general.appearance.terminalMinimumContrast?.value ?? false
              }
              host={terminalHost.host}
              activeThread={
                terminalHost.attached && mainView !== "search" && !threadDetailPending
                  ? threadViewProps.selectedThread : undefined
              }
              selectedThread={threadViewProps.selectedThread}
              composerDisabled={threadViewProps.composerDisabled}
              dock={terminalDock}
              peers={liveFederationHealth?.peers}
              issueComposerInsertRequest={issueComposerInsertRequest}
            />
          </main>

          {mainView === "settings" ? (
            <SettingsSheet layerRef={layerRef} onClose={() => setMainView("thread")}>
              <Suspense fallback={null}>
                <LazySettingsScreen
                  appearanceController={props.appearanceController}
                  banner={<FactoryReturnBar desktopApi={desktopApi} />}
                  skillProfileDirectories={navigation.directories}
                  skillProfileThreads={navigation.threads}
                  cachedBackends={windowBackendSummaries.backends}
                  claudeSignIn={claudeSignIn.controls}
                  desktopApi={desktopApi}
                  initialSection={settingsInitialSection}
                  initialSubsection={settingsInitialSubsection}
                  openRequest={settingsOpenRequest}
                  presentation="sheet"
                  resume={settingsResumeMemory}
                  pendingGuidedSetup={settingsDeepLink.pendingGuidedSetup}
                  profileCreateRequested={profileCreateRequested}
                  profiles={profiles}
                  registerLeaveGuard={registerSettingsLeaveGuard}
                  onOpenWorkflows={desktopApi?.workflow && !readRendererFederationTarget() ? openWorkflows : undefined}
                  searchFocusRequest={findFocusNonce}
                  settings={settings}
                  onClose={() => setMainView("thread")}
                  onPendingGuidedSetupConsumed={settingsDeepLink.clearPendingGuidedSetup}
                  onProfileCreateRequestHandled={clearProfileCreateRequest}
                  onOpenThread={(target) => {
                    setMainView("thread");
                    void navigation.showThread(target);
                  }}
                  onShowNotice={showAppNotice}
                  onThreadArchived={({ backend, threadId, archivedAt }, title, onRestored) => {
                    offerArchiveUndo([{ backend, threadId, remote: false, archivedAt }], { title, onRestored });
                  }}
                />
              </Suspense>
            </SettingsSheet>
          ) : null}

          {desktopApi?.scriptWorkbench && !readRendererFederationTarget() && <ScriptWorkbenchHost desktopApi={desktopApi} />}

          {onboardingOpen !== null && settings.snapshot ? (
            <Suspense fallback={null}>
              <LazyGetStarted
                isReplay={onboardingOpen === "replay"}
                bootInfo={bootInfo}
                settings={settings}
                desktopApi={desktopApi}
                claudeSignIn={claudeSignIn.controls}
                onComplete={async () => {
                  // Start in an existing profile. Mark first run complete
                  // and start the deferred Codex `listThreads` prefetch in
                  // one call (#500). A replay never touches onboarding. A
                  // bootstrap Start comes here only when the new profile's
                  // window failed to take over; that profile's own window
                  // runs its completion and prefetch, so this just closes.
                  if (
                    onboardingOpen !== "replay"
                    && bootInfo?.mode !== "bootstrap"
                    && desktopApi?.completeOnboardingCodexBootstrap
                  ) {
                    await desktopApi.completeOnboardingCodexBootstrap({
                      connect: true,
                    });
                    await settings.refresh();
                  } else if (onboardingOpen === "replay") {
                    await settings.refresh();
                  }
                  await navigation.refresh();
                  window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
                  setOnboardingOpen(null);
                }}
                onDismiss={(persistCompleted) => {
                  if (persistCompleted) {
                    // Started without an agent: persist `completed = true`
                    // so first run doesn't open again, with `connect: false`
                    // so no Codex threads load under an unverified identity.
                    void desktopApi?.completeOnboardingCodexBootstrap?.({
                      connect: false,
                    }).then(() => settings.refresh());
                  }
                  setOnboardingOpen(null);
                }}
              />
            </Suspense>
          ) : null}

          <CodexConfigWarningBanner
            desktopApi={desktopApi}
            preferencesLoaded={
              Boolean(props.settings.snapshot)
              || !desktopApi?.readSettings
            }
            dismissedWarningIds={props.settings.snapshot?.experimental.codexConfigWarningsDismissed?.value}
            onSuppressWarning={suppressCodexWarning}
          />
          <FederationShutdownNotices desktopApi={desktopApi} onNoticeChanged={syncFederationShutdownNotice} />
          <CloudflareSignInNotice
            desktopApi={desktopApi}
            health={liveFederationHealth}
            onNoticeChanged={syncCloudflareSignInNotice}
            onRefreshHealth={refreshFederationHealth}
          />
          {!windowFederationTarget ? (
            <>
              <CloudflareTokenExpiryNotice
                health={liveFederationHealth}
                onNoticeChanged={syncCloudflareTokenExpiryNotice}
                onOpenSettings={openFederationSettings}
              />
              <MessagingErrorNotices
                desktopApi={desktopApi}
                onNoticeChanged={syncMessagingErrorNotice}
              />
              <AgentUpdateNotices handlers={agentUpdateNotices} />
              <CodexVersionNotice
                desktopApi={desktopApi}
                snapshot={settings.snapshot}
                onNoticeChanged={syncCodexVersionNotice}
                onOpenCodexSettings={openCodexSettings}
                onManagedBuildsChange={changeCodexManagedBuilds}
                onCheckManagedBuildUpdates={checkCodexManagedBuildUpdates}
                onOpenAiCodexInstalled={refreshAfterOpenAiCodexInstall}
              />
              <CodexLaunchNotice
                discovery={settings.snapshot?.models?.codex?.discovery}
                onNoticeChanged={syncCodexLaunchNotice}
                onOpenCodexSettings={openCodexSettings}
              />
              <CodexRestartNotice
                desktopApi={desktopApi}
                onNoticeChanged={syncCodexRestartNotice}
              />
              <RestartGateNotice
                desktopApi={desktopApi}
                onNoticeChanged={syncRestartGateNotice}
              />
            </>
          ) : null}
          <ArchiveGroupConfirmation controller={archiveGroupConfirmation} />
          <AppNoticeStack
            desktopApi={desktopApi}
            durableNotices={agentNotices.durable}
            onDismissDurable={(id) => {
              const acknowledge = monitorWakeNotices.find((notice) => notice.id === id)?.onDismiss;
              if (acknowledge) acknowledge();
              else dismissAppNotice(id);
            }}
            onOpenThread={showThreadFromLink}
            onSuppressSkillQuestionsWarning={() => settings.writeConfig({
              experimental: { codexSkillQuestionsWarningDismissed: true },
            })}
            onSuppressCodexWarning={suppressCodexWarning}
            transientNotices={[
              { notice: claudeSignIn.notice, onDismiss: claudeSignIn.dismissNotice },
              {
                notice: navigation.archiveCleanupSummaryNotice,
                onDismiss: navigation.dismissArchiveCleanupSummaryNotice,
              },
              {
                notice: settledRun.cleanupNotice,
                onDismiss: navigation.dismissArchiveCleanupProgressNotice,
              },
              {
                notice: navigation.archiveThreadNotice,
                onDismiss: navigation.dismissArchiveThreadNotice,
              },
              ...appNotices.transient.map((notice) => ({
                notice,
                onDismiss: () => dispatchAppNotice({ type: "dismiss-notice", notice }),
              })),
            ]}
          >
            <QuitBlockerQueueToast desktopApi={desktopApi} />
            <EvacuationToast desktopApi={desktopApi} />
            <ThreadMaintenanceMinimizedNotice controller={threadMaintenance} {...settledRun.noticeProps} />
            <AgentThreadRenameNotice desktopApi={desktopApi} onOpenThread={showThreadFromLink} />
            {!windowFederationTarget ? (
              <AppUpdateBanner
                desktopApi={desktopApi}
                showNotice={showAppNotice}
                dismissNotice={dismissAppNotice}
              />
            ) : null}
            {Object.values(handoffTransfers)
              .filter((transfer) => transfer.status === "running" && !isHandoffInDialog(transfer))
              .sort((a, b) => a.startedAt - b.startedAt)
              .map((transfer) => (
                <LiveThreadHandoffToastCard
                  key={transfer.handoffId}
                  store={threadHandoffStore}
                  handoffId={transfer.handoffId}
                  onExpand={() => expandHandoff(transfer)}
                  onCancel={() => threadHandoffs.cancel(transfer.handoffId)}
                  onRetryNow={() => threadHandoffs.retryNow(transfer.handoffId)}
                />
              ))}
          </AppNoticeStack>
          {directorVoiceApi ? (
            <DirectorVoicePanel
              api={directorVoiceApi}
              desktopApi={desktopApi}
              focus={navigation.selectedThread}
              launchpad={navigation.selectedLaunchpad}
              onOpenSettings={openDirectorVoiceSettings}
            />
          ) : null}
        </div>
        </ContextMoonPreferencesProvider>
        </AllMachinesViewContext.Provider>

        {todoFullAccessRiskDialog}
      </TranscriptLinkProvider>
      </ArchiveSettledLauncherContext.Provider>
      </ThreadMaintenanceLauncherContext.Provider>
      </ThreadHandoffBandContext.Provider>
      </ProjectFolderActionsContext.Provider>
      </ThreadProviderCatalogsContext.Provider>
      </ThreadProvidersContext.Provider>
      </PullRequestMergeProvider>
      </WorkflowNavigation.Provider>
      </ThreadForgeAutomationProvider>
      </ThreadPrWatchIndicatorsContext.Provider>
      </ThreadDependencyIndicatorsContext.Provider>
      </OperatorWaitsContext.Provider>
      </TodoDispatchProvider>
      </StackNavigationContext.Provider>
      </StackRailContext.Provider>
      </ThreadTodoRevealContext.Provider>
      </ThreadTodoCountsContext.Provider>
      </FederationDisplayLabelsProvider>
    );
  }

  return renderAppLayout();
}

// Stable handlers let memoized thread rows keep their props across shell renders.
function useSidebarThreadActions(
  desktopApi: DesktopApi | undefined,
  showAppNotice: (notice: AppNoticeToastNotice) => void,
  refreshNavigation: ReturnType<typeof useThreadNavigation>["refresh"],
) {
  const stopThread = useEventCallback(async (thread: NavigationThreadSummary) => {
    try {
      await desktopApi?.stopThread?.({
        backend: thread.source,
        threadId: thread.id,
        federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
      });
    } catch (error) {
      showAppNotice({
        id: `stop-thread:${threadSummaryIdentityKey(thread)}`,
        title: "Couldn't stop the turn",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  const detachPullRequest = useEventCallback(
    async (thread: NavigationThreadSummary, pr: PrSummary) => {
      if (!desktopApi?.detachThreadPullRequest) return;
      await desktopApi.detachThreadPullRequest({
        backend: thread.source,
        // Remote threads detach on their owning instance; without
        // the target the write lands in the viewer's overlay store
        // and reverts on the next remote snapshot.
        federationTarget: thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: thread.id,
        pr,
      });
      await refreshNavigation?.("action/pr-detach");
    },
  );
  return {
    stopThread: desktopApi?.stopThread ? stopThread : undefined,
    detachPullRequest,
  };
}

function isSettingsSection(
  section: string | undefined,
): section is SettingsSection {
  return (
    section !== undefined && SETTINGS_SECTIONS.has(section as SettingsSection)
  );
}

/**
 * A peer window offers Settle only when the peer holds it and lets this
 * machine change its sidebar.
 */
function appStarMapControls(
  desktopApi: Parameters<typeof useFederationHealth>[0]["desktopApi"],
  onOpenFederationSettings: () => void,
) {
  // The Star Map is a whole-federation surface owned by the primary window;
  // federation remote-viewer windows never render its toggle. The map
  // itself lives in a dedicated OS window — the control opens (or
  // focuses) it via main-process IPC.
  return readRendererFederationTarget()
    ? undefined
    : {
        onOpen: () => {
          // The control can mount before useDesktopApi resolves. Report
          // the missing bridge and any rejection from the native handler.
          if (!desktopApi?.openStarMapWindow) {
            console.error(
              "Open Star Map ignored: the desktop bridge is not ready.",
              { bridgePresent: Boolean(desktopApi) },
            );
            return;
          }
          if (desktopApi.replayFixtureActive) {
            console.debug("[star-map-open] invoking main");
          }
          void desktopApi.openStarMapWindow()
            .then(() => {
              if (desktopApi.replayFixtureActive) {
                console.debug("[star-map-open] main acknowledged open");
              }
            })
            .catch((error) => {
              console.error("Opening the Star Map window failed.", error);
            });
        },
        onOpenFederationSettings,
      };
}

function useAppFederationProjects(desktopApi: Parameters<typeof useFederationHealth>[0]["desktopApi"]) {
  const {
    health: liveFederationHealth,
    refresh: refreshFederationHealth,
  } = useFederationHealth({
    desktopApi,
    enabled: true,
  });
  const newThreadFederationTargets = useMemo(
    () =>
      desktopApi?.getNavigationQueryPage && desktopApi?.ensureDirectoryLaunchpad
        ? buildFederationThreadTargets(
            liveFederationHealth,
            readRendererFederationTarget()?.instanceId,
          )
        : [],
    [
      desktopApi?.ensureDirectoryLaunchpad,
      desktopApi?.getNavigationQueryPage,
      liveFederationHealth,
    ],
  );
  // The machine pickers list connected peers only. Lookups that name a
  // thread's or launchpad's machine keep the full list.
  const listedNewThreadFederationTargets = useMemo(
    () => listedFederationPeerTargets(newThreadFederationTargets),
    [newThreadFederationTargets],
  );
  // A peer window offers its projects' Forge Automation only when the peer
  // can store and enforce it, and lets this machine control its turns.
  const federationOwnerForgeAutomation = useMemo(() => {
    const ownerId = readRendererFederationTarget()?.instanceId;
    const capabilities = ownerId === undefined
      ? undefined
      : liveFederationHealth?.peers.find((peer) => peer.id === ownerId)?.capabilities;
    return capabilities?.includes("project_forge_automation") === true
      && capabilities.includes("turn_control");
  }, [liveFederationHealth]);
  // This instance's windows offer the same items on a placeholder row
  // standing for a connected peer's project, under the same rule.
  const peerForgeAutomationInstanceIds = useMemo(() => new Set(
    readRendererFederationTarget()
      ? []
      : (liveFederationHealth?.peers ?? [])
        .filter((peer) => peer.status === "connected"
          && peer.capabilities?.includes("project_forge_automation") === true
          && peer.capabilities.includes("turn_control"))
        .map((peer) => peer.id),
  ), [liveFederationHealth]);
  // Every known machine, the window's owner included, for naming one.
  const federationMachines = useMemo(
    () => buildFederationThreadTargets(liveFederationHealth),
    [liveFederationHealth],
  );
  useEffect(() => {
    return desktopApi?.onWindowFocus?.(() => {
      refreshFederationHealth();
    });
  }, [desktopApi, refreshFederationHealth]);
  return {
    liveFederationHealth, refreshFederationHealth, federationMachines,
    newThreadFederationTargets, listedNewThreadFederationTargets,
    federationOwnerForgeAutomation, peerForgeAutomationInstanceIds,
  };
}

function useFederationOwnerSettle(health: ReturnType<typeof useFederationHealth>["health"]) {
  return useMemo(() => {
    const ownerId = readRendererFederationTarget()?.instanceId;
    const capabilities = ownerId === undefined
      ? undefined
      : health?.peers.find((peer) => peer.id === ownerId)?.capabilities;
    return ownerTakesSettle(capabilities);
  }, [health]);
}

function useShellBackendSummaries(
  desktopApi: DesktopApi | undefined,
  enabled: boolean,
  activeFederationTarget: FederationTarget | undefined,
  remoteReadsSuspended: boolean,
  pollRateLimits: boolean,
) {
  // The sidebar belongs to the window's navigation owner even when its
  // selected transcript belongs to a peer.
  const windowFederationTarget = useMemo(() => readRendererFederationTarget(), []);
  const windowBackendSummaries = useBackendSummaries(desktopApi, {
    enabled,
    federationTarget: windowFederationTarget,
    suspended: Boolean(windowFederationTarget && remoteReadsSuspended),
    pollRateLimits,
  });
  const selectedPeerCatalog = !federationTargetsEqual(activeFederationTarget, windowFederationTarget);
  const selectedPeerBackendSummaries = useBackendSummaries(desktopApi, {
    enabled: enabled && selectedPeerCatalog,
    federationTarget: activeFederationTarget,
    suspended: remoteReadsSuspended,
    pollRateLimits,
  });
  return {
    windowFederationTarget,
    windowBackendSummaries,
    backendSummaries: selectedPeerCatalog ? selectedPeerBackendSummaries : windowBackendSummaries,
  };
}

function useShellHostMachines(
  liveFederationHealth: ReturnType<typeof useFederationHealth>["health"],
  selectedThread: NavigationThreadSummary | undefined,
  remoteTargetCount: number,
  federationMachines: readonly {
    instanceId: string;
    label: string;
    shortLabel?: string;
    celestialIcon?: MachineChipValue["celestialIcon"];
    availability?: string;
  }[],
  activeFederationTarget: FederationTarget | undefined,
  windowFederationTarget: FederationTarget | undefined,
  windowBackendSummaries: Pick<ReturnType<typeof useBackendSummaries>, "backends" | "error">,
  desktopApi: DesktopApi | undefined,
) {
  // This instance, as the machine chips name it.
  const localMachine: MachineChipValue = {
    label: liveFederationHealth?.localLabel ?? "This machine",
    shortLabel: federationLocalDisplayLabel(liveFederationHealth),
    ...(liveFederationHealth?.localCelestialIcon
      ? { celestialIcon: liveFederationHealth.localCelestialIcon }
      : {}),
    ...(liveFederationHealth?.instanceId
      ? { instanceId: liveFederationHealth.instanceId }
      : {}),
  };
  const threadMachine = resolveThreadMachine(
    selectedThread,
    remoteTargetCount,
    localMachine,
    federationMachines,
  );
  const providerHost = useProviderHostContext(
    activeFederationTarget,
    federationMachines,
    selectedThread?.federation?.instanceLabel,
    windowFederationTarget,
    localMachine,
    windowBackendSummaries,
    desktopApi,
  );
  return { localMachine, threadMachine, providerHost };
}

function useRemotePeerOfflineState(
  peerConnectivity: ReturnType<typeof useFederationPeerConnectivity>,
  healthEnabled: boolean | undefined,
  ownerLabel: string | undefined,
) {
  return useMemo(
    () =>
      resolveRemotePeerOfflineState({
        connected: peerConnectivity.connected,
        healthEnabled,
        ownerLabel,
        peerUnavailableReason: peerConnectivity.unavailableReason,
      }),
    [
      healthEnabled,
      ownerLabel,
      peerConnectivity.connected,
      peerConnectivity.unavailableReason,
    ],
  );
}

function resolveThreadMachine(
  selectedThread: NavigationThreadSummary | undefined,
  remoteTargetCount: number,
  localMachine: MachineChipValue,
  federationMachines: readonly {
    instanceId: string;
    label: string;
    shortLabel?: string;
    celestialIcon?: MachineChipValue["celestialIcon"];
    availability?: string;
  }[],
): MachineChipValue | undefined {
  const windowTarget = readRendererFederationTarget();
  if (!selectedThread || (!windowTarget && remoteTargetCount === 0)) {
    return undefined;
  }
  const target = selectedThread.federation?.ref.target;
  const ownerId = target && isRemoteFederationTarget(target)
    ? target.instanceId
    : windowTarget?.instanceId;
  if (!ownerId) return localMachine;
  const owner = federationMachines.find(
    (candidate) => candidate.instanceId === ownerId,
  );
  return {
    label: owner?.label
      ?? selectedThread.federation?.instanceLabel
      ?? readRendererFederationLabel()
      ?? ownerId,
    shortLabel: owner?.shortLabel,
    celestialIcon: owner?.celestialIcon,
    instanceId: ownerId,
    remote: true,
    offline: owner?.availability === "offline",
  };
}

function useProviderHostContext(
  activeFederationTarget: FederationTarget | undefined,
  federationMachines: readonly { instanceId: string; label: string; shortLabel?: string }[],
  selectedThreadInstanceLabel: string | undefined,
  windowFederationTarget: FederationTarget | undefined,
  localMachine: { label: string; shortLabel?: string },
  windowBackendSummaries: Pick<ReturnType<typeof useBackendSummaries>, "backends" | "error">,
  desktopApi: DesktopApi | undefined,
): ProviderStatusHostContext | undefined {
  const remoteId = activeFederationTarget && isRemoteFederationTarget(activeFederationTarget)
    ? activeFederationTarget.instanceId
    : undefined;
  const activeMachine = remoteId
    ? federationMachines.find((candidate) => candidate.instanceId === remoteId)
    : undefined;
  const remoteLabel = remoteId
    ? (activeMachine?.shortLabel
      ?? activeMachine?.label
      ?? selectedThreadInstanceLabel
      ?? readRendererFederationLabel()
      ?? remoteId)
    : undefined;
  const localLabel = localMachine.shortLabel ?? localMachine.label;
  return useMemo<ProviderStatusHostContext | undefined>(() => {
    if (!remoteLabel) return undefined;
    return {
      remoteId,
      remoteLabel,
      ...(!windowFederationTarget
        ? {
            local: {
              label: localLabel,
              backends: windowBackendSummaries.backends,
              backendError: windowBackendSummaries.error,
              readUsageActivity: desktopApi?.readUsageActivity,
              openUsageActivity: desktopApi?.openUsageActivity,
            },
          }
        : {}),
    };
  }, [
    remoteId,
    remoteLabel,
    windowFederationTarget,
    localLabel,
    windowBackendSummaries.backends,
    windowBackendSummaries.error,
    desktopApi?.readUsageActivity,
    desktopApi?.openUsageActivity,
  ]);
}

// Own window layout, including live drag width and startup preference adoption.
function useShellLayout(settings: DesktopSettingsState, actions: {
  onSidebarOpened: () => void;
  onProvidersOpened: () => void;
}) {
  const [sidebarWidth, setSidebarWidth] = useState(408);
  // Live mirror of `sidebarWidth`. A pointer drag updates this ref (and the
  // DOM) on every move WITHOUT calling setState, so the `.app-shell` rerender
  // (→ Sidebar → every un-virtualized ThreadRow) that used to fire on each
  // pointermove is gone. The `.app-shell` CSS var is rendered from the ref so
  // an incidental rerender mid-drag (e.g. an agent event) re-applies the live
  // dragged width instead of snapping back to the stale committed state.
  //
  // INVARIANT: the rendered width reads from this ref, so it must track state.
  // Write the width through `commitSidebarWidth` (below); never call
  // `setSidebarWidth` directly, or the rendered width diverges from state.
  const sidebarWidthRef = useRef(sidebarWidth);
  const appShellRef = useRef<HTMLDivElement>(null);
  // Hardcoded sidebar resize bounds — mirrored in clampSidebarWidth() below.
  // Exposed as constants so both the clamp and the aria-valuemin/max
  // attributes on the resize handle stay in sync.
  const sidebarMinWidth = 280;
  const sidebarMaxWidth = 560;
  // Window-level layout preferences (persisted to config — see the
  // `ui` settings section). The left sidebar can be hidden entirely and
  // the right context rail pinned open; the active rail tab is also
  // remembered.
  //
  // Seeded from the main-process bootstrap hint rather than from a
  // hard-coded default corrected by the settings snapshot below. Both of
  // these move layout: the rail reserves 428px when pinned, so correcting
  // it after first paint reflows the whole transcript under the operator.
  // `activeContextTab` and the dock prefs keep adopting from the snapshot,
  // because none of them change the transcript's width.
  const [sidebarHidden, setSidebarHidden] = useState(
    () => readBootstrapLayoutPreferences().sidebarHidden,
  );
  const [contextRailPinned, setContextRailPinned] = useState(
    () => readBootstrapLayoutPreferences().contextRailPinned,
  );
  // The sidebar's project index splits the sidebar's width, so it moves the
  // list's width and is seeded before first paint like the two above.
  const [projectIndexHidden, setProjectIndexHidden] = useState(
    () => readBootstrapLayoutPreferences().projectIndexHidden,
  );
  const [projectIndexWidth, setProjectIndexWidth] = useState(
    () => readBootstrapLayoutPreferences().projectIndexWidth,
  );
  const [activeContextTab, setActiveContextTab] =
    useState<ContextTabId>(DEFAULT_CONTEXT_TAB);
  const [editedFilesDock, setEditedFilesDock] = useState<EditedFilesDock>(
    DEFAULT_EDITED_FILES_DOCK,
  );
  const [actionRunsDock, setActionRunsDock] = useState<ActionRunsDock>(
    DEFAULT_ACTION_RUNS_DOCK,
  );
  const [threadPortsDock, setThreadPortsDock] = useState<ThreadPortsDock>(
    DEFAULT_THREAD_PORTS_DOCK,
  );
  // "pending" until the snapshot says where the cards live, so cards the
  // operator moved to the rail never flash on the launchpad at launch.
  const [launchpadConnectionsDock, setLaunchpadConnectionsDock] =
    useState<LaunchpadConnectionsDock | "pending">("pending");
  const [launchpadConnectionsDockExplicit, setLaunchpadConnectionsDockExplicit] =
    useState(false);
  const writeConfig = settings.writeConfig;
  // Thread-jump palette (⌘K anywhere, ⌘F while the sidebar is focused). Owns
  // its own open state and the sidebar peek a jump's landing scroll needs.
  const threadJump = useThreadJump({ sidebarHidden, setSidebarHidden });
  const endSidebarPeek = threadJump.endPeek;
  const closeThreadJump = threadJump.closeJump;
  // Layout prefs the operator has set in this window. The startup snapshot
  // never adopts one of these: see the adoption effect below.
  const layoutPrefsChosenRef = useRef(
    new Set<keyof DesktopSettingsSnapshot["ui"]>(),
  );
  const setSidebarHiddenPersisted = useCallback(
    (next: boolean) => {
      // An explicit toggle (⌘B, the chips) is the operator stating a preference,
      // so it ends any jump-landing peek in flight.
      endSidebarPeek();
      layoutPrefsChosenRef.current.add("sidebarHidden");
      setSidebarHidden(next);
      void writeConfig({ ui: { sidebarHidden: next } });
    },
    [endSidebarPeek, writeConfig],
  );
  const setContextRailPinnedPersisted = useCallback(
    (next: boolean) => {
      layoutPrefsChosenRef.current.add("contextRailPinned");
      setContextRailPinned(next);
      void writeConfig({ ui: { contextRailPinned: next } });
    },
    [writeConfig],
  );

  const setProjectIndexHiddenPersisted = useCallback(
    (next: boolean) => {
      layoutPrefsChosenRef.current.add("projectIndexHidden");
      setProjectIndexHidden(next);
      void writeConfig({ ui: { projectIndexHidden: next } });
    },
    [writeConfig],
  );
  const toggleSidebar = useEventCallback(() => {
    if (sidebarHidden) actions.onSidebarOpened();
    setSidebarHiddenPersisted(!sidebarHidden);
  });
  const toggleContextRail = useEventCallback(() => {
    if (!contextRailPinned && activeContextTab === "providers") actions.onProvidersOpened();
    setContextRailPinnedPersisted(!contextRailPinned);
  });
  // Bind once per window so each layout chord runs exactly one action.
  useLayoutChordHotkeys({
    onToggleSidebar: toggleSidebar,
    onToggleRail: toggleContextRail,
    onToggleProjectIndex: () => setProjectIndexHiddenPersisted(!projectIndexHidden),
  });
  // Called once per drag and once per arrow-key run, on release.
  const setProjectIndexWidthPersisted = useCallback(
    (next: number | null) => {
      layoutPrefsChosenRef.current.add("projectIndexWidth");
      setProjectIndexWidth(next);
      void writeConfig({ ui: { projectIndexWidth: next } });
    },
    [writeConfig],
  );
  const setActiveContextTabPersisted = useCallback(
    (tab: ContextTabId) => {
      layoutPrefsChosenRef.current.add("activeContextTab");
      setActiveContextTab(tab);
      void writeConfig({ ui: { activeContextTab: tab } });
    },
    [writeConfig],
  );
  const setEditedFilesDockPersisted = useCallback(
    (dock: EditedFilesDock) => {
      layoutPrefsChosenRef.current.add("editedFilesDock");
      setEditedFilesDock(dock);
      void writeConfig({ ui: { editedFilesDock: dock } });
    },
    [writeConfig],
  );
  const setActionRunsDockPersisted = useCallback(
    (dock: ActionRunsDock) => {
      layoutPrefsChosenRef.current.add("actionRunsDock");
      setActionRunsDock(dock);
      void writeConfig({ ui: { actionRunsDock: dock } });
    },
    [writeConfig],
  );
  const setThreadPortsDockPersisted = useCallback(
    (dock: ThreadPortsDock) => {
      layoutPrefsChosenRef.current.add("threadPortsDock");
      setThreadPortsDock(dock);
      void writeConfig({ ui: { threadPortsDock: dock } });
    },
    [writeConfig],
  );
  const setLaunchpadConnectionsDockPersisted = useCallback(
    (dock: LaunchpadConnectionsDock) => {
      layoutPrefsChosenRef.current.add("launchpadConnectionsDock");
      setLaunchpadConnectionsDockExplicit(true);
      setLaunchpadConnectionsDock(dock);
      void writeConfig({ ui: { launchpadConnectionsDock: dock } });
    },
    [writeConfig],
  );

  // Adopt the persisted layout prefs once the settings snapshot arrives.
  // Guarded so later snapshot refreshes never clobber an in-session toggle.
  // `sidebarHidden` and `contextRailPinned` are normally already correct here
  // — the bootstrap hint read the same file before first paint — so these two
  // set what they already hold. They stay because a window that somehow got
  // no hint would otherwise never see the operator's stored layout.
  //
  // The bootstrap projection opens navigation before this snapshot arrives,
  // so the operator can already have toggled a pref. Their choice wins over
  // the stored value, even when the read resolved first: this effect runs
  // only after the snapshot's render commits, and a click in that gap would
  // otherwise be reset (Windows Desktop E2E lost a Pricing tab click to it).
  const uiPrefsSeededRef = useRef(false);
  const uiPrefs = settings.snapshot?.ui;
  useEffect(() => {
    if (!uiPrefs || uiPrefsSeededRef.current) {
      return;
    }
    uiPrefsSeededRef.current = true;
    const chosen = layoutPrefsChosenRef.current;
    if (!chosen.has("sidebarHidden")) {
      setSidebarHidden(uiPrefs.sidebarHidden.value);
    }
    if (!chosen.has("contextRailPinned")) {
      setContextRailPinned(uiPrefs.contextRailPinned.value);
    }
    if (!chosen.has("projectIndexHidden") && uiPrefs.projectIndexHidden) {
      setProjectIndexHidden(uiPrefs.projectIndexHidden.value);
    }
    if (!chosen.has("projectIndexWidth") && uiPrefs.projectIndexWidth) {
      setProjectIndexWidth(uiPrefs.projectIndexWidth.value);
    }
    if (
      !chosen.has("activeContextTab")
      && isContextTabId(uiPrefs.activeContextTab.value)
    ) {
      setActiveContextTab(uiPrefs.activeContextTab.value);
    }
    const editedFilesDockPref = uiPrefs.editedFilesDock?.value;
    if (
      !chosen.has("editedFilesDock")
      && isEditedFilesDock(editedFilesDockPref)
    ) {
      setEditedFilesDock(editedFilesDockPref);
    }
    const actionRunsDockPref = uiPrefs.actionRunsDock?.value;
    if (
      !chosen.has("actionRunsDock")
      && isActionRunsDock(actionRunsDockPref)
    ) {
      setActionRunsDock(actionRunsDockPref);
    }
    const threadPortsDockPref = uiPrefs.threadPortsDock?.value;
    if (
      !chosen.has("threadPortsDock")
      && isThreadPortsDock(threadPortsDockPref)
    ) {
      setThreadPortsDock(threadPortsDockPref);
    }
    if (!chosen.has("launchpadConnectionsDock")) {
      const connectionsDockPref = uiPrefs.launchpadConnectionsDock?.value;
      setLaunchpadConnectionsDockExplicit(
        uiPrefs.launchpadConnectionsDock?.source === "config",
      );
      setLaunchpadConnectionsDock(
        isLaunchpadConnectionsDock(connectionsDockPref) ? connectionsDockPref : "launchpad",
      );
    }
  }, [uiPrefs]);

  const clampSidebarWidth = (nextWidth: number): number =>
    Math.min(sidebarMaxWidth, Math.max(sidebarMinWidth, nextWidth));

  // The single writer of the sidebar width: keeps `sidebarWidthRef` (which the
  // rendered `--sidebar-width` reads from) and React state in lockstep. The
  // per-frame drag path writes the ref + DOM directly for speed and calls this
  // only once on pointerup; every other caller goes through here.
  const commitSidebarWidth = (width: number): void => {
    sidebarWidthRef.current = width;
    setSidebarWidth(width);
  };

  // Keyboard / commit path: a discrete, low-frequency width change.
  const resizeSidebar = (nextWidth: number): void => {
    commitSidebarWidth(clampSidebarWidth(nextWidth));
  };

  const startSidebarResize = (event: PointerEvent<HTMLElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidthRef.current;
    let frame = 0;

    const flush = (): void => {
      frame = 0;
      appShellRef.current?.style.setProperty(
        "--sidebar-width",
        `${sidebarWidthRef.current}px`,
      );
    };
    const move = (moveEvent: globalThis.PointerEvent): void => {
      // Update the live width synchronously so any incidental rerender reads
      // the current value, but coalesce the actual DOM write to one per frame.
      sidebarWidthRef.current = clampSidebarWidth(
        startWidth + moveEvent.clientX - startX,
      );
      if (frame === 0) {
        frame = window.requestAnimationFrame(flush);
      }
    };
    const stop = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
      // Make sure the DOM is at the final width before the transcript
      // re-syncs (the last move's rAF flush may have been cancelled above).
      flush();
      // Commit the final width to React state exactly once so it survives
      // future rerenders and drives `aria-valuenow` — a single reconcile in
      // place of one per pointermove.
      commitSidebarWidth(sidebarWidthRef.current);
      // Release the transcript's resize/scroll sync, which re-syncs once now
      // that the pane has settled at its final width.
      setSidebarResizing(false);
    };

    // Pause the transcript's per-frame ResizeObserver/onScroll re-sync for the
    // duration of the drag — the main pane reflows on every frame, and the
    // un-virtualized transcript responding to each reflow is the dominant cost
    // (see lib/sidebar-resize-signal.ts).
    setSidebarResizing(true);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };

  return {
    sidebarWidth,
    sidebarWidthRef,
    appShellRef,
    sidebarMinWidth,
    sidebarMaxWidth,
    sidebarHidden,
    contextRailPinned,
    projectIndexHidden,
    projectIndexWidth,
    activeContextTab,
    editedFilesDock,
    actionRunsDock,
    threadPortsDock,
    launchpadConnectionsDock,
    launchpadConnectionsDockExplicit,
    threadJump,
    closeThreadJump,
    toggleSidebar,
    toggleContextRail,
    setSidebarHiddenPersisted,
    setContextRailPinnedPersisted,
    setProjectIndexHiddenPersisted,
    setProjectIndexWidthPersisted,
    setActiveContextTabPersisted,
    setEditedFilesDockPersisted,
    setActionRunsDockPersisted,
    setThreadPortsDockPersisted,
    setLaunchpadConnectionsDockPersisted,
    resizeSidebar,
    startSidebarResize,
  };
}

// Keep layer navigation, the Settings leave guard and focus restoration together.
function useMainView(desktopApi?: DesktopApi) {
  const [savedView, setMainViewState] = useRecoverableState<MainView | "resources" | "automations">("app.mainView", "thread");
  const mainView = savedView === "resources" || savedView === "automations" ? "thread" : savedView;
  const mainViewRef = useRef<MainView>(mainView);
  // The control that opened Settings. The layer covers the
  // sidebar and main, which go inert under it, so focus returns here on
  // close rather than dropping to <body>.
  const layerOpenerRef = useRef<HTMLElement | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  // Settings can hold edits the operator has not saved. Every way out of the
  // overlay (Exit, a menu command, a notification, history) asks Settings
  // first, so those edits get a Save / Discard prompt instead of vanishing.
  const settingsLeaveGuardRef = useRef<ConfirmSettingsLeave | undefined>(
    undefined,
  );
  const registerSettingsLeaveGuard = useCallback(
    (confirmLeave: ConfirmSettingsLeave | undefined) => {
      settingsLeaveGuardRef.current = confirmLeave;
    },
    [],
  );
  // `onShown` runs with the switch, not before it. A caller that pairs the
  // two — open a thread, create one, restore a history entry — would
  // otherwise act on a window the operator is still deciding whether to
  // leave, and "Keep editing" would cancel only half of it.
  const setMainView = useCallback(
    (next: SetStateAction<MainView>, onShown?: () => void, opener?: HTMLElement | null) => {
      const current = mainViewRef.current;
      const target = typeof next === "function" ? next(current) : next;
      const show = () => {
        if (!isLayerView(current) && isLayerView(target)) {
          const target = opener ?? document.activeElement;
          layerOpenerRef.current =
            target instanceof HTMLElement && target !== document.body ? target : null;
        }
        mainViewRef.current = target;
        setMainViewState(target);
        onShown?.();
      };
      const confirmLeave = settingsLeaveGuardRef.current;
      if (current === "settings" && target !== "settings" && confirmLeave) {
        confirmLeave(show);
        return;
      }
      show();
    },
    [setMainViewState],
  );
  // The opener went inert with the sidebar or main, so focus moves onto the
  // layer, and Tab starts at its first control. On close, or on a switch
  // between the two layers, focus that fell with the layer goes back.
  const layerView = isLayerView(mainView) ? mainView : undefined;
  useEffect(() => {
    if (!layerView) return;
    const layer = layerRef.current;
    if (layer && !layer.contains(document.activeElement)) {
      layer.focus({ preventScroll: true });
    }
    return () => restoreFocusIfDropped(layerOpenerRef.current, layer);
  }, [layerView]);
  const showSettings = useCallback(() => setMainView("settings"), [setMainView]);
  const {
    initialSection: settingsInitialSection,
    initialSubsection: settingsInitialSubsection,
    openRequest: settingsOpenRequest,
    openSettingsSection,
    openSettingsTarget,
    openSettingsSearch,
    resumeMemory: settingsResumeMemory,
  } = useSettingsRouteRequests(showSettings);
  // Profiles → New Profile… asks Settings → Profiles to open its create form.
  // A one-shot flag rather than a route: ProfilesSettings clears it once the
  // form is open, so a second click opens it again and a later visit to the
  // pane does not.
  const [profileCreateRequested, setProfileCreateRequested] = useState(false);
  const clearProfileCreateRequest = useCallback(() => {
    setProfileCreateRequested(false);
  }, []);
  // Settings can close before the Profiles pane ever mounts (an unsaved-edits
  // prompt kept another pane open, then Exit Settings). The request goes with
  // it, or a later visit to Profiles would open a form nobody asked for.
  useEffect(() => {
    if (mainView !== "settings") {
      setProfileCreateRequested(false);
    }
  }, [mainView]);
  const openWorkflows = useCallback((project?: string, prKey?: string, setup?: WorkflowSetupTarget, headSha?: string) => {
    void desktopApi?.openAutomationsWindow?.({ section: "workflows", project, prKey, setup, headSha });
  }, [desktopApi]);
  return { mainView, layerRef, layerView, setMainView, registerSettingsLeaveGuard, openWorkflows,
    settingsInitialSection, settingsInitialSubsection, profileCreateRequested, setProfileCreateRequested, clearProfileCreateRequest, openSettingsSection,
    settingsOpenRequest, openSettingsTarget, openSettingsSearch, settingsResumeMemory,
  };
}

// Own the authentication/configuration notice producers and login dialog state.
function usePendingThreadSpendAlerts({
  acknowledge,
  desktopApi,
  durableNotices,
  enabled,
  show,
}: {
  acknowledge: (params: { alert: ThreadSpendAlert; backend: AppServerBackendKind }) => void;
  desktopApi?: DesktopApi;
  durableNotices: readonly AppNoticeToastNotice[];
  enabled: boolean;
  show: (notice: AppNoticeToastNotice) => void;
}) {
  const capacity = Math.max(0, 10 - durableNotices.filter((notice) =>
    notice.id.startsWith("spend-alert:thread:")).length);
  useEffect(() => {
    if (!enabled || readRendererFederationTarget() || !desktopApi?.listPendingThreadSpendAlerts
      || !capacity) return;
    let disposed = false;
    let pending = false;
    const read = async () => {
      if (pending || disposed) return;
      pending = true;
      try {
        const page = await desktopApi.listPendingThreadSpendAlerts!({ limit: capacity });
        if (disposed) return;
        for (const { alert, backend } of page.alerts) {
          show(buildSpendAlertNotice({
            alert,
            backend,
            threadLink: { backend, threadId: alert.threadId, title: alert.threadId, inThreadList: false, linkedDirectories: [] },
          }));
          acknowledge({ alert, backend });
        }
      } catch {
        // Undelivered alerts remain durable on the owner. Focus retries the read.
      } finally {
        pending = false;
      }
    };
    void read();
    const unsubscribe = desktopApi.onWindowFocus?.(() => { void read(); });
    return () => { disposed = true; unsubscribe?.(); };
  }, [acknowledge, capacity, desktopApi, enabled, show]);
}

function useAppNoticeProducers(props: {
  desktopApi?: DesktopApi;
  settings: DesktopSettingsState;
  bootstrapConfig: DesktopConfigBootstrapState;
}, dispatchAppNotice: Dispatch<Parameters<typeof appNoticeReducer>[1]>) {
  const [codexLoginProfile, setCodexLoginProfile] = useState<{
    name: string;
    displayName: string;
    /** The profile is signed in; Codex asked it to sign in again. */
    reauthenticate?: boolean;
  }>();
  const showAppNotice = useCallback((notice: AppNoticeToastNotice): void => {
    dispatchAppNotice({ type: "show", notice });
  }, [dispatchAppNotice]);
  useEffect(() => turnFailureAcknowledgements.subscribeDismissals((id) => {
    dispatchAppNotice({ type: "dismiss", id });
  }), [dispatchAppNotice]);
  const codexProfiles = props.settings.snapshot?.models?.codex?.profiles;
  const activeCodexProfileRef = useRef(codexProfiles);
  activeCodexProfileRef.current = codexProfiles;
  const openCodexLogin = useCallback(() => {
    const discovery = activeCodexProfileRef.current;
    const profile = discovery?.profiles.find((entry) => entry.codexHome === discovery.effectiveCodexHome);
    if (profile) setCodexLoginProfile(profile);
  }, []);
  const openCodexReauthentication = useCallback(() => {
    const discovery = activeCodexProfileRef.current;
    const profile = discovery?.profiles.find((entry) => entry.codexHome === discovery.effectiveCodexHome);
    if (profile) {
      setCodexLoginProfile({
        name: profile.name,
        displayName: profile.displayName,
        reauthenticate: true,
      });
    }
  }, []);
  const rejectedCodexHomes = useRef(new Set<string>());
  useEffect(() => {
    const rejected = codexProfiles?.profiles.filter((profile) => profile.authenticationRequired) ?? [];
    const nextHomes = new Set(rejected.map((profile) => profile.codexHome));
    for (const profile of rejected) {
      if (rejectedCodexHomes.current.has(profile.codexHome)) continue;
      showAppNotice({
        id: `codex-auth:${profile.codexHome}`,
        title: "Codex login required",
        message: `${profile.displayName} is logged out. Codex operations are paused until you sign in again.`,
        autoDismiss: false,
        actions: [{ label: "Login", onClick: () => setCodexLoginProfile(profile) }],
      });
    }
    for (const home of rejectedCodexHomes.current) {
      if (!nextHomes.has(home)) dispatchAppNotice({ type: "dismiss", id: `codex-auth:${home}` });
    }
    rejectedCodexHomes.current = nextHomes;
  }, [codexProfiles, dispatchAppNotice, showAppNotice]);
  const dismissAppNotice = useCallback((id: string): void => {
    dispatchAppNotice({ type: "dismiss", id });
  }, [dispatchAppNotice]);
  const configError =
    props.bootstrapConfig.snapshot?.configError
    ?? props.settings.snapshot?.configError;
  useEffect(() => {
    if (!configError) {
      dispatchAppNotice({ type: "dismiss", id: "config-file-invalid" });
      return;
    }
    showAppNotice({
      autoDismiss: false,
      id: "config-file-invalid",
      title: "Settings config did not load",
      message:
        `${configError} PwrAgent is using the last known good configuration.`,
    });
  }, [configError, dispatchAppNotice, showAppNotice]);
  const settingsRefreshError =
    props.desktopApi?.readSettings && props.bootstrapConfig.snapshot
      ? props.settings.error
      : undefined;
  useEffect(() => {
    if (!settingsRefreshError) {
      dispatchAppNotice({ type: "dismiss", id: "settings-refresh-failed" });
      return;
    }
    showAppNotice({
      autoDismiss: false,
      id: "settings-refresh-failed",
      title: "Settings refresh failed",
      message:
        `${settingsRefreshError} PwrAgent is continuing with its startup configuration.`,
    });
  }, [settingsRefreshError, dispatchAppNotice, showAppNotice]);
  /* Thread create / rename / archive failures. The originating control is
     always gone by the time these resolve — the rename dialog closes on
     submit, the context menu closes on click, and a failed create has no
     thread to point at — so they land in the durable stack rather than a
     static slot. An empty message means the producer cleared it. */
  const handleThreadActionError = useCallback((event: ThreadActionErrorEvent): void => {
    if (!event.message) {
      dispatchAppNotice({
        type: "dismiss",
        id: threadActionErrorNoticeId(event.kind),
      });
      return;
    }
    dispatchAppNotice({
      type: "show",
      notice: resolveThreadActionErrorNotice({
        ...event,
        kind: event.kind,
        message: event.message,
      }),
    });
  }, [dispatchAppNotice]);
  return {
    codexLoginProfile,
    setCodexLoginProfile,
    showAppNotice,
    dismissAppNotice,
    openCodexLogin,
    openCodexReauthentication,
    handleThreadActionError,
  };
}

function DesktopThreadTerminalDock(props: {
  desktopApi?: DesktopApi;
  terminals: ReturnType<typeof useIntegratedTerminals>;
  minimumContrast: boolean;
  host: HTMLElement;
  activeThread?: NavigationThreadSummary;
  selectedThread?: NavigationThreadSummary;
  composerDisabled?: boolean;
  dock: Pick<ReturnType<typeof useThreadTerminalDockSetting>, "placement" | "change">;
  peers?: Parameters<typeof ThreadTerminalPanels>[0]["peers"];
  issueComposerInsertRequest: (threadKey: string, text: string) => void;
}) {
  const onAttachSnippet = useEventCallback((snippet: string) => {
    if (!props.selectedThread) return;
    props.issueComposerInsertRequest(threadSummaryIdentityKey(props.selectedThread), snippet);
  });
  if (props.terminals.panes.length === 0) return null;
  return (
    <TerminalPreferencesProvider minimumContrast={props.minimumContrast}>
      <ThreadTerminalPanels
        desktopApi={props.desktopApi}
        terminals={props.terminals}
        host={props.host}
        activeThread={props.activeThread}
        peers={props.peers}
        placement={props.dock.placement}
        onDockChange={props.dock.change}
        onAttachSnippet={
          props.selectedThread && !props.composerDisabled ? onAttachSnippet : undefined
        }
      />
    </TerminalPreferencesProvider>
  );
}
