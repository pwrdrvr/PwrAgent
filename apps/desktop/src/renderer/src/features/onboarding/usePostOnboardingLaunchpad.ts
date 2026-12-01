import { useCallback, useEffect, useRef, useState } from "react";
import type { BackendSummary, StartupProviderRefreshStatus } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import {
  buildNoStartupBackendNotice,
  landWithoutBackend,
  noStartupBackendDetail,
  NO_STARTUP_BACKEND_NOTICE_ID,
  type StartupLandingState,
} from "../notifications/provider-startup-notice";
import type { LaunchpadConnectionsDock } from "../thread-detail/context-panels/context-tab";
import {
  resolveEffectiveLaunchpadConnectionsDock,
  selectStartupLandingDirectory,
} from "./startup-landing";

export type PostOnboardingLaunchpadNavigation = {
  directories: readonly NavigationDirectoryView[];
  loaded: boolean;
  selectedThreadKey?: string;
  totalThreadCount?: number;
  threadLensesEmpty: boolean;
  threads: readonly unknown[];
  inboxThreads: readonly unknown[];
  recentThreads: readonly unknown[];
  pendingLaunchpadCreations: readonly unknown[];
  selectedThread?: { source: AppServerBackendKind };
  openDirectoryLaunchpad: (
    directory: NavigationDirectoryView,
    preferredBackend?: AppServerBackendKind,
  ) => Promise<boolean | void>;
  openWorkspaceLaunchpad: (preferredBackend?: AppServerBackendKind) => Promise<void>;
  updateDirectoryLaunchpad: (
    directoryKey: string,
    patch: { workMode: "local" | "worktree" },
    options?: { stickySettingsChanged?: boolean },
  ) => Promise<void>;
};

