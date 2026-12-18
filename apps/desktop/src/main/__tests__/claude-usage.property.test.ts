import { expect, it } from "vitest";
import fc from "fast-check";
import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { claudeRateLimits, claudeStreamRateLimits } from "../claude/claude-usage";

// A provider allowance has two wire descriptions. Neither parser's output
// supplies the expected name: the other production parser is the oracle.
const allowance = fc.record({
  key: fc.constantFrom("model_scoped:Fable", "five_hour", "seven_day", "seven_day_opus",
    "seven_day_sonnet", "seven_day_oauth_apps", "overage", "iguana_necktie", "future_plan_limit"),
  percent: fc.integer({ min: 0, max: 200 }),
  reset: fc.option(fc.integer({ min: 1_700_000_000, max: 2_000_000_000 }), { nil: undefined }),
});
type Allowance = { key: string; percent: number; reset: number | undefined };

function comparePaths(allowances: Allowance[]) {
  const snapshot: Record<string, unknown> = {};
  const stream: Record<string, unknown> = {};
  for (const { key, percent, reset } of allowances) {
    const value = { utilization: percent, resets_at: reset === undefined ? null : new Date(reset * 1000).toISOString() };
    if (key === "model_scoped:Fable") {
      snapshot.model_scoped = [{ display_name: "Fable", ...value }];
    } else {
      snapshot[key] = value;
    }
    stream[key === "model_scoped:Fable" ? "seven_day_overage_included" : key] = {
      utilization: percent / 100, resetsAt: reset,
    };
  }
  const fromSnapshot = claudeRateLimits({ rate_limits_available: true, rate_limits: snapshot } as unknown as SDKControlGetUsageResponse);
  const fromStream = claudeStreamRateLimits({ status: "allowed", unifiedWindows: stream } as SDKRateLimitInfo);
  const projected = (limits: typeof fromSnapshot) => limits.map(({ limitId, name, usedPercent }) => ({
    limitId, name, usedPercent,
  })).sort((a, b) => a.limitId!.localeCompare(b.limitId!));
  expect(fromSnapshot).toHaveLength(allowances.length);
  expect(fromStream).toHaveLength(allowances.length);
  expect(projected(fromSnapshot)).toEqual(projected(fromStream));
}

it("names and scales every shared allowance identically in snapshots and streamed updates", () => {
  // #3117: one Fable allowance must occupy one Pricing rail identity,
  // independently of utilization, reset time, other windows or wire order.
  // Scaling utilization from 0..1 to 0..100 must also agree exactly with
  // control probes so IEEE-754 drift (e.g. 0.07 * 100) cannot ping-pong
  // PlanLimitStore disk writes.
  fc.assert(fc.property(fc.uniqueArray(allowance, {
    minLength: 1, maxLength: 9, selector: (entry) => entry.key,
  }), comparePaths));
});

it.each([
  { key: "model_scoped:Fable", percent: 0, reset: undefined },
  { key: "five_hour", percent: 7, reset: 1_800_000_000 },
  { key: "seven_day", percent: 56, reset: 1_800_000_000 },
])("keeps the shrunk Fable and IEEE-754 percentage regressions canonical ($key at $percent percent)", (entry) => {
  comparePaths([entry]);
});
