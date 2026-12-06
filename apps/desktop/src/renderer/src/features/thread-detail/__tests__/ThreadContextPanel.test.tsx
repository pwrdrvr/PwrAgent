import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary, ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadPricingSummary, ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import { ThreadContextPanel } from "../ThreadContextPanel";
import * as subAgentFormatting from "../context-panels/subagent-format";
import {
  CalendarPlusIcon,
  DraftIcon,
  FolderIcon,
  HistoryIcon,
  ServerIcon,
} from "../../../icons";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import {
  summarizeThreadPrWatches,
  ThreadPrWatchIndicatorsContext,
} from "../../pr-watches/useThreadPrWatchIndicators";
import {
  summarizeThreadDependencies,
  ThreadDependencyIndicatorsContext,
} from "../../thread-dependencies/useThreadDependencyIndicators";
import { DEFAULT_CONTEXT_TAB, isContextTabId, type ContextTabId } from "../context-panels/context-tab";
import { collectEditedFileGroups } from "../edited-file-groups";
import {
  CODEX_AGENT_THREAD_CHANGE_NOTE,
  DEFAULT_DESKTOP_AGENT_THREAD,
} from "../../../lib/agent-thread";

const HOVER_RAIL_REVEAL_DELAY_MS = 350;

// When the rail is open, the active tab's panel content renders. The
// default tab is "info", Details' Thread view; its Agent heading is a
// stable "the panel is revealed" signal. There is no separate panel title
// anymore — each panel's own section <h3> is the title.
const REVEALED_SIGNAL = "Agent";

afterEach(() => {
  cleanup();
  delete (window as Window & { pwragent?: unknown }).pwragent;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const baseThread: NavigationThreadSummary = {
  id: "thread-1",
  title: "Thread",
  titleSource: "explicit",
  source: "codex",
  linkedDirectories: [],
  inbox: {
    inInbox: false,
  },
};

function cardRowValue(
  scope: ReturnType<typeof within>,
  label: string,
): string {
  const row = scope.getByText(label).closest(".rail-summary-card__row");
  return row?.querySelector(".rail-summary-card__row-value")?.textContent ?? "";
}

// A monitor-scope pricing row for a sub-agent. `sourceItemId` is the join key
// to a `ThreadSubAgentSummary.monitorId`.
/** The value cell beside a limit's label on the AI providers tab. */
/** A limit's figure and reset, found by its scope subheader and window. */
function limitValue(scope: string, window: string): HTMLElement {
  const rows = [...document.querySelectorAll<HTMLElement>(".provider-limits__row")].filter((row) => {
    let node = row.previousElementSibling;
    while (node && !node.classList.contains("provider-limits__scope")) node = node.previousElementSibling;
    return row.dataset.window === window && node?.textContent === scope;
  });
  expect(rows).toHaveLength(1);
  return rows[0]!.querySelector<HTMLElement>(".provider-limits__stat")!;
}

function buildMonitorLine(
  overrides: Partial<ThreadUsageLineRecord> = {},
): ThreadUsageLineRecord {
  return {
    backend: "codex",
    cachedInputCostMicros: 0,
    cachedInputTokens: 0,
    createdAt: 1_800_000_000_000,
    currency: "USD",
    inputTokens: 100,
    model: "gpt-5.5",
    outputCostMicros: 0,
    outputTokens: 10,
    priceStatus: "priced",
    provider: "openai",
    reasoningOutputTokens: 0,
    scope: "monitor",
    source: "monitor",
    sourceItemId: "mon-1",
    status: "finalized",
    threadId: "thread-1",
    totalCostMicros: 1_000,
    totalTokens: 110,
    uncachedInputCostMicros: 0,
    uncachedInputTokens: 100,
    usageLineId: "mon-line-1",
    ...overrides,
  };
}

/**
 * One row of the Pricing rail's "Spend by model" section, found by the model
 * it is keyed on. Scoped to the section because the same model name also
 * appears on every usage card below it.
 */
function spendRow(model: string): HTMLElement {
  const list = document.querySelector(".pricing-spend-list");
  expect(list).not.toBeNull();
  const row = within(list as HTMLElement)
    .getByText(model)
    .closest(".pricing-spend-row");
  expect(row).not.toBeNull();
  return row as HTMLElement;
}

function expandSpendRow(model: string): HTMLElement {
  const row = spendRow(model);
  const toggle = within(row).getByRole("button");
  // A lone-model thread renders its row open, so clicking unconditionally
  // would close the body these callers are about to read — and a negative
  // assertion against a closed body passes for the wrong reason.
  if (toggle.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(toggle);
  }
  return row;
}

const baseBackend: BackendSummary = {
  kind: "codex",
  label: "OpenAI",
  available: true,
  account: {
    type: "chatgpt",
    email: "user@example.com",
    planType: "pro",
    requiresOpenaiAuth: false,
  },
  methods: ["thread/list", "thread/read"],
  capabilities: {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    renameThread: true,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: true,
    transcriptPagination: true,
    toolUse: true,
    approvalRequests: true,
    multiDirectoryThreads: true,
  },
  executionModes: [
    {
      mode: "default",
      label: "Default",
      available: true,
      isDefault: true,
    },
  ],
  rateLimits: [
    {
      name: "5h limit",
      usedPercent: 7,
      windowMinutes: 300,
    },
    {
      name: "Weekly limit",
      usedPercent: 12,
      windowMinutes: 10_080,
    },
    {
      name: "gpt-5.3-codex-spark 5h limit",
      limitId: "gpt-5.3-codex-spark",
      usedPercent: 0,
      windowMinutes: 300,
    },
    {
      name: "gpt-5.3-codex-spark Weekly limit",
      limitId: "gpt-5.3-codex-spark",
      usedPercent: 0,
      windowMinutes: 10_080,
    },
  ],
};

type PanelOverrides = Partial<
  Pick<
    ComponentProps<typeof ThreadContextPanel>,
    | "activeTab"
    | "activeTurnId"
    | "backends"
    | "desktopApi"
    | "initialLoadDurationMs"
    | "pinned"
    | "thread"
    | "onRefreshNavigation"
    | "onScrollToTurn"
    | "editedFileGroups"
    | "editedFilesDock"
    | "onEditedFilesDockChange"
    | "onOpenToolOutputIncidentExplorer"
    | "pricing"
    | "tokenMiserAccounting"
    | "pricingDisplayOptions"
    | "threadPricingSummaryEnabled"
    | "researchEnabled"
  >
>;

function renderPanel(overrides: PanelOverrides = {}) {
  const onActiveTabChange = vi.fn<(tab: ContextTabId) => void>();
  const result = render(
    <ThreadContextPanel
      activeTab="info"
      backends={[baseBackend]}
      pinned={false}
      thread={baseThread}
      onActiveTabChange={onActiveTabChange}
      {...overrides}
    />
  );
  return { ...result, onActiveTabChange };
}

/** The rail's spine tabs, without the Details tab's own segments. */
function spineTabs(): HTMLElement[] {
  return within(screen.getByRole("tablist", { name: "Context panels" })).getAllByRole("tab");
}

const advanceHoverRevealDelay = async (): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(HOVER_RAIL_REVEAL_DELAY_MS + 1);
  });
};

const mockRailRect = (rail: HTMLElement): void => {
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
    bottom: 800,
    height: 800,
    left: 620,
    right: 1000,
    top: 0,
    width: 380,
    x: 620,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect);
};

