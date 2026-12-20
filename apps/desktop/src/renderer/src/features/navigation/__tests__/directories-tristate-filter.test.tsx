// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { NavigationThreadFilter } from "@pwragent/shared/contracts/navigation";
import { DirectoriesFilterDialog, DirectoriesFilterStrip } from "../DirectoriesFilterStrip";

function DirectoriesTriStateHarness() {
  const [filter, setFilter] = useState<NavigationThreadFilter | undefined>(undefined);
  const [dialogOpen, setDialogOpen] = useState(true);

  return (
    <div>
      <DirectoriesFilterStrip
        filter={filter}
        matchedThreads={2}
        matchedProjects={1}
        onChange={setFilter}
        onClearAll={() => setFilter(undefined)}
        onOpenDialog={() => setDialogOpen(true)}
      />

      <DirectoriesFilterDialog
        open={dialogOpen}
        title="Directories"
        caption="Threads grouped by linked Git directory"
        footer="Show All Directories"
        counts={{ active: 4, review: 7 }}
        gitCounts={{ uncommitted: 3, unpushed: 2, unknown: 1 }}
        reactions={{
          facets: [{ emoji: "🚀", count: 5 }],
          filter: filter?.reactions,
          onChange: (next) => setFilter((prev) => ({ ...prev, reactions: next })),
        }}
        filter={filter}
        onChange={setFilter}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  );
}

describe("Directories tri-state filter UX", () => {
  it("cycles state and working-tree rows neutral -> include -> exclude -> neutral without closing the card", () => {
    render(<DirectoriesTriStateHarness />);

    const dialog = screen.getByRole("dialog", { name: /Directories filter/i });
    const inProgress = screen.getByRole("button", { name: /In progress/i });
    const toReview = screen.getByRole("button", { name: /To review/i });
    const unpushed = screen.getByRole("button", { name: /Unpushed commits/i });

    // Click 1: include In progress — dialog stays open
    act(() => {
      fireEvent.click(inProgress);
    });
    expect(dialog.isConnected).toBe(true);
    expect(inProgress.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("directory-filter-strip")).toBeTruthy();

    // Click 2 (different row): additive include To review — dialog stays open
    act(() => {
      fireEvent.click(toReview);
    });
    expect(dialog.isConnected).toBe(true);
    expect(toReview.getAttribute("aria-pressed")).toBe("true");

    // Click 3 (In progress again): cycles to exclude
    act(() => {
      fireEvent.click(inProgress);
    });
    expect(dialog.isConnected).toBe(true);
    expect(inProgress.getAttribute("aria-pressed")).toBe("mixed");

    // Click 4 (In progress third click): cycles back to neutral
    act(() => {
      fireEvent.click(inProgress);
    });
    expect(inProgress.getAttribute("aria-pressed")).toBe("false");

    // Click 5 (Working tree): include Unpushed commits -> strip joins facets with AND
    act(() => {
      fireEvent.click(unpushed);
    });
    expect(unpushed.getAttribute("aria-pressed")).toBe("true");
    const strip = screen.getByTestId("directory-filter-strip");
    expect(strip.textContent).toContain("AND");

    // Delete on strip chip removes it cleanly
    const stripUnpushed = screen.getByRole("button", { name: /Working tree Unpushed: showing only these/i });
    act(() => {
      fireEvent.keyDown(stripUnpushed, { key: "Delete" });
    });
    expect(screen.queryByRole("button", { name: /Working tree Unpushed: showing only these/i })).toBeNull();

    // Show All clears all active filters
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    });
    expect(screen.queryByTestId("directory-filter-strip")).toBeNull();
  });

  it("closes the keyboard filter dialog on Escape", () => {
    const onClose = vi.fn();
    render(
      <DirectoriesFilterDialog
        open
        title="Directories"
        caption="Threads grouped by linked Git directory"
        counts={{ active: 2, review: 3 }}
        gitCounts={{ uncommitted: 1, unpushed: 2, unknown: 0 }}
        filter={undefined}
        onChange={vi.fn()}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: /Directories filter/i });
    expect(dialog).toBeTruthy();
    act(() => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
