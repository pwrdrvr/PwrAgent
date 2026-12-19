import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { ThreadTodoCard } from "../ThreadTodoCard";
import { TodoDispatchProvider } from "../TodoDispatchProvider";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/**
 * The to-do card's model panel loads its Recent rows on each opening, and
 * the answers can land in any order, fail, or arrive after the panel
 * closed. Meanwhile the operator types in the search field or moves focus.
 * The real card and picker run; only the recents call is scheduled.
 *
 * - A closed opening's answer never shows: the rows are the last answer to
 *   an opening that was still open when it landed, and the error line is
 *   the current opening's own failure.
 * - Rows that arrive never take focus from where the operator put it: the
 *   search field they are typing in, or a control they chose.
 * - Focus the panel parked on its fallback moves to the rows once they
 *   arrive.
 */
const backends = [
  { kind: "claude", label: "Claude", available: true, capabilities: { createThread: true },
    launchpadOptions: { models: [{ id: "opus", label: "Opus 5.5", reasoningEfforts: ["medium", "high"] }] } },
  { kind: "codex", label: "Codex", available: true, capabilities: { createThread: true },
    launchpadOptions: { models: [{ id: "sol", label: "GPT-6.1-Sol", current: true, reasoningEfforts: ["medium", "high"] }] } },
] as BackendSummary[];
const todo: ThreadTodo = { id: "card", backend: "claude", threadId: "thread-a", kind: "handoff", status: "open",
  title: "Cache the signing-key lookup", createdAt: 0, updatedAt: 0,
  action: { type: "start_thread", prompt: "Cache the key", workMode: "worktree" },
  dispatchDefaults: { thread: { backend: "claude", model: "opus", reasoningEffort: "high" } } };

/** Each request's answer differs, so the rows name the answer they show. */
const ANSWERS: ModelSettingsRecent[][] = [
  [{ backend: "codex", model: "sol", reasoningEffort: "high" }],
  [{ backend: "codex", model: "sol", reasoningEffort: "medium" }],
  [{ backend: "codex", model: "sol", reasoningEffort: "high" }, { backend: "codex", model: "sol", reasoningEffort: "medium" }],
];
const label = (recent: ModelSettingsRecent) => `Codex, GPT-6.1-Sol, ${recent.reasoningEffort} effort`;

type Command = "open" | "close" | "type" | "focusEffort" | "deliver";
const commandArbitrary = fc.array(
  fc.constantFrom<Command>("open", "open", "close", "type", "focusEffort", "deliver", "deliver", "deliver"),
  { minLength: 4, maxLength: 24 },
);

async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function runSchedule(scheduler: fc.Scheduler, commands: Command[], failures: boolean[]): Promise<void> {
  let request = 0;
  // The model: which request belongs to the opening now open, and what the
  // panel should show.
  let open = false;
  let current = -1;
  let shown: ModelSettingsRecent[] = [];
  let error = false;
  let query = "";
  let operatorFocus: "search" | "effort" | undefined;
  const api = {
    listModelSettingsRecents: vi.fn(() => {
      const index = request++;
      const answer = ANSWERS[index % ANSWERS.length]!;
      const fails = failures[index % failures.length] ?? false;
      return scheduler.schedule(Promise.resolve(index), `recents #${index}`).then(() => {
        // Landing while its opening is the open one is what the panel keeps.
        if (open && index === current) {
          if (fails) error = true;
          else shown = answer;
        }
        if (fails) throw new Error(`recents #${index} failed`);
        return { recents: answer };
      });
    }),
  };
  const mounted = render(
    <TodoDispatchProvider api={api} backends={backends} todos={[todo]}>
      <ThreadTodoCard todo={todo} running={false} now={0} onRun={vi.fn()} onResolve={vi.fn()}
        onStartReview={vi.fn()} onSetItemChecked={vi.fn()} />
    </TodoDispatchProvider>,
  );
  const panel = () => screen.queryByRole("dialog", { name: "Model for the new thread" });
  const check = (step: string) => {
    const dialog = panel();
    expect(Boolean(dialog), step).toBe(open);
    if (!dialog) return;
    const search = within(dialog).getByRole("textbox", { name: "Search models" });
    if (operatorFocus === "search") expect(document.activeElement, `${step}: focus left the search field`).toBe(search);
    if (operatorFocus === "effort") {
      expect(document.activeElement, `${step}: focus left the effort bar`)
        .toBe(within(dialog).getByRole("slider", { name: "Effort" }));
    }
    expect(Boolean(within(dialog).queryByText("Recent settings could not be loaded.")), `${step}: error line`).toBe(error);
    if (query !== "") return;
    const group = within(dialog).queryByRole("group", { name: "Recent" });
    const rows = group ? within(group).getAllByRole("option").map((row) => row.getAttribute("aria-label")) : [];
    expect(rows, `${step}: Recent rows`).toEqual(shown.map(label));
  };
  try {
    for (const [index, command] of commands.entries()) {
      const step = `${index}:${command}`;
      if (command === "open" && !open) {
        open = true;
        current = request;
        error = false;
        query = "";
        operatorFocus = undefined;
        await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Model for the new thread:/ })); });
      } else if (command === "close" && open) {
        open = false;
        await act(async () => { fireEvent.pointerDown(document.body); });
      } else if (command === "type" && open) {
        const search = within(panel()!).getByRole("textbox", { name: "Search models" });
        search.focus();
        query += "o";
        operatorFocus = "search";
        fireEvent.change(search, { target: { value: query } });
      } else if (command === "focusEffort" && open && query === "") {
        within(panel()!).getByRole("slider", { name: "Effort" }).focus();
        operatorFocus = "effort";
      } else if (command === "deliver" && scheduler.count() > 0) {
        await act(async () => { await scheduler.waitOne(); });
      }
      await settle();
      check(step);
    }
    while (scheduler.count() > 0) {
      await act(async () => { await scheduler.waitOne(); });
      await settle();
      check("drain");
    }
    // Focus the panel parked on the search field, untouched, moves to rows.
    const dialog = panel();
    if (dialog && operatorFocus === undefined && shown.length > 0) {
      expect(document.activeElement?.getAttribute("role"), "parked focus reached the rows").toBe("option");
      expect(within(dialog).getByRole("listbox", { name: "Ready settings" }).contains(document.activeElement)).toBe(true);
    }
  } finally {
    mounted.unmount();
    mounted.container.remove();
  }
}

describe("to-do model panel recents under any delivery order", () => {
  it("shows only the open opening's answer and never takes the operator's focus", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), commandArbitrary, fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        (scheduler, commands, failures) => runSchedule(scheduler, ["open", ...commands], failures)),
      { numRuns: 5 },
    );
  });

  // A schedule that failed before the fix, kept because five random runs
  // rarely reach it: the operator types while the opening's rows are on
  // their way, and their arrival pulled focus into a search result.
  it("keeps focus in the search field when Recent rows arrive while typing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), (scheduler) => runSchedule(scheduler, ["open", "type", "deliver", "type"], [false])),
      { numRuns: 1 },
    );
  });
});
