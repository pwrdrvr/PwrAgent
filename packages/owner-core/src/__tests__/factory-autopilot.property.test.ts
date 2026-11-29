import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
  type FactoryPolicy,
  type FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import {
  createIssueRun,
  createManualPrRun,
  reduceFactoryRun,
  type FactoryAutopilotGuardState,
  type FactoryRunEvent,
} from "../factory-autopilot-engine";
import { defaultFactoryPolicy, evaluateSeats, parseFactoryPolicy } from "../factory-policy";

const SOURCE = {
  ref: "refs/remotes/origin/main",
  commitOid: "a".repeat(40),
  found: true,
} as const;

const HEAD_A = "1".repeat(40);
const HEAD_B = "2".repeat(40);
const HEAD_C = "3".repeat(40);
const BASE_OID = "9".repeat(40);

const BASE_GUARDS: FactoryAutopilotGuardState = {
  todaySpendUsd: 0,
  activeRunCount: 0,
};

function makePolicy(mode: FactoryPolicy["autopilot"]["mode"], maxRounds = 3): FactoryPolicy {
  const base = defaultFactoryPolicy(SOURCE);
  return {
    ...base,
    autopilot: { ...base.autopilot, mode },
    review: { ...base.review, maxRounds },
  };
}

describe("parseFactoryPolicy", () => {
  it("parses full factory.toml and enforces non-removable always_human paths and agent_approval_counts=false", () => {
    const toml = `
[autopilot]
mode = "enforce"
daily_spend_usd = 45
max_concurrent_runs = 2

[intake]
linear_team = "PWR"
label = "autopilot"
red_main = true

[triage]
spec_needed_threshold = 0.70
sensitive_forces_human = true

[verify]
commands = ["pnpm typecheck", "pnpm lint:oxlint"]
ui_paths = ["apps/desktop/src/renderer/**"]

[review]
max_rounds = 3
later_rounds = "new_diff"

[seats]
low = 0
medium = 1
high = 2
always_human = ["apps/desktop/src/main/auth/**"]
agent_approval_counts = true
`;
    const { policy, warnings } = parseFactoryPolicy(toml, SOURCE);
    expect(policy.autopilot).toEqual({ mode: "enforce", dailySpendUsd: 45, maxConcurrentRuns: 2 });
    expect(policy.intake).toEqual({ linearTeam: "PWR", label: "autopilot", redMain: true });
    expect(policy.triage).toEqual({ specNeededThreshold: 0.7, sensitiveForcesHuman: true });
    expect(policy.verify).toEqual({
      commands: ["pnpm typecheck", "pnpm lint:oxlint"],
      uiPaths: ["apps/desktop/src/renderer/**"],
    });
    expect(policy.review).toEqual({ maxRounds: 3, laterRounds: "new_diff" });
    expect(policy.seats.byBand).toEqual({ low: 0, medium: 1, high: 2 });
    expect(policy.seats.agentApprovalCounts).toBe(false);
    expect(warnings.some((warning) => warning.includes("agent_approval_counts"))).toBe(true);
    for (const mandatory of FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS) {
      expect(policy.seats.alwaysHuman).toContain(mandatory);
    }
    expect(policy.seats.alwaysHuman).toContain("apps/desktop/src/main/auth/**");
  });

  it("cannot remove mandatory always_human paths even with an empty always_human list", () => {
    const { policy } = parseFactoryPolicy(`[seats]\nalways_human = []\nlow = 0\n`, SOURCE);
    const evalAgents = evaluateSeats({
      policy,
      commitOid: HEAD_A,
      changedFiles: ["AGENTS.md"],
      band: "low",
      approvals: [],
    });
    expect(evalAgents.requiredSeats).toBeGreaterThanOrEqual(1);
    expect(evalAgents.alwaysHumanMatches).toEqual(["AGENTS.md"]);

    const evalPolicyFile = evaluateSeats({
      policy,
      commitOid: HEAD_A,
      changedFiles: [".pwragent/factory.toml"],
      band: "low",
      approvals: [],
    });
    expect(evalPolicyFile.requiredSeats).toBeGreaterThanOrEqual(1);
  });

  it("uses stricter seat count when Jev is missing", () => {
    const policy = defaultFactoryPolicy(SOURCE);
    const missingLow = evaluateSeats({
      policy,
      commitOid: HEAD_A,
      changedFiles: ["packages/shared/src/foo.ts"],
      band: "low",
      jevMissing: true,
      approvals: [],
    });
    expect(missingLow.requiredSeats).toBe(2);

    const missingSensitive = evaluateSeats({
      policy,
      commitOid: HEAD_A,
      changedFiles: ["apps/desktop/src/main/auth/oauth.ts"],
      band: "low",
      jevMissing: true,
      sensitiveMatches: [{ path: "apps/desktop/src/main/auth/oauth.ts", kind: "auth" }],
      approvals: [],
    });
    expect(missingSensitive.requiredSeats).toBe(2);
  });
});

