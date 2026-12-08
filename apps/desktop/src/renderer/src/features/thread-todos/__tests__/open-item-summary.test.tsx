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
  it.each(cases)("agrees with the row's chips: $name", ({ waits, todos, seen }) => {
    const seenKeys = new Set(seen);
    const summary = summarizeOpenItems(waits, todos, seenKeys)!;
    const view = render(
      <ThreadTodoCountsContext.Provider value={new Map([[threadKey, todos]])}>
        <OperatorWaitsContext.Provider value={{ waitsByThreadKey: new Map([[threadKey, waits]]), seenKeys }}>
          <ThreadMetaChips thread={thread} />
        </OperatorWaitsContext.Provider>
      </ThreadTodoCountsContext.Provider>,
    );
    const chip = view.container.querySelector("[data-thread-todos]")!;
    expect({
      count: chip.getAttribute("data-thread-todos"),
      unread: chip.getAttribute("data-unread") ?? "0",
      label: chip.getAttribute("aria-label")!.split(",")[0],
      lead: view.container.querySelector("[data-thread-wait]")?.getAttribute("aria-label")?.split(": ").slice(1).join(": "),
    }).toEqual({
      count: String(summary.count),
      unread: String(summary.unread),
      label: `${summary.count} open ${summary.noun}${summary.count === 1 ? "" : "s"}`,
      lead: waits.length ? summary.lead : undefined,
    });
  });
});
