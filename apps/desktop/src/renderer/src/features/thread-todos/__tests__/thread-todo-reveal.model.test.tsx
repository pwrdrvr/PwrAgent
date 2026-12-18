import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadTodo, ThreadTodoProject } from "@pwragent/shared/contracts/thread-todos";
import { threadTodoThreadKey } from "@pwragent/shared/contracts/thread-todos";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { buildOperatorWaits, type OperatorWait } from "../../operator-requests/operator-waits";
import { ThreadTodoStack } from "../ThreadTodoStack";
import { ThreadTodosPanel, type ThreadTodoScope } from "../ThreadTodosPanel";
import {
  resolveThreadTodoRevealTarget,
  type ThreadTodoRevealRequest,
} from "../thread-todo-reveal";
import { resetThreadTodoLaunchesForTests } from "../thread-todo-launches";
import type { ThreadTodosView } from "../thread-todos-view";

vi.mock("../../../lib/copy-text", () => ({
  copyText: vi.fn(async () => undefined),
  copyTextWithHtml: vi.fn(async () => undefined),
}));

afterEach(() => {
  cleanup();
  resetThreadTodoLaunchesForTests();
});

const PROJECTS: readonly ThreadTodoProject[] = [
  { key: "directory:/src/dormer", label: "dormer", path: "/src/dormer" },
  { key: "directory:/src/pwragent", label: "pwragent", path: "/src/pwragent" },
];

type RailTab = "details" | "todos" | "prs";

type ThreadSpec = {
  id: string;
  threadKey: string;
  title: string;
  project?: ThreadTodoProject;
};

const THREADS: readonly ThreadSpec[] = [
  { id: "t0", threadKey: "codex:t0", title: "Thread Zero", project: PROJECTS[0]! },
  { id: "t1", threadKey: "codex:t1", title: "Thread One", project: PROJECTS[0]! },
  { id: "t2", threadKey: "codex:t2", title: "Thread Two", project: undefined },
];

type Command =
  | { kind: "setItems"; thread: number; waits: number; todos: number }
  | { kind: "clickChip"; thread: number; delayedSwitch: boolean }
  | { kind: "selectThread"; thread: number }
  | { kind: "setRail"; pinned: boolean; tab: RailTab }
  | { kind: "setPanelScope"; scope: ThreadTodoScope }
  | { kind: "toggleResolved" }
  | { kind: "toggleStackCollapse" }
  | { kind: "toggleGroupCollapse" }
  | { kind: "setFocus"; focused: boolean };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("setItems" as const),
    thread: fc.integer({ min: 0, max: 2 }),
    waits: fc.integer({ min: 0, max: 2 }),
    todos: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("clickChip" as const),
    thread: fc.integer({ min: 0, max: 2 }),
    delayedSwitch: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("selectThread" as const),
    thread: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("setRail" as const),
    pinned: fc.boolean(),
    tab: fc.constantFrom<RailTab>("details", "todos", "prs"),
  }),
  fc.record({
    kind: fc.constant("setPanelScope" as const),
    scope: fc.constantFrom<ThreadTodoScope>("thread", "project", "all"),
  }),
  fc.constant({ kind: "toggleResolved" as const }),
  fc.constant({ kind: "toggleStackCollapse" as const }),
  fc.constant({ kind: "toggleGroupCollapse" as const }),
  fc.record({
    kind: fc.constant("setFocus" as const),
    focused: fc.boolean(),
  }),
);

type Scenario = {
  initialThread: number;
  initialPinned: boolean;
  initialTab: RailTab;
  commands: Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  initialThread: fc.integer({ min: 0, max: 2 }),
  initialPinned: fc.boolean(),
  initialTab: fc.constantFrom<RailTab>("details", "todos", "prs"),
  commands: fc.array(commandArb, { minLength: 6, maxLength: 18, size: "max" }),
});

