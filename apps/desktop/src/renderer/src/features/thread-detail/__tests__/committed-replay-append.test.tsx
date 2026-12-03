import { cleanup, render } from "@testing-library/react";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { afterEach, expect, it, vi } from "vitest";
import {
  appendTranscriptHistoryPage, combineTranscriptEntries, createTranscriptHistoryIndex, type LoadedTranscriptHistory,
} from "../../../lib/segmented-transcript";
import { TranscriptHeightIndex } from "../transcript-height-index";
import { transcriptWindowIn } from "../transcript-window-navigation";
import { TranscriptList } from "../TranscriptList";
import { buildTranscriptRenderItems } from "../transcript-render-items";
import { useTranscriptWindow } from "../useTranscriptWindow";

vi.mock("../transcript-render-items", async (original) => {
  const actual = await original<typeof import("../transcript-render-items")>();
  return { ...actual, buildTranscriptRenderItems: vi.fn(actual.buildTranscriptRenderItems) };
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

it("extends the projected rows and measured height index within a one-entry-per-commit budget", () => {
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
  for (let step = 0; step < size; step++) view.rerender(<Replay entries={append(1)} />);
  const projected = build.mock.calls.reduce((sum, [input]) => sum + input.entries.length, 0);
  expect(projected).toBeLessThanOrEqual(size);
  expect(oldRowReads).toBe(0);
  expect(grow).toHaveBeenCalledTimes(size);
  expect(transcriptWindowIn(view.container)!.rows[0]).toBe(firstRow);
});
