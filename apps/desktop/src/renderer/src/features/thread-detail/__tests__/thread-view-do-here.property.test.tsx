import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { StartTurnRequest, StartTurnResponse } from "@pwragent/shared/contracts/agent";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { useComposerDraftStore } from "../../composer/useComposerDraftStore";
import { resetThreadTodoLaunchesForTests } from "../../thread-todos/thread-todo-launches";
import type { ThreadTodosView } from "../../thread-todos/thread-todos-view";
import { ThreadView, type ThreadViewProps } from "../ThreadView";

type Place = "thread-a" | "thread-b" | "launchpad" | "recovery" | "search";
type Command =
  | { kind: "send"; card: number }
  | { kind: "go"; to: Place }
  | { kind: "gate"; disabled: boolean }
  | { kind: "answer"; pick: number; accepted: boolean };
type Scenario = Command[];

const CARDS = [
  { id: "a1", threadId: "thread-a" },
  { id: "a2", threadId: "thread-a" },
  { id: "b1", threadId: "thread-b" },
];
const todos: ThreadTodo[] = CARDS.map(({ id, threadId }, index) => ({
  id, threadId, backend: "codex", title: `Card ${id}`, kind: "handoff", status: "open",
  createdAt: index + 1, updatedAt: index + 1,
  action: { type: "start_thread", prompt: `Prompt ${id}` },
}));
const thread = (id: string): NavigationThreadSummary => ({
  id, source: "codex", title: id, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
});
const threads = { "thread-a": thread("thread-a"), "thread-b": thread("thread-b") };
const backends = [{
  kind: "codex", label: "Codex", available: true, methods: [],
  capabilities: { startTurn: true, listThreads: true, createThread: true, resumeThread: true, readThread: true },
  executionModes: [], launchpadOptions: { models: [], reasoningEfforts: [], serviceTiers: [] },
}] as unknown as BackendSummary[];
const directory: NonNullable<ThreadViewProps["selectedDirectory"]> = {
  key: "directory:/repo", kind: "directory", label: "Example", path: "/repo",
} as NonNullable<ThreadViewProps["selectedDirectory"]>;
const launchpad = {
  directoryKey: "directory:/repo", directoryKind: "directory", directoryLabel: "Example", directoryPath: "/repo",
  backend: "codex", executionMode: "default", prompt: "", workMode: "local", createdAt: 1, updatedAt: 1,
} as unknown as NonNullable<ThreadViewProps["selectedLaunchpad"]>;

type Send = { card: string; settle: (accepted: boolean) => void };
type Harness = {
  sends: Send[];
  pending: Send[];
  resolved: string[];
  setPlace: (place: Place) => void;
  setGate: (disabled: boolean) => void;
};

function Harness({ harness }: { harness: Harness }): ReactElement | null {
  const [open, setOpen] = useState(todos);
  const [place, setPlace] = useState<Place>("thread-a");
  const [last, setLast] = useState<"thread-a" | "thread-b">("thread-a");
  const [disabled, setDisabled] = useState(false);
  const draftStore = useComposerDraftStore();
  harness.setPlace = (next) => {
    setPlace(next);
    if (next === "thread-a" || next === "thread-b") setLast(next);
  };
  harness.setGate = setDisabled;
  const [startTurn] = useState(() => (request: StartTurnRequest) => {
    const card = /Prompt (\w+)/.exec(request.input.map((item) => (item.type === "text" ? item.text : "")).join(""))![1]!;
    return new Promise<StartTurnResponse>((resolve, reject) => {
      const send: Send = {
        card,
        settle: (accepted) => {
          harness.pending.splice(harness.pending.indexOf(send), 1);
          if (accepted) resolve({ backend: "codex", threadId: request.threadId, turnId: `turn-${harness.sends.length}` } as StartTurnResponse);
          else reject(new Error("Owner refused"));
        },
      };
      harness.sends.push(send);
      harness.pending.push(send);
    });
  });
  const [desktopApi] = useState(() => ({ startTurn }) as unknown as NonNullable<ThreadViewProps["desktopApi"]>);
  const terminals = useIntegratedTerminals(desktopApi);
  const byThread = new Map<string, ThreadTodo[]>();
  for (const todo of open) byThread.set(threadTodoThreadKey(todo), [...(byThread.get(threadTodoThreadKey(todo)) ?? []), todo]);
  const view: ThreadTodosView = {
    open, openByThreadKey: byThread, revision: 0, runningIds: new Set(), instances: [], threadTitle: () => "Example",
    resolve: async (todo, status) => {
      harness.resolved.push(todo.id);
      setOpen((current) => current.filter((entry) => entry.id !== todo.id));
      return { ...todo, status };
    },
    run: vi.fn(), setItemChecked: vi.fn(), openThread: vi.fn(), openStartedThread: vi.fn(),
    waits: [], waitsByThreadKey: new Map(), seenKeys: new Set(), markSeen: vi.fn(), respond: vi.fn(), dismissQuestion: vi.fn(),
    dismissedQuestionKeys: new Set(), openWait: vi.fn(), threadTitleForKey: () => "Example", threadProjectForKey: () => undefined,
  };
  if (place === "search") return null;
  return <ThreadView
    addOptimisticUserMessage={() => "optimistic"} backends={backends} clearPendingRequest={() => undefined}
    composerDisabled={disabled} composerDraftStore={draftStore} desktopApi={desktopApi} loading={false}
    loadingMore={false} messageCount={0} onLoadOlder={async () => undefined} removeOptimisticMessage={() => undefined}
    selectedThread={place === "launchpad" ? threads[last]
      : place === "recovery" ? { ...threads[last], workspaceMissing: { worktreePath: "/gone" } } as NavigationThreadSummary
      : threads[place]}
    {...(place === "launchpad" ? { selectedDirectory: directory, selectedLaunchpad: launchpad } : {})}
    skills={[]} terminals={terminals} threadTodos={view} transcriptEntries={[]}
  />;
}

