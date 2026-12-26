import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { ThreadTodoCard } from "../ThreadTodoCard";

afterEach(() => cleanup());

function held(error?: string): ThreadTodo {
  return {
    id: "held",
    backend: "codex",
    threadId: "parent",
    kind: "reminder",
    status: "open",
    title: "Sidebar fix is waiting on you",
    detail: "Waiting for an operator-started review of c23096db8\n\nThis thread is waiting for Sidebar fix to be marked done.",
    action: { type: "mark_dependency_done", dependencyId: "wait-1", conditionIndex: 0 },
    dependencyId: "marked-done-hold:wait-1:0:1000",
    ...(error ? { error } : {}),
    createdAt: 0,
    updatedAt: 0,
  };
}

describe("Waiting on you card", () => {
  it("releases the wait only on Release wait, and Dismiss only hides the card", () => {
    const onRun = vi.fn();
    const onResolve = vi.fn();
    render(<ThreadTodoCard todo={held()} running={false} now={0}
      onRun={onRun} onStartReview={vi.fn()} onResolve={onResolve} onSetItemChecked={vi.fn()} />);
    // No generic "Done" or "Mark done": neither does what was asked.
    expect(screen.queryByRole("button", { name: "Mark done" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Done" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss to-do: Sidebar fix is waiting on you" }));
    expect(onResolve).toHaveBeenCalledWith(expect.objectContaining({ id: "held" }), "dismissed");
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Release wait" }));
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun.mock.calls[0]?.[0]).toMatchObject({ id: "held" });
  });

  it("offers Retry after the owner refused the mark", () => {
    render(<ThreadTodoCard todo={held("This wait is no longer active. The report was not recorded.")} running={false} now={0}
      onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onSetItemChecked={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("says it is releasing the wait while the mark runs", () => {
    render(<ThreadTodoCard todo={held()} running now={0}
      onRun={vi.fn()} onStartReview={vi.fn()} onResolve={vi.fn()} onSetItemChecked={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("Releasing wait…");
  });
});
