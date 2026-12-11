// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  createTranscriptHistoryIndex,
} from "../../../lib/segmented-transcript";
import { recordTranscriptPrefix } from "../../../lib/transcript-append";
import { formatActivityText } from "../activity-path-display";
import { TranscriptList } from "../TranscriptList";
import { useTranscriptWindow } from "../useTranscriptWindow";

vi.mock("../activity-path-display", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../activity-path-display")>();
  return { ...actual, formatActivityText: vi.fn(actual.formatActivityText) };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const noopLoadOlder = async () => undefined;

describe("TranscriptList live thinking surface regressions and scaling", () => {
  it("resets scrolled-up tail hold when a second consecutive reasoning entry replaces the first in the pending bar", () => {
    const scrollTops = new WeakMap<Element, number>();
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(80);

    const turn = { id: "turn-consec", status: "in_progress" as const, startedAt: 1_000 };
    const firstReasoning: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-first",
      status: "in_progress",
      summary: ["First thought paragraph about keel design."],
      content: [],
      turn,
    };
    const { rerender } = render(
      <TranscriptList
        activeTurnId="turn-consec"
        entries={[firstReasoning]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-consec"
        onLoadOlder={noopLoadOlder}
      />,
    );

    const liveBox = screen.getByRole("region", { name: "Latest thinking" });
    expect(liveBox).toHaveTextContent("First thought paragraph about keel design.");
    // Reader scrolls up inside rs-first's live box, latching shownTailRef.
    liveBox.scrollTop = 0;
    fireEvent.scroll(liveBox);

    // rs-first settles and rs-second immediately becomes the new live tail reasoning.
    const secondReasoning: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-second",
      status: "in_progress",
      summary: ["Second thought paragraph about rudder geometry."],
      content: [],
      turn,
    };
    rerender(
      <TranscriptList
        activeTurnId="turn-consec"
        entries={[
          { ...firstReasoning, status: "completed", durationMs: 2_000 },
          secondReasoning,
        ]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-consec"
        onLoadOlder={noopLoadOlder}
      />,
    );

    const nextLiveBox = screen.getByRole("region", { name: "Latest thinking" });
    expect(nextLiveBox).toHaveTextContent("Second thought paragraph about rudder geometry.");
    expect(nextLiveBox).not.toHaveTextContent("First thought paragraph about keel design.");
    expect(nextLiveBox.scrollTop).toBe(600);
  });

  it("does not hijack a settled turn's stale in_progress reasoning when the next turn starts without activeTurnId", () => {
    const settledTurn = { id: "turn-1", status: "completed" as const, startedAt: 1_000, completedAt: 5_000 };
    const staleReasoning: AppServerThreadEntry = {
      type: "reasoning",
      id: "rs-settled-turn",
      status: "in_progress",
      summary: ["Completed turn thought."],
      content: [],
      turn: settledTurn,
    };

    render(
      <TranscriptList
        entries={[staleReasoning]}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        threadId="thread-settled"
        onLoadOlder={noopLoadOlder}
      />,
    );

    // The bottom pending bar stays plain Thinking without claiming turn-1's reasoning.
    expect(screen.getByRole("status").querySelector("button")).toBeNull();
    expect(screen.getByRole("button", { name: /Thinking…/i })).toBeInTheDocument();
  });

  it("performs zero historical entry reads and zero unchanged activity re-renders across streaming reasoning deltas", () => {
    const measureDomDeltas = (historyCount: number, deltaCount: number) => {
      let historicalReads = 0;
      const history: AppServerThreadEntry[] = Array.from({ length: historyCount }, (_, index) => {
        const turn = { id: `hist-${Math.floor(index / 2)}`, status: "completed" as const, startedAt: index * 10, completedAt: index * 10 + 5 };
        const raw: AppServerThreadEntry =
          index % 2 === 0
            ? {
                type: "activity",
                id: `act-${index}`,
                summary: `Read file-${index}.ts`,
                details: [{ id: `d-${index}`, kind: "read", label: `Read file-${index}.ts` }],
                turn,
              }
            : {
                type: "message",
                id: `msg-${index}`,
                role: "assistant",
                phase: "final",
                text: `Done ${index}`,
                turn,
              };
        return new Proxy(raw, {
          get(target, prop, receiver) {
            if (prop === "type" || prop === "id" || prop === "turn") {
              historicalReads += 1;
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      });

      const activeTurn = { id: "turn-live", status: "in_progress" as const, startedAt: 10_000 };
      const baseEntries: AppServerThreadEntry[] = [
        ...history,
        {
          type: "reasoning",
          id: "rs-live-scale",
          status: "in_progress",
          summary: ["Chunk 0"],
          content: [],
          turn: activeTurn,
        },
      ];

      const { rerender, unmount } = render(
        <TranscriptList
          activeTurnId="turn-live"
          directoryPaths={["/fixture"]}
          entries={baseEntries}
          loading={false}
          loadingMore={false}
          pendingStatusText="Thinking"
          prependAnchorId="act-0"
          threadId={`thread-scale-dom-${historyCount}`}
          onLoadOlder={noopLoadOlder}
        />,
      );

      historicalReads = 0;
      vi.mocked(formatActivityText).mockClear();

      for (let step = 1; step <= deltaCount; step += 1) {
        const nextEntries = baseEntries.slice();
        nextEntries[nextEntries.length - 1] = {
          type: "reasoning",
          id: "rs-live-scale",
          status: "in_progress",
          summary: [`Chunk 0${` delta-${step}`.repeat(2)}`],
          content: [],
          turn: activeTurn,
        };
        const recorded = recordTranscriptPrefix(baseEntries, nextEntries, baseEntries.length - 1);
        rerender(
          <TranscriptList
            activeTurnId="turn-live"
            directoryPaths={["/fixture"]}
            entries={recorded}
            loading={false}
            loadingMore={false}
            pendingStatusText="Thinking"
            prependAnchorId="act-0"
            threadId={`thread-scale-dom-${historyCount}`}
            onLoadOlder={noopLoadOlder}
          />,
        );
      }

      const activityCalls = vi.mocked(formatActivityText).mock.calls.length;
      expect(screen.getByRole("region", { name: "Latest thinking" })).toHaveTextContent(`delta-${deltaCount}`);
      unmount();
      return { historicalReads, activityCalls };
    };

    expect(measureDomDeltas(40, 10)).toEqual({ historicalReads: 0, activityCalls: 0 });
    expect(measureDomDeltas(200, 20)).toEqual({ historicalReads: 0, activityCalls: 0 });
  });

  it("keeps zero historical reads when turn usage anchoring reordered an earlier turn before live reasoning deltas", () => {
    let historicalReads = 0;
    const history: AppServerThreadEntry[] = Array.from({ length: 40 }, (_, index) => {
      const turn = { id: `hist-${Math.floor(index / 2)}`, status: "completed" as const, startedAt: index * 10, completedAt: index * 10 + 5 };
      const raw: AppServerThreadEntry =
        index % 2 === 0
          ? {
              type: "message",
              id: `u-${index}`,
              role: "user",
              text: `Prompt ${index}`,
              turn,
            }
          : {
              type: "message",
              id: `a-${index}`,
              role: "assistant",
              phase: "final",
              text: `Reply ${index}`,
              turn,
            };
      return new Proxy(raw, {
        get(target, prop, receiver) {
          if (prop === "type" || prop === "id" || prop === "turn") {
            historicalReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    // Place a turn-usage entry mid-turn so anchorTurnUsageEntries produces a
    // distinct anchored array before the active turn starts streaming reasoning.
    const outOfOrderTurn = { id: "turn-reordered", status: "completed" as const, startedAt: 5_000, completedAt: 6_000 };
    const reorderedPrefix: AppServerThreadEntry[] = [
      {
        type: "activity",
        id: "turn-usage:turn-reordered",
        summary: "Turn usage: 100 in · 20 out",
        details: [{ id: "usage-d", kind: "read", label: "Turn usage" }],
        turn: outOfOrderTurn,
      },
      {
        type: "message",
        id: "after-usage",
        role: "assistant",
        phase: "final",
        text: "Final answer after usage",
        turn: outOfOrderTurn,
      },
    ];
    const activeTurn = { id: "turn-live", status: "in_progress" as const, startedAt: 10_000 };
    const baseEntries: AppServerThreadEntry[] = [
      ...history,
      ...reorderedPrefix,
      {
        type: "reasoning",
        id: "rs-live-anchored",
        status: "in_progress",
        summary: ["Initial"],
        content: [],
        turn: activeTurn,
      },
    ];

    const { rerender } = render(
      <TranscriptList
        activeTurnId="turn-live"
        entries={baseEntries}
        loading={false}
        loadingMore={false}
        pendingStatusText="Thinking"
        prependAnchorId="u-0"
        threadId="thread-scale-anchored"
        onLoadOlder={noopLoadOlder}
      />,
    );

    historicalReads = 0;
    for (let step = 1; step <= 15; step += 1) {
      const nextEntries = baseEntries.slice();
      nextEntries[nextEntries.length - 1] = {
        type: "reasoning",
        id: "rs-live-anchored",
        status: "in_progress",
        summary: [`Initial${` step-${step}`.repeat(2)}`],
        content: [],
        turn: activeTurn,
      };
      const recorded = recordTranscriptPrefix(baseEntries, nextEntries, baseEntries.length - 1);
      rerender(
        <TranscriptList
          activeTurnId="turn-live"
          entries={recorded}
          loading={false}
          loadingMore={false}
          pendingStatusText="Thinking"
          prependAnchorId="u-0"
          threadId="thread-scale-anchored"
          onLoadOlder={noopLoadOlder}
        />,
      );
    }

    expect(historicalReads).toBe(0);
    expect(screen.getByRole("region", { name: "Latest thinking" })).toHaveTextContent("step-15");
  });

  it("keeps zero historical reads and zero unchanged activity re-renders through useTranscriptWindow -> TranscriptList", () => {
    function WindowedTranscript(props: {
      entries: readonly AppServerThreadEntry[];
      limit: number;
      threadId: string;
    }) {
      const window = useTranscriptWindow({
        entries: props.entries,
        limit: props.limit,
        onLoadOlder: noopLoadOlder,
        threadKey: props.threadId,
      });
      return (
        <TranscriptList
          activeTurnId="turn-live"
          directoryPaths={["/fixture"]}
          entries={window.visibleEntries}
          loading={false}
          loadingMore={false}
          pendingStatusText="Thinking"
          prependAnchorId={window.contiguousStartEntry?.id}
          threadId={props.threadId}
          onLoadOlder={noopLoadOlder}
        />
      );
    }

    const measureWindowedDeltas = (historyCount: number, limit: number, deltaCount: number) => {
      let nonAnchorHistoricalReads = 0;
      let totalHistoricalReads = 0;
      const anchorIndex = Math.max(0, historyCount + 2 - limit);
      const historyIndex = createTranscriptHistoryIndex();
      const pageEntries: AppServerThreadEntry[] = Array.from({ length: historyCount }, (_, index) => {
        const turn = {
          id: `hist-${Math.floor(index / 2)}`,
          status: "completed" as const,
          startedAt: index * 10,
          completedAt: index * 10 + 5,
        };
        const raw: AppServerThreadEntry =
          index % 2 === 0
            ? {
                type: "activity",
                id: `w-act-${index}`,
                summary: `Read file-${index}.ts`,
                details: [{ id: `wd-${index}`, kind: "read", label: `Read file-${index}.ts` }],
                turn,
              }
            : {
                type: "message",
                id: `w-msg-${index}`,
                role: "assistant",
                phase: "final",
                text: `Answer ${index}`,
                turn,
              };
        return new Proxy(raw, {
          get(target, prop, receiver) {
            if (prop === "type" || prop === "id" || prop === "turn") {
              totalHistoricalReads += 1;
              if (index !== anchorIndex) {
                nonAnchorHistoricalReads += 1;
              }
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      });
      const history = appendTranscriptHistoryPage({
        history: undefined,
        index: historyIndex,
        page: {
          backend: "codex",
          threadId: `thread-win-${historyCount}-${limit}`,
          fetchedAt: 1_000,
          replay: {
            entries: pageEntries,
            messages: [],
            pagination: { supportsPagination: true, hasPreviousPage: false },
          },
        },
        tailEntries: [],
      });

      const activeTurn = { id: "turn-live", status: "in_progress" as const, startedAt: 10_000 };
      const baseTail: AppServerThreadEntry[] = [
        { type: "message", id: "win-prompt", role: "user", text: "Go", turn: activeTurn },
        {
          type: "reasoning",
          id: "rs-win-live",
          status: "in_progress",
          summary: ["Chunk 0"],
          content: [],
          turn: activeTurn,
        },
      ];
      const initialEntries = combineTranscriptEntries(history, historyIndex, baseTail);
      const { rerender, unmount } = render(
        <WindowedTranscript
          entries={initialEntries}
          limit={limit}
          threadId={`thread-win-${historyCount}-${limit}`}
        />,
      );

      nonAnchorHistoricalReads = 0;
      totalHistoricalReads = 0;
      vi.mocked(formatActivityText).mockClear();

      for (let step = 1; step <= deltaCount; step += 1) {
        const patchedTail = baseTail.slice();
        patchedTail[1] = {
          type: "reasoning",
          id: "rs-win-live",
          status: "in_progress",
          summary: [`Chunk 0${` delta-${step}`.repeat(2)}`],
          content: [],
          turn: activeTurn,
        };
        const recordedTail = recordTranscriptPrefix(baseTail, patchedTail, 1);
        const nextEntries = combineTranscriptEntries(history, historyIndex, recordedTail);
        rerender(
          <WindowedTranscript
            entries={nextEntries}
            limit={limit}
            threadId={`thread-win-${historyCount}-${limit}`}
          />,
        );
      }

      const activityCalls = vi.mocked(formatActivityText).mock.calls.length;
      expect(screen.getByRole("region", { name: "Latest thinking" })).toHaveTextContent(`delta-${deltaCount}`);
      unmount();
      return { nonAnchorHistoricalReads, totalHistoricalReads, activityCalls };
    };

    // Window covers all entries (windowStart === 0) and partial window (windowStart > 0):
    // non-anchor historical rows see 0 reads, and total reads stay O(1) per delta (only prependAnchorId).
    const fullWindow = measureWindowedDeltas(40, 100, 10);
    expect(fullWindow).toEqual({
      nonAnchorHistoricalReads: 0,
      totalHistoricalReads: 10,
      activityCalls: 0,
    });
    const partialWindow = measureWindowedDeltas(200, 40, 20);
    expect(partialWindow).toEqual({
      nonAnchorHistoricalReads: 0,
      totalHistoricalReads: 20,
      activityCalls: 0,
    });
  });
});
