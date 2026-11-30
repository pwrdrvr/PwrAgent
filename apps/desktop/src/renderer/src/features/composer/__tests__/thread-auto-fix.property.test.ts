import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { DEFAULT_WATCH_MERGE_BUILDS } from "@pwragent/shared/contracts/settings";
import {
  DEFAULT_PROJECT_FORGE_AUTOMATION,
  projectWatchesMergeBuilds,
  type ProjectForgeAutomation,
} from "@pwragent/shared/project-forge-automation";
import {
  describeProjectAutoFixOverride,
  findThreadProjectDirectory,
} from "../../forge-automation/forge-automation-view";
import { describeAutoFixCoverage } from "../auto-fix-coverage";
import { deriveThreadAutoFix, type ThreadAutoFixSettings } from "../thread-auto-fix";
import {
  describeEndedPullRequestAutoFix,
  hasPrimaryWorkspacePullRequest,
} from "../thread-workspace";

/**
 * `deriveThreadAutoFix` drives the composer's PR button and the Auto-fix
 * control on Details' PR row. The oracle is the derivation the composer
 * carried before the two shared it, kept as written; the Details copy had
 * dropped its "no PR for this workspace" tooltip.
 */
function composerOracle(thread: NavigationThreadSummary, settings: ThreadAutoFixSettings) {
  const backgroundPrPollingEnabled = settings.backgroundPrPollingEnabled ?? true;
  const prAutoDispatchAllowed = settings.prAutoDispatchAllowed ?? true;
  const prAutoDispatchAvailable = backgroundPrPollingEnabled && prAutoDispatchAllowed;
  const hasAttachedPullRequest = hasPrimaryWorkspacePullRequest(thread);
  const prAutoDispatchProject = !thread.federation
    ? findThreadProjectDirectory(thread, settings.directories)
    : undefined;
  const prAutoDispatchProjectOverride = prAutoDispatchProject
    ? describeProjectAutoFixOverride(prAutoDispatchProject.forgeAutomation, prAutoDispatchProject.label)
    : undefined;
  const prAutoDispatchIdleTooltip = thread.prAutoDispatchEnabled
    ? describeEndedPullRequestAutoFix(thread)
    : undefined;
  const prAutoDispatchTooltip = !backgroundPrPollingEnabled
    ? "Auto-fix PR paused — turn on background PR polling in Settings"
    : !prAutoDispatchAllowed
      ? "Auto-fix PR disabled globally — allow it in Git settings"
      : prAutoDispatchProjectOverride?.muted
        ? prAutoDispatchProjectOverride.tooltip
        : prAutoDispatchIdleTooltip
          ? prAutoDispatchIdleTooltip
          : prAutoDispatchProjectOverride
            ? prAutoDispatchProjectOverride.tooltip
            : hasAttachedPullRequest
          ? "Auto-fix PR — starts a repair turn when a new push fails CI or hits a merge conflict. To hear about a pass or a re-run, ask the agent to watch CI."
          : "Auto-fix PR — starts when a PR for this workspace is linked";
  const prMergeBuildWatchDefault = projectWatchesMergeBuilds(
    prAutoDispatchProject?.forgeAutomation,
    settings.watchMergeBuildsDefault ?? DEFAULT_WATCH_MERGE_BUILDS,
  );
  const prAutoDispatchProjectMuted = Boolean(
    prAutoDispatchAvailable && prAutoDispatchProjectOverride?.muted,
  );
  const prAutoDispatchIdle = Boolean(
    prAutoDispatchAvailable && !prAutoDispatchProjectMuted && prAutoDispatchIdleTooltip,
  );
  return {
    stateClassName: `${thread.prAutoDispatchEnabled ? " is-active" : ""}${
      prAutoDispatchProjectMuted ? " is-project-overridden" : ""
    }${prAutoDispatchIdle ? " is-idle" : ""}`,
    ariaDescription: !prAutoDispatchAvailable
      ? undefined
      : prAutoDispatchIdle
        ? prAutoDispatchIdleTooltip
        : prAutoDispatchProjectOverride?.tooltip,
    tooltip: prAutoDispatchTooltip,
    watchMergeBuildsDefault: prMergeBuildWatchDefault,
    checked: Boolean(thread.prAutoDispatchEnabled),
    available: prAutoDispatchAvailable,
    unavailableDetail: !backgroundPrPollingEnabled ? "PR polling is off" : "Not allowed in Git settings",
    coverage: describeAutoFixCoverage(thread, prAutoDispatchProject?.forgeAutomation),
    perPullRequest: Boolean(settings.onSetThreadPrAutoDispatch
      && (!thread.federation
        || thread.federation.capabilities?.includes("thread_pull_request_auto_fix_v1") === true)),
  };
}

const pullRequestArb: fc.Arbitrary<PrSummary> = fc.record({
  repo: fc.constantFrom("PwrAgent", "openclaw"),
  number: fc.integer({ min: 1, max: 9 }),
  lifecycleState: fc.constantFrom<PrSummary["lifecycleState"]>(undefined, "open", "merged", "closed"),
}).map(({ repo, number, lifecycleState }) => ({
  provider: "github.com",
  org: "pwrdrvr",
  repo,
  number,
  state: "passing",
  ...(lifecycleState ? { lifecycleState } : {}),
  url: `https://github.com/pwrdrvr/${repo}/pull/${number}`,
}));

