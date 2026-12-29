import { memo } from "react";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  beginNativeDragInteraction,
  endNativeDragInteraction,
} from "../../../lib/native-drag-interaction";
import {
  ContextMoonPreferencesProvider,
  useEffectiveAutoCompactionRules,
} from "../../../lib/context-moon-preferences";
import { HOVER_CARD_SWAP_REST_MS } from "../../../lib/hover-card-bridge";
import { NavigationContextWindows } from "../../../lib/navigation-context-windows";
import { POINTER_AIM_SETTLE_MS } from "../../../lib/pointer-aim";
import { HOVER_TRANSITION_GRACE_MS } from "../../../lib/useHoverTransitionGrace";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { OperatorWaitsContext } from "../../operator-requests/useOperatorRequests";
import { ThreadTodoRevealContext } from "../../thread-todos/thread-todo-reveal";
import { ThreadDependencyIndicatorsContext } from "../../thread-dependencies/useThreadDependencyIndicators";
import type { ThreadQueuedMessageState } from "../../../lib/useThreadQueuedMessageIndicators";
import * as threadInfo from "../../thread-detail/thread-info";
import { ThreadTodoCountsContext } from "../../thread-todos/useThreadTodos";
import { PROJECT_CARD_HOVER_DELAY_MS } from "../ProjectHeaderCard";

/** Thread rows read by the archive-group count: the walk over the whole list. */
const archiveWalk = { rows: 0 };

vi.mock("../archive-group-counts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../archive-group-counts")>();
  return {
    ...original,
    countArchiveGroup: (...args: Parameters<typeof original.countArchiveGroup>) => {
      archiveWalk.rows += args[1].length;
      return original.countArchiveGroup(...args);
    },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as { pwragent?: unknown }).pwragent;
});

beforeEach(() => {
  vi.useFakeTimers();
  mockSidebarLayout();
});

function pr(number: number): PrSummary {
  return {
    provider: "github.com",
    number,
    org: "acme",
    repo: "orbit",
    url: `https://github.com/acme/orbit/pull/${number}`,
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
  };
}

function thread(id: string, overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: 1,
    updatedAt: 1,
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [],
    ...overrides,
  };
}

const CODEX_BACKEND = {
  kind: "codex",
  label: "Codex",
  available: true,
  methods: [],
  capabilities: { archiveThread: true, interruptTurn: true },
  executionModes: [],
} as unknown as BackendSummary;

const APPLICATIONS = {
  editors: [
    { id: "vscode", kind: "editor", name: "VS Code", source: "discovered", canOpenWorkspace: true },
    { id: "cursor", kind: "editor", name: "Cursor", source: "discovered", canOpenWorkspace: true },
  ],
  terminals: [{ id: "ghostty", kind: "terminal", name: "Ghostty", source: "discovered", canOpenWorkspace: true }],
  preferredEditorId: { value: "vscode", source: "default" },
  preferredTerminalId: { value: "ghostty", source: "default" },
} as unknown as DesktopApplicationsSnapshot;

/**
 * The 440px sidebar (project index shown) with every row along its width
 * and the card beside it, 10px past its edge: the layout the card is built
 * for. jsdom has no layout, so this is what `cardIsBesideSidebar` reads.
 */
function mockSidebarLayout(): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("sidebar")) return new DOMRect(0, 0, 440, 900);
    if (this.classList.contains("pr-status-card")) return new DOMRect(450, 100, 312, 320);
    if (this.classList.contains("tooltip-hover-bridge")) return new DOMRect(440, 100, 10, 320);
    return new DOMRect(8, 120, 424, 56);
  });
}

type SidebarParams = {
  threads: NavigationThreadSummary[];
  backends?: BackendSummary[];
  remoteBackends?: ReadonlyMap<string, readonly BackendSummary[]>;
  onStopThread?: (thread: NavigationThreadSummary) => Promise<void>;
  onArchiveThread?: (thread: NavigationThreadSummary) => Promise<void>;
  onMarkThreadsSeen?: (threads: NavigationThreadSummary[]) => Promise<void>;
  onSetThreadPin?: (thread: NavigationThreadSummary, pinned: boolean) => Promise<void>;
  onRevealPath?: (path: string, label: string) => void;
  onRequestComposerFocus?: (origin: HTMLElement) => void;
  onSelectThread?: (thread: NavigationThreadSummary) => void;
  onOpenThreadTerminal?: (threadKey: string, cwd?: string, remote?: unknown) => void;
  applications?: DesktopApplicationsSnapshot;
  contextWindows?: NavigationContextWindows;
  selectedItemKey?: string;
  readOpenThreadContext?: () => { threadKey: string; totalTokens: number; modelContextWindow: number };
  draftThreadKeys?: Record<string, boolean>;
  queuedMessageThreadKeys?: Record<string, ThreadQueuedMessageState>;
  thinkingThreadKeys?: Record<string, boolean>;
};

function renderSidebar(params: SidebarParams) {
  return render(sidebarElement(params));
}

function sidebarElement(params: SidebarParams) {
  return (
    <Sidebar
      backends={params.backends ?? [CODEX_BACKEND]}
      remoteBackends={params.remoteBackends}
      browseMode="inbox"
      directories={[]}
      inboxThreads={params.threads}
      loading={false}
      threads={params.threads}
      localApplications={params.applications}
      contextWindows={params.contextWindows}
      selectedItemKey={params.selectedItemKey}
      readOpenThreadContext={params.readOpenThreadContext}
      draftThreadKeys={params.draftThreadKeys}
      queuedMessageThreadKeys={params.queuedMessageThreadKeys}
      thinkingThreadKeys={params.thinkingThreadKeys}
      localMachineLabel="Studio-Mac"
      platform="darwin"
      onBrowseModeChange={() => undefined}
      onStopThread={params.onStopThread}
      onArchiveThread={params.onArchiveThread}
      onCreateThread={async () => undefined}
      onMarkThreadsSeen={params.onMarkThreadsSeen}
      onOpenLaunchpad={async () => undefined}
      onRevealPath={params.onRevealPath}
      onRequestComposerFocus={params.onRequestComposerFocus}
      onSelectThread={params.onSelectThread ?? (() => undefined)}
      onOpenThreadTerminal={params.onOpenThreadTerminal}
      onSetThreadPin={params.onSetThreadPin}
    />
  );
}

function row(id: string): HTMLElement {
  const shell = document.querySelector<HTMLElement>(`.thread-row-shell[data-thread-key="codex:${id}"]`);
  if (!shell) throw new Error(`No row for ${id}`);
  return shell.querySelector<HTMLElement>(".thread-row")!;
}

function rowTitle(id: string): HTMLElement {
  return row(id).querySelector<HTMLElement>(".thread-row__title")!;
}

/**
 * The pointer moves from `from` to `to`, as the browser reports it: a
 * `mouseout` naming where it went, then a `mouseover` naming where it came
 * from. Never `mouseEnter`, which re-enters the whole ancestry and hides a
 * leave between the two.
 */
function move(from: Element, to: Element): void {
  fireEvent.mouseOut(from, { relatedTarget: to });
  fireEvent.mouseOver(to, { relatedTarget: from });
}

/** To another row, resting there long enough for the card to follow. */
function moveAndRest(from: Element, to: Element): void {
  move(from, to);
  act(() => vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS));
}

function card(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".sidebar-thread-card");
}

function hoverOpen(id: string): HTMLElement {
  move(document.querySelector(".sidebar")!, rowTitle(id));
  act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
  const shown = card();
  if (!shown) throw new Error("The card did not open");
  return shown;
}

