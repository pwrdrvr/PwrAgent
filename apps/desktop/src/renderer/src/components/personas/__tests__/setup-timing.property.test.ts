import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeSetupTiming,
  formatSetupLocalDeadline,
  formatSetupRemainingTime,
  setupRefreshCapExplanation,
} from "../setup-timing";

// Observed timeline from the four-day expiry report:
// v1: Dec 22, 2026 4:24:40 PM -> 4:39:40 PM EST (UTC-5)
const V1_CREATED_AT = Date.UTC(2026, 11, 22, 21, 24, 40);
const V1_EXPIRES_AT = Date.UTC(2026, 11, 22, 21, 39, 40);
// v2 after refresh: Dec 22, 2026 4:48:09 PM -> 5:03:09 PM EST (UTC-5)
const V2_CREATED_AT = Date.UTC(2026, 11, 22, 21, 48, 9);
const V2_EXPIRES_AT = Date.UTC(2026, 11, 22, 22, 3, 9);

describe("setup proposal deadline formatting and clock-skew timing", () => {
  it("formats Dec 22, 2026 v1 and v2 deadlines unambiguously across locales and time zones", () => {
    const cases: Array<[string, string, string, string]> = [
      ["en-US", "America/New_York", "Dec 22, 2026", "4:39 PM"],
      ["en-US", "America/Los_Angeles", "Dec 22, 2026", "1:39 PM"],
      ["en-US", "UTC", "Dec 22, 2026", "9:39 PM"],
      ["en-US", "Asia/Tokyo", "Dec 23, 2026", "6:39 AM"],
      ["en-GB", "Europe/London", "22 Dec 2026", "21:39"],
    ];
    for (const [locale, timeZone, expectedDate, expectedTime] of cases) {
      const text = formatSetupLocalDeadline(V1_EXPIRES_AT, { locale, timeZone });
      expect(text, `${locale} ${timeZone}`).toContain(expectedDate);
      expect(text, `${locale} ${timeZone}`).toContain(expectedTime);
      // Never emit the ambiguous two-digit year `12/22/26` or `22/12/26`.
      expect(text, `${locale} ${timeZone}`).not.toMatch(/\b(?:12\/22\/26|22\/12\/26)\b/);
    }
    const v2Eastern = formatSetupLocalDeadline(V2_EXPIRES_AT, {
      locale: "en-US",
      timeZone: "America/New_York",
    });
    expect(v2Eastern).toContain("Dec 22, 2026");
    expect(v2Eastern).toContain("5:03 PM");
    expect(v2Eastern).toContain("EST");
    const v2Timing = computeSetupTiming(
      { createdAt: V2_CREATED_AT, expiresAt: V2_EXPIRES_AT, ownerNow: V2_CREATED_AT },
      V2_CREATED_AT,
      V2_CREATED_AT,
    );
    expect(v2Timing.windowMinutes).toBe(15);
    expect(v2Timing.remainingMs).toBe(15 * 60_000);
    expect(v2Timing.expired).toBe(false);
  });

  it("pinned: never falsely expires a brand-new proposal when owner clock is slightly ahead or viewer NTP jumps backward", () => {
    // Owner is 50ms ahead of viewer (common LAN NTP skew within 2s tolerance).
    const slightAhead = computeSetupTiming(
      { createdAt: V1_CREATED_AT, expiresAt: V1_EXPIRES_AT, ownerNow: V1_CREATED_AT },
      V1_CREATED_AT - 50,
      V1_CREATED_AT - 50,
    );
    expect(slightAhead.expired).toBe(false);
    expect(slightAhead.remainingMs).toBe(15 * 60_000);

    // Viewer clock jumps backward by 5 seconds after observing the proposal.
    const backwardJump = computeSetupTiming(
      { createdAt: V1_CREATED_AT, expiresAt: V1_EXPIRES_AT, ownerNow: V1_CREATED_AT },
      V1_CREATED_AT - 5_000,
      V1_CREATED_AT,
    );
    expect(backwardJump.expired).toBe(false);
    expect(backwardJump.remainingMs).toBe(15 * 60_000);
  });

  it("computes exact remaining time regardless of viewer clock skew (including sub-2s LAN skew)", () => {
    fc.assert(
      fc.property(
        // Viewer skew from -7 days to +7 days (including -4 days and -500ms..+500ms).
        fc.oneof(
          fc.integer({ min: -2_000, max: 2_000 }),
          fc.integer({ min: -7 * 86_400_000, max: 7 * 86_400_000 }),
        ),
        // True elapsed time since v1 creation (0..20 minutes).
        fc.integer({ min: 0, max: 20 * 60_000 }),
        (skewMs, elapsedMs) => {
          const trueOwnerNow = V1_CREATED_AT + elapsedMs;
          const observedAt = V1_CREATED_AT + skewMs;
          const viewerNow = observedAt + elapsedMs;
          const timing = computeSetupTiming(
            { createdAt: V1_CREATED_AT, expiresAt: V1_EXPIRES_AT, ownerNow: V1_CREATED_AT },
            viewerNow,
            observedAt,
          );
          const expectedRemaining = V1_EXPIRES_AT - trueOwnerNow;
          expect(timing.remainingMs).toBe(expectedRemaining);
          expect(timing.expired).toBe(expectedRemaining <= 0);
          if (Math.abs(skewMs) > 2_000) {
            expect(timing.localDeadlineMs - viewerNow).toBe(expectedRemaining);
          } else {
            expect(timing.localDeadlineMs).toBe(V1_EXPIRES_AT);
          }
          expect(timing.windowMinutes).toBe(15);
          expect(timing.clockSkewDetected).toBe(Math.abs(skewMs) >= 60_000);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("formats remaining durations without misleading zero-minute or day claims for a 15-minute window", () => {
    expect(formatSetupRemainingTime(15 * 60_000)).toBe("15m left");
    expect(formatSetupRemainingTime(14 * 60_000)).toBe("14m left");
    expect(formatSetupRemainingTime(60_000)).toBe("1m left");
    expect(formatSetupRemainingTime(59_000)).toBe("<1m left");
    expect(formatSetupRemainingTime(1)).toBe("<1m left");
    expect(formatSetupRemainingTime(0)).toBe("Expired");
    expect(formatSetupRemainingTime(-5_000)).toBe("Expired");
  });

  it("explains that refresh creates a fresh version and does not raise the $0 spending cap", () => {
    expect(setupRefreshCapExplanation({})).toContain("does not approve changes or raise the $0 spending cap");
    expect(setupRefreshCapExplanation({
      spending: {
        period: "utc_day",
        scope: "project",
        currentDailyUsd: 0,
        offeredDailyUsd: 5,
        limits: [],
        codingTurns: { confirmed: false },
        requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
        holds: [],
      },
    })).toContain("$0 spending cap");
    expect(setupRefreshCapExplanation({
      spending: {
        period: "utc_day",
        scope: "project",
        currentDailyUsd: 10,
        offeredDailyUsd: 10,
        limits: [],
        codingTurns: { confirmed: true, maxUsd: 1 },
        requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
        holds: [],
      },
    })).toContain("does not approve changes or raise your spending cap");
  });
});
