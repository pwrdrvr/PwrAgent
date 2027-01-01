import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  PrSummary,
  PullRequestHostOutage,
  PullRequestHostOutageReason,
} from "@pwragent/shared/contracts/navigation";
import { isPrDetailsUnloaded, resolveCheckState } from "@pwragent/shared/pull-request-rollup";
import {
  formatCheckedAge,
  formatOutageHostLabel,
  formatOutageLead,
  resolvePrStatusCardNotice,
} from "../pr-status-notice";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-12-31T20:00:00Z");

function attachStubPr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 6052,
    org: "pwrdrvr",
    repo: "PwrAgent",
    state: "pending",
    checkState: "pending",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "unknown",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/6052",
    ...overrides,
  };
}

function urlStubPr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 6052,
    org: "pwrdrvr",
    repo: "PwrAgent",
    state: "unknown",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/6052",
    ...overrides,
  };
}

function loadedPr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 482,
    org: "acme",
    repo: "storefront",
    title: "feat(checkout): split shipping estimator by carrier",
    state: "pending",
    checkState: "pending",
    lifecycleState: "open",
    reviewState: "draft",
    mergeState: "mergeable",
    headRefName: "feat/shipping-estimator",
    additions: 142,
    deletions: 38,
    changedFiles: 6,
    commitCount: 3,
    createdAt: NOW - (3 * DAY_MS),
    url: "https://github.com/acme/storefront/pull/482",
    ...overrides,
  };
}