describe("sidebar thread card", () => {
  it("opens after the project card's hover delay, with the row's facts", () => {
    renderSidebar({
      threads: [thread("a", {
        gitBranch: "fix/table-header",
        model: "gpt-6",
        reasoningEffort: "high",
        linkedDirectories: [{ id: "d", label: "PwrAgnt", path: "/src/PwrAgnt", kind: "local" }],
      })],
    });
    move(document.querySelector(".sidebar")!, rowTitle("a"));
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS - 1));
    expect(card()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    const shown = card()!;
    expect(shown).toHaveTextContent("Thread a");
    expect(shown).toHaveTextContent("Idle · Codex");
    expect(shown).toHaveTextContent("PwrAgnt");
    expect(shown).toHaveTextContent("Studio-Mac");
    expect(shown).toHaveTextContent("this machine");
    expect(shown).toHaveTextContent("fix/table-header");
    expect(shown).toHaveTextContent("gpt-6 · high");
    expect(shown).not.toHaveTextContent("Context");
  });

  it.each([
    ["other", { totalTokens: 250, modelContextWindow: 1_000 }, "25%"],
    ["open", { totalTokens: 250, modelContextWindow: 1_000 }, "25%"],
    ["open", undefined, "60%"],
    ["other", undefined, undefined],
  ] as const)("uses the row's own context or its matching open session (%s, %j)", (id, contextWindow, percent) => {
    renderSidebar({
      threads: ["open", "other"].map((key) => thread(key, key === id ? { contextWindow } : {})),
      selectedItemKey: "codex:open",
      readOpenThreadContext: () => ({ threadKey: "codex:open", totalTokens: 600, modelContextWindow: 1_000 }),
    });
    const shown = hoverOpen(id);
    if (percent) {
      expect(shown).toHaveTextContent(percent);
      expect(shown.querySelector(".thread-info-card__context-used")).toHaveStyle({ width: percent });
    } else {
      expect(shown).not.toHaveTextContent("Context");
    }
  });

  it("turns a check-in due while the card stays open", () => {
    const at = Date.now() + 5 * 60_000;
    renderSidebar({ threads: [thread("alpha", { scheduledReturn: { at, recurring: false, waiting: true } })] });
    const fact = () => hoverCard.querySelector("[data-fact='checkIn']")?.textContent;
    const hoverCard = hoverOpen("alpha");
    expect(fact()).toMatch(/^Check-in around /);
    act(() => { vi.advanceTimersByTime(5 * 60_000); });
    expect(fact()).toMatch(/^Check-in due since /);
  });

  it("updates a visible meter only for the hovered identity and reads earlier events on open", () => {
    const contextWindows = new NavigationContextWindows();
    const observe = (id: string, usedTokens: number) => act(() => contextWindows.observe(`codex:${id}`, "codex", {
      method: "thread/contextWindow/updated", params: { threadId: id, usedTokens, modelContextWindow: 100 },
    }));
    renderSidebar({ threads: [thread("a"), thread("b")], selectedItemKey: "codex:b", contextWindows });
    observe("a", 25);
    const shown = hoverOpen("a");
    expect(shown).toHaveTextContent("25%");
    observe("b", 80);
    expect(shown).toHaveTextContent("25%");
    observe("a", 60);
    expect(shown.querySelector(".thread-info-card__context-used")).toHaveStyle({ width: "60%" });
  });

  it("measures a local Antigravity Gemini thread against its auto-compaction budget instead of the raw 1M window", () => {
    renderSidebar({
      threads: [thread("gemini", {
        source: "acp:antigravity",
        model: "gemini-4-neon",
        contextWindow: { totalTokens: 217_300, modelContextWindow: 1_048_576 },
      })],
    });
    const shell = document.querySelector<HTMLElement>(`.thread-row-shell[data-thread-key="acp:antigravity:gemini"]`)!;
    move(document.querySelector(".sidebar")!, shell.querySelector<HTMLElement>(".thread-row__title")!);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    const shown = card()!;
    expect(shown).toHaveTextContent("Context 217k of 512k");
    expect(shown).toHaveTextContent("42%");
    expect(shown.querySelector(".thread-info-card__context-mark")).toHaveStyle({ left: "80%" });
  });

  it("respects saved auto-compaction overrides and leaves remote peer threads on their reported window", () => {
    const geminiThread = thread("gemini", {
      source: "acp:antigravity",
      model: "gemini-4-neon",
      contextWindow: { totalTokens: 217_300, modelContextWindow: 1_048_576 },
    });
    const { unmount } = render(
      <ContextMoonPreferencesProvider
        style="wax"
        autoCompactionRules={[{ provider: "acp:antigravity", model: "gemini-*", enabled: false }]}
      >
        {sidebarElement({ threads: [geminiThread] })}
      </ContextMoonPreferencesProvider>,
    );
    const disabledShell = document.querySelector<HTMLElement>(`.thread-row-shell[data-thread-key="acp:antigravity:gemini"]`)!;
    move(document.querySelector(".sidebar")!, disabledShell.querySelector<HTMLElement>(".thread-row__title")!);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()!).toHaveTextContent("Context 217k of 1M");
    expect(card()!).toHaveTextContent("21%");
    expect(card()!.querySelector(".thread-info-card__context-mark")).toBeNull();
    unmount();

    renderSidebar({
      threads: [thread("remote-gemini", {
        source: "acp:antigravity",
        model: "gemini-4-neon",
        contextWindow: { totalTokens: 217_300, modelContextWindow: 1_048_576 },
        federation: {
          ref: {
            target: { scope: "remote", instanceId: "peer-1" },
            backend: "acp:antigravity",
            threadId: "remote-gemini",
          },
          instanceLabel: "Remote-Mac",
        },
      })],
    });
    const remoteShell = document.querySelector<HTMLElement>(`.thread-row-shell[data-thread-key="remote:peer-1:acp:antigravity:remote-gemini"]`)!;
    move(document.querySelector(".sidebar")!, remoteShell.querySelector<HTMLElement>(".thread-row__title")!);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()!).toHaveTextContent("Context 217k of 1M");
    expect(card()!).toHaveTextContent("21%");
    expect(card()!.querySelector(".thread-info-card__context-mark")).toBeNull();
  });

  it("keeps ContextMoonPreferencesProvider stable across structurally identical settings refreshes", () => {
    let consumerRenders = 0;
    let savedRuleCount = 0;
    const Consumer = memo(function Consumer() {
      const rules = useEffectiveAutoCompactionRules();
      consumerRenders += 1;
      savedRuleCount = rules.filter((rule) => rule.source === "settings").length;
      return null;
    });
    const stableChild = <Consumer />;
    const makeSavedRules = () => Array.from({ length: 10 }, (_, i) => ({
      provider: "codex",
      model: `gpt-${i}-*`,
      enabled: true,
      contextWindowTokens: 256_000,
      compactAtPercent: 80,
    }));
    const { rerender } = render(
      <ContextMoonPreferencesProvider style="wax" autoCompactionRules={makeSavedRules()}>
        {stableChild}
      </ContextMoonPreferencesProvider>,
    );
    expect(consumerRenders).toBe(1);
    expect(savedRuleCount).toBe(10);

    const stringifySpy = vi.spyOn(JSON, "stringify");
    for (let i = 0; i < 20; i += 1) {
      rerender(
        <ContextMoonPreferencesProvider style="wax" autoCompactionRules={makeSavedRules()}>
          {stableChild}
        </ContextMoonPreferencesProvider>,
      );
    }
    // Structurally identical cloned snapshots must not re-render consumers or re-normalize rules.
    expect(consumerRenders).toBe(1);
    expect(stringifySpy).toHaveBeenCalledTimes(0);

    // An actual rule change propagates immediately.
    rerender(
      <ContextMoonPreferencesProvider
        style="wax"
        autoCompactionRules={[...makeSavedRules(), { provider: "claude", model: "*", enabled: true }]}
      >
        {stableChild}
      </ContextMoonPreferencesProvider>,
    );
    expect(consumerRenders).toBe(2);
    expect(savedRuleCount).toBe(11);
  });

  it("opens at once on keyboard focus, and not on a click's or a script's focus", () => {
    renderSidebar({ threads: [thread("a"), thread("b")] });
    const open = row("a").querySelector<HTMLElement>(".thread-row__open")!;
    fireEvent.keyDown(open, { key: "ArrowDown" });
    fireEvent.pointerDown(open);
    fireEvent.focusIn(open);
    expect(card()).toBeNull();
    // Escape out of a rename hands focus back to the row: not an arrival.
    fireEvent.keyDown(open, { key: "Escape" });
    fireEvent.focusIn(open);
    expect(card()).toBeNull();
    fireEvent.focusOut(open);
    const next = row("b").querySelector<HTMLElement>(".thread-row__open")!;
    fireEvent.keyDown(open, { key: "ArrowDown" });
    fireEvent.focusIn(next);
    expect(card()).toHaveTextContent("Thread b");
    fireEvent.focusOut(next, { relatedTarget: document.body });
    expect(card()).toBeNull();
  });

  it("dismisses the keyboard-opened thread card before Escape hands off row focus", () => {
    const onRequestComposerFocus = vi.fn();
    renderSidebar({ threads: [thread("a")], selectedItemKey: "codex:a", onRequestComposerFocus });
    const open = screen.getByRole("button", { name: "Thread a" });
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => open.focus());
    expect(card()).toHaveTextContent("Thread a");

    fireEvent.keyDown(open, { key: "Escape" });
    act(() => vi.advanceTimersByTime(0));
    expect(card()).toBeNull();
    expect(open).toHaveFocus();
    expect(onRequestComposerFocus).not.toHaveBeenCalled();

    fireEvent.keyDown(open, { key: "Escape" });
    act(() => vi.advanceTimersByTime(0));
    expect(onRequestComposerFocus).toHaveBeenCalledExactlyOnceWith(open);
  });

  // Oracle: the card is enterable. From a row, the pointer may cross the
  // row's own chips and any number of the rows below on its way out of the
  // sidebar. The card stays up throughout and moves to a row only once the
  // pointer has rested there for the swap rest; the bridge across the gap
  // then lands on the card, which stays.
  it("stays open across the next rows, the row's own PR chip, and the gap", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 3 }), { maxLength: 3 }),
      fc.boolean(),
      // Under the PR chip's own hover delay, so crossing it never opens its card.
      fc.array(fc.integer({ min: 0, max: TOOLTIP_HOVER_DELAY_MS - 50 }), { minLength: 8, maxLength: 8 }),
      (crossed, viaChip, dwell) => {
        mockSidebarLayout();
        const ids = ["a", "b", "c", "d"];
        const { unmount } = renderSidebar({
          threads: ids.map((id, index) => thread(id, { updatedAt: 10 - index, prs: [pr(100 + index)] })),
        });
        try {
          hoverOpen("a");
          const hops: Element[] = [rowTitle("a")];
          if (viaChip) hops.push(row("a").querySelector("[data-pr-chip]")!, rowTitle("a"));
          for (const index of crossed) hops.push(rowTitle(ids[index]!));
          const shown = card()!;
          hops.push(shown.querySelector(".tooltip-hover-bridge")!, shown);
          // The row the card is about: it follows the pointer to a row only
          // after the pointer has stayed on that row for the swap rest.
          let about = "codex:a";
          let onRow: string | null = "codex:a";
          let restedFor = 0;
          for (let index = 1; index < hops.length; index += 1) {
            const next = hops[index]!.closest(".thread-row-shell")?.getAttribute("data-thread-key") ?? null;
            if (next !== onRow) restedFor = 0;
            onRow = next;
            move(hops[index - 1]!, hops[index]!);
            act(() => vi.advanceTimersByTime(dwell[index - 1]!));
            restedFor += dwell[index - 1]!;
            if (onRow && restedFor >= HOVER_CARD_SWAP_REST_MS) about = onRow;
            expect(card()).not.toBeNull();
          }
          act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
          expect(card()).toHaveTextContent(`Thread ${about.replace("codex:", "")}`);
          // Only one sidebar card: crossing the PR chip did not open its own.
          expect(document.querySelectorAll(".pr-status-card")).toHaveLength(1);
        } finally {
          unmount();
          vi.restoreAllMocks();
        }
      },
    ), {
      // A rendered fixture: the budget is 5 generated routes plus the named
      // ones below. The bridge rule itself is a pure property in
      // hover-card-bridge.holds.test.ts.
      numRuns: 5,
      examples: [
        // Found without `HoverCardBridge.holds`: crossing the row's own PR
        // chip swapped the thread card for the PR card on the way to it.
        [[], true, [0, 0, 0, 0, 0, 0, 0, 0]],
        // Every row below, each crossed under the swap rest, then the gap:
        // the card stays on row a.
        [[1, 2, 3], false, [60, 60, 60, 60, 60, 60, 60, 60]],
        // Every row below, each rested on: the card follows to the last.
        [[1, 2, 3], false, [150, 150, 150, 150, 150, 150, 150, 150]],
        // The chip, then the next row, with no dwell anywhere.
        [[1], true, [0, 0, 0, 0, 0, 0, 0, 0]],
      ],
    });
  });

  describe("a pointer heading for the card", () => {
    // The card is at x 450..762, y 100..420. From row a's title at (100, 140),
    // (200, 200) lies inside the triangle to the card's near edge; (60, 200)
    // does not.
    function startAt(): void {
      for (const x of [96, 98, 100]) fireEvent.mouseMove(rowTitle("a"), { clientX: x, clientY: 140 });
    }
    function cross(from: Element, to: Element, x: number, y: number): void {
      fireEvent.mouseOut(from, { relatedTarget: to, clientX: x, clientY: y });
      fireEvent.mouseOver(to, { relatedTarget: from, clientX: x, clientY: y });
      fireEvent.mouseMove(to, { clientX: x, clientY: y });
    }

    it("keeps the card across a row it crosses on the way, chips included", () => {
      renderSidebar({ threads: [thread("a", { updatedAt: 3 }), thread("b", { updatedAt: 2, prs: [pr(9)] })] });
      hoverOpen("a");
      startAt();
      cross(rowTitle("a"), rowTitle("b"), 200, 200);
      // The crossed row's own PR chip is on the way too (found in a real
      // layout: the diagonal to the card ran through it and swapped cards).
      const chip = row("b").querySelector("[data-pr-chip]")!;
      cross(rowTitle("b"), chip, 210, 206);
      act(() => vi.advanceTimersByTime(POINTER_AIM_SETTLE_MS - 20));
      expect(document.querySelectorAll(".pr-status-card")).toHaveLength(1);
      const shown = card()!;
      move(chip, shown.querySelector(".tooltip-hover-bridge")!);
      move(shown.querySelector(".tooltip-hover-bridge")!, shown);
      act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
      expect(card()).toHaveTextContent("Thread a");
    });

    it("gives the card to the crossed row once the pointer stops there", () => {
      renderSidebar({ threads: [thread("a", { updatedAt: 3 }), thread("b", { updatedAt: 2 })] });
      hoverOpen("a");
      startAt();
      cross(rowTitle("a"), rowTitle("b"), 200, 200);
      expect(card()).toHaveTextContent("Thread a");
      act(() => vi.advanceTimersByTime(POINTER_AIM_SETTLE_MS));
      expect(card()).toHaveTextContent("Thread b");
    });

    // Found in review: the settled row used the focus path, which showed a
    // card the operator had just dismissed with no hover delay at all.
    it("opens a card dismissed on the way only after the hover delay", () => {
      renderSidebar({ threads: [thread("a", { updatedAt: 3 }), thread("b", { updatedAt: 2 })] });
      hoverOpen("a");
      startAt();
      cross(rowTitle("a"), rowTitle("b"), 200, 200);
      fireEvent.keyDown(document, { key: "Escape" });
      expect(card()).toBeNull();
      act(() => vi.advanceTimersByTime(POINTER_AIM_SETTLE_MS));
      expect(card()).toBeNull();
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      expect(card()).toHaveTextContent("Thread b");
    });

    it("gives the card to the crossed row after the swap rest when the pointer turns away", () => {
      renderSidebar({ threads: [thread("a", { updatedAt: 3 }), thread("b", { updatedAt: 2 })] });
      hoverOpen("a");
      startAt();
      cross(rowTitle("a"), rowTitle("b"), 200, 200);
      fireEvent.mouseMove(rowTitle("b"), { clientX: 60, clientY: 210 });
      // Turning away is not resting: the row waits like any other.
      act(() => vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS - 1));
      expect(card()).toHaveTextContent("Thread a");
      act(() => vi.advanceTimersByTime(1));
      expect(card()).toHaveTextContent("Thread b");
    });
  });

  it("closes after the grace when the pointer leaves for anywhere but the card", () => {
    renderSidebar({ threads: [thread("a")] });
    hoverOpen("a");
    move(rowTitle("a"), document.body);
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS - 1));
    expect(card()).not.toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(card()).toBeNull();
  });

  // Reported: after a row's PR card had opened, moving back off the chip
  // onto the row never brought the row's own card, however long the
  // pointer stayed, until it left the row and came back.
  it("opens the row's card again once the pointer moves from its PR chip back onto the row", () => {
    renderSidebar({ threads: [thread("a", { prs: [pr(7)] })] });
    const chip = row("a").querySelector("[data-pr-chip]")!;
    move(document.querySelector(".sidebar")!, rowTitle("a"));
    move(rowTitle("a"), chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
    expect(card()).toBeNull();
    move(chip, rowTitle("a"));
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toHaveTextContent("Thread a");
  });

  // Found in review: the row's card re-asked from the row body kept waiting
  // after the pointer moved on to a chip, and took over from the PR card
  // while the pointer rested on that chip.
  it("drops the row's re-asked card once the pointer moves onto a chip again", () => {
    mockSidebarLayout();
    renderSidebar({ threads: [thread("a", { prs: [pr(7)] })] });
    const chip = row("a").querySelector("[data-pr-chip]")!;
    move(document.querySelector(".sidebar")!, rowTitle("a"));
    move(rowTitle("a"), chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
    move(chip, rowTitle("a"));
    act(() => vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS - 50));
    move(rowTitle("a"), chip);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
  });

  // Moving among the row's own parts is not a new arrival: only leaving a
  // chip re-asks for the row's card.
  it("does not re-ask for the row's card while the pointer stays on the chip", () => {
    renderSidebar({ threads: [thread("a", { prs: [pr(7)] })] });
    const chip = row("a").querySelector("[data-pr-chip]")!;
    move(document.querySelector(".sidebar")!, rowTitle("a"));
    move(rowTitle("a"), chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS * 3));
    expect(card()).toBeNull();
  });

  it("lets a PR chip on its row open the PR card after the chip's own delay", () => {
    renderSidebar({ threads: [thread("a", { prs: [pr(7)] })] });
    hoverOpen("a");
    const chip = row("a").querySelector("[data-pr-chip]")!;
    move(rowTitle("a"), chip);
    expect(card()).not.toBeNull();
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(card()).toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
  });

  // Found by E2E: a click on a row opened its thread, then the card came up
  // over the transcript 600 ms later and took the next click.
  it("never opens for a row pressed during the hover delay", () => {
    renderSidebar({ threads: [thread("a"), thread("b")] });
    move(document.querySelector(".sidebar")!, rowTitle("a"));
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS / 2));
    fireEvent.pointerDown(rowTitle("a"));
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toBeNull();
    // A quick click: the press lands in the same frame as the pointer, before
    // React commits anything for the arrival.
    act(() => {
      move(rowTitle("a"), rowTitle("b"));
      fireEvent.pointerDown(rowTitle("b"));
    });
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toBeNull();
  });

  // Found in the pin-drag E2E: the dragged row crossed another, whose delayed
  // card crashed the sidebar mid-drag and cancelled the drop.
  it("opens no card for a row a sidebar drag passes over", () => {
    renderSidebar({ threads: [thread("a"), thread("b")] });
    try {
      act(() => beginNativeDragInteraction());
      move(document.querySelector(".sidebar")!, rowTitle("a"));
      move(rowTitle("a"), rowTitle("b"));
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      expect(card()).toBeNull();
      expect(row("b")).toBeInTheDocument();
    } finally {
      act(() => endNativeDragInteraction());
    }
    // The next hover after the drop opens as usual.
    move(rowTitle("b"), rowTitle("a"));
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toHaveTextContent("Thread a");
  });

  // Found in a real layout: a pointer that lands on the chip from outside
  // got the PR card at 250 ms, then lost it to the row's card at 600 ms.
  it("leaves the PR card up for a pointer that came straight to the chip", () => {
    renderSidebar({ threads: [thread("a", { prs: [pr(7)] })] });
    const chip = row("a").querySelector("[data-pr-chip]")!;
    move(document.querySelector(".sidebar")!, chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#7");
  });

  it("calls the row menu's handlers from its buttons", async () => {
    const onMarkThreadsSeen = vi.fn(async () => undefined);
    const onArchiveThread = vi.fn(async () => undefined);
    const onSetThreadPin = vi.fn(async () => undefined);
    renderSidebar({
      threads: [thread("a", { inbox: { inInbox: true, reason: "new-thread" } })],
      onMarkThreadsSeen,
      onArchiveThread,
      onSetThreadPin,
    });
    let shown = hoverOpen("a");
    fireEvent.click(within(shown).getByRole("button", { name: "Pin thread", hidden: true }));
    expect(onSetThreadPin).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }), true);
    fireEvent.click(within(shown).getByRole("button", { name: "Mark read", hidden: true }));
    await act(async () => undefined);
    expect(onMarkThreadsSeen).toHaveBeenCalledWith([expect.objectContaining({ id: "a" })]);
    expect(card()).toBeNull();

    shown = hoverOpen("a");
    fireEvent.click(within(shown).getByRole("button", { name: /Archive/, hidden: true }));
    await act(async () => undefined);
    expect(onArchiveThread).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));

    shown = hoverOpen("a");
    fireEvent.click(within(shown).getByRole("button", { name: "More thread actions", hidden: true }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(card()).toBe(shown);
  });

  it("hangs the card's ⋮ menu from that ⋮, with the card held up until the menu closes", () => {
    // Found by the operator: the card closed and the menu opened beside the
    // row's own ⋮ in the list, away from the button that was clicked.
    renderSidebar({ threads: [thread("a"), thread("b")], onArchiveThread: async () => undefined });
    const shown = hoverOpen("a");
    const layout = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("thread-row__overflow-button")) return new DOMRect(400, 130, 26, 24);
      if (this.classList.contains("sidebar-thread-card__icon")) return new DOMRect(500, 600, 28, 28);
      return layout.call(this);
    });
    fireEvent.click(within(shown).getByRole("button", { name: "More thread actions", hidden: true }));
    const menu = screen.getByRole("menu");
    expect({ left: menu.style.left, top: menu.style.top }).toEqual({ left: "500px", top: "632px" });
    expect(menu).toHaveClass("thread-context-menu--over-card");
    // Its own ⋮ says the menu is open, and its tooltip no longer covers the card.
    const kebab = within(shown).getByRole("button", { name: "More thread actions", hidden: true });
    expect(kebab).toHaveAttribute("aria-expanded", "true");
    expect(kebab).not.toHaveAttribute("data-tooltip");
    expect(row("a").querySelector(".thread-row__overflow-button")).toHaveAttribute("aria-expanded", "false");

    // Leaving the card for its menu, pressing in the menu, or crossing
    // another row on the way keeps the card, past every grace and delay.
    fireEvent.mouseEnter(shown);
    fireEvent.mouseLeave(shown);
    fireEvent.pointerDown(menu);
    move(document.querySelector(".sidebar")!, rowTitle("b"));
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS * 4));
    expect(card()).toBe(shown);
    expect(shown).toHaveTextContent("Thread a");

    // Closing the menu, with the pointer away from the card, closes the card.
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(card()).toBeNull();
  });

  it("takes the card's ⋮ menu with a card that closes under it", () => {
    renderSidebar({ threads: [thread("a")], onArchiveThread: async () => undefined });
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "More thread actions", hidden: true }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(card()).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // The card's ⋮ menu against a model of who holds what: one menu at most;
  // a menu from the card has its card up, for the same thread; a menu from
  // a row is the one the last right-click asked for. Only the operations a
  // pointer and keyboard can make, guarded where one cannot happen.
  type CardMenuOp =
    | { kind: "hover"; row: CardMenuRow }
    | { kind: "cardMenu" }
    | { kind: "rightClick"; row: CardMenuRow }
    | { kind: "escape" }
    | { kind: "blur" }
    | { kind: "pressMenu" }
    | { kind: "leaveCard" }
    | { kind: "cross"; row: CardMenuRow };
  type CardMenuRow = "a" | "b" | "c";
  type CardMenuModel = {
    card?: CardMenuRow;
    menu?: { from: "card" | "row"; row: CardMenuRow };
  };

  function replayCardMenu(ops: readonly CardMenuOp[]): void {
    const view = renderSidebar({
      threads: [thread("a"), thread("b"), thread("c")],
      onArchiveThread: async () => undefined,
    });
    const model: CardMenuModel = {};
    const menus = (): HTMLElement[] => screen.queryAllByRole("menu");
    const check = (label: string): void => {
      const shown = menus();
      const menu = shown[0];
      const title = card()?.querySelector(".thread-info-card__title, h2, h3")?.textContent ?? card()?.textContent;
      const shownCard = (["a", "b", "c"] as const).find((id) => title?.includes(`Thread ${id}`));
      expect({
        label,
        menus: shown.length,
        menu: menu ? (menu.classList.contains("thread-context-menu--over-card") ? "card" : "row") : undefined,
        card: card() ? shownCard : undefined,
      }).toEqual({
        label,
        menus: model.menu ? 1 : 0,
        menu: model.menu?.from,
        card: model.card,
      });
    };
    try {
      for (const [step, op] of ops.entries()) {
        const label = `${step}: ${JSON.stringify(op)}`;
        if (op.kind === "hover") {
          if (model.menu) continue;
          move(document.querySelector(".sidebar")!, rowTitle(op.row));
          act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS + HOVER_CARD_SWAP_REST_MS));
          model.card = op.row;
        } else if (op.kind === "cardMenu") {
          const shown = card();
          if (!shown || model.menu || !model.card) continue;
          fireEvent.click(within(shown).getByRole("button", { name: "More thread actions", hidden: true }));
          model.menu = { from: "card", row: model.card };
        } else if (op.kind === "rightClick") {
          fireEvent.contextMenu(rowTitle(op.row));
          model.menu = { from: "row", row: op.row };
          model.card = undefined;
        } else if (op.kind === "escape") {
          fireEvent.keyDown(menus()[0] ?? document.body, { key: "Escape" });
          if (!model.menu || model.menu.from === "card") model.card = undefined;
          model.menu = undefined;
        } else if (op.kind === "blur") {
          // Whether a row's own menu outlives the window's focus is not this model's.
          if (model.menu?.from === "row") continue;
          act(() => { window.dispatchEvent(new Event("blur")); });
          model.card = undefined;
          model.menu = undefined;
        } else if (op.kind === "pressMenu") {
          const menu = menus()[0];
          if (!menu) continue;
          fireEvent.pointerDown(menu);
        } else if (op.kind === "leaveCard") {
          const shown = card();
          if (!shown) continue;
          fireEvent.mouseEnter(shown);
          fireEvent.mouseLeave(shown);
          act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
          if (model.menu?.from !== "card") model.card = undefined;
        } else {
          if (model.menu?.from !== "card") continue;
          move(document.querySelector(".sidebar")!, rowTitle(op.row));
          act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS * 2));
        }
        check(label);
      }
    } finally {
      view.unmount();
    }
  }

  const cardMenuRow = fc.constantFrom<CardMenuRow>("a", "b", "c");
  const cardMenuOp: fc.Arbitrary<CardMenuOp> = fc.oneof(
    fc.record({ kind: fc.constant("hover" as const), row: cardMenuRow }),
    fc.constant({ kind: "cardMenu" as const }),
    fc.record({ kind: fc.constant("rightClick" as const), row: cardMenuRow }),
    fc.constant({ kind: "escape" as const }),
    fc.constant({ kind: "blur" as const }),
    fc.constant({ kind: "pressMenu" as const }),
    fc.constant({ kind: "leaveCard" as const }),
    fc.record({ kind: fc.constant("cross" as const), row: cardMenuRow }),
  );

  // Found by the model: the right-click hid the card, and the card's closing
  // took the right-click's new menu with it, since the card's own close ran
  // before the sidebar had let go of the card's menu.
  it("leaves a right-click's menu open when it ends the card's ⋮ menu", () => {
    replayCardMenu([{ kind: "hover", row: "a" }, { kind: "cardMenu" }, { kind: "rightClick", row: "a" }]);
  });

  it("keeps the card's ⋮ menu and its card in step with what the operator did", () => {
    fc.assert(fc.property(
      fc.array(cardMenuOp, { minLength: 1, maxLength: 12 }),
      (ops) => replayCardMenu(ops),
    // A mounted sidebar per run: raise this in a local edit to search wider
    // (500 runs found nothing past the pinned case above).
    ), { numRuns: 3 });
  });

  // Found by the scaling audit: every hover, and every navigation update
  // while a card was up, walked the whole thread list for its sub-threads.
  it("walks no thread list to open a card or keep it current", async () => {
    const threads = [thread("a"), thread("b"), thread("c")];
    const onArchiveThread = vi.fn(async () => undefined);
    const view = renderSidebar({ threads, onArchiveThread });
    archiveWalk.rows = 0;
    const shown = hoverOpen("a");
    const updated = [thread("a", { contextWindow: { totalTokens: 40, modelContextWindow: 100 } }), ...threads.slice(1)];
    view.rerender(sidebarElement({ threads: updated, onArchiveThread }));
    expect(card()).toHaveTextContent("Context 40 of 100");
    expect(archiveWalk.rows).toBe(0);
    // Archiving checks the loaded rows once, for a sub-thread the count missed.
    fireEvent.click(within(shown).getByRole("button", { name: /Archive/, hidden: true }));
    await act(async () => undefined);
    expect(archiveWalk.rows).toBe(3);
    expect(onArchiveThread).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
  });

  it("leaves a parent's two archives to its menu", async () => {
    // The owner's count, as loaded navigation rows carry it.
    const counted = { ordinaryChildCount: 1 } as Partial<NavigationThreadSummary>;
    renderSidebar({
      threads: [thread("a", counted), thread("b", { parentThreadId: "a" })],
      onArchiveThread: async () => undefined,
    });
    let shown = hoverOpen("a");
    expect(within(shown).queryByRole("button", { name: /^Archive/, hidden: true })).toBeNull();
    expect(within(shown).getByRole("button", { name: "More thread actions", hidden: true })).toBeInTheDocument();
    cleanup();

    // A sub-thread loaded before its parent's count caught up: the card's
    // Archive finds it and offers the menu's two archives instead.
    const onArchiveThread = vi.fn(async () => undefined);
    renderSidebar({ threads: [thread("a"), thread("b", { parentThreadId: "a" })], onArchiveThread });
    shown = hoverOpen("a");
    fireEvent.click(within(shown).getByRole("button", { name: /^Archive/, hidden: true }));
    await act(async () => undefined);
    expect(onArchiveThread).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("swaps Mark read and Archive for Stop while the thread runs", () => {
    const idle = thread("a", { inbox: { inInbox: true, reason: "new-thread" } });
    const active = thread("a", { ...idle, threadStatus: "active" });
    const onStopThread = vi.fn(async () => undefined);
    const params = {
      threads: [idle],
      onMarkThreadsSeen: async () => undefined,
      onArchiveThread: async () => undefined,
      onStopThread,
    };
    const view = renderSidebar(params);
    const shown = hoverOpen("a");
    expect(within(shown).queryByRole("button", { name: "Stop", hidden: true })).toBeNull();
    const running = { ...params, threads: [active] };
    const noInterrupt = { ...CODEX_BACKEND, capabilities: { ...CODEX_BACKEND.capabilities, interruptTurn: false } };
    view.rerender(sidebarElement({ ...running, backends: [noInterrupt] }));
    expect(within(shown).queryByRole("button", { name: "Stop", hidden: true })).toBeNull();
    view.rerender(sidebarElement(running));
    expect(shown).toHaveTextContent("Running · Codex");
    expect(within(shown).queryByRole("button", { name: "Mark read", hidden: true })).toBeNull();
    expect(within(shown).queryByRole("button", { name: /Archive/, hidden: true })).toBeNull();
    fireEvent.click(within(shown).getByRole("button", { name: "Stop", hidden: true }));
    expect(onStopThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "a", source: "codex" }));
    expect(card()).toBeNull();
  });

  it("stops the focused row from its keyboard menu", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    const onStopThread = vi.fn(async () => undefined);
    renderSidebar({ threads: [thread("a", { threadStatus: "active" })], onStopThread });
    const trigger = row("a").querySelector<HTMLButtonElement>(".thread-row__open")!;
    trigger.focus();
    fireEvent.contextMenu(trigger); // Native context-menu key on the focused row.
    const menu = screen.getByRole("menu");
    const stop = within(menu).getByRole("menuitem", { name: "Stop" });
    await user.keyboard("{Home}");
    const itemCount = menu.querySelectorAll('[role^="menuitem"]').length;
    for (let i = 0; document.activeElement !== stop && i < itemCount; i++) {
      await user.keyboard("{ArrowDown}");
    }
    expect(stop).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onStopThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "a", source: "codex" }));
    expect(menu).not.toBeInTheDocument();
  });

  it.each([
    { grant: false, available: true, interrupt: true, allowed: false },
    { grant: true, available: false, interrupt: true, allowed: false },
    { grant: true, available: true, interrupt: false, allowed: false },
    { grant: true, available: true, interrupt: true, allowed: true },
  ])("gates both Stop actions on the peer grant ($grant) and owner backend ($available, $interrupt)", ({ grant, available, interrupt, allowed }) => {
    const onStopThread = vi.fn(async () => undefined);
    const peer = thread("a", {
      threadStatus: "active",
      federation: {
        ref: { target: { scope: "remote", instanceId: "lab" }, backend: "codex", threadId: "a" },
        instanceLabel: "lab-mini",
        peerStatus: "connected",
        capabilities: grant ? ["turn_control"] : [],
      },
    });
    const ownerBackend = { ...CODEX_BACKEND, available, capabilities: { ...CODEX_BACKEND.capabilities, interruptTurn: interrupt } };
    renderSidebar({ threads: [peer], remoteBackends: new Map([["lab", [ownerBackend]]]), onStopThread });
    move(document.querySelector(".sidebar")!, document.querySelector(".thread-row__title")!);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    const shown = card()!;
    expect(shown).toHaveTextContent("Running ·");
    const button = { name: "Stop", hidden: true };
    if (allowed) {
      fireEvent.click(within(shown).getByRole("button", button));
      expect(onStopThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ federation: peer.federation }));
    } else {
      expect(within(shown).queryByRole("button", button)).toBeNull();
    }
    fireEvent.contextMenu(document.querySelector(".thread-row__open")!);
    const menuStop = within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Stop" });
    expect(Boolean(menuStop)).toBe(allowed);
  });

  const WORKTREE_THREAD: Partial<NavigationThreadSummary> = {
    linkedDirectories: [
      { id: "w", label: "PwrAgnt", path: "/src/PwrAgnt", worktreePath: "/wt/PwrAgnt", kind: "worktree" },
      { id: "t", label: "t3code", path: "/src/t3code", kind: "local" },
    ],
    projectKey: "/wt/PwrAgnt",
  };

  function iconRow(shown: HTMLElement): HTMLButtonElement[] {
    return [...shown.querySelectorAll<HTMLButtonElement>(".sidebar-thread-card__actions button")];
  }

  it("lays out one icon row: open icons, then the thread's own actions", () => {
    (window as { pwragent?: unknown }).pwragent = { openApplication: vi.fn(async () => ({})) };
    renderSidebar({
      applications: APPLICATIONS,
      threads: [thread("a", { ...WORKTREE_THREAD, gitBranch: "fix/x", prs: [pr(7)], inbox: { inInbox: true, reason: "new-thread" } })],
      onMarkThreadsSeen: async () => undefined,
      onArchiveThread: async () => undefined,
      onSetThreadPin: async () => undefined,
      onRevealPath: () => undefined,
      onOpenThreadTerminal: () => undefined,
    });
    const shown = hoverOpen("a");
    // The fifth open target, Cursor, waits in the ⋯ menu.
    expect(iconRow(shown).map((button) => button.getAttribute("aria-label"))).toEqual([
      "Open in VS Code",
      "Open in Ghostty",
      "Open terminal here",
      "Show in Finder",
      "Pin thread",
      "Mark read",
      "Archive thread",
      "More thread actions",
    ]);
    for (const button of iconRow(shown)) {
      // Icon-only, named by its tooltip.
      expect(button).toHaveAttribute("data-tooltip", button.getAttribute("aria-label"));
      expect(button).toHaveClass("tooltip-target");
      expect(button.textContent).toBe("");
    }
    // The text rows are gone: the fact rows copy the branch and show the PR.
    expect(within(shown).queryByRole("button", { name: "Copy branch name", hidden: true })).toBeNull();
    expect(within(shown).queryByRole("button", { name: "Open pull request", hidden: true })).toBeNull();
    expect(within(shown).queryByRole("button", { name: "Choose an app", hidden: true })).toBeNull();
  });

  // The keyboard model matches the project card's button row: the icons are
  // pointer shortcuts, and Tab moves from row to row without entering the
  // card; the row's own menu reaches every action.
  it("keeps the icon row out of the Tab order", () => {
    (window as { pwragent?: unknown }).pwragent = { openApplication: vi.fn(async () => ({})) };
    renderSidebar({
      applications: APPLICATIONS,
      threads: [thread("a", { ...WORKTREE_THREAD, updatedAt: 2 }), thread("b")],
      onArchiveThread: async () => undefined,
      onSetThreadPin: async () => undefined,
    });
    const open = row("a").querySelector<HTMLElement>(".thread-row__open")!;
    fireEvent.keyDown(open, { key: "Tab" });
    fireEvent.focusIn(open);
    const shown = card()!;
    expect(shown.querySelector(".sidebar-thread-card__actions")).toHaveAttribute("aria-hidden", "true");
    const tabbable = [...shown.querySelectorAll<HTMLElement>("button, [tabindex]")]
      .filter((element) => element.tabIndex >= 0);
    expect(tabbable).toEqual([]);
    expect(iconRow(shown).length).toBeGreaterThan(0);
  });

  it("opens the thread's primary folder from each open icon", () => {
    const openApplication = vi.fn(async () => ({}));
    (window as { pwragent?: unknown }).pwragent = { openApplication };
    const onRevealPath = vi.fn();
    const onSelectThread = vi.fn();
    const onOpenThreadTerminal = vi.fn();
    renderSidebar({
      applications: APPLICATIONS,
      threads: [thread("a", WORKTREE_THREAD)],
      onRevealPath,
      onSelectThread,
      onOpenThreadTerminal,
    });
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "Open in VS Code", hidden: true }));
    expect(openApplication).toHaveBeenLastCalledWith({ applicationId: "vscode", kind: "editor", targetPath: "/wt/PwrAgnt" });
    expect(card()).toBeNull();
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "Open in Ghostty", hidden: true }));
    expect(openApplication).toHaveBeenLastCalledWith({ applicationId: "ghostty", kind: "terminal", targetPath: "/wt/PwrAgnt" });
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "Show in Finder", hidden: true }));
    expect(onRevealPath).toHaveBeenCalledWith("/wt/PwrAgnt", "PwrAgnt");
    // The integrated terminal opens in the thread's view, so the thread opens first.
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "Open terminal here", hidden: true }));
    expect(onSelectThread).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
    expect(onOpenThreadTerminal).toHaveBeenCalledWith("codex:a", "/wt/PwrAgnt", undefined);
    expect(onSelectThread.mock.invocationCallOrder[0]).toBeLessThan(onOpenThreadTerminal.mock.invocationCallOrder[0]!);
  });

  // Found in review: the card selected the thread without what a plain row
  // click does, so a multi-select batch outlived the new selection.
  it("opens the terminal's thread as a plain row click does: no batch left", () => {
    const threads = ["a", "b", "c"].map((id, index) =>
      thread(id, { updatedAt: 10 - index, inbox: { inInbox: true, reason: "new-thread" } }));
    renderSidebar({
      threads,
      selectedItemKey: "codex:a",
      onMarkThreadsSeen: async () => undefined,
      onOpenThreadTerminal: () => undefined,
    });
    const open = (id: string) => row(id).querySelector<HTMLElement>(".thread-row__open")!;
    fireEvent.click(open("b"), { metaKey: true, ctrlKey: true });
    fireEvent.contextMenu(open("a"));
    expect(screen.getByRole("menuitem", { name: "Mark 2 Threads Read" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.click(within(hoverOpen("c")).getByRole("button", { name: "Open terminal here", hidden: true }));
    fireEvent.contextMenu(open("a"));
    expect(screen.queryByRole("menuitem", { name: /Mark \d+ Threads Read/ })).toBeNull();
  });

  it("puts the open icons past four in the ⋯ menu's Open in…", () => {
    const openApplication = vi.fn(async () => ({}));
    (window as { pwragent?: unknown }).pwragent = { openApplication };
    renderSidebar({
      applications: APPLICATIONS,
      threads: [thread("a", WORKTREE_THREAD)],
      onRevealPath: () => undefined,
      onOpenThreadTerminal: () => undefined,
    });
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "More thread actions", hidden: true }));
    const menu = screen.getByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open in…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Cursor" }));
    expect(openApplication).toHaveBeenLastCalledWith({ applicationId: "cursor", kind: "editor", targetPath: "/wt/PwrAgnt" });
    expect(screen.queryByRole("menu")).toBeNull();

    // Four or fewer leave the menu as it was; a right-click never has it.
    cleanup();
    renderSidebar({ applications: APPLICATIONS, threads: [thread("a", WORKTREE_THREAD)] });
    fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: "More thread actions", hidden: true }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Open in…" })).toBeNull();
  });

  function peerThread(id: string, instanceId = "lab"): NavigationThreadSummary {
    return thread(id, {
      gitBranch: "docs/rewrite",
      linkedDirectories: [{ id: "d", label: "mathathon", path: "/src/mathathon", worktreePath: "/wt/mathathon", kind: "worktree" }],
      federation: {
        ref: { target: { scope: "remote", instanceId }, backend: "codex", threadId: id },
        instanceLabel: `${instanceId}-mini`,
        peerStatus: "connected",
        capabilities: ["remote_window"],
      },
    });
  }

  function projectedRow(summary: NavigationThreadSummary) {
    return navigationQueryFixture(
      { protocol: 2, query: { kind: "lens", lens: "inbox" }, consumer: "main-sidebar", pageSize: 10 },
      { threads: [summary] },
    ).entries[0]!.row;
  }

  it("offers a peer's thread only what works on that peer", async () => {
    const openApplication = vi.fn(async () => ({}));
    const terminal = { ...APPLICATIONS.terminals[0]!, id: "peer-terminal" };
    const readApplications = vi.fn(async () => ({
      applications: {
        ...APPLICATIONS,
        terminals: [...APPLICATIONS.terminals, terminal],
        preferredTerminalId: { value: terminal.id, source: "config" },
      },
    }));
    (window as { pwragent?: unknown }).pwragent = { openApplication, readApplications, applicationWorkspaceExists: async () => true };
    const both = peerThread("b");
    both.federation!.capabilities = ["remote_window", "remote_pty"];
    renderSidebar({
      applications: APPLICATIONS,
      threads: [peerThread("a"), both],
      onOpenThreadTerminal: vi.fn(),
      onArchiveThread: async () => undefined,
      onRevealPath: vi.fn(),
    });
    move(document.querySelector(".sidebar")!, screen.getByText("Thread a"));
    expect(readApplications).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    const shown = card()!;
    expect(shown).toHaveTextContent("lab-mini");
    expect(shown).toHaveTextContent("peer");
    expect(within(shown).queryByRole("button", { name: /Open in|Show in Finder|Choose an app/, hidden: true })).toBeNull();
    expect(within(shown).queryByRole("button", { name: /Archive/, hidden: true })).toBeNull();
    expect(within(shown).getByRole("button", { name: /^docs\/rewrite, \w+\. Copy branch name$/, hidden: true })).toBeInTheDocument();
    fireEvent.click(within(shown).getByRole("button", { name: "Open terminal on lab-mini", hidden: true }));
    const federationTarget = { scope: "remote", instanceId: "lab" };
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "peer-terminal", federationTarget, kind: "terminal", targetPath: "/wt/mathathon",
    });

    move(document.querySelector(".sidebar")!, screen.getByText("Thread b"));
    await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(within(card()!).getByRole("button", { name: "Open terminal on lab-mini", hidden: true })).toBeInTheDocument();
    expect(within(card()!).getByRole("button", { name: "Open terminal here", hidden: true })).toBeInTheDocument();
    expect(readApplications.mock.calls).toEqual([[{ federationTarget }]]);
  });

  it("gates the integrated peer terminal on remote_pty", () => {
    (window as { pwragent?: unknown }).pwragent = { openApplication: vi.fn() };
    const peerThread = (capabilities: string[]) => thread("a", {
      gitBranch: "docs/rewrite",
      linkedDirectories: [{ id: "d", label: "mathathon", path: "/src/mathathon", kind: "local" }],
      federation: {
        ref: { target: { scope: "remote", instanceId: "lab" }, backend: "codex", threadId: "a" },
        instanceLabel: "lab-mini",
        peerStatus: "connected",
        capabilities,
      } as unknown as NavigationThreadSummary["federation"],
    });
    const onOpenThreadTerminal = vi.fn();
    const hoverPeer = (): HTMLElement => {
      // A peer's row is keyed by its owner too; it is the only row here.
      move(document.querySelector(".sidebar")!, document.querySelector(".thread-row-shell .thread-row__title")!);
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      return card()!;
    };
    renderSidebar({
      applications: APPLICATIONS,
      threads: [peerThread([])],
      onArchiveThread: async () => undefined,
      onRevealPath: () => undefined,
      onOpenThreadTerminal,
    });
    let shown = hoverPeer();
    expect(shown).toHaveTextContent("lab-mini");
    expect(shown).toHaveTextContent("peer");
    // This machine's apps and file manager cannot open a peer's folder, and
    // this peer withholds its terminal and turn_control (Archive).
    expect(iconRow(shown).map((button) => button.getAttribute("aria-label"))).toEqual(["More thread actions"]);
    expect(within(shown).getByRole("button", { name: /^docs\/rewrite, \w+\. Copy branch name$/, hidden: true })).toBeInTheDocument();
    cleanup();

    renderSidebar({
      applications: APPLICATIONS,
      threads: [peerThread(["remote_pty"])],
      onRevealPath: () => undefined,
      onOpenThreadTerminal,
    });
    shown = hoverPeer();
    expect(iconRow(shown).map((button) => button.getAttribute("aria-label"))).toEqual([
      "Open terminal here",
      "More thread actions",
    ]);
    fireEvent.click(within(shown).getByRole("button", { name: "Open terminal here", hidden: true }));
    expect(onOpenThreadTerminal).toHaveBeenCalledWith(
      "codex:a",
      undefined,
      expect.objectContaining({ instanceId: "lab", instanceLabel: "lab-mini" }),
    );
  });

  it("copies the branch from its fact row, with a hint and a brief Copied", async () => {
    const copy = vi.fn(async () => undefined);
    (window as { pwragent?: unknown }).pwragent = { copyText: copy };
    renderSidebar({ threads: [thread("a", { gitBranch: "fix/table-header" })] });
    const shown = hoverOpen("a");
    const branch = within(shown).getByRole("button", { name: /^fix\/table-header, \w+\. Copy branch name$/, hidden: true });
    // The glyph is in the row from the start; CSS shows it on hover or focus.
    expect(branch.querySelector(".thread-info-card__copy-hint")).not.toBeNull();
    fireEvent.click(branch);
    await act(async () => undefined);
    expect(copy).toHaveBeenCalledWith("fix/table-header");
    expect(branch).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1200));
    expect(branch).not.toHaveTextContent("Copied");
  });

  const branchAheadOfMain = {
    dirtyFiles: 0,
    dirtyAdditions: 0,
    dirtyDeletions: 0,
    untrackedFiles: 0,
    unpushedCommits: 2,
    baseBranch: "main",
    baseCommit: "1".repeat(40),
    baseTipCommit: "2".repeat(40),
    baseAheadCommitCount: 2,
    baseBehindCommitCount: 1,
    isBehindBase: true,
    baseDiffFiles: 8,
    baseDiffAdditions: 1_204,
    baseDiffDeletions: 37,
  };

  it("shows a committed branch's line counts before any PR exists", () => {
    renderSidebar({
      threads: [thread("a", { gitBranch: "feat/federated-factory", gitWorkingState: branchAheadOfMain })],
    });
    const shown = hoverOpen("a");
    const facts = [...shown.querySelectorAll(".thread-info-card__fact")].map((fact) => fact.textContent);
    expect(facts).toContain("2 ahead of main · 1 behind · 2 not pushed+1,204 −37");
    // Everything is committed: no uncommitted row.
    expect(shown).not.toHaveTextContent("Uncommitted changes");
  });

  it("omits ahead/behind drift and committed diff when HEAD landed in a merged PR", () => {
    const mergedSha = "66edff9d60c12e26d95e67ac71b9136fa5ce6865";
    renderSidebar({
      threads: [thread("a", {
        gitBranch: "feat/connect-direct-priority-vpn-ux",
        prs: [{
          provider: "github.com",
          org: "pwrdrvr",
          repo: "dormer",
          number: 114,
          headRefName: "feat/connect-direct-priority-vpn-ux",
          baseRefName: "main",
          headSha: mergedSha,
          commitShas: [mergedSha],
          state: "passing",
          checkState: "passing",
          lifecycleState: "merged",
          url: "https://github.com/pwrdrvr/dormer/pull/114",
        }],
        gitWorkingState: {
          dirtyFiles: 0,
          dirtyAdditions: 0,
          dirtyDeletions: 0,
          untrackedFiles: 0,
          unpushedCommits: 0,
          headCommit: mergedSha,
          baseBranch: "main",
          baseRepository: "github.com/pwrdrvr/dormer",
          baseAheadCommitCount: 4,
          baseBehindCommitCount: 6,
          isBehindBase: true,
          baseDiffFiles: 49,
          baseDiffAdditions: 4_604,
          baseDiffDeletions: 530,
        },
      })],
    });
    const shown = hoverOpen("a");
    const facts = [...shown.querySelectorAll(".thread-info-card__fact")].map((fact) => fact.textContent);
    expect(facts.some((text) => text?.includes("ahead of main"))).toBe(false);
    expect(facts.some((text) => text?.includes("+4,604"))).toBe(false);
    expect(shown).toHaveTextContent("#114");
    expect(shown).toHaveTextContent("merged");
  });

  it("keeps uncommitted changes on their own row beside the branch's committed lines", () => {
    renderSidebar({
      threads: [thread("a", {
        gitBranch: "feat/federated-factory",
        gitWorkingState: { ...branchAheadOfMain, dirtyFiles: 1, dirtyAdditions: 5, dirtyDeletions: 1 },
      })],
    });
    const facts = [...hoverOpen("a").querySelectorAll(".thread-info-card__fact")].map((fact) => fact.textContent);
    expect(facts).toContain("2 ahead of main · 1 behind · 2 not pushed+1,204 −37");
    expect(facts).toContain("Uncommitted: 1 file+5 −1");
  });

  it("names a fork parent the branch is behind, and a branch of only binary changes", () => {
    renderSidebar({
      threads: [thread("a", {
        gitBranch: "feat/federated-factory",
        gitWorkingState: {
          ...branchAheadOfMain,
          baseBehindCommitCount: 0,
          isBehindBase: false,
          upstreamBranch: "upstream/main",
          upstreamBehindCommitCount: 4,
          baseDiffFiles: 2,
          baseDiffAdditions: 0,
          baseDiffDeletions: 0,
        },
      })],
    });
    const facts = [...hoverOpen("a").querySelectorAll(".thread-info-card__fact")].map((fact) => fact.textContent);
    expect(facts).toContain("2 ahead of main · 4 behind upstream/main · 2 not pushed+0 −0");
  });

  it.each([
    [
      "commits on no remote with no base drift",
      { unpushedCommits: 1 },
      "fix/factory-icons",
      "1 not pushed",
    ],
    [
      "unpublished work on a detached HEAD",
      { unpushedCommits: 1, baseBranch: "main", baseAheadCommitCount: 11 },
      "HEAD",
      "11 ahead of main · 1 unpublished on a detached HEAD",
    ],
    [
      "only new files, which change no line count",
      { dirtyFiles: 2, untrackedFiles: 2 },
      "fix/factory-icons",
      "Uncommitted: 2 files (2 new)",
    ],
  ])("says what the row's Git chips say: %s", (_name, git, branch, fact) => {
    renderSidebar({
      threads: [thread("a", {
        observedGitBranch: branch,
        gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0, ...git },
      })],
    });
    const facts = [...hoverOpen("a").querySelectorAll(".thread-info-card__fact")].map((row) => row.textContent);
    expect(facts).toContain(fact);
  });

  it.each([
    ["even with its base", { baseAheadCommitCount: 0, baseBehindCommitCount: 0 }, "Even with main"],
    ["behind its base", { baseAheadCommitCount: 0, baseBehindCommitCount: 4 }, "4 behind main"],
  ])("names a fresh detached HEAD's base drift in the card: %s", (_name, counts, fact) => {
    renderSidebar({
      threads: [thread("a", {
        observedGitBranch: "HEAD",
        gitWorkingState: {
          dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
          baseBranch: "main", ...counts,
        },
      })],
    });
    const facts = [...hoverOpen("a").querySelectorAll(".thread-info-card__fact")].map((row) => row.textContent);
    expect(facts).toContain(fact);
  });

  it("says nothing about drift when the base's counts never arrived", () => {
    renderSidebar({
      threads: [thread("a", {
        observedGitBranch: "HEAD",
        gitWorkingState: {
          dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0,
          baseBranch: "main",
        },
      })],
    });
    expect(hoverOpen("a")).not.toHaveTextContent("Even with main");
  });

  it("opens no tooltip beside the card from the unpushed and uncommitted chips", () => {
    renderSidebar({
      threads: [thread("a", {
        gitBranch: "fix/factory-icons",
        gitWorkingState: { dirtyFiles: 1, dirtyAdditions: 336, dirtyDeletions: 8, untrackedFiles: 0, unpushedCommits: 1 },
      })],
    });
    for (const name of ["1 commit not pushed to a remote", "Uncommitted changes: 1 file, +336, -8"]) {
      const chip = within(row("a")).getByRole("img", { name });
      move(document.querySelector(".sidebar")!, chip);
      fireEvent.mouseEnter(chip);
      act(() => vi.advanceTimersByTime(Math.max(PROJECT_CARD_HOVER_DELAY_MS, TOOLTIP_HOVER_DELAY_MS)));
      expect(document.querySelector(".viewport-tooltip")).toBeNull();
      fireEvent.mouseLeave(chip);
    }
    expect(card()).toHaveTextContent("1 not pushed");
    expect(card()).toHaveTextContent("Uncommitted: 1 file");
  });

  it("shows the branch tooltip for keyboard focus, which closes the row's card", () => {
    renderSidebar({
      threads: [thread("a", { gitBranch: "feat/federated-factory", gitWorkingState: branchAheadOfMain })],
    });
    const chip = within(row("a")).getByRole("button", { name: "Copy branch feat/federated-factory" });
    const matches = HTMLElement.prototype.matches;
    vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (this: HTMLElement, selector: string) {
      return selector === ":focus-visible" ? this === chip : matches.call(this, selector);
    });
    fireEvent.focus(chip);
    const tooltip = document.querySelector(".viewport-tooltip");
    expect(tooltip).toHaveTextContent("Behind base: 1 commit");
    expect(tooltip).toHaveTextContent("Changes: +1,204 -37 in 8 files");
  });

  it("closes the Copied confirmation with its timer while the pointer rests on the chip", async () => {
    (window as { pwragent?: unknown }).pwragent = { copyText: vi.fn(async () => undefined) };
    renderSidebar({ threads: [thread("a", { gitBranch: "feat/federated-factory" })] });
    const chip = within(row("a")).getByRole("button", { name: "Copy branch feat/federated-factory" });
    fireEvent.mouseEnter(chip);
    fireEvent.click(chip);
    await act(async () => undefined);
    expect(document.querySelector(".viewport-tooltip")).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1200));
    expect(document.querySelector(".viewport-tooltip")).toBeNull();
  });

  it("opens the row's card, and no branch tooltip beside it, from the branch chip", () => {
    renderSidebar({
      threads: [thread("a", { gitBranch: "feat/federated-factory", gitWorkingState: branchAheadOfMain })],
    });
    const chip = within(row("a")).getByRole("button", { name: "Copy branch feat/federated-factory" });
    move(document.querySelector(".sidebar")!, chip);
    act(() => vi.advanceTimersByTime(Math.max(PROJECT_CARD_HOVER_DELAY_MS, TOOLTIP_HOVER_DELAY_MS)));
    expect(card()).toHaveTextContent("2 ahead of main · 1 behind");
    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(document.querySelector(".viewport-tooltip")).toBeNull();
    fireEvent.focus(chip);
    expect(document.querySelector(".viewport-tooltip")).toBeNull();
  });

  it("draws a worktree folder with the row chip's glyph and copies its path", async () => {
    const copy = vi.fn(async () => undefined);
    (window as { pwragent?: unknown }).pwragent = { copyText: copy };
    renderSidebar({
      threads: [thread("a", {
        gitBranch: "fix/table-header",
        linkedDirectories: [{
          id: "d",
          label: "PwrAgnt",
          path: "/src/PwrAgnt",
          worktreePath: "/wt/mxesqele/PwrAgnt",
          kind: "worktree",
        }],
      })],
    });
    const shown = hoverOpen("a");
    const chipGlyph = within(row("a")).getByRole("button", { name: "Copy path for worktree PwrAgnt" })
      .querySelector("svg")!.innerHTML;
    const folder = within(shown).getByRole("button", { name: "PwrAgnt, 1 folder. Copy worktree path /wt/mxesqele/PwrAgnt", hidden: true });
    expect(folder.querySelector("svg")!.innerHTML).toBe(chipGlyph);
    // The branch row keeps the branch glyph, as the row's branch chip does.
    const branch = within(shown).getByRole("button", { name: /^fix\/table-header, \w+\. Copy branch name$/, hidden: true });
    expect(branch.querySelector("svg")!.innerHTML).not.toBe(chipGlyph);
    expect(folder.querySelector(".thread-info-card__copy-hint")).not.toBeNull();
    fireEvent.click(folder);
    await act(async () => undefined);
    expect(copy).toHaveBeenCalledWith("/wt/mxesqele/PwrAgnt");
    expect(folder).toHaveTextContent("Copied");
    expect(branch).not.toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1200));
    expect(folder).toHaveTextContent("1 folder");
  });

  it("opens the row's card, and no path tooltip beside it, from a folder chip", () => {
    renderSidebar({
      threads: [thread("a", {
        linkedDirectories: [{ id: "d", label: "PwrAgnt", path: "/src/PwrAgnt", worktreePath: "/wt/PwrAgnt", kind: "worktree" }],
      })],
    });
    const chip = within(row("a")).getByRole("button", { name: "Copy path for worktree PwrAgnt" });
    move(document.querySelector(".sidebar")!, chip);
    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(Math.max(PROJECT_CARD_HOVER_DELAY_MS, TOOLTIP_HOVER_DELAY_MS)));
    expect(card()).toHaveTextContent("PwrAgnt");
    expect(document.querySelector(".viewport-tooltip")).toBeNull();
  });

  describe("marking the card row a pointed-at chip answers for", () => {
    const git = {
      dirtyFiles: 1, dirtyAdditions: 3, dirtyDeletions: 1, untrackedFiles: 0, unpushedCommits: 1,
      baseBranch: "main", baseAheadCommitCount: 1, baseBehindCommitCount: 0,
    };
    const marked = (): string[] => [...card()!.querySelectorAll<HTMLElement>(".thread-info-card__fact--pointed")]
      .map((row) => row.dataset.fact ?? "");
    const pulse = (): string | undefined => [...card()!.querySelectorAll(".thread-info-card__fact--pointed")]
      .flatMap((row) => [...row.classList])
      .find((name) => /--pointed-(odd|even)$/.test(name));

    it("marks the row each chip is about as the pointer moves across them, and none on the row itself", () => {
      renderSidebar({
        threads: [thread("a", {
          gitBranch: "fix/factory-icons",
          gitWorkingState: git,
          linkedDirectories: [{ id: "d", label: "PwrAgnt", path: "/src/PwrAgnt", worktreePath: "/wt/PwrAgnt", kind: "worktree" }],
        })],
      });
      const chips = within(row("a"));
      const branch = chips.getByRole("button", { name: "Copy branch fix/factory-icons" });
      move(document.querySelector(".sidebar")!, branch);
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      expect(marked()).toEqual(["branch"]);
      const firstPulse = pulse();

      const unpushed = chips.getByRole("img", { name: "1 commit not pushed to a remote" });
      move(branch, unpushed);
      expect(marked()).toEqual(["base"]);
      expect(pulse()).not.toBe(firstPulse);

      move(unpushed, chips.getByRole("img", { name: /^Uncommitted changes/ }));
      expect(marked()).toEqual(["dirty"]);
      move(chips.getByRole("img", { name: /^Uncommitted changes/ }), chips.getByRole("button", { name: "Copy path for worktree PwrAgnt" }));
      expect(marked()).toEqual(["folder"]);

      move(chips.getByRole("button", { name: "Copy path for worktree PwrAgnt" }), rowTitle("a"));
      expect(marked()).toEqual([]);
    });

    it("marks nothing in one row's card for another row's chip", () => {
      renderSidebar({
        threads: [
          thread("a", { gitBranch: "fix/a" }),
          thread("b", { gitBranch: "fix/b" }),
        ],
      });
      hoverOpen("a");
      move(rowTitle("a"), within(row("b")).getByRole("button", { name: "Copy branch fix/b" }));
      expect(card()).toHaveTextContent("fix/a");
      expect(marked()).toEqual([]);
    });

    it("forgets the mark once the card closes", () => {
      renderSidebar({ threads: [thread("a", { gitBranch: "fix/a" })] });
      const branch = within(row("a")).getByRole("button", { name: "Copy branch fix/a" });
      move(document.querySelector(".sidebar")!, branch);
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      expect(marked()).toEqual(["branch"]);
      move(branch, document.body);
      act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
      expect(card()).toBeNull();
      // Keyboard focus opens it again, with no pointer on any chip.
      const open = row("a").querySelector<HTMLElement>(".thread-row__open")!;
      fireEvent.keyDown(open, { key: "ArrowDown" });
      fireEvent.focusIn(open);
      expect(card()).toHaveTextContent("Thread a");
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      expect(marked()).toEqual([]);
    });
  });

  describe("the to-dos fact row", () => {
    const todoKey = threadTodoThreadKey({ backend: "codex", threadId: "a" });
    const todoCard = (title: string, createdAt: number): ThreadTodo => ({
      id: title,
      backend: "codex",
      threadId: "a",
      kind: "reminder",
      status: "open",
      title,
      createdAt,
      updatedAt: createdAt,
    }) as ThreadTodo;
    const todos = [
      todoCard("Build PWR-286: Bubble child & subagent approvals into parent transcript", 1),
      todoCard("Second", 2),
    ];

    function renderWithTodos(reveal = vi.fn()) {
      render(
        <ThreadTodoCountsContext.Provider value={new Map([[todoKey, todos]])}>
          <OperatorWaitsContext.Provider
            value={{ waitsByThreadKey: new Map(), seenKeys: new Set([operatorTodoItemKey("Second")]) }}
          >
            <ThreadTodoRevealContext.Provider value={reveal}>
              {sidebarElement({ threads: [thread("a")] })}
            </ThreadTodoRevealContext.Provider>
          </OperatorWaitsContext.Provider>
        </ThreadTodoCountsContext.Provider>,
      );
      return reveal;
    }

    it("leads with the first card and counts what the row's chip counts", () => {
      renderWithTodos();
      const shown = hoverOpen("a");
      const row = within(shown).getByRole("button", {
        name: "Build PWR-286: Bubble child & subagent approvals into parent transcript, 2 to-dos. Show to-dos, 1 unread",
        hidden: true,
      });
      expect(row).toHaveTextContent("Build PWR-286: Bubble child & subagent approvals into parent transcript");
      expect(row).toHaveTextContent("2 to-dos");
      expect(row.querySelector(".thread-info-card__fact-meta--unread")).not.toBeNull();
    });

    it("opens the thread's cards and closes, as the chip does", () => {
      const reveal = renderWithTodos();
      const shown = hoverOpen("a");
      fireEvent.click(within(shown).getByRole("button", { name: /\. Show to-dos/, hidden: true }));
      expect(reveal).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
      expect(card()).toBeNull();
    });

    it("opens no tooltip beside the card from the to-dos chip, but keeps it for keyboard focus", () => {
      renderWithTodos();
      const chip = within(row("a")).getByRole("button", { name: "2 open to-dos, 1 unread" });
      move(document.querySelector(".sidebar")!, chip);
      fireEvent.mouseEnter(chip);
      act(() => vi.advanceTimersByTime(Math.max(PROJECT_CARD_HOVER_DELAY_MS, TOOLTIP_HOVER_DELAY_MS)));
      expect(card()).toHaveTextContent("2 to-dos");
      expect(document.querySelector(".viewport-tooltip")).toBeNull();

      const matches = HTMLElement.prototype.matches;
      vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (this: HTMLElement, selector: string) {
        return selector === ":focus-visible" ? this === chip : matches.call(this, selector);
      });
      fireEvent.focus(chip);
      expect(document.querySelector(".viewport-tooltip")).toHaveTextContent("2 open to-dos, 1 unread");
    });
  });

  describe("the Continue After fact row", () => {
    const indicator = {
      count: 1,
      label: "0 of 3",
      alert: false,
      mergeHeld: false,
      tooltip: "Continue after all of:\n○ Fix telemetry finishes its turn",
      card: { after: true, lead: "Fix telemetry", more: 2 },
    };

    function renderWithContinueAfter(open = vi.fn()) {
      render(
        <ThreadDependencyIndicatorsContext.Provider value={{ byThreadKey: new Map([["codex:a", indicator]]), open }}>
          {sidebarElement({ threads: [thread("a")] })}
        </ThreadDependencyIndicatorsContext.Provider>,
      );
      return open;
    }

    it("says what the chip waits on, then opens Continue After and closes, as the chip does", () => {
      const open = renderWithContinueAfter();
      const shown = hoverOpen("a");
      const fact = within(shown).getByRole("button", {
        name: "After Fix telemetry +2, 0 of 3. Manage Continue After",
        hidden: true,
      });
      expect(fact).toHaveAttribute("data-tooltip", indicator.tooltip);
      fireEvent.click(fact);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
      expect(card()).toBeNull();
    });

    it("opens no tooltip beside the card from the chip, but keeps it for keyboard focus", () => {
      renderWithContinueAfter();
      const chip = within(row("a")).getByRole("button", { name: "Continue after: 0 of 3" });
      move(document.querySelector(".sidebar")!, chip);
      fireEvent.mouseEnter(chip);
      act(() => vi.advanceTimersByTime(Math.max(PROJECT_CARD_HOVER_DELAY_MS, TOOLTIP_HOVER_DELAY_MS)));
      expect(card()?.querySelector("[data-fact='continueAfter']"))
        .toHaveClass("thread-info-card__fact--pointed");
      expect(document.querySelector(".viewport-tooltip")).toBeNull();

      const matches = HTMLElement.prototype.matches;
      vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (this: HTMLElement, selector: string) {
        return selector === ":focus-visible" ? this === chip : matches.call(this, selector);
      });
      fireEvent.focus(chip);
      expect(document.querySelector(".viewport-tooltip")).toHaveTextContent("Click to manage");
    });
  });

  describe("an open card follows its row's marks", () => {
    const indicator = {
      count: 1,
      label: "Waiting",
      alert: false,
      mergeHeld: false,
      tooltip: "Continue after:\n○ Producer finishes its turn",
      card: { after: true, lead: "Producer", more: 0 },
    };
    type Marks = {
      draft: boolean;
      queue?: ThreadQueuedMessageState;
      dependency: boolean;
      thinking: boolean;
    };
    // One list for the whole run: a mark change alone must reach the card,
    // without the list re-presenting its rows.
    const threads = [thread("a", { hasAgentCommands: true })];
    const element = (marks: Marks) => (
      <ThreadDependencyIndicatorsContext.Provider
        value={{ byThreadKey: new Map(marks.dependency ? [["codex:a", indicator]] : []), open: vi.fn() }}
      >
        {sidebarElement({
          threads,
          draftThreadKeys: marks.draft ? { "codex:a": true } : {},
          queuedMessageThreadKeys: marks.queue ? { "codex:a": marks.queue } : {},
          thinkingThreadKeys: marks.thinking ? { "codex:a": true } : {},
        })}
      </ThreadDependencyIndicatorsContext.Provider>
    );

    // Rule: while the card is up, it has a row for a mark exactly while the
    // row shows that mark, the `>_` mark and "command running" agree, and
    // pointing at a mark marks its row. Draft, queue and Continue After reach
    // the card by three different paths (props, props, context).
    it("for any sequence of draft, queue, Continue After and turn changes", () => {
      fc.assert(
        fc.property(
          fc.array(
            fc.oneof(
              fc.constant({ kind: "draft" as const }),
              fc.constantFrom<ThreadQueuedMessageState | undefined>(undefined, "held", "scheduled", "queued")
                .map((queue) => ({ kind: "queue" as const, queue })),
              fc.constant({ kind: "dependency" as const }),
              fc.constant({ kind: "thinking" as const }),
            ),
            { minLength: 4, maxLength: 10, size: "max" },
          ),
          (commands) => {
            const marks: Marks = { draft: false, dependency: false, thinking: false };
            const view = render(element(marks));
            try {
              hoverOpen("a");
              for (const command of commands) {
                if (command.kind === "draft") marks.draft = !marks.draft;
                if (command.kind === "queue") marks.queue = command.queue;
                if (command.kind === "dependency") marks.dependency = !marks.dependency;
                if (command.kind === "thinking") marks.thinking = !marks.thinking;
                view.rerender(element(marks));
                const shown = card();
                expect(shown, "card stays up").not.toBeNull();
                const named = new Set(
                  [...row("a").querySelectorAll<HTMLElement>("[data-card-fact]")].map((mark) => mark.dataset.cardFact),
                );
                for (const fact of ["draft", "queue", "continueAfter"]) {
                  expect(shown!.querySelector(`[data-fact='${fact}']`) !== null, `${fact} row`).toBe(named.has(fact));
                }
                const commandMark = row("a").querySelector(".thread-row__agent-command") !== null;
                expect(commandMark).toBe(!marks.thinking);
                expect(shown!.querySelector(".thread-info-card__eyebrow-text")?.textContent?.includes("command running"))
                  .toBe(commandMark);
                for (const fact of ["draft", "queue", "continueAfter"].filter((name) => named.has(name))) {
                  const mark = row("a").querySelector<HTMLElement>(`.thread-row__chips [data-card-fact='${fact}']`)!;
                  move(rowTitle("a"), mark);
                  expect(card()!.querySelector(`[data-fact='${fact}']`)).toHaveClass("thread-info-card__fact--pointed");
                  move(mark, rowTitle("a"));
                }
              }
            } finally {
              view.unmount();
            }
          },
        ),
        { numRuns: 5 },
      );
    });
  });

  // The card's options now change with every turn start and end, draft and
  // queued message anywhere in the list. A closed card must build nothing for
  // them, and an open one must rebuild only its own row's facts, whatever the
  // list's length.
  it.each([10, 20, 40])("rebuilds no card facts per list change beyond the open row's (%i rows)", (count) => {
    const threads = Array.from({ length: count }, (_, index) => thread(`t${index}`, { updatedAt: count - index }));
    const element = (step: number) => sidebarElement({
      threads,
      thinkingThreadKeys: { [`codex:t${step % count}`]: true },
      draftThreadKeys: { [`codex:t${(step + 1) % count}`]: step % 2 === 0 },
      queuedMessageThreadKeys: { [`codex:t${(step + 2) % count}`]: "queued" },
    });
    const view = render(element(0));
    const facts = vi.spyOn(threadInfo, "threadInfoRowFacts");
    for (let step = 1; step <= 8; step++) view.rerender(element(step));
    const closed = facts.mock.calls.length;
    hoverOpen("t0");
    facts.mockClear();
    for (let step = 9; step <= 16; step++) view.rerender(element(step));
    const open = facts.mock.calls.length;
    if (process.env.CARD_FACTS_SCALING_REPORT) console.info({ count, closed, open });
    // Measured 2 per change at 10, 20 and 40 rows, the same as before the
    // card read these maps (the list's own re-presentation also redraws it).
    expect(closed).toBe(0);
    expect(open).toBeLessThanOrEqual(2 * 8);
  });

  describe("the PR fact row", () => {
    function showRects(): void {
      vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
        () => [new DOMRect(0, 0, 40, 16)] as unknown as DOMRectList,
      );
    }

    it("opens one PR's own card", () => {
      showRects();
      renderSidebar({ threads: [thread("a", { prs: [pr(7)] })] });
      const shown = hoverOpen("a");
      const fact = within(shown).getByRole("button", { name: /\. Open pull request #7$/, hidden: true });
      expect(fact).toHaveTextContent("#7 · ");
      fireEvent.click(fact);
      expect(document.activeElement).toBe(row("a").querySelector("[data-pr-chip]"));
    });

    it("shows several as the lead PR and +N, and opens the row's rollup card", () => {
      showRects();
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      renderSidebar({ threads: [thread("a", { prs: [pr(7), pr(8), pr(9)] })] });
      const shown = hoverOpen("a");
      const fact = within(shown).getByRole("button", { name: /\. Show 3 pull requests, #\d+ leading$/, hidden: true });
      expect(fact.textContent).toMatch(/#\d+ \+2/);
      expect(fact).not.toHaveTextContent("more");
      fireEvent.click(fact);
      expect(card()).toBeNull();
      expect(row("a").querySelector("[data-pr-rollup]")).toHaveAttribute("aria-expanded", "true");
      expect(document.querySelector(".pr-rollup-popover")).not.toBeNull();
      expect(open).not.toHaveBeenCalled();
    });

    it("opens the lead PR where the row's density hides its rollup", () => {
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      renderSidebar({ threads: [thread("a", { prs: [pr(7), pr(8)] })] });
      fireEvent.click(within(hoverOpen("a")).getByRole("button", { name: /\. Show 2 pull requests/, hidden: true }));
      expect(open).toHaveBeenCalledWith(expect.stringMatching(/\/pull\/[78]$/), "_blank", "noopener,noreferrer");
    });
  });

  it("ignores a late application list after moving to a peer with no usable terminal", async () => {
    let resolveLab!: (result: { applications: DesktopApplicationsSnapshot }) => void;
    const lab = new Promise<{ applications: DesktopApplicationsSnapshot }>((resolve) => { resolveLab = resolve; });
    const readApplications = vi.fn()
      .mockReturnValueOnce(lab)
      .mockResolvedValueOnce({ applications: {
        ...APPLICATIONS,
        terminals: APPLICATIONS.terminals.map((terminal) => ({ ...terminal, canOpenWorkspace: false })),
      } });
    (window as { pwragent?: unknown }).pwragent = { openApplication: vi.fn(), readApplications, applicationWorkspaceExists: async () => true };
    renderSidebar({ applications: APPLICATIONS, threads: [peerThread("a"), peerThread("b", "build")] });
    const first = screen.getByText("Thread a");
    move(document.querySelector(".sidebar")!, first);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    await act(async () => {
      move(first, screen.getByText("Thread b"));
      vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
    });
    await act(async () => resolveLab({ applications: APPLICATIONS }));
    expect(card()).toHaveTextContent("build-mini");
    expect(within(card()!).queryByRole("button", { name: /Open terminal|Open in/, hidden: true })).toBeNull();
    expect(readApplications.mock.calls).toEqual([
      [{ federationTarget: { scope: "remote", instanceId: "lab" } }],
      [{ federationTarget: { scope: "remote", instanceId: "build" } }],
    ]);
  });

  it("shares an in-flight discovery across a peer's cards and retries after failure", async () => {
    let rejectRead!: (error: Error) => void;
    const pending = new Promise((_, reject) => { rejectRead = reject; });
    const readApplications = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({
      applications: { ...APPLICATIONS, preferredTerminalId: { value: "uninstalled", source: "config" } },
    });
    const openApplication = vi.fn(async () => ({}));
    (window as { pwragent?: unknown }).pwragent = { readApplications, openApplication, applicationWorkspaceExists: async () => true };
    const peers = [peerThread("a"), peerThread("b")];
    const view = renderSidebar({ threads: peers });
    const first = screen.getByText("Thread a");
    const second = screen.getByText("Thread b");
    move(document.querySelector(".sidebar")!, first);
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    moveAndRest(first, second);
    expect(readApplications).toHaveBeenCalledTimes(1);
    await act(async () => rejectRead(new Error("Peer disconnected")));
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    view.rerender(sidebarElement({ threads: [{ ...peers[0]!, title: "Thread a updated" }, peers[1]!] }));
    expect(readApplications).toHaveBeenCalledTimes(1);
    await act(async () => {
      move(second, screen.getByText("Thread a updated"));
      vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
    });
    expect(readApplications).toHaveBeenCalledTimes(2);
    fireEvent.click(within(card()!).getByRole("button", { name: "Open terminal on lab-mini", hidden: true }));
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "ghostty", kind: "terminal", targetPath: "/wt/mathathon",
      federationTarget: { scope: "remote", instanceId: "lab" },
    });
  });

  it("shares a pending folder check for the same peer and path, then checks again on the next visit", async () => {
    let confirm!: (exists: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { confirm = resolve; });
    const applicationWorkspaceExists = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValue(false);
    (window as { pwragent?: unknown }).pwragent = {
      openApplication: vi.fn(), readApplications: async () => ({ applications: APPLICATIONS }), applicationWorkspaceExists,
    };
    const otherFolder = peerThread("d");
    otherFolder.linkedDirectories = [{ ...otherFolder.linkedDirectories![0]!, worktreePath: "/wt/other" }];
    renderSidebar({ threads: [peerThread("a"), peerThread("b"), peerThread("c", "build"), otherFolder] });
    const a = screen.getByText("Thread a");
    const b = screen.getByText("Thread b");
    const c = screen.getByText("Thread c");
    const d = screen.getByText("Thread d");
    move(document.querySelector(".sidebar")!, a);
    await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    await act(async () => {
      move(a, c);
      vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
    });
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    await act(async () => {
      move(c, d);
      vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
    });
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    await act(async () => {
      move(d, b);
      vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
    });
    await act(async () => confirm(true));
    expect(within(card()!).getByRole("button", { name: "Open terminal on lab-mini", hidden: true })).toBeInTheDocument();
    const check = (instanceId: string, targetPath: string) => [{ federationTarget: { scope: "remote", instanceId }, targetPath }];
    expect(applicationWorkspaceExists.mock.calls).toEqual([
      check("lab", "/wt/mathathon"), check("build", "/wt/mathathon"), check("lab", "/wt/other"),
    ]);
    await act(async () => {
      move(b, a);
      vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
    });
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    expect(applicationWorkspaceExists).toHaveBeenCalledTimes(4);
  });

  it("requires the owner to confirm the projected row's primary folder still exists", async () => {
    const applicationWorkspaceExists = vi.fn(async () => false);
    (window as { pwragent?: unknown }).pwragent = {
      openApplication: vi.fn(), readApplications: vi.fn(async () => ({ applications: APPLICATIONS })), applicationWorkspaceExists,
    };
    renderSidebar({ threads: [projectedRow(peerThread("a"))] });
    move(document.querySelector(".sidebar")!, screen.getByText("Thread a"));
    await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(card()).toHaveTextContent("lab-mini");
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    expect(applicationWorkspaceExists.mock.calls).toEqual([[
      { federationTarget: { scope: "remote", instanceId: "lab" }, targetPath: "/wt/mathathon" },
    ]]);
  });

  it("skips applicationWorkspaceExists across N hovered cards when the remote peer exposes no terminals", async () => {
    const emptyApps = {
      ...APPLICATIONS,
      editors: [],
      terminals: [],
    };
    const readApplications = vi.fn(async () => ({ applications: emptyApps }));
    const applicationWorkspaceExists = vi.fn(async () => true);
    (window as { pwragent?: unknown }).pwragent = {
      openApplication: vi.fn(),
      readApplications,
      applicationWorkspaceExists,
    };
    const threads = ["a", "b", "c", "d"].map((id) => {
      const row = peerThread(id);
      row.linkedDirectories = [{ ...row.linkedDirectories![0]!, worktreePath: `/wt/${id}` }];
      return row;
    });
    renderSidebar({ threads });
    const a = screen.getByText("Thread a");
    move(document.querySelector(".sidebar")!, a);
    await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    let previous = a;
    for (const label of ["Thread b", "Thread c", "Thread d"]) {
      const next = screen.getByText(label);
      await act(async () => {
        move(previous, next);
        vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS);
      });
      previous = next;
    }
    expect(readApplications).toHaveBeenCalledTimes(1);
    expect(applicationWorkspaceExists).not.toHaveBeenCalled();
  });

  it("removes the terminal from an open card when the owner revokes remote_window", async () => {
    const readApplications = vi.fn(async () => ({ applications: APPLICATIONS }));
    (window as { pwragent?: unknown }).pwragent = { openApplication: vi.fn(), readApplications, applicationWorkspaceExists: async () => true };
    const peer = peerThread("a");
    const view = renderSidebar({ threads: [peer] });
    move(document.querySelector(".sidebar")!, screen.getByText("Thread a"));
    await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
    expect(within(card()!).getByRole("button", { name: "Open terminal on lab-mini", hidden: true })).toBeInTheDocument();
    view.rerender(sidebarElement({ threads: [{
      ...peer, federation: { ...peer.federation!, capabilities: [] },
    }] }));
    expect(card()).toHaveTextContent("lab-mini");
    expect(within(card()!).queryByRole("button", { name: /Open terminal/, hidden: true })).toBeNull();
    expect(readApplications).toHaveBeenCalledTimes(1);
  });

  it.each(["disconnected", "no grant", "hibernated checkout", "no folder"] as const)(
    "skips peer application discovery for a thread with %s",
    async (reason) => {
      const readApplications = vi.fn(async () => ({ applications: APPLICATIONS }));
      (window as { pwragent?: unknown }).pwragent = { openApplication: vi.fn(), readApplications, applicationWorkspaceExists: async () => true };
      const peer = peerThread("a");
      if (reason === "disconnected") peer.federation!.peerStatus = "disconnected";
      if (reason === "no grant") peer.federation!.capabilities = ["turn_control"];
      if (reason === "hibernated checkout") peer.checkoutHibernated = true;
      if (reason === "no folder") peer.linkedDirectories = [];
      renderSidebar({ applications: APPLICATIONS, threads: [projectedRow(peer)] });
      move(document.querySelector(".sidebar")!, screen.getByText("Thread a"));
      await act(async () => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS));
      expect(card()).toHaveTextContent("lab-mini");
      expect(within(card()!).queryByRole("button", { name: /Open terminal|Open in/, hidden: true })).toBeNull();
      expect(readApplications).not.toHaveBeenCalled();
    },
  );
});

