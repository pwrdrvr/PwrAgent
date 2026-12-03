import { cleanup, render } from "@testing-library/react";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, expect, it, vi } from "vitest";
import {
  appendTranscriptHistoryPage, combineTranscriptEntries, createTranscriptHistoryIndex, type LoadedTranscriptHistory,
} from "../../../lib/segmented-transcript";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { anchorTurnUsageEntries } from "@pwragent/shared/thread-usage-display";
import { TranscriptHeightIndex } from "../transcript-height-index";
import { transcriptWindowIn } from "../transcript-window-navigation";
import { TranscriptList } from "../TranscriptList";
import { buildTranscriptRenderItems } from "../transcript-render-items";
import { useTranscriptWindow } from "../useTranscriptWindow";

vi.mock("../transcript-render-items", async (original) => {
  const actual = await original<typeof import("../transcript-render-items")>();
  return { ...actual, buildTranscriptRenderItems: vi.fn(actual.buildTranscriptRenderItems) };
});

vi.mock("@pwragent/shared/thread-usage-display", async (original) => {
  const actual = await original<typeof import("@pwragent/shared/thread-usage-display")>();
  return { ...actual, anchorTurnUsageEntries: vi.fn(actual.anchorTurnUsageEntries) };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const onLoadOlder = async () => undefined;

function Replay({ entries }: { entries: AppServerThreadEntry[] }) {
  const window = useTranscriptWindow({ entries, threadKey: "thread", limit: 2000, onLoadOlder });
  return <TranscriptList entries={window.visibleEntries} loading={false} loadingMore={false} onLoadOlder={onLoadOlder} />;
}

it.each([1, 2])("projects only appended rows when a render observes %i owner pages at once", pagesPerRender => {
  const size = 50;
  const index = createTranscriptHistoryIndex();
  let history: LoadedTranscriptHistory | undefined;
  let next = 0;
  let oldRowReads = 0;
  function append(count: number) {
    const entries = Array.from({ length: count }, (): AppServerThreadEntry => {
      const position = ++next;
      return {
        type: "message", role: "user", text: "Prompt",
        get id() {
          if (position > 1 && position < size / 4) oldRowReads++;
          return String(position);
        },
      };
    });
    history = appendTranscriptHistoryPage({
      history, index, tailEntries: [],
      page: { backend: "codex", threadId: "thread", fetchedAt: next, replay: { entries, messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } } },
    });
    return combineTranscriptEntries(history, index, []);
  }
  const view = render(<Replay entries={append(size)} />);
  const build = vi.mocked(buildTranscriptRenderItems);
  const grow = vi.spyOn(TranscriptHeightIndex.prototype, "append");
  const firstRow = transcriptWindowIn(view.container)!.rows[0];
  build.mockClear();
  oldRowReads = 0;
  for (let step = 0; step < size; step += pagesPerRender) {
    for (let i = 1; i < pagesPerRender; i++) append(1);
    view.rerender(<Replay entries={append(1)} />);
  }
  const projected = build.mock.calls.reduce((sum, [input]) => sum + input.entries.length, 0);
  expect(projected).toBeLessThanOrEqual(size);
  expect(oldRowReads).toBe(0);
  expect(grow).toHaveBeenCalledTimes(size);
  expect(transcriptWindowIn(view.container)!.rows[0]).toBe(firstRow);
});

it("anchors a usage-bearing replay once with its overlay and restores replay order when the overlay leaves", () => {
  const turn = { id: "one" };
  const total: AppServerThreadEntry = { type: "activity", id: "usage", summary: "Turn usage:", details: [], turn };
  const entries: AppServerThreadEntry[] = [total, { type: "message", role: "user", text: "Prompt", id: "prompt", turn }];
  const overlay: AppServerThreadEntry = { type: "activity", id: "overlay", summary: "Pending", details: [], turn };
  const base = { entries, loading: false, loadingMore: false, onLoadOlder };
  const view = render(<TranscriptList {...base} pendingActivityEntry={overlay} />);
  const calls = vi.mocked(anchorTurnUsageEntries).mock.calls;
  expect(calls.map(([input]) => input.length)).toEqual([3]);
  const appended = recordTranscriptAppend(entries, [...entries,
    { type: "message" as const, role: "assistant" as const, text: "Result", id: "answer", turn },
  ]);
  view.rerender(<TranscriptList {...base} entries={appended} pendingActivityEntry={overlay} />);
  expect(calls.map(([input]) => input.length)).toEqual([3, 4]);
  view.rerender(<TranscriptList {...base} entries={appended} />);
  expect([...view.container.querySelectorAll("[data-entry-id]")].map(node => node.getAttribute("data-entry-id"))).toEqual(["prompt", "answer", "usage"]);
});

it("projects new commentary after an answer without revisiting earlier exchanges", () => {
  const exchanges = (start: number, count: number) => Array.from({ length: count }, (_, i): AppServerThreadEntry[] => [
    { type: "message", role: "assistant", phase: "commentary", id: `work-${start + i}`, text: "Checking" },
    { type: "message", role: "assistant", phase: "final", id: `answer-${start + i}`, text: "Done" },
  ]).flat();
  const size = 24;
  let entries = exchanges(0, size);
  const view = render(<Replay entries={entries} />);
  const build = vi.mocked(buildTranscriptRenderItems);
  build.mockClear();
  for (let i = size; i < 2 * size; i++) {
    entries = recordTranscriptAppend(entries, entries.concat(exchanges(i, 1)));
    view.rerender(<Replay entries={entries} />);
  }
  expect(build.mock.calls.reduce((sum, [input]) => sum + input.entries.length, 0)).toBeLessThanOrEqual(2 * size);
  expect(transcriptWindowIn(view.container)!.rows).toHaveLength(4 * size);
});
