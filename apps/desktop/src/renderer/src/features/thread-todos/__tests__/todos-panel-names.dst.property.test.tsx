import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { buildOperatorWaits } from "@pwragent/shared/operator-waits";
import { ThreadTodosPanel } from "../ThreadTodosPanel";
import type { ThreadTodosView } from "../thread-todos-view";

// The real To-dos panel over a scheduled owner. Whatever the lens, fold, order,
// clock and queue, and however late the owner answers:
// - a control's name holds the text it paints, unbroken and in order (WCAG 2.5.3);
// - a lens tab and a folded header say the counts the owner's queue gives;
// - once the owner has answered, a request it still lists can be answered again.

const NOW = 1_800_000_000_000;
const THREADS = ["here", "beta", "gamma"] as const;
type Thread = typeof THREADS[number];
const project = { key: "directory:/work/shop", label: "shop", path: "/work/shop" };
const titles = ["Ship it", "Run (all) checks", "Fix a/b — 2 of 3", "pnpm db:migrate --env staging", "Résumé 日本語 ✅"];

type Outcome = "accept" | "keep" | "fail";
type Card = { thread: Thread; title: string; steps: number; checked: number; age: number; kind: "reminder" | "start_thread" | "review"; project: boolean };
type Wait = { thread: Thread; title: string; age: number; kind: "approval" | "question" };
type Command =
  | { kind: "card"; card: Card }
  | { kind: "wait"; wait: Wait }
  | { kind: "close"; pick: number }
  | { kind: "lens"; lens: "Thread" | "Project" | "All" }
  | { kind: "order"; option: string }
  | { kind: "press"; what: "fold" | "Resolved" | "Dismiss" | "approve" | "Answer" | "Cancel" | "more"; pick: number; owner: Outcome }
  | { kind: "clock"; minutes: number }
  | { kind: "focus"; focused: boolean }
  | { kind: "settle" };

const thread = fc.constantFrom(...THREADS);
const age = fc.constantFrom(0, 4, 65, 1_500, 5_000);
const pick = fc.nat({ max: 5 });
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("card" as const), card: fc.record({
    thread, title: fc.constantFrom(...titles), steps: fc.nat({ max: 4 }), checked: fc.nat({ max: 4 }), age,
    kind: fc.constantFrom("reminder" as const, "start_thread" as const, "review" as const), project: fc.boolean(),
  }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("wait" as const), wait: fc.record({
    thread, title: fc.constantFrom(...titles), age, kind: fc.constantFrom("approval" as const, "question" as const),
  }) }) },
  fc.record({ kind: fc.constant("close" as const), pick }),
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("lens" as const), lens: fc.constantFrom("Thread" as const, "Project" as const, "All" as const) }) },
  fc.record({ kind: fc.constant("order" as const), option: fc.constantFrom("By project", "Newest first", "Oldest first") }),
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("press" as const), pick, owner: fc.constantFrom("accept" as const, "keep" as const, "fail" as const),
    what: fc.constantFrom("fold" as const, "fold" as const, "Resolved" as const, "Dismiss" as const, "approve" as const, "Answer" as const, "Cancel" as const, "more" as const) }) },
  fc.record({ kind: fc.constant("clock" as const), minutes: fc.constantFrom(-10, 1, 59, 1_440) }),
  fc.record({ kind: fc.constant("focus" as const), focused: fc.boolean() }),
  fc.constant({ kind: "settle" as const }),
);
// Each run starts from a queue with one of each row, so early presses land.
const opening: Command[] = [
  { kind: "wait", wait: { thread: "here", title: "pnpm db:migrate --env staging", age: 4, kind: "approval" } },
  { kind: "wait", wait: { thread: "beta", title: "Run (all) checks", age: 65, kind: "question" } },
  { kind: "card", card: { thread: "beta", title: "Ship it", steps: 4, checked: 1, age: 4, kind: "reminder", project: true } },
];
const script = fc.array(command, { minLength: 8, maxLength: 24, size: "max" }).map((rest) => [...opening, ...rest]);

const words = (text: string) => text.normalize("NFKD").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Controls whose name breaks or drops their painted text. Joined as painted: axe adds no space between spans. */
function unspoken(root: HTMLElement): string[] {
  return [...root.querySelectorAll<HTMLElement>("button[aria-label], a[aria-label], [role=tab][aria-label]")]
    // A combobox paints its value, which WCAG does not count as its label.
    .filter((control) => control.getAttribute("role") !== "combobox")
    .flatMap((control) => {
      const painted = words(control.textContent ?? "").join(" ");
      const name = words(control.getAttribute("aria-label")!).join(" ");
      return ` ${name} `.includes(` ${painted} `) || !painted ? [] : [`"${control.textContent}" is named "${control.getAttribute("aria-label")}"`];
    });
}