// Model: wherever the pointer comes to rest in the sidebar, the card shown is
// that spot's card (a row's thread card, a chip's PR card, the card it is
// on, or none outside), and at most one card is ever up. The rendered
// sidebar, its rows, PR chips and the shared hover-card bridge are real.
describe("sidebar hover cards, modeled", () => {
  type Spot =
    | { kind: "outside" }
    | { kind: "row"; id: string }
    | { kind: "chip"; id: string }
    | { kind: "card" };
  type Step = { kind: "go"; to: Spot } | { kind: "wait"; ms: number } | { kind: "settle" };

  const IDS = ["a", "b", "c"] as const;
  const PR_NUMBER: Record<string, number> = { a: 100, b: 101, c: 102 };
  /** Longer than every delay, rest and grace the cards use. */
  const SETTLE_MS = 2_000;

  const id = fc.constantFrom(...IDS);
  const spot: fc.Arbitrary<Spot> = fc.oneof(
    { weight: 1, arbitrary: fc.constant({ kind: "outside" as const }) },
    { weight: 3, arbitrary: id.map((value) => ({ kind: "row" as const, id: value })) },
    { weight: 3, arbitrary: id.map((value) => ({ kind: "chip" as const, id: value })) },
    { weight: 2, arbitrary: fc.constant({ kind: "card" as const }) },
  );
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 4, arbitrary: spot.map((to) => ({ kind: "go" as const, to })) },
    {
      weight: 3,
      arbitrary: fc.constantFrom(40, 100, 140, 160, 260, 400, 700).map((ms) => ({ kind: "wait" as const, ms })),
    },
    { weight: 1, arbitrary: fc.constant({ kind: "settle" as const }) },
  );
  const steps = fc.array(step, { minLength: 1, maxLength: 16, size: "max" });

  /**
   * Time passes a frame at a time, each in its own `act`, as a browser runs
   * each timer as its own task and React's effects between them. One long
   * `act` defers every effect to its end, a schedule no browser produces.
   */
  function advance(ms: number): void {
    for (let left = ms; left > 0; left -= 16) {
      act(() => vi.advanceTimersByTime(Math.min(16, left)));
    }
  }

  function shownCards(): HTMLElement[] {
    return [...document.querySelectorAll<HTMLElement>(".pr-status-card")];
  }

  function describeCards(): string[] {
    return shownCards().map((shown) => (shown.classList.contains("sidebar-thread-card")
      ? `thread ${IDS.find((value) => shown.textContent?.includes(`Thread ${value}`)) ?? "?"}`
      : `pr ${Object.values(PR_NUMBER).find((value) => shown.textContent?.includes(`#${value}`)) ?? "?"}`));
  }

  function replay(plan: Step[]): void {
    const view = renderSidebar({
      threads: IDS.map((value, index) => thread(value, { updatedAt: 10 - index, prs: [pr(PR_NUMBER[value]!)] })),
    });
    try {
      let at: Element = document.body;
      let spotNow: Spot = { kind: "outside" };
      // The card the pointer entered, while it stays on that card.
      let enteredCard: string | undefined;
      const elementFor = (to: Spot): Element | null => {
        if (to.kind === "outside") return document.body;
        if (to.kind === "row") return rowTitle(to.id);
        if (to.kind === "chip") return row(to.id).querySelector("[data-pr-chip]");
        return shownCards()[0] ?? null;
      };
      const check = (label: string): void => {
        advance(SETTLE_MS);
        const expected = spotNow.kind === "outside" ? []
          : spotNow.kind === "row" ? [`thread ${spotNow.id}`]
            : spotNow.kind === "chip" ? [`pr ${PR_NUMBER[spotNow.id]}`]
              : [enteredCard!];
        expect({ label, cards: describeCards() }).toEqual({ label, cards: expected });
      };
      plan.forEach((next, index) => {
        if (next.kind === "wait") {
          advance(next.ms);
        } else if (next.kind === "settle") {
          check(`settle at step ${index}`);
        } else {
          const to = elementFor(next.to);
          // Replay guard: a card can be entered only while one is up.
          if (!to || to === at) return;
          if (next.to.kind === "card") enteredCard = describeCards()[0];
          move(at, to);
          at = to;
          spotNow = next.to;
        }
        expect(shownCards().length, `one card at most after step ${index}`).toBeLessThanOrEqual(1);
      });
      check("final");
    } finally {
      view.unmount();
    }
  }

  // The operator's report: the PR card opened from the chip, then the pointer
  // went back onto the row and stayed; the row's card never came.
  it("shows the row's card after its PR chip's card once the pointer rests on the row", () => {
    replay([
      { kind: "go", to: { kind: "row", id: "a" } },
      { kind: "go", to: { kind: "chip", id: "a" } },
      { kind: "wait", ms: 400 },
      { kind: "go", to: { kind: "row", id: "a" } },
    ]);
  });

  // Found by the model: arriving in the row straight onto the chip whose
  // card is up (a fast move, or back from that card) started the row's card,
  // which took over while the pointer rested on the chip.
  it("keeps the chip's card when the pointer comes straight back onto the chip", () => {
    replay([
      { kind: "go", to: { kind: "chip", id: "a" } },
      { kind: "settle" },
      { kind: "go", to: { kind: "outside" } },
      { kind: "go", to: { kind: "chip", id: "a" } },
      { kind: "wait", ms: 40 },
    ]);
  });

  // Found by the model on the pre-fix code: from one row's PR chip straight
  // onto the next row's chip, the pointer resting there got no card at all.
  it("shows the next row's PR card when the pointer moves chip to chip", () => {
    replay([
      { kind: "go", to: { kind: "chip", id: "a" } },
      { kind: "wait", ms: 260 },
      { kind: "go", to: { kind: "chip", id: "b" } },
      { kind: "wait", ms: 40 },
    ]);
  });

  // Found by the model with the row's pending card left running after the
  // pointer moved onto a chip: through another row onto its chip, the
  // pointer resting there ended with no card at all.
  it("shows a chip's PR card after the pointer crossed its row to reach it", () => {
    replay([
      { kind: "go", to: { kind: "chip", id: "a" } },
      { kind: "wait", ms: 700 },
      { kind: "go", to: { kind: "row", id: "c" } },
      { kind: "go", to: { kind: "chip", id: "c" } },
      { kind: "wait", ms: 40 },
    ]);
  });

  it("shows the card for wherever the pointer rests", () => {
    fc.assert(fc.property(steps, (plan) => replay(plan)), {
      // A mounted sidebar keeps five generated runs (see
      // docs/property-model-oracle-testing.md). Raise this locally to
      // search wider; 2000 runs passed when the cases above were pinned.
      numRuns: 5,
    });
  });
});

