// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, memo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../renderer/src/lib/desktop-api";
import type { FactoryRow } from "../../renderer/src/features/factory/factory-board";
import {
  expectProcessFanoutBudget,
  expectSubquadraticScaling,
} from "./fixtures/process-fanout-budget";

const counter = vi.hoisted(() => ({
  prChipRenders: 0,
  factoryPrChipRenders: 0,
}));
vi.mock("../../renderer/src/features/pr-status/PrChip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../renderer/src/features/pr-status/PrChip")>();
  const Counted = memo(function CountedPrChip(props: Parameters<typeof actual.PrChip>[0]) {
    counter.prChipRenders += 1;
    return createElement(actual.PrChip, props);
  });
  return { ...actual, PrChip: Counted };
});
vi.mock("../../renderer/src/features/factory/FactoryPrChip", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../renderer/src/features/factory/FactoryPrChip")>();
  function CountedFactoryPrChip(props: Parameters<typeof actual.FactoryPrChip>[0]) {
    counter.factoryPrChipRenders += 1;
    // Call inline so this fiber owns FactoryPrChip's useSyncExternalStore hook
    // and counts store-triggered re-renders even when memo(PrChip) bails out.
    return actual.FactoryPrChip(props);
  }
  return { ...actual, FactoryPrChip: CountedFactoryPrChip };
});

const { FactoryTimelineView } = await import("../../renderer/src/features/factory/FactoryTimelineView");
const { FactoryPrChip, FactoryPrStatusStoreContext } = await import("../../renderer/src/features/factory/FactoryPrChip");
const { FactoryPrStatusStore } = await import("../../renderer/src/features/factory/factory-pr-status-store");
const { factoryPrSummaries } = await import("../../renderer/src/features/factory/factory-pr-summary");

