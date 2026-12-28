import { useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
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
import { McpAccessPanel } from "../src/renderer/src/features/thread-detail/McpAccessPanel";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import { useTranscriptWindow } from "../src/renderer/src/features/thread-detail/useTranscriptWindow";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import type { DictationApi, DictationEvent } from "../src/shared/audio-transcription";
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
  lens: "attention" | "drafts" | "inbox" | "recents" | "directories";
  composerMode: "thread" | "launchpad";
  /**
   * Renders the true launchpad layout (omitting `.transcript-panel` and
   * wrapping `Composer` in `.thread-view__launchpad-composer` with
   * `margin-top: auto`) so launchpad MCP docking CSS rules actually match.
   */
  launchpadOnly?: boolean;
  daybreakCatalog?: boolean | "alias" | "locked";
  /**
   * A thread that saved Daybreak Blue on GPT-6-Sol, against a catalog that
   * offers it, has no answer, or refuses it. `refused` turns it off as the
   * app does; `refusedHeld` keeps it, as when that change fails.
   */
  savedAccess?: "offered" | "unconfirmed" | "refused" | "refusedHeld";
  /** Codex model providers, one with a long name and two that cannot run. */
  namedProviders?: boolean;
  composerReviewOpen?: boolean;
  composerMcpPanelOpen?: boolean;
  composerDictationEnabled?: boolean;
  /**
   * Populates 3 projects with Pinned, Unpinned, Snoozed, Settled, Draft, and
   * Attention threads plus interactive SidebarViewMenu & ProjectIndex controls
   * for full Sidebar & SelectedThreadDock invariant sweeps.
   */
  sidebarRich?: boolean;
  selectedThreadId?: string;
  projectIndexHidden?: boolean;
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
  | "ancestor-occludes-control"
  | "launchpad-mcp-floats"
  | "dock-occludes-stuck-divider"
  | "sidebar-view-menu-overflow";

const NOW = 1_795_700_000_000;
const REPOSITORY = "github.com/example/pwragent-workbench";
const PROJECT_PATH = "/projects/example/pwragent-workbench";
const OTHER_PROJECT_PATH = "/projects/example/docs-site";
const MOBILE_PROJECT_PATH = "/projects/example/mobile-client";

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
  launchpadOptions: {
    models: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        current: true,
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
        supportsReasoning: true,
        supportsFast: true,
      },
      {
        id: "gpt-5.4-mini",
        label: "GPT-5.4 Mini",
        reasoningEfforts: ["low", "medium"],
        defaultReasoningEffort: "low",
        supportsReasoning: true,
      },
    ],
    reasoningEfforts: ["low", "medium", "high"],
    supportsFastMode: true,
  },
};

const DAYBREAK_BACKEND: BackendSummary = {
  ...CODEX_BACKEND,
  launchpadOptions: {
    models: ["GPT-6.3-Astra", "GPT-6.2-Sol", "GPT-6.1-Terra", "GPT-6-Luna", "GPT-6-Sol", "GPT-5.6-Sol"].map((label, index) => ({
      id: label.toLowerCase(),
      label,
      current: index === 0,
      supportsReasoning: true,
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      defaultReasoningEffort: "high",
      supportsFast: true,
      serviceTiers: ["ultrafast"],
      availableAccessPrograms: index < 3
        ? { cyber: ["standard"], daybreakAvailability: "unavailableForModel" }
        : { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" },
    })),
  },
};

const NAMED_PROVIDERS_BACKEND = {
  ...CODEX_BACKEND,
  launchpadOptions: {
    ...CODEX_BACKEND.launchpadOptions,
    models: [
      ...CODEX_BACKEND.launchpadOptions!.models!,
      {
        id: "@workstation/qwen3-coder",
        label: "qwen3-coder",
        providerId: "workstation",
        providerLabel: "Workstation llama.cpp Qwen3 Coder",
        supportsReasoning: false,
      },
    ],
  },
  codexModelProviders: [
    { id: "workstation", name: "Workstation llama.cpp Qwen3 Coder", status: "ready", listedCount: 1 },
    { id: "flint", name: "Flint", status: "unavailable", listedCount: 0, error: "fetch failed" },
    { id: "lab", name: "Lab Inference Cluster East", status: "unavailable", listedCount: 0, error: "HTTP 401" },
  ],
} as BackendSummary;

const LOCKED_DAYBREAK_BACKEND: BackendSummary = {
  ...DAYBREAK_BACKEND,
  launchpadOptions: {
    models: DAYBREAK_BACKEND.launchpadOptions!.models!.map((model) => ({
      ...model,
      availableAccessPrograms: { cyber: ["standard"], daybreakAvailability: "enrollmentRequired" },
    })),
  },
};

// Codex's built-in list, its answer until it has fetched the account's own.
const UNCONFIRMED_DAYBREAK_BACKEND: BackendSummary = {
  ...DAYBREAK_BACKEND,
  launchpadOptions: {
    models: DAYBREAK_BACKEND.launchpadOptions!.models!.map((model) => ({ ...model, availableAccessPrograms: undefined })),
  },
};

const CLAUDE_BACKEND: BackendSummary = {
  kind: "claude",
  label: "Claude",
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
  launchpadOptions: {
    models: [
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        current: true,
        reasoningEfforts: ["medium", "high"],
        defaultReasoningEffort: "medium",
        supportsReasoning: true,
      },
    ],
    reasoningEfforts: ["medium", "high"],
  },
};

