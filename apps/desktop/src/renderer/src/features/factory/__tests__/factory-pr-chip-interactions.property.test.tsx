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
 * - Timeline: the window shows one card, for the most recent of the pointer
 *   and keyboard focus. On a row (or lane) that is the row's card; on a PR
 *   chip it is the PR card, after the hover delay for the pointer, and never
 *   that input's row card. When one input ends, the row card falls back to
 *   the other's row. While the pointer
 *   stays on the rows, moving straight from one row or lane to another
 *   included, a background refresh never reorders them. Keyboard focus on a
 *   row holds them the same way, across moves between rows, and stays on the
 *   row it moved to (a regrouped row remounts and drops it). Once neither the
 *   pointer nor keyboard focus is on the rows, they match a fresh render of
 *   the latest data.
 * - Kanban: a click anywhere on a card selects it once, except on the chip,
 *   which opens the PR and never selects.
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

type Part = "title" | "status" | "meta" | "chip" | "lane";
type Position = { kind: "out" } | { kind: "row"; row: number; part: Part };
type Step =
  | { kind: "move"; to: Position }
  | { kind: "wait" }
  | { kind: "refresh"; row: number }
  | { kind: "focus"; row: number; on: "row" | "chip" }
  | { kind: "blur" };

const position: fc.Arbitrary<Position> = fc.oneof(
  fc.constant({ kind: "out" as const }),
  fc.record({
    kind: fc.constant("row" as const),
    row: fc.integer({ min: 0, max: 2 }),
    part: fc.constantFrom<Part>("title", "status", "meta", "chip", "lane"),
  }),
);
const step: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant("move" as const), to: position }), weight: 4 },
  { arbitrary: fc.constant({ kind: "wait" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("refresh" as const), row: fc.integer({ min: 0, max: 2 }) }), weight: 2 },
  {
    arbitrary: fc.record({
      kind: fc.constant("focus" as const),
      row: fc.integer({ min: 0, max: 2 }),
      on: fc.constantFrom<"row" | "chip">("row", "chip"),
    }),
    weight: 1,
  },
  { arbitrary: fc.constant({ kind: "blur" as const }), weight: 1 },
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
  const outsideButton = document.body.appendChild(document.createElement("button"));
  const failing = [false, false, false];
  const data = () => failing.map((value, index) => makeRow(index, value));
  const view = render(timeline(data()));
  const root = view.container;
  try {
    let pos: Position = { kind: "out" };
    let focused: { row: number; on: "row" | "chip" } | undefined;
    // Which input the card follows: the most recent, or what is left.
    let cardOwner: "pointer" | "focus" | undefined;
    let usedFocus = false;
    // The pointer's chip card is still due: the chip's own blur handler hides
    // its card and drops a pending hover show when focus leaves it.
    let chipCardDue = false;
    const focusLeaves = (next: { row: number; on: "row" | "chip" } | undefined) => {
      if (
        focused?.on === "chip" && pos.kind === "row" && pos.part === "chip" && pos.row === focused.row
        && (next?.row !== focused.row || next.on !== "chip")
      ) {
        chipCardDue = false;
      }
    };
    let chipDwellMs = 0;
    let dwellOrder: string[] | undefined;
    const holding = () => pos.kind === "row" || focused !== undefined;
    // The order found when the pointer or keyboard focus arrives on the rows
    // must hold until both have left, however they move between rows.
    const beforeStep = () => holding() ? undefined : renderedOrder(root);
    const afterStep = (before: string[] | undefined) => {
      if (!holding()) dwellOrder = undefined;
      else if (before) dwellOrder = before;
    };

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
        case "lane": return root.querySelector(`[data-lane-key="${KEYS[at.row]}"]`)!;
      }
    };
    const sameRow = (a: Position, b: Position) => a.kind === "row" && b.kind === "row" && a.row === b.row;

    const focusTarget = (at: { row: number; on: "row" | "chip" }) =>
      rowElement(at.row).querySelector<HTMLElement>(at.on === "row" ? ".factory-timeline__row-open" : ".pr-chip")!;
    const check = (label: string) => {
      if (focused) {
        expect({ label, focused: document.activeElement === focusTarget(focused) }).toEqual({ label, focused: true });
      }
      if (dwellOrder) expect({ label, order: renderedOrder(root) }).toEqual({ label, order: dwellOrder });
      if (!holding()) expect({ label, order: renderedOrder(root) }).toEqual({ label, order: freshOrder(data()) });
      const rowCard = document.body.querySelector(":scope > .factory-timeline__hovercard");
      const cardRow = rowCard ? Number(/Fixture PR (\d+)/.exec(rowCard.textContent ?? "")?.[1]) - 400 : null;
      const expectedRow = cardOwner === "pointer"
        ? (pos.kind === "row" && pos.part !== "chip" ? pos.row : null)
        : cardOwner === "focus"
          ? (focused?.on === "row" ? focused.row : null)
          : null;
      expect({ label, rowCard: cardRow }).toEqual({ label, rowCard: expectedRow });
      // The PR chip runs its own card, which the Timeline cannot bring back
      // as a fallback, so the PR card is checked on pointer-only paths here
      // and as keyboard focus lands on a chip below.
      if (usedFocus) return;
      const prCard = document.body.querySelector(":scope > .pr-status-card");
      expect({ label, prCard: Boolean(prCard) }).toEqual({
        label,
        prCard: pos.kind === "row" && pos.part === "chip" && chipDwellMs >= TOOLTIP_HOVER_DELAY_MS,
      });
    };

    for (const [index, current] of steps.entries()) {
      const label = `${index}: ${JSON.stringify(current)}`;
      if (current.kind === "move") {
        const from: Position = pos;
        const to: Position = current.to;
        if (from.kind === to.kind && (from.kind === "out" || (sameRow(from, to) && from.kind === "row" && to.kind === "row" && from.part === to.part))) {
          continue;
        }
        const before = beforeStep();
        // React derives enter/leave from `mouseout` and its relatedTarget, and
        // from `mouseover` only when the pointer arrives from outside its tree.
        act(() => {
          if (from.kind === "out") fireEvent.mouseOver(target(to), { relatedTarget: outside });
          else fireEvent.mouseOut(target(from), { relatedTarget: target(to) });
        });
        // Moving within a row's body fires no enter or leave, so the card keeps
        // its owner; any other move makes the pointer the most recent input.
        const quiet = sameRow(from, to)
          && ![from, to].some((at) => at.kind === "row" && (at.part === "chip" || at.part === "lane"));
        if (!quiet) cardOwner = to.kind === "row" ? "pointer" : focused ? "focus" : undefined;
        chipCardDue = to.kind === "row" && to.part === "chip";
        chipDwellMs = 0;
        pos = to;
        afterStep(before);
      } else if (current.kind === "wait") {
        act(() => { vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS + 50); });
        // The chip's PR card arriving makes the pointer the most recent input.
        if (chipCardDue && chipDwellMs < TOOLTIP_HOVER_DELAY_MS) cardOwner = "pointer";
        chipDwellMs += TOOLTIP_HOVER_DELAY_MS + 50;
      } else if (current.kind === "refresh") {
        failing[current.row] = !failing[current.row];
        act(() => { view.rerender(timeline(data())); });
      } else if (current.kind === "focus") {
        // Arrow-key navigation: a key press, then focus moves to the row.
        const before = beforeStep();
        const moves = focused?.row !== current.row || focused.on !== current.on;
        focusLeaves(current);
        act(() => {
          fireEvent.keyDown(document.activeElement ?? document.body, { key: "ArrowDown" });
          focusTarget(current).focus();
        });
        focused = { row: current.row, on: current.on };
        if (moves) cardOwner = "focus";
        usedFocus = true;
        afterStep(before);
        if (moves && current.on === "chip") {
          expect({ label, prCard: Boolean(document.body.querySelector(":scope > .pr-status-card")) })
            .toEqual({ label, prCard: true });
        }
      } else {
        // Tab out of the rows.
        act(() => {
          fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
          outsideButton.focus();
        });
        focusLeaves(undefined);
        if (focused) cardOwner = pos.kind === "row" ? "pointer" : undefined;
        focused = undefined;
        usedFocus = true;
        afterStep(undefined);
      }
      check(label);
    }
  } finally {
    view.unmount();
    outside.remove();
    outsideButton.remove();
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

  // Pinned (shrunk counterexample): leaving row 0 straight for row 2 applied
  // the held refresh while the pointer was already on row 2, so row 2 moved
  // to another group under the pointer, remounted, and dropped its chip's
  // hover timer: the PR card never showed.
  it("keeps a held refresh held when the pointer moves straight from one row onto another row's chip", () => {
    replayTimeline([
      { kind: "move", to: { kind: "row", row: 0, part: "title" } },
      { kind: "refresh", row: 2 },
      { kind: "move", to: { kind: "row", row: 2, part: "chip" } },
      { kind: "wait" },
      { kind: "move", to: { kind: "out" } },
    ]);
  });

  // Pinned: crossing from a row to its lane and on to another row keeps the
  // refresh held; leaving the rows applies it.
  it("keeps a held refresh held across the rail and the lanes", () => {
    replayTimeline([
      { kind: "move", to: { kind: "row", row: 1, part: "status" } },
      { kind: "refresh", row: 0 },
      { kind: "move", to: { kind: "row", row: 1, part: "lane" } },
      { kind: "move", to: { kind: "row", row: 0, part: "lane" } },
      { kind: "move", to: { kind: "row", row: 2, part: "meta" } },
      { kind: "move", to: { kind: "out" } },
    ]);
  });

  // Pinned: keyboard focus holds a refresh across arrow-style moves between
  // rows, and focus leaving the rows applies it.
  it("keeps a held refresh held while keyboard focus moves between rows", () => {
    replayTimeline([
      { kind: "focus", row: 0, on: "row" },
      { kind: "refresh", row: 0 },
      { kind: "refresh", row: 2 },
      { kind: "focus", row: 2, on: "row" },
      { kind: "focus", row: 2, on: "chip" },
      { kind: "refresh", row: 1 },
      { kind: "focus", row: 1, on: "row" },
      { kind: "blur" },
    ]);
  });

  // Pinned (shrunk counterexample): Tab out of the rows from a row's PR chip
  // applies the held refresh; only the select button's blur did.
  it("applies a held refresh when keyboard focus leaves the rows from a PR chip", () => {
    replayTimeline([
      { kind: "focus", row: 0, on: "chip" },
      { kind: "refresh", row: 0 },
      { kind: "blur" },
      { kind: "refresh", row: 0 },
    ]);
  });

  // Pinned: the pointer leaving the rows while keyboard focus stays on one
  // keeps the refresh held until focus leaves too.
  it("keeps a held refresh held while keyboard focus outlasts the pointer", () => {
    replayTimeline([
      { kind: "move", to: { kind: "row", row: 1, part: "title" } },
      { kind: "focus", row: 0, on: "row" },
      { kind: "refresh", row: 0 },
      { kind: "move", to: { kind: "out" } },
      { kind: "focus", row: 2, on: "row" },
      { kind: "blur" },
    ]);
  });

  // Pinned: keyboard focus leaving one row hid the card of the row the pointer
  // still rested on; it now falls back to the pointer's row.
  it("brings back the pointer's row card when keyboard focus leaves another row", () => {
    replayTimeline([
      { kind: "move", to: { kind: "row", row: 1, part: "status" } },
      { kind: "focus", row: 0, on: "row" },
      { kind: "blur" },
      { kind: "move", to: { kind: "row", row: 1, part: "title" } },
    ]);
  });

  // Pinned (shrunk counterexample): the pointer leaving the rows hid the card
  // of the row keyboard focus still rested on; it now falls back to it.
  it("falls back to the keyboard-focused row's card when the pointer leaves", () => {
    replayTimeline([
      { kind: "focus", row: 0, on: "row" },
      { kind: "move", to: { kind: "row", row: 0, part: "title" } },
      { kind: "move", to: { kind: "out" } },
      { kind: "blur" },
    ]);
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

  it("keeps the hover cards, row order, and keyboard focus consistent across generated pointer and keyboard paths", () => {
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
