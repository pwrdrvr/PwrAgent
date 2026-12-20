// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { NavigationThreadFilter, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { DirectoriesFilterDialog, DirectoriesFilterStrip } from "../DirectoriesFilterStrip";
import { useDirectoryThreadFilter } from "../useDirectoryThreadFilter";

function DirectoriesTriStateHarness() {
  const [filter, setFilter] = useState<NavigationThreadFilter | undefined>(undefined);
  const [dialogOpen, setDialogOpen] = useState(true);

  return (
    <div>
      <DirectoriesFilterStrip
        filter={filter}
        matches={{ keys: new Set(["project"]), total: 2 }}
        facets={[{ emoji: "🚀", count: 5 }]}
        onChange={setFilter}
        onOpenFilterDialog={() => setDialogOpen(true)}
      />

      <DirectoriesFilterDialog
        open={dialogOpen}
        title="Directories"
        caption="Threads grouped by linked Git directory"
        footer="Show All Directories"
        counts={{ activeLocal: 4, review: 7 }}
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
    expect(inProgress.getAttribute("aria-pressed")).toBeNull();
    expect(inProgress.getAttribute("aria-label")).toMatch(/showing only these\. Click to hide these instead\./);
    expect(screen.getByTestId("directory-filter-strip")).toBeTruthy();

    // Click 2 (different row): additive include To review — dialog stays open
    act(() => {
      fireEvent.click(toReview);
    });
    expect(dialog.isConnected).toBe(true);
    expect(toReview.getAttribute("aria-label")).toMatch(/showing only these/);

    // Click 3 (In progress again): cycles to exclude
    act(() => {
      fireEvent.click(inProgress);
    });
    expect(dialog.isConnected).toBe(true);
    expect(inProgress.getAttribute("aria-label")).toMatch(/hidden\. Click to stop filtering on this\./);

    // Click 4 (In progress third click): cycles back to neutral
    act(() => {
      fireEvent.click(inProgress);
    });
    expect(inProgress.getAttribute("aria-label")).toMatch(/not filtered\. Click to show only these\./);

    // Click 5 (Working tree): include Unpushed commits -> strip joins facets with AND
    act(() => {
      fireEvent.click(unpushed);
    });
    expect(unpushed.getAttribute("aria-label")).toMatch(/showing only these/);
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
        counts={{ activeLocal: 2, review: 3 }}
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

  it("keeps keyboard focus where the operator walked when the parent re-renders", () => {
    function Parent(props: { tick: number }) {
      const [, setOpen] = useState(true);
      return (
        <div>
          <button type="button">Directories tab {props.tick}</button>
          <DirectoriesFilterDialog
            open
            title="Directories"
            caption="Threads grouped by linked Git directory"
            counts={{ activeLocal: 2, review: 3 }}
            gitCounts={{ uncommitted: 1, unpushed: 2, unknown: 0 }}
            filter={undefined}
            onChange={vi.fn()}
            // A fresh closure each render, as Sidebar passes it.
            onClose={() => setOpen(false)}
          />
        </div>
      );
    }
    const { rerender } = render(<Parent tick={0} />);
    const dialog = screen.getByRole("dialog", { name: /Directories filter/i });
    act(() => {
      fireEvent.keyDown(dialog, { key: "ArrowDown" });
    });
    act(() => {
      fireEvent.keyDown(dialog, { key: "ArrowDown" });
    });
    const walkedTo = document.activeElement;
    expect(walkedTo).not.toBe(dialog.querySelector("button"));
    act(() => {
      rerender(<Parent tick={1} />);
    });
    expect(document.activeElement).toBe(walkedTo);
  });

  it("returns focus to its trigger on Escape", () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    const onClose = vi.fn();
    render(
      <DirectoriesFilterDialog
        open
        returnFocusTo={trigger}
        title="Directories"
        caption="Threads grouped by linked Git directory"
        counts={{ activeLocal: 2, review: 3 }}
        gitCounts={{ uncommitted: 1, unpushed: 2, unknown: 0 }}
        filter={undefined}
        onChange={vi.fn()}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: /Directories filter/i });
    expect(dialog.contains(document.activeElement)).toBe(true);
    act(() => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("useDirectoryThreadFilter narrows directories with externalMatches and preserves owner-matched approval rows in multi-state filters", () => {
    const dirs = [
      { key: "consolidated:repo:a", label: "Alpha" },
      { key: "consolidated:repo:b", label: "Beta" },
    ];
    const externalMatches = {
      keys: new Set(["consolidated:repo:a"]),
      total: 2,
      countByKey: new Map([["consolidated:repo:a", 2]]),
    };
    const { result } = renderHook(() =>
      useDirectoryThreadFilter({
        active: true,
        filter: { states: { include: ["active", "approval"] } },
        directories: dirs,
        externalMatches,
        fromRow: (row) => ({ key: row.key, label: row.label }),
      }),
    );

    // Narrowed to matching consolidated project + auto-open keys wired
    expect(result.current.directories.map((d) => d.key)).toEqual(["consolidated:repo:a"]);
    expect(result.current.matcher?.openKeys?.has("consolidated:repo:a")).toBe(true);

    // Owner-matched approval row without local approvalRequestThreadKeys is NOT dropped!
    const ownerApprovalRow: NavigationThreadSummary = {
      id: "t-approval",
      source: "codex",
      title: "Needs approval",
      titleSource: "explicit",
      linkedDirectories: [],
      threadStatus: "idle",
      inbox: { inInbox: false },
    };
    expect(result.current.matcher?.matches(ownerApprovalRow)).toBe(true);
  });
});
