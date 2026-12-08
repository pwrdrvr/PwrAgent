import { useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  NavigationDirectorySummary,
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopAppearanceDensity } from "@pwragent/shared/contracts/settings";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { Composer } from "../src/renderer/src/features/composer/Composer";
import { ThreadRowDensityContext } from "../src/renderer/src/features/navigation/thread-row-density";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import { useTranscriptWindow } from "../src/renderer/src/features/thread-detail/useTranscriptWindow";
import { threadSummaryIdentityKey } from "../src/renderer/src/lib/federated-thread-events";
import { recordTranscriptAppend } from "../src/renderer/src/lib/transcript-append";
import { FixtureSidebar } from "../src/renderer/src/test/navigation-presentation-fixture";
import {
  captureScrollAnchor,
  checkFocusRingContainment,
  checkHiddenControlsTakeNoPointer,
  checkInteractiveHitTests,
  checkLayoutBoxPreserved,
  checkNoHorizontalOverflow,
  checkPopoverViewportBounds,
  checkScrollAnchorStability,
  checkStickyNonOcclusion,
  rectSnapshot,
  type InvariantViolation,
  type RectSnapshot,
  type ScrollAnchorSnapshot,
} from "./ui-invariants";

export type WorkbenchConfig = {
  theme: "dark" | "light";
  density: DesktopAppearanceDensity;
  sidebarWidth: number;
  sidebarHidden?: boolean;
  lens: "directories" | "inbox" | "attention";
  composerMode: "thread" | "launchpad";
};

export type FaultInjectionKind =
  | "none"
  | "z-index-jump-occlusion"
  | "narrow-column-overflow"
  | "composer-input-collapse"
  | "scroll-jump-on-append"
  | "anchor-shift-without-scroll-change"
  | "hidden-actions-intercept-pointer"
  | "sticky-before-clips-copy"
  | "focus-ring-bleeds-into-next-row"
  | "ancestor-occludes-control";

const NOW = 1_795_700_000_000;
const REPOSITORY = "github.com/example/pwragent-workbench";
const PROJECT_PATH = "/projects/example/pwragent-workbench";
const OTHER_PROJECT_PATH = "/projects/example/docs-site";

const CODEX_BACKEND: BackendSummary = {
  kind: "codex",
  label: "OpenAI",
  available: true,
  methods: [],
  capabilities: {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    renameThread: false,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: false,
    transcriptPagination: true,
    toolUse: false,
    approvalRequests: true,
    multiDirectoryThreads: true,
  },
  executionModes: [
    { mode: "default", label: "Default Access", available: true, isDefault: true },
    { mode: "full-access", label: "Full Access", available: true },
  ],
};

function buildSidebarFixtures(): {
  directories: NavigationDirectorySummary[];
  threads: NavigationThreadSummary[];
  selectedKey: string;
} {
  const makeThread = (
    index: number,
    overrides: Partial<NavigationThreadSummary>,
  ): NavigationThreadSummary => ({
    id: `workbench-thread-${index}`,
    title: `Thread ${index + 1}`,
    titleSource: "explicit",
    source: "codex",
    threadStatus: index === 0 ? "active" : "idle",
    createdAt: NOW - index * 60_000,
    updatedAt: NOW - index * 30_000,
    inbox: { inInbox: index < 4 },
    linkedDirectories: [{ id: "dir-main", label: "PwrAgent", path: PROJECT_PATH, kind: "local" }],
    gitBranch: index === 0 ? "feat/geometric-ui-invariants-workbench" : "main",
    primaryGitRepository: REPOSITORY,
    ...overrides,
  });

  const pinned = Array.from({ length: 5 }, (_, index) => makeThread(index, {
    title: index === 0
      ? "Audit geometric & interaction UI invariants across narrow-to-wide viewports"
      : `Pinned task ${index + 1} with long descriptive title for truncation verification`,
    pinnedRank: String(index + 1),
    prs: index === 0
      ? [{
        provider: "github.com",
        number: 5182,
        title: "Keep composer draft visible after @ pick",
        state: "passing",
        lifecycleState: "open",
        reviewState: "ready_for_review",
        url: "https://github.com/example/pwragent-workbench/pull/5182",
        org: "example",
        repo: "pwragent-workbench",
      }]
      : undefined,
  }));
  const unpinned = Array.from({ length: 8 }, (_, index) => makeThread(10 + index, {
    title: `Active investigation ${index + 1}`,
  }));
  const settled = Array.from({ length: 3 }, (_, index) => makeThread(30 + index, {
    title: `Settled fix ${index + 1}`,
    settledAt: NOW - (index + 1) * 86_400_000,
  }));

  const threads = [...pinned, ...unpinned, ...settled];
  const keys = threads.map(threadSummaryIdentityKey);
  const mainDirectory: NavigationDirectorySummary = {
    key: `directory:${PROJECT_PATH}`,
    kind: "directory",
    label: "PwrAgent",
    path: PROJECT_PATH,
    threadKeys: keys,
    needsAttentionCount: 1,
    latestUpdatedAt: NOW,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
  };
  const otherDirectory: NavigationDirectorySummary = {
    key: `directory:${OTHER_PROJECT_PATH}`,
    kind: "directory",
    label: "Docs site",
    path: OTHER_PROJECT_PATH,
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: NOW - 120_000,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
  };

  return {
    directories: [mainDirectory, otherDirectory],
    threads,
    selectedKey: keys[0]!,
  };
}