describe("ThreadContextPanel", () => {
  it("does not mount or query Research when its experiment is disabled, even for a saved Research tab", () => {
    const researchSnapshot = vi.fn(async () => ({ runs: [], writableRunIds: [] }));
    renderPanel({ activeTab: "research", pinned: true, desktopApi: { researchSnapshot } });
    expect(screen.queryByRole("tab", { name: "Research" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Research" })).not.toBeInTheDocument();
    expect(researchSnapshot).not.toHaveBeenCalled();
  });

  it("shows Research only after opting in on a local Codex thread", () => {
    const panel = renderPanel({ researchEnabled: true });
    expect(screen.getByRole("tab", { name: "Research" })).toBeInTheDocument();
    panel.rerender(<ThreadContextPanel activeTab="info" backends={[baseBackend]} pinned={false} thread={baseThread} onActiveTabChange={panel.onActiveTabChange} researchEnabled={false} />);
    expect(screen.queryByRole("tab", { name: "Research" })).not.toBeInTheDocument();
  });

  it("shows Research on local and federated threads of every backend when opted in", () => {
    for (const source of ["codex", "claude", "acp:kimi"] as const) {
      for (const federated of [false, true]) {
        const thread = {
          ...baseThread,
          source,
          ...(federated ? { federation: { ref: { backend: source, threadId: baseThread.id, target: { scope: "remote", instanceId: "peer-instance" } }, instanceLabel: "Peer Mac" } } : {}),
        } as NavigationThreadSummary;
        renderPanel({ researchEnabled: true, thread });
        expect(screen.getByRole("tab", { name: "Research" })).toBeInTheDocument();
        cleanup();
      }
    }
  });

  it("waits for hover intent before revealing the rail", async () => {
    vi.useFakeTimers();
    renderPanel();

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    expect(screen.queryByText(REVEALED_SIGNAL)).not.toBeInTheDocument();

    await advanceHoverRevealDelay();

    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();
  });

  it("does not reveal the rail after a drive-by hover", () => {
    vi.useFakeTimers();
    renderPanel();

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    act(() => {
      vi.advanceTimersByTime(HOVER_RAIL_REVEAL_DELAY_MS - 25);
    });
    fireEvent.mouseLeave(rail, { clientX: 600, clientY: 120 });
    act(() => {
      vi.advanceTimersByTime(HOVER_RAIL_REVEAL_DELAY_MS + 1);
    });

    expect(screen.queryByText(REVEALED_SIGNAL)).not.toBeInTheDocument();
  });

  it("reveals immediately when a collapsed rail tab is clicked", () => {
    vi.useFakeTimers();
    const { onActiveTabChange } = renderPanel();

    fireEvent.click(screen.getByRole("tab", { name: "Details" }));

    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();
    expect(onActiveTabChange).toHaveBeenCalledWith("info");
  });

  it("marks the Waiting for tab when agent follow-ups are suspended with nothing waiting", async () => {
    // The local window reads its own list; the suspension is not a pending wake.
    const manageThreadPendingWakes = vi.fn(async () => ({ ok: true as const, wakes: [], ended: [], followUpsSuspended: true as const }));
    renderPanel({ desktopApi: { manageThreadPendingWakes, onAgentEvent: () => () => undefined } });
    const local = await screen.findByRole("tab", { name: "Waiting for · agent follow-ups suspended" });
    expect(local.querySelector(".context-rail__activity--suspended")).toBeInTheDocument();
    expect(local.querySelector(".context-rail__activity--suspended")).not.toHaveTextContent(/\d/);
    cleanup();

    // A peer viewer reads the owner's flag from selected detail.
    renderPanel({
      thread: {
        ...baseThread,
        pendingWakes: [],
        pendingWakesFollowUpsSuspended: true,
        federation: {
          ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
          instanceLabel: "Laptop",
          peerStatus: "connected",
          capabilities: [],
        },
      } as NavigationThreadSummary,
    });
    expect(screen.getByRole("tab", { name: "Waiting for · agent follow-ups suspended" })).toBeInTheDocument();
    cleanup();

    // A suspended follow-up that still waits keeps its count, in the filled
    // badge. An owner that predates the list flag marks only the row.
    renderPanel({
      thread: {
        ...baseThread,
        pendingWakes: [{
          kind: "scheduled_action", key: "scheduled_action:f1", actionId: "f1", actionKind: "turn",
          status: "scheduled", displayText: "Check the deploy", createdAt: 1, wakesAt: 2,
          createdBy: "agent", durable: true, stop: "cancel", followUpSuspended: true,
        }],
        federation: {
          ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
          instanceLabel: "Laptop",
          peerStatus: "connected",
          capabilities: [],
        },
      } as NavigationThreadSummary,
    });
    const counted = screen.getByRole("tab", { name: "Waiting for · 1 pending wake · agent follow-ups suspended" });
    expect(counted.querySelector(".context-rail__activity--suspended")).toHaveTextContent("1");
    cleanup();

    renderPanel({ desktopApi: { manageThreadPendingWakes: vi.fn(async () => ({ ok: true as const, wakes: [], ended: [] })),
      onAgentEvent: () => () => undefined } });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Waiting for" })).toBeInTheDocument());
    expect(screen.getByRole("tab", { name: "Waiting for" }).querySelector(".context-rail__activity")).toBeNull();
  });

  it("counts the watches that wake this thread on the PRs segment", () => {
    const watch: ThreadPullRequestWatchSummary = {
      watchId: "watch-ci",
      backend: "codex",
      threadId: "thread-1",
      prKey: "github.com/pwrdrvr/pwragent#3174",
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/3174",
      prNumber: 3174,
      headSha: "9f2c41a",
      notifyOn: ["success", "failure"],
      createdAt: 1,
      failureHandledByAutoFix: false,
      kind: "checks",
    };
    const terminal = { ...watch, watchId: "watch-merge", kind: "terminal" as const };
    render(
      <ThreadPrWatchIndicatorsContext.Provider value={{ byThreadKey: summarizeThreadPrWatches([watch, terminal]) }}>
        <ThreadContextPanel
          activeTab="prs"
          backends={[baseBackend]}
          pinned
          thread={baseThread}
          onActiveTabChange={() => undefined}
        />
      </ThreadPrWatchIndicatorsContext.Provider>,
    );
    expect(screen.getByRole("tab", { name: /^PRs/ })).toHaveAccessibleDescription("2 watches waking this thread");
    cleanup();

    // A peer's thread counts the owner's projection, not this instance's list.
    renderPanel({
      activeTab: "prs",
      pinned: true,
      thread: {
        ...baseThread,
        activePrWatches: [watch],
        federation: {
          ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
          instanceLabel: "Laptop",
          peerStatus: "connected",
          capabilities: [],
        },
      } as NavigationThreadSummary,
    });
    expect(screen.getByRole("tab", { name: /^PRs/ })).toHaveAccessibleDescription("1 watch waking this thread");
    cleanup();

    renderPanel({ activeTab: "prs", pinned: true });
    expect(screen.getByRole("tab", { name: "PRs" })).not.toHaveAttribute("aria-describedby");
  });

  it("counts a merge build watch, which the Pull requests card lists, on the PRs segment", () => {
    const condition = { backend: "codex" as const, threadId: "thread-1", when: "merge_build" as const, prUrl: "https://github.com/example/widgets/pull/41" };
    const wait: ThreadDependency = {
      id: "wait-1", backend: "codex", threadId: "thread-1", mode: "all", onFailure: "notify", status: "waiting",
      wakeOn: "failure", automatic: true, conditions: [condition],
      evidence: [{ condition, state: "waiting", reason: "PR merged; waiting for its merge build", observedAt: 1, prUrl: condition.prUrl }],
      createdAt: 1, updatedAt: 1,
    };
    render(
      <ThreadDependencyIndicatorsContext.Provider value={{ byThreadKey: summarizeThreadDependencies([wait]) }}>
        <ThreadPrWatchIndicatorsContext.Provider value={{ byThreadKey: new Map() }}>
          <ThreadContextPanel
            activeTab="prs"
            backends={[baseBackend]}
            pinned
            thread={baseThread}
            onActiveTabChange={() => undefined}
          />
        </ThreadPrWatchIndicatorsContext.Provider>
      </ThreadDependencyIndicatorsContext.Provider>,
    );
    expect(screen.getByRole("tab", { name: /^PRs/ })).toHaveAccessibleDescription("1 watch waking this thread");
  });

  it("names each Details segment by exactly its visible text, counts included", () => {
    // axe label-content-name-mismatch: a voice-control user says what the tab
    // shows ("PRs 2"). An aria-label of "PRs · 2 pull requests" broke that
    // the moment a count badge appeared.
    const pr = (number: number) => ({
      provider: "github.com",
      org: "example",
      repo: "widgets",
      number,
      title: `Widget fix ${number}`,
      url: `https://github.com/example/widgets/pull/${number}`,
    });
    renderPanel({
      activeTab: "prs",
      pinned: true,
      thread: { ...baseThread, prs: [pr(41), pr(42)] } as NavigationThreadSummary,
    });
    const segments = within(screen.getByRole("tablist", { name: "Details" })).getAllByRole("tab");
    expect(segments).toHaveLength(4);
    for (const segment of segments) {
      expect(segment).toHaveAccessibleName(segment.textContent ?? "");
    }
    const prs = within(screen.getByRole("tablist", { name: "Details" })).getByRole("tab", { name: /^PRs/ });
    expect(within(prs).getByText("2")).toBeInTheDocument();
    expect(prs).toHaveAccessibleDescription("2 pull requests");
  });

  it("wires the tabs to a labelled tabpanel when the rail is open", () => {
    renderPanel({ pinned: true });

    const activeTab = screen.getByRole("tab", { name: "Details" });
    expect(activeTab).toHaveAttribute("aria-controls", "context-rail-panel");

    const panel = document.getElementById("context-rail-panel");
    expect(panel).toHaveAttribute("role", "tabpanel");
    expect(panel).toHaveAttribute("aria-labelledby", activeTab.id);
    // Details' own strip is a tablist inside that panel, with its own panel.
    const segment = within(panel!).getByRole("tab", { name: "Thread" });
    expect(segment).toHaveAttribute("aria-selected", "true");
    expect(document.getElementById(segment.getAttribute("aria-controls")!))
      .toHaveAttribute("aria-labelledby", segment.id);
  });

  it("shows the thread creation and update timestamps in the Agent section's execution context", () => {
    const createdAt = new Date(2026, 6, 8, 9, 15).getTime();
    const updatedAt = new Date(2026, 6, 9, 10, 41).getTime();
    renderPanel({
      pinned: true,
      thread: {
        ...baseThread,
        createdAt,
        updatedAt,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Execution context" }));
    const context = within(screen.getByRole("menu", { name: "Execution context" }));
    expect(context.getByText("Created").nextElementSibling).toHaveTextContent(
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(createdAt),
    );
    expect(context.getByText("Updated").nextElementSibling).toHaveTextContent(
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(updatedAt),
    );
  });

  it("shows the initial backend load duration in the Agent section's execution context", () => {
    renderPanel({
      initialLoadDurationMs: 1_234.4,
      pinned: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "Execution context" }));
    const context = within(screen.getByRole("menu", { name: "Execution context" }));
    expect(context.getByText("Initial load").nextElementSibling).toHaveTextContent(
      `${(1_234).toLocaleString()} ms`,
    );
  });

  it("renders persisted sub-agent cards with monitor usage", () => {
    vi.useFakeTimers();
    vi.setSystemTime(3_000);
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "monitor-2",
            task: "Watch CI until it completes.",
            displayTitle: "Required CI",
            status: "running",
            createdAt: 2000,
            updatedAt: 2500,
            backend: "codex",
            agentName: "Poincare",
            preferredModel: "gpt-5.4-mini",
            monitorThreadId: "monitor-thread-2",
            lastMessage: "Lint is still running.",
            monitorUsage: {
              model: "gpt-5.4-mini",
              summary:
                "800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
              tokenUsage: {
                inputTokens: 1000,
                cachedInputTokens: 200,
                uncachedInputTokens: 800,
                outputTokens: 50,
                reasoningOutputTokens: 10,
                totalTokens: 1060,
              },
              cost: {
                model: "gpt-5.4-mini",
                totalUsd: 0.00084,
              },
            },
          },
          {
            monitorId: "monitor-1",
            task: "Older monitor.",
            status: "success",
            createdAt: 1000,
            updatedAt: 1500,
            completedAt: 1500,
          },
        ],
      },
    });

    expect(screen.getByText("Poincare")).toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();
    const firstCard = within(screen.getAllByRole("listitem")[0]!);
    expect(firstCard.getByText("Required CI")).toBeInTheDocument();
    expect(firstCard.queryByText("Watch CI until it completes.")).not.toBeInTheDocument();
    expect(firstCard.getByText("OpenAI")).toBeInTheDocument();
    expect(firstCard.getByText("gpt-5.4-mini")).toBeInTheDocument();
    expect(screen.getByText("Lint is still running.")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Monitor usage: 800 uncached in · 200 cached · 50 out (10 reasoning) · <$0.001 list price",
      ),
    ).toBeInTheDocument();
    // Every card shows a second-resolution start plus a duration. The exact
    // completed timestamp lives on the settled duration's tooltip instead of
    // occupying the narrow rail with a second timestamp.
    expect(screen.getAllByText("Started")).toHaveLength(2);
    expect(screen.queryByText("Ended")).not.toBeInTheDocument();
    const timeRows = document.querySelectorAll(".rail-card__times");
    expect(timeRows[0]?.textContent).toMatch(/\d+:\d{2}:\d{2} [AP]M · 1s/);
    expect(timeRows[1]?.textContent).toMatch(/\d+:\d{2}:\d{2} [AP]M · 500ms/);
    const completedDuration = timeRows[1]?.querySelector(
      ".rail-card__duration",
    );
    expect(completedDuration).toHaveAttribute(
      "aria-label",
      expect.stringMatching(/^500ms\. Ended .*:\d{2}:\d{2} [AP]M$/),
    );
    fireEvent.focus(completedDuration as HTMLElement);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      /^Ended .*:\d{2}:\d{2} [AP]M$/,
    );

    // Details (renamed from the disabled History button) opens a modal that
    // leads with identity — never the prompt, which can run to hundreds of
    // words — over the task, latest message, and token/pricing breakdown.
    const detailsButtons = screen.getAllByRole("button", { name: "Details" });
    expect(detailsButtons[0]).toBeEnabled();
    detailsButtons[0]!.focus();
    fireEvent.click(detailsButtons[0]!);
    const dialog = screen.getByRole("dialog");
    const modal = within(dialog);
    expect(
      modal.getByRole("heading", { level: 2, name: "Poincare" }),
    ).toBeInTheDocument();
    expect(modal.getByRole("heading", { name: "Task" })).toBeInTheDocument();
    expect(
      modal.getByText("Watch CI until it completes."),
    ).toBeInTheDocument();
    expect(modal.getByText("Latest message")).toBeInTheDocument();
    expect(modal.getByText("Source")).toBeInTheDocument();
    expect(modal.getByText("PwrAgent task monitor")).toBeInTheDocument();
    expect(modal.getByText("OpenAI")).toBeInTheDocument();
    expect(modal.getByText("Lint is still running.")).toBeInTheDocument();
    expect(modal.getByText("Tokens & pricing")).toBeInTheDocument();
    expect(modal.getByText("gpt-5.4-mini")).toBeInTheDocument();
    expect(modal.getByText("1,060")).toBeInTheDocument();

    // Focus moves into the dialog on open and returns to the opener on close.
    const closeButton = modal.getByRole("button", { name: "Close" });
    expect(closeButton).toHaveFocus();
    fireEvent.click(closeButton);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(detailsButtons[0]).toHaveFocus();
  });

  it("honors Credits-only pricing display options for sub-agent usage", () => {
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      pricingDisplayOptions: {
        codexCredits: true,
        usd: false,
      },
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "monitor-credits",
            task: "Watch PR #274 CI after pushed review-fix commit",
            status: "success",
            createdAt: 2000,
            updatedAt: 2500,
            completedAt: 2600,
            preferredModel: "gpt-5.5",
            monitorUsage: {
              fastMode: true,
              model: "gpt-5.5",
              serviceTier: "priority",
              summary:
                "1,500 uncached in · 500 cached · 300 out (120 reasoning) · $0.024 list price",
              tokenUsage: {
                inputTokens: 2000,
                cachedInputTokens: 500,
                uncachedInputTokens: 1500,
                outputTokens: 300,
                reasoningOutputTokens: 120,
                totalTokens: 2420,
              },
              cost: {
                model: "gpt-5.5",
                totalUsd: 0.02375,
              },
            },
          },
        ],
      },
    });

    expect(
      screen.getByText(
        "Monitor usage: 1,500 uncached in · 500 cached · 300 out (120 reasoning) · 1.3 Codex Credits",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.024 list price/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const modal = within(screen.getByRole("dialog"));
    expect(modal.getByText("Cost")).toBeInTheDocument();
    expect(modal.getByText("1.3 Codex Credits")).toBeInTheDocument();
    expect(
      modal.getByText(
        "1,500 uncached in · 500 cached · 300 out (120 reasoning) · 1.3 Codex Credits",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.024 list price/)).not.toBeInTheDocument();
  });

  it("does not offer the parent transcript for an inline review", () => {
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      openSubAgentTranscriptWindow,
    };
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "review:turn-review-1",
            task: "Review changes against main",
            status: "running",
            createdAt: 2000,
            updatedAt: 2500,
            monitorThreadId: "thread-1",
            monitorTurnId: "turn-review-1",
            monitorUsage: {
              summary: "800 uncached in · 200 cached · 50 out",
              tokenUsage: {
                inputTokens: 1000,
                cachedInputTokens: 200,
                uncachedInputTokens: 800,
                outputTokens: 50,
                totalTokens: 1050,
              },
            },
          },
        ],
      },
    });

    expect(
      screen.getByText("Review usage: 800 uncached in · 200 cached · 50 out"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));

    expect(
      within(screen.getByRole("dialog")).queryByRole("button", {
        name: "Open transcript",
      }),
    ).not.toBeInTheDocument();
  });

  it("does not offer a transcript for an ephemeral managed review child", () => {
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      openSubAgentTranscriptWindow,
    };
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "review:turn-review-1",
            task: "Review changes against main",
            status: "success",
            createdAt: 2000,
            completedAt: 3000,
            updatedAt: 3000,
            monitorThreadId: "thread-review",
            monitorTurnId: "turn-review-1",
          },
        ],
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(
      within(screen.getByRole("dialog")).queryByRole("button", {
        name: "Open transcript",
      }),
    ).not.toBeInTheDocument();
  });

  it("labels Codex native sub-agent usage separately from monitor usage", () => {
    const now = Date.now();
    const openSubAgentTranscriptWindow = vi.fn(async () => ({ opened: true }));
    (window as Window & { pwragent?: unknown }).pwragent = {
      openSubAgentTranscriptWindow,
    };
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "codex-native:019ed7df-5876-7882-9b75-7fd647372da7",
            task: "Check PR status",
            status: "success",
            createdAt: now - 2000,
            completedAt: now - 1000,
            updatedAt: now - 1000,
            agentName: "Peirce",
            lastMessage: "PR #783 is open and all required checks are passing.",
            monitorThreadId: "019ed7df-5876-7882-9b75-7fd647372da7",
            monitorUsage: {
              summary: "800 uncached in · 200 cached · 50 out",
              tokenUsage: {
                inputTokens: 1000,
                cachedInputTokens: 200,
                uncachedInputTokens: 800,
                outputTokens: 50,
                totalTokens: 1050,
              },
            },
          },
        ],
      },
    });

    expect(
      screen.getByText("Codex usage: 800 uncached in · 200 cached · 50 out"),
    ).toBeInTheDocument();
    expect(screen.getByText("Peirce")).toBeInTheDocument();
    expect(screen.getByText("Spawned by Codex.")).toBeInTheDocument();
    expect(
      screen.getByText("PR #783 is open and all required checks are passing."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Monitor usage: 800 uncached in · 200 cached · 50 out"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const modal = within(screen.getByRole("dialog"));
    expect(modal.getByText("Source")).toBeInTheDocument();
    expect(modal.getByText("Codex")).toBeInTheDocument();
    expect(modal.getByRole("button", { name: "Close" })).toBeInTheDocument();

    fireEvent.click(modal.getByRole("button", { name: "Open transcript" }));

    expect(openSubAgentTranscriptWindow).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "019ed7df-5876-7882-9b75-7fd647372da7",
      title: "Peirce",
    });
  });

  it("labels system title helper usage separately from monitor usage", () => {
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "system:title-helper:codex:thread-title-helper-parent",
            task: "Name this thread",
            status: "success",
            createdAt: 2000,
            completedAt: 3000,
            updatedAt: 2500,
            agentName: "PwrAgent",
            lastMessage: "Generated title: Readable thread title",
            monitorThreadId: "title-helper-thread",
            monitorTurnId: "title-helper-turn",
            preferredModel: "gpt-5.4-mini",
            preferredReasoningEffort: "low",
            monitorUsage: {
              summary: "80 uncached in · 20 cached · 10 out",
              tokenUsage: {
                inputTokens: 100,
                cachedInputTokens: 20,
                uncachedInputTokens: 80,
                outputTokens: 10,
                totalTokens: 110,
              },
            },
          },
        ],
      },
    });

    expect(
      screen.getByText("System usage: 80 uncached in · 20 cached · 10 out"),
    ).toBeInTheDocument();
    expect(screen.getByText("PwrAgent")).toBeInTheDocument();
    expect(screen.getByText("gpt-5.4-mini · low")).toBeInTheDocument();
    expect(screen.getByText("Spawned by PwrAgent system helper.")).toBeInTheDocument();
    expect(screen.getByText("Generated title: Readable thread title")).toBeInTheDocument();
    expect(
      screen.queryByText("Monitor usage: 80 uncached in · 20 cached · 10 out"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const modal = within(screen.getByRole("dialog"));
    expect(modal.getByText("Source")).toBeInTheDocument();
    expect(modal.getByText("PwrAgent system helper")).toBeInTheDocument();
  });

  it("does not duplicate the Codex native source line while running", () => {
    renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "codex-native:019ed7df-5876-7882-9b75-7fd647372da7",
            task: "Check PR status",
            status: "running",
            createdAt: 2000,
            updatedAt: 2500,
            monitorThreadId: "019ed7df-5876-7882-9b75-7fd647372da7",
            lastMessage: "Spawned by Codex.",
          },
        ],
      },
    });

    expect(screen.getAllByText("Spawned by Codex.")).toHaveLength(1);
  });

  it("moves focus between tabs with Arrow keys (roving tablist)", () => {
    renderPanel({ pinned: true });
    // The rendered order is the accessibility oracle, including optional tabs.
    const tabs = spineTabs();
    for (const [index, tab] of tabs.entries()) {
      // Focus shows the tab's tooltip, a state update.
      act(() => tab.focus());
      fireEvent.keyDown(tab, { key: "ArrowDown" });
      expect(document.activeElement).toBe(tabs[(index + 1) % tabs.length]);
      fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
      expect(document.activeElement).toBe(tab);
    }
    fireEvent.keyDown(tabs[0]!, { key: "End" });
    expect(document.activeElement).toBe(tabs.at(-1));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it("explains every rail tab in the rail's tooltip", () => {
    renderPanel({ pinned: true });
    const tabs = spineTabs();
    expect(tabs.length).toBeGreaterThan(3);
    for (const tab of tabs) {
      const name = tab.getAttribute("aria-label")!;
      // A native `title` would draw a second, unclamped tooltip.
      expect(tab).not.toHaveAttribute("title");
      expect(tab).toHaveAccessibleDescription(/\S/);
      fireEvent.focus(tab);
      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]!.textContent).toMatch(
        new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} — \\S`),
      );
      fireEvent.blur(tab);
    }
  });

  it("replaces a tab's tooltip with a panel control's instead of showing both", () => {
    renderPanel({
      activeTab: "projects",
      pinned: true,
      thread: {
        ...baseThread,
        linkedDirectories: [
          { id: "local-dir", kind: "local", label: "PwrAgent", path: "/Users/fixture-user/github/PwrAgent" },
        ],
      },
    });
    // The pointer stays on a tab after clicking it, so its tooltip is still
    // up when focus moves into the panel.
    fireEvent.focus(screen.getByRole("tab", { name: "Details" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Details — ");
    fireEvent.focus(screen.getByLabelText("Path for PwrAgent"));
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("/Users/fixture-user/github/PwrAgent");
  });

  it("draws every rail tab with its own glyph, none shared with the lens switch or machines", () => {
    renderPanel({ pinned: true });
    const glyph = (svg: Element | null): string => svg?.innerHTML ?? "";
    const tabGlyphs = spineTabs().map((tab) => glyph(tab.querySelector("svg")));
    expect(new Set(tabGlyphs).size).toBe(tabGlyphs.length);
    // Glyphs that already mean something else: the Updated, Created, Drafts,
    // and Directories lenses, and a machine.
    const { container } = render(
      <>
        <HistoryIcon />
        <CalendarPlusIcon />
        <DraftIcon />
        <FolderIcon />
        <ServerIcon />
      </>,
    );
    for (const svg of Array.from(container.querySelectorAll("svg"))) {
      expect(tabGlyphs).not.toContain(glyph(svg));
    }
  });

  it("shows the Pricing tab by default", () => {
    renderPanel({
      activeTab: "pricing",
      pinned: true,
    });

    expect(screen.getByRole("tab", { name: "Pricing" })).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 3, name: "Pricing" }),
    ).toBeInTheDocument();
  });

  it("hides the Pricing tab while the experimental flag is off", () => {
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      threadPricingSummaryEnabled: false,
    });

    expect(screen.queryByRole("tab", { name: "Pricing" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 3, name: "Pricing" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Details" })).toBeInTheDocument();
  });

  it("falls back to Details for a saved Tool calls tab", () => {
    const savedTab: unknown = "tool-calls";
    expect(isContextTabId(savedTab)).toBe(false);
    renderPanel({
      activeTab: isContextTabId(savedTab) ? savedTab : DEFAULT_CONTEXT_TAB,
      pinned: true,
    });

    expect(screen.getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tab", { name: "Tool calls" })).not.toBeInTheDocument();
  });

  it.each([false, true])("opens the incident explorer from Details with pricing enabled=%s", (pricingEnabled) => {
    const onOpenToolOutputIncidentExplorer = vi.fn();
    renderPanel({
      activeTab: "info",
      onOpenToolOutputIncidentExplorer,
      pinned: true,
      threadPricingSummaryEnabled: pricingEnabled,
    });

    fireEvent.click(screen.getByRole("button", { name: "Execution context" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Tool Output Incidents" }));
    expect(onOpenToolOutputIncidentExplorer).toHaveBeenCalledExactlyOnceWith();
  });

  it("keeps a failed turn's price and shows its usage-limit error on the pricing card", () => {
    const line = buildMonitorLine({
      scope: "turn", source: "live", sourceItemId: undefined,
      turnId: "failed-turn", usageLineId: "failed-turn-usage",
      model: "gpt-6-astra", totalCostMicros: 3_200_000,
      pricingBasis: "request-components",
    });
    renderPanel({
      activeTab: "pricing", pinned: true, threadPricingSummaryEnabled: true,
      thread: {
        ...baseThread,
        turnFailureLog: [{
          id: "failure-1", turnId: "failed-turn",
          error: "Usage limit reached. Try again later.", occurredAt: 1_800_000_001_000,
        }],
      },
      pricing: { lines: [line], summaries: [] },
    });
    const card = screen.getByText("$3.20 list price this turn").closest(".pricing-usage-row")!;
    expect(within(card as HTMLElement).getByText("Failed")).toBeInTheDocument();
    expect(within(card as HTMLElement).getByText("Usage limit reached. Try again later.")).toBeInTheDocument();
    expect(within(card as HTMLElement).queryByText(/Unpriced/)).not.toBeInTheDocument();
  });

  it("renders cached pricing totals and per-turn model settings", () => {
    const summary: ThreadPricingSummary = {
      backend: "codex",
      threadId: "thread-1",
      currency: "USD",
      inputTokens: 2_000,
      uncachedInputTokens: 1_500,
      cachedInputTokens: 500,
      outputTokens: 300,
      reasoningOutputTokens: 120,
      totalTokens: 2_420,
      totalCostMicros: 9_500,
      usageLineCount: 1,
      pricedUsageLineCount: 1,
      unpricedUsageLineCount: 0,
      provider: "openai",
      updatedAt: 1_800_000_000_000,
    };
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "codex:thread-1:turn-1:turn:item-1",
      threadId: "thread-1",
      turnId: "turn-1",
      scope: "turn",
      source: "hydration",
      sourceItemId: "item-1",
      status: "finalized",
      model: "gpt-5.5",
      reasoningEffort: "high",
      fastMode: true,
      serviceTier: "priority",
      settingsSource: "turn-context",
      settingsConfidence: "exact",
      inputTokens: 2_000,
      uncachedInputTokens: 1_500,
      cachedInputTokens: 500,
      outputTokens: 300,
      reasoningOutputTokens: 120,
      totalTokens: 2_420,
      priceStatus: "priced",
      currency: "USD",
      cumulativeTotalCostMicros: 42_000,
      uncachedInputCostMicros: 7_500,
      cachedInputCostMicros: 500,
      outputCostMicros: 1_500,
      totalCostMicros: 9_500,
      provider: "openai",
      pricingCatalogId: "openai-api",
      pricingCatalogVersion: "2026-06-16",
      pricingRateId: "openai-api:2026-06-16:gpt-5.5:priority",
      createdAt: 1_800_000_000_000,
      completedAt: 1_800_000_001_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [summary],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByRole("heading", { level: 3, name: "Pricing" })).toBeInTheDocument();
    expect(screen.getByText("Pricing summary")).toBeInTheDocument();
    expect(screen.getByText("1 row")).toBeInTheDocument();
    expect(screen.getByText("Spend by model")).toBeInTheDocument();
    const summaryCard = screen.getByText("Pricing summary").closest(
      ".pricing-summary-card",
    ) as HTMLElement;
    expect(
      summaryCard.querySelector(".rail-summary-card__primary"),
    ).toHaveTextContent("$0.010");
    expect(screen.getByText("OpenAI")).toBeInTheDocument();
    /* One model, so its row opens on the token volume the section replaced —
       there is nothing for it to hide behind a click. */
    const onlyModel = spendRow("gpt-5.5");
    expect(within(onlyModel).getByText("OpenAI · 1 row")).toBeInTheDocument();
    expect(onlyModel).toHaveTextContent("Uncached input1.5k");
    expect(onlyModel).toHaveTextContent("Cached input500");
    expect(onlyModel).toHaveTextContent("Output300");
    expect(onlyModel).toHaveTextContent("Reasoning120");
    /* Open by default is a default, not a fixture: an operator who does not
       want the volume can still close it. */
    fireEvent.click(within(onlyModel).getByRole("button"));
    expect(spendRow("gpt-5.5")).not.toHaveTextContent("Uncached input");
    expect(screen.getByText("gpt-5.5 · high · Fast")).toBeInTheDocument();
    expect(screen.queryByText("Turn usage")).not.toBeInTheDocument();
    expect(
      screen.queryByText("gpt-5.5 · high · Fast · priority"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("1,500 uncached in · 500 cached · 300 out (120 reasoning)"),
    ).toBeInTheDocument();
    expect(screen.getByText("$0.010 list price this turn")).toBeInTheDocument();
    expect(screen.getByText("Running total: $0.010 list price")).toBeInTheDocument();
  });

  it("gives each model its own token volume instead of only the parent's", () => {
    const parentLine: ThreadUsageLineRecord = {
      backend: "codex",
      cachedInputCostMicros: 45_000,
      cachedInputTokens: 90_000,
      createdAt: 1_800_000_000_000,
      currency: "USD",
      inputTokens: 100_000,
      model: "gpt-5.6-sol",
      outputCostMicros: 30_000,
      outputTokens: 1_000,
      priceStatus: "priced",
      provider: "openai",
      reasoningOutputTokens: 250,
      scope: "turn",
      source: "live",
      status: "finalized",
      threadId: "thread-1",
      totalCostMicros: 125_000,
      totalTokens: 101_000,
      turnId: "turn-1",
      uncachedInputCostMicros: 50_000,
      uncachedInputTokens: 10_000,
      usageLineId: "turn-line-1",
    };
    const gateLine = buildMonitorLine({
      inputTokens: 5_000,
      model: "gpt-5.6-luna",
      outputTokens: 400,
      reasoningOutputTokens: 50,
      sourceItemId: "system:token-miser:gate-1",
      totalCostMicros: 2_000,
      totalTokens: 5_400,
      uncachedInputTokens: 5_000,
      usageLineId: "gate-line-1",
    });
    const namingLine = buildMonitorLine({
      inputTokens: 2_000,
      model: "gpt-5.6-luna",
      outputTokens: 20,
      sourceItemId: "system:title-helper:codex:thread-1",
      totalCostMicros: 1_000,
      totalTokens: 2_020,
      uncachedInputTokens: 2_000,
      usageLineId: "naming-line-1",
    });

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [gateLine, namingLine, parentLine],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    /* The rail used to show one token volume, filtered to the parent's own
       turns, so a helper that spent 7k tokens appeared here as dollars and
       nothing else. Each model now answers for its own rows — and still only
       its own: a single merged figure was the bug, not the fix. */
    const summaryCard = screen.getByText("Pricing summary").closest(
      ".pricing-summary-card",
    );
    expect(summaryCard).not.toBeNull();
    const summary = within(summaryCard as HTMLElement);
    expect(summary.getByText("3 rows")).toBeInTheDocument();
    expect(
      summaryCard?.querySelector(".rail-summary-card__primary"),
    ).toHaveTextContent("$0.13");

    const parent = expandSpendRow("gpt-5.6-sol");
    expect(parent).toHaveTextContent("This thread's model");
    expect(parent).toHaveTextContent("Uncached input10k");
    expect(parent).toHaveTextContent("Cached input90k");
    expect(parent).toHaveTextContent("Output1k");
    expect(parent).toHaveTextContent("Reasoning250");

    const helper = expandSpendRow("gpt-5.6-luna");
    // One provider, so no group heading restates the headline and the rows
    // name the provider themselves.
    expect(within(helper).getByText("OpenAI · 2 rows")).toBeInTheDocument();
    // A Token Miser gate and the thread namer are PwrAgent's own helpers, not
    // reviewers the operator dispatched, so they are counted apart.
    expect(helper).toHaveTextContent("2 system helpers");
    expect(helper).toHaveTextContent("Uncached input7k");
    expect(helper).toHaveTextContent("Output420");
    expect(helper).not.toHaveTextContent("90k");
  });

  it("holds the lone row open when a second model starts billing", () => {
    /* The default was derived from the live bucket count, so the row an
       operator was reading closed itself the moment a reviewer — or the thread
       namer — billed a second model. It is decided once and then held. */
    const turnLine = buildMonitorLine({
      model: "gpt-5.6-sol",
      scope: "turn",
      source: "live",
      sourceItemId: "item-1",
      uncachedInputTokens: 10_000,
      usageLineId: "turn-line-1",
    });
    const reviewerLine = buildMonitorLine({
      model: "gpt-5.6-luna",
      parentThreadId: "thread-1",
      sourceItemId: "review:luna",
      uncachedInputTokens: 7_000,
      usageLineId: "review-line-1",
    });
    const panelProps = (lines: ThreadUsageLineRecord[]) => (
      <ThreadContextPanel
        activeTab="pricing"
        backends={[baseBackend]}
        pinned
        thread={baseThread}
        onActiveTabChange={vi.fn()}
        pricing={{ lines, summaries: [] }}
        threadPricingSummaryEnabled
      />
    );
    const { rerender } = render(panelProps([turnLine]));
    expect(spendRow("gpt-5.6-sol")).toHaveTextContent("Uncached input10k");

    rerender(panelProps([turnLine, reviewerLine]));

    expect(spendRow("gpt-5.6-sol")).toHaveTextContent("Uncached input10k");
    expect(spendRow("gpt-5.6-luna")).not.toHaveTextContent("Uncached input");
  });

  it("says a model is unpriced instead of pricing it at zero", () => {
    /* An all-unpriced bucket rendered "$0.000", which is what a model that
       genuinely cost nothing renders. The turn cards below already make the
       distinction. */
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [
          buildMonitorLine({
            model: "gpt-6-preview",
            priceStatus: "unpriced",
            priceUnavailableReason: "missing-rate",
            scope: "turn",
            source: "live",
            totalCostMicros: 0,
            uncachedInputTokens: 4_000_000,
            usageLineId: "unpriced-line",
          }),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const row = spendRow("gpt-6-preview");
    expect(within(row).getByText("Unpriced")).toBeInTheDocument();
    expect(row).not.toHaveTextContent("$0.000");
  });

  it("prints no dollars in the spend split when USD is turned off", () => {
    /* The headline honors the display options; the rows used to print dollars
       through them, so one card said "No estimate units selected" and
       contradicted itself two lines below. */
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [
          buildMonitorLine({
            model: "gpt-5.6-sol",
            scope: "turn",
            source: "live",
            totalCostMicros: 800_000,
            usageLineId: "turn-line-1",
          }),
        ],
        summaries: [],
      },
      pricingDisplayOptions: { codexCredits: false, usd: false },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("No estimate units selected")).toBeInTheDocument();
    expect(document.querySelector(".pricing-spend-list")).not.toHaveTextContent(
      "$0.80",
    );
  });

  it("summarizes Token Miser above the turn rows on the Pricing tab", () => {
    const onOpenToolOutputIncidentExplorer = vi.fn();
    const gateSubAgents: ThreadSubAgentSummary[] = [
      {
        monitorId: "system:token-miser:gate-1",
        task: "Gate Bash output",
        status: "success",
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_500,
        tokenMiserAccounting: {
          currency: "USD",
          disposition: "summarized",
          decisionSource: "helper",
          originalModel: "gpt-5.6-sol",
          baselineParentTokens: 60_000,
          baselineParentCostMicros: 900_000,
          gateModel: "gpt-5.6-luna",
          gateTotalTokens: 12_000,
          gateCostMicros: 60_000,
          revealedParentTokens: 6_000,
          revealedParentCostMicros: 90_000,
          savingsMicros: 750_000,
        },
      },
      {
        monitorId: "system:token-miser:gate-2",
        task: "Gate search output",
        status: "success",
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_600,
        tokenMiserAccounting: {
          currency: "USD",
          disposition: "passed_through",
          decisionSource: "policy",
          originalModel: "gpt-5.6-sol",
          baselineParentTokens: 20_000,
          baselineParentCostMicros: 300_000,
          gateModel: "gpt-5.6-luna",
          gateTotalTokens: 8_000,
          gateCostMicros: 40_000,
          revealedParentTokens: 20_000,
          revealedParentCostMicros: 300_000,
          savingsMicros: -40_000,
        },
      },
    ];
    const parentLine: ThreadUsageLineRecord = {
      backend: "codex",
      cachedInputCostMicros: 0,
      cachedInputTokens: 0,
      createdAt: 1_800_000_000_000,
      currency: "USD",
      inputTokens: 100_000,
      model: "gpt-5.6-sol",
      outputCostMicros: 30_000,
      outputTokens: 1_000,
      priceStatus: "priced",
      provider: "openai",
      reasoningOutputTokens: 250,
      scope: "turn",
      source: "live",
      status: "finalized",
      threadId: "thread-1",
      totalCostMicros: 1_290_000,
      totalTokens: 101_000,
      turnId: "turn-1",
      uncachedInputCostMicros: 1_260_000,
      uncachedInputTokens: 100_000,
      usageLineId: "turn-line-1",
    };

    const { container } = renderPanel({
      activeTab: "pricing",
      onOpenToolOutputIncidentExplorer,
      pinned: true,
      pricing: {
        lines: [
          buildMonitorLine({
            model: "gpt-5.6-luna",
            sourceItemId: "system:token-miser:gate-1",
            totalCostMicros: 60_000,
            usageLineId: "gate-line-1",
          }),
          buildMonitorLine({
            model: "gpt-5.6-luna",
            sourceItemId: "system:token-miser:gate-2",
            totalCostMicros: 40_000,
            usageLineId: "gate-line-2",
          }),
          parentLine,
        ],
        // With no historical gap, the provider summary is also the headline
        // estimate used by both the rail and the savings window.
        summaries: [
          {
            backend: "codex",
            cachedInputTokens: 0,
            currency: "USD",
            inputTokens: 100_000,
            outputTokens: 1_000,
            pricedUsageLineCount: 3,
            provider: "openai",
            reasoningOutputTokens: 250,
            threadId: "thread-1",
            totalCostMicros: 1_390_000,
            totalTokens: 101_000,
            uncachedInputTokens: 100_000,
            unpricedUsageLineCount: 0,
            updatedAt: 1_800_000_000_600,
            usageLineCount: 3,
          },
        ],
      },
      thread: { ...baseThread, subAgents: gateSubAgents },
      threadPricingSummaryEnabled: true,
    });

    const card = container.querySelector(".token-miser-summary-card");
    expect(card).not.toBeNull();
    const miser = within(card as HTMLElement);
    expect(miser.getByText("$0.71 saved")).toBeInTheDocument();
    expect(miser.getByText("33.8% less")).toBeInTheDocument();
    expect(
      miser.getByText("Estimated same-trajectory savings · $2.10 unfiltered"),
    ).toBeInTheDocument();
    expect(miser.getByText("2 decisions")).toBeInTheDocument();
    expect(cardRowValue(miser, "1 · Without the gate")).toBe("$1.20");
    expect(cardRowValue(miser, "2 · Gate compute")).toBe("$0.10");
    expect(cardRowValue(miser, "3 · Revealed to parent")).toBe("$0.39");
    expect(cardRowValue(miser, "Summarized")).toBe("1");
    expect(cardRowValue(miser, "Passed through")).toBe("1");
    expect(cardRowValue(miser, "Output evaluations")).toBe("1");
    expect(cardRowValue(miser, "Parent context avoided")).toBe("54k");

    fireEvent.click(
      miser.getByRole("button", { name: "Token Miser Savings" }),
    );
    expect(onOpenToolOutputIncidentExplorer).toHaveBeenCalledWith("savings");
  });

  it("counts a policy pass-through that never billed a helper turn", () => {
    /* A decision deterministic policy passed through records accounting and a
       sub-agent and no usage line at all. Enumerated from the gate rows, an
       all-policy thread looked like a thread with no gate. */
    const gateSubAgents: ThreadSubAgentSummary[] = [
      {
        monitorId: "system:token-miser:gate-1",
        task: "Gate Bash output",
        status: "success",
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_500,
        tokenMiserAccounting: {
          currency: "USD",
          disposition: "passed_through",
          decisionSource: "policy",
          originalModel: "gpt-5.6-sol",
          baselineParentTokens: 20_000,
          baselineParentCostMicros: 300_000,
          gateModel: "gpt-5.6-luna",
          gateTotalTokens: 0,
          gateCostMicros: 0,
          revealedParentTokens: 20_000,
          revealedParentCostMicros: 300_000,
          savingsMicros: 0,
        },
      },
    ];

    const { container } = renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: { lines: [], summaries: [] },
      thread: { ...baseThread, subAgents: gateSubAgents },
      threadPricingSummaryEnabled: true,
    });

    const card = container.querySelector(".token-miser-summary-card");
    expect(card).not.toBeNull();
    const miser = within(card as HTMLElement);
    expect(miser.getByText("1 decision")).toBeInTheDocument();
    expect(cardRowValue(miser, "Passed through")).toBe("1");
    expect(cardRowValue(miser, "Output evaluations")).toBe("0");
  });

  it.each([false, true])("pages visible pricing cards even with hidden orphan gates (%s)", (includeHiddenGates) => {
    const lines = Array.from({ length: 45 }, (_, index) =>
      buildMonitorLine({
        createdAt: 1_800_000_000_000 + index,
        sourceItemId: `monitor-${index}`,
        usageLineId: `line-${index}`,
      }),
    );

    if (includeHiddenGates) {
      lines.push(...Array.from({ length: 30 }, (_, index) => buildMonitorLine({
        createdAt: 1_800_000_100_000 + index,
        sourceItemId: `system:token-miser:orphan-${index}`,
        usageLineId: `orphan-${index}`,
      })));
    }

    const { container } = renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines,
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(container.querySelectorAll(".pricing-usage-row")).toHaveLength(20);
    expect(screen.getByText("Showing latest 20 of 45 usage rows.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show 20 older usage rows" }));

    expect(container.querySelectorAll(".pricing-usage-row")).toHaveLength(40);
    expect(screen.getByText("Showing latest 40 of 45 usage rows.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show 5 older usage rows" }));

    expect(container.querySelectorAll(".pricing-usage-row")).toHaveLength(45);
    expect(
      screen.queryByRole("button", { name: /older usage rows/i }),
    ).not.toBeInTheDocument();
  });

  it("renders Codex Credits as an optional pricing display unit", () => {
    const summary: ThreadPricingSummary = {
      backend: "codex",
      threadId: "thread-1",
      currency: "USD",
      inputTokens: 2_000,
      uncachedInputTokens: 1_500,
      cachedInputTokens: 500,
      outputTokens: 300,
      reasoningOutputTokens: 120,
      totalTokens: 2_420,
      totalCostMicros: 9_500,
      usageLineCount: 1,
      pricedUsageLineCount: 1,
      unpricedUsageLineCount: 0,
      provider: "openai",
      updatedAt: 1_800_000_000_000,
    };
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-1",
      threadId: "thread-1",
      turnId: "turn-1",
      scope: "turn",
      source: "hydration",
      status: "finalized",
      model: "gpt-5.5",
      reasoningEffort: "high",
      fastMode: true,
      serviceTier: "priority",
      inputTokens: 2_000,
      uncachedInputTokens: 1_500,
      cachedInputTokens: 500,
      outputTokens: 300,
      reasoningOutputTokens: 120,
      totalTokens: 2_420,
      priceStatus: "priced",
      currency: "USD",
      cumulativeTotalCostMicros: 42_000,
      uncachedInputCostMicros: 7_500,
      cachedInputCostMicros: 500,
      outputCostMicros: 1_500,
      totalCostMicros: 9_500,
      provider: "openai",
      createdAt: 1_800_000_000_000,
      completedAt: 1_800_000_001_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [summary],
      },
      pricingDisplayOptions: {
        codexCredits: true,
        usd: true,
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("$0.010 · 1.3 Codex Credits")).toBeInTheDocument();
    expect(screen.queryByText("$0.042 · 1.3 Codex Credits")).not.toBeInTheDocument();
    expect(
      screen.getByText("$0.010 list price this turn · 1.3 Codex Credits this turn"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Running total: $0.042 list price · 1.3 Codex Credits"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("Running total: $0.010 list price · 1.3 Codex Credits"),
    ).toBeInTheDocument();
  });

  it("uses cumulative token gaps but ignores cumulative aggregate cost fields", () => {
    const summary: ThreadPricingSummary = {
      backend: "codex",
      threadId: "thread-1",
      currency: "USD",
      inputTokens: 722_086,
      uncachedInputTokens: 96_934,
      cachedInputTokens: 625_152,
      outputTokens: 3_601,
      reasoningOutputTokens: 255,
      totalTokens: 725_942,
      totalCostMicros: 749_421,
      usageLineCount: 3,
      pricedUsageLineCount: 3,
      unpricedUsageLineCount: 0,
      provider: "openai",
      updatedAt: 1_800_000_060_000,
    };
    const latestLine: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-latest",
      threadId: "thread-1",
      turnId: "turn-latest",
      scope: "turn",
      source: "hydration",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 493_365,
      uncachedInputTokens: 76_981,
      cachedInputTokens: 416_384,
      outputTokens: 2_124,
      reasoningOutputTokens: 154,
      totalTokens: 495_643,
      priceStatus: "priced",
      currency: "USD",
      cumulativeCachedInputTokens: 70_463_104,
      cumulativeInputTokens: 73_251_863,
      cumulativeOutputTokens: 221_675,
      cumulativeReasoningOutputTokens: 37_030,
      cumulativeTotalCostMicros: 21_440_000,
      cumulativeTotalTokens: 73_510_568,
      cumulativeUncachedInputTokens: 2_788_759,
      uncachedInputCostMicros: 620_000,
      cachedInputCostMicros: 5_000,
      outputCostMicros: 45_000,
      totalCostMicros: 670_000,
      provider: "openai",
      createdAt: 1_800_000_060_000,
    };
    const monitorLine: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "monitor-line",
      threadId: "monitor-thread",
      parentThreadId: "thread-1",
      turnId: "monitor-turn",
      scope: "monitor",
      source: "monitor",
      status: "finalized",
      model: "gpt-5.4-mini",
      inputTokens: 162_816,
      uncachedInputTokens: 18_944,
      cachedInputTokens: 143_872,
      outputTokens: 1_150,
      reasoningOutputTokens: 55,
      totalTokens: 164_021,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 10_000,
      cachedInputCostMicros: 8_000,
      outputCostMicros: 12_421,
      totalCostMicros: 30_421,
      provider: "openai",
      createdAt: 1_800_000_030_000,
    };
    const previousLine: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-previous",
      threadId: "thread-1",
      turnId: "turn-previous",
      scope: "turn",
      source: "hydration",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 65_905,
      uncachedInputTokens: 1_009,
      cachedInputTokens: 64_896,
      outputTokens: 327,
      reasoningOutputTokens: 46,
      totalTokens: 66_278,
      priceStatus: "priced",
      currency: "USD",
      cumulativeTotalCostMicros: 20_770_000,
      uncachedInputCostMicros: 30_000,
      cachedInputCostMicros: 1_000,
      outputCostMicros: 18_000,
      totalCostMicros: 49_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [latestLine, monitorLine, previousLine],
        summaries: [summary],
      },
      pricingDisplayOptions: {
        codexCredits: true,
        usd: true,
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("$56.98 · 1,424 Codex Credits estimated")).toBeInTheDocument();
    expect(screen.queryByText("$21.44 · 1,423 Codex Credits")).not.toBeInTheDocument();
    /* The estimated gap line is the thread model's, so the cumulative tokens
       land in its spend row rather than in the monitor's. */
    const parent = expandSpendRow("gpt-5.5");
    expect(parent).toHaveTextContent("Uncached input2.8M");
    expect(parent).toHaveTextContent("Cached input70.5M");
    expect(parent).toHaveTextContent("Output221.7k");
    expect(parent).toHaveTextContent("Reasoning37k");
    expect(screen.getByText("Historical usage estimate")).toBeInTheDocument();
    expect(
      screen.getByText("$56.23 estimated list price · 1,406 Codex Credits estimated"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Running total: $56.98 list price · 1,424 Codex Credits (includes estimates)",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Running total: $0.080 list price · 2 Codex Credits"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Running tokens: 2,788,759 uncached in · 70,463,104 cached · 221,675 out (37,030 reasoning)",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Running total: $20.77 list price · 1.2 Codex Credits"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Running total: $0.049 list price · 1.2 Codex Credits")).toBeInTheDocument();
  });

  it("shows a Fork point card and does not re-bill inherited fork context", () => {
    // Inherited context copied in at the fork point. Its cost was billed on the
    // parent thread — recorded here as a zero-cost fork-baseline line.
    const forkBaselineLine: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-fork-baseline",
      threadId: "thread-1",
      scope: "fork-baseline",
      source: "backfill",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 18_801_393,
      uncachedInputTokens: 1_172_721,
      cachedInputTokens: 17_628_672,
      outputTokens: 46_199,
      reasoningOutputTokens: 9_979,
      totalTokens: 18_847_592,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 0,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 0,
      provider: "openai",
      createdAt: 1_799_999_999_999,
    };
    const forkTurn1: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-fork-turn-1",
      threadId: "thread-1",
      turnId: "turn-1",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 159_821,
      uncachedInputTokens: 717,
      cachedInputTokens: 159_104,
      outputTokens: 6,
      reasoningOutputTokens: 0,
      totalTokens: 159_827,
      priceStatus: "priced",
      currency: "USD",
      // Cumulative already includes the inherited fork context.
      cumulativeUncachedInputTokens: 1_173_438,
      cumulativeCachedInputTokens: 17_787_776,
      cumulativeInputTokens: 18_961_214,
      cumulativeOutputTokens: 46_205,
      cumulativeReasoningOutputTokens: 9_979,
      cumulativeTotalTokens: 19_007_419,
      uncachedInputCostMicros: 80_000,
      cachedInputCostMicros: 4_000,
      outputCostMicros: 6_000,
      totalCostMicros: 90_000,
      provider: "openai",
      createdAt: 1_800_000_030_000,
    };
    const forkTurn2: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-fork-turn-2",
      threadId: "thread-1",
      turnId: "turn-2",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 159_802,
      uncachedInputTokens: 154_810,
      cachedInputTokens: 4_992,
      outputTokens: 7,
      reasoningOutputTokens: 0,
      totalTokens: 159_809,
      priceStatus: "priced",
      currency: "USD",
      cumulativeUncachedInputTokens: 1_328_248,
      cumulativeCachedInputTokens: 17_792_768,
      cumulativeInputTokens: 19_121_016,
      cumulativeOutputTokens: 46_212,
      cumulativeReasoningOutputTokens: 9_979,
      cumulativeTotalTokens: 19_167_228,
      uncachedInputCostMicros: 770_000,
      cachedInputCostMicros: 2_000,
      outputCostMicros: 8_000,
      totalCostMicros: 780_000,
      provider: "openai",
      createdAt: 1_800_000_060_000,
    };
    // Persisted summary rolls the inherited tokens into INPUT (context size) but
    // its $0 cost keeps the running total to the two real turns only.
    const summary: ThreadPricingSummary = {
      backend: "codex",
      threadId: "thread-1",
      currency: "USD",
      inputTokens: 19_121_016,
      uncachedInputTokens: 1_328_248,
      cachedInputTokens: 17_792_768,
      outputTokens: 46_212,
      reasoningOutputTokens: 9_979,
      totalTokens: 19_167_228,
      totalCostMicros: 870_000,
      usageLineCount: 3,
      pricedUsageLineCount: 3,
      unpricedUsageLineCount: 0,
      provider: "openai",
      updatedAt: 1_800_000_060_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [forkBaselineLine, forkTurn1, forkTurn2],
        summaries: [summary],
      },
      pricingDisplayOptions: {
        codexCredits: false,
        usd: true,
      },
      threadPricingSummaryEnabled: true,
    });

    // The inherited context renders as a "Fork point" card, not a priced
    // "Historical usage estimate".
    expect(screen.getByText("Fork point")).toBeInTheDocument();
    expect(
      screen.queryByText("Historical usage estimate"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "Inherited from parent thread — billed there, not re-charged here",
      ),
    ).toBeInTheDocument();
    // The inherited token counts are still shown (attributed, not re-charged).
    expect(
      screen.getByText(
        "1,172,721 uncached in · 17,628,672 cached · 46,199 out (9,979 reasoning)",
      ),
    ).toBeInTheDocument();
    // The summary reflects the full context, including inherited tokens.
    expect(document.body).toHaveTextContent("Uncached input1.3M");
    expect(document.body).toHaveTextContent("Cached input17.8M");
    // No fabricated cost for the inherited history anywhere in the panel.
    expect(screen.queryByText(/estimated list price/)).not.toBeInTheDocument();
    expect(screen.queryByText(/includes estimates/)).not.toBeInTheDocument();
  });

  it("inserts estimated historical gap rows from unexplained cumulative token jumps", () => {
    const firstObservedLine: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-first-observed",
      threadId: "thread-1",
      turnId: "turn-first-observed",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.5",
      serviceTier: "priority",
      fastMode: true,
      inputTokens: 150,
      uncachedInputTokens: 100,
      cachedInputTokens: 50,
      outputTokens: 10,
      reasoningOutputTokens: 0,
      totalTokens: 160,
      priceStatus: "priced",
      currency: "USD",
      cumulativeInputTokens: 3_150,
      cumulativeCachedInputTokens: 2_050,
      cumulativeUncachedInputTokens: 1_100,
      cumulativeOutputTokens: 110,
      cumulativeReasoningOutputTokens: 20,
      cumulativeTotalTokens: 3_280,
      uncachedInputCostMicros: 10_000,
      cachedInputCostMicros: 1_000,
      outputCostMicros: 4_000,
      totalCostMicros: 15_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };
    const laterObservedLine: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-later-observed",
      threadId: "thread-1",
      turnId: "turn-later-observed",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.5",
      serviceTier: "standard",
      fastMode: false,
      inputTokens: 50,
      uncachedInputTokens: 20,
      cachedInputTokens: 30,
      outputTokens: 5,
      reasoningOutputTokens: 0,
      totalTokens: 55,
      priceStatus: "priced",
      currency: "USD",
      cumulativeInputTokens: 4_700,
      cumulativeCachedInputTokens: 3_080,
      cumulativeUncachedInputTokens: 1_620,
      cumulativeOutputTokens: 165,
      cumulativeReasoningOutputTokens: 20,
      cumulativeTotalTokens: 4_885,
      uncachedInputCostMicros: 1_000,
      cachedInputCostMicros: 100,
      outputCostMicros: 900,
      totalCostMicros: 2_000,
      provider: "openai",
      createdAt: 1_800_000_060_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [laterObservedLine, firstObservedLine],
        summaries: [
          {
            backend: "codex",
            cachedInputTokens: 80,
            currency: "USD",
            inputTokens: 200,
            outputTokens: 15,
            pricedUsageLineCount: 2,
            provider: "openai",
            reasoningOutputTokens: 0,
            threadId: "thread-1",
            totalCostMicros: 17_000,
            totalTokens: 215,
            uncachedInputTokens: 120,
            unpricedUsageLineCount: 0,
            updatedAt: 1_800_000_060_000,
            usageLineCount: 2,
          },
        ],
      },
      pricingDisplayOptions: {
        codexCredits: true,
        usd: true,
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("$0.032 · 0.4 Codex Credits estimated")).toBeInTheDocument();
    expect(document.body).toHaveTextContent("4 rows$0.032");
    expect(document.body).toHaveTextContent("4 priced · 0 unpriced");
    expect(screen.getAllByText("Historical usage estimate")).toHaveLength(2);
    expect(screen.getByText("1,000 uncached in · 2,000 cached · 100 out (20 reasoning)")).toBeInTheDocument();
    expect(screen.getByText("500 uncached in · 1,000 cached · 50 out")).toBeInTheDocument();
    expect(
      screen.getByText("$0.010 estimated list price · 0.2 Codex Credits estimated"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("$0.005 estimated list price · 0.1 Codex Credits estimated"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Running total: $0.032 list price · 0.4 Codex Credits (includes estimates)",
      ),
    ).toBeInTheDocument();
  });

  it("renders observed cold and hot context replay counts on pricing cards", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-context-replays",
      threadId: "thread-1",
      turnId: "turn-context-replays",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.5",
      inputTokens: 550_000,
      uncachedInputTokens: 100_000,
      cachedInputTokens: 450_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 500,
      totalTokens: 552_500,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 500_000,
      cachedInputCostMicros: 225_000,
      outputCostMicros: 75_000,
      totalCostMicros: 800_000,
      observedColdReplayCount: 1,
      observedColdReplayUncachedTokens: 100_000,
      observedHotReplayCount: 5,
      observedHotReplayCachedTokens: 450_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    // Single cold replay → attributed-token form, no avg/bucket.
    expect(
      screen.getByText(
        "Estimated cold context replays: 1 (100,000 uncached · $0.50)",
      ),
    ).toBeInTheDocument();
    // Multiple hot replays → avg + bucket form; avg = tokens / count.
    expect(
      screen.getByText(
        "Estimated hot context replays: 5 (~90,000 cached avg; 450,000 cached bucket · $0.23)",
      ),
    ).toBeInTheDocument();
  });

  it("renders observed replay counts on sub-agent monitor pricing cards", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "monitor-line-context-replays",
      threadId: "monitor-thread-1",
      parentThreadId: "thread-1",
      turnId: "turn-review-1",
      scope: "monitor",
      source: "monitor",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 550_000,
      uncachedInputTokens: 100_000,
      cachedInputTokens: 450_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 500,
      totalTokens: 552_500,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 500_000,
      cachedInputCostMicros: 225_000,
      outputCostMicros: 75_000,
      totalCostMicros: 800_000,
      observedColdReplayCount: 1,
      observedColdReplayUncachedTokens: 100_000,
      observedHotReplayCount: 5,
      observedHotReplayCachedTokens: 450_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    // Sub-agent ("monitor") lines carry the tally observed on the agent's own
    // thread and render the same replay estimates as turn lines.
    expect(screen.getByText("Sub-agent usage")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Estimated cold context replays: 1 (100,000 uncached · $0.50)",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Estimated hot context replays: 5 (~90,000 cached avg; 450,000 cached bucket · $0.23)",
      ),
    ).toBeInTheDocument();
  });

  it("shows observed replay counts on a completed turn (no active turn needed)", () => {
    // Regression guard for the #871 complaint: a finished turn keeps the counts
    // it observed live rather than losing them once it is no longer active.
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-completed-context-replays",
      threadId: "thread-1",
      turnId: "turn-completed-context-replays",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 159_821,
      uncachedInputTokens: 717,
      cachedInputTokens: 159_104,
      outputTokens: 6,
      reasoningOutputTokens: 0,
      totalTokens: 159_827,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 4_000,
      cachedInputCostMicros: 80_000,
      outputCostMicros: 100,
      totalCostMicros: 84_100,
      observedHotReplayCount: 1,
      observedHotReplayCachedTokens: 159_104,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(
      screen.getByText(
        "Estimated hot context replays: 1 (159,104 cached · $0.080)",
      ),
    ).toBeInTheDocument();
    // No cold replays were observed, so no cold line.
    expect(
      screen.queryByText(/Estimated cold context replays/),
    ).not.toBeInTheDocument();
  });

  it("renders no replay estimate for rows without observed replay data", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-unobserved-context-replays",
      threadId: "thread-1",
      turnId: "turn-unobserved-context-replays",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.5",
      inputTokens: 550_000,
      uncachedInputTokens: 100_000,
      cachedInputTokens: 450_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 500,
      totalTokens: 552_500,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 500_000,
      cachedInputCostMicros: 225_000,
      outputCostMicros: 75_000,
      totalCostMicros: 800_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.queryByText(/Estimated cold context replays/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Estimated hot context replays/)).not.toBeInTheDocument();
  });

  it("shows what a turn's compactions cost to re-read", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-compaction",
      threadId: "thread-1",
      turnId: "turn-compaction",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 200_000,
      uncachedInputTokens: 135_236,
      cachedInputTokens: 64_764,
      outputTokens: 1_000,
      reasoningOutputTokens: 0,
      totalTokens: 201_000,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 680_000,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 680_000,
      observedColdReplayCount: 1,
      observedColdReplayUncachedTokens: 135_236,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        compactions: [
          {
            backend: "codex",
            compactionId: "codex:thread-1:item-1",
            observedAt: 1_799_999_000_000,
            threadId: "thread-1",
            turnId: "turn-compaction",
            updatedAt: 1_800_000_000_000,
            coldUsageLineId: "line-compaction",
            coldUncachedTokens: 135_236,
            coldCostMicros: 680_000,
          },
        ],
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(
      screen.getByText("Compacted 1 time · 135,236 re-read uncached · $0.68"),
    ).toBeInTheDocument();
  });

  // A compaction observed mid-turn has no cold replay to claim until the next
  // request is priced. It still has to be visible, or the operator sees the
  // context reset with nothing in the ledger acknowledging it.
  it("shows an unattributed compaction against its turn", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-pending-compaction",
      threadId: "thread-1",
      turnId: "turn-pending",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 1_000,
      uncachedInputTokens: 1_000,
      cachedInputTokens: 0,
      outputTokens: 100,
      reasoningOutputTokens: 0,
      totalTokens: 1_100,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 5_000,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 5_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        compactions: [
          {
            backend: "codex",
            compactionId: "codex:thread-1:item-2",
            observedAt: 1_800_000_500_000,
            threadId: "thread-1",
            turnId: "turn-pending",
            updatedAt: 1_800_000_500_000,
          },
        ],
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(
      screen.getByText("Compacted 1 time · cost not observed yet"),
    ).toBeInTheDocument();
  });

  it("shows no compaction disclosure when the thread never compacted", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-no-compaction",
      threadId: "thread-1",
      turnId: "turn-no-compaction",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 1_000,
      uncachedInputTokens: 1_000,
      cachedInputTokens: 0,
      outputTokens: 100,
      reasoningOutputTokens: 0,
      totalTokens: 1_100,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 5_000,
      cachedInputCostMicros: 0,
      outputCostMicros: 0,
      totalCostMicros: 5_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: { lines: [line], summaries: [] },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.queryByText(/^Compacted /)).not.toBeInTheDocument();
  });

  it("honors pricing display options for observed replay costs", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-replay-display-options",
      threadId: "thread-1",
      turnId: "turn-replay-display-options",
      scope: "turn",
      source: "live",
      status: "finalized",
      model: "gpt-5.5",
      inputTokens: 550_000,
      uncachedInputTokens: 100_000,
      cachedInputTokens: 450_000,
      outputTokens: 2_000,
      reasoningOutputTokens: 500,
      totalTokens: 552_500,
      priceStatus: "priced",
      currency: "USD",
      uncachedInputCostMicros: 500_000,
      cachedInputCostMicros: 225_000,
      outputCostMicros: 75_000,
      totalCostMicros: 800_000,
      observedColdReplayCount: 1,
      observedColdReplayUncachedTokens: 100_000,
      observedHotReplayCount: 5,
      observedHotReplayCachedTokens: 450_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    const { rerender } = renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [],
      },
      pricingDisplayOptions: {
        codexCredits: true,
        usd: false,
      },
      threadPricingSummaryEnabled: true,
    });

    expect(
      screen.getByText(
        "Estimated cold context replays: 1 (100,000 uncached · 13 Codex Credits)",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Estimated hot context replays: 5 (~90,000 cached avg; 450,000 cached bucket · 5.6 Codex Credits)",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.50/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\$0\.23/)).not.toBeInTheDocument();

    rerender(
      <ThreadContextPanel
        activeTab="pricing"
        backends={[baseBackend]}
        onActiveTabChange={() => {}}
        pinned
        pricing={{
          lines: [line],
          summaries: [],
        }}
        pricingDisplayOptions={{
          codexCredits: true,
          usd: true,
        }}
        thread={baseThread}
        threadPricingSummaryEnabled
      />,
    );

    expect(
      screen.getByText(
        "Estimated cold context replays: 1 (100,000 uncached · $0.50 · 13 Codex Credits)",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Estimated hot context replays: 5 (~90,000 cached avg; 450,000 cached bucket · $0.23 · 5.6 Codex Credits)",
      ),
    ).toBeInTheDocument();
  });

  it("does not estimate context replays for historical gap rows", () => {
    const line: ThreadUsageLineRecord = {
      backend: "codex",
      usageLineId: "line-with-gap",
      threadId: "thread-1",
      turnId: "turn-with-gap",
      scope: "turn",
      source: "live",
      status: "pending",
      model: "gpt-5.5",
      inputTokens: 150,
      uncachedInputTokens: 100,
      cachedInputTokens: 50,
      outputTokens: 10,
      reasoningOutputTokens: 0,
      totalTokens: 160,
      priceStatus: "priced",
      currency: "USD",
      cumulativeInputTokens: 300_150,
      cumulativeCachedInputTokens: 200_050,
      cumulativeUncachedInputTokens: 100_100,
      cumulativeOutputTokens: 10,
      cumulativeReasoningOutputTokens: 0,
      cumulativeTotalTokens: 300_160,
      uncachedInputCostMicros: 1_000,
      cachedInputCostMicros: 100,
      outputCostMicros: 900,
      totalCostMicros: 2_000,
      provider: "openai",
      createdAt: 1_800_000_000_000,
    };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [line],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("Historical usage estimate")).toBeInTheDocument();
    expect(screen.queryByText(/cold context replays/)).not.toBeInTheDocument();
    expect(screen.queryByText(/hot context replays/)).not.toBeInTheDocument();
  });

  it("makes pricing row timestamps scroll the transcript to their turn", () => {
    const onScrollToTurn = vi.fn();

    renderPanel({
      activeTab: "pricing",
      onScrollToTurn,
      pinned: true,
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 0,
            cachedInputTokens: 0,
            createdAt: 1_800_000_000_000,
            currency: "USD",
            inputTokens: 100,
            outputCostMicros: 0,
            outputTokens: 10,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 0,
            scope: "turn",
            source: "hydration",
            status: "finalized",
            threadId: "thread-1",
            totalCostMicros: 1_000,
            totalTokens: 110,
            turnId: "turn-1",
            uncachedInputCostMicros: 0,
            uncachedInputTokens: 100,
            usageLineId: "line-1",
          },
        ],
        summaries: [
          {
            backend: "codex",
            cachedInputTokens: 0,
            currency: "USD",
            inputTokens: 100,
            outputTokens: 10,
            pricedUsageLineCount: 1,
            provider: "openai",
            reasoningOutputTokens: 0,
            threadId: "thread-1",
            totalCostMicros: 1_000,
            totalTokens: 110,
            uncachedInputTokens: 100,
            unpricedUsageLineCount: 0,
            updatedAt: 1_800_000_000_000,
            usageLineCount: 1,
          },
        ],
      },
      threadPricingSummaryEnabled: true,
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: /Scroll the transcript to this turn/,
      }),
    );

    expect(onScrollToTurn).toHaveBeenCalledWith("turn-1", 1_800_000_000_000);
  });

  it("moves pricing identifiers into an accessible usage-actions menu", async () => {
    const copyText = vi.fn(async () => undefined);
    const onScrollToTurn = vi.fn();
    (window as Window & { pwragent?: unknown }).pwragent = { copyText };

    const { container } = renderPanel({
      activeTab: "pricing",
      onScrollToTurn,
      pinned: true,
      pricing: {
        lines: [
          buildMonitorLine({
            scope: "turn",
            source: "hydration",
            sourceItemId: undefined,
            turnId: "turn-1",
            usageLineId: "line-1",
          }),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const card = container.querySelector<HTMLElement>(".pricing-usage-row");
    expect(card).not.toHaveTextContent("turn-1");
    const trigger = screen.getByRole("button", { name: "Usage actions" });
    fireEvent.focus(trigger);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Usage actions");
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu");
    expect(
      within(menu).getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual([
        "Go to Turn",
        "Copy Turn ID",
        "Copy Thread ID",
        "Copy Thread + Turn IDs",
    ]);

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Copy Thread + Turn IDs" }),
    );
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "Thread ID: thread-1\nTurn ID: turn-1",
      );
    });
  });

  it("pairs a monitor turn with its monitor thread in usage actions", async () => {
    const copyText = vi.fn(async () => undefined);
    (window as Window & { pwragent?: unknown }).pwragent = { copyText };

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [
          buildMonitorLine({
            parentThreadId: "thread-1",
            threadId: "monitor-thread-1",
            turnId: "monitor-turn-1",
          }),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "Usage actions" }));
    fireEvent.click(
      within(screen.getByRole("menu")).getByRole("menuitem", {
        name: "Copy Thread + Turn IDs",
      }),
    );

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "Thread ID: monitor-thread-1\nTurn ID: monitor-turn-1",
      );
    });
  });

  it("marks the active live turn with a Running chip and duration", () => {
    const startedAt = 1_800_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(startedAt + 65_000);

    const { container } = renderPanel({
      activeTab: "pricing",
      activeTurnId: "turn-live",
      pinned: true,
      thread: {
        ...baseThread,
        reasoningEffort: "high",
      },
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 0,
            cachedInputTokens: 0,
            createdAt: startedAt,
            currency: "USD",
            inputTokens: 100,
            model: "gpt-5.6-sol",
            outputCostMicros: 0,
            outputTokens: 10,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 0,
            scope: "turn",
            source: "live",
            startedAt,
            status: "pending",
            threadId: "thread-1",
            totalCostMicros: 1_000,
            totalTokens: 110,
            turnId: "turn-live",
            uncachedInputCostMicros: 0,
            uncachedInputTokens: 100,
            usageLineId: "line-live",
          },
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const activeRow = container.querySelector(".pricing-usage-row--active");
    expect(activeRow).not.toBeNull();
    expect(within(activeRow as HTMLElement).getByText("Running")).toBeInTheDocument();
    expect(
      within(activeRow as HTMLElement).getByText("gpt-5.6-sol · high"),
    ).toBeInTheDocument();
    const times = activeRow?.querySelector(".rail-card__times");
    expect(times?.textContent).toContain("· 1m 5s");
    expect(times?.textContent).toMatch(/Started .*:\d{2}:\d{2} [AP]M/);
  });

  it("keeps the running duration on an active turn that trips the historical-summary heuristic", () => {
    // An active live turn the builder couldn't attribute (turnUsageAttributed
    // false) classifies as a historical summary. It is still the active turn,
    // so it must keep its Running chip AND running clock (guard-order in
    // formatUsageLineDuration puts the active branch before the summary guard).
    const startedAt = 1_800_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(startedAt + 65_000);

    const { container } = renderPanel({
      activeTab: "pricing",
      activeTurnId: "turn-live",
      pinned: true,
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 0,
            cachedInputTokens: 1_500_000,
            createdAt: startedAt,
            currency: "USD",
            inputTokens: 1_500_000,
            outputCostMicros: 0,
            outputTokens: 10,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 0,
            scope: "turn",
            source: "live",
            startedAt,
            status: "pending",
            threadId: "thread-1",
            totalCostMicros: 1_000,
            totalTokens: 1_500_010,
            turnId: "turn-live",
            turnUsageAttributed: false,
            uncachedInputCostMicros: 0,
            uncachedInputTokens: 0,
            usageLineId: "line-live-huge",
          },
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const activeRow = container.querySelector(".pricing-usage-row--active");
    expect(activeRow).not.toBeNull();
    expect(within(activeRow as HTMLElement).getByText("Running")).toBeInTheDocument();
    const times = activeRow?.querySelector(".rail-card__times");
    expect(times?.textContent).toContain("· 1m 5s");
  });

  it("shows a finished duration and no Running chip on a completed turn", () => {
    const startedAt = 1_800_000_000_000;

    const { container } = renderPanel({
      activeTab: "pricing",
      activeTurnId: "turn-other",
      pinned: true,
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 0,
            cachedInputTokens: 0,
            completedAt: startedAt + 125_000,
            createdAt: startedAt,
            currency: "USD",
            inputTokens: 100,
            outputCostMicros: 0,
            outputTokens: 10,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 0,
            scope: "turn",
            source: "live",
            startedAt,
            status: "finalized",
            threadId: "thread-1",
            totalCostMicros: 1_000,
            totalTokens: 110,
            turnId: "turn-done",
            uncachedInputCostMicros: 0,
            uncachedInputTokens: 100,
            usageLineId: "line-done",
          },
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(container.querySelector(".pricing-usage-row--active")).toBeNull();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    const times = container.querySelector(".rail-card__times");
    expect(times?.textContent).toContain("· 2m 5s");
    expect(times?.querySelector(".rail-card__duration")).toHaveAttribute(
      "aria-label",
      expect.stringMatching(/^2m 5s\. Ended .*:\d{2}:\d{2} [AP]M$/),
    );
  });

  it("marks a running sub-agent row live with its name and a running clock", () => {
    const startedAt = 1_800_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(startedAt + 65_000);

    const { container } = renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "mon-1",
            task: "Review the diff",
            status: "running",
            agentName: "Reviewer",
            preferredReasoningEffort: "medium",
            createdAt: startedAt,
            updatedAt: startedAt,
          },
        ],
      },
      pricing: {
        lines: [buildMonitorLine({ createdAt: startedAt })],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const activeRow = container.querySelector(".pricing-usage-row--active");
    expect(activeRow).not.toBeNull();
    expect(within(activeRow as HTMLElement).getByText("Running")).toBeInTheDocument();
    expect(within(activeRow as HTMLElement).getByText("Reviewer")).toBeInTheDocument();
    expect(
      within(activeRow as HTMLElement).getByText("gpt-5.5 · medium"),
    ).toBeInTheDocument();
    const times = activeRow?.querySelector(".rail-card__times");
    expect(times?.textContent).toContain("· 1m 5s");
  });

  it("shows Token Miser savings on the matching Pricing gate card", () => {
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_000_000,
            monitorId: "mon-1",
            status: "success",
            task: "Gate Bash output",
            tokenMiserAccounting: {
              baselineParentCostMicros: 15_000,
              baselineParentTokens: 6_000,
              cachedReplayCount: 6,
              cachedBaselineTokens: 36_000,
              cachedBaselineCostMicros: 9_000,
              currency: "USD",
              gateCostMicros: 2_600,
              gateModel: "gpt-5.6-luna",
              gateTotalTokens: 2_100,
              originalModel: "gpt-5.6-terra",
              revealedParentCostMicros: 563,
              revealedParentTokens: 225,
              cachedRevealedTokens: 1_350,
              cachedRevealedCostMicros: 338,
              savingsMicros: 20_499,
            },
            updatedAt: 1_800_000_000_100,
          },
        ],
      },
      pricing: {
        lines: [
          buildMonitorLine({
            model: "gpt-5.6-luna",
            sourceItemId: "mon-1",
          }),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const savings = screen.getByLabelText("Token Miser savings");
    expect(within(savings).getByText("1 · Without gate")).toBeInTheDocument();
    expect(savings).toHaveTextContent("$0.024");
    expect(savings).toHaveTextContent("36,000 cached across 6 replays");
    expect(within(savings).getByText("2 · Gate model")).toBeInTheDocument();
    expect(within(savings).getByText("3 · Revealed to parent"))
      .toBeInTheDocument();
    expect(within(savings).getByText("Savings · 1 − 2 − 3"))
      .toBeInTheDocument();
    expect(savings).toHaveTextContent("$0.021");
  });

  // Gate rows fold under the turn they happened in. The turn card carries one
  // summary line that sums every gate; only a gate past ten cents gets its own
  // card when expanded, the rest are one line.
  // A gate whose parent turn has no usage row — a native review's inner turn,
  // or a gate persisted before parentTurnId existed — cannot nest. Unpriced,
  // it was a full card saying nothing; that is suppressed. Priced, it gets the
  // same compact group a turn would, standing in for its cards.
  it("suppresses unpriced orphan gates and compacts priced ones", () => {
    const gateLine = (id: string, createdAt: number) => ({
      ...buildMonitorLine({
        model: "gpt-5.6-luna",
        sourceItemId: `system:token-miser:${id}`,
      }),
      createdAt,
      usageLineId: `gate-line-${id}`,
      totalCostMicros: 2_000,
    });
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_010_000,
            monitorId: "system:token-miser:review-a",
            parentTurnId: "review-inner-turn",
            status: "success",
            task: "Gate Bash output",
            updatedAt: 1_800_000_010_000,
          },
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_020_000,
            monitorId: "system:token-miser:review-b",
            parentTurnId: "review-inner-turn",
            status: "success",
            task: "Gate Bash output",
            updatedAt: 1_800_000_020_000,
          },
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_030_000,
            monitorId: "system:token-miser:priced-orphan",
            parentTurnId: "another-turn-with-no-row",
            status: "success",
            task: "Gate Bash output",
            tokenMiserAccounting: {
              baselineParentCostMicros: 50_000,
              baselineParentTokens: 10_000,
              cachedReplayCount: 0,
              cachedBaselineTokens: 0,
              cachedBaselineCostMicros: 0,
              currency: "USD",
              gateCostMicros: 2_000,
              gateModel: "gpt-5.6-luna",
              gateTotalTokens: 2_100,
              originalModel: "gpt-5.6-sol",
              revealedParentCostMicros: 1_500,
              revealedParentTokens: 300,
              cachedRevealedTokens: 0,
              cachedRevealedCostMicros: 0,
              savingsMicros: 46_500,
            },
            updatedAt: 1_800_000_030_000,
          },
        ],
      },
      pricing: {
        lines: [
          gateLine("review-a", 1_800_000_010_000),
          gateLine("review-b", 1_800_000_020_000),
          gateLine("priced-orphan", 1_800_000_030_000),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    // The two unpriced review gates render nothing at all.
    expect(screen.queryByText("Token Miser gate")).not.toBeInTheDocument();
    // The priced orphan is one compact group, not a card.
    const groups = screen.getAllByRole("button", { name: /Token Miser/ });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveTextContent("1 gate");
    expect(groups[0]).toHaveTextContent("$0.047 saved");
    expect(screen.queryAllByLabelText("Token Miser savings")).toHaveLength(0);
  });

  it("nests Token Miser gates under their turn and folds small ones", () => {
    const gateAccounting = (savingsMicros: number) => ({
      baselineParentCostMicros: 50_000,
      baselineParentTokens: 10_000,
      cachedReplayCount: 3,
      cachedBaselineTokens: 30_000,
      cachedBaselineCostMicros: 15_000,
      currency: "USD" as const,
      gateCostMicros: 2_000,
      gateModel: "gpt-5.6-luna",
      gateTotalTokens: 2_100,
      originalModel: "gpt-5.6-sol",
      revealedParentCostMicros: 1_500,
      revealedParentTokens: 300,
      cachedRevealedTokens: 900,
      cachedRevealedCostMicros: 450,
      savingsMicros,
    });
    const gateLine = (id: string, createdAt: number) => ({
      ...buildMonitorLine({
        model: "gpt-5.6-luna",
        sourceItemId: `system:token-miser:${id}`,
      }),
      createdAt,
      usageLineId: `gate-line-${id}`,
      totalCostMicros: 2_000,
    });
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_010_000,
            monitorId: "system:token-miser:big",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Bash output",
            tokenMiserAccounting: gateAccounting(250_000),
            updatedAt: 1_800_000_010_000,
          },
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_020_000,
            monitorId: "system:token-miser:small",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Bash output",
            tokenMiserAccounting: gateAccounting(4_000),
            updatedAt: 1_800_000_020_000,
          },
        ],
      },
      pricing: {
        lines: [
          {
            backend: "codex",
            usageLineId: "turn-line-1",
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "turn",
            source: "live",
            status: "finalized",
            model: "gpt-5.6-sol",
            inputTokens: 100_000,
            uncachedInputTokens: 10_000,
            cachedInputTokens: 90_000,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 101_000,
            priceStatus: "priced",
            currency: "USD",
            uncachedInputCostMicros: 50_000,
            cachedInputCostMicros: 45_000,
            outputCostMicros: 30_000,
            totalCostMicros: 125_000,
            provider: "openai",
            createdAt: 1_800_000_000_000,
          },
          gateLine("big", 1_800_000_010_000),
          gateLine("small", 1_800_000_020_000),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    // The gates are not standalone rows any more.
    expect(screen.queryAllByLabelText("Token Miser savings")).toHaveLength(0);
    // One summary on the turn, summing both gates: 250,000 + 4,000 micros.
    const summary = screen.getByRole("button", { name: /Token Miser/ });
    expect(summary).toHaveTextContent("2 gates");
    expect(summary).toHaveTextContent("$0.26 saved");
    // A settled verdict is not pending, and says nothing about pricing.
    expect(summary.querySelector(".pricing-token-miser__verdict"))
      .toHaveAttribute("data-pending", "false");
    // Judged against the whole turn: the parent's $0.125 plus both gates'
    // $0.002 each. 254,000 / (129,000 + 254,000) is 66.3%; leaving the gates
    // out of the bill would print 67.0%.
    expect(summary.querySelector(".pricing-token-miser__verdict"))
      .toHaveAttribute("data-savings-tier", "exceptional");
    expect(
      summary.querySelector(".pricing-token-miser__verdict-percent"),
    ).toHaveTextContent("· 66.3%");
    expect(summary).not.toHaveTextContent("not priced yet");
    expect(summary).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(summary);
    // The gate past ten cents shows its card by default; the small one waits
    // behind a toggle rather than being flattened to a line of prose.
    expect(screen.getAllByLabelText("Token Miser savings")).toHaveLength(1);
    const reveal = screen.getByRole("button", {
      name: /Show 1 smaller gate · \$0\.004 saved between them/,
    });
    fireEvent.click(reveal);
    expect(screen.getAllByLabelText("Token Miser savings")).toHaveLength(2);
    expect(
      screen.getByRole("button", { name: /Hide 1 smaller gate/ }),
    ).toBeInTheDocument();
    // The heading names the agent; nested cards keep their title only, not a
    // second "Token Miser" line each.
    expect(screen.getAllByText("Token Miser gate")).toHaveLength(2);
    expect(screen.queryByText("Token Miser", { selector: ".rail-card__agent-name" }))
      .not.toBeInTheDocument();
  });

  it("separates reducer decisions from priced output evaluations", () => {
    const accounting = (disposition: "summarized" | "passed_through") => ({
      baselineParentCostMicros: 50_000,
      baselineParentTokens: 10_000,
      cachedReplayCount: 0,
      cachedBaselineTokens: 0,
      cachedBaselineCostMicros: 0,
      currency: "USD" as const,
      decisionSource: "helper" as const,
      disposition,
      gateCostMicros: 2_000,
      gateModel: "gpt-5.6-luna",
      gateTotalTokens: 2_100,
      originalModel: "gpt-5.6-sol",
      revealedParentCostMicros: disposition === "passed_through" ? 50_000 : 1_500,
      revealedParentTokens: disposition === "passed_through" ? 10_000 : 300,
      savingsMicros: disposition === "passed_through" ? -2_000 : 46_500,
    });
    const interception = (
      objectId: string,
      disposition: "summarized" | "passed_through",
      decisionSource: "helper" | "policy",
    ) => ({
      objectId,
      turnId: "turn-1",
      toolUseId: `tool-${objectId}`,
      toolName: "Code Mode",
      createdAt: 1_800_000_010_000,
      originalCharacters: 40_000,
      baselineParentTokens: 10_000,
      replacementCharacters: disposition === "passed_through" ? 40_000 : 1_200,
      replacementTokens: disposition === "passed_through" ? 10_000 : 300,
      retrievedCharacters: 0,
      retrievedTokens: 0,
      estimatedParentTokensSaved: disposition === "passed_through" ? 0 : 9_700,
      disposition,
      decisionSource,
    });
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_010_000,
            monitorId: "system:token-miser:summary",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Code Mode output",
            tokenMiserAccounting: accounting("summarized"),
            updatedAt: 1_800_000_010_000,
          },
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_020_000,
            monitorId: "system:token-miser:helper-pass",
            parentTurnId: "turn-1",
            status: "success",
            task: "Evaluate Code Mode output",
            tokenMiserAccounting: accounting("passed_through"),
            updatedAt: 1_800_000_020_000,
          },
        ],
      },
      pricing: {
        lines: [
          {
            backend: "codex",
            usageLineId: "turn-line-1",
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "turn",
            source: "live",
            status: "finalized",
            model: "gpt-5.6-sol",
            inputTokens: 10_000,
            uncachedInputTokens: 10_000,
            cachedInputTokens: 0,
            outputTokens: 100,
            reasoningOutputTokens: 0,
            totalTokens: 10_100,
            priceStatus: "priced",
            currency: "USD",
            uncachedInputCostMicros: 50_000,
            cachedInputCostMicros: 0,
            outputCostMicros: 3_000,
            totalCostMicros: 53_000,
            provider: "openai",
            createdAt: 1_800_000_000_000,
          },
          {
            ...buildMonitorLine({
              sourceItemId: "system:token-miser:summary",
            }),
            usageLineId: "gate-line-summary",
          },
          {
            ...buildMonitorLine({
              sourceItemId: "system:token-miser:helper-pass",
            }),
            usageLineId: "gate-line-helper-pass",
          },
        ],
        summaries: [],
      },
      tokenMiserAccounting: {
        interceptionCount: 3,
        passThroughCount: 2,
        policyPassThroughCount: 1,
        helperPassThroughCount: 1,
        helperDecisionCount: 2,
        originalCharacters: 120_000,
        baselineParentTokens: 30_000,
        replacementTokens: 20_300,
        retrievedTokens: 0,
        estimatedParentTokensSaved: 9_700,
        interceptions: [
          interception("summary", "summarized", "helper"),
          interception("helper-pass", "passed_through", "helper"),
          interception("policy-pass", "passed_through", "policy"),
        ],
      },
      threadPricingSummaryEnabled: true,
    });

    const summary = screen.getByRole("button", { name: /Token Miser/ });
    expect(summary).toHaveTextContent(
      "3 decisions · 2 output evaluations · 2 pass-throughs (1 helper · 1 policy)",
    );
    expect(summary).not.toHaveTextContent("2 decisions");
    fireEvent.click(summary);
    expect(screen.getAllByLabelText("Token Miser savings")).toHaveLength(2);
  });

  // Early in a turn the gates have usage rows but no accounting yet, so the
  // group knows how many decisions were made and what the helper cost, and
  // nothing about savings. That state used to put a 41-character sentence in
  // the verdict slot — a `nowrap` cell that neither shrinks nor wraps — which
  // overflowed the card and clipped against the rail until pricing landed and
  // the string collapsed to "$0.021 saved".
  it("keeps the unpriced verdict to the money and moves the reason to the counts", () => {
    const interception = (objectId: string, decisionSource: "helper" | "policy") => ({
      objectId,
      turnId: "turn-1",
      toolUseId: `tool-${objectId}`,
      toolName: "Code Mode",
      createdAt: 1_800_000_010_000,
      originalCharacters: 40_000,
      baselineParentTokens: 10_000,
      replacementTokens: 300,
      retrievedTokens: 0,
      estimatedParentTokensSaved: 9_700,
      disposition: "passed_through" as const,
      decisionSource,
    });
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        // No `tokenMiserAccounting` on either sub-agent: the gate ran and was
        // billed, the savings equation has not been computed yet.
        subAgents: [
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_010_000,
            monitorId: "system:token-miser:pending-a",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Code Mode output",
            updatedAt: 1_800_000_010_000,
          },
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_020_000,
            monitorId: "system:token-miser:pending-b",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Code Mode output",
            updatedAt: 1_800_000_020_000,
          },
        ],
      },
      pricing: {
        lines: [
          {
            backend: "codex",
            usageLineId: "turn-line-1",
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "turn",
            source: "live",
            status: "finalized",
            model: "gpt-5.6-sol",
            inputTokens: 10_000,
            uncachedInputTokens: 10_000,
            cachedInputTokens: 0,
            outputTokens: 100,
            reasoningOutputTokens: 0,
            totalTokens: 10_100,
            priceStatus: "priced",
            currency: "USD",
            uncachedInputCostMicros: 50_000,
            cachedInputCostMicros: 0,
            outputCostMicros: 3_000,
            totalCostMicros: 53_000,
            provider: "openai",
            createdAt: 1_800_000_000_000,
          },
          {
            ...buildMonitorLine({
              sourceItemId: "system:token-miser:pending-a",
            }),
            totalCostMicros: 1_000,
            usageLineId: "gate-line-pending-a",
          },
          {
            ...buildMonitorLine({
              sourceItemId: "system:token-miser:pending-b",
            }),
            totalCostMicros: 1_000,
            usageLineId: "gate-line-pending-b",
          },
        ],
        summaries: [],
      },
      tokenMiserAccounting: {
        interceptionCount: 3,
        passThroughCount: 3,
        policyPassThroughCount: 2,
        helperPassThroughCount: 1,
        helperDecisionCount: 1,
        originalCharacters: 120_000,
        baselineParentTokens: 30_000,
        replacementTokens: 900,
        retrievedTokens: 0,
        estimatedParentTokensSaved: 0,
        interceptions: [
          interception("pending-a", "helper"),
          interception("pending-b", "policy"),
          interception("pending-c", "policy"),
        ],
      },
      threadPricingSummaryEnabled: true,
    });

    const summary = screen.getByRole("button", { name: /Token Miser/ });
    const verdict = summary.querySelector(".pricing-token-miser__verdict");
    // The grid puts the verdict on row 1 and the counts on row 2. DOM order
    // has to agree, or the button's accessible name reads the money last.
    const slots = [...summary.children].map((child) => child.className);
    expect(slots.indexOf("pricing-token-miser__verdict"))
      .toBeLessThan(slots.indexOf("pricing-token-miser__count"));
    // The verdict slot is one money phrase, whatever the state: it sits on the
    // header row beside "Token Miser", where only a short string fits.
    expect(verdict).toHaveTextContent("$0.002 evaluating");
    expect(verdict).not.toHaveTextContent("not priced yet");
    // What the gates have cost so far is not a verdict on what they saved.
    expect(verdict).not.toHaveAttribute("data-savings-tier");
    // Cost-so-far is not a savings verdict, and must not wear its colors.
    expect(verdict).toHaveAttribute("data-pending", "true");
    // The reason there is no savings figure is detail, and detail lives on the
    // counts row, which has a full line to wrap into.
    expect(summary.querySelector(".pricing-token-miser__count")).toHaveTextContent(
      "3 decisions · 1 output evaluation · 3 pass-throughs (1 helper · 2 policy)"
        + " · savings not priced yet",
    );
  });


  // Between those two states a group can be half priced. The sum is then a
  // subtotal, not a verdict, and the collapsed row is the only thing most
  // operators read — the expanded body's "not priced yet" note is not enough.
  it("says how many gates are missing when a group is only partly priced", () => {
    const gateLine = (id: string, createdAt: number) => ({
      ...buildMonitorLine({
        model: "gpt-5.6-luna",
        sourceItemId: `system:token-miser:${id}`,
      }),
      createdAt,
      usageLineId: `gate-line-${id}`,
      totalCostMicros: 2_000,
    });
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_010_000,
            monitorId: "system:token-miser:priced",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Bash output",
            tokenMiserAccounting: {
              baselineParentCostMicros: 300_000,
              baselineParentTokens: 60_000,
              cachedReplayCount: 0,
              cachedBaselineTokens: 0,
              cachedBaselineCostMicros: 0,
              currency: "USD" as const,
              gateCostMicros: 2_000,
              gateModel: "gpt-5.6-luna",
              gateTotalTokens: 2_100,
              originalModel: "gpt-5.6-sol",
              revealedParentCostMicros: 1_500,
              revealedParentTokens: 300,
              savingsMicros: 250_000,
            },
            updatedAt: 1_800_000_010_000,
          },
          {
            agentName: "Token Miser",
            createdAt: 1_800_000_020_000,
            monitorId: "system:token-miser:pending",
            parentTurnId: "turn-1",
            status: "success",
            task: "Gate Bash output",
            updatedAt: 1_800_000_020_000,
          },
        ],
      },
      pricing: {
        lines: [
          {
            backend: "codex",
            usageLineId: "turn-line-1",
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "turn",
            source: "live",
            status: "finalized",
            model: "gpt-5.6-sol",
            inputTokens: 100_000,
            uncachedInputTokens: 100_000,
            cachedInputTokens: 0,
            outputTokens: 1_000,
            reasoningOutputTokens: 0,
            totalTokens: 101_000,
            priceStatus: "priced",
            currency: "USD",
            uncachedInputCostMicros: 500_000,
            cachedInputCostMicros: 0,
            outputCostMicros: 30_000,
            totalCostMicros: 530_000,
            provider: "openai",
            createdAt: 1_800_000_000_000,
          },
          gateLine("priced", 1_800_000_010_000),
          gateLine("pending", 1_800_000_020_000),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const summary = screen.getByRole("button", { name: /Token Miser/ });
    const verdict = summary.querySelector(".pricing-token-miser__verdict");
    // One gate priced, so the sum is real and settled in its own right.
    expect(verdict).toHaveTextContent("$0.25 saved");
    expect(verdict).toHaveAttribute("data-pending", "false");
    // But it is a subtotal, and the row has to say so.
    expect(summary.querySelector(".pricing-token-miser__count"))
      .toHaveTextContent("2 gates · 1 not priced yet");
  });

  // A group with nothing past the threshold has nothing to hold back, so
  // expanding shows every card outright — never a summary line and no cards.
  it("shows every card when no gate clears the threshold", () => {
    const smallAccounting = {
      baselineParentCostMicros: 5_000,
      baselineParentTokens: 1_000,
      cachedReplayCount: 2,
      cachedBaselineTokens: 2_000,
      cachedBaselineCostMicros: 1_000,
      currency: "USD" as const,
      gateCostMicros: 500,
      gateModel: "gpt-5.6-luna",
      gateTotalTokens: 800,
      originalModel: "gpt-5.6-sol",
      revealedParentCostMicros: 200,
      revealedParentTokens: 40,
      cachedRevealedTokens: 80,
      cachedRevealedCostMicros: 40,
      savingsMicros: 5_260,
    };
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [{
          agentName: "Token Miser",
          createdAt: 1_800_000_010_000,
          monitorId: "system:token-miser:tiny",
          parentTurnId: "turn-1",
          status: "success",
          task: "Gate Bash output",
          tokenMiserAccounting: smallAccounting,
          updatedAt: 1_800_000_010_000,
        }],
      },
      pricing: {
        lines: [
          {
            backend: "codex",
            usageLineId: "turn-line-1",
            threadId: "thread-1",
            turnId: "turn-1",
            scope: "turn",
            source: "live",
            status: "finalized",
            model: "gpt-5.6-sol",
            inputTokens: 1_000,
            uncachedInputTokens: 1_000,
            cachedInputTokens: 0,
            outputTokens: 10,
            reasoningOutputTokens: 0,
            totalTokens: 1_010,
            priceStatus: "priced",
            currency: "USD",
            uncachedInputCostMicros: 5_000,
            cachedInputCostMicros: 0,
            outputCostMicros: 300,
            totalCostMicros: 5_300,
            provider: "openai",
            createdAt: 1_800_000_000_000,
          },
          {
            ...buildMonitorLine({
              model: "gpt-5.6-luna",
              sourceItemId: "system:token-miser:tiny",
            }),
            createdAt: 1_800_000_010_000,
            usageLineId: "gate-line-tiny",
            totalCostMicros: 500,
          },
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    fireEvent.click(screen.getByRole("button", { name: /Token Miser/ }));
    expect(screen.getAllByLabelText("Token Miser savings")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /smaller gate/ })).not.toBeInTheDocument();
  });

  it("keeps a completed sub-agent duration on its pricing card", () => {
    const startedAt = 1_800_000_000_000;
    const completedAt = startedAt + 125_000;

    const { container } = renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "mon-1",
            task: "Review the diff",
            status: "success",
            createdAt: startedAt,
            completedAt,
            updatedAt: completedAt,
          },
        ],
      },
      pricing: {
        lines: [buildMonitorLine({ createdAt: startedAt + 10_000 })],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    const times = container.querySelector(".rail-card__times");
    expect(times?.textContent).toMatch(/Started .*:\d{2}:\d{2} [AP]M · 2m 5s/);
    expect(times?.querySelector(".rail-card__duration")).toHaveAttribute(
      "aria-label",
      expect.stringMatching(/^2m 5s\. Ended .*:\d{2}:\d{2} [AP]M$/),
    );
  });

  for (const status of ["success", "failure", "cancelled"] as const) {
    it(`shows a ${status} sub-agent's name but no Running chip`, () => {
      const { container } = renderPanel({
        activeTab: "pricing",
        pinned: true,
        thread: {
          ...baseThread,
          subAgents: [
            {
              monitorId: "mon-1",
              task: "Review the diff",
              status,
              agentName: "Reviewer",
              createdAt: 1_800_000_000_000,
              updatedAt: 1_800_000_000_000,
            },
          ],
        },
        pricing: {
          lines: [buildMonitorLine({})],
          summaries: [],
        },
        threadPricingSummaryEnabled: true,
      });

      expect(container.querySelector(".pricing-usage-row--active")).toBeNull();
      expect(screen.queryByText("Running")).not.toBeInTheDocument();
      expect(screen.getByText("Reviewer")).toBeInTheDocument();
    });
  }

  for (const status of ["failed", "blocked"] as const) {
    it(`settles a completed ${status} sub-agent in pricing`, () => {
      const { container } = renderPanel({
        activeTab: "pricing",
        pinned: true,
        thread: {
          ...baseThread,
          subAgents: [
            {
              monitorId: "mon-1",
              task: "Review the diff",
              status,
              agentName: "Reviewer",
              completedAt: 1_800_000_001_000,
              createdAt: 1_800_000_000_000,
              updatedAt: 1_800_000_001_000,
            },
          ],
        },
        pricing: {
          lines: [buildMonitorLine({})],
          summaries: [],
        },
        threadPricingSummaryEnabled: true,
      });

      expect(container.querySelector(".pricing-usage-row--active")).toBeNull();
      expect(screen.queryByText("Running")).not.toBeInTheDocument();
    });

    it(`keeps a progress-only ${status} monitor live`, () => {
      const startedAt = 1_800_000_000_000;
      vi.useFakeTimers();
      vi.setSystemTime(startedAt + 65_000);

      const { container } = renderPanel({
        activeTab: "pricing",
        pinned: true,
        thread: {
          ...baseThread,
          subAgents: [
            {
              monitorId: "mon-1",
              task: "Review the diff",
              status,
              agentName: "Reviewer",
              createdAt: startedAt,
              updatedAt: startedAt + 1_000,
            },
          ],
        },
        pricing: {
          lines: [buildMonitorLine({ createdAt: startedAt })],
          summaries: [],
        },
        threadPricingSummaryEnabled: true,
      });

      const activeRow = container.querySelector(".pricing-usage-row--active");
      expect(activeRow).not.toBeNull();
      expect(within(activeRow as HTMLElement).getByText("Running")).toBeInTheDocument();
      expect(activeRow?.querySelector(".rail-card__times")?.textContent).toContain(
        "· 1m 5s",
      );
    });
  }

  it("labels known sub-agent pricing rows by purpose", () => {
    const subAgents = [
      {
        monitorId: "system:title-helper:codex:thread-1",
        task: "Name this thread",
        status: "success" as const,
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_000,
      },
      {
        monitorId: "monitor-1",
        task: "Watch CI",
        status: "success" as const,
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_000,
      },
      {
        monitorId: "review:turn-1",
        task: "Review changes",
        status: "success" as const,
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_000,
      },
      {
        monitorId: "codex-native:thread-2",
        task: "Inspect implementation",
        status: "success" as const,
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_000,
      },
    ];
    const pricingLines = subAgents.map((subAgent, index) =>
      buildMonitorLine({
        sourceItemId: subAgent.monitorId,
        usageLineId: `monitor-line-${index}`,
      })
    );

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents,
      },
      pricing: {
        lines: pricingLines,
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("Thread naming")).toBeInTheDocument();
    expect(screen.getByText("Monitor usage")).toBeInTheDocument();
    expect(screen.getByText("Review usage")).toBeInTheDocument();
    expect(screen.getByText("Codex sub-agent usage")).toBeInTheDocument();
    expect(screen.queryByText("Sub-agent usage")).not.toBeInTheDocument();
  });

  it("marks multiple concurrently-running sub-agents live", () => {
    const startedAt = 1_800_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(startedAt + 5_000);

    const { container } = renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "mon-1",
            task: "A",
            status: "running",
            agentName: "Alpha",
            createdAt: startedAt,
            updatedAt: startedAt,
          },
          {
            monitorId: "mon-2",
            task: "B",
            status: "pending",
            agentName: "Beta",
            createdAt: startedAt,
            updatedAt: startedAt,
          },
        ],
      },
      pricing: {
        lines: [
          buildMonitorLine({ sourceItemId: "mon-1", usageLineId: "mon-line-1" }),
          buildMonitorLine({ sourceItemId: "mon-2", usageLineId: "mon-line-2" }),
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(container.querySelectorAll(".pricing-usage-row--active")).toHaveLength(2);
    expect(screen.getAllByText("Running")).toHaveLength(2);
  });

  it("summarizes pricing rows when provider summaries are absent", () => {
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 50,
            cachedInputTokens: 500,
            createdAt: 1_800_000_000_000,
            currency: "USD",
            inputTokens: 2_000,
            model: "gpt-5.5",
            outputCostMicros: 500,
            outputTokens: 300,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 50,
            scope: "monitor",
            source: "monitor",
            status: "finalized",
            threadId: "monitor-thread-1",
            totalCostMicros: 1_250,
            totalTokens: 2_350,
            uncachedInputCostMicros: 700,
            uncachedInputTokens: 1_500,
            usageLineId: "monitor-line-1",
          },
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.queryByText("No usage pricing recorded yet.")).not.toBeInTheDocument();
    expect(screen.getAllByText("$0.002")[0]).toBeInTheDocument();
    expect(document.body).toHaveTextContent("1 row$0.002");
    expect(document.body).toHaveTextContent("1 priced · 0 unpriced");
    expect(screen.getByText("Sub-agent usage")).toBeInTheDocument();
  });

  it("labels unattributed live rows as historical summaries", () => {
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 7_000_000,
            cachedInputTokens: 70_463_104,
            completedAt: 1_800_000_125_000,
            createdAt: 1_800_000_000_000,
            currency: "USD",
            inputTokens: 73_251_863,
            model: "gpt-5.5",
            outputCostMicros: 42_000_000,
            outputTokens: 221_675,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 37_030,
            scope: "turn",
            source: "live",
            startedAt: 1_800_000_000_000,
            status: "finalized",
            threadId: "thread-1",
            totalCostMicros: 55_830_000,
            totalTokens: 73_473_538,
            turnId: "turn-legacy",
            turnUsageAttributed: false,
            uncachedInputCostMicros: 6_830_000,
            uncachedInputTokens: 2_788_759,
            usageLineId: "line-legacy",
          },
        ],
        summaries: [
          {
            backend: "codex",
            cachedInputTokens: 70_463_104,
            currency: "USD",
            inputTokens: 73_251_863,
            outputTokens: 221_675,
            pricedUsageLineCount: 1,
            provider: "openai",
            reasoningOutputTokens: 37_030,
            threadId: "thread-1",
            totalCostMicros: 55_830_000,
            totalTokens: 73_473_538,
            uncachedInputTokens: 2_788_759,
            unpricedUsageLineCount: 0,
            updatedAt: 1_800_000_000_000,
            usageLineCount: 1,
          },
        ],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.getByText("Historical usage summary")).toBeInTheDocument();
    expect(screen.getByText("$55.83 list price")).toBeInTheDocument();
    expect(screen.queryByText("$55.83 list price this turn")).not.toBeInTheDocument();
    const historicalCard = screen.getByText("Historical usage summary").closest("li");
    expect(historicalCard?.querySelector(".rail-card__duration")).toBeNull();
  });

  it("treats a large attributed live turn as a turn, not a summary", () => {
    // Same size as the unattributed row above, but attributed to the turn — it
    // must read as a normal (large) turn. No token-count threshold reclassifies it.
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      pricing: {
        lines: [
          {
            backend: "codex",
            cachedInputCostMicros: 7_000_000,
            cachedInputTokens: 70_463_104,
            createdAt: 1_800_000_000_000,
            currency: "USD",
            inputTokens: 73_251_863,
            model: "gpt-5.5",
            outputCostMicros: 42_000_000,
            outputTokens: 221_675,
            priceStatus: "priced",
            provider: "openai",
            reasoningOutputTokens: 37_030,
            scope: "turn",
            source: "live",
            status: "pending",
            threadId: "thread-1",
            totalCostMicros: 55_830_000,
            totalTokens: 73_473_538,
            turnId: "turn-big",
            turnUsageAttributed: true,
            uncachedInputCostMicros: 6_830_000,
            uncachedInputTokens: 2_788_759,
            usageLineId: "line-big",
          },
        ],
        summaries: [],
      },
      threadPricingSummaryEnabled: true,
    });

    expect(screen.queryByText("Turn usage")).not.toBeInTheDocument();
    expect(screen.queryByText("Historical usage summary")).not.toBeInTheDocument();
    expect(screen.getByText("$55.83 list price this turn")).toBeInTheDocument();
  });

  it("hides the hover rail when document mouse movement resumes outside the rail", async () => {
    vi.useFakeTimers();
    renderPanel();

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();

    fireEvent.mouseMove(document, { clientX: 600, clientY: 120 });
    act(() => {
      vi.advanceTimersByTime(301);
    });

    expect(screen.queryByText(REVEALED_SIGNAL)).not.toBeInTheDocument();
  });

  it("keeps an unpinned rail open while using a portaled sub-agent dialog", async () => {
    vi.useFakeTimers();
    renderPanel(
      {
        activeTab: "subagents",
        thread: {
          ...baseThread,
          subAgents: [
            {
              monitorId: "review:turn-review-1",
              monitorThreadId: "review-thread-1",
              task: "Review changes against main",
              status: "success",
              createdAt: 2_000,
              completedAt: 3_000,
              updatedAt: 3_000,
            },
          ],
        },
      },
    );

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);
    // Sub-agents now live in Details › Jobs.
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: "Details" }));

    const dialog = screen.getByRole("dialog");
    fireEvent.mouseMove(document, { clientX: 500, clientY: 380 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(301);
    });

    expect(dialog).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "Open transcript" }),
    ).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.mouseMove(document, { clientX: 500, clientY: 380 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(301);
    });
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
  });

  it("keeps a folder menu's hold on the rail when a PR card closes", async () => {
    // A PR chip's enterable card holds the unpinned rail on its own channel.
    // Its closing must not release a menu that is still open.
    vi.useFakeTimers();
    const pr = {
      provider: "github.com", org: "acme", repo: "orbit", number: 12,
      url: "https://github.com/acme/orbit/pull/12",
      state: "passing", checkState: "passing", lifecycleState: "open", reviewState: "ready_for_review",
    } as const;
    renderPanel({
      thread: {
        ...baseThread,
        linkedDirectories: [{ id: "/fixture/orbit", kind: "local", label: "orbit", path: "/fixture/orbit" }],
        prs: [pr],
      },
    });

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);
    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    fireEvent.click(screen.getByRole("tab", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: "Folder actions for orbit" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    const chip = document.querySelector<HTMLElement>(`[data-pr-url="${pr.url}"]`);
    if (!chip) throw new Error("no PR chip");
    fireEvent.focus(chip);
    expect(document.querySelector(".pr-status-card")).not.toBeNull();
    fireEvent.blur(chip);
    expect(document.querySelector(".pr-status-card")).toBeNull();

    fireEvent.mouseMove(document, { clientX: 500, clientY: 380 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(301);
    });
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("does not let cursor polling close a portaled sub-agent dialog", async () => {
    vi.useFakeTimers();
    const getWindowPointerSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        contentBounds: {
          height: 800,
          width: 1000,
          x: 100,
          y: 100,
        },
        cursor: {
          x: 1080,
          y: 220,
        },
        windowFocused: false,
      })
      .mockResolvedValue({
        contentBounds: {
          height: 800,
          width: 1000,
          x: 100,
          y: 100,
        },
        cursor: {
          x: 600,
          y: 480,
        },
        windowFocused: false,
      });
    renderPanel({
      activeTab: "subagents",
      desktopApi: { getWindowPointerSnapshot },
      thread: {
        ...baseThread,
        subAgents: [
          {
            monitorId: "review:turn-review-1",
            monitorThreadId: "review-thread-1",
            task: "Review changes against main",
            status: "success",
            createdAt: 2_000,
            completedAt: 3_000,
            updatedAt: 3_000,
          },
        ],
      },
    });

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);
    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(getWindowPointerSnapshot).toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("polls the window pointer and closes when the cursor remains outside the rail", async () => {
    vi.useFakeTimers();
    const getWindowPointerSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        contentBounds: {
          height: 800,
          width: 1000,
          x: 100,
          y: 100,
        },
        cursor: {
          x: 1080,
          y: 220,
        },
        windowFocused: false,
      })
      .mockResolvedValue({
        contentBounds: {
          height: 800,
          width: 1000,
          x: 100,
          y: 100,
        },
        cursor: {
          x: 700,
          y: 220,
        },
        windowFocused: false,
      });

    renderPanel({ desktopApi: { getWindowPointerSnapshot } });

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_701);
    });

    expect(getWindowPointerSnapshot).toHaveBeenCalled();
    expect(screen.queryByText(REVEALED_SIGNAL)).not.toBeInTheDocument();
  });

  it("keeps the hover rail open while the polled cursor remains inside the rail", async () => {
    vi.useFakeTimers();
    const getWindowPointerSnapshot = vi.fn(async () => ({
      contentBounds: {
        height: 800,
        width: 1000,
        x: 100,
        y: 100,
      },
      cursor: {
        x: 1080,
        y: 220,
      },
      windowFocused: false,
    }));

    renderPanel({ desktopApi: { getWindowPointerSnapshot } });

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(getWindowPointerSnapshot).toHaveBeenCalled();
    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();
  });

  it("keeps the hover rail open when a transient leave is still inside the opened rail", async () => {
    vi.useFakeTimers();
    renderPanel();

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();

    fireEvent.mouseLeave(rail, { clientX: 980, clientY: 120 });
    act(() => {
      vi.advanceTimersByTime(301);
    });

    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();
  });

  it("hides the hover rail after the mouse leaves the opened rail", async () => {
    vi.useFakeTimers();
    renderPanel();

    const rail = screen.getByLabelText("Thread context");
    mockRailRect(rail);

    fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
    await advanceHoverRevealDelay();
    expect(screen.getByText(REVEALED_SIGNAL)).toBeInTheDocument();

    fireEvent.mouseLeave(rail, { clientX: 600, clientY: 120 });
    act(() => {
      vi.advanceTimersByTime(301);
    });

    expect(screen.queryByText(REVEALED_SIGNAL)).not.toBeInTheDocument();
  });

  it("shows checkout path tooltips on linked directory labels and path rows", () => {
    renderPanel({
      activeTab: "projects",
      pinned: true,
      thread: {
        ...baseThread,
        linkedDirectories: [
          {
            id: "worktree-dir",
            kind: "worktree",
            label: "PwrAgent",
            path: "/Users/fixture-user/github/PwrAgent",
            worktreePath:
              "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main-molpnvyk",
          },
          {
            id: "local-dir",
            kind: "local",
            label: "LocalOnly",
            path: "/Users/fixture-user/github/PwrAgent",
          },
        ],
      },
    });

    fireEvent.mouseEnter(screen.getByLabelText("Path for PwrAgent"));
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "launchpad-pwragent-main-molpnvyk",
    );

    fireEvent.mouseLeave(screen.getByLabelText("Path for PwrAgent"));
    fireEvent.mouseEnter(screen.getByLabelText("Path for LocalOnly"));
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "/Users/fixture-user/github/PwrAgent",
    );
  });

  it("deduplicates identical linked projects while preserving distinct worktrees", () => {
    renderPanel({
      activeTab: "projects",
      pinned: true,
      thread: {
        ...baseThread,
        linkedDirectories: [
          {
            id: "repo-dir",
            kind: "worktree",
            label: "PwrAgent",
            path: "/Users/fixture-user/github/PwrAgent",
            worktreePath:
              "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main",
          },
          {
            id: "repo-dir-duplicate",
            kind: "worktree",
            label: "PwrAgent",
            path: "/Users/fixture-user/github/PwrAgent",
            worktreePath:
              "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main",
          },
          {
            id: "repo-dir-other-worktree",
            kind: "worktree",
            label: "PwrAgent Other",
            path: "/Users/fixture-user/github/PwrAgent",
            worktreePath:
              "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-other",
          },
        ],
      },
    });

    expect(screen.getAllByLabelText("Path for PwrAgent")).toHaveLength(1);
    expect(screen.getByLabelText("Path for PwrAgent Other")).toBeInTheDocument();
  });

  it("shows scoped linked-project branches before the thread branch", () => {
    renderPanel({
      activeTab: "projects",
      pinned: true,
      thread: {
        ...baseThread,
        gitBranch: "main",
        linkedDirectories: [
          {
            id: "primary-dir",
            kind: "local",
            label: "PwrAgent",
            path: "/Users/fixture-user/github/PwrAgent",
          },
          {
            id: "kube-dir",
            kind: "worktree",
            label: "kube-manifests",
            path: "/Users/fixture-user/github/kube-manifests",
            worktreePath:
              "/Users/fixture-user/.codex/profiles/work/worktrees/mrctwp7f/kube-manifests",
            gitBranch: "fix/channelsv2-live-pods",
          },
        ],
      },
    });

    // The git rows follow the chosen folder: the primary's thread branch first.
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(screen.queryByText("fix/channelsv2-live-pods")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show git for kube-manifests" }));
    expect(screen.getByText("fix/channelsv2-live-pods")).toBeInTheDocument();
    expect(screen.queryByText("main")).not.toBeInTheDocument();
  });

  it("detaches a secondary linked project from Details › Folders & git", async () => {
    const detachDirectoryFromThread = vi.fn(async () => ({
      ok: true as const,
      backend: "codex" as const,
      threadId: "thread-1",
      directories: [],
    }));
    const onRefreshNavigation = vi.fn(async () => undefined);
    renderPanel({
      activeTab: "projects",
      desktopApi: {
        detachDirectoryFromThread,
      },
      onRefreshNavigation,
      pinned: true,
      thread: {
        ...baseThread,
        projectKey: "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main",
        linkedDirectories: [
          {
            id: "primary-dir",
            kind: "worktree",
            label: "PwrAgent",
            path: "/Users/fixture-user/github/PwrAgent",
            worktreePath:
              "/Users/fixture-user/github/PwrAgent/.worktrees/launchpad-pwragent-main",
          },
          {
            id: "agent-kit-dir",
            kind: "local",
            label: "agent-kit",
            path: "/Users/fixture-user/github/agent-kit",
          },
        ],
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Folder actions for PwrAgent" }));
    expect(screen.queryByRole("menuitem", { name: "Detach" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Folder actions for agent-kit" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Detach" }));

    await waitFor(() => {
      expect(detachDirectoryFromThread).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        directory: {
          id: "agent-kit-dir",
          kind: "local",
          label: "agent-kit",
          path: "/Users/fixture-user/github/agent-kit",
        },
      });
    });
    await waitFor(() => {
      expect(onRefreshNavigation).toHaveBeenCalledTimes(1);
    });
  });

  it("does not allow detaching the only linked project on a directory-less thread", () => {
    const detachDirectoryFromThread = vi.fn(async () => ({
      ok: true as const,
      backend: "codex" as const,
      threadId: "thread-1",
      directories: [],
    }));
    renderPanel({
      activeTab: "projects",
      desktopApi: {
        detachDirectoryFromThread,
      },
      pinned: true,
      thread: {
        ...baseThread,
        linkedDirectories: [
          {
            id: "agent-kit-dir",
            kind: "local",
            label: "agent-kit",
            path: "/Users/fixture-user/github/agent-kit",
          },
        ],
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Folder actions for agent-kit" }));
    expect(screen.getByRole("menuitem", { name: /^Copy path/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Detach" })).not.toBeInTheDocument();
  });

  it("shows regular and Spark rate limits together on the AI provider info tab", () => {
    renderPanel({ activeTab: "providers", pinned: true });

    expect(limitValue("All models", "5h")).toHaveTextContent(/^7% used/);
    expect(limitValue("All models", "Weekly")).toHaveTextContent(/^12% used/);
    expect(limitValue("Spark", "5h")).toHaveTextContent(/^0% used/);
    expect(limitValue("Spark", "Weekly")).toHaveTextContent(/^0% used/);
  });

  it("keeps an ordinary Codex thread unchanged when promotion fails", async () => {
    const onRefreshNavigation = vi.fn(async () => undefined);
    const setThreadAgent = vi.fn(async () => { throw new Error("Fixture runtime refresh failed."); });
    renderPanel({ desktopApi: { setThreadAgent }, pinned: true, onRefreshNavigation });
    fireEvent.click(screen.getByRole("button", { name: "Mark as Agent" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Fixture runtime refresh failed");
    expect(screen.getByRole("button", { name: "Mark as Agent" })).toBeEnabled();
    expect(onRefreshNavigation).not.toHaveBeenCalled();
  });

  it.each([false, true])("shows a queued Agent change and cancels with the applied designation (Agent: %s)", async (enabled) => {
    const setThreadAgent = vi.fn();
    const agent = enabled ? { ...DEFAULT_DESKTOP_AGENT_THREAD, name: "Custom fixture manager", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1 } : undefined;
    renderPanel({ pinned: true, desktopApi: { setThreadAgent }, thread: {
      ...baseThread, agent, agentChange: { enabled: !enabled },
    } });
    expect(screen.getByRole("status")).toHaveTextContent("queued until the current turn finishes");
    expect(screen.queryByRole("button", { name: "Mark as Agent" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(setThreadAgent).toHaveBeenCalledWith({ backend: baseThread.source, threadId: baseThread.id, agent: agent ?? null }));
  });

  it("shows a failed queued change while retaining promotion controls", () => {
    renderPanel({ pinned: true, desktopApi: { setThreadAgent: vi.fn() }, thread: {
      ...baseThread, agentChange: { enabled: true, error: "Fixture refresh failed" },
    } });
    expect(screen.getByRole("alert")).toHaveTextContent("Agent change failed: Fixture refresh failed");
    expect(screen.getByRole("button", { name: "Mark as Agent" })).toBeEnabled();
  });

  it("offers promotion for existing Codex threads", () => {
    const setThreadAgent = vi.fn();

    renderPanel({
      desktopApi: { setThreadAgent },
      pinned: true,
    });

    expect(screen.getByText(CODEX_AGENT_THREAD_CHANGE_NOTE)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Mark as Agent" }),
    ).toBeEnabled();
  });

  it("offers demotion for existing Codex Agents", () => {
    renderPanel({
      pinned: true,
      desktopApi: { setThreadAgent: vi.fn() },
      thread: {
        ...baseThread,
        agent: {
          name: "Existing Agent",
          instructionLineCount: 0,
          instructionsTooLong: false,
          updatedAt: 1,
        },
      },
    });

    expect(screen.getByText(CODEX_AGENT_THREAD_CHANGE_NOTE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear" })).toBeEnabled();
  });

  it.each(["row", "window"] as const)("routes Agent designation to the %s owner", async (surface) => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const remoteWindow = window as typeof window & { __pwragentFederationTarget?: typeof target };
    if (surface === "window") remoteWindow.__pwragentFederationTarget = target;
    const setThreadAgent = vi.fn();
    try {
      renderPanel({ pinned: true, desktopApi: { setThreadAgent }, thread: {
        ...baseThread,
        ...(surface === "row" ? { federation: { instanceLabel: "Owner", ref: { backend: baseThread.source, threadId: baseThread.id, target } } } : {}),
      } });
      fireEvent.click(screen.getByRole("button", { name: "Mark as Agent" }));
      await waitFor(() => expect(setThreadAgent).toHaveBeenCalledWith({ backend: baseThread.source, threadId: baseThread.id, agent: DEFAULT_DESKTOP_AGENT_THREAD, federationTarget: target }));
    } finally {
      delete remoteWindow.__pwragentFederationTarget;
    }
  });

  it.each(["codex", "acp:gemini"] as const)("marks an ordinary %s thread as an Agent from the context panel", async (backend) => {
    const setThreadAgent = vi.fn(async () => ({
      backend,
      threadId: "thread-1",
      agent: {
        name: DEFAULT_DESKTOP_AGENT_THREAD.name,
        instructionLineCount: 0,
        instructionsTooLong: false,
        updatedAt: 1,
      },
    }));
    const onRefreshNavigation = vi.fn(async () => undefined);

    renderPanel({
      desktopApi: { setThreadAgent },
      pinned: true,
      onRefreshNavigation,
      thread: {
        ...baseThread,
        source: backend,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Mark as Agent" }));

    await waitFor(() => expect(setThreadAgent).toHaveBeenCalledTimes(1));
    expect(setThreadAgent).toHaveBeenCalledWith({
      backend,
      threadId: "thread-1",
      agent: DEFAULT_DESKTOP_AGENT_THREAD,
    });
    expect(onRefreshNavigation).toHaveBeenCalledOnce();
  });

  it.each(["codex", "acp:gemini"] as const)("clears %s Agent metadata from the context panel", async (backend) => {
    const setThreadAgent = vi.fn(async () => ({
      backend,
      threadId: "thread-1",
    }));

    renderPanel({
      desktopApi: { setThreadAgent },
      pinned: true,
      thread: {
        ...baseThread,
        source: backend,
        agent: {
          name: "Inbox Agent",
          instructionLineCount: 0,
          instructionsTooLong: false,
          updatedAt: 1,
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));

    await waitFor(() => expect(setThreadAgent).toHaveBeenCalledTimes(1));
    expect(setThreadAgent).toHaveBeenCalledWith({
      backend,
      threadId: "thread-1",
      agent: null,
    });
  });

  it("labels Spark rate limits when Spark has usage", () => {
    renderPanel({
      activeTab: "providers",
      pinned: true,
      backends: [
        {
          ...baseBackend,
          rateLimits: baseBackend.rateLimits?.map((limit) =>
            limit.limitId === "gpt-5.3-codex-spark" && limit.windowMinutes === 300
              ? { ...limit, usedPercent: 2 }
              : limit,
          ),
        },
      ],
    });

    expect(limitValue("Spark", "5h")).toHaveTextContent(/^2% used/);
    expect(limitValue("Spark", "Weekly")).toHaveTextContent(/^0% used/);
  });

  it("renders the Edits tab empty state when no edits accumulated", () => {
    renderPanel({ activeTab: "edits", pinned: true });

    expect(
      screen.getByText(/No uncommitted file edits or unpublished commits/),
    ).toBeInTheDocument();
  });

  it("loads unpublished commits from a linked worktree without a project key", async () => {
    const listWorktreeUnpublishedCommits = vi.fn(async () => ({
      commits: [],
      totalCommits: 0,
      truncated: false,
      maxCommits: 20,
      maxFilesPerCommit: 50,
    }));

    renderPanel({
      activeTab: "edits",
      desktopApi: { listWorktreeUnpublishedCommits },
      pinned: true,
      thread: {
        ...baseThread,
        linkedDirectories: [
          {
            id: "linked-worktree",
            kind: "worktree",
            label: "PwrAgent",
            path: "/repo",
            worktreePath: "/repo/.worktrees/thread-1",
          },
        ],
      },
    });

    await waitFor(() => {
      expect(listWorktreeUnpublishedCommits).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        worktreePath: "/repo/.worktrees/thread-1",
        maxCommits: 20,
        maxFilesPerCommit: 50,
      });
    });
  });

  // `.unpublished-commit__toggle` is a two-row grid — "chevron subject" over
  // ".  sha" — which is what puts the chevron on the SUBJECT line instead of
  // floating it between the two lines. Grid areas only resolve for DIRECT
  // children, so wrapping subject + sha in an identity span (which is how this
  // markup originally read) silently collapses both back onto one row with no
  // other symptom. Nothing else in the suite would notice.
  it("keeps the commit toggle's chevron, subject, and sha as direct grid children", async () => {
    const listWorktreeUnpublishedCommits = vi.fn(async () => ({
      commits: [
        {
          sha: "b6f2bd748f6d69e39a0aa388060dcb118640925f",
          shortSha: "b6f2bd748",
          subject: "test(desktop): vendor ACP SDK fix fixture",
          additions: 19,
          removals: 20,
          files: [],
          totalFiles: 0,
          filesTruncated: false,
        },
      ],
      totalCommits: 1,
      truncated: false,
      maxCommits: 20,
      maxFilesPerCommit: 50,
    }));

    const { container } = renderPanel({
      activeTab: "edits",
      desktopApi: { listWorktreeUnpublishedCommits },
      pinned: true,
      thread: {
        ...baseThread,
        linkedDirectories: [
          {
            id: "linked-worktree",
            kind: "worktree",
            label: "PwrAgent",
            path: "/repo",
            worktreePath: "/repo/.worktrees/thread-1",
          },
        ],
      },
    });

    await waitFor(() => {
      expect(container.querySelector(".unpublished-commit__toggle")).not.toBeNull();
    });

    const toggle = container.querySelector(".unpublished-commit__toggle") as HTMLElement;
    const children = [...toggle.children];
    expect(children.map((child) => child.className)).toEqual([
      "live-work-rail__chevron",
      "unpublished-commit__subject",
      "unpublished-commit__sha",
    ]);
    expect(children[1]?.textContent).toBe("test(desktop): vendor ACP SDK fix fixture");
    expect(children[2]?.textContent).toBe("b6f2bd748");
  });

  it("keeps mixed-provider review usage attributed to its reviewer", () => {
    const createdAt = 1_800_000_000_000;
    const summaries: ThreadPricingSummary[] = [
      {
        backend: "acp:grok",
        cachedInputTokens: 200,
        currency: "USD",
        inputTokens: 1_000,
        outputTokens: 50,
        pricedUsageLineCount: 1,
        provider: "openai",
        reasoningOutputTokens: 10,
        threadId: "thread-1",
        totalCostMicros: 1_000_000,
        totalTokens: 1_050,
        uncachedInputTokens: 800,
        unpricedUsageLineCount: 0,
        updatedAt: createdAt,
        usageLineCount: 1,
      },
      {
        backend: "acp:grok",
        cachedInputTokens: 400,
        currency: "USD",
        inputTokens: 1_500,
        outputTokens: 100,
        pricedUsageLineCount: 1,
        provider: "xai",
        reasoningOutputTokens: 20,
        threadId: "thread-1",
        totalCostMicros: 2_000_000,
        totalTokens: 1_600,
        uncachedInputTokens: 1_100,
        unpricedUsageLineCount: 0,
        updatedAt: createdAt,
        usageLineCount: 1,
      },
    ];
    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: {
        ...baseThread,
        source: "acp:grok",
        subAgents: [
          {
            monitorId: "review:turn-review-1",
            task: "Review changes against main",
            status: "success",
            createdAt,
            updatedAt: createdAt,
            backend: "codex",
            preferredModel: "gpt-5.6-sol",
            preferredReasoningEffort: "high",
          },
        ],
      },
      pricing: {
        lines: [
          buildMonitorLine({
            backend: "acp:grok",
            createdAt,
            model: undefined,
            parentThreadId: "thread-1",
            provider: "openai",
            reasoningEffort: undefined,
            sourceItemId: "review:turn-review-1",
            totalCostMicros: 1_000_000,
            usageLineId: "openai-review-usage",
          }),
          buildMonitorLine({
            backend: "acp:grok",
            createdAt: createdAt - 1,
            model: "grok-4.5",
            parentThreadId: "thread-1",
            provider: "xai",
            sourceItemId: "turn-grok-1",
            totalCostMicros: 2_000_000,
            usageLineId: "grok-turn-usage",
          }),
        ],
        summaries,
      },
      threadPricingSummaryEnabled: true,
    });

    const summaryCard = screen.getByText("Pricing summary").closest(
      ".pricing-summary-card",
    );
    expect(summaryCard).not.toBeNull();
    const summary = within(summaryCard as HTMLElement);
    expect(summary.getByText("Spend by model")).toBeInTheDocument();
    /* Costliest first, so the row that explains the bill is the one at the
       top. The reviewer's own row carries no model of its own — its name comes
       from the sub-agent, the same chain the usage card below walks. */
    const rows = summaryCard?.querySelectorAll(".pricing-spend-row") ?? [];
    expect(rows).toHaveLength(2);
    expect(within(spendRow("grok-4.5")).getByText("xAI · 1 row")).toBeInTheDocument();
    expect(within(spendRow("grok-4.5")).getByText("$2.00")).toBeInTheDocument();
    expect(
      within(spendRow("gpt-5.6-sol")).getByText("OpenAI · 1 row"),
    ).toBeInTheDocument();
    expect(within(spendRow("gpt-5.6-sol")).getByText("$1.00")).toBeInTheDocument();
    /* The provider ids used to be printed raw, in a second list of cards that
       repeated these same three facts underneath the card. */
    expect(screen.queryByText("openai · USD")).not.toBeInTheDocument();

    const reviewUsage = screen.getByText("Review usage").closest(
      ".pricing-usage-row",
    );
    expect(reviewUsage).not.toBeNull();
    expect(within(reviewUsage as HTMLElement).getByText("OpenAI")).toBeInTheDocument();
    expect(
      within(reviewUsage as HTMLElement).getByText("gpt-5.6-sol · high"),
    ).toBeInTheDocument();
    expect(within(reviewUsage as HTMLElement).queryByText("Grok")).not.toBeInTheDocument();
  });

  it("ranks a four-provider turn by spend and subtotals only the shared provider", () => {
    /* The case the section exists for: one thread model and four reviewers on
       three other providers. The old split printed four provider lines and
       four cards repeating them, and melted the two OpenAI reviews into one
       row that could not be taken apart. */
    const createdAt = 1_800_000_000_000;
    const turnLines = [0, 1, 2, 3].map((index) =>
      buildMonitorLine({
        backend: "acp:grok",
        createdAt: createdAt - index,
        model: "grok-4.1-fast",
        provider: "xai",
        scope: "turn",
        source: "live",
        totalCostMicros: 647_500,
        usageLineId: `grok-turn-${index}`,
      }),
    );
    const reviews = [
      { cost: 1_070_000, id: "sol", model: "gpt-5.6-sol", provider: "openai" },
      { cost: 840_000, id: "terra", model: "gpt-5.6-terra", provider: "openai" },
      { cost: 210_000, id: "kimi", model: "kimi-k2.5", provider: "moonshot" },
      { cost: 140_000, id: "qwen", model: "qwen3-max", provider: "qwen" },
    ].map((review) =>
      buildMonitorLine({
        backend: "acp:grok",
        createdAt,
        model: review.model,
        parentThreadId: "thread-1",
        provider: review.provider,
        sourceItemId: `review:${review.id}`,
        totalCostMicros: review.cost,
        usageLineId: `review-${review.id}`,
      }),
    );

    renderPanel({
      activeTab: "pricing",
      pinned: true,
      thread: { ...baseThread, source: "acp:grok" },
      pricing: { lines: [...turnLines, ...reviews], summaries: [] },
      threadPricingSummaryEnabled: true,
    });

    const summaryCard = screen.getByText("Pricing summary").closest(
      ".pricing-summary-card",
    ) as HTMLElement;
    expect(
      summaryCard.querySelector(".rail-summary-card__primary"),
    ).toHaveTextContent("$4.85");
    expect(
      [...summaryCard.querySelectorAll(".pricing-spend-row__label")].map(
        (label) => label.textContent,
      ),
    ).toEqual([
      "grok-4.1-fast",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "kimi-k2.5",
      "qwen3-max",
    ]);
    /* Only OpenAI ran two models, so it is the only provider whose subtotal is
       not already a row of its own. */
    const heads = [...summaryCard.querySelectorAll(".pricing-spend-group__head")];
    expect(heads).toHaveLength(1);
    expect(heads[0]).toHaveTextContent("OpenAI$1.91 · 2 rows");
    expect(
      within(spendRow("grok-4.1-fast")).getByText("xAI · 4 rows"),
    ).toBeInTheDocument();
    expect(
      within(spendRow("qwen3-max")).getByText("Qwen · 1 row"),
    ).toBeInTheDocument();
  });

  it("renders accumulated edit groups on the Edits tab and toggles the dock", () => {
    const groups = collectEditedFileGroups({
      entries: [
        {
          type: "activity",
          id: "live-diff-turn-1",
          summary: "Edited 1 file, +2, -0",
          details: [
            {
              id: "detail-1",
              kind: "write",
              label: "Update a.ts",
              path: "/repo/src/a.ts",
              fileDiff: {
                kind: "update",
                additions: 2,
                removals: 0,
                diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +1,2 @@\n+x\n+y\n",
              },
            },
          ],
          turn: { id: "turn-1" },
        },
      ],
    });
    const onEditedFilesDockChange = vi.fn();
    renderPanel({
      activeTab: "edits",
      pinned: true,
      editedFileGroups: groups,
      editedFilesDock: "sidebar",
      onEditedFilesDockChange,
    });

    expect(screen.getByRole("heading", { level: 3, name: "Edits" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Update a\.ts/ }),
    ).toBeInTheDocument();

    // Docked to the sidebar → the toggle offers to restore the
    // above-composer copy.
    fireEvent.click(screen.getByRole("button", { name: "Show above composer" }));
    expect(onEditedFilesDockChange).toHaveBeenCalledWith("above");
  });
});

describe("ThreadContextPanel Decisions tab", () => {
  const emptyRail = { decisions: [], batches: [], now: 1_800_000_000_000 };
  const railWithDecision = {
    ...emptyRail,
    decisions: [{
      decisionId: "dec_1",
      name: "triage_relevance",
      version: 2,
      scope: "thread" as const,
      provider: "openai" as const,
      providerDisabled: false,
      questions: [{ type: "predicate" as const, name: "relevant" }],
      inputSchema: { type: "object", properties: { title: { type: "string" } } },
    }],
  };

  // Rule: the tab shows on every thread this machine owns, whether or not
  // it has used decisions: it is where the operator finds the feature and
  // sets up a provider. It sits right after Pricing, and a closed tab
  // reads nothing.
  it("shows on a thread that has never used decisions, after Pricing, without reading while closed", async () => {
    const readDecisionsRail = vi.fn(async () => emptyRail);
    renderPanel({ desktopApi: { readDecisionsRail } });
    const tab = await screen.findByRole("tab", { name: "Decisions" });
    const names = screen.getAllByRole("tab").map((element) => element.getAttribute("aria-label") ?? element.textContent);
    expect(names.indexOf("Decisions")).toBe(names.indexOf("Pricing") + 1);
    expect(tab).toBeInTheDocument();
    expect(readDecisionsRail).not.toHaveBeenCalled();
  });

  it("opens on a thread with no decisions and reads it", async () => {
    const readDecisionsRail = vi.fn(async () => emptyRail);
    renderPanel({ activeTab: "decisions", pinned: true, desktopApi: { readDecisionsRail } });
    await waitFor(() => expect(readDecisionsRail).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1" }));
    expect(screen.getByRole("tab", { name: "Decisions" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Decisions" })).toBeInTheDocument();
  });

  // Rule: with no sub-agent card to watch, the tab learns a batch moved
  // from the owner's announcement for this thread, and only this thread.
  it("reads again when the owner announces one of this thread's batches", async () => {
    const readDecisionsRail = vi.fn(async () => railWithDecision);
    let listener: ((event: { backend: string; notification: unknown }) => void) | undefined;
    const onAgentEvent = vi.fn((next: typeof listener) => {
      listener = next;
      return () => { listener = undefined; };
    });
    renderPanel({ activeTab: "decisions", pinned: true, desktopApi: { readDecisionsRail, onAgentEvent } as never });
    await waitFor(() => expect(readDecisionsRail).toHaveBeenCalledTimes(1));
    const announce = (threadId: string) => act(() => listener?.({
      backend: "codex",
      notification: { method: "thread/decisionBatches/updated", params: { threadId, batchId: "batch_1", status: "running" } },
    }));
    announce("thread-other");
    expect(readDecisionsRail).toHaveBeenCalledTimes(1);
    announce("thread-1");
    await waitFor(() => expect(readDecisionsRail).toHaveBeenCalledTimes(2));
  });

  it("never asks for a thread another instance owns", () => {
    const readDecisionsRail = vi.fn(async () => railWithDecision);
    renderPanel({
      desktopApi: { readDecisionsRail },
      thread: {
        ...baseThread,
        federation: {
          ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "thread-1" },
          instanceLabel: "Laptop",
          peerStatus: "connected",
          capabilities: [],
        },
      } as NavigationThreadSummary,
    });
    expect(screen.queryByRole("tab", { name: "Decisions" })).not.toBeInTheDocument();
    expect(readDecisionsRail).not.toHaveBeenCalled();
  });

  it("memoizes the Sub-agents panel thread snapshot across unrelated context-panel updates", () => {
    const subAgents: ThreadSubAgentSummary[] = [
      {
        monitorId: "acp-native:call-1",
        task: "Audit streaming parser complexity",
        displayTitle: "Parser Auditor",
        agentName: "Parser Auditor",
        agentRole: "research",
        status: "running",
        backend: "acp:antigravity",
        createdAt: 1_800_000_000_000,
        updatedAt: 1_800_000_000_000,
      },
    ];
    const threadWithSubAgents: NavigationThreadSummary = {
      ...baseThread,
      source: "acp:antigravity",
      id: "thread-ag-memo",
      title: "Audit: Transcript UX",
      subAgents,
    };
    const statusSpy = vi.spyOn(subAgentFormatting, "subAgentStatusLabel");
    const { rerender } = renderPanel({
      activeTab: "subagents",
      pinned: true,
      thread: threadWithSubAgents,
      initialLoadDurationMs: 120,
    });
    expect(screen.getByText("Parser Auditor")).toBeInTheDocument();
    statusSpy.mockClear();

    // Unrelated prop updates on ThreadContextPanel must not recreate the
    // thread object passed to memoized SubAgentsPanel.
    rerender(
      <ThreadContextPanel
        activeTab="subagents"
        activeTurnId="turn-2"
        backends={[baseBackend]}
        initialLoadDurationMs={180}
        pinned
        thread={threadWithSubAgents}
        onActiveTabChange={() => undefined}
      />,
    );
    expect(statusSpy).not.toHaveBeenCalled();
  });
});

describe("ThreadContextPanel Details render work", () => {
  // The rail renders on every streamed delta, with a fresh controls object
  // each time. A delta that changes none of the rail's inputs walked every
  // tracked project for Attach folder, twice, and every edit group for the
  // Changes count: tracked projects × deltas across a turn.
  it("rereads neither tracked projects nor edit groups on a delta that changes neither", () => {
    const reads = { paths: 0, groups: 0 };
    const directories = Array.from({ length: 20 }, (_, index) => {
      const path = `/Users/fixture-user/github/project-${index}`;
      return {
        key: `project-${index}`,
        kind: "directory" as const,
        label: `project-${index}`,
        get path() {
          reads.paths += 1;
          return path;
        },
      };
    });
    const details = [{ id: "file-1", path: "src/a.ts" }, { id: "file-2", path: "src/b.ts" }];
    const groups = [{
      id: "group-1",
      get details() {
        reads.groups += 1;
        return details;
      },
    }] as unknown as NonNullable<ComponentProps<typeof ThreadContextPanel>["editedFileGroups"]>;
    const thread: NavigationThreadSummary = {
      ...baseThread,
      projectKey: "/Users/fixture-user/github/project-0",
      linkedDirectories: [
        { id: "dir-0", kind: "local", label: "project-0", path: "/Users/fixture-user/github/project-0" },
      ],
    };
    const desktopApi = {
      pickDirectoryFromDisk: vi.fn(async () => undefined),
      attachDirectoryToThread: vi.fn(),
    } as unknown as ComponentProps<typeof ThreadContextPanel>["desktopApi"];
    const panelAt = (tick: number) => (
      <ThreadContextPanel
        activeTab="info"
        backends={[baseBackend]}
        desktopApi={desktopApi}
        editedFileGroups={groups}
        initialLoadDurationMs={tick}
        pinned
        thread={thread}
        onActiveTabChange={() => undefined}
        detailsControls={{ machineLabel: "This machine", directories }}
      />
    );
    const { rerender } = render(panelAt(0));
    const segments = screen.getByRole("tablist", { name: "Details" });
    expect(within(segments).getByRole("tab", { name: /^Changes/ })).toHaveTextContent("2");
    reads.paths = 0;
    reads.groups = 0;

    for (let tick = 1; tick <= 3; tick += 1) rerender(panelAt(tick));

    expect(reads).toEqual({ paths: 0, groups: 0 });
    expect(within(segments).getByRole("tab", { name: /^Changes/ })).toHaveTextContent("2");
  });
});

describe("ThreadContextPanel Details navigation", () => {
  const worktreeThread: NavigationThreadSummary = {
    ...baseThread,
    projectKey: "/Users/fixture-user/github/widgets/.worktrees/fix",
    linkedDirectories: [{
      id: "widgets-worktree",
      kind: "worktree",
      label: "widgets",
      path: "/Users/fixture-user/github/widgets",
      worktreePath: "/Users/fixture-user/github/widgets/.worktrees/fix",
    }],
  };

  // Jobs is stored as "actions", whose old tab named Commands. Picking Jobs
  // scrolled to Commands, past the running sub-agents drawn above it.
  it("opens a picked segment at the top, and scrolls only for a reveal from elsewhere", () => {
    const scrolled: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this);
    };
    try {
      const thread: NavigationThreadSummary = {
        ...baseThread,
        activeSubAgents: [{ monitorId: "m1", task: "Audit", status: "running", createdAt: 1, updatedAt: 1 }],
      };
      const onActiveTabChange = vi.fn<(tab: ContextTabId) => void>();
      const panelAt = (activeTab: ContextTabId) => (
        <ThreadContextPanel activeTab={activeTab} backends={[baseBackend]} pinned thread={thread}
          onActiveTabChange={onActiveTabChange} />
      );
      const { rerender } = render(panelAt("info"));
      fireEvent.click(within(screen.getByRole("tablist", { name: "Details" })).getByRole("tab", { name: /^Jobs/ }));
      expect(onActiveTabChange).toHaveBeenLastCalledWith("actions");
      rerender(panelAt("actions"));
      expect(scrolled).toEqual([]);

      // A sub-agent chip asks for its section.
      rerender(panelAt("subagents"));
      expect(scrolled).toEqual([document.querySelector('[data-details-section="subagents"]')]);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  // Star Map draws a context card per thread, several at once.
  it("labels each Details panel by its own segment when two rails are drawn", () => {
    render(
      <>
        <ThreadContextPanel activeTab="info" backends={[baseBackend]} pinned thread={baseThread}
          onActiveTabChange={() => undefined} />
        <ThreadContextPanel activeTab="info" backends={[baseBackend]} pinned thread={{ ...baseThread, id: "thread-2" }}
          onActiveTabChange={() => undefined} />
      </>,
    );
    const strips = screen.getAllByRole("tablist", { name: "Details" });
    expect(strips).toHaveLength(2);
    for (const strip of strips) {
      const tab = within(strip).getByRole("tab", { name: "Thread" });
      const panel = document.getElementById(tab.getAttribute("aria-controls")!);
      expect(panel).toBe(strip.closest(".details-panel")?.querySelector('[role="tabpanel"]'));
      expect(panel).toHaveAttribute("aria-labelledby", tab.id);
    }
  });

  // The composer answers a handoff request and refuses one it would not
  // offer, such as while a queued send is pending; the click did nothing.
  it("offers only the handoffs the composer would open now", () => {
    const onRequestWorkspaceHandoff = vi.fn();
    render(
      <ThreadContextPanel activeTab="info" backends={[baseBackend]} pinned thread={worktreeThread}
        onActiveTabChange={() => undefined}
        detailsControls={{
          machineLabel: "This machine",
          onRequestWorkspaceHandoff,
          workspaceHandoffAvailability: { project: false, workspace: true },
        }} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Folder actions for widgets" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Move to Project" }))
      .toHaveAttribute("aria-disabled", "true");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Move to Project" }));
    expect(onRequestWorkspaceHandoff).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Handoff to Local" }));
    expect(onRequestWorkspaceHandoff).toHaveBeenCalledExactlyOnceWith("worktree-to-local");
  });

  it("appends + to the Details cost when Antigravity sub-agents are omitted upstream", () => {
    const summary = {
      backend: "acp:antigravity",
      cachedInputTokens: 600_000,
      currency: "USD",
      inputTokens: 900_000,
      omittedSubAgentCount: 2,
      outputTokens: 24_000,
      pricedUsageLineCount: 1,
      provider: "google",
      reasoningOutputTokens: 10_000,
      threadId: "thread-1",
      totalCostMicros: 1_367_000,
      totalTokens: 924_000,
      uncachedInputTokens: 300_000,
      unpricedUsageLineCount: 0,
      updatedAt: 1_000,
      usageLineCount: 1,
    };
    const { rerender } = render(
      <ThreadContextPanel
        activeTab="info"
        backends={[baseBackend]}
        pinned
        pricing={{ lines: [], summaries: [summary] }}
        thread={{ ...baseThread, source: "acp:antigravity" }}
        onActiveTabChange={() => undefined}
      />,
    );
    expect(screen.getByText("$1.37+")).toBeInTheDocument();

    const { omittedSubAgentCount: _omitted, ...completeSummary } = summary;
    rerender(
      <ThreadContextPanel
        activeTab="info"
        backends={[baseBackend]}
        pinned
        pricing={{ lines: [], summaries: [completeSummary] }}
        thread={{ ...baseThread, source: "acp:antigravity" }}
        onActiveTabChange={() => undefined}
      />,
    );
    expect(screen.getByText("$1.37")).toBeInTheDocument();
    expect(screen.queryByText("$1.37+")).toBeNull();

    // Also honors top-level pricing.omittedSubAgentCount even when individual summaries omit it.
    rerender(
      <ThreadContextPanel
        activeTab="info"
        backends={[baseBackend]}
        pinned
        pricing={{ lines: [], omittedSubAgentCount: 1, summaries: [completeSummary] }}
        thread={{ ...baseThread, source: "acp:antigravity" }}
        onActiveTabChange={() => undefined}
      />,
    );
    expect(screen.getByText("$1.37+")).toBeInTheDocument();
  });
});

describe("unpinned rail holds (model)", () => {
  // The rail hides once the pointer leaves it, except while something it
  // opened sits outside it: a folder or branch menu, or a PR chip's card.
  // Menus and the card hold on separate channels, so neither's closing
  // releases the other.
  type RailCommand = "reveal" | "openMenu" | "closeMenu" | "openCard" | "closeCard" | "leave" | "enter";
  const railCommand = fc.constantFrom<RailCommand>("reveal", "openMenu", "closeMenu", "openCard", "closeCard", "leave", "enter");
  const RAIL_PR = {
    provider: "github.com", org: "acme", repo: "orbit", number: 12,
    url: "https://github.com/acme/orbit/pull/12",
    state: "passing", checkState: "passing", lifecycleState: "open", reviewState: "ready_for_review",
  } as const;

  async function replayRail(commands: RailCommand[]): Promise<void> {
    vi.useFakeTimers();
    try {
      renderPanel({
        thread: {
          ...baseThread,
          linkedDirectories: [{ id: "/fixture/orbit", kind: "local", label: "orbit", path: "/fixture/orbit" }],
          prs: [RAIL_PR],
        },
      });
      const rail = screen.getByLabelText("Thread context");
      mockRailRect(rail);
      const revealed = () => screen.queryByText(REVEALED_SIGNAL) !== null;
      const menu = () => document.querySelector("[role='menu']");
      const card = () => document.querySelector(".pr-status-card");
      const chip = () => document.querySelector<HTMLElement>(`[data-pr-url="${RAIL_PR.url}"]`);
      for (const [step, command] of commands.entries()) {
        if (command === "reveal") {
          if (revealed()) continue;
          fireEvent.mouseEnter(rail, { clientX: 980, clientY: 120 });
          fireEvent.mouseMove(document, { clientX: 980, clientY: 120 });
          await advanceHoverRevealDelay();
        } else if (command === "openMenu") {
          if (!revealed() || menu()) continue;
          fireEvent.click(screen.getByRole("button", { name: "Folder actions for orbit" }));
        } else if (command === "closeMenu") {
          const open = menu();
          if (!open) continue;
          fireEvent.keyDown(open, { key: "Escape" });
        } else if (command === "openCard") {
          const target = chip();
          if (!revealed() || !target || card()) continue;
          fireEvent.focus(target);
        } else if (command === "closeCard") {
          const target = chip();
          if (!target || !card()) continue;
          fireEvent.blur(target);
        } else if (command === "enter") {
          fireEvent.mouseMove(document, { clientX: 900, clientY: 200 });
        } else {
          const held = { menu: menu() !== null, card: card() !== null };
          fireEvent.mouseMove(document, { clientX: 500, clientY: 380 });
          await act(async () => {
            await vi.advanceTimersByTimeAsync(301);
          });
          const wasHeld = held.menu || held.card;
          expect({ step, command, held, revealed: revealed(), menu: menu() !== null, card: card() !== null })
            .toEqual({ step, command, held, revealed: wasHeld, menu: held.menu, card: held.card });
        }
      }
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  }

  // Shrunk from the model against the shared single hold: the card closing
  // under an open folder menu released the rail, and the menu went with it.
  it("keeps holding for a menu opened over an open PR card after the card closes", async () => {
    await replayRail(["reveal", "openCard", "openMenu", "closeCard", "leave"]);
  });

  it("holds the rail exactly while a menu or a PR card is open", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(railCommand, { minLength: 1, maxLength: 16, size: "max" }), replayRail),
      { numRuns: 5 },
    );
  });
});
