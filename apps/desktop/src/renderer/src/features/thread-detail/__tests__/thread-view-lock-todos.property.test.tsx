import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary, ThreadLock } from "@pwragent/shared/contracts/navigation";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { resetThreadTodoLaunchesForTests } from "../../thread-todos/thread-todo-launches";
import type { ThreadTodosView } from "../../thread-todos/thread-todos-view";
import {
  ThreadView as ThreadViewWithTerminals,
  type ThreadViewProps,
} from "../ThreadView";

function ThreadView(props: Omit<ThreadViewProps, "terminals">): ReactElement {
  const terminals = useIntegratedTerminals(props.desktopApi);
  return <ThreadViewWithTerminals {...props} terminals={terminals} />;
}

afterEach(() => {
  cleanup();
  resetThreadTodoLaunchesForTests();
});

type CardKind = "start_thread" | "send_message_other" | "send_message_self" | "start_review";

type Command =
  | { kind: "setLock"; locked: boolean }
  | { kind: "setCard"; card: CardKind }
  | { kind: "tryPrimary" }
  | { kind: "openHandoffMenu" };

const THREAD_ID = "thread-a";
const THREAD_KEY = `codex:${THREAD_ID}`;

const LOCK: ThreadLock = {
  note: "Worktree handed to child thread.",
  lockedAt: Date.UTC(2026, 11, 1, 12, 4),
  source: "agent_tool",
};

function makeThread(locked: boolean): NavigationThreadSummary {
  return {
    id: THREAD_ID,
    source: "codex",
    title: "Parent thread",
    titleSource: "explicit",
    linkedDirectories: [],
    inbox: { inInbox: false },
    ...(locked ? { lock: LOCK } : {}),
  };
}

function makeTodo(card: CardKind, id: string): ThreadTodo {
  const base = {
    id,
    backend: "codex" as const,
    threadId: THREAD_ID,
    status: "open" as const,
    createdAt: Date.UTC(2026, 11, 1, 12, 0),
    updatedAt: Date.UTC(2026, 11, 1, 12, 0),
  };
  switch (card) {
    case "start_thread":
      return {
        ...base,
        kind: "handoff",
        title: "Start child thread",
        action: { type: "start_thread", prompt: "Take over PR #4911." },
      };
    case "send_message_other":
      return {
        ...base,
        kind: "handoff",
        title: "Ping sibling thread",
        action: {
          type: "send_message",
          target: { backend: "codex", threadId: "thread-b" },
          prompt: "Check the rebase.",
        },
      };
    case "send_message_self":
      return {
        ...base,
        kind: "handoff",
        title: "Follow up here",
        action: {
          type: "send_message",
          target: { backend: "codex", threadId: THREAD_ID },
          prompt: "Run the final check.",
        },
      };
    case "start_review":
      return {
        ...base,
        kind: "review",
        title: "Review PR #4911",
        action: { type: "start_review" },
      };
  }
}

function makeTodosView(
  open: ThreadTodo[],
  run: ThreadTodosView["run"],
): ThreadTodosView {
  const openByThreadKey = new Map<string, ThreadTodo[]>();
  for (const entry of open) {
    const key = threadTodoThreadKey(entry);
    openByThreadKey.set(key, [...(openByThreadKey.get(key) ?? []), entry]);
  }
  return {
    open,
    openByThreadKey,
    revision: 0,
    runningIds: new Set(),
    instances: [],
    threadTitle: (entry) => (entry.threadId === THREAD_ID ? "Parent thread" : "Sibling thread"),
    resolve: vi.fn(async (entry, status) => ({ ...entry, status })),
    run,
    setItemChecked: vi.fn(async (entry) => entry),
    openThread: vi.fn(),
    openStartedThread: vi.fn(),
    waits: [],
    waitsByThreadKey: new Map(),
    seenKeys: new Set(open.map((entry) => operatorTodoItemKey(entry.id))),
    markSeen: vi.fn(),
    respond: vi.fn(async () => undefined),
    dismissQuestion: vi.fn(async () => undefined),
    dismissedQuestionKeys: new Set(),
    openWait: vi.fn(),
    threadTitleForKey: (threadKey) => (threadKey === THREAD_KEY ? "Parent thread" : "Sibling thread"),
    threadProjectForKey: () => undefined,
  };
}

