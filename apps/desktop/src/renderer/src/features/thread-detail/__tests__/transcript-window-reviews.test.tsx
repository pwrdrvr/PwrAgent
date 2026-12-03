import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codexAsyncQuestionItemId } from "@pwragent/shared/codex-async-questions";
import type { AppServerThreadActivityDetail, AppServerThreadEntry, AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { TranscriptList } from "../TranscriptList";
import { transcriptWindowIn, type TranscriptSearchResults } from "../transcript-window-navigation";

const history: AppServerThreadEntry[] = Array.from({ length: 100 }, (_, index) => ({
  type: "message", role: "user", id: String(index), text: `message-${index}.`,
}));
const question: AppServerThreadEntry = {
  type: "message", role: "assistant", id: "question", text: "Which?",
  delivery: "async", questions: [{ title: "Which?", options: ["Red", "Blue"] }],
};
const entries = [question, ...history];
const defaults = { threadId: "thread", loading: false, loadingMore: false, onLoadOlder: vi.fn(),
  onAnswerAsyncQuestions: async () => true };
beforeEach(() => {
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  return () => { Element.prototype.scrollIntoView = original; };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function reveal(container: HTMLElement, id: string) {
  const nav = transcriptWindowIn(container)!;
  act(() => nav.reveal(nav.rows.find(row => row.entryId === id)!.id, () => undefined));
}

it("restores the viewer's unsent option and free text after a window round trip", () => {
  const view = render(<TranscriptList {...defaults} entries={entries} />);
  reveal(view.container, "question");
  fireEvent.click(screen.getByRole("button", { name: /Blue/ }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A different blue" } });
  reveal(view.container, "99");
  expect(screen.queryByRole("textbox")).toBeNull();
  reveal(view.container, "question");
  expect(screen.getByRole("textbox")).toHaveValue("A different blue");
  view.rerender(<TranscriptList {...defaults} entries={entries} threadId="other" />);
  reveal(view.container, "question");
  expect(screen.getByRole("textbox")).toHaveValue("");
  view.rerender(<TranscriptList {...defaults} entries={entries} />);
  reveal(view.container, "question");
  expect(screen.getByRole("textbox")).toHaveValue("A different blue");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
  expect(screen.getByRole("button", { name: /Blue/ })).toHaveAttribute("aria-pressed", "true");
});

it("native selection includes every logical row across a forward or backward window jump", () => {
  const view = render(<TranscriptList {...defaults} entries={history} />);
  const selection = document.getSelection()!;
  for (const [from, to] of [[96, 2], [2, 96]] as const) {
    const node = (i: number) => screen.getByText(`message-${i}.`).firstChild!;
    reveal(view.container, String(from));
    selection.setBaseAndExtent(node(from), 0, node(from), 3);
    fireEvent(document, new Event("selectionchange"));
    reveal(view.container, String(to));
    selection.setBaseAndExtent(node(from), from > to ? 3 : 0, node(to), from > to ? 0 : 3);
    fireEvent(document, new Event("selectionchange"));
    const selected = selection.toString();
    for (let i = 3; i < 96; i++) expect(selected).toContain(`message-${i}.`);
    selection.removeAllRanges();
    fireEvent(document, new Event("selectionchange"));
    expect(view.container.querySelectorAll("[data-entry-id]").length).toBeLessThan(40);
  }
});

it("keeps linked commentary readable after the navigation request and highlight expire", () => {
  vi.useFakeTimers();
  const turn = { id: "turn", status: "completed" as const };
  const grouped: AppServerThreadEntry[] = [
    { type: "message", role: "assistant", phase: "commentary", id: "first", text: "Checking", turn },
    { type: "activity", id: "tool", summary: "Bash", details: [], turn },
    { type: "message", role: "assistant", phase: "commentary", id: "dest", text: "Destination", turn },
    { type: "activity", id: "tool2", summary: "Bash", details: [], turn },
    { type: "message", role: "assistant", phase: "final", id: "final", text: "Done", turn },
  ];
  const base = <TranscriptList {...defaults} entries={grouped} />;
  const view = render(base);
  expect(screen.queryByText("Destination")).toBeNull();
  view.rerender(<TranscriptList {...defaults} entries={grouped} linkedMessageId="dest" />);
  expect(screen.getByText("Destination")).toBeVisible();
  view.rerender(base);
  act(() => vi.advanceTimersByTime(2500));
  expect(view.container.querySelector("[data-linked-message=true]")).toBeNull();
  expect(screen.getByText("Destination")).toBeVisible();
});

it("reindexes an offscreen question on answer and dismissal without a viewport change", async () => {
  const card = (props: Partial<Parameters<typeof TranscriptList>[0]>) =>
    <TranscriptList {...defaults} entries={entries} {...props} />;
  const view = render(card({}));
  let result: TranscriptSearchResults | undefined;
  function search(query: string) {
    result = undefined;
    act(() => transcriptWindowIn(view.container)!.search({ query, report: next => { result = next; } }));
  }
  search("Blue");
  await waitFor(() => expect(result?.length).toBe(1));
  view.rerender(card({ sentAsyncQuestionAnswers: new Map([[codexAsyncQuestionItemId("question", 0), "Indigo"]]) }));
  await waitFor(() => expect(result?.length).toBe(0));
  search("Indigo");
  await waitFor(() => expect(result?.length).toBe(1));
  view.rerender(card({ dismissedAsyncQuestionMessageIds: new Set(["question"]) }));
  search("Dismissed");
  await waitFor(() => expect(result?.length).toBe(1));
  expect(view.container.querySelector('[data-entry-id="question"]')).toBeNull();
});

it.each(["activity", "reasoning", "nested diff"] as const)(
  "indexes the resolved %s disclosure in the detached search batch", async kind => {
    const ref = { backend: "codex" as const, threadId: "thread", turnId: "turn", entryId: "deferred", revision: "r" };
    const entry: AppServerThreadEntry = kind === "reasoning"
      ? { type: "reasoning", id: "deferred", summary: [], content: [], preview: "Preview", bodyDeferred: true, bodyRef: ref }
      : { type: "activity", id: "deferred", summary: kind === "nested diff" ? "Edited output" : "Ran build", details: [], detailsRef: ref };
    let resolve!: (response: AppServerReadThreadResponse) => void;
    let resolveDiff!: (response: { diff: string }) => void;
    const readThread = vi.fn(() => new Promise<AppServerReadThreadResponse>(done => { resolve = done; }));
    const getThreadFileDiff = vi.fn(() => new Promise<{ diff: string }>(done => { resolveDiff = done; }));
    vi.stubGlobal("pwragent", { getThreadFileDiff });
    const searchableHistory: AppServerThreadEntry[] = history.map((row, i) => i === 30 || i === 98
      ? { type: "message", role: "user", id: row.id, text: "resultword" } : row);
    const view = render(<TranscriptList {...defaults} entries={[entry, ...searchableHistory]}
      expandedActivityIds={["deferred"]} desktopApi={{ readThread }} />);
    let result: TranscriptSearchResults | undefined;
    act(() => transcriptWindowIn(view.container)!.search({ query: "resultword", report: next => { result = next; } }));
    await waitFor(() => expect(readThread).toHaveBeenCalledTimes(1));
    // Both the visible match and one in a later detached batch are usable
    // while the first row is still waiting on its owner's read.
    await waitFor(() => expect(result?.length).toBe(2));
    const visibleHit = result!.at(1);
    const detail: AppServerThreadActivityDetail = kind === "nested diff" ? {
      id: "file", kind: "write", label: "Edited output", path: "output.txt",
      fileDiff: {
        kind: "update", diff: "", additions: 1, removals: 0,
        diffRef: { source: "thread", key: "patch", threadId: "thread", entryId: "deferred", detailId: "file" },
      },
    } : {
      id: "cmd", kind: "command", label: "Ran build",
      command: { displayCommand: "build", output: "resultword", exitCode: 0 },
    };
    const full: AppServerThreadEntry = entry.type === "reasoning"
      ? { ...entry, bodyRef: undefined, bodyDeferred: undefined, content: ["resultword"] }
      : { ...entry, detailsRef: undefined, details: [detail] };
    await act(async () => resolve({
      backend: "codex", threadId: "thread", fetchedAt: 100,
      replay: { entries: [full], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
    if (kind === "nested diff") {
      await waitFor(() => expect(getThreadFileDiff).toHaveBeenCalledTimes(1));
      await act(async () => resolveDiff({ diff: "@@ -0,0 +1,1 @@\n+resultword" }));
    }
    await waitFor(() => expect(result?.length).toBe(3));
    expect(result!.at(2)).toEqual(visibleHit);
    expect(view.container.querySelector('[data-entry-id="deferred"]')).toBeNull();
  },
);

it("keeps Find ordinals current across a committed append and an offscreen middle replacement", async () => {
  const match: AppServerThreadEntry = { type: "message", role: "user", text: "findword", id: "match" };
  const base = [...history];
  base[3] = match;
  const view = render(<TranscriptList {...defaults} entries={base} />);
  let results: TranscriptSearchResults | undefined;
  act(() => transcriptWindowIn(view.container)!.search({ query: "findword", report: next => { results = next; } }));
  await waitFor(() => expect(results?.length).toBe(1));
  const original = results!.at(0);
  const appended = recordTranscriptAppend(base, [...base, { ...match, id: "match-2" }]);
  view.rerender(<TranscriptList {...defaults} entries={appended} />);
  await waitFor(() => expect(results?.length).toBe(2));
  expect(results!.at(0)).toEqual(original);
  const last = results!.at(1);
  const replaced = appended.slice();
  replaced[3] = { ...match, text: "Revised" };
  view.rerender(<TranscriptList {...defaults} entries={[...replaced, history[0]!]} />);
  await waitFor(() => expect(results?.length).toBe(1));
  expect(results!.at(0)).toEqual(last);
});

it("keeps an open table viewer mounted across window eviction, then releases its row", () => {
  const table: AppServerThreadEntry = { type: "message", role: "assistant", id: "table", text: "| Title | Value |\n| --- | --- |\n| One | Two |" };
  const view = render(<TranscriptList {...defaults} entries={[table, ...history]} />);
  reveal(view.container, "table");
  fireEvent.click(screen.getByRole("button", { name: "Open table viewer" }));
  const dialog = screen.getByRole("dialog");
  reveal(view.container, "99");
  expect(dialog).toBeInTheDocument();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(dialog).not.toBeInTheDocument();
  reveal(view.container, "99");
  expect(view.container.querySelector('[data-entry-id="table"]')).toBeNull();
});

it("keeps each native Markdown disclosure choice when its virtual row returns", async () => {
  const markdown: AppServerThreadEntry = { type: "message", role: "assistant", id: "details",
    text: "<details><summary>First</summary>Body</details>\n\n<details open><summary>Second</summary>Body</details>" };
  const view = render(<TranscriptList {...defaults} entries={[markdown, ...history]} />);
  const controls = () => [...view.container.querySelectorAll<HTMLDetailsElement>("details.thread-markdown__details")];
  reveal(view.container, "details");
  expect(controls().map(node => node.open)).toEqual([false, true]);
  for (const node of controls()) {
    node.open = !node.open;
    fireEvent(node, new Event("toggle"));
  }
  reveal(view.container, "99");
  expect(controls()).toHaveLength(0);
  reveal(view.container, "details");
  expect(controls().map(node => node.open)).toEqual([true, false]);
});

it("drops offscreen work text when a late answer folds the interrupted turn's last group", async () => {
  const turn = { id: "interrupted", status: "interrupted" as const, startedAt: 1, completedAt: 1000 };
  const work: AppServerThreadEntry = { type: "activity", id: "tool", turn, summary: "Rarework", details: [{ id: "x", kind: "read", label: "Rarework" }] };
  const base = [work, ...history];
  const view = render(<TranscriptList {...defaults} entries={base} />);
  let result: TranscriptSearchResults | undefined;
  act(() => transcriptWindowIn(view.container)!.search({ query: "Rarework", report: next => { result = next; } }));
  await waitFor(() => expect(result?.length).toBeGreaterThan(0));
  const answer: AppServerThreadEntry = { type: "message", role: "assistant", phase: "final", id: "answer", text: "Done", turn };
  view.rerender(<TranscriptList {...defaults} entries={recordTranscriptAppend(base, [...base, answer])} />);
  await waitFor(() => expect(result?.length).toBe(0));
});
