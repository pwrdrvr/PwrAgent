import "@testing-library/jest-dom/vitest";
import { forwardRef, useCallback, useImperativeHandle, useReducer } from "react";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppNoticeStack } from "../../features/notifications/AppNoticeStack";
import type { AppNoticeToastNotice } from "../../features/notifications/AppNoticeToast";
import {
  appNoticeReducer,
  INITIAL_APP_NOTICE_STATE,
} from "../../features/notifications/app-notice-state";
import { useThreadActionUndo, type ThreadUndoAction } from "../useThreadActionUndo";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Push = { push: (action: ThreadUndoAction) => void };

// The archived threads the hook last reported the card showing; App.tsx
// sends these to navigation, which hides a lone cleanup card they cover.
let shownArchivedKeys: readonly string[] = [];
const reportShownArchivedKeys = (keys: readonly string[]) => { shownArchivedKeys = keys; };

// Wires the hook to the notice reducer and stack the way App.tsx does.
const Harness = forwardRef<Push>(function Harness(_props, ref) {
  const [notices, dispatch] = useReducer(appNoticeReducer, INITIAL_APP_NOTICE_STATE);
  const show = useCallback((notice: AppNoticeToastNotice) => dispatch({ type: "show", notice }), []);
  const dismiss = useCallback((id: string) => dispatch({ type: "dismiss", id }), []);
  const push = useThreadActionUndo(undefined, show, dismiss, reportShownArchivedKeys);
  useImperativeHandle(ref, () => ({ push }), [push]);
  return (
    <AppNoticeStack
      durableNotices={notices.durable}
      onDismissDurable={dismiss}
      transientNotices={notices.transient.map((notice) => ({ notice, onDismiss: () => dismiss(notice.id) }))}
    />
  );
});

function setup() {
  const ref: { current: Push | null } = { current: null };
  shownArchivedKeys = [];
  render(<Harness ref={ref} />);
  const runs: string[] = [];
  // `failsOnce` makes the first undo attempt throw, as a backend that
  // rejects the restore does; the action stays in the undo history.
  // `archived` makes it an archive whose card names the thread by its title.
  const settle = (title: string, failsOnce = false, archived = false) => {
    let failed = false;
    act(() => ref.current?.push({
      title: archived ? "Thread archived" : "Thread settled",
      message: title,
      ...(archived ? { archivedThreadKeys: [`codex:${title}`] } : {}),
      run: async () => {
        runs.push(title);
        if (failsOnce && !failed) {
          failed = true;
          throw new Error("restore failed");
        }
      },
    }));
  };
  return { runs, settle };
}

const cards = () => document.querySelectorAll(".app-notice-toast");
const card = () => {
  expect(cards()).toHaveLength(1);
  return cards()[0] as HTMLElement;
};
// Cards that offer Undo; result and "Retry Undo" notices are separate cards.
const undoCards = () => [...cards()].filter((element) =>
  within(element as HTMLElement).queryByRole("button", { name: "Undo" }));

type Op =
  | { kind: "settle"; failsOnce: boolean; archived: boolean }
  | { kind: "close" | "expire" | "previous" | "next" | "dismissAll" | "shortcut" | "undo" };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("settle" as const), failsOnce: fc.boolean(), archived: fc.boolean(),
  }) },
  fc.constantFrom(
    ...(["close", "expire", "previous", "next", "dismissAll", "shortcut", "undo"] as const)
  ).map((kind) => ({ kind })),
);

// Replays operations through the real hook, notice reducer and stack, and
// checks the screen against a plain model after every step.
async function replay(ops: readonly Op[]): Promise<void> {
  cleanup();
  vi.useFakeTimers();
  try {
    const { runs, settle } = setup();
    // Model: actions the card offers (newest first), actions Cmd+Z can still
    // undo (oldest first), which one the card shows, and the attempts made.
    let offered: string[] = [];
    let history: string[] = [];
    let shown: string | undefined;
    let revealed = false;
    const failsOnce = new Set<string>();
    const archives = new Set<string>();
    const attempts: string[] = [];
    const leave = (id: string) => {
      const at = offered.indexOf(id);
      if (at < 0) return;
      offered = offered.filter((item) => item !== id);
      if (shown !== id) return;
      // The next older action takes the card; with none, the nearest newer.
      shown = offered[at] ?? offered[at - 1];
      revealed = true;
    };
    const attempt = (id: string) => {
      leave(id);
      attempts.push(id);
      if (failsOnce.delete(id)) return;
      history = history.filter((item) => item !== id);
    };
    for (const [step, operation] of ops.entries()) {
      const label = `${step}: ${operation.kind}`;
      const view = undoCards()[0] as HTMLElement | undefined;
      switch (operation.kind) {
        case "settle": {
          const id = `Thread ${step}`;
          settle(id, operation.failsOnce, operation.archived);
          if (operation.failsOnce) failsOnce.add(id);
          if (operation.archived) archives.add(id);
          offered = [id, ...offered];
          history = [...history, id];
          shown = id;
          revealed = false;
          break;
        }
        case "close":
          if (!view || !shown) continue;
          fireEvent.click(within(view).getByRole("button", { name: "Dismiss notice" }));
          leave(shown);
          break;
        case "expire":
          if (!view || !shown) continue;
          // The other steps click the card, which leaves the pointer on it
          // and holds the countdown; it runs once the pointer leaves.
          fireEvent.mouseLeave(view);
          act(() => { vi.advanceTimersByTime(revealed ? 4_000 : 9_000); });
          leave(shown);
          break;
        case "previous":
        case "next": {
          if (!view || !shown) continue;
          const index = offered.indexOf(shown) + (operation.kind === "next" ? 1 : -1);
          const target = offered[index];
          if (target === undefined) continue;
          fireEvent.click(within(view).getByRole("button", {
            name: operation.kind === "next" ? "Next notice" : "Previous notice",
          }));
          shown = target;
          revealed = false;
          break;
        }
        case "dismissAll":
          if (!view || offered.length < 2) continue;
          fireEvent.click(within(view).getByRole("button", { name: "Dismiss all undo notices" }));
          offered = [];
          shown = undefined;
          break;
        case "shortcut": {
          const target = history.at(-1);
          if (!target) continue;
          await act(async () => { fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true }); });
          attempt(target);
          break;
        }
        case "undo":
          if (!view || !shown) continue;
          await act(async () => {
            fireEvent.click(within(view).getByRole("button", { name: "Undo" }));
          });
          attempt(shown);
          break;
      }
      const index = shown === undefined ? -1 : offered.indexOf(shown);
      const screenCard = undoCards()[0] as HTMLElement | undefined;
      expect({
        label,
        undoCards: undoCards().length,
        message: screenCard?.querySelector(".app-notice-toast__message")?.textContent,
        position: screenCard?.querySelector(".app-notice-toast__position")?.textContent ?? null,
        attempts: runs,
        archivedKeys: shownArchivedKeys,
      }).toEqual({
        label,
        undoCards: offered.length > 0 ? 1 : 0,
        message: shown,
        position: offered.length > 1 ? `${index + 1} of ${offered.length}` : null,
        attempts,
        archivedKeys: shown !== undefined && archives.has(shown) ? [`codex:${shown}`] : [],
      });
    }
  } finally {
    cleanup();
    vi.useRealTimers();
  }
}

