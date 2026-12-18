import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadRow } from "../ThreadRow";

afterEach(cleanup);

const thread: NavigationThreadSummary = {
  id: "thread-1",
  title: "Fix flaky queue test",
  titleSource: "explicit",
  summary: "",
  source: "codex",
  executionMode: "default",
  updatedAt: 1_000,
  inbox: { inInbox: false },
  linkedDirectories: [],
};

function renderRow(lock: NavigationThreadSummary["lock"]) {
  return render(
    <ThreadRow thread={{ ...thread, lock }} onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />,
  );
}

it("names the machine a moved thread continues on, after its lock", () => {
  const { container } = renderRow({
    lockedAt: 1,
    source: "handoff",
    note: "Moved to Studio. Continue there.",
    continuation: {
      instanceId: "pwr_studio", backend: "claude", threadId: "t9", handoffId: "h1",
      instanceLabel: "Studio", movedAt: 1,
    },
  });
  const moved = screen.getByRole("img", { name: "Moved to Studio" });
  expect(moved.querySelector(".instance-glyph")).not.toBeNull();
  const lock = container.querySelector(".thread-row__lock")!;
  // The glyph follows the lock, so the row reads "locked, moved to Studio".
  expect(lock.compareDocumentPosition(moved) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("falls back to another machine when the label is missing", () => {
  renderRow({
    lockedAt: 1,
    source: "handoff",
    continuation: { instanceId: "pwr_studio", backend: "codex", threadId: "t9", handoffId: "h1", movedAt: 1 },
  });
  expect(screen.getByRole("img", { name: "Moved to another machine" })).toBeInTheDocument();
});

it("shows no machine for an ordinary lock", () => {
  renderRow({ lockedAt: 1, source: "operator", note: "Agent is using the worktree" });
  expect(screen.queryByRole("img", { name: /^Moved to/ })).toBeNull();
});