const baseProps: Omit<ThreadViewProps, "terminals"> = {
  addOptimisticUserMessage: () => "optimistic-1",
  backends: [],
  clearPendingRequest: () => undefined,
  composerDisabled: false,
  loading: false,
  loadingMore: false,
  messageCount: 0,
  skills: [],
  transcriptEntries: [],
  onLoadOlder: async () => undefined,
  removeOptimisticMessage: () => undefined,
};

function replay(commands: readonly Command[]): void {
  cleanup();
  resetThreadTodoLaunchesForTests();

  let locked = true;
  let card: CardKind = "start_thread";
  let cardSeq = 0;
  let currentTodo = makeTodo(card, `todo-${++cardSeq}`);
  const runSpy = vi.fn(async (entry: ThreadTodo) => entry);
  const makeProps = (): Omit<ThreadViewProps, "terminals"> => ({
    ...baseProps,
    composerDisabled: locked,
    selectedThread: makeThread(locked),
    onSetThreadLock: async () => undefined,
    threadTodos: makeTodosView([currentTodo], runSpy),
  });

  const view = render(<ThreadView {...makeProps()} />);

  const checkInvariants = (stepLabel: string) => {
    const stack = view.container.querySelector<HTMLElement>(".thread-todo-stack");
    expect(stack, `${stepLabel}: to-do stack must stay rendered`).not.toBeNull();
    const inStack = within(stack!);

    // Lock card presence matches lock state.
    if (locked) {
      expect(screen.getByRole("region", { name: "Thread locked" }), `${stepLabel}: lock card`).toBeInTheDocument();
    } else {
      expect(screen.queryByRole("region", { name: "Thread locked" }), `${stepLabel}: no lock card`).toBeNull();
    }

    // Never show a bogus "composer is busy" notice from a locked-thread click.
    expect(
      inStack.queryByText(/composer is busy/i),
      `${stepLabel}: locked thread must not report composer busy`,
    ).toBeNull();

    if (card === "start_thread") {
      const btn = inStack.getByRole("button", { name: "Start thread" });
      expect(btn, `${stepLabel}: Start thread must remain enabled`).toBeEnabled();
    } else if (card === "send_message_other") {
      const btn = inStack.getByRole("button", { name: "Send request" });
      expect(btn, `${stepLabel}: cross-thread Send request must remain enabled`).toBeEnabled();
    } else if (card === "send_message_self") {
      if (locked) {
        expect(
          inStack.queryByRole("button", { name: "Do it here" }),
          `${stepLabel}: Do it here must not be offered on a locked thread`,
        ).toBeNull();
        const sendBtn = inStack.getByRole("button", { name: "Send request" });
        expect(sendBtn, `${stepLabel}: self-targeted Send request must be disabled when locked`).toBeDisabled();
      } else {
        expect(
          inStack.getByRole("button", { name: "Do it here" }),
          `${stepLabel}: unlocked self-targeted card offers Do it here`,
        ).toBeEnabled();
      }
    } else if (card === "start_review") {
      const reviewBtn = inStack.getByRole("button", { name: "Start review" });
      if (locked) {
        expect(reviewBtn, `${stepLabel}: Start review must be disabled on a locked thread`).toBeDisabled();
      } else {
        expect(reviewBtn, `${stepLabel}: Start review must be enabled when unlocked`).toBeEnabled();
      }
    }
  };

  try {
    checkInvariants("initial");
    for (const [index, cmd] of commands.entries()) {
      const label = `${index}:${cmd.kind}`;
      if (cmd.kind === "setLock") {
        locked = cmd.locked;
        view.rerender(<ThreadView {...makeProps()} />);
      } else if (cmd.kind === "setCard") {
        card = cmd.card;
        currentTodo = makeTodo(card, `todo-${++cardSeq}`);
        view.rerender(<ThreadView {...makeProps()} />);
      } else if (cmd.kind === "openHandoffMenu") {
        const stack = view.container.querySelector<HTMLElement>(".thread-todo-stack");
        const menuTrigger = stack ? within(stack).queryByRole("button", { name: "Handoff options" }) : null;
        if (menuTrigger) {
          fireEvent.click(menuTrigger);
          const menu = screen.queryByRole("menu", { name: "Handoff options" });
          if (menu) {
            const doHereItem = within(menu).queryByRole("menuitem", { name: "Do it here" });
            if (locked) {
              expect(doHereItem, `${label}: Do it here must not appear in menu on a locked thread`).toBeNull();
            } else if (card !== "send_message_self") {
              expect(doHereItem, `${label}: Do it here must appear in menu when unlocked`).not.toBeNull();
            }
            // Close menu so it does not linger across steps.
            fireEvent.keyDown(menu, { key: "Escape" });
          }
        }
      } else if (cmd.kind === "tryPrimary") {
        const stack = view.container.querySelector<HTMLElement>(".thread-todo-stack")!;
        const inStack = within(stack);
        if (card === "start_thread") {
          const runsBefore = runSpy.mock.calls.length;
          fireEvent.click(inStack.getByRole("button", { name: "Start thread" }));
          expect(runSpy.mock.calls.length, `${label}: Start thread should dispatch`).toBe(runsBefore + 1);
          // Reset deck with a fresh card so subsequent steps still have an active card.
          act(() => {
            resetThreadTodoLaunchesForTests();
          });
          currentTodo = makeTodo(card, `todo-${++cardSeq}`);
          view.rerender(<ThreadView {...makeProps()} />);
        } else if (card === "send_message_other") {
          const runsBefore = runSpy.mock.calls.length;
          fireEvent.click(inStack.getByRole("button", { name: "Send request" }));
          expect(runSpy.mock.calls.length, `${label}: cross-thread Send request should dispatch`).toBe(runsBefore + 1);
        } else if (card === "start_review") {
          const reviewBtn = inStack.getByRole("button", { name: "Start review" });
          if (locked) {
            fireEvent.click(reviewBtn);
            // Unlocking afterwards must not retroactively pop open review setup.
            locked = false;
            view.rerender(<ThreadView {...makeProps()} />);
            expect(
              screen.queryByRole("status", { name: /Finish setup in the composer/i }),
              `${label}: unlocking after locked Start review click must not open review setup`,
            ).toBeNull();
            expect(
              inStack.queryByText(/Finish setup in the composer/i),
              `${label}: unlocking after locked Start review click must not arm review setup`,
            ).toBeNull();
            locked = true;
            view.rerender(<ThreadView {...makeProps()} />);
          }
        }
      }
      checkInvariants(label);
    }
  } finally {
    view.unmount();
  }
}

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("setLock" as const), locked: fc.boolean() }),
  fc.record({
    kind: fc.constant("setCard" as const),
    card: fc.constantFrom<CardKind>("start_thread", "send_message_other", "send_message_self", "start_review"),
  }),
  fc.constant({ kind: "tryPrimary" as const }),
  fc.constant({ kind: "openHandoffMenu" as const }),
);