describe("useThreadActionUndo", () => {
  it("keeps one Undo card in step with the actions it offers", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 2, maxLength: 24, size: "max" }), replay),
      { numRuns: 5 },
    );
  });

  // The property's shrunk counterexample: before one card, two settles drew two.
  it("keeps two settles on one card", () => {
    const { settle } = setup();
    settle("First");
    settle("Second");
    expect(card()).toHaveTextContent("Second");
    expect(card()).toHaveTextContent("1 of 2");
  });

  it("passes the card to the next older action when one is closed", () => {
    const { settle } = setup();
    settle("First");
    settle("Second");
    settle("Third");
    fireEvent.click(within(card()).getByRole("button", { name: "Dismiss notice" }));
    expect(card()).toHaveTextContent("Second");
    expect(card()).toHaveTextContent("1 of 2");
  });

  it("gives each older action a few seconds once the newer one runs out", () => {
    vi.useFakeTimers();
    const { settle } = setup();
    settle("First");
    settle("Second");
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(card()).toHaveTextContent("First");
    act(() => { vi.advanceTimersByTime(3_900); });
    expect(card()).toHaveTextContent("First");
    act(() => { vi.advanceTimersByTime(100); });
    expect(cards()).toHaveLength(0);
  });

  it("dismisses every pending Undo card at once and still undoes with the shortcut", async () => {
    const { runs, settle } = setup();
    settle("First");
    settle("Second");
    fireEvent.click(within(card()).getByRole("button", { name: "Dismiss all undo notices" }));
    expect(cards()).toHaveLength(0);

    await act(async () => {
      fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    });
    expect(runs).toEqual(["Second"]);
  });

  it("undoes the action the card shows and moves on to the next", async () => {
    const { runs, settle } = setup();
    settle("First");
    settle("Second");
    settle("Third");
    fireEvent.click(within(card()).getByRole("button", { name: "Next notice" }));
    expect(card()).toHaveTextContent("Second");
    await act(async () => {
      fireEvent.click(within(card()).getByRole("button", { name: "Undo" }));
    });
    expect(runs).toEqual(["Second"]);
    expect(card()).toHaveTextContent("First");
    expect(card()).toHaveTextContent("2 of 2");
  });

  it("stops offering an action the undo history has dropped", () => {
    const { settle } = setup();
    for (let index = 0; index < 51; index += 1) settle(`Thread ${index}`);
    expect(card()).toHaveTextContent("1 of 50");
  });

  it("closes the Retry Undo notice once a retried undo succeeds", async () => {
    const { runs, settle } = setup();
    settle("First", true);
    await act(async () => {
      fireEvent.click(within(card()).getByRole("button", { name: "Undo" }));
    });
    expect(card()).toHaveTextContent("Undo incomplete");
    await act(async () => {
      fireEvent.click(within(card()).getByRole("button", { name: "Retry Undo" }));
    });
    expect(runs).toEqual(["First", "First"]);
    expect(cards()).toHaveLength(0);
  });

  it("keeps keyboard focus on the pager as it steps through actions", () => {
    const { settle } = setup();
    settle("First");
    settle("Second");
    settle("Third");
    const next = within(card()).getByRole("button", { name: "Next notice" });
    act(() => next.focus());
    fireEvent.click(next);
    expect(card()).toHaveTextContent("2 of 3");
    expect(within(card()).getByRole("button", { name: "Next notice" })).toHaveFocus();
  });

  it("holds the next action's countdown while the operator is still on the card", () => {
    vi.useFakeTimers();
    const { settle } = setup();
    settle("First");
    settle("Second");
    const close = within(card()).getByRole("button", { name: "Dismiss notice" });
    act(() => close.focus());
    fireEvent.click(close);
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(card()).toHaveTextContent("First");
  });
});
