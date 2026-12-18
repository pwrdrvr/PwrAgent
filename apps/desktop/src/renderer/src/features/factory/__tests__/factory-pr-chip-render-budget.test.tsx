import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, memo } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { FactoryRow } from "../factory-board";

// Counts PrChip renders. The wrapper is memoized with the same shallow prop
// comparison as the real chip, so it renders exactly when the real one would.
const counter = vi.hoisted(() => ({ renders: 0 }));
vi.mock("../../pr-status/PrChip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../pr-status/PrChip")>();
  const Counted = memo(function CountedPrChip(props: Parameters<typeof actual.PrChip>[0]) {
    counter.renders += 1;
    return createElement(actual.PrChip, props);
  });
  return { ...actual, PrChip: Counted };
});

const { FactoryKanbanView } = await import("../FactoryKanbanView");
const { FactoryTimelineView } = await import("../FactoryTimelineView");
const { FactoryPrChip, FactoryPrStatusStoreContext, FactoryPrSummariesContext } = await import("../FactoryPrChip");
const { FactoryPrStatusStore } = await import("../factory-pr-status-store");
const { factoryPrSummaries } = await import("../factory-pr-summary");

afterEach(cleanup);

function rows(count: number): FactoryRow[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `k${i}`, title: `PR ${i}`, context: `#${i + 1} · Pull request`, lane: "Waiting", reason: "Observed",
    pr: {
      number: i + 1, title: `PR ${i}`, url: `https://github.com/acme/aster/pull/${i + 1}`,
      lifecycle: "open", draft: false, firstParty: true,
      activity: { checks: i % 2 ? "passed" : "failed", updatedAt: 1_790_000_000_000 },
    },
  }));
}

// Selecting a card or row changes no PR, so no chip re-renders. A summary
// rebuilt on every render broke the chip's memo: each selection re-rendered
// every chip on the board (100 renders for 25 PRs over 4 selections).
it("re-renders no PR chip when the Kanban or Timeline selection changes", () => {
  const data = rows(12);
  const value = factoryPrSummaries(data);
  const kanban = (selectedKey?: string) => createElement(FactoryPrSummariesContext.Provider, { value },
    createElement(FactoryKanbanView, { rows: data, selectedKey, onSelect: () => {} }));
  const timeline = (selectedKey?: string) => createElement(FactoryPrSummariesContext.Provider, { value },
    createElement(FactoryTimelineView, { rows: data, observedAt: 1_790_000_000_000, selectedKey, onSelect: () => {}, onOpenThread: () => {} }));
  for (const view of [kanban, timeline]) {
    const { rerender } = render(view());
    counter.renders = 0;
    for (let i = 0; i < 4; i += 1) act(() => rerender(view(data[i]!.key)));
    expect(counter.renders).toBe(0);
    cleanup();
  }
});

// Simulates readPrDetail completing for 1 PR on a board of N PRs: GitHub returns
// fresh PR objects for all N rows, while unchanged chips must stay O(1), not O(N).
it("re-renders 0 PR chips across N=10, 20, 40 when an inventory refresh clones unchanged rows", () => {
  for (const count of [10, 20, 40]) {
    const initial = rows(count);
    const refreshed = rows(count); // fresh object references, identical PR data
    const renderTimeline = (list: FactoryRow[]) => createElement(
      FactoryPrSummariesContext.Provider,
      { value: factoryPrSummaries(list) },
      createElement(FactoryTimelineView, {
        rows: list,
        observedAt: 1_790_000_000_000,
        onSelect: () => {},
        onOpenThread: () => {},
      }),
    );
    const { rerender } = render(renderTimeline(initial));
    counter.renders = 0;
    act(() => rerender(renderTimeline(refreshed)));
    expect({ count, renders: counter.renders }).toEqual({ count, renders: 0 });
    cleanup();
  }
});

// Live `pullRequest/status/updated` pushes must update ONLY the affected PR chip
// (O(1)), and unrelated PR pushes must cause 0 chip renders across N=10, 20, 40.
it("re-renders O(1) chips on live pullRequest/status/updated and 0 on unrelated pushes", () => {
  for (const count of [10, 20, 40]) {
    const data = rows(count);
    const store = new FactoryPrStatusStore();
    store.updateBoard(factoryPrSummaries(data), 1_790_000_000_000);
    render(
      createElement(
        FactoryPrStatusStoreContext.Provider,
        { value: store },
        createElement(FactoryTimelineView, {
          rows: data,
          observedAt: 1_790_000_000_000,
          onSelect: () => {},
          onOpenThread: () => {},
        }),
      ),
    );
    counter.renders = 0;

    // Unrelated PR push: 0 renders.
    const unrelated: PrSummary = {
      provider: "github.com", org: "other", repo: "repo", number: 9999,
      url: "https://github.com/other/repo/pull/9999", state: "passing", checkState: "passing", lifecycleState: "open",
    };
    act(() => store.observeLiveStatuses([unrelated], 1_790_000_001_000));
    expect({ count, phase: "unrelated", renders: counter.renders }).toEqual({ count, phase: "unrelated", renders: 0 });

    // Single tracked PR status flip: strictly 1 chip render regardless of N.
    const updatedPr1: PrSummary = {
      provider: "github.com", org: "acme", repo: "aster", number: 1,
      url: "https://github.com/acme/aster/pull/1", title: "PR 0",
      state: "passing", checkState: "passing", lifecycleState: "open", reviewState: "ready_for_review",
    };
    act(() => store.observeLiveStatuses([updatedPr1], 1_790_000_002_000));
    expect({ count, phase: "single-pr", renders: counter.renders }).toEqual({ count, phase: "single-pr", renders: 1 });
    cleanup();
  }
});

// Board PRs must never bypass Factory's store by firing setTranscriptPullRequests
// polling calls; only off-board PRs (e.g. Backlog to-dos / handoffs) subscribe.
it("issues 0 setTranscriptPullRequests calls for board PR chips", async () => {
  vi.useFakeTimers();
  try {
    const setTranscriptPullRequests = vi.fn(async () => ({ statuses: [] }));
    const onTranscriptPullRequestStatuses = vi.fn(() => () => {});
    const api = {
      setTranscriptPullRequests,
      onTranscriptPullRequestStatuses,
    } as unknown as DesktopApi;
    const win = window as Window & { pwragent?: DesktopApi };
    const previousApi = win.pwragent;
    win.pwragent = api;
    try {
      const data = rows(12);
      const store = new FactoryPrStatusStore();
      store.updateBoard(factoryPrSummaries(data), 1_790_000_000_000);
      render(
        createElement(
          FactoryPrStatusStoreContext.Provider,
          { value: store },
          createElement(
            "div",
            null,
            ...data.map((row) => createElement(FactoryPrChip, { key: row.key, url: row.pr!.url, number: row.pr!.number })),
          ),
        ),
      );
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      expect(setTranscriptPullRequests).not.toHaveBeenCalled();
    } finally {
      win.pwragent = previousApi;
    }
  } finally {
    vi.useRealTimers();
  }
});