/*
 * The `+N PRs` list is one of the sidebar's cards. Oracle: wherever the
 * pointer rests, exactly the card that place asks for is up, and at no
 * step do two of the sidebar's cards show together. The list's own row card
 * (a PR chip in the list) is the list's, beside it, and counts with it.
 *
 * Found on the pre-fix code: from a thread's row onto its `+N PRs` chip, the
 * list opened over the row while the thread's card stayed beside the sidebar.
 */
describe("sidebar hover cards with a PR list, modeled", () => {
  type Spot =
    | { kind: "outside" }
    | { kind: "row"; id: "a" | "b" }
    | { kind: "chip" }
    | { kind: "more" }
    | { kind: "list" }
    | { kind: "listRow" };
  type Step =
    | { kind: "go"; to: Spot }
    | { kind: "click" }
    | { kind: "wait"; ms: number }
    | { kind: "settle" }
    // Dismissals and layout under the pointer: Escape, a press outside the
    // sidebar, and a scroll of the sidebar.
    | { kind: "escape" }
    | { kind: "press" }
    | { kind: "scroll" };

  const LIST_PRS = [100, 101, 102];
  const CHIP_PR = 200;
  const SETTLE_MS = 2_000;

  const spot: fc.Arbitrary<Spot> = fc.oneof(
    { weight: 1, arbitrary: fc.constant({ kind: "outside" as const }) },
    { weight: 3, arbitrary: fc.constantFrom("a" as const, "b" as const).map((id) => ({ kind: "row" as const, id })) },
    { weight: 2, arbitrary: fc.constant({ kind: "chip" as const }) },
    { weight: 3, arbitrary: fc.constant({ kind: "more" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "list" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "listRow" as const }) },
  );
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 4, arbitrary: spot.map((to) => ({ kind: "go" as const, to })) },
    {
      weight: 3,
      arbitrary: fc.constantFrom(40, 100, 160, 260, 400, 700).map((ms) => ({ kind: "wait" as const, ms })),
    },
    { weight: 1, arbitrary: fc.constant({ kind: "click" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "settle" as const }) },
    { weight: 1, arbitrary: fc.constantFrom("escape" as const, "press" as const, "scroll" as const).map((kind) => ({ kind })) },
  );
  const steps = fc.array(step, { minLength: 1, maxLength: 16, size: "max" });

  /** Every sidebar spot the model rests on lies under this point; outside is clear of them all. */
  const OVER = { clientX: 100, clientY: 140 };
  const CLEAR = { clientX: 900, clientY: 800 };

  /** A frame at a time, each in its own `act`, as a browser runs timers. */
  function advance(ms: number): void {
    for (let left = ms; left > 0; left -= 16) {
      act(() => vi.advanceTimersByTime(Math.min(16, left)));
    }
  }

  function list(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".pr-rollup-popover");
  }

  function moreChip(): HTMLElement {
    return row("a").querySelector<HTMLElement>(".thread-row__pr-overflow [data-pr-rollup]")!;
  }

  /**
   * Every sidebar layer up now, by what it is about. The list's own row card
   * (`row N`) is the one a list row names in `aria-describedby`; any other PR
   * card (`pr N`), the lead chip's for a listed PR included, is a sidebar card.
   */
  function layers(): string[] {
    const shown = [...document.querySelectorAll<HTMLElement>(".pr-status-card")].map((layer) => {
      if (layer.classList.contains("sidebar-thread-card")) {
        return `thread ${["a", "b"].find((id) => layer.textContent?.includes(`Thread ${id}`)) ?? "?"}`;
      }
      const number = [...LIST_PRS, CHIP_PR].find((value) => layer.textContent?.includes(`#${value}`));
      const rowCard = layer.id !== "" && Boolean(list()?.querySelector(
        `.pr-rollup-popover__row[aria-describedby~="${layer.id}"]`,
      ));
      return `${rowCard ? "row" : "pr"} ${number ?? "?"}`;
    });
    if (list()) shown.push("list");
    return shown.sort();
  }

  function replay(plan: Step[]): void {
    const view = renderSidebar({
      threads: [
        thread("a", { updatedAt: 10, prs: LIST_PRS.map(pr) }),
        thread("b", { updatedAt: 9, prs: [pr(CHIP_PR)] }),
      ],
    });
    // Staleness of a pointer's path is read from `performance.now()`; jsdom
    // stamps events with the fake clock.
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    try {
      expect(moreChip()).not.toBeNull();
      let at: Element = document.body;
      let spotNow: Spot = { kind: "outside" };
      // The model's clock, for the hover grace a held list gets on leaving.
      let clock = 0;
      const tick = (ms: number): void => {
        advance(ms);
        clock += ms;
      };
      // After Escape or a press, nothing shows until the pointer moves on.
      let quiet = false;
      // A scroll moved the chip while the pointer held the list: leaving the
      // list (and its grace) closes it, pinned or not; back on the chip, it
      // rejoins the chip.
      let anchorLost = false;
      let leftListAt: number | undefined;
      // Where a pinned list closed under the pointer, the card a refused hover
      // asked for may or may not show: no hover retries a refused card.
      let relaxed = false;
      const inListSpot = (where: Spot): boolean => where.kind === "list" || where.kind === "listRow";
      // A held list whose chip moved closes once its leave grace ends.
      const resolveLostAnchor = (): void => {
        if (!anchorLost || inListSpot(spotNow) || spotNow.kind === "more") return;
        if (leftListAt === undefined || clock - leftListAt < HOVER_TRANSITION_GRACE_MS) return;
        anchorLost = false;
        pinned = false;
        rowPr = undefined;
        relaxed = true;
      };
      // A click pins the list, a second closes it: closed there, it stays
      // closed until the pointer comes back to the chip.
      let pinned = false;
      let dismissed = false;
      // The PR whose row card is up: the list orders its rows. A row's card
      // stays while the pointer is anywhere in the list, so it can cross the
      // list to reach the card; leaving the list closes it.
      let rowPr: string | undefined;
      const elementFor = (to: Spot): Element | null => {
        if (to.kind === "outside") return document.body;
        if (to.kind === "row") return rowTitle(to.id);
        if (to.kind === "chip") return row("b").querySelector("[data-pr-chip]");
        if (to.kind === "more") return moreChip();
        if (to.kind === "list") return list();
        return list()?.querySelector(".pr-rollup-popover__chip .pr-chip__label") ?? null;
      };
      const expected = (): string[] => {
        if (quiet) return [];
        const inList = spotNow.kind === "listRow" || spotNow.kind === "list";
        const rowCard = inList && rowPr ? [`row ${rowPr}`] : [];
        if (pinned) {
          // A clicked list holds its place wherever the pointer rests.
          return ["list", ...rowCard];
        }
        switch (spotNow.kind) {
          case "outside": return [];
          case "row": return [`thread ${spotNow.id}`];
          case "chip": return [`pr ${CHIP_PR}`];
          case "more": return dismissed ? [] : ["list"];
          case "list": case "listRow": return ["list", ...rowCard];
        }
      };
      const check = (label: string): void => {
        tick(SETTLE_MS);
        resolveLostAnchor();
        const want = expected().sort();
        const now = layers();
        if (relaxed && now.length === 0) return;
        expect({ label, layers: now }).toEqual({ label, layers: want });
      };
      plan.forEach((next, index) => {
        resolveLostAnchor();
        if (next.kind === "wait") {
          tick(next.ms);
        } else if (next.kind === "settle") {
          check(`settle at step ${index}`);
        } else if (next.kind === "click") {
          // Only the `+N PRs` chip is clicked: a click elsewhere opens a thread or a PR.
          if (spotNow.kind !== "more" || quiet) return;
          fireEvent.click(moreChip());
          pinned = !pinned;
          dismissed = !pinned;
        } else if (next.kind === "escape" || next.kind === "press") {
          // A press lands only outside: anywhere else it opens a thread or a PR.
          if (next.kind === "press" && spotNow.kind !== "outside") return;
          if (next.kind === "escape") fireEvent.keyDown(document, { key: "Escape" });
          else fireEvent.pointerDown(document.body, CLEAR);
          quiet = true;
          pinned = false;
          anchorLost = false;
          rowPr = undefined;
          relaxed = false;
        } else if (next.kind === "scroll") {
          const listUp = list() !== null;
          fireEvent.scroll(document.querySelector(".sidebar")!);
          if (listUp && (inListSpot(spotNow)
            || (leftListAt !== undefined && clock - leftListAt < HOVER_TRANSITION_GRACE_MS && spotNow.kind !== "more"))) {
            // Held (the pointer is in it, or left it within the grace): it stays.
            anchorLost = true;
          } else if (listUp && pinned && spotNow.kind !== "more") {
            // Nothing holds it and the pointer is not on its chip: it closes.
            pinned = false;
            rowPr = undefined;
            relaxed = true;
          }
          // Otherwise the cards follow the triggers the pointer rests on.
        } else {
          const to = elementFor(next.to);
          // Replay guard: the list and its rows exist only while it is up.
          if (!to || to === at) return;
          if (inListSpot(spotNow) && !inListSpot(next.to)) leftListAt = clock;
          move(at, to);
          fireEvent.mouseMove(to, next.to.kind === "outside" ? CLEAR : OVER);
          at = to;
          spotNow = next.to;
          dismissed = false;
          quiet = false;
          relaxed = false;
          if (next.to.kind === "more") anchorLost = false;
          if (next.to.kind === "listRow") rowPr = /#(\d+)/.exec(to.textContent ?? "")?.[1];
          else if (next.to.kind !== "list") rowPr = undefined;
        }
        const now = layers();
        const sidebarCards = now.filter((layer) => layer !== "list" && !layer.startsWith("row "));
        expect({ step: index, layers: now }, "the list never shows with another sidebar card")
          .toSatisfy(() => !(list() && sidebarCards.length > 0) && sidebarCards.length <= 1);
      });
      check("final");
    } finally {
      view.unmount();
    }
  }

  // The operator's report: the thread's card stayed up beside the list.
  it("replaces the thread's card with the list from the row's `+N PRs` chip", () => {
    replay([
      { kind: "go", to: { kind: "row", id: "a" } },
      { kind: "settle" },
      { kind: "go", to: { kind: "more" } },
      { kind: "settle" },
      { kind: "go", to: { kind: "list" } },
      { kind: "go", to: { kind: "listRow" } },
    ]);
  });

  it("replaces the thread's card with the list at once on a click", () => {
    replay([
      { kind: "go", to: { kind: "row", id: "a" } },
      { kind: "settle" },
      { kind: "go", to: { kind: "more" } },
      { kind: "click" },
    ]);
  });

  // Found by the model: the list's hover delay ignored Escape (and a
  // scroll, blur or resize), which end a PR chip's delay, so Escape on the
  // chip still opened the list a moment later.
  it("opens no list after Escape during the chip's hover delay", () => {
    replay([
      { kind: "go", to: { kind: "more" } },
      { kind: "escape" },
      { kind: "settle" },
    ]);
  });

  // Found by the model on the first fix for the case above: a scroll during
  // the delay ended it even with the pointer still on the chip, where a
  // tooltip's delay follows its trigger.
  it("opens the list after a scroll that leaves the chip under the pointer", () => {
    replay([
      { kind: "go", to: { kind: "more" } },
      { kind: "scroll" },
    ]);
  });

  // Found by the model: from the list back onto its chip, a scroll within
  // the list's leave grace counted the list as held, so it closed when the
  // grace ended, under a pointer resting on its chip.
  it("keeps a pinned list whose chip the pointer came back to through a scroll", () => {
    replay([
      { kind: "go", to: { kind: "more" } },
      { kind: "click" },
      { kind: "go", to: { kind: "list" } },
      { kind: "go", to: { kind: "more" } },
      { kind: "scroll" },
      { kind: "wait", ms: 300 },
      { kind: "settle" },
    ]);
  });

  // Found by the model: with the list pinned, a PR chip's card waited out
  // its delay; Escape closed the list, which claims the key, so the waiting
  // card never heard it and opened under a pointer just dismissed.
  it("opens no PR card waiting under a pinned list after Escape closes the list", () => {
    replay([
      { kind: "go", to: { kind: "more" } },
      { kind: "click" },
      { kind: "go", to: { kind: "chip" } },
      { kind: "escape" },
      { kind: "settle" },
    ]);
  });

  // Found by the model: with row b's card up and the pointer resting on row
  // a (its swap waiting out the rest), a scroll closed the card for row b,
  // which no longer held the pointer, and cancelled the swap with it: no
  // card at all for the row under the pointer.
  it("swaps to the row under the pointer when a scroll ends the other row's card", () => {
    replay([
      { kind: "go", to: { kind: "row", id: "a" } },
      { kind: "settle" },
      { kind: "go", to: { kind: "row", id: "b" } },
      { kind: "wait", ms: 160 },
      { kind: "go", to: { kind: "row", id: "a" } },
      { kind: "scroll" },
    ]);
  });

  it("gives the sidebar back to a PR chip's card from the list", () => {
    replay([
      { kind: "go", to: { kind: "more" } },
      { kind: "settle" },
      { kind: "go", to: { kind: "list" } },
      { kind: "go", to: { kind: "chip" } },
    ]);
  });

  /*
   * A pointer still heading for the list keeps it, however slowly it crosses
   * the rest of its own row: the row's card takes over only once the pointer
   * stops or turns away. Found on the pre-fix code: the row's card waited
   * its 600ms delay, then took over while the pointer was still on its way.
   * Property: for any glide speed toward the list, nothing replaces it while
   * the pointer moves; once it rests on the row, the row's card does.
   */
  it("keeps the list for a pointer crossing its row toward it, at any speed", () => {
    // jsdom stamps events with the fake clock; the bridge reads staleness
    // from `performance.now()`, which fake timers leave alone.
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const layout = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      // The list where it opens: past the sidebar's edge, level with the chip.
      if (this.classList.contains("pr-rollup-popover")) return new DOMRect(450, 120, 340, 200);
      return layout.call(this);
    });
    const cross = (from: Element, to: Element, x: number, y: number): void => {
      fireEvent.mouseOut(from, { relatedTarget: to, clientX: x, clientY: y });
      fireEvent.mouseOver(to, { relatedTarget: from, clientX: x, clientY: y });
      fireEvent.mouseMove(to, { clientX: x, clientY: y });
    };
    fc.assert(fc.property(
      // Pixels per 16ms frame: 1px crosses the row in about two seconds.
      fc.integer({ min: 1, max: 6 }),
      (pxPerFrame) => {
        const view = renderSidebar({ threads: [thread("a", { updatedAt: 10, prs: LIST_PRS.map(pr) })] });
        try {
          cross(document.querySelector(".sidebar")!, moreChip(), 280, 140);
          act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
          expect(list()).not.toBeNull();
          for (const x of [282, 284]) fireEvent.mouseMove(moreChip(), { clientX: x, clientY: 140 });
          cross(moreChip(), rowTitle("a"), 286, 140);
          for (let x = 286 + pxPerFrame; x < 440; x += pxPerFrame) {
            fireEvent.mouseMove(rowTitle("a"), { clientX: x, clientY: 140 });
            act(() => vi.advanceTimersByTime(16));
            expect({ x, list: Boolean(list()), threadCard: Boolean(card()) })
              .toEqual({ x, list: true, threadCard: false });
          }
          // At rest on the row, it asks about the row.
          advance(SETTLE_MS);
          expect({ list: Boolean(list()), threadCard: card()?.textContent?.includes("Thread a") })
            .toEqual({ list: false, threadCard: true });
        } finally {
          view.unmount();
        }
      },
    ), {
      numRuns: 5,
      // The slowest hand, which took longest to fail on the pre-fix code.
      examples: [[1]],
    });
  });

  // Found in review: the wait for a pointer still heading for the list ran
  // on the host's own timer, so Escape or a scroll that ended the list did
  // not end it, and the row's card opened under a pointer just dismissed.
  it.each(["Escape", "scroll"] as const)("ends the wait for a crossing pointer on %s", (how) => {
    vi.spyOn(performance, "now").mockImplementation(() => Date.now());
    const layout = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("pr-rollup-popover")) return new DOMRect(450, 120, 340, 200);
      return layout.call(this);
    });
    const cross = (from: Element, to: Element, x: number, y: number): void => {
      fireEvent.mouseOut(from, { relatedTarget: to, clientX: x, clientY: y });
      fireEvent.mouseOver(to, { relatedTarget: from, clientX: x, clientY: y });
      fireEvent.mouseMove(to, { clientX: x, clientY: y });
    };
    renderSidebar({ threads: [thread("a", { updatedAt: 10, prs: LIST_PRS.map(pr) })] });
    cross(document.querySelector(".sidebar")!, moreChip(), 280, 140);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    for (const x of [282, 284]) fireEvent.mouseMove(moreChip(), { clientX: x, clientY: 140 });
    cross(moreChip(), rowTitle("a"), 286, 140);
    // Past the row card's own delay, still heading for the list.
    for (let x = 288; x < 380; x += 2) {
      fireEvent.mouseMove(rowTitle("a"), { clientX: x, clientY: 140 });
      act(() => vi.advanceTimersByTime(16));
    }
    expect(list()).not.toBeNull();
    if (how === "Escape") fireEvent.keyDown(document, { key: "Escape" });
    else fireEvent.scroll(document.querySelector(".sidebar")!);
    advance(SETTLE_MS);
    expect({ list: Boolean(list()), threadCard: Boolean(card()) }).toEqual({ list: false, threadCard: false });
  });

  it("shows the card for wherever the pointer rests", () => {
    fc.assert(fc.property(steps, (plan) => replay(plan)), {
      // A mounted sidebar keeps five generated runs (see
      // docs/property-model-oracle-testing.md). Raise this locally to
      // search wider; 300 runs passed when the case below was pinned.
      numRuns: 5,
      examples: [
        // Found on the pre-fix code: a clicked list left the row's card
        // free to open beside it.
        [[
          { kind: "go", to: { kind: "more" } },
          { kind: "click" },
          { kind: "go", to: { kind: "row", id: "a" } },
        ]],
      ],
    });
  });
});

