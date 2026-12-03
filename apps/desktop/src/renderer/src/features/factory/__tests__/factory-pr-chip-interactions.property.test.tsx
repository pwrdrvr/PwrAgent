import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import type { FactoryRow } from "../factory-board";
import { factoryPrSummaries } from "../factory-pr-summary";
import { FactoryKanbanView } from "../FactoryKanbanView";
import { FactoryPrSummariesContext } from "../FactoryPrChip";
import { FactoryTimelineView } from "../FactoryTimelineView";

/**
 * The PR chip sits inside selectable Factory rows and cards that have their
 * own pointer and click behavior. The promises:
 *
 * - Timeline: the row's hover card shows exactly while the pointer rests on
 *   the row but not on its chip; the PR card shows only after the hover delay
 *   on the chip; the two never show together. While the pointer stays inside
 *   one row (chip included), a background refresh never reorders the rows;
 *   once the pointer leaves the rows, they match a fresh render of the latest
 *   data.
 * - Kanban: a click anywhere on a card selects it once, except on the chip,
 *   which opens the PR and never selects.
 *
 * Scope: a pointer moving straight from one row to another flushes a held
 * refresh on leaving the first row (pre-existing Timeline design), which can
 * remount the row it enters. The replay sends such moves through the gap
 * between rows, so the oracle covers dwells that begin from outside the rows.
 */

const ANCHOR_MS = 1_790_000_000_000;
const KEYS = ["k0", "k1", "k2"] as const;