function buildFactoryRows(count: number): FactoryRow[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `k${index}`,
    title: `PR ${index}`,
    context: `#${index + 1} · Pull request`,
    lane: "Waiting",
    reason: "Observed",
    pr: {
      number: index + 1,
      title: `PR ${index}`,
      url: `https://github.com/acme/aster/pull/${index + 1}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      activity: { checks: index % 2 ? "passed" : "failed", updatedAt: 1_790_000_000_000 },
    },
  }));
}

describe("Factory PR-chip render and polling fanout budgets (10x / 100x)", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps Factory PR-chip re-renders O(1) on live status flips and 0 on selection, cloned refreshes, unrelated pushes, and transcript PR polling across 10x and 100x", async () => {
    const runTopology = async (size: number) => {
      vi.useFakeTimers();
      const setTranscriptPullRequests = vi.fn(async () => ({ statuses: [] }));
      const onTranscriptPullRequestStatuses = vi.fn(() => () => {});
      const win = window as Window & { pwragent?: DesktopApi };
      const previousApi = win.pwragent;
      win.pwragent = {
        setTranscriptPullRequests,
        onTranscriptPullRequestStatuses,
      } as unknown as DesktopApi;

      try {
        const initialRows = buildFactoryRows(size);
        const store = new FactoryPrStatusStore();
        let storeNotifications = 0;
        const originalSubscribe = store.subscribe.bind(store);
        vi.spyOn(store, "subscribe").mockImplementation((key, listener) =>
          originalSubscribe(key, () => {
            storeNotifications += 1;
            listener();
          }),
        );
        store.updateBoard(factoryPrSummaries(initialRows), 1_790_000_000_000);

        const renderTimeline = (list: FactoryRow[], selectedKey?: string) =>
          createElement(
            FactoryPrStatusStoreContext.Provider,
            { value: store },
            createElement(FactoryTimelineView, {
              rows: list,
              observedAt: 1_790_000_000_000,
              selectedKey,
              onSelect: () => {},
              onOpenThread: () => {},
            }),
          );

        counter.prChipRenders = 0;
        counter.factoryPrChipRenders = 0;
        const { rerender } = render(renderTimeline(initialRows));
        const initialChipRenders = counter.prChipRenders;

        // 1. 4 selection changes must cause 0 chip re-renders.
        counter.prChipRenders = 0;
        for (let index = 0; index < 4; index += 1) {
          act(() => rerender(renderTimeline(initialRows, initialRows[index]!.key)));
        }
        const selectionChangeRenders = counter.prChipRenders;

        // 2. Cloned inventory refresh (fresh row + summary objects, identical data) -> 0 renders.
        counter.prChipRenders = 0;
        const clonedRows = buildFactoryRows(size);
        act(() => {
          store.updateBoard(factoryPrSummaries(clonedRows), 1_790_000_001_000);
          rerender(renderTimeline(clonedRows, clonedRows[3]!.key));
        });
        const clonedInventoryRefreshRenders = counter.prChipRenders;

        // 3. Unrelated PR live push -> 0 PrChip renders, 0 FactoryPrChip subscriber
        // renders, and 0 store listener notifications.
        counter.prChipRenders = 0;
        counter.factoryPrChipRenders = 0;
        storeNotifications = 0;
        const unrelated: PrSummary = {
          provider: "github.com",
          org: "other",
          repo: "repo",
          number: 9999,
          url: "https://github.com/other/repo/pull/9999",
          state: "passing",
          checkState: "passing",
          lifecycleState: "open",
        };
        act(() => store.observeLiveStatuses([unrelated], 1_790_000_002_000));
        const unrelatedLiveStatusRenders = counter.prChipRenders;
        const unrelatedLiveStatusSubscriberRenders = counter.factoryPrChipRenders;
        const unrelatedLiveStatusNotifications = storeNotifications;

        // 4. Single tracked PR live status flip -> strictly 1 PrChip render,
        // 1 FactoryPrChip subscriber render, and 1 store notification (O(1),
        // even if memo(PrChip) would otherwise mask O(N) subscriber fanout).
        counter.prChipRenders = 0;
        counter.factoryPrChipRenders = 0;
        storeNotifications = 0;
        const updatedPr1: PrSummary = {
          provider: "github.com",
          org: "acme",
          repo: "aster",
          number: 1,
          url: "https://github.com/acme/aster/pull/1",
          title: "PR 0",
          state: "passing",
          checkState: "passing",
          lifecycleState: "open",
          reviewState: "ready_for_review",
        };
        act(() => store.observeLiveStatuses([updatedPr1], 1_790_000_003_000));
        const singlePrLiveStatusRenders = counter.prChipRenders;
        const singlePrLiveStatusSubscriberRenders = counter.factoryPrChipRenders;
        const singlePrLiveStatusNotifications = storeNotifications;

        // 5. URL-only board PR chips (no `summary` prop) must resolve via
        // FactoryPrStatusStore and never fall back to FactoryOffboardPrChip ->
        // setTranscriptPullRequests polling.
        cleanup();
        setTranscriptPullRequests.mockClear();
        const urlOnlyBoard = render(
          createElement(
            FactoryPrStatusStoreContext.Provider,
            { value: store },
            createElement(
              "div",
              null,
              ...clonedRows.map((row) =>
                createElement(FactoryPrChip, {
                  key: row.key,
                  url: row.pr!.url,
                  number: row.pr!.number,
                }),
              ),
            ),
          ),
        );
        expect(urlOnlyBoard.container.querySelectorAll("[data-factory-pr-chip]")).toHaveLength(size);
        await act(async () => {
          vi.advanceTimersByTime(500);
        });
        const transcriptPrPollCalls = setTranscriptPullRequests.mock.calls.length;

        return {
          clonedInventoryRefreshRenders,
          initialChipRenders,
          selectionChangeRenders,
          singlePrLiveStatusNotifications,
          singlePrLiveStatusRenders,
          singlePrLiveStatusSubscriberRenders,
          transcriptPrPollCalls,
          unrelatedLiveStatusNotifications,
          unrelatedLiveStatusRenders,
          unrelatedLiveStatusSubscriberRenders,
        };
      } finally {
        cleanup();
        win.pwragent = previousApi;
        vi.useRealTimers();
      }
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "factory-pr-chip-renders-10x",
      note: "10 Factory PR chips: initial mount, 4 selections, cloned board refresh, unrelated/single-PR live push (PrChip + FactoryPrChip + store notifications), and URL-only board PR poll IPC count",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "factory-pr-chip-renders-100x",
      note: "100 Factory PR chips: initial mount, 4 selections, cloned board refresh, unrelated/single-PR live push (PrChip + FactoryPrChip + store notifications), and URL-only board PR poll IPC count",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "Factory initial PR-chip renders",
      smallN: 10,
      largeN: 100,
      smallCount: small.initialChipRenders,
      largeCount: large.initialChipRenders,
      maxRatio: 10,
    });
    expectSubquadraticScaling({
      name: "Factory selection-change chip renders",
      smallN: 10,
      largeN: 100,
      smallCount: small.selectionChangeRenders,
      largeCount: large.selectionChangeRenders,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory cloned-refresh chip renders",
      smallN: 10,
      largeN: 100,
      smallCount: small.clonedInventoryRefreshRenders,
      largeCount: large.clonedInventoryRefreshRenders,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory single-PR live status flip chip renders",
      smallN: 10,
      largeN: 100,
      smallCount: small.singlePrLiveStatusRenders,
      largeCount: large.singlePrLiveStatusRenders,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory single-PR live status flip subscriber renders",
      smallN: 10,
      largeN: 100,
      smallCount: small.singlePrLiveStatusSubscriberRenders,
      largeCount: large.singlePrLiveStatusSubscriberRenders,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory single-PR live status flip store notifications",
      smallN: 10,
      largeN: 100,
      smallCount: small.singlePrLiveStatusNotifications,
      largeCount: large.singlePrLiveStatusNotifications,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory unrelated live status subscriber renders",
      smallN: 10,
      largeN: 100,
      smallCount: small.unrelatedLiveStatusSubscriberRenders,
      largeCount: large.unrelatedLiveStatusSubscriberRenders,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory unrelated live status store notifications",
      smallN: 10,
      largeN: 100,
      smallCount: small.unrelatedLiveStatusNotifications,
      largeCount: large.unrelatedLiveStatusNotifications,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "Factory URL-only board PR transcript poll calls",
      smallN: 10,
      largeN: 100,
      smallCount: small.transcriptPrPollCalls,
      largeCount: large.transcriptPrPollCalls,
      maxRatio: 1,
    });
  });
});