function makeTodo(spec: ThreadSpec, seq: number): ThreadTodo {
  return {
    id: `${spec.id}-todo-${seq}`,
    backend: "codex",
    threadId: spec.id,
    kind: "reminder",
    status: "open",
    title: `${spec.title} Todo ${seq}`,
    ...(spec.project ? { sourceProject: spec.project } : {}),
    createdAt: 1000 + seq,
    updatedAt: 1000 + seq,
  };
}

function makeWait(spec: ThreadSpec, seq: number): OperatorWait {
  const [wait] = buildOperatorWaits({
    serverRequests: [],
    seenKeys: [],
    questions: [{
      backend: "codex",
      threadId: spec.id,
      messageId: `call_${spec.id}_q_${seq}`,
      questions: [{ title: `${spec.title} Question ${seq}`, options: [] }],
      createdAt: 2000 + seq,
    }],
  });
  return wait!;
}

/**
 * Replays a sequence of real UI/owner transitions across the shared
 * App-level reveal routing, ThreadTodoStack, and ThreadTodosPanel.
 */
async function replayRevealScenario(scenario: Scenario): Promise<void> {
  let selectedIndex = scenario.initialThread;
  let contextRailPinned = scenario.initialPinned;
  let activeContextTab: RailTab = scenario.initialTab;
  let revealRequest: ThreadTodoRevealRequest | undefined;
  let focused = true;
  let seq = 0;

  const hasFocusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const waitsByThread = THREADS.map(() => [] as OperatorWait[]);
  const todosByThread = THREADS.map(() => [] as ThreadTodo[]);
  const seenKeys = new Set<string>();
  const resolvedByThread = THREADS.map((spec) => ({
    ...makeTodo(spec, 0),
    id: `${spec.id}-done`,
    status: "done" as const,
    title: `${spec.title} Resolved`,
    resolvedAt: 500,
  }));

  const markSeen = vi.fn((keys: readonly string[]) => {
    for (const key of keys) seenKeys.add(key);
  });
  const setContextRailPinnedPersisted = vi.fn((next: boolean) => {
    contextRailPinned = next;
  });
  const setActiveContextTabPersisted = vi.fn((tab: RailTab) => {
    activeContextTab = tab;
  });

  const buildView = (): ThreadTodosView => {
    const open = todosByThread.flat();
    const waits = waitsByThread.flat();
    const openByThreadKey = new Map<string, ThreadTodo[]>();
    const waitsByThreadKey = new Map<string, OperatorWait[]>();
    THREADS.forEach((spec, idx) => {
      if (todosByThread[idx]!.length > 0) openByThreadKey.set(spec.threadKey, [...todosByThread[idx]!]);
      if (waitsByThread[idx]!.length > 0) waitsByThreadKey.set(spec.threadKey, [...waitsByThread[idx]!]);
    });
    return {
      open,
      openByThreadKey,
      revision: seq,
      runningIds: new Set(),
      instances: [],
      threadTitle: (entry) => THREADS.find((spec) => spec.id === entry.threadId)?.title ?? entry.threadId,
      resolve: vi.fn(async (entry, status) => ({ ...entry, status })),
      run: vi.fn(async (entry) => entry),
      setItemChecked: vi.fn(async (entry) => entry),
      openThread: vi.fn(),
      openStartedThread: vi.fn(),
      waits,
      waitsByThreadKey,
      seenKeys: new Set(seenKeys),
      markSeen,
      respond: vi.fn(async () => undefined),
      dismissQuestion: vi.fn(async () => undefined),
      dismissedQuestionKeys: new Set(),
      openWait: vi.fn(),
      threadTitleForKey: (key) => THREADS.find((spec) => spec.threadKey === key)?.title ?? key,
      threadProjectForKey: (key) => THREADS.find((spec) => spec.threadKey === key)?.project,
      listResolved: vi.fn(async () => ({ todos: [...resolvedByThread] })),
    };
  };

  const renderSurface = () => {
    const spec = THREADS[selectedIndex]!;
    const view = buildView();
    const showingRailTodos = contextRailPinned && activeContextTab === "todos";
    return showingRailTodos ? (
      <ThreadTodosPanel
        view={view}
        threadKey={spec.threadKey}
        projectKey={spec.project?.key}
        onStartReview={vi.fn()}
        revealRequest={revealRequest}
      />
    ) : (
      <ThreadTodoStack
        threadKey={spec.threadKey}
        todos={view.openByThreadKey.get(spec.threadKey) ?? []}
        view={view}
        onStartReview={vi.fn()}
        revealRequest={revealRequest}
      />
    );
  };

  const host = render(renderSurface());
  const sync = () => {
    host.rerender(renderSurface());
  };

  try {
    // Seed at least one item on each thread initially so early commands exercise real state.
    THREADS.forEach((spec, idx) => {
      waitsByThread[idx] = [makeWait(spec, ++seq)];
      todosByThread[idx] = [makeTodo(spec, ++seq)];
    });
    sync();

    for (const cmd of scenario.commands) {
      if (cmd.kind === "setItems") {
        const spec = THREADS[cmd.thread]!;
        waitsByThread[cmd.thread] = Array.from({ length: cmd.waits }, () => makeWait(spec, ++seq));
        todosByThread[cmd.thread] = Array.from({ length: cmd.todos }, () => makeTodo(spec, ++seq));
        sync();
        continue;
      }

      if (cmd.kind === "setFocus") {
        focused = cmd.focused;
        continue;
      }

      if (cmd.kind === "selectThread") {
        if (selectedIndex !== cmd.thread) {
          selectedIndex = cmd.thread;
          // Mirrors App.tsx useEffect clearing a reveal request for another thread.
          const selectedKey = THREADS[selectedIndex]!.threadKey;
          if (revealRequest && revealRequest.threadKey !== selectedKey) {
            revealRequest = undefined;
          }
          sync();
        }
        continue;
      }

      if (cmd.kind === "setRail") {
        contextRailPinned = cmd.pinned;
        activeContextTab = cmd.tab;
        sync();
        continue;
      }

      if (cmd.kind === "setPanelScope") {
        const showingRailTodos = contextRailPinned && activeContextTab === "todos";
        if (!showingRailTodos) continue;
        const label = cmd.scope === "thread" ? /^Thread/ : cmd.scope === "project" ? /^Project/ : /^All/;
        const tab = screen.queryByRole("tab", { name: label });
        if (tab) fireEvent.click(tab);
        continue;
      }

      if (cmd.kind === "toggleResolved") {
        const showingRailTodos = contextRailPinned && activeContextTab === "todos";
        if (!showingRailTodos) continue;
        const button = screen.queryByRole("button", { name: "Resolved" });
        if (button) {
          await act(async () => {
            fireEvent.click(button);
          });
        }
        continue;
      }

      if (cmd.kind === "toggleStackCollapse") {
        const collapseBtn = screen.queryByRole("button", { name: "Collapse to-dos" });
        if (collapseBtn) {
          fireEvent.click(collapseBtn);
          continue;
        }
        const expandBtn = screen.queryByRole("button", { name: /^Show to-dos:/ });
        if (expandBtn) fireEvent.click(expandBtn);
        continue;
      }

      if (cmd.kind === "toggleGroupCollapse") {
        const showingRailTodos = contextRailPinned && activeContextTab === "todos";
        if (!showingRailTodos) continue;
        const spec = THREADS[selectedIndex]!;
        const groupBtn = screen.queryByRole("button", { name: new RegExp(`^${spec.title},`) });
        if (groupBtn) fireEvent.click(groupBtn);
        continue;
      }

      if (cmd.kind === "clickChip") {
        const targetSpec = THREADS[cmd.thread]!;
        const waitCount = waitsByThread[cmd.thread]!.length;
        const activeTodoCount = todosByThread[cmd.thread]!.length;
        const target = resolveThreadTodoRevealTarget({
          contextRailPinned,
          activeContextTab,
          waitCount,
          activeTodoCount,
        });

        const wasPinned = contextRailPinned;
        const wasTab = activeContextTab;
        const offThreadKeys = new Set<string>();
        THREADS.forEach((spec, idx) => {
          if (idx === cmd.thread) return;
          for (const wait of waitsByThread[idx]!) offThreadKeys.add(wait.key);
          for (const card of todosByThread[idx]!) offThreadKeys.add(operatorTodoItemKey(card.id));
        });

        setContextRailPinnedPersisted.mockClear();
        setActiveContextTabPersisted.mockClear();
        markSeen.mockClear();

        // Mirrors App.tsx revealThreadTodos exactly.
        revealRequest = { threadKey: targetSpec.threadKey, target };
        if (target === "rail") {
          if (!contextRailPinned) setContextRailPinnedPersisted(true);
          if (activeContextTab !== "todos") setActiveContextTabPersisted("todos");
        }

        // Invariant: zero redundant persisted layout writes.
        if (target === "stack") {
          expect(setContextRailPinnedPersisted).not.toHaveBeenCalled();
          expect(setActiveContextTabPersisted).not.toHaveBeenCalled();
        } else {
          expect(setContextRailPinnedPersisted).toHaveBeenCalledTimes(wasPinned ? 0 : 1);
          expect(setActiveContextTabPersisted).toHaveBeenCalledTimes(wasTab === "todos" ? 0 : 1);
        }

        if (cmd.delayedSwitch && selectedIndex !== cmd.thread) {
          // Render once while selectedThread is still transitioning, then land.
          sync();
          selectedIndex = cmd.thread;
          sync();
        } else {
          selectedIndex = cmd.thread;
          sync();
        }

        // Invariant: clicking a thread's chip must never mark off-thread items seen.
        const markedByReveal = markSeen.mock.calls.flatMap(([keys]) => keys as string[]);
        for (const key of markedByReveal) {
          expect(offThreadKeys.has(key)).toBe(false);
        }

        // Invariant: every counted wait and active to-do on the clicked thread is visible.
        if (target === "rail") {
          expect(contextRailPinned).toBe(true);
          expect(activeContextTab).toBe("todos");
          expect(screen.getByRole("tab", { name: /^Thread/ }).getAttribute("aria-selected")).toBe("true");
          for (const wait of waitsByThread[cmd.thread]!) {
            expect(screen.getByText(wait.title)).toBeTruthy();
          }
          for (const card of todosByThread[cmd.thread]!) {
            expect(screen.getByRole("heading", { level: 3, name: card.title })).toBeTruthy();
          }
        } else {
          // Stack target: only reachable when waits === 0 and activeTodoCount > 0.
          expect(waitCount).toBe(0);
          expect(activeTodoCount).toBeGreaterThan(0);
          // Stack is expanded (never left collapsed on the count chip).
          expect(screen.queryByRole("button", { name: /^Show to-dos:/ })).toBeNull();
          expect(screen.getByRole("heading", { level: 3, name: todosByThread[cmd.thread]![0]!.title })).toBeTruthy();
        }
      }
    }
  } finally {
    host.unmount();
    hasFocusSpy.mockRestore();
  }
}