export function usePostOnboardingLaunchpad(params: {
  desktopApi?: DesktopApi;
  navigation: PostOnboardingLaunchpadNavigation;
  backendSummaries: {
    backends: BackendSummary[];
    startupProviderRefreshState?: StartupProviderRefreshStatus["state"];
    error?: string;
    loaded: boolean;
  };
  startupBackend?: BackendSummary;
  onboardingCompleted?: boolean;
  onboardingOpen: "auto" | "replay" | null;
  mainView: string;
  remoteReadsSuspended: boolean;
  launchpadConnectionsDock: LaunchpadConnectionsDock | "pending";
  launchpadConnectionsDockExplicit: boolean;
  settingsFailed: boolean;
  onShowThreadView: () => void;
  setNoAgentLanding: (value: { detail?: string } | null) => void;
  showAppNotice: (notice: ReturnType<typeof buildNoStartupBackendNotice>) => void;
  dismissAppNotice: (id: string) => void;
  openSettingsSection: (section: "models", subsection?: string) => void;
  onRunSetup: () => void;
}) {
  const {
    desktopApi,
    navigation,
    backendSummaries,
    startupBackend,
    onboardingCompleted,
    onboardingOpen,
    mainView,
    remoteReadsSuspended,
    launchpadConnectionsDock,
    launchpadConnectionsDockExplicit,
    settingsFailed,
    onShowThreadView,
    setNoAgentLanding,
    showAppNotice,
    dismissAppNotice,
    openSettingsSection,
    onRunSetup,
  } = params;

  const [secondThreadWorktreePromptDismissed, setSecondThreadWorktreePromptDismissed] =
    useState(false);
  const [startingNewWorktreeThread, setStartingNewWorktreeThread] = useState(false);
  const startNewWorktreeRequestRef = useRef(0);
  const startupLandingStateRef = useRef<StartupLandingState>("pending");

  const dismissSecondThreadWorktreePrompt = useCallback(() => {
    setSecondThreadWorktreePromptDismissed(true);
  }, []);

  const openDirectoryLaunchpad = navigation.openDirectoryLaunchpad;
  const openWorkspaceLaunchpad = navigation.openWorkspaceLaunchpad;
  const updateDirectoryLaunchpad = navigation.updateDirectoryLaunchpad;
  const selectedThreadSource = navigation.selectedThread?.source;

  const onShowThreadViewRef = useRef(onShowThreadView);
  onShowThreadViewRef.current = onShowThreadView;
  const onRunSetupRef = useRef(onRunSetup);
  onRunSetupRef.current = onRunSetup;

  const startNewWorktreeThread = useCallback(
    async (directory: NavigationDirectoryView): Promise<void> => {
      const requestId = ++startNewWorktreeRequestRef.current;
      setStartingNewWorktreeThread(true);
      try {
        onShowThreadViewRef.current();
        const opened = await openDirectoryLaunchpad(
          directory,
          selectedThreadSource ?? directory.launchpad?.backend,
        );
        if (opened === false || startNewWorktreeRequestRef.current !== requestId) {
          return;
        }
        await updateDirectoryLaunchpad(
          directory.key,
          { workMode: "worktree" },
          { stickySettingsChanged: true },
        );
      } finally {
        if (startNewWorktreeRequestRef.current === requestId) {
          setStartingNewWorktreeThread(false);
        }
      }
    },
    [openDirectoryLaunchpad, selectedThreadSource, updateDirectoryLaunchpad],
  );

  const loadedThreadCount = Math.max(
    navigation.threads.length,
    navigation.inboxThreads.length,
    navigation.recentThreads.length,
  );
  const hasAnyThreads =
    (navigation.totalThreadCount ?? 0) > 0
    || loadedThreadCount > 0
    || navigation.pendingLaunchpadCreations.length > 0;

  useEffect(() => {
    const replayPreservesThreads =
      desktopApi?.replayFixtureActive === true
      && (!navigation.threadLensesEmpty || hasAnyThreads);
    if (
      onboardingCompleted !== true
      || onboardingOpen !== null
      || Boolean(readRendererFederationTarget())
      || replayPreservesThreads
      || !navigation.loaded
      || !backendSummaries.loaded
      || !desktopApi?.listBackends
      || startupLandingStateRef.current === "complete"
    ) {
      return;
    }

    // Backend discovery changes scope after restoring a remote selection.
    // While its owner is unresolved or disconnected, the previous local
    // result is not evidence that setup is required. Keep the decision
    // pending so reconnect can provide authoritative remote capabilities.
    if (navigation.selectedThreadKey && remoteReadsSuspended) {
      return;
    }

    if (!startupBackend) {
      // A discovery failure is not proof that the profile has no configured
      // provider. Let a later refresh make the startup decision instead of
      // sending the operator through setup because of a transient outage.
      if (backendSummaries.error) {
        return;
      }
      // Nor is a discovery that has not answered yet. The Codex summary is
      // derived from a durable last-known-good that is legitimately empty for
      // the whole window between process start and the first published startup
      // discovery — several seconds when a managed runtime has to be verified.
      // `navigation/providerThreads/refreshed` re-runs this effect with the
      // real answer once that discovery lands.
      if (
        backendSummaries.backends.some((backend) => backend.discoveryPending)
      ) {
        return;
      }
      // The empty main pane is the agent setup from here until a provider
      // answers. It carries the reason, which matters when an agent is set up
      // but failed to start.
      setNoAgentLanding({ detail: noStartupBackendDetail(backendSummaries.backends) });
      const landing = landWithoutBackend(
        startupLandingStateRef.current,
        Boolean(navigation.selectedThreadKey),
      );
      startupLandingStateRef.current = landing.state;
      // With nothing selected, the pane says everything this notice would.
      // A selected thread covers the pane, so the notice points at it.
      if (landing.showNotice) {
        showAppNotice(
          buildNoStartupBackendNotice({
            backends: backendSummaries.backends,
            // Every exit from the notice returns the landing decision to
            // "pending". Without that, closing the toast — or opening setup
            // and cancelling it — left a provider-less window with nothing on
            // screen and no way to get the notice back, which the modal wizard
            // this replaced could not do. A notice-supplied `onDismiss`
            // replaces the stack's own removal, so it has to dismiss too.
            onDismiss: () => {
              startupLandingStateRef.current = "pending";
              dismissAppNotice(NO_STARTUP_BACKEND_NOTICE_ID);
            },
            onOpenProviderSettings: (registryId) => {
              startupLandingStateRef.current = "pending";
              dismissAppNotice(NO_STARTUP_BACKEND_NOTICE_ID);
              openSettingsSection("models", registryId);
            },
            onRunSetup: () => {
              startupLandingStateRef.current = "pending";
              dismissAppNotice(NO_STARTUP_BACKEND_NOTICE_ID);
              onRunSetupRef.current();
            },
          }),
        );
      }
      return;
    }

    // Only auto-open while the window is still on its startup view.
    const canOpenLanding = !navigation.selectedThreadKey && mainView === "thread";
    if (canOpenLanding && startupBackend.kind !== "codex") {
      // Codex can still become the preferred backend. Claude can already
      // serve restored threads, but the startup refresh can still replace
      // its fallback model aliases with the gateway's catalog.
      const codexPending = backendSummaries.backends.some((backend) =>
        backend.kind === "codex" && backend.discoveryPending,
      );
      if (codexPending
        || (startupBackend.kind === "claude" && backendSummaries.startupProviderRefreshState === "checking")) {
        return;
      }
    }

    // A provider that showed up late clears the notice it caused.
    dismissAppNotice(NO_STARTUP_BACKEND_NOTICE_ID);
    setNoAgentLanding(null);
    startupLandingStateRef.current = "complete";
    // Landing is for a window that is still sitting on the startup view. The
    // notice sends operators into Settings to fix exactly this, so a provider
    // appearing while they are mid-edit there must not navigate away from the
    // pane that repaired it.
    if (!canOpenLanding) {
      return;
    }
    const landingDirectory = selectStartupLandingDirectory(navigation.directories);
    if (landingDirectory) {
      void openDirectoryLaunchpad(landingDirectory, startupBackend.kind);
    } else {
      void openWorkspaceLaunchpad(startupBackend.kind);
    }
  }, [
    backendSummaries.backends,
    backendSummaries.error,
    backendSummaries.loaded,
    backendSummaries.startupProviderRefreshState,
    desktopApi,
    dismissAppNotice,
    hasAnyThreads,
    mainView,
    navigation.directories,
    navigation.loaded,
    navigation.selectedThreadKey,
    navigation.threadLensesEmpty,
    onboardingCompleted,
    onboardingOpen,
    openDirectoryLaunchpad,
    openSettingsSection,
    openWorkspaceLaunchpad,
    remoteReadsSuspended,
    setNoAgentLanding,
    showAppNotice,
    startupBackend,
  ]);

  const effectiveLaunchpadConnections = resolveEffectiveLaunchpadConnectionsDock({
    storedDock: launchpadConnectionsDock,
    explicitlyConfigured: launchpadConnectionsDockExplicit,
    navigationLoaded: navigation.loaded,
    hasAnyThreads,
    settingsFailed,
  });

  const effectiveTotalThreadCount =
    navigation.totalThreadCount !== undefined
      ? Math.max(navigation.totalThreadCount, loadedThreadCount)
      : undefined;

  return {
    threadViewProps: {
      launchpadConnectionsDock: effectiveLaunchpadConnections.dock,
      launchpadConnectionsDefaultTab:
        effectiveLaunchpadConnections.autoDeferredOnFreshProfile
          ? ("providers" as const)
          : undefined,
      totalThreadCount: effectiveTotalThreadCount,
      pendingThreadStartCount: navigation.pendingLaunchpadCreations.length,
      onStartNewWorktreeThread: startNewWorktreeThread,
      startingNewWorktreeThread,
      secondThreadWorktreePromptDismissed,
      onDismissSecondThreadWorktreePrompt: dismissSecondThreadWorktreePrompt,
    },
  };
}