function buildInitialTranscriptEntries(): AppServerThreadEntry[] {
  const entries: AppServerThreadEntry[] = [];
  for (let turnIdx = 0; turnIdx < 10; turnIdx += 1) {
    const turn = {
      id: `turn-${turnIdx}`,
      status: "completed" as const,
      startedAt: NOW - (12 - turnIdx) * 120_000,
      completedAt: NOW - (12 - turnIdx) * 120_000 + 30_000,
    };
    entries.push({
      type: "message",
      id: `user-${turnIdx}`,
      role: "user",
      text: turnIdx === 0
        ? "Check whether sticky headers, scroll anchoring, and narrow composer controls stay intact."
        : `Follow-up check #${turnIdx}: verify layout stability and hit-testing across viewports.`,
      turn,
    });
    entries.push({
      type: "activity",
      id: `activity-${turnIdx}`,
      turn,
      summary: `Inspected ${turnIdx + 2} layout rules and CSS stacking layers`,
      status: "completed",
      details: [
        {
          kind: "read",
          id: `read-${turnIdx}-a`,
          label: "Read apps/desktop/src/renderer/src/styles/app.css",
        },
        {
          kind: "command",
          id: `cmd-${turnIdx}-b`,
          label: "pnpm --filter @pwragent/desktop test:renderer-layout",
        },
      ],
    });
    entries.push({
      type: "message",
      id: `assistant-${turnIdx}`,
      role: "assistant",
      phase: "final",
      turn,
      text: turnIdx === 9
        ? [
          "Summary of geometric invariant verification across all viewports:",
          "",
          "Paragraph 1: Every scrollable lane maintains `scrollWidth <= clientWidth` with no horizontal overflow or clipped interactive controls even at the narrowest 650px desktop window width.",
          "",
          "Paragraph 2: Action buttons under user and assistant messages remain unobscured by expanded work groups and sticky headers, while opacity-0 hover rows take zero pointer hits.",
          "",
          "Paragraph 3: While scrolled up mid-transcript, appending new entries preserves the anchored reading line without jumping the scroll position.",
          "",
          "Paragraph 4: Closing verification line confirming long answers keep their Copy control reachable when the end of the message is scrolled below the fold.",
        ].join("\n")
        : `Verified turn #${turnIdx} layout invariants: zero clipped controls, sticky bands stay ordered, and focus rings stay contained within their clip region.`,
    });
  }
  return entries;
}

const noop = () => undefined;
const noopAsync = async () => undefined;

function nextFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      if (remaining <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });
}