describe("thread-todo-reveal state machine model", () => {
  it("replays PWR-544: collapsed rail, All remembered, 2 waits + 0 todos on target thread", () =>
    replayRevealScenario({
      initialThread: 1,
      initialPinned: true,
      initialTab: "todos",
      commands: [
        { kind: "setPanelScope", scope: "all" },
        { kind: "setRail", pinned: false, tab: "details" },
        { kind: "setItems", thread: 0, waits: 2, todos: 0 },
        { kind: "clickChip", thread: 0, delayedSwitch: true },
      ],
    }));

  it("replays stack reveal followed by manual rail open without hijacking All lens", () =>
    replayRevealScenario({
      initialThread: 0,
      initialPinned: true,
      initialTab: "todos",
      commands: [
        { kind: "setPanelScope", scope: "all" },
        { kind: "setRail", pinned: false, tab: "details" },
        { kind: "setItems", thread: 0, waits: 0, todos: 1 },
        { kind: "toggleStackCollapse" },
        { kind: "clickChip", thread: 0, delayedSwitch: false },
        { kind: "setRail", pinned: true, tab: "todos" },
      ],
    }));

  it("satisfies visibility, seen-isolation, and write-budget invariants across generated sequences", async () => {
    await fc.assert(
      fc.asyncProperty(scenarioArb, replayRevealScenario),
      { numRuns: 5 },
    );
  });
});

