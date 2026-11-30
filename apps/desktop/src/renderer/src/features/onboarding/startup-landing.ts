import type {
  NavigationDirectorySummary,
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { LaunchpadConnectionsDock } from "../thread-detail/context-panels/context-tab";

export type StartupLandingDirectoryCandidate = Pick<
  NavigationDirectorySummary,
  "key" | "kind" | "label" | "path" | "latestUpdatedAt"
> & {
  launchpad?: Pick<NavigationLaunchpadDraft, "registeredAt" | "updatedAt">;
};

function directoryRecency(directory: StartupLandingDirectoryCandidate): number {
  return Math.max(
    directory.latestUpdatedAt ?? 0,
    directory.launchpad?.registeredAt ?? 0,
    directory.launchpad?.updatedAt ?? 0,
  );
}

/**
 * Pick the project directory to land on after onboarding or on a thread-less
 * startup. Chooses the newest real project directory (ignoring synthetic
 * scratch/unlinked buckets), with a deterministic label/key tiebreaker so the
 * choice never depends on input array order.
 */
export function selectStartupLandingDirectory<T extends StartupLandingDirectoryCandidate>(
  directories: readonly T[],
): T | undefined {
  let best: T | undefined;
  let bestRecency = -1;
  for (const directory of directories) {
    if (directory.kind !== "directory") {
      continue;
    }
    const recency = directoryRecency(directory);
    if (
      !best
      || recency > bestRecency
      || (recency === bestRecency
        && (directory.label.localeCompare(best.label) < 0
          || (directory.label === best.label && directory.key.localeCompare(best.key) < 0)))
    ) {
      best = directory;
      bestRecency = recency;
    }
  }
  return best;
}

export function hasRegisteredProjectDirectory(
  directories: readonly Pick<NavigationDirectorySummary, "kind">[],
): boolean {
  return directories.some((directory) => directory.kind === "directory");
}

export function resolveEffectiveLaunchpadConnectionsDock(params: {
  storedDock: LaunchpadConnectionsDock | "pending";
  explicitlyConfigured: boolean;
  navigationLoaded: boolean;
  hasAnyThreads: boolean;
  settingsFailed?: boolean;
}): { dock: LaunchpadConnectionsDock | "pending"; autoDeferredOnFreshProfile: boolean } {
  if (params.explicitlyConfigured) {
    return {
      dock: params.storedDock === "pending" ? "launchpad" : params.storedDock,
      autoDeferredOnFreshProfile: false,
    };
  }
  if (params.storedDock === "pending" && !params.settingsFailed) {
    return { dock: "pending", autoDeferredOnFreshProfile: false };
  }
  if (!params.navigationLoaded) {
    return { dock: "pending", autoDeferredOnFreshProfile: false };
  }
  if (!params.hasAnyThreads) {
    return { dock: "sidebar", autoDeferredOnFreshProfile: true };
  }
  return {
    dock: params.storedDock === "pending" ? "launchpad" : params.storedDock,
    autoDeferredOnFreshProfile: false,
  };
}

export function shouldShowDayOneEmptyHero(params: {
  launchpad?: Pick<NavigationLaunchpadDraft, "directoryKind" | "parentThreadId">;
  launchpadMaterializing?: boolean;
  isRemote?: boolean;
  hasRegisteredProjects: boolean;
  scratchModeChosen?: boolean;
}): boolean {
  if (!params.launchpad || params.launchpadMaterializing || params.isRemote) {
    return false;
  }
  if (params.launchpad.parentThreadId) {
    return false;
  }
  if (params.launchpad.directoryKind !== "workspace") {
    return false;
  }
  return !params.hasRegisteredProjects && !params.scratchModeChosen;
}

export function directorySupportsNewWorktree(
  directory: Pick<NavigationDirectorySummary, "kind" | "path" | "gitStatus"> | undefined,
): boolean {
  if (!directory || directory.kind !== "directory" || !directory.path) {
    return false;
  }
  if (directory.gitStatus?.worktreeCreationAvailable === false) {
    return false;
  }
  return Boolean(
    directory.gitStatus?.worktreeCreationAvailable === true
    || directory.gitStatus?.currentBranch
    || (directory.gitStatus?.branches?.length ?? 0) > 0,
  );
}

export function hasCompletedAssistantResponse(
  entries: readonly AppServerThreadEntry[],
): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type === "message" && entry.role === "assistant" && entry.text.trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function shouldShowSecondThreadWorktreePrompt(params: {
  selectedThread?: Pick<NavigationThreadSummary, "federation" | "parentThreadId">;
  selectedDirectory?: Pick<NavigationDirectorySummary, "kind" | "path" | "gitStatus">;
  transcriptEntries: readonly AppServerThreadEntry[];
  activeTurnId?: string;
  totalThreadCount?: number;
  isRemote?: boolean;
  dismissed?: boolean;
}): boolean {
  if (
    !params.selectedThread
    || params.isRemote
    || params.selectedThread.federation
    || params.selectedThread.parentThreadId
    || params.activeTurnId
    || params.dismissed
  ) {
    return false;
  }
  if (params.totalThreadCount !== 1) {
    return false;
  }
  if (!directorySupportsNewWorktree(params.selectedDirectory)) {
    return false;
  }
  return hasCompletedAssistantResponse(params.transcriptEntries);
}
