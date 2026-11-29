import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX } from "@pwragent/shared/subagent-kind";
import { buildPullRequestStatusKey, type NavigationDirectorySummary, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/app.css";
import { FixtureSidebar } from "../src/renderer/src/test/navigation-presentation-fixture";
import { ThreadRowDensityContext } from "../src/renderer/src/features/navigation/thread-row-density";
import { threadSummaryIdentityKey } from "../src/renderer/src/lib/federated-thread-events";
import { applySubAgentActivityEvent, resetSubAgentActivityStore } from "../src/renderer/src/lib/sub-agent-activity";
import { DetailsFoldersSection } from "../src/renderer/src/features/thread-detail/context-panels/DetailsFoldersSection";
import { DetailsAutoFixButton } from "../src/renderer/src/features/thread-detail/context-panels/DetailsAutoFixButton";
import { PullRequestsPanel } from "../src/renderer/src/features/thread-detail/context-panels/PullRequestsPanel";
import { ThreadMarkdown } from "../src/renderer/src/features/thread-detail/ThreadMarkdown";
import { ReviewPullRequestPicker } from "../src/renderer/src/features/composer/ReviewPullRequestPicker";
import { PullRequestLinkProvider } from "../src/renderer/src/lib/pull-request-links";
import { stackRepository } from "../src/renderer/src/features/stacks/stack-pr-data";
import type { ComponentProps, CSSProperties } from "react";
import type { LayoutScenario } from "./scenarios";
import { measureLayout } from "./layout-oracles";

declare global {
  interface Window {
    checkRendererLayout(scenario: LayoutScenario): Promise<ReturnType<typeof measureLayout>>;
    checkDirectorySectionDividers(options: {
      theme: "light" | "dark";
      density: LayoutScenario["density"];
      unpinnedCollapsed: boolean;
    }): Promise<DirectorySectionDividerMetrics>;
  }
}

export type DirectorySectionDividerMetrics = {
  stuckPitch: number;
  stuckGap: number;
  flowPitch: number;
  flowGap: number;
  minSweepPitch: number;
  maxSweepPitch: number;
  unpinnedStuckAtTop: boolean;
  settledStuckAtTop: boolean;
  unpinnedOriginFlowError: number;
  settledOriginFlowError: number;
  pinnedToUnpinnedGap: number;
  unpinnedToRowGap: number | null;
  rowToSettledGap: number | null;
};

const now = 1_795_700_000_000;
const repository = "github.com/example/project";
const root = createRoot(document.getElementById("root")!);
let caseId = 0;

// The PR panel feature-detects detach. Supply that capability so an attached
// PR uses the same split chip as in the app.
const prPanelApi: ComponentProps<typeof PullRequestsPanel>["desktopApi"] = {
  detachThreadPullRequest: async () => {
    throw new Error("The layout fixture does not detach pull requests");
  },
};

const noop = () => undefined;
const noopAsync = async () => undefined;
const surfaceStyle = (width: number): CSSProperties => ({ width, overflow: "hidden", flex: "none" });

window.checkRendererLayout = async (scenario) => {
  const html = document.documentElement;
  html.dataset.platform = "linux";
  html.dataset.theme = scenario.theme;
  html.dataset.density = scenario.density;

  const { threads, keys, directory } = buildNavigation(scenario);
  const thread = threads[0];
  const prs = thread.prs ?? [];
  const shellStyle = { "--sidebar-width": `${scenario.sidebarWidth}px`, height: "100vh" } as CSSProperties;

  resetSubAgentActivityStore();
  for (const parent of threads) {
    if (!parent.codexNativeSubAgents?.length) continue;
    applySubAgentActivityEvent({
      backend: parent.source,
      notification: {
        method: "thread/subAgentActivity/updated",
        params: {
          threadId: parent.id,
          activities: parent.codexNativeSubAgents.map(({ threadId, title }) => ({
            monitorId: `${CODEX_NATIVE_SUBAGENT_MONITOR_ID_PREFIX}${threadId}`,
            activity: `Reading /projects/worktrees/docs-refresh/${title}`,
          })),
        },
      },
    });
  }

  // Measure the committed tree with its final font metrics. The browser and
  // React root are shared across cases. The key resets component-local state.
  flushSync(() => root.render(
    <div className="app-shell" key={caseId++} style={shellStyle}>
      <div data-surface="sidebar" style={{ display: "contents" }}>
        <ThreadRowDensityContext.Provider value={scenario.density}>
          <FixtureSidebar
            backends={[]}
            browseMode={scenario.lens}
            directories={[directory]}
            threads={threads}
            loading={false}
            selectedItemKey={keys[0]}
            draftThreadKeys={Object.fromEntries(keys.map((key) => [key, true]))}
            onBrowseModeChange={noop}
            onCreateThread={noopAsync}
            onOpenLaunchpad={noopAsync}
            onSelectThread={noop}
          />
        </ThreadRowDensityContext.Provider>
      </div>
      <main className="app-main" style={{ display: "flex", flexDirection: "column", gap: 16, padding: 16 }}>
        <div data-surface="details" style={surfaceStyle(scenario.railWidth)}>
          <DetailsFoldersSection
            thread={thread}
            showTooltip={noop}
            hideTooltip={noop}
            onShowChanges={noop}
            onShowPullRequests={noop}
            autoFix={<DetailsAutoFixButton thread={thread} settings={{}} />}
          />
        </div>
        <div data-surface="prs-panel" className="context-panel" style={surfaceStyle(scenario.railWidth)}>
          <PullRequestsPanel thread={thread} desktopApi={prPanelApi} />
        </div>
        <div data-surface="review-picker" className="composer__review-field" style={surfaceStyle(scenario.pickerWidth)}>
          <ReviewPullRequestPicker
            prs={prs}
            selectedUrls={prs.slice(0, 1).map((pr) => pr.url)}
            multiple
            repositoryLabel={(pr) => `${pr.org}/${pr.repo}`}
            onChange={noop}
          />
        </div>
        <div data-surface="transcript" className="message-body" style={surfaceStyle(scenario.transcriptWidth)}>
          <PullRequestLinkProvider threads={threads} activeThread={thread}>
            <ThreadMarkdown text={`Review ${prs.map((pr) => `[PR #${pr.number}](${pr.url})`).join(" ")} today.`} />
          </PullRequestLinkProvider>
        </div>
      </main>
    </div>,
  ));
  flushSync(() => {
    for (const toggle of document.querySelectorAll<HTMLButtonElement>("aside.sidebar .native-subagents__toggle:not(.is-open)")) {
      toggle.click();
    }
  });
  // Flush layout before awaiting font readiness: a new case may use a face
  // or weight that the previous one did not request.
  document.body.getBoundingClientRect();
  await document.fonts.ready;
  return measureLayout();
};

window.checkDirectorySectionDividers = async ({ theme, density, unpinnedCollapsed }) => {
  const html = document.documentElement;
  html.dataset.platform = "linux";
  html.dataset.theme = theme;
  html.dataset.density = density;

  const path = "/projects/example/project";
  const makeThread = (index: number, overrides: Partial<NavigationThreadSummary>): NavigationThreadSummary => ({
    id: `divider-thread-${index}`,
    title: `Thread ${index + 1}`,
    titleSource: "explicit",
    source: "codex",
    threadStatus: "idle",
    createdAt: now - index * 60_000,
    updatedAt: now - index * 30_000,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "directory", label: "Example", path, kind: "local" }],
    gitBranch: "main",
    primaryGitRepository: repository,
    ...overrides,
  });
  const pinned = Array.from({ length: 10 }, (_, index) =>
    makeThread(index, { title: `Pinned thread ${index + 1}`, pinnedRank: String(index + 1) }),
  );
  const unpinned = Array.from({ length: 3 }, (_, index) =>
    makeThread(10 + index, { title: `Unpinned thread ${index + 1}` }),
  );
  const settled = Array.from({ length: 2 }, (_, index) =>
    makeThread(20 + index, { title: `Settled thread ${index + 1}`, settledAt: now - (index + 1) * 86_400_000 }),
  );
  const threads = [...pinned, ...unpinned, ...settled];
  const keys = threads.map(threadSummaryIdentityKey);
  const directory: NavigationDirectorySummary = {
    key: `directory:${path}`,
    kind: "directory",
    label: "Example",
    path,
    threadKeys: keys,
    needsAttentionCount: 0,
    latestUpdatedAt: now,
    directoryThreadsCollapsed: unpinnedCollapsed,
    settledCollapsed: true,
  };
  const shellStyle = { "--sidebar-width": "320px", height: "380px" } as CSSProperties;

  flushSync(() => root.render(
    <div className="app-shell" key={caseId++} style={shellStyle}>
      <div data-surface="sidebar" style={{ display: "contents" }}>
        <ThreadRowDensityContext.Provider value={density}>
          <FixtureSidebar
            backends={[]}
            browseMode="directories"
            directories={[directory]}
            threads={threads}
            loading={false}
            selectedItemKey={keys[0]}
            onBrowseModeChange={noop}
            onCreateThread={noopAsync}
            onOpenLaunchpad={noopAsync}
            onSelectThread={noop}
            onReorderThreadPins={noopAsync}
            onSetDirectoryThreadsCollapsed={noopAsync}
            onSetDirectorySettledCollapsed={noopAsync}
          />
        </ThreadRowDensityContext.Provider>
      </div>
    </div>,
  ));
  document.body.getBoundingClientRect();
  await document.fonts.ready;

  const lane = document.querySelector<HTMLElement>(".directory-list")!;
  const unpinnedDivider = lane.querySelector<HTMLElement>('.directory-row__thread-divider[data-section="unpinned"]')!;
  const settledDivider = lane.querySelector<HTMLElement>('.directory-row__thread-divider[data-section="settled"]')!;
  const unpinnedOrigin = unpinnedDivider.previousElementSibling as HTMLElement;
  const settledOrigin = settledDivider.previousElementSibling as HTMLElement;

  const measurePair = () => {
    const u = unpinnedDivider.getBoundingClientRect();
    const s = settledDivider.getBoundingClientRect();
    return {
      pitch: s.top - u.top,
      gap: s.top - u.bottom,
      unpinnedStuck: u.top < unpinnedOrigin.getBoundingClientRect().top - 1,
      settledStuck: s.top < settledOrigin.getBoundingClientRect().top - 1,
      unpinnedOriginError: Math.abs(u.top - unpinnedOrigin.getBoundingClientRect().top),
      settledOriginError: Math.abs(s.top - settledOrigin.getBoundingClientRect().top),
    };
  };

  lane.scrollTop = 0;
  const atTop = measurePair();
  const maxScroll = Math.max(0, lane.scrollHeight - lane.clientHeight);
  let minSweepPitch = atTop.pitch;
  let maxSweepPitch = atTop.pitch;
  const steps = 24;
  for (let step = 1; step <= steps; step++) {
    lane.scrollTop = Math.round((maxScroll * step) / steps);
    const sample = measurePair();
    minSweepPitch = Math.min(minSweepPitch, sample.pitch);
    maxSweepPitch = Math.max(maxSweepPitch, sample.pitch);
  }
  lane.scrollTop = maxScroll;
  const atBottom = measurePair();

  const pinnedRows = [...lane.querySelectorAll<HTMLElement>('[data-thread-pin-state="pinned"]')];
  const unpinnedRows = [...lane.querySelectorAll<HTMLElement>('[data-thread-pin-state="unpinned"]')];
  const lastPinned = pinnedRows.at(-1)!;
  const uBox = unpinnedDivider.getBoundingClientRect();
  const sBox = settledDivider.getBoundingClientRect();

  return {
    stuckPitch: atTop.pitch,
    stuckGap: atTop.gap,
    flowPitch: atBottom.pitch,
    flowGap: atBottom.gap,
    minSweepPitch,
    maxSweepPitch,
    unpinnedStuckAtTop: atTop.unpinnedStuck,
    settledStuckAtTop: atTop.settledStuck,
    unpinnedOriginFlowError: atBottom.unpinnedOriginError,
    settledOriginFlowError: atBottom.settledOriginError,
    pinnedToUnpinnedGap: uBox.top - lastPinned.getBoundingClientRect().bottom,
    unpinnedToRowGap: unpinnedRows.length > 0 ? unpinnedRows[0]!.getBoundingClientRect().top - uBox.bottom : null,
    rowToSettledGap: unpinnedRows.length > 0 ? sBox.top - unpinnedRows.at(-1)!.getBoundingClientRect().bottom : null,
  };
};

function buildNavigation(scenario: LayoutScenario) {
  const path = "/projects/example/project";
  const threads = scenario.threads.map<NavigationThreadSummary>(({ title, prs, pinned, stacked, workerTitle }, index) => ({
    id: `thread-${index}`,
    title,
    titleSource: "explicit",
    source: "codex",
    threadStatus: index % 2 === 0 ? "active" : "idle",
    createdAt: now - index * 60_000,
    updatedAt: now - index * 30_000,
    inbox: { inInbox: true, reason: "updated-since-seen" },
    linkedDirectories: [{ id: "directory", label: scenario.directoryLabel, path, kind: "local" }],
    gitBranch: "feature/update-docs",
    primaryGitRepository: repository,
    ...(pinned ? { pinnedRank: String(index + 1) } : {}),
    ...(workerTitle ? {
      codexNativeSubAgents: [{ threadId: `worker-${index}`, title: workerTitle, threadStatus: "active" }],
      nativeSubAgentCount: 1,
      nativeSubAgentGroupPresent: true,
      hasActiveSubAgent: true,
    } : {}),
    ...(stacked ? {
      stackLeadPrKey: buildPullRequestStatusKey(prs[1]),
      stackMemberships: [{
        key: `stack-${index}`,
        name: title,
        inferred: false,
        position: 2,
        count: 2,
        repository: stackRepository(prs[1]),
        number: prs[1].number,
        health: "needs_restack",
        hasOpenPr: true,
        trunk: "main",
      }],
    } : {}),
    prs,
  }));
  const keys = threads.map(threadSummaryIdentityKey);
  const directory: NavigationDirectorySummary = {
    key: `directory:${path}`,
    kind: "directory",
    label: scenario.directoryLabel,
    path,
    threadKeys: keys,
    needsAttentionCount: keys.length,
    latestUpdatedAt: now,
  };
  return { threads, keys, directory };
}