it("keeps Factory's prompt actions off a thread's hover card", () => {
  const submit = vi.fn();
  Object.assign(window, { pwragent: { readFactoryProject: vi.fn(), submitThreadReply: submit } });
  renderSidebar({ threads: [thread("factory-thread", { homeProject: { directoryKey: "dir1" }, prs: [pr(7)] })] });
  const shown = hoverOpen("factory-thread");
  // The card's PR chip, merge and to-do cards carry the PR; Factory sends nothing from here.
  expect(within(shown).queryByRole("button", { name: /merge-ready|Read-only review|Read checks|Feedback|Fix failing CI|Start managed review/ }))
    .toBeNull();
  expect(shown.querySelector(".thread-factory-actions")).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it("hides the PR next-step menu when no selected PR has a step to send", () => {
  Object.assign(window, { pwragent: { submitThreadReply: vi.fn() } });
  renderSidebar({ threads: [thread("green", { prs: [pr(7)] })] });
  fireEvent.contextMenu(row("green").querySelector<HTMLElement>(".thread-row__open")!);
  expect(screen.queryByRole("menuitem", { name: /next step/i })).toBeNull();
});

it("sends the sidebar selection only the steps its PRs need, with its own note, and excludes legacy fork attachments", async () => {
  const submit = vi.fn().mockResolvedValue({ queueStatus: "queued" });
  Object.assign(window, { pwragent: { submitThreadReply: submit } });
  const failing = (number: number): PrSummary => ({ ...pr(number), state: "failing", checkState: "failing" });
  renderSidebar({
    selectedItemKey: "codex:a",
    threads: [
      thread("a", { prs: [failing(7)] }),
      thread("b", { prs: [{ ...pr(8), mergeState: "conflicting", baseRefName: "main" }, { ...pr(9), org: "external-fork" }] }),
      thread("c", { prs: [pr(10)] }),
      thread("d", { prs: [failing(11)], threadStatus: "active" }),
      thread("e", { prs: [pr(12)] }),
    ],
  });
  const open = (id: string) => row(id).querySelector<HTMLElement>(".thread-row__open")!;
  for (const id of ["b", "d", "e"]) fireEvent.click(open(id), { metaKey: true, ctrlKey: true });
  fireEvent.contextMenu(open("a"));
  fireEvent.click(screen.getByRole("menuitem", { name: /next step/i }));
  const dialog = within(screen.getByRole("dialog", { name: "Pull request next steps" }));
  // A thread mid-turn and a green PR have nothing to send; the fork is not listed.
  expect(dialog.getAllByRole("checkbox")).toHaveLength(4);
  expect(dialog.getAllByRole("checkbox").filter((box) => !(box as HTMLInputElement).disabled)).toHaveLength(2);
  expect(dialog.getByText("Turn running in thread…")).toBeVisible();
  expect(dialog.getByText("Checks passed")).toBeVisible();
  expect(dialog.getByText("Fix failing CI")).toBeVisible();
  expect(dialog.getByText("Rebase onto main")).toBeVisible();
  fireEvent.change(dialog.getByLabelText("Note for #8"), { target: { value: "Cover the migration" } });
  await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Send 2 next steps" })); });
  expect(submit.mock.calls.map(([request]) => request.threadId).sort()).toEqual(["a", "b"]);
  for (const [request] of submit.mock.calls) {
    const text: string = request.input[0].text;
    expect(text.includes("Cover the migration")).toBe(request.threadId === "b");
    expect(text).toMatch(request.threadId === "a" ? /^Checks are failing on / : /has merge conflicts with main/);
    expect(text).not.toMatch(/attach_thread_pull_request|decisions_invoke|Address the feedback/);
  }
  expect(dialog.getAllByText("Queued in thread")).toHaveLength(2);
});

it("does not synchronously mount a card for each row crossed during continuous scrolling", () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  renderSidebar({
    threads: [
      thread("a", { updatedAt: 30 }),
      thread("b", { updatedAt: 20 }),
      thread("c", { updatedAt: 10 }),
    ],
  });
  const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
  const rowA = row("a");
  const rowB = row("b");
  const rowC = row("c");
  let activeRow: HTMLElement = rowA;
  const mockRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === sidebar) return new DOMRect(0, 0, 340, 800);
    if (this === activeRow) return new DOMRect(12, 120, 300, 48);
    if (this === rowA || this === rowB || this === rowC) return new DOMRect(12, 220, 300, 48);
    return new DOMRect(350, 120, 300, 200);
  });
  try {
    // Open card for row A via hover rest.
    fireEvent.mouseOver(rowA, { clientX: 80, clientY: 140 });
    fireEvent.mouseMove(rowA, { clientX: 80, clientY: 140 });
    act(() => vi.advanceTimersByTime(600));
    expect(document.querySelector(".sidebar-thread-card")?.textContent).toContain("Thread a");

    // Continuous scroll moves row B under the stationary pointer, then row C.
    activeRow = rowB;
    fireEvent.mouseOut(rowA, { relatedTarget: rowB, clientX: 80, clientY: 140 });
    fireEvent.mouseOver(rowB, { relatedTarget: rowA, clientX: 80, clientY: 140 });
    fireEvent.scroll(sidebar);
    // Mid-scroll must NOT synchronously mount Thread b's card.
    expect(document.querySelector(".sidebar-thread-card")?.textContent ?? "").not.toContain("Thread b");

    act(() => vi.advanceTimersByTime(16));
    activeRow = rowC;
    fireEvent.mouseOut(rowB, { relatedTarget: rowC, clientX: 80, clientY: 140 });
    fireEvent.mouseOver(rowC, { relatedTarget: rowB, clientX: 80, clientY: 140 });
    fireEvent.scroll(sidebar);
    expect(document.querySelector(".sidebar-thread-card")?.textContent ?? "").not.toContain("Thread c");

    // Once scrolling stops and the pointer rests on row C, its card opens.
    act(() => vi.advanceTimersByTime(600));
    expect(document.querySelector(".sidebar-thread-card")?.textContent).toContain("Thread c");
  } finally {
    mockRect.mockRestore();
  }
});