const WORKBENCH_MCP_CONNECTIONS: McpConnectionStatus[] = [
  {
    id: "linear-workspace",
    displayName: "Linear Issue Tracker (Engineering Workspace)",
    serverUrl: "https://mcp.linear.app/sse",
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    configured: true,
    state: "ready",
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 60_000,
  },
  {
    id: "github-enterprise",
    displayName: "GitHub Enterprise Pull Requests & Actions",
    serverUrl: "https://mcp.github.example.com/v1/streamable-http",
    authMode: "oauth",
    kind: "remote",
    enabled: true,
    configured: true,
    state: "reauthorization_required",
    detail: "OAuth token expired — sign in again to inspect pull requests.",
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 60_000,
  },
  {
    id: "datadog-observability",
    displayName: "Datadog Logs & APM",
    serverUrl: "https://mcp.datadoghq.example.com",
    authMode: "api_key",
    kind: "remote",
    enabled: false,
    configured: true,
    state: "disconnected",
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 60_000,
  },
];

const dictationListeners = new Set<(event: DictationEvent) => void>();

const WORKBENCH_DICTATION_API: DictationApi = {
  start: async (id) => {
    for (const listener of dictationListeners) {
      listener({ id, kind: "connecting", provider: "apple" });
      listener({
        id,
        kind: "preview",
        text: "Checking dictation band contrast, wrapping, and live preview container height across narrow viewports.",
      });
    }
  },
  audio: async () => undefined,
  finish: async () =>
    "Checking dictation band contrast, wrapping, and live preview container height across narrow viewports.",
  cancel: async () => undefined,
  onEvent: (listener) => {
    dictationListeners.add(listener);
    return () => {
      dictationListeners.delete(listener);
    };
  },
};

function installWorkbenchFakeMicrophone(): void {
  const mediaDevices = navigator.mediaDevices;
  if (!mediaDevices) return;
  Object.defineProperty(mediaDevices, "getUserMedia", {
    configurable: true,
    value: async () => {
      const ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      const osc = ctx.createOscillator();
      osc.frequency.value = 440;
      const gain = ctx.createGain();
      gain.gain.value = 0.2;
      osc.connect(gain);
      gain.connect(dest);
      await ctx.resume();
      osc.start();
      const stream = dest.stream;
      for (const track of stream.getTracks()) {
        const origStop = track.stop.bind(track);
        track.stop = () => {
          origStop();
          osc.stop();
          void ctx.close().catch(() => undefined);
        };
      }
      return stream;
    },
  });
}

installWorkbenchFakeMicrophone();

const WORKBENCH_DESKTOP_API = {
  dictation: WORKBENCH_DICTATION_API,
  listMcpConnections: async () => ({ connections: WORKBENCH_MCP_CONNECTIONS }),
  getNavigationQueryPage: async () => ({
    directories: [
      {
        key: `directory:${PROJECT_PATH}`,
        kind: "directory",
        label: "PwrAgent",
        path: PROJECT_PATH,
        needsAttentionCount: 1,
        latestUpdatedAt: NOW,
        directoryThreadsCollapsed: false,
        settledCollapsed: true,
        totalThreadCount: 16,
      },
      {
        key: `directory:${OTHER_PROJECT_PATH}`,
        kind: "directory",
        label: "Docs site",
        path: OTHER_PROJECT_PATH,
        needsAttentionCount: 0,
        latestUpdatedAt: NOW - 120_000,
        directoryThreadsCollapsed: false,
        settledCollapsed: true,
        totalThreadCount: 0,
      },
    ],
    rows: [],
  }),
} as unknown as DesktopApi;

