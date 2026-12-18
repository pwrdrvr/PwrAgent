// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { extractThreadReplayFromReadResult } from "@pwragent/owner-core/codex-app-server/client";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../renderer/src/lib/desktop-api";
import { useThreadSessionState } from "../../renderer/src/lib/useThreadSessionState";
import { TranscriptList } from "../../renderer/src/features/thread-detail/TranscriptList";
import { buildTranscriptRenderItems } from "../../renderer/src/features/thread-detail/transcript-render-items";

afterEach(cleanup);

const thread: NavigationThreadSummary = {
  id: "observatory", title: "Observatory", titleSource: "explicit", summary: "Field guide",
  source: "codex", linkedDirectories: [], inbox: { inInbox: false }, updatedAt: 1000,
};
const turnId = "guide-revision";
const revisionPrompt = { id: "prompt-revision", type: "hookPrompt", fragments: [{ hookRunId: "guide-review", text: "Verify the viewing hours before answering." }] };
const pageSearch = { id: "page", type: "webSearch", action: { type: "findInPage", url: "https://observatory.example/guide", pattern: "viewing hours" } };
const items = [
  { id: "prompt", type: "userMessage", content: [{ type: "text", text: "Check the observatory field guide." }] },
  { id: "draft", type: "agentMessage", phase: "commentary", text: "I found the guide." },
  revisionPrompt,
  pageSearch,
  { id: "reply", type: "agentMessage", phase: "final_answer", text: "The field guide lists evening viewing hours." },
];

it.each(["live", "replay"])("preserves the hook revision boundary in the %s observatory transcript", async (mode) => {
  const savedTurn = { id: turnId, status: "completed", items };
  const replay = extractThreadReplayFromReadResult({ thread: { id: thread.id, turns: mode === "live" ? [] : [savedTurn] } });
  let emit: (event: AgentEvent) => void = () => undefined;
  const desktopApi: DesktopApi = {
    readThread: async () => ({ backend: "codex", threadId: thread.id, fetchedAt: 1000, replay }),
    onAgentEvent: (listener) => { emit = listener; return () => undefined; },
  };
  const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(result.current.response).toBeDefined());
  const transcript = () => createElement(TranscriptList, {
    entries: result.current.entries,
    activeTurnId: result.current.activeTurnId,
    parentThreadBackend: "codex",
    loading: false,
    loadingMore: false,
    onLoadOlder: result.current.loadOlder,
  });
  const view = render(transcript());
  if (mode === "live") {
    act(() => emit({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: thread.id, turn: { id: turnId, status: "in_progress" },
    } } }));
    for (const item of items) {
      act(() => {
        const params = { threadId: thread.id, turnId, item };
        emit({ backend: "codex", notification: { method: "item/started", params } });
        emit({ backend: "codex", notification: { method: "item/completed", params } });
      });
      view.rerender(transcript());
    }
  }

  const { entries, activeTurnId } = result.current;
  const rows = buildTranscriptRenderItems({ backend: "codex", entries, activeTurnId });
  const expanded = rows.flatMap(row => row.type === "entry" ? [row.entry] : row.type === "workPhaseGroup" ? row.entries : []);
  // A tool activity has a synthesized row ID. Compare its protocol detail ID.
  expect.soft(expanded.map(entry => entry.type === "activity" && !entry.hookPrompt ? entry.details[0]?.id : entry.id))
    .toEqual(items.map(item => item.id));
  expect(rows.find(row => row.type === "entry" && row.entry.id === "prompt-revision")).toMatchObject({
    entry: { hookPrompt: true, details: [{ hookRunId: "guide-review" }] },
  });

  for (const button of view.container.querySelectorAll<HTMLButtonElement>(".transcript-work-phase-group__toggle[aria-expanded=false]")) {
    fireEvent.click(button);
  }
  const search = view.queryByRole("button", { name: /Explored 1 search/ });
  if (search?.getAttribute("aria-expanded") === "false") fireEvent.click(search);
  const hook = view.getByRole("button", { name: "Hook prompt" });
  fireEvent.click(hook);
  const visible = view.container.textContent ?? "";
  const labels = ["Check the observatory field guide.", "I found the guide.", "Hook run guide-review", "Searched page", "The field guide lists evening viewing hours."];
  const positions = labels.map(label => visible.indexOf(label));
  expect(positions.every(position => position >= 0), visible).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
});

it("updates a hydrated search above its revision hook when its completion is redelivered", async () => {
  const replay = extractThreadReplayFromReadResult({ thread: { id: thread.id, turns: [
    { id: turnId, status: "inProgress", items: [pageSearch, revisionPrompt] },
  ] } });
  let emit: (event: AgentEvent) => void = () => undefined;
  const desktopApi: DesktopApi = {
    readThread: async () => ({ backend: "codex", threadId: thread.id, fetchedAt: 1000, threadStatus: "active", replay }),
    onAgentEvent: (listener) => { emit = listener; return () => undefined; },
  };
  const { result } = renderHook(() => useThreadSessionState({ desktopApi, thread }));
  await waitFor(() => expect(result.current.response).toBeDefined());
  // The read can arrive before the lifecycle notification for an item already
  // present in it. Both edges belong to that row, even after later work arrives.
  act(() => emit({ backend: "codex", notification: { method: "item/started", params: {
    threadId: thread.id, turnId, item: pageSearch, startedAtMs: 1500,
  } } }));
  expect.soft(result.current.entries[0]).toMatchObject({
    details: [{ id: pageSearch.id, status: "in_progress", startedAtMs: 1500 }],
  });
  const next = { ...pageSearch, id: "next-page" };
  for (const item of [next, pageSearch, pageSearch]) {
    act(() => emit({ backend: "codex", notification: { method: "item/completed", params: {
      threadId: thread.id, turnId, item, completedAtMs: 2000,
    } } }));
  }
  const rows = buildTranscriptRenderItems({ backend: "codex", entries: result.current.entries, activeTurnId: turnId });
  const entries = rows.flatMap(row => row.type === "entry" ? [row.entry] : row.type === "workPhaseGroup" ? row.entries : []);
  expect(entries).toMatchObject([
    { details: [{ id: pageSearch.id, startedAtMs: 1500, completedAtMs: 2000, status: "completed" }] },
    { id: revisionPrompt.id, hookPrompt: true, details: [{ hookRunId: "guide-review" }] },
    { details: [{ id: next.id }] },
  ]);
});
