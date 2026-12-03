import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, memo } from "react";
import { afterEach, expect, it, vi } from "vitest";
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
const { FactoryPrSummariesContext } = await import("../FactoryPrChip");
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
