import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FactoryWarmWorktreePool } from "../FactoryWarmWorktreePool";

afterEach(cleanup);

it("keeps focus on the purge action when a slot refreshes during confirmation", () => {
  const slots = [{ path: "/fixture/worktrees/slot-one", state: "idle" as const }];
  const props = { size: 2, onChange: () => {}, onMeasure: () => {}, onPurge: () => {} };
  const { rerender } = render(<FactoryWarmWorktreePool {...props} slots={slots} />);

  fireEvent.click(screen.getByRole("button", { name: "Purge…" }));
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  const purge = screen.getByRole("button", { name: "Purge worktrees" });
  purge.focus();

  const refreshed = [...slots, { path: "/fixture/worktrees/slot-two", state: "idle" as const }];
  rerender(<FactoryWarmWorktreePool {...props} slots={refreshed} />);
  expect(screen.getByText("/fixture/worktrees/slot-two")).toBeVisible();
  expect(purge).toHaveFocus();
});