it("preserves a pending row swap when the previous card's leave grace expires after a scroll", () => {
  // Shrunk DST counterexample: leaving card A starts its 300ms leave grace;
  // arriving on row B at t=200ms and scrolling arms a 150ms swap delay.
  // When card A's grace expires at t=300ms (before t=350ms), closing card A
  // must not cancel row B's pending delay.
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  renderSidebar({
    threads: [
      thread("a", { updatedAt: 30 }),
      thread("b", { updatedAt: 20 }),
    ],
  });
  const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
  const rowA = row("a");
  const rowB = row("b");
  let scrollOffset = 0;
  const mockRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === sidebar) return new DOMRect(0, 0, 340, 800);
    if (this === rowA) return new DOMRect(12, 60 - scrollOffset, 300, 44);
    if (this === rowB) return new DOMRect(12, 108 - scrollOffset, 300, 44);
    return new DOMRect(350, 80, 300, 200);
  });
  try {
    fireEvent.mouseOver(rowA, { clientX: 80, clientY: 80 });
    fireEvent.mouseMove(rowA, { clientX: 80, clientY: 80 });
    act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS + 50));
    const cardA = document.querySelector<HTMLElement>(".sidebar-thread-card")!;
    expect(cardA.textContent).toContain("Thread a");

    // Enter card A, then leave it to start the 300ms card leave grace.
    fireEvent.mouseEnter(cardA, { clientX: 380, clientY: 100 });
    fireEvent.mouseLeave(cardA, { relatedTarget: document.body, clientX: 400, clientY: 100 });
    act(() => vi.advanceTimersByTime(200));

    // Move onto row B with 100ms of grace left (< 150ms swap rest) and scroll 8px.
    fireEvent.mouseOver(rowB, { relatedTarget: document.body, clientX: 80, clientY: 120 });
    fireEvent.mouseMove(rowB, { clientX: 80, clientY: 120 });
    scrollOffset = 8;
    fireEvent.scroll(sidebar);

    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS + 2000));
    expect(document.querySelector(".sidebar-thread-card")?.textContent).toContain("Thread b");
  } finally {
    mockRect.mockRestore();
  }
});