/** Shows this card in the deck, if the deck still offers it. */
function pageTo(id: string): boolean {
  for (let step = 0; step < 4; step += 1) {
    if (document.querySelector(`.thread-todo-stack [data-todo-id="${id}"]`)) return true;
    const next = document.querySelector<HTMLButtonElement>('.thread-todo-stack button[aria-label^="Next"]');
    if (!next || next.disabled) break;
    fireEvent.click(next);
  }
  for (let step = 0; step < 4; step += 1) {
    if (document.querySelector(`.thread-todo-stack [data-todo-id="${id}"]`)) return true;
    const previous = document.querySelector<HTMLButtonElement>('.thread-todo-stack button[aria-label^="Previous"]');
    if (!previous || previous.disabled) break;
    fireEvent.click(previous);
  }
  return false;
}

const flush = () => act(async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); });

/**
 * The promise: one accepted click sends its message once, however the operator
 * moves meanwhile; its card closes only when that message is accepted; and once
 * every send has ended, nothing still says it is sending.
 */
async function replay(commands: Scenario): Promise<void> {
  const harness: Harness = { sends: [], pending: [], resolved: [], setPlace: () => undefined, setGate: () => undefined };
  let place: Place = "thread-a";
  const clicks = new Map<string, number>();
  const accepted: string[] = [];
  const sent = (id: string) => harness.sends.filter((entry) => entry.card === id).length;
  const check = () => {
    for (const { id } of CARDS) {
      const pending = harness.pending.filter((entry) => entry.card === id).length;
      expect({ id, sends: sent(id), overClicks: sent(id) > (clicks.get(id) ?? 0), pending: Math.min(pending, 2) })
        .toEqual({ id, sends: sent(id), overClicks: false, pending: Math.min(pending, 1) });
    }
    expect([...harness.resolved].sort()).toEqual([...accepted].sort());
  };
  const answer = async (pick: number, ok: boolean) => {
    const send = harness.pending[pick % harness.pending.length]!;
    if (ok) accepted.push(send.card);
    await act(async () => send.settle(ok));
    await flush();
  };
  const go = async (to: Place) => {
    place = to;
    await act(async () => harness.setPlace(to));
    await flush();
  };
  render(<Harness harness={harness} />);
  await flush();
  try {
    for (const command of commands) {
      if (command.kind === "go") await go(command.to);
      else if (command.kind === "gate") {
        await act(async () => harness.setGate(command.disabled));
        await flush();
      } else if (command.kind === "answer") {
        if (harness.pending.length > 0) await answer(command.pick, command.accepted);
      } else {
        const card = CARDS[command.card]!;
        if (place !== card.threadId) continue;
        const review = screen.queryByRole("button", { name: `Review card: Card ${card.id}` });
        if (review) fireEvent.click(review);
        if (!pageTo(card.id)) continue;
        const menu = document.querySelector<HTMLButtonElement>(
          `.thread-todo-stack [data-todo-id="${card.id}"] button[aria-label="Handoff options"]`,
        );
        if (!menu || menu.disabled) continue;
        fireEvent.click(menu);
        fireEvent.click(screen.getByRole("menuitem", { name: "Do it here" }));
        clicks.set(card.id, (clicks.get(card.id) ?? 0) + 1);
        await flush();
      }
      check();
    }
    await act(async () => harness.setGate(false));
    while (harness.pending.length > 0) await answer(0, true);
    for (const to of ["thread-a", "thread-b"] as const) {
      await go(to);
      while (harness.pending.length > 0) await answer(0, true);
      check();
      expect(screen.queryAllByText(/Sending…/)).toHaveLength(0);
    }
  } finally {
    // A send left open would keep its card on "Sending…" in the next replay.
    for (const send of [...harness.pending]) await act(async () => send.settle(false));
    await flush();
    cleanup();
    resetThreadTodoLaunchesForTests();
  }
}

afterEach(cleanup);

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("send" as const), card: fc.constantFrom(0, 1, 2) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("go" as const),
    to: fc.constantFrom<Place>("thread-a", "thread-a", "thread-b", "launchpad", "recovery", "search") }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("gate" as const), disabled: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(3), accepted: fc.boolean() }) },
);

// The send can wait minutes on an agent launch. A Composer that mounted again
// meanwhile sent the same message a second time.
it.each([
  { through: "launchpad" as const },
  { through: "recovery" as const },
])("sends Do it here once when the composer mounts again mid-send, through the $through", ({ through }) =>
  replay([{ kind: "send", card: 0 }, { kind: "go", to: through }, { kind: "go", to: "thread-a" }]));

it("sends each accepted Do it here once however the operator moves", async () => {
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 12, size: "max" }), replay), {
    // Each run mounts a whole thread. Swept locally with 150.
    numRuns: 3,
  });
});
