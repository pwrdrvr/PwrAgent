import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FactoryWarmWorktreePool } from "../FactoryWarmWorktreePool";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const props = { size: 3, onChange: () => {}, onMeasure: () => {}, onPurge: () => {} };

/** Purge lives in the pool's actions menu, not in the always-visible row. */
function openPurge() {
  expect(screen.queryByRole("button", { name: "Purge…" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Worktree pool actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Purge…" }));
}

it("keeps focus on the purge action when a slot refreshes during confirmation", () => {
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "idle" as const }];
  const { rerender } = render(<FactoryWarmWorktreePool {...props} slots={slots} />);

  openPurge();
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  const purge = screen.getByRole("button", { name: "Purge worktrees" });
  purge.focus();

  const refreshed = [...slots, { path: "/fixture/worktrees/slot-two", state: "idle" as const }];
  rerender(<FactoryWarmWorktreePool {...props} slots={refreshed} />);
  const doomed = screen.getByRole("list", { name: "Checkouts Purge deletes" });
  expect(within(doomed).getByText("/fixture/worktrees/slot-two")).toBeVisible();
  expect(purge).toHaveFocus();
});

it("names the count, size and every checkout Purge deletes, and spares leased ones", () => {
  const slots = [
    { path: "/fixture/worktrees/slot-one", state: "idle" as const, bytes: 1_200_000_000 },
    { path: "/fixture/worktrees/slot-two", state: "leased" as const, bytes: 900_000_000 },
    { path: "/fixture/worktrees/slot-three", state: "dirty_quarantined" as const, bytes: 1_300_000_000 },
  ];
  render(<FactoryWarmWorktreePool {...props} slots={slots} />);

  openPurge();
  expect(screen.getByTestId("factory-pool-purge-summary")).toHaveTextContent("Purge deletes 2 idle checkouts · 2.5 GB");
  const doomed = within(screen.getByRole("list", { name: "Checkouts Purge deletes" }));
  expect(doomed.getAllByRole("listitem")).toHaveLength(2);
  expect(doomed.getByText("/fixture/worktrees/slot-one")).toBeVisible();
  expect(doomed.getByText("/fixture/worktrees/slot-three")).toBeVisible();
  expect(doomed.queryByText("/fixture/worktrees/slot-two")).toBeNull();
  expect(screen.getByText(/1 leased checkout keeps its work\./)).toBeVisible();
});

it("says the size is not measured rather than guessing it", () => {
  const slots = [
    { path: "/fixture/worktrees/slot-one", state: "idle" as const, bytes: 1_200_000_000 },
    { path: "/fixture/worktrees/slot-two", state: "idle" as const },
  ];
  render(<FactoryWarmWorktreePool {...props} slots={slots} />);

  openPurge();
  expect(screen.getByTestId("factory-pool-purge-summary")).toHaveTextContent("Purge deletes 2 idle checkouts · size not measured");
});

it("returns focus to the actions menu trigger when Purge is cancelled", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
  const onPurge = vi.fn();
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "idle" as const, bytes: 400_000_000 }];
  render(<FactoryWarmWorktreePool {...props} onPurge={onPurge} slots={slots} />);

  openPurge();
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  act(() => {
    vi.runAllTimers();
  });
  expect(screen.queryByTestId("factory-pool-purge-summary")).toBeNull();
  expect(screen.getByRole("button", { name: "Worktree pool actions" })).toHaveFocus();
  expect(onPurge).not.toHaveBeenCalled();
});

it("returns focus to the actions menu trigger when Escape dismisses the confirmation", () => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame"] });
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "idle" as const }];
  render(<FactoryWarmWorktreePool {...props} slots={slots} />);

  openPurge();
  act(() => {
    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
  });
  act(() => {
    vi.runAllTimers();
  });
  expect(screen.getByRole("button", { name: "Worktree pool actions" })).toHaveFocus();
});

it("keeps Purge unavailable when every checkout is leased", () => {
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "leased" as const }];
  render(<FactoryWarmWorktreePool {...props} slots={slots} />);

  fireEvent.click(screen.getByRole("button", { name: "Worktree pool actions" }));
  expect(screen.getByRole("menuitem", { name: "Purge…" })).toBeDisabled();
});

// Rule: no pool action starts while another pool request is pending. The
// trigger disables while busy, but an already-open menu kept its items live.
it("disables the open menu's actions when a pool request starts", () => {
  const onMeasure = vi.fn();
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "idle" as const }];
  const { rerender } = render(<FactoryWarmWorktreePool {...props} onMeasure={onMeasure} slots={slots} />);

  fireEvent.click(screen.getByRole("button", { name: "Worktree pool actions" }));
  rerender(<FactoryWarmWorktreePool {...props} onMeasure={onMeasure} slots={slots} busy />);
  expect(screen.getByRole("menuitem", { name: "Measure disk" })).toBeDisabled();
  expect(screen.getByRole("menuitem", { name: "Purge…" })).toBeDisabled();
  fireEvent.click(screen.getByRole("menuitem", { name: "Measure disk" }));
  expect(onMeasure).not.toHaveBeenCalled();
});

// Rule: Purge is confirmable only while it would delete something. A refresh
// that leases the last idle checkout left the confirm's Purge button enabled.
it("disables the confirmation's Purge when a refresh leaves nothing to delete", () => {
  const onPurge = vi.fn();
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "idle" as const }];
  const { rerender } = render(<FactoryWarmWorktreePool {...props} onPurge={onPurge} slots={slots} />);

  openPurge();
  rerender(<FactoryWarmWorktreePool {...props} onPurge={onPurge}
    slots={[{ path: "/fixture/worktrees/slot-one", state: "leased" as const }]} />);
  const purge = screen.getByRole("button", { name: "Purge worktrees" });
  expect(purge).toBeDisabled();
  fireEvent.click(purge);
  expect(onPurge).not.toHaveBeenCalled();
});
