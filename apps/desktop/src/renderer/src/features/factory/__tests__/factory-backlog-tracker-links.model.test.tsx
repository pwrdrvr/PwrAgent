// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { FactoryBacklogView } from "../FactoryBacklogView";
import * as externalUrlModule from "../factory-external-url";

const PROJECT: FactoryProjectOption = {
  key: "repo:github.com/pwrdrvr/dormer",
  label: "dormer",
  path: "/work/dormer",
  isGitRepository: true,
  tracked: true,
  origin: {
    owner: "pwrdrvr",
    repository: "dormer",
  },
};

function makeIssue(
  index: number,
  overrides: Partial<FactoryDeliveryLoopIssueInput> = {},
): FactoryDeliveryLoopIssueInput {
  return {
    id: `iss-${index}`,
    key: `PWR-${100 + index}`,
    source: "linear",
    title: `Tracker issue ${index}`,
    state: "todo",
    labels: ["factory"],
    updatedAt: 1_790_000_000_000 + index * 1_000,
    blockedBy: [],
    preflightStatus: "none",
    attempts: createEmptyDeliveryLoopAttempts(),
    externalUrl: `https://linear.app/pwrdrvr/issue/PWR-${100 + index}`,
    ...overrides,
  };
}

function makeTodo(index: number): ThreadTodo {
  return {
    id: `todo-${index}`,
    backend: "codex",
    threadId: `thread-${index}`,
    kind: "reminder",
    title: `Deferred to-do ${index}`,
    status: "open",
    action: { type: "start_thread", prompt: `Run task ${index}` },
    sourceProject: {
      key: PROJECT.key,
      label: PROJECT.label,
      path: PROJECT.path,
      repositoryKey: "github.com/pwrdrvr/dormer",
    },
    createdAt: 1_790_000_000_000 + index * 1_000,
    updatedAt: 1_790_000_000_000 + index * 1_000,
  };
}

function makeSnapshot(issues: FactoryDeliveryLoopIssueInput[]): FactoryDeliveryLoopSnapshot {
  const baseCfg = defaultFactoryDeliveryLoopConfig(PROJECT.key, { linearTeamKey: "PWR" });
  return {
    projectKey: PROJECT.key,
    linearConnected: true,
    githubConnected: true,
    atlassianConnected: true,
    availableTrackers: { local: true, github: true, linear: true, atlassian: true },
    liveExecutionAvailable: true,
    config: {
      ...baseCfg,
      enrolled: true,
      mode: "dry_run",
      atlassianSite: "acme.atlassian.net",
      atlassianProjectKey: "PROJ",
    },
    issues,
  };
}

type BacklogInteractionStep =
  | { kind: "click_tracker_link"; target: "linear" | "jira" | "github" | "unsafe" }
  | { kind: "open_menu"; target: "todo" | "threaded_linear" }
  | { kind: "arrow_menu"; key: "ArrowDown" | "ArrowUp" }
  | { kind: "escape_menu" }
  | { kind: "outside_pointer" }
  | { kind: "switch_filter"; tab: "All" | "To-dos" | "Linear" | "Jira" | "GitHub" };

const STEP_ARB: fc.Arbitrary<BacklogInteractionStep> = fc.oneof(
  fc.record({
    kind: fc.constant("click_tracker_link" as const),
    target: fc.constantFrom("linear" as const, "jira" as const, "github" as const, "unsafe" as const),
  }),
  fc.record({
    kind: fc.constant("open_menu" as const),
    target: fc.constantFrom("todo" as const, "threaded_linear" as const),
  }),
  fc.record({
    kind: fc.constant("arrow_menu" as const),
    key: fc.constantFrom("ArrowDown" as const, "ArrowUp" as const),
  }),
  fc.constant({ kind: "escape_menu" as const }),
  fc.constant({ kind: "outside_pointer" as const }),
  fc.record({
    kind: fc.constant("switch_filter" as const),
    tab: fc.constantFrom("All" as const, "To-dos" as const, "Linear" as const, "Jira" as const, "GitHub" as const),
  }),
);

