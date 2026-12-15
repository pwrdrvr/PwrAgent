import type { AutomationDetail } from "./contracts/automations";

export type DreamingSchedule = Pick<AutomationDetail,
  "backend" | "threadId" | "status" | "nextRunAt" | "lastRunAt" | "lastRunStatus">;

export const savingsPresets = ["smol", "regular", "smart", "ultra"] as const;
export const savingsWindows = [7, 30, 90] as const;
export type SavingsRequest = { baseline: typeof savingsPresets[number]; days: typeof savingsWindows[number] };
export type SavingsRange = { low: number; p50: number; high: number };
export type SavingsDay = {
  date: string;
  savedUsd: number;
  measuredUsd: number;
  llmUsd: number;
  substitutedUsd: number;
};
export type SavingsLeader = {
  slug: string;
  sharePct: number;
  savedUsd: number;
  runs: number;
  avgSavedUsd: number;
};
export type AutomationSavingsSummary = SavingsRequest & {
  assumption: { usd: SavingsRange; minutes: SavingsRange };
  savedUsd: SavingsRange;
  agentHours: SavingsRange;
  multiplier: number | null;
  measuredUsd: number;
  estimatedUsd: number;
  measuredTokens: number;
  substitutions: number;
  partial: boolean;
  daily: SavingsDay[];
  topScripts: SavingsLeader[];
  topWorkflows: SavingsLeader[];
  routingSavedUsd: number;
};

export function savingsRequest(input: unknown): SavingsRequest {
  const { baseline = "regular", days = 30 } = (input ?? {}) as SavingsRequest;
  if (!savingsPresets.includes(baseline) || !savingsWindows.includes(days)) throw new Error("Invalid savings window or baseline");
  return { baseline, days };
}
