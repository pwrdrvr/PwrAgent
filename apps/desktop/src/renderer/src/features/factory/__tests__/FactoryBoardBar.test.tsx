import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FactoryBoardBar } from "../FactoryBoardBar";

/*
 * Rule: the Board bar's truncated labels show their full text through the
 * shared tooltip layer (a portal on document.body), never a native `title`
 * tooltip, and only while the bar actually cuts them.
 */

afterEach(cleanup);

it("exposes truncated Board labels through the shared tooltip layer", () => {
  const { container } = render(
    <FactoryBoardBar
      viewMode="kanban"
      onSelectViewMode={() => {}}
      summary="125 pull requests · 48 pre-PR"
      repositorySlug="pwrdrvr/docs.pwragent.ai"
      batchLabel="Fix & review 12 unstarted…"
      onOpenBatch={() => {}}
    />,
  );

  expect(container.querySelectorAll("[title]")).toHaveLength(0);

  const summary = container.querySelector(".factory-board-v3__summary");
  expect(summary).toHaveClass("tooltip-target");
  expect(summary).toHaveAttribute("data-tooltip", "125 pull requests · 48 pre-PR");
  expect(summary).toHaveAttribute("data-tooltip-if-clipped");
  expect(summary).toHaveAttribute("data-tooltip-clip");

  const repository = container.querySelector(".factory-board-v3__repo");
  expect(repository).toHaveClass("tooltip-target");
  expect(repository).toHaveAttribute("data-tooltip", "pwrdrvr/docs.pwragent.ai");
  expect(repository).toHaveAttribute("data-tooltip-format", "identifier");
  expect(repository).toHaveAttribute("data-tooltip-if-clipped");
  expect(repository).toHaveAttribute("data-tooltip-clip");
});
