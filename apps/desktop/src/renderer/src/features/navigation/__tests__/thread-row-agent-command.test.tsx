import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadRow } from "../ThreadRow";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const thread: NavigationThreadSummary = {
  id: "thread-1",
  title: "Keep search scroll position",
  titleSource: "explicit",
  summary: "",
  source: "codex",
  executionMode: "default",
  updatedAt: 1_000,
  inbox: { inInbox: false },
  linkedDirectories: [],
};

function renderRow(props: {
  agentCommandThreadKeys?: Record<string, boolean>;
  thinkingThreadKeys?: Record<string, boolean>;
  row?: Partial<NavigationThreadSummary>;
}) {
  const { row, ...rest } = props;
  return render(
    <ThreadRow thread={{ ...thread, ...row }} onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} {...rest} />,
  );
}

it("marks an idle thread whose command outlived its turn", () => {
  renderRow({ agentCommandThreadKeys: { "codex:thread-1": true } });
  expect(screen.getByRole("img", { name: "Agent command running" })).toBeInTheDocument();
});

it("leaves the mark to the scanner while a turn is running", () => {
  renderRow({
    agentCommandThreadKeys: { "codex:thread-1": true },
    thinkingThreadKeys: { "codex:thread-1": true },
  });
  expect(screen.queryByRole("img", { name: "Agent command running" })).toBeNull();
});

it("shows no mark without a running command", () => {
  renderRow({ agentCommandThreadKeys: { "codex:other": true } });
  expect(screen.queryByRole("img", { name: "Agent command running" })).toBeNull();
});

// The owner's row flag reaches windows that never listed the thread's
// terminals, and peer viewers.
it("marks an idle thread from the owner's running-command flag", () => {
  renderRow({ row: { hasAgentCommands: true, threadStatus: "idle" } });
  expect(screen.getByRole("img", { name: "Agent command running" })).toBeInTheDocument();
  // A running command is not the agent working.
  expect(screen.queryByRole("img", { name: "Thinking" })).toBeNull();
});

it("leaves the owner's running-command flag to the scanner during a turn", () => {
  renderRow({ row: { hasAgentCommands: true, threadStatus: "active" } });
  expect(screen.getByRole("img", { name: "Thinking" })).toBeInTheDocument();
  expect(screen.queryByRole("img", { name: "Agent command running" })).toBeNull();
});

it("shows the owner's return time as a chip and keeps the last update in the time lane", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 26, 21, 48) });
  const at = new Date(2026, 11, 26, 22, 4).getTime();
  renderRow({ row: {
    source: "acp:antigravity", threadStatus: "active", scheduledReturn: { at, recurring: false, waiting: true },
  } });
  expect(screen.queryByRole("img", { name: "Thinking" })).toBeNull();
  const time = new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const clock = screen.getByRole("img", { name: `Check-in around ${time}` });
  expect(clock.closest(".thread-row__chips")).not.toBeNull();
  expect(clock).toHaveTextContent(`Check-in ${time}`);
  expect(clock).toHaveClass("thread-row__chip--persistent");
  expect(document.querySelector(".thread-row__time-lane")).not.toHaveTextContent(time);
  expect(screen.getByRole("button", { name: "Open thread actions" })).toBeInTheDocument();
});

it.each([
  [{ recurring: false, waiting: false }, "Check-in scheduled"],
  [{ recurring: true, waiting: false }, "Recurring check-in scheduled"],
])("names a check-in without a time (%o)", (scheduledReturn, name) => {
  renderRow({ row: { source: "acp:antigravity", scheduledReturn } });
  expect(screen.getByRole("img", { name })).toHaveClass("thread-row__chip--check-in");
});

it("shows no check-in for a peer that is not connected", () => {
  renderRow({ row: {
    source: "acp:antigravity",
    scheduledReturn: { at: Date.now() + 60_000, recurring: false, waiting: true },
    federation: {
      ref: { backend: "acp:antigravity", threadId: "remote", target: { scope: "remote", instanceId: "peer" } },
      instanceLabel: "Studio Mac",
      peerStatus: "disconnected",
    },
  } });
  expect(document.querySelector(".thread-row__chip--check-in")).toBeNull();
});
