import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { DEFAULT_WATCH_MERGE_BUILDS } from "@pwragent/shared/contracts/settings";
import { projectWatchesMergeBuilds } from "@pwragent/shared/project-forge-automation";
import type { NavigationDirectoryView } from "../../lib/navigation-loaded-rows";
import {
  describeProjectAutoFixOverride,
  findThreadProjectDirectory,
} from "../forge-automation/forge-automation-view";
import { describeAutoFixCoverage, type AutoFixCoverageEntry } from "./auto-fix-coverage";
import {
  describeEndedPullRequestAutoFix,
  hasPrimaryWorkspacePullRequest,
} from "./thread-workspace";

/** The Settings and callback a thread's Auto-fix control reads. */
export type ThreadAutoFixSettings = {
  backgroundPrPollingEnabled?: boolean;
  prAutoDispatchAllowed?: boolean;
  /** `[git] watch_merge_builds`. */
  watchMergeBuildsDefault?: boolean;
  directories?: readonly NavigationDirectoryView[];
  /** With `prKey`, switches Auto-fix for that one PR and leaves the thread's. */
  onSetThreadPrAutoDispatch?: (enabled: boolean, prKey?: string) => Promise<void>;
};

/** The Auto-fix switch in the PR automation menu. */
export type ThreadAutoFixToggle = {
  checked: boolean;
  available: boolean;
  /** Why Auto-fix cannot change, when it cannot. */
  unavailableDetail?: string;
  onToggle: (enabled: boolean) => void;
  /**
   * The PRs Auto-fix covers (`describeAutoFixCoverage`), listed while it is
   * on and covers more than one. Absent where one PR's switch cannot reach
   * the thread's owner.
   */
  coverage?: readonly AutoFixCoverageEntry[];
  onTogglePr?: (prKey: string, enabled: boolean) => void;
};

export type ThreadAutoFix = {
  toggle: ThreadAutoFixToggle;
  tooltip: string;
  /**
   * What the project, or an ended PR, does to the thread's own value, which
   * the tooltip only shows on hover. The lit control keeps the thread's value.
   */
  ariaDescription?: string;
  /** ` is-active`, ` is-project-overridden` and ` is-idle`, as they apply. */
  stateClassName: string;
  /** Watch Merge Build's default for this thread's project. */
  watchMergeBuildsDefault: boolean;
};

/**
 * A thread's Auto-fix PR control, for the composer's PR button and the PR
 * row in Details › Thread alike. A project's Forge Automation can only narrow
 * Auto-fix: it mutes the control and explains itself, and the thread's own
 * value is left alone.
 */
export function deriveThreadAutoFix(
  thread: NavigationThreadSummary,
  settings: ThreadAutoFixSettings,
): ThreadAutoFix {
  const backgroundPrPollingEnabled = settings.backgroundPrPollingEnabled ?? true;
  const prAutoDispatchAllowed = settings.prAutoDispatchAllowed ?? true;
  const available = backgroundPrPollingEnabled && prAutoDispatchAllowed;
  // A peer's thread is governed by its owner's projects, which this window
  // does not hold, so a local project of the same path must not claim it.
  const project = thread.federation
    ? undefined
    : findThreadProjectDirectory(thread, settings.directories);
  const projectOverride = project
    ? describeProjectAutoFixOverride(project.forgeAutomation, project.label)
    : undefined;
  // On, but every PR it could repair has merged or closed.
  const idleTooltip = thread.prAutoDispatchEnabled
    ? describeEndedPullRequestAutoFix(thread)
    : undefined;
  const projectMuted = available && projectOverride?.muted === true;
  const idle = available && !projectMuted && Boolean(idleTooltip);
  const tooltip = !backgroundPrPollingEnabled
    ? "Auto-fix PR paused — turn on background PR polling in Settings"
    : !prAutoDispatchAllowed
      ? "Auto-fix PR disabled globally — allow it in Git settings"
      : projectOverride?.muted
        ? projectOverride.tooltip
        : idleTooltip
          ?? projectOverride?.tooltip
          ?? (hasPrimaryWorkspacePullRequest(thread)
            ? "Auto-fix PR — starts a repair turn when a new push fails CI or hits a merge conflict. To hear about a pass or a re-run, ask the agent to watch CI."
            : "Auto-fix PR — starts when a PR for this workspace is linked");
  const onSet = settings.onSetThreadPrAutoDispatch;
  return {
    toggle: {
      checked: Boolean(thread.prAutoDispatchEnabled),
      available,
      unavailableDetail: !backgroundPrPollingEnabled ? "PR polling is off" : "Not allowed in Git settings",
      onToggle: (enabled) => { void onSet?.(enabled); },
      coverage: describeAutoFixCoverage(thread, project?.forgeAutomation),
      // A peer that predates one PR's switch would toggle the thread.
      onTogglePr: onSet
        && (!thread.federation
          || thread.federation.capabilities?.includes("thread_pull_request_auto_fix_v1") === true)
        ? (prKey, enabled) => { void onSet(enabled, prKey); }
        : undefined,
    },
    tooltip,
    ariaDescription: !available ? undefined : idle ? idleTooltip : projectOverride?.tooltip,
    stateClassName: `${thread.prAutoDispatchEnabled ? " is-active" : ""}${
      projectMuted ? " is-project-overridden" : ""
    }${idle ? " is-idle" : ""}`,
    // The project's Forge Automation beats the Git setting either way.
    watchMergeBuildsDefault: projectWatchesMergeBuilds(
      project?.forgeAutomation,
      settings.watchMergeBuildsDefault ?? DEFAULT_WATCH_MERGE_BUILDS,
    ),
  };
}
