import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadSearchUnavailableScope } from "@pwragent/shared/contracts/thread-search";
import { isCoverageComplete, summarizeThreadSearchCoverage } from "../thread-search-coverage";

const PARTIAL: ThreadSearchUnavailableScope = {
  scope: "provider_content", reason: "not_indexed", message: "Checked messages in at most 50 threads",
};

// The entries owners send: one per machine that failed, one per transcript
// that could not be read, and one per machine for each limit on coverage.
const scopeArbitrary: fc.Arbitrary<ThreadSearchUnavailableScope> = fc.oneof(
  fc.record({
    scope: fc.constant("provider_content" as const),
    reason: fc.constant("error" as const),
    message: fc.constantFrom("Old Mac: Offline", "Mini: The search did not finish in time."),
  }),
  fc.record({
    scope: fc.constant("provider_content" as const),
    backend: fc.constantFrom("codex" as const, "claude" as const),
    reason: fc.constant("error" as const),
    message: fc.constantFrom("Timed out", "Session not found"),
  }),
  fc.constant(PARTIAL),
  fc.record({
    scope: fc.constant("provider_content" as const),
    reason: fc.constantFrom("unsupported" as const, "disabled" as const, "not_configured" as const),
    message: fc.constant("Not available"),
  }),
  fc.record({
    scope: fc.constant("semantic" as const),
    reason: fc.constantFrom("unsupported" as const, "disabled" as const, "not_configured" as const),
    message: fc.constant("Semantic search is off"),
  }),
);

describe("summarizeThreadSearchCoverage", () => {
  it("accounts for every failure once, in any arrival order", () => {
    fc.assert(fc.property(
      fc.array(scopeArbitrary, { maxLength: 60, size: "max" }).chain((scopes) =>
        fc.tuple(fc.constant(scopes), fc.shuffledSubarray(scopes, { minLength: scopes.length }))),
      ([scopes, reordered]) => {
        const coverage = summarizeThreadSearchCoverage(scopes);
        const errors = scopes.filter((scope) => scope.reason === "error");
        const grouped = coverage.threadReadFailures.reduce((sum, failure) => sum + failure.count, 0);

        expect(coverage.machineFailures.length + grouped).toBe(errors.length);
        expect(coverage.threadReadFailureCount).toBe(grouped);
        // Two providers times two reasons: entries never outgrow the causes.
        expect(coverage.threadReadFailures.length).toBeLessThanOrEqual(4);

        const again = summarizeThreadSearchCoverage(reordered);
        const ordered = (value: typeof coverage) => ({
          ...value,
          machineFailures: value.machineFailures.toSorted(),
          threadReadFailures: value.threadReadFailures
            .map((failure) => JSON.stringify(failure)).toSorted(),
        });
        expect(ordered(again)).toEqual(ordered(coverage));
      },
    ));
  });

  it("calls coverage complete only when nothing but semantic search was off", () => {
    fc.assert(fc.property(fc.array(scopeArbitrary, { maxLength: 4 }), (scopes) => {
      expect(isCoverageComplete(summarizeThreadSearchCoverage(scopes)))
        .toBe(scopes.every((scope) => scope.scope === "semantic"));
    }));
  });
});