function buildSidebarFixtures(rich = false): {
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

  const pinnedCount = rich ? 10 : 5;
  const pinned = Array.from({ length: pinnedCount }, (_, index) => makeThread(index, {
    title: index === 0
      ? "Audit geometric & interaction UI invariants across narrow-to-wide viewports"
      : `Pinned task ${index + 1} with long descriptive title for truncation verification`,
    pinnedRank: String(index + 1),
    reactions: rich && index === 1 ? ["🚀", "👀"] : undefined,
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
  const unpinnedCount = rich ? 12 : 8;
  const unpinned = Array.from({ length: unpinnedCount }, (_, index) => makeThread(15 + index, {
    title: `Active investigation ${index + 1}${rich && index === 1 ? " with extra detail for narrow density truncation" : ""}`,
    reactions: rich && index === 0 ? ["🔥"] : undefined,
  }));
  const snoozed = rich
    ? Array.from({ length: 2 }, (_, index) => makeThread(30 + index, {
      title: `Snoozed follow-up ${index + 1}`,
      snoozedUntil: NOW + (index + 2) * 3_600_000,
      inbox: { inInbox: false },
    }))
    : [];
  const settled = Array.from({ length: 3 }, (_, index) => makeThread(35 + index, {
    title: `Settled fix ${index + 1}`,
    settledAt: NOW - (index + 1) * 86_400_000,
    inbox: { inInbox: false },
  }));

  const mainThreads = [...pinned, ...unpinned, ...snoozed, ...settled];
  const mainKeys = mainThreads.map(threadSummaryIdentityKey);
  const mainDirectory: NavigationDirectorySummary = {
    key: `directory:${PROJECT_PATH}`,
    kind: "directory",
    label: "PwrAgent",
    path: PROJECT_PATH,
    threadKeys: mainKeys,
    needsAttentionCount: 2,
    latestUpdatedAt: NOW,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
    snoozedCollapsed: true,
  };

  if (!rich) {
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
      threads: mainThreads,
      selectedKey: mainKeys[0]!,
    };
  }

  const docsThreads = Array.from({ length: 4 }, (_, index) => makeThread(50 + index, {
    title: `Docs guide update ${index + 1}`,
    linkedDirectories: [{ id: "dir-docs", label: "Docs site", path: OTHER_PROJECT_PATH, kind: "local" }],
    gitBranch: `docs/guide-${index + 1}`,
    primaryGitRepository: "github.com/example/docs-site",
    inbox: { inInbox: index === 0 },
  }));
  const mobileThreads = Array.from({ length: 4 }, (_, index) => makeThread(60 + index, {
    title: `Mobile sync check ${index + 1}`,
    linkedDirectories: [{ id: "dir-mobile", label: "Mobile client", path: MOBILE_PROJECT_PATH, kind: "local" }],
    gitBranch: `mobile/sync-${index + 1}`,
    primaryGitRepository: "github.com/example/mobile-client",
    inbox: { inInbox: false },
  }));
  const docsDirectory: NavigationDirectorySummary = {
    key: `directory:${OTHER_PROJECT_PATH}`,
    kind: "directory",
    label: "Docs site",
    path: OTHER_PROJECT_PATH,
    threadKeys: docsThreads.map(threadSummaryIdentityKey),
    needsAttentionCount: 1,
    latestUpdatedAt: NOW - 120_000,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
  };
  const mobileDirectory: NavigationDirectorySummary = {
    key: `directory:${MOBILE_PROJECT_PATH}`,
    kind: "directory",
    label: "Mobile client",
    path: MOBILE_PROJECT_PATH,
    threadKeys: mobileThreads.map(threadSummaryIdentityKey),
    needsAttentionCount: 0,
    latestUpdatedAt: NOW - 240_000,
    directoryThreadsCollapsed: false,
    settledCollapsed: true,
  };

  const threads = [...mainThreads, ...docsThreads, ...mobileThreads];
  return {
    directories: [mainDirectory, docsDirectory, mobileDirectory],
    threads,
    selectedKey: mainKeys[0]!,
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
  const { directories, threads, selectedKey: defaultSelectedKey } = useRef(
    buildSidebarFixtures(Boolean(config.sidebarRich)),
  ).current;
  const initialSelectedKey = config.selectedThreadId
    ? threadSummaryIdentityKey(
      threads.find((t) => t.id === config.selectedThreadId) ?? threads[0]!,
    )
    : defaultSelectedKey;
  const [browseMode, setBrowseMode] = useState(config.lens);
  const [density, setDensity] = useState<DesktopAppearanceDensity>(config.density);
  const [selectedKey, setSelectedKey] = useState(initialSelectedKey);
  const [projectIndexHidden, setProjectIndexHidden] = useState(Boolean(config.projectIndexHidden));
  const [projectIndexWidth, setProjectIndexWidth] = useState<number | null>(null);
  const selectedThread = threads.find((t) => threadSummaryIdentityKey(t) === selectedKey) ?? threads[0]!;
  const draftThreadKeys = config.sidebarRich
    ? {
        [defaultSelectedKey]: true,
        [threadSummaryIdentityKey(threads[1]!)]: true,
      }
    : { [defaultSelectedKey]: true };
  const [savedProgram, setSavedProgram] = useState<NavigationThreadSummary["cyberAccessProgram"]>("daybreakBlue");
  const threadCodexBackend = config.savedAccess === "offered" ? DAYBREAK_BACKEND
    : config.savedAccess === "unconfirmed" ? UNCONFIRMED_DAYBREAK_BACKEND
    : config.savedAccess ? LOCKED_DAYBREAK_BACKEND : CODEX_BACKEND;
  const composerThread = config.savedAccess
    ? { ...selectedThread, model: "gpt-6-sol", reasoningEffort: "xhigh", cyberAccessProgram: savedProgram }
    : selectedThread;
  const codexBackend = config.daybreakCatalog === "locked" ? LOCKED_DAYBREAK_BACKEND
    : config.daybreakCatalog ? DAYBREAK_BACKEND
    : config.namedProviders ? NAMED_PROVIDERS_BACKEND : CODEX_BACKEND;
  const [launchpad, setLaunchpad] = useState<NavigationLaunchpadDraft>({
    directoryKey: directories[0]!.key,
    directoryKind: "directory",
    directoryLabel: directories[0]!.label,
    directoryPath: directories[0]!.path,
    backend: "codex",
    executionMode: "default",
    workMode: "local",
    model: config.daybreakCatalog === "alias" ? "gpt-daybreak-blue-latest"
      : config.daybreakCatalog ? "gpt-6.3-astra" : "gpt-5.4",
    reasoningEffort: config.daybreakCatalog ? "high" : "medium",
    prompt: "Check layout stability across viewport widths.",
    createdAt: NOW,
    updatedAt: NOW,
    codexEnvironmentId: "default-env",
    codexEnvironmentActionId: "dev",
    codexEnvironmentOptions: [
      {
        id: "default-env",
        name: "Default environment",
        sourcePath: `${PROJECT_PATH}/.codex/environments/environment.toml`,
        actions: [
          { id: "dev", name: "Start dev server", command: "pnpm dev" },
          { id: "test", name: "Run tests", command: "pnpm test" },
        ],
      },
      {
        id: "ci-shell",
        name: "CI shell",
        sourcePath: `${PROJECT_PATH}/.codex/environments/ci.toml`,
        actions: [
          { id: "lint", name: "Run lint", command: "pnpm lint:oxlint" },
        ],
      },
    ],
  });
  const [mcpSelection, setMcpSelection] = useState({
    connectionIds: ["linear-workspace"],
    providerServersEnabled: true,
  });
  const [mcpPanelOpen, setMcpPanelOpen] = useState(Boolean(config.composerMcpPanelOpen));
  const [reviewRequestId] = useState(() => (config.composerReviewOpen ? 1 : undefined));
  const [reviewHandled, setReviewHandled] = useState(false);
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
        <ThreadRowDensityContext.Provider value={density}>
          <FixtureSidebar
            backends={[CODEX_BACKEND, CLAUDE_BACKEND]}
            browseMode={browseMode}
            density={density}
            directories={directories}
            threads={threads}
            loading={false}
            selectedItemKey={selectedKey}
            draftThreadKeys={draftThreadKeys}
            snoozeClockNow={NOW}
            onBrowseModeChange={setBrowseMode}
            onDensityChange={config.sidebarRich
              ? (next) => {
                  document.documentElement.dataset.density = next;
                  setDensity(next);
                }
              : undefined}
            activeProfile={config.sidebarRich ? "default" : undefined}
            profiles={config.sidebarRich
              ? [
                  { name: "default", displayName: "Default", active: true, default: true },
                  { name: "work", displayName: "Workstation", active: false, default: false },
                  { name: "staging", displayName: "Staging QA", active: false, default: false },
                  { name: "release", displayName: "Release Ops", active: false, default: false },
                  { name: "sandbox", displayName: "Sandbox Lab", active: false, default: false },
                  { name: "review", displayName: "PR Review", active: false, default: false },
                  { name: "docs", displayName: "Docs Preview", active: false, default: false },
                ].map((profile) => ({
                  ...profile,
                  profileDir: `/home/example/.pwragent/profiles/${profile.name}`,
                  canDelete: !profile.active,
                  showInMenu: true,
                  codexProfile: {
                    name: profile.name,
                    displayName: profile.displayName,
                    codexHome: `/home/example/.codex/profiles/${profile.name}`,
                    source: "directory" as const,
                    exists: true,
                    selected: profile.active,
                    hasAuthFile: true,
                    hasConfigFile: true,
                  },
                }))
              : undefined}
            onOpenFactory={config.sidebarRich ? noopAsync : undefined}
            onOpenProfile={config.sidebarRich ? noopAsync : undefined}
            projectIndexHidden={config.sidebarRich ? projectIndexHidden : undefined}
            onProjectIndexHiddenChange={config.sidebarRich ? setProjectIndexHidden : undefined}
            projectIndexWidth={config.sidebarRich ? projectIndexWidth : undefined}
            onProjectIndexWidthChange={config.sidebarRich ? setProjectIndexWidth : undefined}
            onOpenAppearanceSettings={config.sidebarRich ? noop : undefined}
            onCreateThread={noopAsync}
            onOpenLaunchpad={noopAsync}
            onSelectThread={(thread) => setSelectedKey(threadSummaryIdentityKey(thread))}
            onReorderThreadPins={noopAsync}
            onSetDirectoryThreadsCollapsed={noopAsync}
            onSetDirectorySettledCollapsed={noopAsync}
            onSetThreadSettled={config.sidebarRich ? noopAsync : undefined}
            onSetThreadSnooze={config.sidebarRich ? noopAsync : undefined}
            onArchiveThread={config.sidebarRich ? noopAsync : undefined}
          />
        </ThreadRowDensityContext.Provider>
      </div>

      <main className="app-main" aria-label="Active thread" style={config.sidebarHidden ? { padding: 0 } : undefined}>
        <section className="thread-view" style={{ height: "100vh" }}>
          <div className="thread-view__layout">
            <div className="thread-view__primary">
              {config.launchpadOnly ? null : (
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
              )}
              {mcpPanelOpen ? (
                <McpAccessPanel
                  backend="codex"
                  desktopApi={WORKBENCH_DESKTOP_API}
                  selection={mcpSelection}
                  onDismiss={() => setMcpPanelOpen(false)}
                  onOpenSettings={noop}
                  onSelectionChange={async (next) => setMcpSelection(next)}
                />
              ) : null}
              <div
                className={config.launchpadOnly ? "thread-view__launchpad-composer" : "thread-view__composer-slot"}
                data-surface="composer"
              >
                {config.composerMode === "launchpad"
                  ? (
                    <Composer
                      backends={[codexBackend, CLAUDE_BACKEND]}
                      codexFastAllowed={config.daybreakCatalog === "locked" ? false : undefined}
                      desktopApi={WORKBENCH_DESKTOP_API}
                      dictationAvailable={config.composerDictationEnabled}
                      dictationProvider={config.composerDictationEnabled ? "apple" : undefined}
                      directories={directories}
                      directory={directories[0]}
                      launchpad={launchpad}
                      fullAccessRiskWarningDismissed={false}
                      mcpConnectionCount={mcpSelection.connectionIds.length}
                      onEditEnvironments={noop}
                      onSelectDirectoryFromPicker={noop}
                      onSelectNoDirectoryFromPicker={noop}
                      onShowMcpAccess={() => setMcpPanelOpen((curr) => !curr)}
                      onUpdateLaunchpad={async (_key, patch) => setLaunchpad((curr) => ({ ...curr, ...patch }))}
                      skills={[]}
                    />
                  )
                  : (
                    <Composer
                      backends={[threadCodexBackend, CLAUDE_BACKEND]}
                      onSetThreadModelSettings={config.savedAccess
                        ? async (patch) => {
                            if (config.savedAccess !== "refusedHeld" && "cyberAccessProgram" in patch) setSavedProgram(patch.cyberAccessProgram);
                          }
                        : undefined}
                      desktopApi={WORKBENCH_DESKTOP_API}
                      dictationAvailable={config.composerDictationEnabled}
                      dictationProvider={config.composerDictationEnabled ? "apple" : undefined}
                      directories={directories}
                      directory={directories[0]}
                      thread={composerThread}
                      threadConfigurationReady={true}
                      fullAccessRiskWarningDismissed={false}
                      mcpConnectionCount={mcpSelection.connectionIds.length}
                      onEditEnvironments={noop}
                      onShowMcpAccess={() => setMcpPanelOpen((curr) => !curr)}
                      reviewRequest={reviewRequestId && !reviewHandled
                        ? {
                            id: reviewRequestId,
                            threadId: selectedThread.id,
                            backend: selectedThread.source,
                          }
                        : undefined}
                      onReviewRequestHandled={() => setReviewHandled(true)}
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
  launchpadOnly: false,
  composerReviewOpen: false,
  composerMcpPanelOpen: false,
  composerDictationEnabled: false,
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
    // Reproduces #5139: launchpad MCPs panel stranded at top of column when auto-margin docking breaks.
    "launchpad-mcp-floats": `
      .thread-view__primary > .mcp-access-panel:has(+ .thread-view__launchpad-composer) { margin-top: 0 !important; }
      .thread-view__primary > .mcp-access-panel + .thread-view__launchpad-composer { margin-top: auto !important; }
    `,
    // Reproduces #5177: removing bottom dock lift causes bottom-stuck dividers to sit behind SelectedThreadDock.
    "dock-occludes-stuck-divider": `
      .sidebar__scroll-region.has-selected-thread-dock-bottom { --selected-thread-dock-lift: 0px !important; }
    `,
    // Reproduces narrow-sidebar SidebarViewMenu clipping/escaping past left viewport edge.
    "sidebar-view-menu-overflow": `
      .sidebar__menu--view { left: -40px !important; }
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

  checkPopoverInvariants(selector: string, surface: string) {
    const popover = document.querySelector<HTMLElement>(selector);
    if (!popover) {
      return {
        found: false,
        checkedControls: 0,
        hitTestedControls: 0,
        violations: [{
          invariant: "popover-viewport-bounds" as const,
          surface,
          target: selector,
          detail: `Popover "${selector}" not found in DOM`,
        }],
      };
    }
    const bounds = checkPopoverViewportBounds(popover, { surface });
    const overflow = checkNoHorizontalOverflow(popover, { surface });
    const hits = checkInteractiveHitTests(popover, {
      surface,
      clipElement: popover,
    });
    return {
      found: true,
      checkedControls: overflow.checkedControls,
      hitTestedControls: hits.checked,
      violations: [...bounds, ...overflow.violations, ...hits.violations],
    };
  },

  checkComposerPanels() {
    const composer = document.querySelector<HTMLElement>("[data-surface=\"composer\"] > .composer")!;
    const composerOverflow = checkNoHorizontalOverflow(composer, { surface: "composer" });
    const composerHits = checkInteractiveHitTests(composer, {
      surface: "composer",
      clipElement: composer,
      probeCorners: true,
    });
    const reviewPanel = composer.querySelector<HTMLElement>(".composer__review-config");
    const mcpPanel = document.querySelector<HTMLElement>(".mcp-access-panel");
    const dictationBand = composer.querySelector<HTMLElement>(".composer__band .composer__dictation-feedback");
    const usesLaunchpadDock = Boolean(
      document.querySelector<HTMLElement>(".thread-view__primary > .thread-view__launchpad-composer")
      && !document.querySelector<HTMLElement>(".transcript-panel"),
    );
    const violations: InvariantViolation[] = [
      ...composerOverflow.violations,
      ...composerHits.violations,
    ];
    const boxSpecs: Array<{ surface: string; selector: string; minWidth: number; minHeight: number }> = [];
    if (reviewPanel) {
      boxSpecs.push({ surface: "composer-review", selector: ".composer__review-config", minWidth: 200, minHeight: 120 });
    } else {
      boxSpecs.push(
        { surface: "composer", selector: ".composer__input-wrap", minWidth: 180, minHeight: 36 },
        { surface: "composer", selector: ".composer-tiptap-input__editor", minWidth: 120, minHeight: 20 },
      );
    }
    if (dictationBand) {
      boxSpecs.push({
        surface: "composer-dictation",
        selector: ".composer .composer__band .composer__dictation-feedback",
        minWidth: 180,
        minHeight: 24,
      });
      violations.push(...checkNoHorizontalOverflow(dictationBand, { surface: "composer-dictation" }).violations);
    }
    let mcpGapPx: number | null = null;
    let mcpHitCount = 0;
    if (mcpPanel) {
      boxSpecs.push({ surface: "composer-mcp", selector: ".mcp-access-panel", minWidth: 200, minHeight: 80 });
      violations.push(...checkNoHorizontalOverflow(mcpPanel, { surface: "composer-mcp" }).violations);
      const mcpHits = checkInteractiveHitTests(mcpPanel, {
        surface: "composer-mcp",
        clipElement: mcpPanel,
      });
      mcpHitCount = mcpHits.checked;
      violations.push(...mcpHits.violations);
      const mcpRect = mcpPanel.getBoundingClientRect();
      const composerRect = composer.getBoundingClientRect();
      mcpGapPx = Number((composerRect.top - mcpRect.bottom).toFixed(1));
      if (mcpGapPx < -1 || mcpGapPx > 28) {
        violations.push({
          invariant: "layout-box-preserved",
          surface: "composer-mcp",
          target: ".mcp-access-panel",
          detail: mcpGapPx < -1
            ? `Docked MCPs panel overlapped composer by ${Math.abs(mcpGapPx)}px (min gap -1px)`
            : `Docked MCPs panel floated ${mcpGapPx}px above composer (max 28px)`,
          measured: { mcpGapPx },
        });
      }
    }
    violations.push(...checkLayoutBoxPreserved(boxSpecs));
    return {
      violations,
      hasReviewPanel: Boolean(reviewPanel),
      hasMcpPanel: Boolean(mcpPanel),
      hasDictationBand: Boolean(dictationBand),
      usesLaunchpadDock,
      mcpGapPx,
      mcpHitCount,
      composerHitCount: composerHits.checked,
    };
  },

  checkSidebarSurface() {
    const sidebar = document.querySelector<HTMLElement>(".sidebar");
    if (!sidebar) {
      return {
        violations: [{
          invariant: "layout-box-preserved" as const,
          surface: "sidebar",
          target: ".sidebar",
          detail: "Sidebar element not found",
        }],
        checkedControls: 0,
        hitTestedControls: 0,
        lensButtonsChecked: 0,
        projectIndexVisible: false,
        projectIndexWidth: 0,
      };
    }
    const overflow = checkNoHorizontalOverflow(sidebar, { surface: "sidebar" });
    const hits = checkInteractiveHitTests(sidebar, {
      surface: "sidebar",
      clipElement: sidebar,
      overlayControlSelector: ".thread-row__open",
      stickyBandSelector: ".directory-row__header, .directory-row__thread-divider",
    });
    const violations: InvariantViolation[] = [...overflow.violations, ...hits.violations];

    // Check lens row buttons' corner hit-tests and focus-ring containment.
    const lensRow = sidebar.querySelector<HTMLElement>(".sidebar__lens-row");
    let lensButtonsChecked = 0;
    if (lensRow) {
      violations.push(
        ...checkInteractiveHitTests(lensRow, {
          surface: "sidebar-lens-row",
          clipElement: sidebar,
          probeCorners: true,
        }).violations,
      );
      const lensButtons = [...lensRow.querySelectorAll<HTMLElement>("button:not(:disabled)")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      for (const btn of lensButtons) {
        lensButtonsChecked += 1;
        violations.push(
          ...checkFocusRingContainment(btn, lensRow, {
            surface: "sidebar-lens-row",
            tolerancePx: 1.5,
          }),
        );
      }
    }

    const projectIndexEl = sidebar.querySelector<HTMLElement>(".project-index");
    const projectIndexRect = projectIndexEl?.getBoundingClientRect();
    const projectIndexVisible = Boolean(
      projectIndexEl
      && projectIndexRect
      && projectIndexRect.width > 0
      && projectIndexRect.height > 0
      && getComputedStyle(projectIndexEl.parentElement ?? projectIndexEl).display !== "none",
    );

    return {
      violations,
      checkedControls: overflow.checkedControls,
      hitTestedControls: hits.checked,
      lensButtonsChecked,
      projectIndexVisible,
      projectIndexWidth: projectIndexVisible && projectIndexRect ? Number(projectIndexRect.width.toFixed(1)) : 0,
    };
  },

  async scrollSidebar(target: "top" | "bottom" | number) {
    const scroller = document.querySelector<HTMLElement>(".sidebar-list--dense");
    if (!scroller) return { ok: false, scrollTop: 0, maxScroll: 0 };
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = target === "top" ? 0 : target === "bottom" ? maxScroll : Math.min(maxScroll, Math.max(0, target));
    scroller.dispatchEvent(new Event("scroll"));
    await nextFrames(4);
    return { ok: true, scrollTop: scroller.scrollTop, maxScroll };
  },

  checkSelectedThreadDock(expectedEdge: "top" | "bottom" | "none") {
    const region = document.querySelector<HTMLElement>(".sidebar__scroll-region");
    const scroller = document.querySelector<HTMLElement>(".sidebar-list--dense");
    const dock = region?.querySelector<HTMLElement>(".selected-thread-dock") ?? null;
    const dockBand = region?.querySelector<HTMLElement>(".selected-thread-dock-band") ?? null;
    const violations: InvariantViolation[] = [];

    if (expectedEdge === "none") {
      if (dock) {
        violations.push({
          invariant: "layout-box-preserved",
          surface: "selected-thread-dock",
          target: ".selected-thread-dock",
          detail: "Expected SelectedThreadDock to be hidden when selected row is in view",
        });
      }
      return { violations, edge: dock ? "unexpected" : "none", stuckElementsChecked: 0, dividersChecked: 0 };
    }

    const expectedClass = expectedEdge === "top" ? "selected-thread-dock--top" : "selected-thread-dock--bottom";
    if (!region || !scroller || !dock || !dock.classList.contains(expectedClass)) {
      violations.push({
        invariant: "layout-box-preserved",
        surface: "selected-thread-dock",
        target: `.${expectedClass}`,
        detail: `Expected .${expectedClass} to be mounted (dock=${dock?.className ?? "<none>"})`,
      });
      return { violations, edge: "missing", stuckElementsChecked: 0, dividersChecked: 0 };
    }

    // 1. Dock stays inside the sidebar scroll region and receives pointer hits.
    const regionRect = region.getBoundingClientRect();
    const dockRect = dock.getBoundingClientRect();
    const bandRect = dockBand?.getBoundingClientRect() ?? dockRect;
    if (
      dockRect.left < regionRect.left - 1.5
      || dockRect.right > regionRect.right + 1.5
      || dockRect.top < regionRect.top - 1.5
      || dockRect.bottom > regionRect.bottom + 1.5
    ) {
      violations.push({
        invariant: "control-clipped",
        surface: "selected-thread-dock",
        target: `.${expectedClass}`,
        detail: `Dock [${dockRect.left.toFixed(1)}, ${dockRect.top.toFixed(1)}, ${dockRect.right.toFixed(1)}, ${dockRect.bottom.toFixed(1)}] escapes region [${regionRect.left.toFixed(1)}, ${regionRect.top.toFixed(1)}, ${regionRect.right.toFixed(1)}, ${regionRect.bottom.toFixed(1)}]`,
      });
    }
    const dockHit = document.elementFromPoint(dockRect.left + dockRect.width / 2, dockRect.top + dockRect.height / 2);
    if (!dockHit || !dock.contains(dockHit)) {
      violations.push({
        invariant: "interactive-hit-test",
        surface: "selected-thread-dock",
        target: `.${expectedClass}`,
        detail: `Dock center hit ${dockHit?.className ?? "<null>"} instead of .selected-thread-dock`,
      });
    }

    // 2. Non-occlusion against top-stuck headers or bottom-stuck Unpinned/Snoozed/Settled dividers (#5177).
    const scrollerRect = scroller.getBoundingClientRect();
    let stuckElementsChecked = 0;
    let dividersChecked = 0;

    if (expectedEdge === "top") {
      const topStickies = [...scroller.querySelectorAll<HTMLElement>(".directory-row__header, .directory-row__thread-divider")];
      for (const el of topStickies) {
        const r = el.getBoundingClientRect();
        if (r.height < 2 || r.bottom <= scrollerRect.top + 1 || r.top >= scrollerRect.bottom - 1) continue;
        // Focus on headers/dividers near the top sticky band.
        if (r.top > bandRect.bottom + 80) continue;
        stuckElementsChecked += 1;
        if (el.matches(".directory-row__thread-divider")) dividersChecked += 1;
        if (r.top < bandRect.bottom - 1.5) {
          violations.push({
            invariant: "sticky-non-occlusion",
            surface: "selected-thread-dock",
            target: el.className,
            detail: `Top sticky element top=${r.top.toFixed(1)} overlapped top dock band bottom=${bandRect.bottom.toFixed(1)}`,
          });
        }
        const hit = document.elementFromPoint(r.left + Math.min(24, r.width / 2), r.top + r.height / 2);
        if (!hit || !el.contains(hit)) {
          violations.push({
            invariant: "sticky-non-occlusion",
            surface: "selected-thread-dock",
            target: el.className,
            detail: `Top sticky element hit-test landed on ${hit?.className ?? "<null>"} instead of itself`,
          });
        }
      }
    } else {
      const bottomDividers = [...scroller.querySelectorAll<HTMLElement>(".directory-row__thread-divider")];
      for (const divider of bottomDividers) {
        const r = divider.getBoundingClientRect();
        if (r.height < 2 || r.bottom <= scrollerRect.top + 1 || r.top >= scrollerRect.bottom - 1) continue;
        stuckElementsChecked += 1;
        dividersChecked += 1;
        if (r.bottom > bandRect.top + 1.5) {
          violations.push({
            invariant: "sticky-non-occlusion",
            surface: "selected-thread-dock",
            target: divider.textContent?.trim() || divider.className,
            detail: `Bottom-stuck divider "${divider.textContent?.trim()}" bottom=${r.bottom.toFixed(1)} overlapped bottom dock band top=${bandRect.top.toFixed(1)}`,
          });
        }
        const hit = document.elementFromPoint(r.left + Math.min(32, r.width / 2), r.top + r.height / 2);
        if (!hit || !divider.contains(hit)) {
          violations.push({
            invariant: "sticky-non-occlusion",
            surface: "selected-thread-dock",
            target: divider.textContent?.trim() || divider.className,
            detail: `Bottom-stuck divider "${divider.textContent?.trim()}" hit-test landed on ${hit?.className ?? "<null>"} instead of itself`,
          });
        }
      }
    }

    return { violations, edge: expectedEdge, stuckElementsChecked, dividersChecked };
  },
};

declare global {
  interface Window {
    uiInvariantsWorkbench?: typeof workbenchApi;
  }
}

window.uiInvariantsWorkbench = workbenchApi;
document.body.dataset.workbenchReady = "true";