describe("thread-todo-reveal scaling probe", () => {
  it("renders and marks seen O(k) target-thread items during a rail reveal as off-thread items scale n -> 2n -> 4n", () => {
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      const targetKey = "codex:target";
      const targetWaits = buildOperatorWaits({
        serverRequests: [],
        seenKeys: [],
        questions: [
          { backend: "codex", threadId: "target", messageId: "call_t1", questions: [{ title: "Target Q1", options: [] }], createdAt: 10 },
          { backend: "codex", threadId: "target", messageId: "call_t2", questions: [{ title: "Target Q2", options: [] }], createdAt: 20 },
        ],
      });

      const counts: Array<{ offThread: number; renderedItems: number; markedSeen: number }> = [];
      for (const offThreadCount of [20, 40, 80]) {
        const offThreadTodos: ThreadTodo[] = Array.from({ length: offThreadCount }, (_, idx) => ({
          id: `off-${offThreadCount}-${idx}`,
          backend: "codex",
          threadId: `other-${idx}`,
          kind: "reminder",
          status: "open",
          title: `Off-thread card ${idx}`,
          sourceProject: PROJECTS[1],
          createdAt: idx,
          updatedAt: idx,
        }));
        const openByThreadKey = new Map<string, ThreadTodo[]>();
        for (const entry of offThreadTodos) {
          const key = threadTodoThreadKey(entry);
          openByThreadKey.set(key, [entry]);
        }
        const markSeen = vi.fn();
        const view: ThreadTodosView = {
          open: offThreadTodos,
          openByThreadKey,
          revision: offThreadCount,
          runningIds: new Set(),
          instances: [],
          threadTitle: (entry) => entry.threadId,
          resolve: vi.fn(async (entry, status) => ({ ...entry, status })),
          run: vi.fn(async (entry) => entry),
          setItemChecked: vi.fn(async (entry) => entry),
          openThread: vi.fn(),
          openStartedThread: vi.fn(),
          waits: targetWaits,
          waitsByThreadKey: new Map([[targetKey, targetWaits]]),
          seenKeys: new Set(),
          markSeen,
          respond: vi.fn(async () => undefined),
          dismissQuestion: vi.fn(async () => undefined),
          dismissedQuestionKeys: new Set(),
          openWait: vi.fn(),
          threadTitleForKey: (key) => key,
          threadProjectForKey: () => PROJECTS[0],
        };

        // Prime rememberedScope = "all" before closing rail.
        const primer = render(
          <ThreadTodosPanel view={view} threadKey="codex:other-0" projectKey={PROJECTS[1]!.key} onStartReview={vi.fn()} />,
        );
        fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
        primer.unmount();
        markSeen.mockClear();

        // Mount fresh for a rail reveal on targetKey.
        const revealed = render(
          <ThreadTodosPanel
            view={view}
            threadKey={targetKey}
            projectKey={PROJECTS[0]!.key}
            onStartReview={vi.fn()}
            revealRequest={{ threadKey: targetKey, target: "rail" }}
          />,
        );
        const renderedItems = revealed.container.querySelectorAll(".thread-todos-panel__list > li").length;
        const markedSeen = new Set(markSeen.mock.calls.flatMap(([keys]) => keys as string[])).size;
        counts.push({ offThread: offThreadCount, renderedItems, markedSeen });
        revealed.unmount();
      }

      // Must stay O(k) = 2 regardless of whether off-thread items are 20, 40, or 80.
      for (const sample of counts) {
        expect(sample.renderedItems).toBe(2);
        expect(sample.markedSeen).toBe(2);
      }
    } finally {
      hasFocusSpy.mockRestore();
    }
  });
});
