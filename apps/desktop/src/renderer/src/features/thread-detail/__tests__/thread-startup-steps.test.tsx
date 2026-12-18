import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ThreadStartupSteps } from "../ThreadStartupSteps";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const steps = () => within(screen.getByRole("list", { name: "Startup steps" })).getAllByRole("listitem")
  .map((item) => item.textContent);

it("counts a remote owner's running step on the owner's clock", () => {
  // The owner's clock runs five minutes behind this machine's.
  const offset = 5 * 60_000;
  const ownerStartedAt = 1_000_000;
  vi.spyOn(Date, "now").mockReturnValue(ownerStartedAt + offset + 4_200);
  render(<ThreadStartupSteps backend="claude" ownerClockOffsetMs={offset}
    stages={[{ id: "worktree", startedAt: ownerStartedAt }]} />);
  expect(steps()).toEqual(["Creating worktree4s"]);
});

it("hides a skipped worktree step and keeps settled durations", () => {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  render(<ThreadStartupSteps backend="claude" stages={[
    { id: "worktree", startedAt: 1, endedAt: 2, outcome: "skipped" },
    { id: "setup", startedAt: 3, endedAt: 453, outcome: "failed" },
    { id: "provider", startedAt: 9_000 },
  ]} />);
  expect(steps()).toEqual(["Environment setup failed450ms", "Starting Claude thread1s"]);
});