const threadArb: fc.Arbitrary<NavigationThreadSummary> = fc.record({
  prs: fc.uniqueArray(pullRequestArb, { maxLength: 3, selector: (pr) => `${pr.repo}#${pr.number}` }),
  prAutoDispatchEnabled: fc.option(fc.boolean(), { nil: undefined }),
  federation: fc.option(
    fc.constantFrom<string[]>([], ["thread_pull_request_auto_fix_v1"]),
    { nil: undefined },
  ),
}).map(({ prs, prAutoDispatchEnabled, federation }) => ({
  id: "thread-1",
  title: "Fix CI",
  titleSource: "explicit",
  source: "codex",
  gitOriginUrl: "git@github.com:pwrdrvr/PwrAgent.git",
  linkedDirectories: [{ id: "directory-1", kind: "local", label: "PwrAgent", path: "/repo/PwrAgent" }],
  inbox: { inInbox: false },
  prs,
  ...(prAutoDispatchEnabled === undefined ? {} : { prAutoDispatchEnabled }),
  ...(federation
    ? { federation: { capabilities: federation } as unknown as NavigationThreadSummary["federation"] }
    : {}),
}));

const forgeAutomationArb: fc.Arbitrary<ProjectForgeAutomation | undefined> = fc.option(
  fc.record({
    paused: fc.boolean(),
    autoFixMergeConflicts: fc.boolean(),
    autoFixCiFailures: fc.boolean(),
    prWatches: fc.boolean(),
    mergeBuildWatches: fc.constantFrom<ProjectForgeAutomation["mergeBuildWatches"]>(undefined, "default", "on", "off"),
  }).map(({ mergeBuildWatches, ...flags }) => ({
    ...DEFAULT_PROJECT_FORGE_AUTOMATION,
    ...flags,
    ...(flags.paused ? { pausedAt: 1_000 } : {}),
    ...(mergeBuildWatches ? { mergeBuildWatches } : {}),
  })),
  { nil: undefined },
);

const settingsArb = fc.record({
  backgroundPrPollingEnabled: fc.option(fc.boolean(), { nil: undefined }),
  prAutoDispatchAllowed: fc.option(fc.boolean(), { nil: undefined }),
  watchMergeBuildsDefault: fc.option(fc.boolean(), { nil: undefined }),
  project: fc.option(
    fc.record({ path: fc.constantFrom("/repo/PwrAgent", "/repo/openclaw"), forgeAutomation: forgeAutomationArb }),
    { nil: undefined },
  ),
  canSet: fc.boolean(),
});

describe("deriveThreadAutoFix", () => {
  it("decides the control exactly as the composer did", () => {
    fc.assert(fc.property(threadArb, settingsArb, (thread, generated) => {
      const directories: NavigationDirectorySummary[] | undefined = generated.project
        ? [{
            key: `directory:${generated.project.path}`,
            kind: "directory",
            label: generated.project.path.split("/").at(-1) ?? "",
            path: generated.project.path,
            threadKeys: ["codex:thread-1"],
            needsAttentionCount: 0,
            ...(generated.project.forgeAutomation ? { forgeAutomation: generated.project.forgeAutomation } : {}),
          }]
        : undefined;
      const onSetThreadPrAutoDispatch = generated.canSet ? vi.fn(async () => undefined) : undefined;
      const settings: ThreadAutoFixSettings = {
        backgroundPrPollingEnabled: generated.backgroundPrPollingEnabled,
        prAutoDispatchAllowed: generated.prAutoDispatchAllowed,
        watchMergeBuildsDefault: generated.watchMergeBuildsDefault,
        directories,
        onSetThreadPrAutoDispatch,
      };
      const actual = deriveThreadAutoFix(thread, settings);
      const expected = composerOracle(thread, settings);

      expect({
        stateClassName: actual.stateClassName,
        ariaDescription: actual.ariaDescription,
        tooltip: actual.tooltip,
        watchMergeBuildsDefault: actual.watchMergeBuildsDefault,
        checked: actual.toggle.checked,
        available: actual.toggle.available,
        unavailableDetail: actual.toggle.unavailableDetail,
        coverage: actual.toggle.coverage,
        perPullRequest: actual.toggle.onTogglePr !== undefined,
      }).toEqual(expected);

      // The switches reach the thread's setter as the composer's did.
      actual.toggle.onToggle(true);
      actual.toggle.onTogglePr?.("github.com/pwrdrvr/pwragent#1", false);
      if (onSetThreadPrAutoDispatch) {
        expect(onSetThreadPrAutoDispatch.mock.calls).toEqual([
          [true],
          ...(expected.perPullRequest ? [[false, "github.com/pwrdrvr/pwragent#1"]] : []),
        ]);
      }
    }));
  });
});