function replayBacklogInteraction(steps: readonly BacklogInteractionStep[]) {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const snapshot = makeSnapshot([
    makeIssue(1, {
      id: "lin-1",
      key: "PWR-733",
      source: "linear",
      title: "Linear issue",
      externalUrl: "https://linear.app/pwrdrvr/issue/PWR-733",
    }),
    makeIssue(2, {
      id: "lin-thread",
      key: "PWR-734",
      source: "linear",
      title: "Linear with thread",
      externalUrl: "https://linear.app/pwrdrvr/issue/PWR-734",
      sourceThreadUrl: "pwragent://thread/src-734",
    }),
    makeIssue(3, {
      id: "jira-1",
      key: "PROJ-45",
      source: "atlassian",
      title: "Jira issue",
      externalUrl: "https://acme.atlassian.net/browse/PROJ-45",
    }),
    makeIssue(4, {
      id: "gh-1",
      key: "#123",
      source: "github",
      title: "GitHub issue",
      externalUrl: "https://github.com/pwrdrvr/dormer/issues/123",
    }),
    makeIssue(5, {
      id: "unsafe-1",
      key: "PWR-999",
      source: "linear",
      title: "Unsafe issue",
      externalUrl: "javascript:alert(1)",
    }),
  ]);

  const view = render(
    <div>
      <button type="button" data-testid="outside-stop">Outside</button>
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[makeTodo(1)]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot}
        onDeliveryLoopCommand={vi.fn(async () => true)}
        onPromoteToBrief={vi.fn()}
        onOpenThread={vi.fn()}
      />
    </div>,
  );

  let expectedOpenTriggerTitle: string | null = null;
  let expectedOpenCount = 0;

  const assertInvariants = (stepLabel: string) => {
    const openMenus = view.container.querySelectorAll(".factory-brow-menu");
    if (expectedOpenTriggerTitle) {
      expect(openMenus.length, `${stepLabel}: expected 1 open menu`).toBe(1);
      // Every open menu must have at least 1 real menuitem (never empty).
      expect(openMenus[0]!.querySelectorAll("[role='menuitem']").length, stepLabel).toBeGreaterThanOrEqual(1);
    } else {
      expect(openMenus.length, `${stepLabel}: expected 0 open menus`).toBe(0);
    }

    // Pure tracker rows (Linear PWR-733, Jira PROJ-45, GitHub #123, Unsafe PWR-999) NEVER have a kebab menu.
    for (const title of ["Linear issue", "Jira issue", "GitHub issue", "Unsafe issue"]) {
      const titleEl = screen.queryByText(title);
      if (titleEl) {
        const row = titleEl.closest("[role='listitem']") as HTMLElement;
        expect(within(row).queryByRole("button", { name: /More actions/i }), `${stepLabel}: ${title}`).toBeNull();
      }
    }

    // Menu spacer invariant: spacer exists iff at least one visible row has a menu.
    const visibleMenus = view.container.querySelectorAll(".factory-brow-menu-wrap").length;
    const visibleSpacers = view.container.querySelectorAll(".factory-brow__menu-spacer").length;
    if (visibleMenus === 0) {
      expect(visibleSpacers, `${stepLabel}: no spacers when no visible row has a menu`).toBe(0);
    }

    // Unsafe URL never triggered window.open.
    expect(openSpy, stepLabel).toHaveBeenCalledTimes(expectedOpenCount);
    for (const call of openSpy.mock.calls) {
      expect(String(call[0])).toMatch(/^https?:\/\//);
    }
  };

  try {
    assertInvariants("init");
    for (const [idx, step] of steps.entries()) {
      const label = `step ${idx} (${step.kind})`;
      if (step.kind === "click_tracker_link") {
        if (step.target === "unsafe") {
          const el = screen.queryByText("Linear PWR-999");
          if (el) {
            fireEvent.pointerDown(el);
            fireEvent.click(el);
            expectedOpenTriggerTitle = null;
          }
        } else {
          const pattern = step.target === "linear"
            ? /Linear PWR-733/i
            : step.target === "jira"
              ? /Jira PROJ-45/i
              : /Issue #123/i;
          const btn = screen.queryByRole("button", { name: pattern });
          if (btn) {
            fireEvent.pointerDown(btn);
            fireEvent.click(btn);
            expectedOpenTriggerTitle = null;
            expectedOpenCount += 1;
          }
        }
      } else if (step.kind === "open_menu") {
        const title = step.target === "todo" ? "Deferred to-do 1" : "Linear with thread";
        const trigger = screen.queryByRole("button", { name: `More actions for ${title}` });
        if (trigger) {
          fireEvent.pointerDown(trigger);
          fireEvent.click(trigger);
          expectedOpenTriggerTitle = expectedOpenTriggerTitle === title ? null : title;
        }
      } else if (step.kind === "arrow_menu") {
        if (expectedOpenTriggerTitle) {
          const active = document.activeElement as HTMLElement | null;
          if (active) {
            fireEvent.keyDown(active, { key: step.key, code: step.key });
          }
          const menu = view.container.querySelector(".factory-brow-menu");
          expect(menu?.contains(document.activeElement), label).toBe(true);
        }
      } else if (step.kind === "escape_menu") {
        if (expectedOpenTriggerTitle) {
          const trigger = screen.getByRole("button", { name: `More actions for ${expectedOpenTriggerTitle}` });
          const active = (document.activeElement as HTMLElement | null) ?? trigger;
          fireEvent.keyDown(active, { key: "Escape", code: "Escape" });
          expectedOpenTriggerTitle = null;
          expect(document.activeElement, `${label}: focus returns to trigger on Escape`).toBe(trigger);
        }
      } else if (step.kind === "outside_pointer") {
        const outside = screen.getByTestId("outside-stop");
        fireEvent.pointerDown(outside);
        expectedOpenTriggerTitle = null;
      } else if (step.kind === "switch_filter") {
        const tab = screen.getByRole("tab", { name: step.tab });
        fireEvent.pointerDown(tab);
        fireEvent.click(tab);
        expectedOpenTriggerTitle = null;
      }
      assertInvariants(label);
    }
  } finally {
    view.unmount();
    openSpy.mockRestore();
  }
}

