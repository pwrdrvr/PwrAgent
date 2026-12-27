import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryDayBudget } from "@pwragent/shared/factory-budget";
import { FactoryBudgetSummary, factoryTitlebarSpend } from "../FactoryBudgetSummary";

afterEach(cleanup);

const budget: FactoryDayBudget = {
  day: "2026-12-26", spentUsd: 4.2, heldUsd: 35, usedUsd: 39.2, limitUsd: 60, remainingUsd: 20.8,
  limits: [{ source: "setup", usd: 500 }, { source: "default", usd: 60 }],
};
const linkedRun = (threadId: string, linkedThreadEstimateUsd: number) => ({
  linkedThread: { threadRef: `pwragent://thread/${threadId}` }, linkedThreadEstimateUsd,
}) as FactoryRun;
const snapshot = {
  budget, todaySpendUsd: 39.2, dailySpendCapUsd: 60,
  runs: [linkedRun("shared", 26.9184), linkedRun("shared", 26.9184), linkedRun("other", 15.2151)],
};

it("keeps spending and reservations apart in the title bar", () => {
  expect(factoryTitlebarSpend(snapshot)).toBe("Today $4.20 + $35.00 held of $60");
  expect(factoryTitlebarSpend({ ...snapshot, budget: { ...budget, spentUsd: 0, heldUsd: 0, usedUsd: 0 } })).toBe("Today $0.00 of $60");
});

it("shows an older owner's single total", () => {
  expect(factoryTitlebarSpend({ ...snapshot, budget: undefined })).toBe("Today $39.20 of $60");
});

it("shows what is left, why $500 enforces $60, and each linked thread's list price once", () => {
  render(<FactoryBudgetSummary snapshot={snapshot} />);
  const summary = screen.getByTestId("factory-budget-summary");
  expect(summary).toHaveTextContent("$60.00 per day · $4.20 spent · $35.00 held · $20.80 left");
  expect(summary).toHaveTextContent("Project setup allows $500.00, but PwrAgent’s default stops at $60.00.");
  expect(summary).toHaveTextContent("Linked threads · $42.13 at list price, all time. Not part of this budget.");
});