function WorkbenchApp({
  config,
  entries,
  activeTurnId,
}: {
  config: WorkbenchConfig;
  entries: readonly AppServerThreadEntry[];
  activeTurnId?: string;
}) {
  const { directories, threads, selectedKey } = useRef(buildSidebarFixtures()).current;
  const selectedThread = threads[0]!;
  const [launchpad, setLaunchpad] = useState<NavigationLaunchpadDraft>({
    directoryKey: directories[0]!.key,
    directoryKind: "directory",
    directoryLabel: directories[0]!.label,
    directoryPath: directories[0]!.path,
    backend: "codex",
    executionMode: "default",
    workMode: "local",
    prompt: "Check layout stability across viewport widths.",
    createdAt: NOW,
    updatedAt: NOW,
    codexEnvironmentOptions: [{
      id: "default-env",
      name: "Default environment",
      sourcePath: `${PROJECT_PATH}/.codex/environments/environment.toml`,
      actions: [],
    }],
  });
  const win = useTranscriptWindow({
    entries,
    onLoadOlder: async () => undefined,
    threadKey: selectedKey,
  });

  const shellStyle = {
    "--sidebar-width": `${config.sidebarWidth}px`,
  } as CSSProperties;

  return (
    <div
      className="app-shell"
      data-sidebar-hidden={config.sidebarHidden ? "true" : undefined}
      style={shellStyle}
    >
      <div data-surface="sidebar" style={{ display: "contents" }}>
        <ThreadRowDensityContext.Provider value={config.density}>
          <FixtureSidebar
            backends={[CODEX_BACKEND]}
            browseMode={config.lens}
            directories={directories}
            threads={threads}
            loading={false}
            selectedItemKey={selectedKey}
            draftThreadKeys={{ [selectedKey]: true }}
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

      <main className="app-main" aria-label="Active thread" style={config.sidebarHidden ? { padding: 0 } : undefined}>
        <section className="thread-view" style={{ height: "100vh" }}>
          <div className="thread-view__layout">
            <div className="thread-view__primary">
              <div className="transcript-panel" data-surface="transcript">
                <TranscriptList
                  activeTurnId={activeTurnId}
                  entries={win.visibleEntries}
                  loading={false}
                  loadingMore={false}
                  onLoadOlder={noopAsync}
                  pagination={win.visiblePagination}
                  pendingStatusText={activeTurnId ? "Working" : ""}
                  prependAnchorId={win.contiguousStartEntry?.id ?? "user-0"}
                />
              </div>
              <div className="thread-view__composer-slot" data-surface="composer">
                {config.composerMode === "launchpad"
                  ? (
                    <Composer
                      backends={[CODEX_BACKEND]}
                      directories={directories}
                      directory={directories[0]}
                      launchpad={launchpad}
                      fullAccessRiskWarningDismissed={false}
                      onUpdateLaunchpad={async (_key, patch) => setLaunchpad((curr) => ({ ...curr, ...patch }))}
                      skills={[]}
                    />
                  )
                  : (
                    <Composer
                      backends={[CODEX_BACKEND]}
                      directories={directories}
                      directory={directories[0]}
                      thread={selectedThread}
                      threadConfigurationReady={true}
                      fullAccessRiskWarningDismissed={false}
                      skills={[]}
                    />
                  )}
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}

const DEFAULT_CONFIG: WorkbenchConfig = {
  theme: "dark",
  density: "compact",
  sidebarWidth: 260,
  sidebarHidden: false,
  lens: "directories",
  composerMode: "launchpad",
};

const root = createRoot(document.getElementById("root")!);
let currentConfig: WorkbenchConfig = { ...DEFAULT_CONFIG };
let currentEntries: AppServerThreadEntry[] = buildInitialTranscriptEntries();
let currentActiveTurnId: string | undefined = "turn-live";
let currentFault: FaultInjectionKind = "none";
let faultStyleEl: HTMLStyleElement | null = null;
let renderSeq = 0;

function applyFaultStyle(fault: FaultInjectionKind): void {
  currentFault = fault;
  if (faultStyleEl) {
    faultStyleEl.remove();
    faultStyleEl = null;
  }
  if (fault === "none") return;

  const cssByFault: Record<
    Exclude<FaultInjectionKind, "none" | "scroll-jump-on-append" | "anchor-shift-without-scroll-change">,
    string
  > = {
    // Reproduces #5117: sticky expanded work-phase/activity header outranks jump-to-latest button.
    "z-index-jump-occlusion": `
      .transcript-list__scroll-bottom { z-index: 2 !important; }
      .transcript-work-phase-group__header,
      .transcript-activity__header { z-index: 9 !important; }
    `,
    // Reproduces #5139: un-shrinkable wide control pushes trailing buttons past narrow composer edge.
    "narrow-column-overflow": `
      .composer__setup { flex-wrap: nowrap !important; }
      .model-settings__pill { min-width: 580px !important; flex-shrink: 0 !important; }
    `,
    // Reproduces #5182: size-contained composer input collapses to 0 height.
    "composer-input-collapse": `
      .composer__input-wrap { height: 0 !important; min-height: 0 !important; overflow: hidden !important; }
    `,
    // Reproduces #5140: opacity-0 answer action row stays sticky and captures pointer hits over prose.
    "hidden-actions-intercept-pointer": `
      .transcript-message__answer-actions { position: sticky !important; bottom: 0 !important; opacity: 0 !important; pointer-events: auto !important; }
    `,
    // Reproduces #5166 (paint/hit occlusion): expanded work-phase header ::before reaches up into prior row's Copy.
    "sticky-before-clips-copy": `
      .transcript-work-phase-group[data-expanded="true"] > .transcript-work-phase-group__header { position: relative !important; z-index: 20 !important; }
      .transcript-work-phase-group[data-expanded="true"] > .transcript-work-phase-group__header::before {
        content: "" !important;
        position: absolute !important;
        top: -28px !important;
        left: 0 !important;
        right: 0 !important;
        bottom: 0 !important;
        pointer-events: auto !important;
        z-index: 20 !important;
      }
    `,
    // Reproduces #5166 (focus ring bleed): outset focus ring extends 4px into the next entry.
    "focus-ring-bleeds-into-next-row": `
      .transcript-message__controls > .transcript-copy-button:focus-visible { outline-offset: 2px !important; }
    `,
    // Reproduces ancestor occlusion: parent `.composer__box::after` covers child controls.
    "ancestor-occludes-control": `
      .composer__box { position: relative !important; }
      .composer__box::after {
        content: "" !important;
        position: absolute !important;
        inset: 0 !important;
        z-index: 50 !important;
        pointer-events: auto !important;
      }
    `,
  };

  if (fault === "scroll-jump-on-append" || fault === "anchor-shift-without-scroll-change") return;
  faultStyleEl = document.createElement("style");
  faultStyleEl.dataset.uiInvariantFault = fault;
  faultStyleEl.textContent = cssByFault[fault];
  document.head.append(faultStyleEl);
}

function renderWorkbench(resetTree = false): void {
  document.documentElement.dataset.platform = "linux";
  document.documentElement.dataset.theme = currentConfig.theme;
  document.documentElement.dataset.density = currentConfig.density;
  if (resetTree) renderSeq += 1;
  flushSync(() => {
    root.render(
      <WorkbenchApp
        key={renderSeq}
        config={currentConfig}
        entries={currentEntries}
        activeTurnId={currentActiveTurnId}
      />,
    );
  });
}

const workbenchApi = {
  async mount(config: Partial<WorkbenchConfig> = {}) {
    applyFaultStyle("none");
    // Always reset from immutable DEFAULT_CONFIG so prior steps never leak state.
    currentConfig = { ...DEFAULT_CONFIG, ...config };
    currentEntries = buildInitialTranscriptEntries();
    currentActiveTurnId = "turn-live";
    renderWorkbench(true);
    await document.fonts.ready;
    await nextFrames(3);
  },

  async setFault(fault: FaultInjectionKind) {
    applyFaultStyle(fault);
    await nextFrames(2);
  },

  async appendLiveMessage(index: number) {
    const nextEntry: AppServerThreadEntry = {
      type: "message",
      id: `live-append-${index}`,
      role: index % 2 === 0 ? "assistant" : "user",
      phase: index % 2 === 0 ? "final" : undefined,
      text: `Live streamed message #${index}\n\nAdditional lines that grow the bottom of the transcript while the operator reads earlier context.`,
    };
    if (currentFault === "anchor-shift-without-scroll-change") {
      // Simulates virtualization trimming earlier entries without compensating scrollTop:
      // scrollTop stays equal while the anchored row shifts/disappears from view.
      currentEntries = [...currentEntries.slice(4), nextEntry];
      renderWorkbench(false);
      await nextFrames(2);
      return;
    }
    currentEntries = recordTranscriptAppend(currentEntries, [...currentEntries, nextEntry]);
    renderWorkbench(false);
    await nextFrames(2);
    if (currentFault === "scroll-jump-on-append") {
      const scroller = document.querySelector<HTMLElement>(".transcript-list__items");
      if (scroller) scroller.scrollTop += 64;
      await nextFrames(1);
    }
  },

  async scrollTranscriptToFraction(fraction: number): Promise<ScrollAnchorSnapshot> {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = Math.round(maxScroll * fraction);
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);
    return captureScrollAnchor(scroller, "[data-entry-id]", "data-entry-id");
  },

  async pinExpandedStickyHeader(): Promise<{ ok: boolean; distanceFromBottom: number }> {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const group = scroller.querySelector<HTMLElement>(".transcript-work-phase-group[data-expanded=\"true\"]");
    const header = group?.querySelector<HTMLElement>(":scope > .transcript-work-phase-group__header");
    if (!group || !header) {
      return { ok: false, distanceFromBottom: 0 };
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const groupRect = group.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const bodySlack = Math.max(0, groupRect.height - headerRect.height);
    const stickOffset = Math.min(20, Math.floor(bodySlack / 2));
    scroller.scrollTop = Math.max(
      0,
      Math.round(scroller.scrollTop + (groupRect.top - scrollerRect.top) + stickOffset),
    );
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(3);
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    return {
      ok: true,
      distanceFromBottom: Math.max(0, maxScroll - scroller.scrollTop),
    };
  },

  captureTranscriptAnchor(preferredKey?: string | null): ScrollAnchorSnapshot {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    return captureScrollAnchor(scroller, "[data-entry-id]", "data-entry-id", preferredKey);
  },

  checkAllSurfaceInvariants() {
    const sidebar = document.querySelector<HTMLElement>("aside.sidebar");
    const sidebarVisible = Boolean(sidebar && getComputedStyle(sidebar).display !== "none");
    const transcript = document.querySelector<HTMLElement>("[data-surface=\"transcript\"]")!;
    // `.thread-view__composer-slot` uses `display: contents` (0x0 box), so measure `.composer`.
    const composer = document.querySelector<HTMLElement>("[data-surface=\"composer\"] > .composer")!;
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;

    const sidebarOverflow = sidebarVisible && sidebar
      ? checkNoHorizontalOverflow(sidebar, { surface: "sidebar" })
      : { violations: [], checkedLanes: 0, checkedControls: 0 };
    const transcriptOverflow = checkNoHorizontalOverflow(transcript, {
      surface: "transcript",
      allowHorizontalScrollSelector: ".thread-markdown__table-wrap, pre",
    });
    const composerOverflow = checkNoHorizontalOverflow(composer, { surface: "composer" });

    const sidebarHits = sidebarVisible && sidebar
      ? checkInteractiveHitTests(sidebar, {
        surface: "sidebar",
        clipElement: sidebar,
        overlayControlSelector: ".thread-row__open",
      })
      : { violations: [], checked: 0 };
    const composerHits = checkInteractiveHitTests(composer, {
      surface: "composer",
      clipElement: composer,
      probeCorners: true,
    });

    const hiddenPointer = checkHiddenControlsTakeNoPointer(transcript, {
      surface: "transcript",
      selector: ".transcript-message__answer-actions, .transcript-message__controls",
    });

    const layoutBoxes = checkLayoutBoxPreserved([
      ...(sidebarVisible ? [{ surface: "sidebar", selector: "aside.sidebar", minWidth: 160, minHeight: 200 }] : []),
      { surface: "transcript", selector: ".transcript-list__items", minWidth: 200, minHeight: 100 },
      { surface: "composer", selector: ".composer__input-wrap", minWidth: 180, minHeight: 36 },
      { surface: "composer", selector: ".composer-tiptap-input__editor", minWidth: 120, minHeight: 20 },
    ]);

    const sticky = checkStickyNonOcclusion(scroller, {
      surface: "transcript",
      stickySelector: ".transcript-work-phase-group[data-expanded=\"true\"] > .transcript-work-phase-group__header, .transcript-activity[data-expanded=\"true\"] > .transcript-activity__header",
      floatingChromeSelector: ".transcript-list__scroll-bottom",
    });

    const violations: InvariantViolation[] = [
      ...sidebarOverflow.violations,
      ...transcriptOverflow.violations,
      ...composerOverflow.violations,
      ...sidebarHits.violations,
      ...composerHits.violations,
      ...hiddenPointer.violations,
      ...layoutBoxes,
      ...sticky.violations,
    ];

    return {
      violations,
      stats: {
        checkedLanes: sidebarOverflow.checkedLanes
          + transcriptOverflow.checkedLanes
          + composerOverflow.checkedLanes,
        checkedControls: sidebarOverflow.checkedControls
          + transcriptOverflow.checkedControls
          + composerOverflow.checkedControls,
        hitTestedControls: sidebarHits.checked + composerHits.checked,
        hiddenActionRowsChecked: hiddenPointer.checked,
        stickyHeadersChecked: sticky.checkedSticky,
        floatingChromeChecked: sticky.checkedChrome,
      },
    };
  },

  checkTranscriptAnchorDelta(before: ScrollAnchorSnapshot) {
    const after = this.captureTranscriptAnchor(before.anchorKey);
    return {
      before,
      after,
      violations: checkScrollAnchorStability(before, after, { surface: "transcript" }),
    };
  },

  /**
   * Verifies Law 2 (hit-test) and Law 7 (focus-ring containment) on a user
   * message's Copy button directly above an expanded work-phase group (#5166).
   * Expects the caller to have keyboard-focused the Copy button first so
   * `:focus-visible` is genuinely active in Chromium.
   */
  async checkCopyButtonUnderExpandedActivity(entryId: string): Promise<{
    violations: InvariantViolation[];
    hitChecked: number;
    matchesFocusVisible: boolean;
    found: boolean;
  }> {
    await nextFrames(2);
    await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined)));
    const transcript = document.querySelector<HTMLElement>("[data-surface=\"transcript\"]")!;
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const userItem = scroller.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(entryId)}"]`);
    if (!userItem) {
      return { violations: [], hitChecked: 0, matchesFocusVisible: false, found: false };
    }
    const copyButton = userItem.querySelector<HTMLElement>(".transcript-message__controls > button[aria-label=\"Copy message\"]");
    if (!copyButton) {
      return { violations: [], hitChecked: 0, matchesFocusVisible: false, found: false };
    }
    const nextEntry = userItem.nextElementSibling;
    const hitResult = checkInteractiveHitTests(userItem, {
      surface: "transcript-user-actions",
      selector: ".transcript-message__controls > button[aria-label=\"Copy message\"]",
      clipElement: scroller,
      probeCorners: true,
    });
    const focusViolations = checkFocusRingContainment(copyButton, transcript, {
      surface: "transcript-user-actions",
      nextSiblingBarrier: nextEntry,
      alreadyFocused: true,
      requireFocusVisible: true,
      requireOutline: true,
    });
    return {
      found: true,
      hitChecked: hitResult.checked,
      matchesFocusVisible: copyButton.matches(":focus-visible"),
      violations: [...hitResult.violations, ...focusViolations],
    };
  },

  /**
   * Verifies that `allowHorizontalScrollSelector` exempts controls inside an
   * intentionally horizontally scrollable container from `surfaceBounds` checks
   * while still flagging controls outside that container.
   */
  verifyHorizontalScrollExemption() {
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;width:240px;height:120px;overflow:hidden;z-index:9999;background:#000;";
    const scrollWrap = document.createElement("div");
    scrollWrap.className = "thread-markdown__table-wrap";
    scrollWrap.style.cssText = "width:220px;overflow-x:auto;";
    const wideInner = document.createElement("div");
    wideInner.style.cssText = "width:480px;display:flex;justify-content:flex-end;";
    const exemptedButton = document.createElement("button");
    exemptedButton.type = "button";
    exemptedButton.textContent = "Copy table cell";
    wideInner.append(exemptedButton);
    scrollWrap.append(wideInner);
    host.append(scrollWrap);
    document.body.append(host);
    try {
      const withExemption = checkNoHorizontalOverflow(host, {
        surface: "scroll-exemption-probe",
        allowHorizontalScrollSelector: ".thread-markdown__table-wrap",
      });
      const withoutExemption = checkNoHorizontalOverflow(host, {
        surface: "scroll-exemption-probe",
      });
      return {
        withExemptionViolations: withExemption.violations,
        withExemptionCheckedControls: withExemption.checkedControls,
        withoutExemptionViolations: withoutExemption.violations,
      };
    } finally {
      host.remove();
    }
  },

  checkPopoverBounds(selector: string, expectedBox?: RectSnapshot) {
    const popover = document.querySelector<HTMLElement>(selector);
    if (!popover) {
      return {
        box: null as RectSnapshot | null,
        violations: [{
          invariant: "popover-viewport-bounds" as const,
          surface: "composer-popover",
          target: selector,
          detail: `Popover "${selector}" not found in DOM`,
        }],
      };
    }
    return {
      box: rectSnapshot(popover.getBoundingClientRect()),
      violations: checkPopoverViewportBounds(popover, {
        surface: "composer-popover",
        expectedBox,
      }),
    };
  },
};

declare global {
  interface Window {
    uiInvariantsWorkbench?: typeof workbenchApi;
  }
}

window.uiInvariantsWorkbench = workbenchApi;
document.body.dataset.workbenchReady = "true";