describe("ThreadView lock + to-do card invariants", () => {
  // Pinned counterexample 1: a handoff card on a locked thread must not offer
  // "Do it here" in its options menu (which previously failed with a bogus
  // "The composer is busy" notice).
  it("omits Do it here from handoff menu while the thread is locked", () => {
    replay([
      { kind: "setCard", card: "start_thread" },
      { kind: "openHandoffMenu" },
    ]);
  });

  // Pinned counterexample 2: a send_message card targeting the locked thread
  // itself must disable sending rather than offering "Do it here".
  it("disables self-targeted send_message cards while the thread is locked", () => {
    replay([
      { kind: "setCard", card: "send_message_self" },
    ]);
  });

  // Pinned counterexample 3: a start_review card on a locked thread must
  // disable Start review so it cannot arm a phantom review request that pops
  // open when the thread is later unlocked.
  it("disables Start review while the thread is locked and never arms a delayed review", () => {
    replay([
      { kind: "setCard", card: "start_review" },
      { kind: "tryPrimary" },
    ]);
  });

  // Pinned counterexample 4: start_thread and cross-thread send_message cards
  // remain dispatchable while the thread is locked.
  it("still dispatches start_thread and cross-thread send_message cards while locked", () => {
    replay([
      { kind: "setCard", card: "start_thread" },
      { kind: "tryPrimary" },
      { kind: "setCard", card: "send_message_other" },
      { kind: "tryPrimary" },
    ]);
  });

  it("preserves locked-thread to-do invariants across arbitrary lock and card transitions", () => {
    fc.assert(
      fc.property(
        fc.array(commandArb, { minLength: 1, maxLength: 12, size: "max" }),
        (commands) => {
          replay(commands);
        },
      ),
      { numRuns: 5 },
    );
  });

  // Pinned counterexample 5: an inline open-steps confirmation opened while
  // unlocked for "Do it here" or "Start review" must clear as soon as the
  // thread locks, and stay cleared if the thread later unlocks.
  it("clears an open-steps Do it here confirmation when the thread locks", () => {
    const todoWithStep: ThreadTodo = {
      ...makeTodo("send_message_self", "todo-open-step-here"),
      items: [{ id: "step-1", text: "Confirm deploy", checked: false, prerequisite: true }],
    };
    const runSpy = vi.fn(async (entry: ThreadTodo) => entry);
    const makeProps = (locked: boolean): Omit<ThreadViewProps, "terminals"> => ({
      ...baseProps,
      composerDisabled: locked,
      selectedThread: makeThread(locked),
      onSetThreadLock: async () => undefined,
      threadTodos: makeTodosView([todoWithStep], runSpy),
    });

    const view = render(<ThreadView {...makeProps(false)} />);
    const stack = view.container.querySelector<HTMLElement>(".thread-todo-stack")!;
    const inStack = within(stack);

    fireEvent.click(inStack.getByRole("button", { name: "Do it here" }));
    expect(inStack.getByText(/Send it here anyway\?/i)).toBeInTheDocument();

    // Lock the thread before the operator confirms.
    view.rerender(<ThreadView {...makeProps(true)} />);
    expect(inStack.queryByText(/Send it here anyway\?/i)).toBeNull();
    expect(inStack.queryByRole("button", { name: "Do it here" })).toBeNull();
    expect(inStack.getByRole("button", { name: "Send request" })).toBeDisabled();

    // Unlocking later must not resurrect the cancelled confirmation.
    view.rerender(<ThreadView {...makeProps(false)} />);
    expect(inStack.queryByText(/Send it here anyway\?/i)).toBeNull();
    expect(inStack.getByRole("button", { name: "Do it here" })).toBeEnabled();
  });

  it("clears an open-steps Start review confirmation when the thread locks", () => {
    const todoWithStep: ThreadTodo = {
      ...makeTodo("start_review", "todo-open-step-review"),
      items: [{ id: "step-1", text: "Push latest commit", checked: false }],
    };
    const runSpy = vi.fn(async (entry: ThreadTodo) => entry);
    const makeProps = (locked: boolean): Omit<ThreadViewProps, "terminals"> => ({
      ...baseProps,
      composerDisabled: locked,
      selectedThread: makeThread(locked),
      onSetThreadLock: async () => undefined,
      threadTodos: makeTodosView([todoWithStep], runSpy),
    });

    const view = render(<ThreadView {...makeProps(false)} />);
    const stack = view.container.querySelector<HTMLElement>(".thread-todo-stack")!;
    const inStack = within(stack);

    fireEvent.click(inStack.getByRole("button", { name: "Start review" }));
    expect(inStack.getByText(/Start the review anyway\?/i)).toBeInTheDocument();

    // Lock the thread before the operator confirms.
    view.rerender(<ThreadView {...makeProps(true)} />);
    expect(inStack.queryByText(/Start the review anyway\?/i)).toBeNull();
    expect(inStack.getByRole("button", { name: "Start review" })).toBeDisabled();

    // Unlocking later must not resurrect the cancelled confirmation.
    view.rerender(<ThreadView {...makeProps(false)} />);
    expect(inStack.queryByText(/Start the review anyway\?/i)).toBeNull();
    expect(inStack.getByRole("button", { name: "Start review" })).toBeEnabled();
  });
});