async function replay(commands: readonly Command[], scheduler: fc.Scheduler): Promise<void> {
  let now = NOW;
  let seq = 0;
  // How the owner answers calls made from here on.
  let outcome: Outcome = "accept";
  let pending = 0;
  let focused = false;
  let todos: ThreadTodo[] = [];
  let requests: OperatorServerRequest[] = [];
  let questions: Parameters<typeof buildOperatorWaits>[0]["questions"] = [];
  const seen = new Set<string>();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const waits = () => buildOperatorWaits({ serverRequests: requests, questions, seenKeys: [...seen] });
  const call = async <T,>(name: string, answer: () => T): Promise<T> => {
    pending += 1;
    const mine = outcome;
    try {
      await scheduler.schedule(Promise.resolve(), name);
      if (mine === "fail") throw new Error("The owner refused.");
      return answer();
    } finally { pending -= 1; }
  };
  const keep = () => outcome === "keep";
  const view = (): ThreadTodosView => {
    const current = waits();
    return {
      open: todos, openByThreadKey: new Map(), revision: 0, runningIds: new Set(), instances: [],
      threadTitle: (todo) => `Thread ${todo.threadId}`,
      resolve: async (todo) => todo, run: async (todo) => todo, setItemChecked: async (todo) => todo,
      openThread: () => undefined, openStartedThread: () => undefined, openReview: () => undefined,
      waits: current, waitsByThreadKey: new Map(), seenKeys: new Set(seen), markSeen: (keys) => { for (const key of keys) seen.add(key); },
      respond: (wait) => {
        const stays = keep();
        return call("respond", () => {
          if (!stays) requests = requests.filter((entry) => buildOperatorWaits({ serverRequests: [entry], questions: [], seenKeys: [] })[0]!.key !== wait.key);
          sync();
        });
      },
      // An owner that takes a dismissal drops the question before it answers.
      dismissQuestion: (target) => call("dismiss", () => {
        questions = questions.filter((entry) => entry.messageId !== target.messageId);
        sync();
      }),
      // The scanner moves some cards to their own tray, which has its own tests.
      staleEntries: [], staleIds: new Set(),
      dismissedQuestionKeys: new Set(), openWait: () => undefined,
      answerQuestion: () => { const taken = !keep(); return call("answer", () => taken); },
      threadTitleForKey: (key) => `Thread ${key.split(":").at(-1)}`,
      threadProjectForKey: (key) => key.endsWith("gamma") ? undefined : project,
      listResolved: () => call("resolved", () => ({ todos: todos.slice(0, 2).map((todo) => ({ ...todo, id: `${todo.id}-done`, status: "done" as const, resolvedAt: now })) })),
    };
  };
  const surface = () => <ThreadTodosPanel view={view()} threadKey="codex:here" projectKey={project.key} onAnswerQuestion={async () => true} />;
  const host = render(surface());
  const sync = () => host.rerender(surface());
  const buttons = (match: RegExp, selector = "button") => [...host.container.querySelectorAll<HTMLElement>(selector)]
    .filter((button) => match.test(button.textContent ?? "") && !button.hasAttribute("disabled"));
  const lens = (name: string) => fireEvent.click(screen.getByRole("tab", { name: new RegExp(`^${name},`) }));
  const order = (name: string) => {
    const combobox = screen.queryByRole("combobox", { name: "Order" });
    if (!combobox) return;
    fireEvent.click(combobox);
    fireEvent.click(screen.getByRole("option", { name }));
  };
  // The panel remembers its lens, order and folds between mounts. Put them back,
  // or one run would steer the next and no counterexample would replay.
  const forget = () => {
    todos = THREADS.map((id) => ({ id, backend: "codex", threadId: id, title: id, kind: "reminder", status: "open", createdAt: now, updatedAt: now,
      ...(id === "gamma" ? {} : { sourceProject: project }) }));
    sync();
    for (const name of ["Thread", "Project", "All"]) {
      lens(name);
      order("By project");
      for (const header of host.container.querySelectorAll('.thread-todos-panel__group-toggle[aria-expanded="false"]')) fireEvent.click(header);
    }
    order("Newest first");
    lens("Thread");
    todos = [];
    sync();
  };
  const settle = async () => {
    for (let step = 0; step < 100 && (pending > 0 || scheduler.count() > 0); step += 1) {
      await act(async () => { if (scheduler.count() > 0) await scheduler.waitOne(); await Promise.resolve(); });
    }
    await act(async () => { await Promise.resolve(); });
    expect(pending).toBe(0);
  };
  const check = (step: string) => {
    expect(unspoken(host.container), step).toEqual([]);
    const all = [...waits().map((wait) => ({ key: wait.key, thread: wait.threadKey, shop: !wait.threadKey.endsWith("gamma") })),
      ...todos.map((todo) => ({ key: `todo:${todo.id}`, thread: threadTodoThreadKey(todo), shop: todo.sourceProject !== undefined }))];
    for (const [name, items] of [["Thread", all.filter((item) => item.thread === "codex:here")], ["Project", all.filter((item) => item.shop)], ["All", all]] as const) {
      const tab = screen.getByRole("tab", { name: new RegExp(`^${name},`) });
      const unread = items.filter((item) => !seen.has(item.key)).length;
      expect([tab.textContent, tab.getAttribute("aria-label")], `${step}: ${name}`).toEqual([`${name} ${unread || items.length}`,
        `${name}, ${unread ? `${unread} unread, ` : ""}${items.length} open`]);
    }
  };
  try {
    forget();
    for (const [index, step] of commands.entries()) {
      const id = `${++seq}`;
      if (step.kind === "card") {
        const { card } = step;
        todos = [...todos, {
          id, backend: "codex", threadId: card.thread, title: card.title, kind: card.kind === "review" ? "review" : card.kind === "start_thread" ? "handoff" : "reminder",
          status: "open", createdAt: now - card.age * 60_000, updatedAt: now,
          ...(card.project ? { sourceProject: project } : {}),
          ...(card.kind === "start_thread" ? { action: { type: "start_thread", prompt: "Do it.\n\nThen **report**.", title: card.title } } : card.kind === "review" ? { action: { type: "start_review" } } : {}),
          items: Array.from({ length: card.steps }, (_, at) => ({ id: `${id}-${at}`, text: `Step ${at}`, checked: at < card.checked, ...(card.kind === "start_thread" ? { prerequisite: true } : {}) })),
        } as ThreadTodo];
        sync();
      } else if (step.kind === "wait") {
        const { wait } = step;
        const createdAt = now - wait.age * 60_000;
        if (wait.kind === "approval") {
          requests = [...requests, { backend: "codex", threadTitle: `Thread ${wait.thread}`, createdAt, notification: {
            method: "item/commandExecution/requestApproval", params: { threadId: wait.thread, turnId: "turn", requestId: id, command: wait.title, cwd: "/work/shop" },
          } as AppServerPendingRequestNotification }];
        } else {
          questions = [...questions, { backend: "codex", threadId: wait.thread, messageId: id, createdAt, questions: [{ title: wait.title, options: ["Yes", "No"] }] }];
        }
        sync();
      } else if (step.kind === "close") {
        todos = todos.filter((_, at) => at !== step.pick);
        sync();
      } else if (step.kind === "lens") {
        lens(step.lens);
      } else if (step.kind === "order") {
        order(step.option);
      } else if (step.kind === "press") {
        outcome = step.owner;
        const found = step.what === "fold" ? buttons(/./, ".thread-todos-panel__group-toggle")
          : step.what === "more" ? buttons(/^Show/, ".thread-todo-card__more")
            : step.what === "approve" ? buttons(/^(Approve|Allow|Decline)/, ".thread-todos-panel__row-actions button")
              : buttons(new RegExp(`^${step.what}$`));
        const target = found[step.pick % Math.max(1, found.length)];
        if (target) await act(async () => { fireEvent.click(target); });
      } else if (step.kind === "clock") {
        now += step.minutes * 60_000;
        sync();
      } else if (step.kind === "focus") {
        focused = step.focused;
        if (focused) act(() => { window.dispatchEvent(new Event("focus")); });
      } else {
        await settle();
      }
      sync(); // The owner echoes what the panel marked seen.
      check(`${index} ${JSON.stringify(step)}`);
    }
    await settle();
    sync();
    check("settled");
    expect([...host.container.querySelectorAll(".thread-todos-panel__row-busy")].map((row) => row.textContent), "a row still busy with nothing in flight").toEqual([]);
  } finally {
    host.unmount();
    clock.mockRestore();
    focus.mockRestore();
  }
}

