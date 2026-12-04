import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryRow } from "../factory-board";
import { factoryPrSummaries, factoryPrSummary } from "../factory-pr-summary";
import { FactoryKanbanView } from "../FactoryKanbanView";
import { FactoryPreparation, boardPreparationItems } from "../FactoryPreparation";
import { FactoryPrChip, FactoryPrSummariesContext } from "../FactoryPrChip";
import { FactoryTimelineView } from "../FactoryTimelineView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const ANCHOR_MS = 1_790_000_000_000;
const URL = "https://github.com/northwind-labs/Aster/pull/5022";

function failingRow(overrides: Partial<FactoryRow> = {}): FactoryRow {
  return {
    key: "github:R_aster:5022",
    title: "Keep sidebar scroll position across lens switches",
    context: "#5022 · Pull request",
    lane: "Needs you",
    reason: "Checks failed on GitHub",
    pr: {
      number: 5022,
      title: "fix(desktop): keep sidebar scroll position",
      url: URL,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
      activity: { author: "maya", updatedAt: ANCHOR_MS - 3_600_000, checks: "failed", size: { additions: 184, deletions: 37, files: 6 } },
      localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable: "mergeable" },
    },
    ...overrides,
  };
}

function chipIn(container: HTMLElement) {
  return within(container).getByRole("button", { name: /^Open northwind-labs\/Aster#5022 \(/ });
}

describe("FactoryPrChip", () => {
  it("draws the board's status, and falls back to an unknown-status chip or the plain number", () => {
    const rows = [failingRow()];
    render(
      <FactoryPrSummariesContext.Provider value={factoryPrSummaries(rows)}>
        <FactoryPrChip url={`${URL}/`} number={5022} />
        <FactoryPrChip url="https://github.com/northwind-labs/Aster/pull/7" number={7} />
        <FactoryPrChip url="not a pull request" number={8} />
      </FactoryPrSummariesContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Open northwind-labs/Aster#5022 (ready for review · checks failing) in browser" }))
      .toHaveClass("pr-chip", "pr-chip--failing");
    expect(screen.getByRole("button", { name: "Open northwind-labs/Aster#7 (status unknown) in browser" }))
      .toHaveClass("pr-chip--unknown");
    expect(screen.getByText("#8")).toHaveClass("factory-pr-ref");
  });

  it("lets a surface's own status win over the board's, so the chip agrees with the rest of that surface", () => {
    const rows = [failingRow({ pr: { ...failingRow().pr!, activity: { checks: "pending" } } })];
    const ownRead = factoryPrSummary(failingRow().pr!)!;
    render(
      <FactoryPrSummariesContext.Provider value={factoryPrSummaries(rows)}>
        <FactoryPrChip url={URL} number={5022} summary={ownRead} />
      </FactoryPrSummariesContext.Provider>,
    );
    expect(screen.getByRole("button", { name: /^Open northwind-labs\/Aster#5022 / })).toHaveClass("pr-chip--failing");
  });
});

describe("Kanban card PR chip", () => {
  function renderBoard(onSelect = vi.fn()) {
    const rows = [failingRow()];
    render(
      <FactoryPrSummariesContext.Provider value={factoryPrSummaries(rows)}>
        <FactoryKanbanView rows={rows} onSelect={onSelect} />
      </FactoryPrSummariesContext.Provider>,
    );
    return { onSelect, card: document.querySelector<HTMLElement>(".factory-card")! };
  }

  it("keeps the chip out of the select button, which names the card and is described by the rest", () => {
    const { card } = renderBoard();
    const open = within(card).getByRole("button", { name: "Keep sidebar scroll position across lens switches #5022" });
    expect(open).toHaveAttribute("data-row-key", "github:R_aster:5022");
    expect(open).toHaveAccessibleDescription(/Checks failed on GitHub/);
    // The chip's own name ("Open … in browser") never describes the select button.
    expect(open).not.toHaveAccessibleDescription(/in browser/);
    // No control inside the select button (axe `nested-interactive`).
    expect(open.querySelector("button, a, [role='button'], [tabindex]")).toBeNull();
    expect(open.contains(chipIn(card))).toBe(false);
  });

  it("opens the PR from the chip without selecting the card; the rest of the card still selects", () => {
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const { card, onSelect } = renderBoard();
    fireEvent.click(chipIn(card));
    expect(windowOpen).toHaveBeenCalledWith(URL, "_blank", "noopener,noreferrer");
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(chipIn(card), { key: "Enter" });
    expect(windowOpen).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(within(card).getByText("Checks failed on GitHub"));
    expect(onSelect).toHaveBeenCalledTimes(1);
    fireEvent.click(within(card).getByRole("button", { name: /^Keep sidebar scroll position/ }));
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(windowOpen).toHaveBeenCalledTimes(2);
  });

  it("shows the PR status card as a body portal on focus, and the PR menu on right-click, without selecting", () => {
    const { card, onSelect } = renderBoard();
    const chip = chipIn(card);
    act(() => { chip.focus(); });
    const statusCard = document.body.querySelector<HTMLElement>(":scope > .pr-status-card");
    expect(statusCard).not.toBeNull();
    expect(card.contains(statusCard)).toBe(false);
    expect(statusCard).toHaveTextContent("fix(desktop): keep sidebar scroll position");
    expect(chip).toHaveAttribute("aria-describedby", statusCard!.id);

    fireEvent.contextMenu(chip);
    expect(screen.getByRole("menu")).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Copy Pull Request URL" })).toBeVisible();
    // Factory owns no thread attachments, so the chip offers no Detach.
    expect(screen.queryByRole("menuitem", { name: /Detach/ })).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("Prepare list PR chip", () => {
  it("opens the PR without toggling the row's checkbox, which keeps the PR number and title as its name", () => {
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const items = boardPreparationItems([failingRow()], true, "directory:/aster");
    render(<FactoryPreparation items={items} submit={vi.fn()} starter={vi.fn() as never} />);
    const checkbox = screen.getByRole("checkbox", { name: "#5022 fix(desktop): keep sidebar scroll position" });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /^Open northwind-labs\/Aster#5022 \(ready for review · checks failing\)/ }));
    expect(windowOpen).toHaveBeenCalledOnce();
    expect(checkbox).not.toBeChecked();
    // The row says where the action goes.
    expect(screen.getByText("New thread · new worktree")).toBeVisible();
    fireEvent.click(checkbox);
    expect(screen.getByRole("button", { name: "Send 1 next step" }))
      .toHaveAccessibleDescription(/1 new thread · new worktree.*Never merges/);
  });
});

describe("Timeline row PR chip", () => {
  it("swaps the row's hover card for the PR card while the pointer rests on the chip", () => {
    const rows = [failingRow()];
    render(
      <FactoryPrSummariesContext.Provider value={factoryPrSummaries(rows)}>
        <FactoryTimelineView rows={rows} observedAt={ANCHOR_MS} onSelect={vi.fn()} onOpenThread={vi.fn()} />
      </FactoryPrSummariesContext.Provider>,
    );
    const row = document.querySelector<HTMLElement>(".factory-timeline__row")!;
    fireEvent.mouseEnter(row);
    expect(document.body.querySelector(":scope > .factory-timeline__hovercard")).not.toBeNull();

    const chipWrapper = row.querySelector<HTMLElement>("[data-factory-pr-chip]")!;
    // The pointer moves between the row and its chip, never leaving the row
    // (React derives enter/leave from `mouseout` and its relatedTarget).
    fireEvent.mouseOut(row, { relatedTarget: chipWrapper });
    expect(document.body.querySelector(":scope > .factory-timeline__hovercard")).toBeNull();
    fireEvent.mouseOut(chipWrapper, { relatedTarget: row });
    expect(document.body.querySelector(":scope > .factory-timeline__hovercard")).not.toBeNull();
    fireEvent.mouseLeave(row);
    expect(document.body.querySelector(":scope > .factory-timeline__hovercard")).toBeNull();
  });
});
