import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { operatorQuestionItemKey, operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadMetaChips } from "../../navigation/ThreadMetaChips";
import { OperatorWaitsContext } from "../../operator-requests/useOperatorRequests";
import type { OperatorWait, OperatorWaitKind } from "../../operator-requests/operator-waits";
import { ThreadTodoCountsContext } from "../useThreadTodos";
import { formatOpenItemCount, summarizeOpenItems } from "../open-item-summary";

afterEach(cleanup);

const threadKey = threadTodoThreadKey({ backend: "codex", threadId: "thread-a" });
const thread: NavigationThreadSummary = {
  source: "codex",
  id: "thread-a",
  title: "Contrived",
  titleSource: "explicit",
  linkedDirectories: [],
  inbox: { inInbox: false },
};

function wait(kind: OperatorWaitKind, title: string, createdAt: number): OperatorWait {
  return {
    key: operatorQuestionItemKey("codex", "thread-a", title),
    kind,
    backend: "codex",
    threadId: "thread-a",
    threadKey,
    title,
    createdAt,
  };
}

function todo(title: string, createdAt: number): ThreadTodo {
  return {
    id: title,
    backend: "codex",
    threadId: "thread-a",
    kind: "reminder",
    status: "open",
    title,
    createdAt,
    updatedAt: createdAt,
  } as ThreadTodo;
}

type Case = {
  name: string;
  waits: OperatorWait[];
  todos: ThreadTodo[];
  seen?: string[];
  lead: string;
  label: string;
  unread: number;
};

const cases: Case[] = [
  { name: "one card", waits: [], todos: [todo("Ship it", 1)], lead: "Ship it", label: "1 to-do", unread: 1 },
  { name: "one question", waits: [wait("question", "Which base?", 1)], todos: [], lead: "Which base?", label: "1 item", unread: 1 },
  {
    name: "one seen approval",
    waits: [wait("approval", "Run the migration", 1)],
    todos: [],
    seen: [operatorQuestionItemKey("codex", "thread-a", "Run the migration")],
    lead: "Run the migration",
    label: "1 item",
    unread: 0,
  },
  {
    name: "a question and a card",
    waits: [wait("question", "Which base?", 2)],
    todos: [todo("Ship it", 1)],
    lead: "Which base?",
    label: "2 items",
    unread: 2,
  },
  {
    name: "cards only, all seen",
    waits: [],
    todos: [todo("First", 1), todo("Second", 2)],
    seen: [operatorTodoItemKey("First"), operatorTodoItemKey("Second")],
    lead: "First",
    label: "2 to-dos",
    unread: 0,
  },
  {
    // The wait chip names the most urgent wait: an approval outranks a newer question.
    name: "an approval leads a newer question and the cards",
    waits: [wait("question", "Which base?", 5), wait("approval", "Run the migration", 1)],
    todos: [todo("Ship it", 9)],
    seen: [operatorQuestionItemKey("codex", "thread-a", "Which base?")],
    lead: "Run the migration",
    label: "3 items",
    unread: 2,
  },
  {
    name: "the newest of two questions leads",
    waits: [wait("question", "Older", 1), wait("question", "Newer", 2)],
    todos: [],
    lead: "Newer",
    label: "2 items",
    unread: 2,
  },
];

describe("summarizeOpenItems", () => {
  it("is absent with nothing open", () => {
    expect(summarizeOpenItems([], [], new Set())).toBeUndefined();
  });

  it.each(cases)("$name", ({ waits, todos, seen, lead, label, unread }) => {
    const summary = summarizeOpenItems(waits, todos, new Set(seen))!;
    expect({ lead: summary.lead, label: formatOpenItemCount(summary), unread: summary.unread })
      .toEqual({ lead, label, unread });
  });

  // Oracle: the row's chips. The card says what they say, from the same data.
  // A lone wait has no count chip, so its chip carries the unread state.
  it.each(cases)("agrees with the row's chips: $name", ({ waits, todos, seen }) => {
    const seenKeys = new Set(seen);
    const summary = summarizeOpenItems(waits, todos, seenKeys)!;
    const view = renderChips(waits, todos, seenKeys);
    const chip = view.container.querySelector("[data-thread-todos]");
    const waitChip = view.container.querySelector("[data-thread-wait]");
    const waitLabel = waitChip?.getAttribute("aria-label")?.replace(/, unread$/, "");
    expect({
      count: chip?.getAttribute("data-thread-todos") ?? "1",
      unread: (chip ?? waitChip)!.getAttribute("data-unread") ?? "0",
      label: chip?.getAttribute("aria-label")!.split(",")[0],
      lead: waitLabel?.split(": ").slice(1).join(": "),
    }).toEqual({
      count: String(summary.count),
      unread: String(summary.unread),
      label: summary.count === 1 && waits.length === 1
        ? undefined
        : `${summary.count} open ${summary.noun}${summary.count === 1 ? "" : "s"}`,
      lead: waits.length ? summary.lead : undefined,
    });
  });
});

function renderChips(waits: OperatorWait[], todos: ThreadTodo[], seenKeys: ReadonlySet<string> = new Set()) {
  return render(
    <ThreadTodoCountsContext.Provider value={new Map([[threadKey, todos]])}>
      <OperatorWaitsContext.Provider value={{ waitsByThreadKey: new Map([[threadKey, waits]]), seenKeys }}>
        <ThreadMetaChips thread={thread} />
      </OperatorWaitsContext.Provider>
    </ThreadTodoCountsContext.Provider>,
  );
}

describe("the row's count chip", () => {
  const questions = (n: number) => Array.from({ length: n }, (_, i) => wait("question", `Question ${i}`, i));
  const cards = (n: number) => Array.from({ length: n }, (_, i) => todo(`Card ${i}`, i));

  // Rule: the count chip shows every open item, except when the wait chip
  // already names the only one.
  it.each([
    { waits: questions(1), todos: cards(0), lead: "Question", count: null },
    { waits: [wait("approval", "Run the migration", 1)], todos: cards(0), lead: "Approval", count: null },
    { waits: questions(2), todos: cards(0), lead: "Question", count: "2" },
    { waits: questions(1), todos: cards(3), lead: "Question", count: "4" },
    { waits: questions(2), todos: cards(7), lead: "Question", count: "9" },
    { waits: questions(0), todos: cards(7), lead: null, count: "7" },
    { waits: questions(0), todos: cards(1), lead: null, count: "1" },
  ])("$waits.0.kind × $waits.length and $todos.length cards: count $count", ({ waits, todos, lead, count }) => {
    const view = renderChips(waits, todos);
    expect({
      lead: view.container.querySelector("[data-thread-wait]")?.textContent ?? null,
      count: view.container.querySelector("[data-thread-todos]")?.textContent ?? null,
    }).toEqual({ lead, count });
  });

  it("moves a lone question's unread state onto the question chip", () => {
    const question = wait("question", "Which base?", 1);
    const unread = renderChips([question], []);
    const chip = unread.getByRole("img", { name: "Question: Which base?, unread" });
    expect({ className: chip.className.includes("is-unread"), unread: chip.getAttribute("data-unread") })
      .toEqual({ className: true, unread: "1" });
    unread.unmount();

    const seen = renderChips([question], [], new Set([question.key]));
    const seenChip = seen.getByRole("img", { name: "Question: Which base?" });
    expect({ className: seenChip.className.includes("is-unread"), unread: seenChip.getAttribute("data-unread") })
      .toEqual({ className: false, unread: null });
  });
});