afterEach(cleanup);

// Shrunk against the names before #5895, which each step below broke: tabs and
// rows left out a count or an age, the prompt toggle was named in other words,
// and a folded header with unread items split its counts with nouns.
const pinned: Command[] = [
  ...opening,
  { kind: "wait", wait: { thread: "here", title: "Ship it", age: 0, kind: "question" } },
  { kind: "card", card: { thread: "here", title: "Ship it", steps: 0, checked: 0, age: 0, kind: "start_thread", project: true } },
  { kind: "press", what: "more", pick: 0, owner: "accept" },
  { kind: "press", what: "fold", pick: 0, owner: "accept" },
  { kind: "lens", lens: "All" },
  // A refused or unanswered request has to come back.
  { kind: "press", what: "approve", pick: 0, owner: "keep" },
  { kind: "press", what: "Dismiss", pick: 0, owner: "fail" },
];

it("names tabs, rows, folded headers and the prompt toggle with their painted text", async () => {
  await fc.assert(fc.asyncProperty(fc.constant(pinned), fc.scheduler(), replay), { numRuns: 1 });
});

it("names every control with its painted text over any queue, lens, fold and owner timing", async () => {
  await fc.assert(fc.asyncProperty(script, fc.scheduler(), replay), { numRuns: 3 }); // Raise it for a local search.
});
