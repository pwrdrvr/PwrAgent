import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { autoMergeCallout, capMeterCells, deliveryLoopSafeguardIssues } from "../FactoryDeliveryLoopSafeguards";

const MAX_METER_CELLS = 25;

describe("capMeterCells", () => {
  it("never overflows, and shows unused as empty, exhausted as full, partial as neither", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 0, max: 250 }),
        fc.integer({ min: 0, max: 250 }),
        (cap, used, refunded) => {
          const meter = capMeterCells(used, cap, refunded);
          expect(meter.cellCount).toBe(Math.min(cap, MAX_METER_CELLS));
          expect(meter.filled).toBeGreaterThanOrEqual(0);
          expect(meter.refunded).toBeGreaterThanOrEqual(0);
          expect(meter.filled + meter.refunded).toBeLessThanOrEqual(meter.cellCount);
          if (used === 0) expect(meter.filled).toBe(0);
          if (used >= cap) expect(meter.filled).toBe(meter.cellCount);
          if (used > 0 && used < cap) {
            expect(meter.filled).toBeGreaterThan(0);
            expect(meter.filled).toBeLessThan(meter.cellCount);
          }
          if (refunded > 0 && meter.filled < meter.cellCount) {
            expect(meter.refunded).toBeGreaterThan(0);
          }
          if (cap <= MAX_METER_CELLS) {
            expect(meter.filled).toBe(Math.min(used, cap));
          }
        },
      ),
    );
  });

  it("keeps the 25-of-100 example: 6 filled, 3 refunded", () => {
    expect(capMeterCells(25, 100, 10)).toEqual({ cellCount: 25, filled: 6, refunded: 3 });
  });
});

const issueArbitrary = fc.record({
  state: fc.constantFrom("backlog", "todo", "in_progress", "pending_ci", "requires_human", "done"),
  disarmed: fc.boolean(),
  hasPr: fc.boolean(),
  total: fc.integer({ min: 0, max: 3 }),
});

function buildIssues(
  specs: readonly { state: string; disarmed: boolean; hasPr: boolean; total: number }[],
): FactoryDeliveryLoopIssueInput[] {
  return specs.map((spec, index) => ({
    id: `iss-${index}`,
    key: `AST-${index}`,
    title: `Issue ${index}`,
    state: spec.state as FactoryDeliveryLoopIssueInput["state"],
    labels: [],
    updatedAt: 0,
    blockedBy: [],
    preflightStatus: "posted",
    autoMergeDisarmed: spec.disarmed
      ? { prNumber: index, currentHeadOid: "0".repeat(40), reason: "fix", disarmedAt: 0 }
      : undefined,
    pr: spec.hasPr ? ({ number: index } as FactoryDeliveryLoopIssueInput["pr"]) : undefined,
    attempts: { ...createEmptyDeliveryLoopAttempts(), total: spec.total },
  }));
}

describe("deliveryLoopSafeguardIssues", () => {
  it("keeps exactly the issues with something to show, escalated then disarmed, otherwise in input order", () => {
    fc.assert(
      fc.property(fc.array(issueArbitrary, { maxLength: 12 }), (specs) => {
        const issues = buildIssues(specs);
        const result = deliveryLoopSafeguardIssues(issues);
        const rank = (issue: FactoryDeliveryLoopIssueInput) => (
          issue.state === "requires_human" ? 0 : issue.autoMergeDisarmed ? 1 : 2
        );
        const expected = issues
          .filter((issue) => (
            issue.state === "requires_human"
            || Boolean(issue.autoMergeDisarmed)
            || Boolean(issue.pr)
            || issue.attempts.total > 0
          ))
          .sort((a, b) => rank(a) - rank(b));
        expect(result.map((issue) => issue.id)).toEqual(expected.map((issue) => issue.id));
      }),
    );
  });
});

describe("autoMergeCallout", () => {
  const persisted = { prNumber: 428, currentHeadOid: "a".repeat(40), reason: "fix", disarmedAt: 1 };
  const plannedDisarm = { prNumber: 428, currentHeadOid: "b".repeat(40), reason: "fix", disarmedAt: 2 };
  const cases = [false, true].flatMap((hasPersisted) => [false, true].flatMap((hasPlanned) => (
    [false, true].flatMap((dryRun) => [false, true].map((prArmed) => ({ hasPersisted, hasPlanned, dryRun, prArmed })))
  )));

  it.each(cases)(
    "claims a disarm only from persisted state (persisted=$hasPersisted planned=$hasPlanned dryRun=$dryRun armed=$prArmed)",
    ({ hasPersisted, hasPlanned, dryRun, prArmed }) => {
      const [issue] = buildIssues([{ state: "pending_ci", disarmed: false, hasPr: true, total: 1 }]);
      const subject: FactoryDeliveryLoopIssueInput = {
        ...issue!,
        autoMergeDisarmed: hasPersisted ? persisted : undefined,
        pr: { number: 428, headOid: "c".repeat(40), autoMergeArmed: prArmed } as FactoryDeliveryLoopIssueInput["pr"],
      };
      const callout = autoMergeCallout(subject, hasPlanned ? { autoMergeDisarmed: plannedDisarm } : undefined, dryRun);

      // Done is claimed exactly when the runtime persisted the disarm, and it names that disarm.
      expect(callout.kind === "disarmed").toBe(hasPersisted);
      if (callout.kind === "disarmed") expect(callout.disarm).toBe(persisted);
      // A planned disarm is only ever described as what a dry run would do.
      expect(callout.kind === "dry_run_disarm").toBe(!hasPersisted && hasPlanned && dryRun);
      // The PR's real armed state shows whenever no disarm statement replaces it.
      expect(callout.kind === "armed").toBe(prArmed && !hasPersisted && !(hasPlanned && dryRun));
    },
  );
});