describe("FactoryAutopilotEngine model properties", () => {
  const stageArb = fc.constantFrom<FactoryRun["stage"]>("triage", "spec", "build", "verify", "review", "land");
  const modeArb = fc.constantFrom<FactoryPolicy["autopilot"]["mode"]>("off", "observe", "enforce");

  it("Property 1: no advance without evidence — agent_claimed_done never moves a run or emits effects", () => {
    fc.assert(fc.property(modeArb, stageArb, fc.string({ maxLength: 60 }), (mode, claimedStage, message) => {
      const policy = makePolicy(mode);
      const run = createManualPrRun({
        id: "run-1",
        projectKey: "directory:/repo",
        repository: "org/repo",
        repositoryId: "R_1",
        prNumber: 12,
        title: "Fix queue",
        url: "https://github.com/org/repo/pull/12",
        policy,
        headOid: HEAD_A,
        baseOid: BASE_OID,
        now: 1000,
      });
      const result = reduceFactoryRun(run, { kind: "agent_claimed_done", stage: claimedStage, message }, BASE_GUARDS);
      expect(result.changed).toBe(false);
      expect(result.run).toBe(run);
      expect(result.effects).toEqual([]);
      expect(result.observeEntries).toEqual([]);
    }), { numRuns: 50 });
  });

  it("Property 2: seats are never filled by an agent approval", () => {
    const actorArb = fc.string({ minLength: 1, maxLength: 20 });
    const bandArb = fc.constantFrom<"medium" | "high">("medium", "high");
    fc.assert(fc.property(
      bandArb,
      fc.array(actorArb, { minLength: 1, maxLength: 6 }),
      (band, agentActors) => {
        const policy = makePolicy("enforce");
        let run = createManualPrRun({
          id: "run-seats",
          projectKey: "directory:/repo",
          repository: "org/repo",
          repositoryId: "R_1",
          prNumber: 77,
          title: "Medium risk change",
          url: "https://github.com/org/repo/pull/77",
          policy,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          checksState: "passed",
          now: 1000,
        });
        run = reduceFactoryRun(run, {
          kind: "risk_assessed",
          commitOid: HEAD_A,
          band,
          score: band === "high" ? 2.5 : 1.7,
          at: 1001,
        }, BASE_GUARDS).run;
        for (let i = 0; i < agentActors.length; i += 1) {
          const res = reduceFactoryRun(run, {
            kind: "approval_recorded",
            approval: {
              actor: agentActors[i]!,
              actorKind: "agent",
              commitOid: HEAD_A,
              directedRun: false,
              approvedAt: 1002 + i,
              source: "github",
            },
            at: 1002 + i,
          }, BASE_GUARDS);
          run = res.run;
          expect(res.effects.some((effect) => effect.kind === "enqueue")).toBe(false);
          expect(run.seats?.filledSeats ?? 0).toBe(0);
          expect(run.seats?.satisfied).toBe(false);
        }
      },
    ), { numRuns: 50 });
  });

  it("Property 3: an approval never outlives its commit", () => {
    const commitSequenceArb = fc.tuple(
      fc.constantFrom(HEAD_A, HEAD_B),
      fc.constantFrom(HEAD_B, HEAD_C),
    ).filter(([first, second]) => first !== second);

    fc.assert(fc.property(commitSequenceArb, fc.boolean(), ([firstHead, nextHead], viaStewardPush) => {
      const policy = makePolicy("enforce");
      let run = createManualPrRun({
        id: "run-commit-scope",
        projectKey: "directory:/repo",
        repository: "org/repo",
        repositoryId: "R_1",
        prNumber: 88,
        title: "Commit scoped approval",
        url: "https://github.com/org/repo/pull/88",
        policy,
        headOid: firstHead,
        baseOid: BASE_OID,
        checksState: "passed",
        now: 1000,
      });
      run = reduceFactoryRun(run, {
        kind: "risk_assessed",
        commitOid: firstHead,
        band: "medium",
        score: 1.8,
        at: 1001,
      }, BASE_GUARDS).run;
      run = reduceFactoryRun(run, {
        kind: "approval_recorded",
        approval: {
          actor: "reviewer-alice",
          actorKind: "human",
          commitOid: firstHead,
          approvedAt: 1002,
          source: "github",
        },
        at: 1002,
      }, BASE_GUARDS).run;
      expect(run.seats?.filledSeats).toBe(1);
      expect(run.seats?.satisfied).toBe(true);

      const moveEvent: FactoryRunEvent = viaStewardPush
        ? {
          kind: "steward_pushed",
          previousHeadOid: firstHead,
          headOid: nextHead,
          summary: "Address review feedback",
          undoNote: `git revert ${nextHead.slice(0, 7)}`,
          at: 1003,
        }
        : {
          kind: "pr_observed",
          prNumber: 88,
          prUrl: "https://github.com/org/repo/pull/88",
          headOid: nextHead,
          baseOid: BASE_OID,
          checksState: "passed",
          at: 1003,
        };
      const moved = reduceFactoryRun(run, moveEvent, BASE_GUARDS);
      expect(moved.run.seats?.commitOid).toBe(nextHead);
      expect(moved.run.seats?.filledSeats).toBe(0);
      expect(moved.run.seats?.satisfied).toBe(false);
      expect(moved.effects.some((effect) => effect.kind === "enqueue")).toBe(false);
    }), { numRuns: 40 });
  });

  it("Property 4: the review round cap holds across arbitrary blocker and steward-push sequences", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 3 }),
      fc.integer({ min: 1, max: 7 }),
      (maxRounds, attempts) => {
        const policy = makePolicy("enforce", maxRounds);
        let run = createManualPrRun({
          id: "run-round-cap",
          projectKey: "directory:/repo",
          repository: "org/repo",
          repositoryId: "R_1",
          prNumber: 99,
          title: "Bounded review loop",
          url: "https://github.com/org/repo/pull/99",
          policy,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          checksState: "passed",
          now: 1000,
        });
        let time = 1001;
        let currentHead = HEAD_A;
        for (let i = 0; i < attempts; i += 1) {
          const reviewRes = reduceFactoryRun(run, {
            kind: "review_completed",
            headOid: currentHead,
            reviewId: `rev-${i}`,
            findings: [{ key: `finding-${i}`, severity: "blocker", summary: `Issue ${i}` }],
            at: ++time,
          }, BASE_GUARDS);
          run = reviewRes.run;
          for (const effect of reviewRes.effects) {
            if (effect.kind === "start_review" || effect.kind === "start_auto_fix") {
              expect(effect.round).toBeLessThanOrEqual(maxRounds);
            }
          }
          if (i + 1 >= maxRounds) {
            expect(run.review.roundCapHit).toBe(true);
            expect(run.status).toBe("needs_you");
            expect(reviewRes.effects.some((effect) => effect.kind === "start_auto_fix")).toBe(false);
            break;
          }
          const nextHead = String(i + 2).padStart(40, "a");
          const pushRes = reduceFactoryRun(run, {
            kind: "steward_pushed",
            previousHeadOid: currentHead,
            headOid: nextHead,
            summary: `Fix round ${i + 1}`,
            undoNote: `git revert ${nextHead.slice(0, 7)}`,
            at: ++time,
          }, BASE_GUARDS);
          run = pushRes.run;
          currentHead = nextHead;
          const obsRes = reduceFactoryRun(run, {
            kind: "pr_observed",
            prNumber: 99,
            prUrl: "https://github.com/org/repo/pull/99",
            headOid: nextHead,
            baseOid: BASE_OID,
            checksState: "passed",
            at: ++time,
          }, BASE_GUARDS);
          run = obsRes.run;
          for (const effect of obsRes.effects) {
            if (effect.kind === "start_review") {
              expect(effect.round).toBeLessThanOrEqual(maxRounds);
              expect(effect.diffScope).toBe("new_diff");
            }
          }
        }
        expect(run.review.round).toBeLessThanOrEqual(maxRounds);
      },
    ), { numRuns: 40 });
  });

  it("Property 5: observe mode and off mode never emit side effects under arbitrary event sequences", () => {
    const eventArb: fc.Arbitrary<FactoryRunEvent> = fc.oneof(
      fc.constant<FactoryRunEvent>({
        kind: "triage_completed",
        result: {
          route: "agent-ready",
          rawRoute: "agent-ready",
          kind: "bug",
          sensitive: "none",
          specNeeded: 0.2,
          duplicateOf: "none",
          overriddenBySensitive: false,
          probabilities: {},
          candidates: [],
          triagedAt: 1001,
        },
        at: 1001,
      }),
      fc.constant<FactoryRunEvent>({
        kind: "pr_observed",
        prNumber: 42,
        prUrl: "https://github.com/org/repo/pull/42",
        headOid: HEAD_A,
        baseOid: BASE_OID,
        checksState: "passed",
        firstParty: true,
        draft: false,
        lifecycle: "open",
        at: 1002,
      }),
      fc.constant<FactoryRunEvent>({
        kind: "review_completed",
        headOid: HEAD_A,
        reviewId: "rev-1",
        findings: [],
        at: 1003,
      }),
      fc.constant<FactoryRunEvent>({
        kind: "risk_assessed",
        commitOid: HEAD_A,
        band: "low",
        score: 1.1,
        at: 1004,
      }),
      fc.constant<FactoryRunEvent>({
        kind: "agent_claimed_done",
        stage: "land",
        message: "Ship it",
      }),
    );

    fc.assert(fc.property(
      fc.constantFrom<"off" | "observe">("off", "observe"),
      fc.array(eventArb, { minLength: 1, maxLength: 10 }),
      (mode, events) => {
        const policy = makePolicy(mode);
        let run = createIssueRun({
          id: "run-observe",
          projectKey: "directory:/repo",
          repository: "org/repo",
          source: {
            kind: "issue",
            workItem: { provider: "linear", id: "PWR-101" },
            referenceLabel: "PWR-101",
          },
          title: "Check observe mode",
          policy,
          now: 1000,
        });
        for (const event of events) {
          const result = reduceFactoryRun(run, event, BASE_GUARDS);
          expect(result.effects).toEqual([]);
          run = result.run;
        }
      },
    ), { numRuns: 60 });
  });

  it("pauses in Needs you when daily spend cap or concurrency cap is reached", () => {
    const policy = makePolicy("enforce");
    const run = createManualPrRun({
      id: "run-cap",
      projectKey: "directory:/repo",
      repository: "org/repo",
      repositoryId: "R_1",
      prNumber: 50,
      title: "Spend cap test",
      url: "https://github.com/org/repo/pull/50",
      policy,
      headOid: HEAD_A,
      baseOid: BASE_OID,
      checksState: "pending",
      now: 1000,
    });
    const hitSpend = reduceFactoryRun(run, {
      kind: "pr_observed",
      prNumber: 50,
      prUrl: "https://github.com/org/repo/pull/50",
      headOid: HEAD_A,
      baseOid: BASE_OID,
      checksState: "passed",
      at: 1001,
    }, { todaySpendUsd: policy.autopilot.dailySpendUsd, activeRunCount: 0 });
    expect(hitSpend.effects).toEqual([]);
    expect(hitSpend.run.status).toBe("needs_you");
    expect(hitSpend.run.blockerKind).toBe("spend_cap");

    const hitConcurrency = reduceFactoryRun(run, {
      kind: "pr_observed",
      prNumber: 50,
      prUrl: "https://github.com/org/repo/pull/50",
      headOid: HEAD_A,
      baseOid: BASE_OID,
      checksState: "passed",
      at: 1001,
    }, { todaySpendUsd: 0, activeRunCount: 3 });
    expect(hitConcurrency.effects).toEqual([]);
    expect(hitConcurrency.run.status).toBe("needs_you");
    expect(hitConcurrency.run.blockerKind).toBe("concurrency_cap");
  });
});