describe("formatCheckedAge", () => {
  it("formats exact unit boundaries and singular/plural forms", () => {
    expect(formatCheckedAge(NOW + 10_000, NOW)).toBe("less than a minute ago");
    expect(formatCheckedAge(NOW, NOW)).toBe("less than a minute ago");
    expect(formatCheckedAge(NOW - (MINUTE_MS - 1), NOW)).toBe("less than a minute ago");
    expect(formatCheckedAge(NOW - MINUTE_MS, NOW)).toBe("1 minute ago");
    expect(formatCheckedAge(NOW - (2 * MINUTE_MS - 1), NOW)).toBe("1 minute ago");
    expect(formatCheckedAge(NOW - (2 * MINUTE_MS), NOW)).toBe("2 minutes ago");
    expect(formatCheckedAge(NOW - (12 * MINUTE_MS), NOW)).toBe("12 minutes ago");
    expect(formatCheckedAge(NOW - (59 * MINUTE_MS + 59_000), NOW)).toBe("59 minutes ago");
    expect(formatCheckedAge(NOW - HOUR_MS, NOW)).toBe("1 hour ago");
    expect(formatCheckedAge(NOW - (2 * HOUR_MS - 1), NOW)).toBe("1 hour ago");
    expect(formatCheckedAge(NOW - (2 * HOUR_MS), NOW)).toBe("2 hours ago");
    expect(formatCheckedAge(NOW - (23 * HOUR_MS + 59 * MINUTE_MS), NOW)).toBe("23 hours ago");
    expect(formatCheckedAge(NOW - DAY_MS, NOW)).toBe("1 day ago");
    expect(formatCheckedAge(NOW - (2 * DAY_MS - 1), NOW)).toBe("1 day ago");
    expect(formatCheckedAge(NOW - (3 * DAY_MS), NOW)).toBe("3 days ago");
    expect(formatCheckedAge(Number.NaN, NOW)).toBe("less than a minute ago");
  });

  it("property: always emits one whole plain-English unit rounded down and never negative", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -DAY_MS, max: 365 * DAY_MS }),
        (ageMs) => {
          const text = formatCheckedAge(NOW - ageMs, NOW);
          expect(text).not.toContain("-");
          if (ageMs < MINUTE_MS) {
            expect(text).toBe("less than a minute ago");
          } else if (ageMs < HOUR_MS) {
            const minutes = Math.floor(ageMs / MINUTE_MS);
            expect(text).toBe(minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`);
          } else if (ageMs < DAY_MS) {
            const hours = Math.floor(ageMs / HOUR_MS);
            expect(text).toBe(hours === 1 ? "1 hour ago" : `${hours} hours ago`);
          } else {
            const days = Math.floor(ageMs / DAY_MS);
            expect(text).toBe(days === 1 ? "1 day ago" : `${days} days ago`);
          }
        },
      ),
    );
  });
});

describe("isPrDetailsUnloaded", () => {
  it("recognizes both URL stubs and attachThreadPullRequest stubs, including caller-supplied titles", () => {
    expect(isPrDetailsUnloaded(urlStubPr())).toBe(true);
    expect(isPrDetailsUnloaded(attachStubPr())).toBe(true);
    expect(isPrDetailsUnloaded(attachStubPr({ title: "Caller supplied title" }))).toBe(true);
    expect(resolveCheckState(attachStubPr())).toBe("unknown");
    expect(resolveCheckState(attachStubPr({ title: "Caller supplied title" }))).toBe("unknown");
  });

  it("treats a remote peer attach-stub with a title as loaded (old-peer compatibility)", () => {
    const pr = attachStubPr({ title: "Old peer PR title" });
    expect(isPrDetailsUnloaded(pr, { remote: true })).toBe(false);
    expect(resolveCheckState(pr, { remote: true })).toBe("pending");
    // Without a title, even a remote stub has never been read.
    expect(isPrDetailsUnloaded(attachStubPr(), { remote: true })).toBe(true);
  });

  it("property: any provider-returned field or live checkedAt clears unloaded state", () => {
    const providerEvidence: Array<Partial<PrSummary>> = [
      { headSha: "abcdef1234567890" },
      { headRefName: "feat/x" },
      { baseRefName: "main" },
      { createdAt: NOW - DAY_MS },
      { mergedAt: NOW - HOUR_MS },
      { closedAt: NOW - HOUR_MS },
      { additions: 0 },
      { deletions: 0 },
      { changedFiles: 0 },
      { commitCount: 1 },
      { checksStillRunning: true },
      { checksAllSkipped: true },
      { failedCheckUrl: "https://github.com/pwrdrvr/PwrAgent/actions/runs/1" },
      { labels: [] },
      { commitShas: ["abcdef1234567890"] },
      { reviewState: "draft" },
      { mergeState: "mergeable" },
      { mergeState: "conflicting" },
      { checkState: "passing" },
      { checkState: "failing" },
      { lifecycleState: "merged" },
      { lifecycleState: "closed" },
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...providerEvidence),
        fc.option(fc.string({ minLength: 1, maxLength: 60 }), { nil: undefined }),
        (evidence, title) => {
          const pr = attachStubPr({ ...evidence, title });
          expect(isPrDetailsUnloaded(pr)).toBe(false);
        },
      ),
    );
    expect(isPrDetailsUnloaded(attachStubPr(), { checkedAt: NOW - 5_000 })).toBe(false);
  });
});

describe("resolvePrStatusCardNotice", () => {
  it("formats host labels for github.com and GitHub Enterprise hosts", () => {
    expect(formatOutageHostLabel("github.com")).toBe("GitHub");
    expect(formatOutageHostLabel("GitHub.COM")).toBe("GitHub");
    expect(formatOutageHostLabel("github.corp.example")).toBe("github.corp.example");
    expect(formatOutageLead("github.com", "unreachable")).toBe("Can't reach GitHub.");
    expect(formatOutageLead("github.com", "rate_limited")).toBe("GitHub is limiting requests.");
    expect(formatOutageLead("github.com", "server_error")).toBe("GitHub is returning errors.");
    expect(formatOutageLead("github.corp.example", "unreachable")).toBe(
      "Can't reach github.corp.example.",
    );
    expect(formatOutageLead("github.corp.example", "rate_limited")).toBe(
      "github.corp.example is limiting requests.",
    );
    expect(formatOutageLead("github.corp.example", "server_error")).toBe(
      "github.corp.example is returning errors.",
    );
  });

  it("property: enforces the complete outage/unloaded/terminal notice matrix", () => {
    const reasons: PullRequestHostOutageReason[] = ["unreachable", "rate_limited", "server_error"];
    fc.assert(
      fc.property(
        fc.constantFrom("github.com", "github.corp.example"),
        fc.constantFrom("loaded_open", "loaded_merged", "loaded_closed", "attach_stub", "url_stub"),
        fc.option(fc.constantFrom(...reasons), { nil: undefined }),
        fc.option(fc.integer({ min: 0, max: 5 * DAY_MS }), { nil: undefined }),
        (provider, shape, reason, ageMs) => {
          const outage: PullRequestHostOutage | undefined = reason
            ? { host: provider, reason, startedAt: NOW - 60_000 }
            : undefined;
          const pr =
            shape === "loaded_open"
              ? loadedPr({ provider })
              : shape === "loaded_merged"
                ? loadedPr({ provider, lifecycleState: "merged", state: "merged" })
                : shape === "loaded_closed"
                  ? loadedPr({ provider, lifecycleState: "closed", state: "closed" })
                  : shape === "attach_stub"
                    ? attachStubPr({ provider })
                    : urlStubPr({ provider });
          // A never-read stub has no live check timestamp.
          const checkedAt =
            shape === "attach_stub" || shape === "url_stub" || ageMs === undefined
              ? undefined
              : NOW - ageMs;
          const notice = resolvePrStatusCardNotice({ pr, outage, checkedAt, now: NOW });

          if (shape === "loaded_merged" || shape === "loaded_closed") {
            expect(notice).toBeUndefined();
            return;
          }
          if (shape === "attach_stub" || shape === "url_stub") {
            if (outage) {
              expect(notice).toEqual({
                kind: "outage",
                lead: formatOutageLead(provider, outage.reason),
                detail: "This PR's details haven't loaded yet.",
              });
            } else {
              expect(notice).toEqual({
                kind: "unloaded",
                detail: "This PR's details haven't loaded yet.",
              });
            }
            return;
          }
          // Loaded open PR
          if (!outage) {
            expect(notice).toBeUndefined();
          } else {
            expect(notice).toEqual({
              kind: "outage",
              lead: formatOutageLead(provider, outage.reason),
              detail:
                checkedAt !== undefined
                  ? `Last checked ${formatCheckedAge(checkedAt, NOW)}.`
                  : "This status may be out of date.",
            });
          }
        },
      ),
    );
  });
});