it("cancels a post-scroll swap delay when leaving, entering a nested chip, or switching rows while the previous card is in grace", () => {
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  for (const action of ["leave", "chip", "switch"] as const) {
    const view = renderSidebar({
      threads: [
        thread("a", { updatedAt: 30 }),
        thread("b", { updatedAt: 20, prs: [pr(42)] }),
        thread("c", { updatedAt: 10 }),
      ],
    });
    const sidebar = document.querySelector<HTMLElement>(".sidebar")!;
    const rowA = row("a");
    const rowB = row("b");
    const rowC = row("c");
    const chipB = rowB.querySelector<HTMLElement>("[data-hover-card-trigger]")!;
    let scrollOffset = 0;
    const mockRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === sidebar) return new DOMRect(0, 0, 340, 800);
      if (this === rowA) return new DOMRect(12, 60 - scrollOffset, 300, 44);
      if (this === rowB) return new DOMRect(12, 108 - scrollOffset, 300, 44);
      if (this === rowC) return new DOMRect(12, 156 - scrollOffset, 300, 44);
      return new DOMRect(350, 80, 300, 200);
    });
    try {
      // Open card A, enter it, leave it so its 300ms leave grace is active.
      fireEvent.mouseOver(rowA, { clientX: 80, clientY: 80 });
      fireEvent.mouseMove(rowA, { clientX: 80, clientY: 80 });
      act(() => vi.advanceTimersByTime(PROJECT_CARD_HOVER_DELAY_MS + 50));
      const cardA = document.querySelector<HTMLElement>(".sidebar-thread-card")!;
      fireEvent.mouseEnter(cardA, { clientX: 380, clientY: 100 });
      fireEvent.mouseLeave(cardA, { relatedTarget: document.body, clientX: 400, clientY: 100 });
      act(() => vi.advanceTimersByTime(200));

      // Hover row B and scroll 8px to arm row B's post-scroll showAfterDelay
      // while card A is still visible in leave grace.
      fireEvent.mouseOver(rowB, { relatedTarget: document.body, clientX: 80, clientY: 120 });
      fireEvent.mouseMove(rowB, { clientX: 80, clientY: 120 });
      scrollOffset = 8;
      fireEvent.scroll(sidebar);

      if (action === "leave") {
        fireEvent.mouseOut(rowB, { relatedTarget: document.body, clientX: 500, clientY: 500 });
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS + 2000));
        expect(document.querySelector(".sidebar-thread-card")).toBeNull();
      } else if (action === "chip") {
        fireEvent.mouseOver(chipB, { relatedTarget: rowB, clientX: 120, clientY: 120 });
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS + 2000));
        expect(document.querySelector(".sidebar-thread-card")).toBeNull();
      } else {
        fireEvent.mouseOut(rowB, { relatedTarget: rowC, clientX: 80, clientY: 168 });
        fireEvent.mouseOver(rowC, { relatedTarget: rowB, clientX: 80, clientY: 168 });
        fireEvent.mouseMove(rowC, { clientX: 80, clientY: 168 });
        // Before row C settles, row B's stale delay must NEVER mount Thread b.
        act(() => vi.advanceTimersByTime(140));
        expect(document.querySelector(".sidebar-thread-card")?.textContent ?? "").not.toContain("Thread b");
      }
    } finally {
      mockRect.mockRestore();
      view.unmount();
    }
  }
});