describe("FactoryBacklogView tracker link & menu MBT + scaling audit", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("pinned scenario: switching filters, clicking direct links, opening/navigating/escaping menus preserves all invariants", () => {
    replayBacklogInteraction([
      { kind: "open_menu", target: "todo" },
      { kind: "arrow_menu", key: "ArrowDown" },
      { kind: "escape_menu" },
      { kind: "click_tracker_link", target: "linear" },
      { kind: "click_tracker_link", target: "unsafe" },
      { kind: "switch_filter", tab: "Jira" },
      { kind: "click_tracker_link", target: "jira" },
      { kind: "switch_filter", tab: "All" },
      { kind: "open_menu", target: "threaded_linear" },
      { kind: "outside_pointer" },
    ]);
  });

  it("holds menu, focus, and URL-safety invariants across generated interaction sequences", () => {
    fc.assert(
      fc.property(
        fc.array(STEP_ARB, { minLength: 1, maxLength: 16, size: "max" }),
        (steps) => {
          replayBacklogInteraction(steps);
        },
      ),
      { numRuns: 5 },
    );
  });

  it("scales linearly at 40/80/160 rows with zero closed-menu document/window listeners and zero URL reparses on filter/click", () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const parseSpy = vi.spyOn(externalUrlModule, "parseSafeFactoryExternalUrl");
    const docListeners = new Set<{ type: string; listener: EventListenerOrEventListenerObject }>();
    const winListeners = new Set<{ type: string; listener: EventListenerOrEventListenerObject }>();

    const origDocAdd = document.addEventListener.bind(document);
    const origDocRemove = document.removeEventListener.bind(document);
    const origWinAdd = window.addEventListener.bind(window);
    const origWinRemove = window.removeEventListener.bind(window);

    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (listener) docListeners.add({ type, listener });
      origDocAdd(type, listener, options);
    });
    vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
      for (const entry of docListeners) {
        if (entry.type === type && entry.listener === listener) docListeners.delete(entry);
      }
      origDocRemove(type, listener, options);
    });
    vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
      if (listener) winListeners.add({ type, listener });
      origWinAdd(type, listener, options);
    });
    vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, options) => {
      for (const entry of winListeners) {
        if (entry.type === type && entry.listener === listener) winListeners.delete(entry);
      }
      origWinRemove(type, listener, options);
    });

    const parseCountsBySize: number[] = [];
    for (const n of [40, 80, 160]) {
      parseSpy.mockClear();
      docListeners.clear();
      winListeners.clear();

      const issues = Array.from({ length: n }, (_, idx) => makeIssue(idx + 1));
      const todos = Array.from({ length: Math.min(20, n / 4) }, (_, idx) => makeTodo(idx + 1));
      const snapshot = makeSnapshot(issues);

      const view = render(
        <FactoryBacklogView
          scope={PROJECT.key}
          projects={[PROJECT]}
          todos={todos}
          startHostOptions={[
            { key: "local", label: "This Mac" },
            { key: "peer-1", label: "Studio Mac" },
          ]}
          deliveryLoopProject={PROJECT}
          deliveryLoopSnapshot={snapshot}
          onDeliveryLoopCommand={vi.fn(async () => true)}
          onPromoteToBrief={vi.fn()}
          onOpenThread={vi.fn()}
        />,
      );

      // 1. Pure tracker rows mount ZERO kebab menus.
      expect(view.container.querySelectorAll(".factory-brow-menu-wrap")).toHaveLength(todos.length);

      // 2. Closed menus attach ZERO document pointerdown / window keydown listeners regardless of N.
      const closedPointerdown = [...docListeners].filter((e) => e.type === "pointerdown").length;
      const closedKeydown = [...winListeners].filter((e) => e.type === "keydown").length;
      expect(closedPointerdown).toBe(0);
      expect(closedKeydown).toBe(0);

      // 3. Initial URL parse count is strictly O(N) (1 per issue, never quadratic).
      const initialParses = parseSpy.mock.calls.length;
      expect(initialParses).toBeLessThanOrEqual(n + 2);
      parseCountsBySize.push(initialParses);

      // 4. Switching filters and clicking a direct tracker link triggers ZERO URL reparses!
      parseSpy.mockClear();
      fireEvent.click(screen.getByRole("tab", { name: "Linear" }));
      fireEvent.click(screen.getByRole("button", { name: /Linear PWR-101/i }));
      expect(openSpy).toHaveBeenLastCalledWith("https://linear.app/pwrdrvr/issue/PWR-101", "_blank", "noopener,noreferrer");
      expect(parseSpy).not.toHaveBeenCalled();

      // 5. Opening 1 menu attaches O(1) listeners and cleans up completely on Escape.
      fireEvent.click(screen.getByRole("tab", { name: "All" }));
      const firstTodoMenuTrigger = screen.getByRole("button", { name: "More actions for Deferred to-do 1" });
      fireEvent.click(firstTodoMenuTrigger);
      const openPointerdown = [...docListeners].filter((e) => e.type === "pointerdown").length;
      expect(openPointerdown).toBe(1);
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape", code: "Escape" });
      expect([...docListeners].filter((e) => e.type === "pointerdown")).toHaveLength(0);

      view.unmount();
    }

    // Linear growth check across 40 -> 80 -> 160 (ratio ~2x, strictly <= 2.2x per doubling).
    expect(parseCountsBySize[1]! / parseCountsBySize[0]!).toBeLessThanOrEqual(2.2);
    expect(parseCountsBySize[2]! / parseCountsBySize[1]!).toBeLessThanOrEqual(2.2);
  });
});