function makeRow(index: number, failing: boolean): FactoryRow {
  const number = 400 + index;
  return {
    key: KEYS[index]!,
    title: `Fixture PR ${number}`,
    context: `#${number} · Pull request`,
    lane: failing ? "Needs you" : "Waiting",
    reason: failing ? "Checks failed" : "Observed",
    pr: {
      number,
      title: `Fixture PR ${number}`,
      url: `https://github.com/northwind-labs/Aster/pull/${number}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
      activity: { author: "mira", updatedAt: ANCHOR_MS - 90 * 60_000, checks: failing ? "failed" : "passed", review: "approved" },
      localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable: "mergeable" },
    },
  };
}

type Part = "title" | "status" | "meta" | "chip";
type Position = { kind: "out" } | { kind: "row"; row: number; part: Part };
type Step =
  | { kind: "move"; to: Position }
  | { kind: "wait" }
  | { kind: "refresh"; row: number };

const position: fc.Arbitrary<Position> = fc.oneof(
  fc.constant({ kind: "out" as const }),
  fc.record({
    kind: fc.constant("row" as const),
    row: fc.integer({ min: 0, max: 2 }),
    part: fc.constantFrom<Part>("title", "status", "meta", "chip"),
  }),
);
const step: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("move" as const), to: position }), weight: 4 },
  { arbitrary: fc.constant({ kind: "wait" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("refresh" as const), row: fc.integer({ min: 0, max: 2 }) }), weight: 2 },
);
const scenario = fc.array(step, { minLength: 1, maxLength: 30, size: "max" });

function timeline(rows: FactoryRow[]) {
  return (
    <FactoryPrSummariesContext.Provider value={factoryPrSummaries(rows)}>
      <FactoryTimelineView rows={rows} observedAt={ANCHOR_MS} onSelect={() => {}} onOpenThread={() => {}} />
    </FactoryPrSummariesContext.Provider>
  );
}

function renderedOrder(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll<HTMLElement>(".factory-timeline__row-open")).map((button) => button.dataset.rowKey!);
}

/** The order a fresh render gives the latest rows: the oracle for "the held refresh applied". */
function freshOrder(rows: FactoryRow[]): string[] {
  const container = document.createElement("div");
  const view = render(timeline(rows), { container: document.body.appendChild(container) });
  const order = renderedOrder(container);
  view.unmount();
  container.remove();
  return order;
}

function replayTimeline(steps: Step[]) {
  vi.useFakeTimers();
  const outside = document.body.appendChild(document.createElement("div"));
  const failing = [false, false, false];
  const data = () => failing.map((value, index) => makeRow(index, value));
  const view = render(timeline(data()));
  const root = view.container;
  try {
    let pos: Position = { kind: "out" };
    let chipDwellMs = 0;
    let dwellOrder: string[] | undefined;

    const rowElement = (row: number) =>
      root.querySelector<HTMLElement>(`[data-row-key="${KEYS[row]}"]`)!.closest<HTMLElement>(".factory-timeline__row")!;
    const target = (at: Position): Element => {
      if (at.kind === "out") return outside;
      const row = rowElement(at.row);
      switch (at.part) {
        case "title": return row.querySelector(".factory-timeline__row-open")!;
        case "status": return row.querySelector(".factory-timeline__row-status")!;
        case "meta": return row.querySelector(".factory-timeline__row-meta")!;
        case "chip": return row.querySelector(".pr-chip")!;
      }
    };
    const sameRow = (a: Position, b: Position) => a.kind === "row" && b.kind === "row" && a.row === b.row;

    const check = (label: string) => {
      const rowCard = document.body.querySelector(":scope > .factory-timeline__hovercard");
      const prCard = document.body.querySelector(":scope > .pr-status-card");
      const onBody = pos.kind === "row" && pos.part !== "chip";
      const onChip = pos.kind === "row" && pos.part === "chip";
      expect({
        label,
        rowCard: Boolean(rowCard),
        prCard: Boolean(prCard),
      }).toEqual({
        label,
        rowCard: onBody,
        prCard: onChip && chipDwellMs >= TOOLTIP_HOVER_DELAY_MS,
      });
      if (dwellOrder) expect({ label, order: renderedOrder(root) }).toEqual({ label, order: dwellOrder });
      if (pos.kind === "out") expect({ label, order: renderedOrder(root) }).toEqual({ label, order: freshOrder(data()) });
    };

    const queue = [...steps];
    for (let index = 0; queue.length > 0; index += 1) {
      const current = queue.shift()!;
      // A move to another row passes through the gap between rows first.
      if (current.kind === "move" && current.to.kind === "row" && pos.kind === "row" && pos.row !== current.to.row) {
        queue.unshift({ kind: "move", to: { kind: "out" } }, current);
        index -= 1;
        continue;
      }
      const label = `${index}: ${JSON.stringify(current)}`;
      if (current.kind === "move") {
        const from: Position = pos;
        const to: Position = current.to;
        if (from.kind === to.kind && (from.kind === "out" || (sameRow(from, to) && from.kind === "row" && to.kind === "row" && from.part === to.part))) {
          continue;
        }
        // React derives enter/leave from `mouseout` and its relatedTarget, and
        // from `mouseover` only when the pointer arrives from outside its tree.
        act(() => {
          if (from.kind === "out") fireEvent.mouseOver(target(to), { relatedTarget: outside });
          else fireEvent.mouseOut(target(from), { relatedTarget: target(to) });
        });
        if (!sameRow(from, to)) dwellOrder = to.kind === "row" ? renderedOrder(root) : undefined;
        chipDwellMs = 0;
        pos = to;
      } else if (current.kind === "wait") {
        act(() => { vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS + 50); });
        chipDwellMs += TOOLTIP_HOVER_DELAY_MS + 50;
      } else {
        failing[current.row] = !failing[current.row];
        act(() => { view.rerender(timeline(data())); });
      }
      check(label);
    }
  } finally {
    view.unmount();
    outside.remove();
    cleanup();
    vi.useRealTimers();
  }
}

type CardPart = "title" | "status" | "reason" | "footer" | "padding" | "chip" | "chipLabel" | "chipEnter" | "chipSpace";
const cardPart = fc.constantFrom<CardPart>("title", "status", "reason", "footer", "padding", "chip", "chipLabel", "chipEnter", "chipSpace");

function replayKanban(parts: CardPart[]) {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const onSelect = vi.fn();
  const rows = [makeRow(0, true)];
  const view = render(
    <FactoryPrSummariesContext.Provider value={factoryPrSummaries(rows)}>
      <FactoryKanbanView rows={rows} onSelect={onSelect} />
    </FactoryPrSummariesContext.Provider>,
  );
  try {
    const card = view.container.querySelector<HTMLElement>(".factory-card")!;
    const chip = card.querySelector<HTMLElement>(".pr-chip")!;
    let selects = 0;
    let opens = 0;
    for (const [index, part] of parts.entries()) {
      switch (part) {
        case "title": fireEvent.click(card.querySelector(".factory-card-title")!); selects += 1; break;
        case "status": fireEvent.click(within(card).getByText("CI failed")); selects += 1; break;
        case "reason": fireEvent.click(within(card).getByText("Checks failed")); selects += 1; break;
        case "footer": fireEvent.click(card.querySelector(".factory-card-footer")!); selects += 1; break;
        case "padding": fireEvent.click(card); selects += 1; break;
        case "chip": fireEvent.click(chip); opens += 1; break;
        case "chipLabel": fireEvent.click(chip.querySelector(".pr-chip__label")!); opens += 1; break;
        case "chipEnter": fireEvent.keyDown(chip, { key: "Enter" }); opens += 1; break;
        case "chipSpace": fireEvent.keyDown(chip, { key: " " }); opens += 1; break;
      }
      expect({ step: `${index}: ${part}`, selects: onSelect.mock.calls.length, opens: open.mock.calls.length })
        .toEqual({ step: `${index}: ${part}`, selects, opens });
    }
  } finally {
    view.unmount();
    open.mockRestore();
    cleanup();
  }
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Timeline row hover card and PR chip", () => {
  // Pinned: enter the chip straight from outside the rows. React enters the
  // row, then the chip, so the row card must show and then give way.
  it("shows no row card when the pointer arrives on the chip from outside", () => {
    replayTimeline([{ kind: "move", to: { kind: "row", row: 0, part: "chip" } }, { kind: "wait" }]);
  });

  // Pinned: a refresh while the pointer rests on the chip stays held, and the
  // row card comes back when the pointer returns to the row body.
  it("holds a refresh while the pointer is on the chip, and brings the row card back off it", () => {
    replayTimeline([
      { kind: "move", to: { kind: "row", row: 2, part: "status" } },
      { kind: "move", to: { kind: "row", row: 2, part: "chip" } },
      { kind: "refresh", row: 2 },
      { kind: "move", to: { kind: "row", row: 2, part: "title" } },
      { kind: "move", to: { kind: "out" } },
    ]);
  });

  it("keeps the hover cards and row order consistent across generated pointer paths", () => {
    fc.assert(fc.property(scenario, (steps) => { replayTimeline(steps); }), {
      // These render with Testing Library, so CI keeps 5 runs. For a wide
      // local search, raise this temporarily (1,000 runs passed) with a longer
      // test timeout; never commit it raised.
      numRuns: 5,
    });
  });
});

describe("Kanban card PR chip", () => {
  // Pinned: the chip opens the PR without selecting; the rest of the card still selects.
  it("opens from the chip and its keys, selects from the card", () => {
    replayKanban(["chip", "chipEnter", "status", "chipLabel", "padding", "chipSpace", "title"]);
  });

  it("selects the card from any part but the chip, which only opens the PR", () => {
    fc.assert(fc.property(fc.array(cardPart, { minLength: 1, maxLength: 12 }), (parts) => { replayKanban(parts); }), {
      // These render with Testing Library, so CI keeps 5 runs. For a wide
      // local search, raise this temporarily (1,000 runs passed) with a longer
      // test timeout; never commit it raised.
      numRuns: 5,
    });
  });
});
