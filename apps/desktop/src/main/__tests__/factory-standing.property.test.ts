import fc from "fast-check";
import { expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { createFactoryStandingWake } from "../factory/factory-standing-wake";
import { computePrStatusTransition } from "../pr-status/pr-transitions";
import { evaluateFactoryStandingAssessment } from "../factory/factory-standing";
import { FACTORY_PR_PRESET } from "../openai-decisions/factory-pr-assessment";

it("requires the exact selected provider and model and all three qualified answers in any order", () => {
  const policy = { provider: "jev", model: "accepted-model", preset: FACTORY_PR_PRESET } as const;
  fc.assert(fc.property(
    fc.record({
      provider: fc.constantFrom("jev", "openai", "local"),
      model: fc.constantFrom("accepted-model", "other-model"),
      impact: fc.constantFrom("limited", "severe", "unknown"),
      risk: fc.constantFrom("low", "high", "unknown"),
      score: fc.constantFrom(2.3, 2.5, 3),
      confidence: fc.constantFrom(0.79, 0.8, 1),
      remove: fc.constantFrom("none", "impact", "evidence_coverage", "regression_risk"),
      reverse: fc.boolean(),
      valid: fc.boolean(),
    }),
    ({ reverse, valid, ...sample }) => {
      const { provider, model, impact, risk, score, confidence, remove } = valid
        ? { provider: "jev", model: "accepted-model", impact: "limited", risk: "low", score: 2.5, confidence: 0.8, remove: "none" }
        : sample;
      const answers = [
        { name: "impact", type: "choice", choice: impact, confidence },
        { name: "evidence_coverage", type: "score", score, confidence },
        { name: "regression_risk", type: "choice", choice: risk, confidence },
      ].filter(({ name }) => name !== remove);
      if (reverse) answers.reverse();
      const eligible = provider === "jev" && model === "accepted-model" && impact === "limited"
        && risk === "low" && score >= 2.5 && confidence >= 0.8 && remove === "none";
      expect(evaluateFactoryStandingAssessment({ name: FACTORY_PR_PRESET, version: 1, provider, model, answers }, policy).passed)
        .toBe(eligible);
    },
  ));
});

it("rejects a routine summary without an owner decision response", () => {
  expect(evaluateFactoryStandingAssessment({ risk: "routine" }, {
    provider: "jev", model: "accepted-model", preset: FACTORY_PR_PRESET,
  }).passed).toBe(false);
});

it("reads one tracked identity per eligible transition and recovers the canonical head after restart", async () => {
  const key = "github.com/owner/repo#42";
  const head = "1".repeat(40);
  const moved = "2".repeat(40);
  await fc.assert(fc.asyncProperty(fc.array(
    fc.constantFrom("passing", "pending", "moved", "foreign", "restart", "lease"),
    { minLength: 1, maxLength: 24, size: "max" },
  ), async (steps) => {
    let leaseHeld = true;
    let lookups = 0;
    let canonical: PrSummary | undefined;
    const create = () => createFactoryStandingWake({
      leaseHeld: () => leaseHeld,
      hasPassingWake: (prKey, headOid) => {
        lookups++;
        return prKey === key && headOid === head;
      },
      readPrStatus: async () => canonical,
    });
    let wake = create();
    for (const step of steps) {
      const before = lookups;
      if (step === "restart") {
        wake = create();
      } else if (step === "lease") {
        leaseHeld = !leaseHeld;
      } else {
        const foreign = step === "foreign";
        const summary: PrSummary = {
          provider: foreign ? "gitlab.com" : "github.com", org: "owner", repo: "repo", number: 42,
          url: foreign ? "https://gitlab.com/owner/repo/-/merge_requests/42" : "https://github.com/owner/repo/pull/42",
          state: step === "pending" ? "pending" : "passing",
          headSha: step === "moved" ? moved : head,
        };
        if (!foreign) canonical = summary;
        const transition = computePrStatusTransition({ ...summary, state: "unknown" }, summary)!;
        wake.observe(transition);
        wake.observe(transition);
      }
      const eligible = leaseHeld && canonical?.state === "passing" && canonical.headSha === head;
      expect(await wake.headPassing({ prKey: key, headOid: head })).toBe(Boolean(eligible));
      const maxLookups = !leaseHeld ? 0 : step === "moved" ? 2 : step === "passing" ? 1 : 0;
      expect(lookups - before).toBeLessThanOrEqual(maxLookups);
    }
  }));
});
