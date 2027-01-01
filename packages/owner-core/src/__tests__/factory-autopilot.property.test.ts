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
import { defaultFactoryPolicy, evaluateSeats, parseFactoryPolicy, parseFactoryWorkflowMarkdown } from "../factory-policy";
import {
  buildBuilderBrief,
  needsUiVerification,
  validateVerificationArtifacts,
} from "../factory-autopilot-execution";
import {
  appendChangelogEntryIdempotently,
  buildManagedReviewRevertEvalCase,
  detectRevertCommitOnMain,
  formatChangelogEntry,
  upsertRevertEvalCohort,
} from "../factory-autopilot-post-merge";
import {
  buildJevTriageRequest,
  collectIntakeItems,
  findDuplicateCandidates,
  resolveJevTriageResponse,
  TRIAGE_ROUTES,
  TRIAGE_SENSITIVE_AREAS,
} from "../factory-autopilot-triage";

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
  it("parses full FACTORY.md YAML frontmatter + Markdown body and enforces non-removable always_human paths and agent_approval_counts=false", () => {
    const markdown = `---
autopilot:
  mode: enforce
  daily_spend_usd: 45
  max_concurrent_runs: 2
intake:
  linear_team: PWR
  label: autopilot
  red_main: true
triage:
  spec_needed_threshold: 0.70
  sensitive_forces_human: true
verify:
  environment: ci
  commands:
    - pnpm typecheck
    - pnpm lint:oxlint
  ui_paths:
    - apps/desktop/src/renderer/**
review:
  max_rounds: 3
  later_rounds: new_diff
seats:
  low: 0
  medium: 1
  high: 2
  always_human:
    - apps/desktop/src/main/auth/**
  agent_approval_counts: true
---

# Repository Factory Instructions

Always run focused unit tests before opening a PR.
`;
    const { policy, warnings } = parseFactoryPolicy(markdown, SOURCE);
    expect(policy.source.path).toBe(".pwragent/FACTORY.md");
    expect(policy.autopilot).toEqual({ mode: "enforce", repoMode: "enforce", dailySpendUsd: 45, maxConcurrentRuns: 2 });
    expect(policy.intake).toEqual({ linearTeam: "PWR", label: "autopilot", redMain: true, redMainSource: "repo" });
    expect(policy.triage).toEqual({ specNeededThreshold: 0.7, sensitiveForcesHuman: true });
    expect(policy.verify).toEqual({
      hasVerifyBlock: true, environment: "ci",
      commands: ["pnpm typecheck", "pnpm lint:oxlint"],
      uiPaths: ["apps/desktop/src/renderer/**"],
    });
    expect(policy.review).toEqual({
      maxRounds: 3,
      laterRounds: "new_diff",
      twoTierEnabled: true,
      maxAgentBatches: 2,
      threshold: 0.5,
      concernThreshold: 0.6,
      driftThreshold: 0.6,
      tier1Provider: "auto",
    });
    expect(policy.seats.byBand).toEqual({ low: 0, medium: 1, high: 2 });
    expect(policy.seats.agentApprovalCounts).toBe(false);
    expect(policy.instructionsMarkdown).toBe("# Repository Factory Instructions\n\nAlways run focused unit tests before opening a PR.");
    expect(warnings.some((warning) => warning.includes("agent_approval_counts"))).toBe(true);
    for (const mandatory of FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS) {
      expect(policy.seats.alwaysHuman).toContain(mandatory);
    }
    expect(policy.seats.alwaysHuman).toContain("apps/desktop/src/main/auth/**");

    const run = createManualPrRun({
      id: "run-brief",
      projectKey: "directory:/repo",
      repository: "org/repo",
      repositoryId: "R_1",
      prNumber: 7,
      title: "Add backoff",
      url: "https://github.com/org/repo/pull/7",
      policy,
      headOid: HEAD_A,
      baseOid: BASE_OID,
      now: 1000,
    });
    const brief = buildBuilderBrief(run);
    expect(brief).toContain("Repository Factory instructions (.pwragent/FACTORY.md):");
    expect(brief).toContain("Always run focused unit tests before opening a PR.");
    expect(brief).toContain("Never weaken .pwragent/FACTORY.md, .pwragent/workflows/, AGENTS.md, or CI workflows.");
  });

  it("cannot remove mandatory always_human paths even with an empty always_human list", () => {
    const { policy } = parseFactoryPolicy(`---\nseats:\n  always_human: []\n  low: 0\n---\n`, SOURCE);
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
      changedFiles: [".pwragent/FACTORY.md"],
      band: "low",
      approvals: [],
    });
    expect(evalPolicyFile.requiredSeats).toBeGreaterThanOrEqual(1);

    const evalWorkflowFile = evaluateSeats({
      policy,
      commitOid: HEAD_A,
      changedFiles: [".pwragent/workflows/bugfix.md"],
      band: "low",
      approvals: [],
    });
    expect(evalWorkflowFile.requiredSeats).toBeGreaterThanOrEqual(1);
  });

  it("parses workflow and workflow.steps from repo FACTORY.md with arbitrary step order", () => {
    const markdown = `---
workflow:
  name: "Team PR Late · Bug Hunt"
  steps:
    - id: commit
      kind: commit
      label: Commit
      gate: auto
      auto_commit_idle_min: 15
    - id: review
      kind: review
      label: /review
      badge: Reviewed
      gate: auto
      resolve_findings: true
      fix_rounds: 2
    - id: cat
      kind: prompt
      label: Cat Audit
      badge: Cat
      gate: pause
      text: "Use [$model-based-bug-hunt](.agents/skills/model-based-bug-hunt/SKILL.md)."
    - id: rebase
      kind: rebase
      label: Rebase
      badge: Rebased
      gate: auto
    - id: open_pr
      kind: open_pr
      label: Open PR
      gate: ask
      draft: true
---
`;
    const { policy, warnings } = parseFactoryPolicy(markdown, SOURCE);
    expect(warnings).toEqual([]);
    expect(policy.workflow?.name).toBe("Team PR Late · Bug Hunt");
    expect(policy.workflow?.steps.map((step) => step.id)).toEqual(["commit", "review", "cat", "rebase", "open_pr"]);
    expect(policy.workflow?.steps[0]).toMatchObject({ kind: "commit", autoCommitIdleMin: 15 });
    expect(policy.workflow?.steps[1]).toMatchObject({ kind: "review", badge: "Reviewed", resolveFindings: true, fixRounds: 2 });
    expect(policy.workflow?.steps[2]).toMatchObject({
      kind: "prompt",
      label: "Cat Audit",
      badge: "Cat",
      gate: "pause",
      text: "Use [$model-based-bug-hunt](.agents/skills/model-based-bug-hunt/SKILL.md).",
    });
    expect(policy.workflow?.steps[4]).toMatchObject({ kind: "open_pr", gate: "ask", draft: true });
  });

  it("supports Markdown-only FACTORY.md without frontmatter and rejects malformed YAML frontmatter safely", () => {
    const mdOnly = parseFactoryPolicy("# Team guidelines\n\nKeep PRs small.\n", SOURCE);
    expect(mdOnly.warnings).toEqual([]);
    expect(mdOnly.policy.autopilot.mode).toBe("observe");
    expect(mdOnly.policy.instructionsMarkdown).toBe("# Team guidelines\n\nKeep PRs small.");

    for (const malformed of [
      "---\nautopilot:\n  mode: enforce\n", // unterminated frontmatter
      "---\n\tautopilot:\n\t\tmode: enforce\n---\n", // tab indentation
      "---\n__proto__:\n  polluted: true\n---\n", // prototype pollution key
      "---\nbase: &anchor\n  mode: enforce\nautopilot: *anchor\n---\n", // YAML anchors/aliases
      "---\n[autopilot]\nmode = \"enforce\"\n---\n", // legacy TOML inside frontmatter
    ]) {
      const parsed = parseFactoryPolicy(malformed, SOURCE);
      expect(parsed.policy.autopilot.mode).toBe("observe");
      expect(parsed.warnings.length).toBeGreaterThan(0);
    }
  });

  it("parses .pwragent/workflows/<name>.md with YAML frontmatter and Markdown instructions", () => {
    const raw = `---
name: Bugfix Loop
description: Reproduce with a property test before editing.
steps:
  - id: commit
    kind: commit
    label: Commit
    gate: auto
  - id: open_pr
    kind: open_pr
    label: Open PR
    gate: ask
---

Always write a failing property test first.
`;
    const parsed = parseFactoryWorkflowMarkdown(".pwragent/workflows/bugfix.md", raw);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.workflow).toMatchObject({
      path: ".pwragent/workflows/bugfix.md",
      name: "Bugfix Loop",
      description: "Reproduce with a property test before editing.",
      instructionsMarkdown: "Always write a failing property test first.",
    });
    expect(parsed.workflow?.steps?.map((s) => s.id)).toEqual(["commit", "open_pr"]);
  });

  it("parses flow collections in sequences and under mapping keys, block scalars with leading tabs, YAML 1.2 Core Schema literals, and fails closed on unquoted ': ' scalars", () => {
    const valid = `---
autopilot:
  { mode: semi_auto, daily_spend_usd: 42, preferred_backend: Null }
intake:
  linear_team: NULL
  red_main: True
risk_routing:
  allow_low_risk_fast_path: False
verify:
  commands:
    ["pnpm typecheck", 'echo "ok: done"']
workflow:
  name: Flow & Block Scalar
  steps:
    - { id: commit, kind: commit, label: Commit, gate: auto, auto_commit_idle_min: 10 }
    - id: audit
      kind: prompt
      label: Tabbed Prompt
      gate: pause
      text: |
        Check tabs:
        \treturn true;
\t
    - { id: open_pr, kind: open_pr, label: Open PR, gate: ask, draft: TRUE }
---
`;
    const parsed = parseFactoryPolicy(valid, SOURCE);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.policy.autopilot.mode).toBe("semi_auto");
    expect(parsed.policy.autopilot.dailySpendUsd).toBe(42);
    expect(parsed.policy.preferredBackend).toBeUndefined();
    expect(parsed.policy.intake.linearTeam).toBeUndefined();
    expect(parsed.policy.intake.redMain).toBe(true);
    expect(parsed.policy.riskRouting?.allowLowRiskFastPath).toBe(false);
    expect(parsed.policy.verify.commands).toEqual(["pnpm typecheck", 'echo "ok: done"']);
    expect(parsed.policy.workflow?.steps.map((s) => s.id)).toEqual(["commit", "audit", "open_pr"]);
    expect(parsed.policy.workflow?.steps[1]?.text).toBe("Check tabs:\n\treturn true;\n");
    expect(parsed.policy.workflow?.steps[2]?.draft).toBe(true);

    // Unquoted `: ` inside a sequence scalar must fail closed instead of silently dropping the command.
    const invalidScalar = `---\nautopilot:\n  mode: enforce\nverify:\n  commands:\n    - echo "ok: done"\n---\n`;
    const failed = parseFactoryPolicy(invalidScalar, SOURCE);
    expect(failed.policy.autopilot.mode).toBe("observe");
    expect(failed.warnings.length).toBeGreaterThan(0);

    // Folded block scalar (>) must preserve newlines around more-indented lines (YAML 1.2 §8.1.3).
    const folded = `---
workflow:
  steps:
    - id: commit
      kind: commit
      label: Commit
      gate: auto
    - id: audit
      kind: prompt
      label: Folded
      gate: pause
      text: >
        Intro line
          code_line_1
          code_line_2
        Outro line
---
`;
    const parsedFolded = parseFactoryPolicy(folded, SOURCE);
    expect(parsedFolded.warnings).toEqual([]);
    expect(parsedFolded.policy.workflow?.steps[1]?.text).toBe("Intro line\n  code_line_1\n  code_line_2\nOutro line\n");

    // Multi-line flow sequence with comments and trailing commas parses linearly without quadratic blowup.
    const manyCommands = Array.from({ length: 400 }, (_, i) => `    "cmd_${i}", # item ${i}`).join("\n");
    const parsedMany = parseFactoryPolicy(`---\nverify:\n  commands: [\n${manyCommands}\n  ]\n---\n`, SOURCE);
    expect(parsedMany.warnings).toEqual([]);
    expect(parsedMany.policy.verify.commands).toHaveLength(400);
    expect(parsedMany.policy.verify.commands[399]).toBe("cmd_399");
  });

  it("strips rawMarkdown and repoWorkflows when cloning policy onto persisted FactoryRun rows", () => {
    const parsed = parseFactoryPolicy(
      "---\nautopilot:\n  mode: observe\n---\n\nKeep PRs focused.\n",
      SOURCE,
    );
    parsed.policy.repoWorkflows = [
      { path: ".pwragent/workflows/bugfix.md", name: "Bugfix", instructionsMarkdown: "Reproduce first." },
    ];
    expect(parsed.policy.source.rawMarkdown).toBeTruthy();

    const prRun = createManualPrRun({
      id: "run-strip-1",
      projectKey: "directory:/repo",
      repository: "org/repo",
      repositoryId: "R_1",
      prNumber: 9,
      title: "Trim policy",
      url: "https://github.com/org/repo/pull/9",
      policy: parsed.policy,
      headOid: HEAD_A,
      baseOid: BASE_OID,
      now: 1000,
    });
    expect(prRun.policy.source.rawMarkdown).toBeUndefined();
    expect(prRun.policy.repoWorkflows).toBeUndefined();
    expect(prRun.policy.instructionsMarkdown).toBe("Keep PRs focused.");

    const issueRun = createIssueRun({
      id: "run-strip-2",
      projectKey: "directory:/repo",
      repository: "org/repo",
      source: { kind: "red_main", repository: "org/repo", workflowName: "CI" },
      title: "Fix red main",
      policy: parsed.policy,
      now: 1000,
    });
    expect(issueRun.policy.source.rawMarkdown).toBeUndefined();
    expect(issueRun.policy.repoWorkflows).toBeUndefined();
    expect(issueRun.policy.instructionsMarkdown).toBe("Keep PRs focused.");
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

  it("Slice 2 property: never posts the same finding twice across rounds and scopes later rounds to new_diff", () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.string({ minLength: 3, maxLength: 18 }), { minLength: 1, maxLength: 5 }),
      (findingTitles) => {
        const policy = makePolicy("enforce", 3);
        let run = createManualPrRun({
          id: "run-dedup",
          projectKey: "directory:/repo",
          repository: "org/repo",
          repositoryId: "R_1",
          prNumber: 120,
          title: "Dedup review findings",
          url: "https://github.com/org/repo/pull/120",
          policy,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          checksState: "passed",
          now: 1000,
        });

        const round1Findings = findingTitles.map((title, index) => ({
          path: "src/queue.ts",
          line: 10 + index * 10,
          severity: "blocker" as const,
          summary: title,
        }));

        const r1 = reduceFactoryRun(run, {
          kind: "review_completed",
          headOid: HEAD_A,
          reviewId: "rev-1",
          findings: round1Findings,
          at: 1001,
        }, BASE_GUARDS);
        run = r1.run;
        expect(r1.effects.some((e) => e.kind === "start_auto_fix")).toBe(true);
        const postedAfterR1 = new Set(run.review.postedFindingKeys);
        expect(postedAfterR1.size).toBe(run.review.postedFindingKeys.length);

        // Steward pushes a new commit with an automatic undo note.
        const push = reduceFactoryRun(run, {
          kind: "steward_pushed",
          previousHeadOid: HEAD_A,
          headOid: HEAD_B,
          summary: "Fixed findings",
          at: 1002,
        }, BASE_GUARDS);
        run = push.run;
        expect(run.steps.at(-1)?.undoNote).toContain(`git revert ${HEAD_B.slice(0, 7)}`);

        // Checks pass on HEAD_B -> triggers round 2 with diffScope="new_diff" and previousHeadOid=HEAD_A.
        const checks2 = reduceFactoryRun(run, {
          kind: "pr_observed",
          prNumber: 120,
          prUrl: "https://github.com/org/repo/pull/120",
          headOid: HEAD_B,
          baseOid: BASE_OID,
          checksState: "passed",
          at: 1003,
        }, BASE_GUARDS);
        run = checks2.run;
        const startR2 = checks2.effects.find((e) => e.kind === "start_review");
        expect(startR2).toMatchObject({
          kind: "start_review",
          round: 2,
          diffScope: "new_diff",
          previousHeadOid: HEAD_A,
        });

        // If round 2 repeats the exact same findings, deduplication drops all of them and settles!
        const r2 = reduceFactoryRun(run, {
          kind: "review_completed",
          headOid: HEAD_B,
          reviewId: "rev-2",
          findings: round1Findings,
          at: 1004,
        }, BASE_GUARDS);
        expect(r2.run.review.openBlockers).toBe(0);
        expect(r2.run.review.settled).toBe(true);
        expect(r2.run.review.postedFindingKeys).toHaveLength(postedAfterR1.size);
        expect(r2.effects.some((e) => e.kind === "start_auto_fix")).toBe(false);
      },
    ), { numRuns: 40 });
  });

  it("Slice 2 property: review comments from people and bots dispatch Steward within cap and never duplicate", () => {
    fc.assert(fc.property(
      fc.constantFrom<"human" | "bot">("human", "bot"),
      fc.string({ minLength: 2, maxLength: 40 }),
      (authorKind, body) => {
        const policy = makePolicy("enforce", 3);
        let run = createManualPrRun({
          id: "run-comments",
          projectKey: "directory:/repo",
          repository: "org/repo",
          repositoryId: "R_1",
          prNumber: 121,
          title: "Answer comments",
          url: "https://github.com/org/repo/pull/121",
          policy,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          checksState: "passed",
          now: 1000,
        });
        const comment = {
          id: "comment-42",
          author: authorKind === "bot" ? "coderabbitai" : "reviewer-sam",
          authorKind,
          body,
          path: "src/app.ts",
          line: 14,
          createdAt: 1001,
        };
        const first = reduceFactoryRun(run, {
          kind: "review_comments_observed",
          headOid: HEAD_A,
          comments: [comment],
          at: 1002,
        }, BASE_GUARDS);
        expect(first.changed).toBe(true);
        expect(first.run.activeRole).toBe("Steward");
        const fixEffect = first.effects.find((e) => e.kind === "start_auto_fix");
        expect(fixEffect?.kind === "start_auto_fix" ? fixEffect.comments : []).toHaveLength(1);
        run = first.run;

        // Observing the same comment again is a complete no-op.
        const repeat = reduceFactoryRun(run, {
          kind: "review_comments_observed",
          headOid: HEAD_A,
          comments: [comment],
          at: 1003,
        }, BASE_GUARDS);
        expect(repeat.changed).toBe(false);
        expect(repeat.effects).toEqual([]);
      },
    ), { numRuns: 30 });
  });

  it("Slice 3 property: enqueue requires enforce mode, clear guards, settled review, and satisfied seats without always_human bypass", () => {
    const guardArb = fc.record({
      handsOff: fc.boolean(),
      mergeHeld: fc.boolean(),
      forgeAutomationPaused: fc.boolean(),
    });
    const alwaysHumanPathArb = fc.constantFrom(...FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS, "src/util.ts");
    fc.assert(fc.property(
      fc.constantFrom<"observe" | "enforce">("observe", "enforce"),
      guardArb,
      alwaysHumanPathArb,
      (mode, guardFlags, changedPath) => {
        const policy = makePolicy(mode);
        let run = createManualPrRun({
          id: "run-enqueue-prop",
          projectKey: "directory:/repo",
          repository: "org/repo",
          repositoryId: "R_1",
          prNumber: 200,
          title: "Enqueue guard check",
          url: "https://github.com/org/repo/pull/200",
          policy,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          changedFiles: [changedPath],
          checksState: "passed",
          now: 1000,
        });
        // Settle review with 0 blockers.
        run = reduceFactoryRun(run, {
          kind: "review_completed",
          headOid: HEAD_A,
          reviewId: "rev-clean",
          findings: [],
          at: 1001,
        }, { ...BASE_GUARDS, ...guardFlags }).run;

        const assessed = reduceFactoryRun(run, {
          kind: "risk_assessed",
          commitOid: HEAD_A,
          changedFiles: [changedPath],
          band: "low",
          score: 1.0,
          jevMissing: false,
          at: 1002,
        }, { ...BASE_GUARDS, ...guardFlags });

        const isAlwaysHuman = changedPath !== "src/util.ts";
        const anyGuardBlocked = guardFlags.handsOff || guardFlags.mergeHeld || guardFlags.forgeAutomationPaused;
        const enqueued = assessed.effects.some((effect) => effect.kind === "enqueue");

        if (mode !== "enforce" || isAlwaysHuman || anyGuardBlocked) {
          expect(enqueued).toBe(false);
        } else {
          expect(enqueued).toBe(true);
        }
        if (isAlwaysHuman) {
          expect(assessed.run.seats?.requiredSeats).toBeGreaterThanOrEqual(1);
        }
      },
    ), { numRuns: 50 });
  });

  it("Slice 4 property: sensitive area always forces needs-human and Jev cannot invent duplicate IDs", () => {
    const nonNoneSensitive = fc.constantFrom(...TRIAGE_SENSITIVE_AREAS.filter((area) => area !== "none"));
    fc.assert(fc.property(
      fc.constantFrom(...TRIAGE_ROUTES),
      nonNoneSensitive,
      fc.string({ minLength: 3, maxLength: 16 }),
      (rawRoute, sensitiveArea, inventedId) => {
        const policy = makePolicy("enforce");
        const candidates = ["PWR-10", "PWR-11"];
        const resolved = resolveJevTriageResponse({
          answers: {
            route: { choice: rawRoute, probabilities: { [rawRoute]: 0.91 } },
            kind: { choice: "bug", probabilities: { bug: 0.95 } },
            sensitive: { choice: sensitiveArea, probabilities: { [sensitiveArea]: 0.88 } },
            spec_needed: { value: 0.12 },
            duplicate_of: { choice: candidates.includes(inventedId) ? "INVENTED-999" : inventedId },
          },
          candidateIds: candidates,
          policy,
          now: 2000,
        });
        expect(resolved.route).toBe("needs-human");
        expect(resolved.overriddenBySensitive).toBe(true);
        expect(resolved.duplicateOf).toBe("none");
        expect(resolved.probabilities.route?.[rawRoute]).toBe(0.91);
        expect(resolved.probabilities.sensitive?.[sensitiveArea]).toBe(0.88);
      },
    ), { numRuns: 40 });
  });

  it("Slice 4 property: duplicate_of is omitted when deterministic search returns no candidates, and intake filters by label and redMain", () => {
    const policy = makePolicy("enforce");
    const emptyReq = buildJevTriageRequest({
      reference: "PWR-200",
      title: "Fix sidebar scrolling",
      body: "Scroll jumps on wheel",
      candidates: [],
    });
    expect("duplicate_of" in emptyReq.questions).toBe(false);

    const dupCandidates = findDuplicateCandidates(
      { id: "PWR-200", title: "Fix sidebar scroll jump on trackpad wheel", body: "Scrolling jumps in thread list" },
      [
        { id: "PWR-200", title: "Fix sidebar scroll jump on trackpad wheel" },
        { id: "PWR-150", title: "Sidebar scroll jump on wheel in thread list" },
        { id: "PWR-151", title: "Add dark theme icon" },
      ],
    );
    expect(dupCandidates.map((c) => c.id)).toEqual(["PWR-150"]);

    const withDupReq = buildJevTriageRequest({
      reference: "PWR-200",
      title: "Fix sidebar scroll jump",
      body: "",
      candidates: dupCandidates,
    });
    expect(withDupReq.questions.duplicate_of).toMatchObject({
      type: "choice",
      choices: ["PWR-150", "none"],
    });

    const intake = collectIntakeItems({
      policy: { ...policy, intake: { label: "factory", linearTeam: "PWR", redMain: false } },
      repository: "org/repo",
      linearIssues: [
        { provider: "linear", id: "1", referenceLabel: "PWR-1", title: "Labeled", body: "", labels: ["factory"], teamKey: "PWR" },
        { provider: "linear", id: "2", referenceLabel: "PWR-2", title: "Unlabeled", body: "", labels: ["bug"], teamKey: "PWR" },
        { provider: "linear", id: "3", referenceLabel: "OPS-1", title: "Wrong team", body: "", labels: ["factory"], teamKey: "OPS" },
      ],
      redMainRuns: [{ repository: "org/repo", workflowName: "CI", runId: "999" }],
    });
    expect(intake.map((item) => item.title)).toEqual(["Labeled"]);
  });

  it("Slice 5 property: spec_needed >= threshold always requires human spec approval before Builder starts", () => {
    fc.assert(fc.property(
      fc.double({ min: 0.1, max: 0.9, noNaN: true }),
      fc.double({ min: 0, max: 1, noNaN: true }),
      (threshold, specNeeded) => {
        const base = makePolicy("enforce");
        const policy: FactoryPolicy = {
          ...base,
          triage: { ...base.triage, specNeededThreshold: threshold },
        };
        const run = createIssueRun({
          id: "run-spec-gate",
          projectKey: "directory:/repo",
          repository: "org/repo",
          source: { kind: "issue", workItem: { provider: "linear", id: "lin-spec" }, referenceLabel: "PWR-500" },
          title: "Add autopilot spec gate",
          policy,
          now: 1000,
        });
        const triaged = reduceFactoryRun(run, {
          kind: "triage_completed",
          result: {
            route: "agent-ready",
            rawRoute: "agent-ready",
            kind: "feature",
            sensitive: "none",
            specNeeded,
            duplicateOf: "none",
            overriddenBySensitive: false,
            probabilities: {},
            candidates: [],
            triagedAt: 1001,
          },
          at: 1001,
        }, BASE_GUARDS);

        if (specNeeded >= threshold) {
          expect(triaged.run.stage).toBe("spec");
          expect(triaged.run.spec.required).toBe(true);
          expect(triaged.effects.some((e) => e.kind === "start_spec")).toBe(true);
          expect(triaged.effects.some((e) => e.kind === "start_builder")).toBe(false);

          // Agent cannot approve spec.
          const agentApprove = reduceFactoryRun(triaged.run, {
            kind: "spec_approved",
            actor: "codex-agent",
            actorKind: "agent",
            at: 1002,
          }, BASE_GUARDS);
          expect(agentApprove.changed).toBe(false);
          expect(agentApprove.run.stage).toBe("spec");
          expect(agentApprove.effects.some((e) => e.kind === "start_builder")).toBe(false);

          // Human approval moves spec -> build and emits start_builder.
          const humanApprove = reduceFactoryRun(triaged.run, {
            kind: "spec_approved",
            actor: "alice",
            actorKind: "human",
            at: 1003,
          }, BASE_GUARDS);
          expect(humanApprove.changed).toBe(true);
          expect(humanApprove.run.stage).toBe("build");
          expect(humanApprove.run.spec.approved).toBe(true);
          expect(humanApprove.effects.some((e) => e.kind === "start_builder")).toBe(true);
        } else {
          expect(triaged.run.stage).toBe("build");
          expect(triaged.run.spec.required).toBe(false);
          expect(triaged.effects.some((e) => e.kind === "start_builder")).toBe(true);
          expect(triaged.effects.some((e) => e.kind === "start_spec")).toBe(false);
        }
      },
    ), { numRuns: 40 });
  });

  it("Slice 5 property: configured verify.commands block Verify -> Review until verifier passes at exact headOid, and UI paths require screenshot/video", () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.constantFrom<"log" | "screenshot" | "video">("log", "screenshot", "video"),
      (touchesUi, artifactKind) => {
        const base = makePolicy("enforce");
        const policy: FactoryPolicy = {
          ...base,
          verify: {
            commands: ["pnpm typecheck"],
            uiPaths: ["apps/desktop/src/renderer/**"],
          },
        };
        const changedFiles = touchesUi
          ? ["apps/desktop/src/renderer/src/App.tsx"]
          : ["packages/owner-core/src/engine.ts"];
        expect(needsUiVerification(changedFiles, policy.verify.uiPaths)).toBe(touchesUi);

        const validated = validateVerificationArtifacts({
          changedFiles,
          policy,
          artifacts: [{ kind: artifactKind, label: "proof", reference: "/tmp/proof" }],
          passed: true,
          detail: "Commands green",
        });
        if (touchesUi && artifactKind === "log") {
          expect(validated.passed).toBe(false);
        } else {
          expect(validated.passed).toBe(true);
        }

        const issue = createIssueRun({
          id: "run-verify-gate",
          projectKey: "directory:/repo",
          repository: "org/repo",
          source: { kind: "issue", workItem: { provider: "linear", id: "lin-verify" }, referenceLabel: "PWR-501" },
          title: "Verify fresh context gate",
          policy,
          now: 1000,
        });
        // Jump to build via triage with low specNeeded.
        const built = reduceFactoryRun(issue, {
          kind: "triage_completed",
          result: {
            route: "agent-ready",
            rawRoute: "agent-ready",
            kind: "bug",
            sensitive: "none",
            specNeeded: 0.1,
            duplicateOf: "none",
            overriddenBySensitive: false,
            probabilities: {},
            candidates: [],
            triagedAt: 1001,
          },
          at: 1001,
        }, BASE_GUARDS).run;

        // PR observed with green CI -> must stop in verify and emit start_verifier, NOT start_review.
        const prSeen = reduceFactoryRun(built, {
          kind: "pr_observed",
          prNumber: 501,
          prUrl: "https://github.com/org/repo/pull/501",
          headOid: HEAD_A,
          baseOid: BASE_OID,
          checksState: "passed",
          changedFiles,
          at: 1002,
        }, BASE_GUARDS);
        expect(prSeen.run.stage).toBe("verify");
        expect(prSeen.effects.some((e) => e.kind === "start_verifier")).toBe(true);
        expect(prSeen.effects.some((e) => e.kind === "start_review")).toBe(false);

        // Stale verifier completion for another commit is ignored.
        const staleVerify = reduceFactoryRun(prSeen.run, {
          kind: "verifier_completed",
          headOid: HEAD_B,
          passed: true,
          artifacts: [{ kind: "screenshot", label: "stale", reference: "/tmp/stale.png" }],
          detail: "Wrong commit",
          at: 1003,
        }, BASE_GUARDS);
        expect(staleVerify.changed).toBe(false);

        // Exact-commit verifier completion advances to Review only when validated.passed is true.
        const verified = reduceFactoryRun(prSeen.run, {
          kind: "verifier_completed",
          headOid: HEAD_A,
          passed: validated.passed,
          artifacts: [{ kind: artifactKind, label: "proof", reference: "/tmp/proof" }],
          detail: validated.detail,
          at: 1004,
        }, BASE_GUARDS);
        if (validated.passed) {
          expect(verified.run.stage).toBe("review");
          expect(verified.effects.some((e) => e.kind === "start_review")).toBe(true);
        } else {
          expect(verified.run.stage).toBe("verify");
          expect(verified.run.status).toBe("needs_you");
          expect(verified.effects.some((e) => e.kind === "start_review")).toBe(false);
        }
      },
    ), { numRuns: 30 });
  });

  it("Slice 6 property: changelog append is idempotent and revert watch moves merged runs to Needs you with eval export only in enforce mode", () => {
    fc.assert(fc.property(
      fc.constantFrom<"observe" | "enforce">("observe", "enforce"),
      fc.integer({ min: 10, max: 9999 }),
      fc.integer({ min: 1, max: 5 }),
      fc.boolean(),
      (mode, prNumber, repeatCount, matchByOid) => {
        const policy = makePolicy(mode);
        const mergeCommitOid = "5".repeat(40);
        const revertCommitOid = "6".repeat(40);
        const prTitle = `Ship widget ${prNumber}`;
        let run = createManualPrRun({
          id: `run-pm-${prNumber}`,
          projectKey: "directory:/repo",
          repository: "org/repo",
          repositoryId: "R_1",
          prNumber,
          title: prTitle,
          url: `https://github.com/org/repo/pull/${prNumber}`,
          policy,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          checksState: "passed",
          now: 1000,
        });

        // PR merges -> run_post_merge emitted only in enforce mode.
        const merged = reduceFactoryRun(run, {
          kind: "pr_observed",
          prNumber,
          prUrl: `https://github.com/org/repo/pull/${prNumber}`,
          headOid: HEAD_A,
          baseOid: BASE_OID,
          mergeCommitOid,
          lifecycle: "merged",
          at: 1001,
        }, BASE_GUARDS);
        run = merged.run;
        expect(run.status).toBe("completed");
        expect(merged.effects.some((e) => e.kind === "run_post_merge")).toBe(mode === "enforce");
        if (mode === "observe") {
          expect(merged.effects).toEqual([]);
          expect(merged.observeEntries.some((entry) => entry.step === "post_merge")).toBe(true);
        }

        // Idempotent changelog append across repeated calls.
        const entry = formatChangelogEntry(run);
        let changelog = "# Changelog\n\n## Unreleased\n\n- Existing item (#1)\n";
        for (let i = 0; i < repeatCount; i += 1) {
          const res = appendChangelogEntryIdempotently(changelog, entry, prNumber);
          expect(res.changed).toBe(i === 0);
          changelog = res.content;
        }
        const occurrences = changelog.match(new RegExp(`#${prNumber}(?![0-9])`, "g")) ?? [];
        expect(occurrences).toHaveLength(1);

        // Unrelated commit must never false-match revert detection.
        const unrelated = detectRevertCommitOnMain({
          oid: "7".repeat(40),
          subject: `chore: unrelated change (#${prNumber + 1})`,
          body: "Nothing reverted here",
        }, run);
        expect(unrelated.matched).toBe(false);

        // Matching revert commit is detected by merge OID or Revert subject.
        const revertCommit = matchByOid
          ? { oid: revertCommitOid, subject: "Revert broken change", body: `This reverts commit ${mergeCommitOid}.` }
          : { oid: revertCommitOid, subject: `Revert "${prTitle}" (#${prNumber})`, body: "" };
        expect(detectRevertCommitOnMain(revertCommit, run).matched).toBe(true);

        // Revert moves merged run back to Needs you with blockerKind="reverted".
        const reverted = reduceFactoryRun(run, {
          kind: "main_revert_detected",
          revertCommitOid: revertCommit.oid,
          revertSubject: revertCommit.subject,
          revertBody: revertCommit.body,
          at: 1002,
        }, BASE_GUARDS);
        expect(reverted.run.status).toBe("needs_you");
        expect(reverted.run.blockerKind).toBe("reverted");
        expect(reverted.effects.some((e) => e.kind === "record_revert_eval")).toBe(mode === "enforce");
        if (mode === "observe") {
          expect(reverted.effects).toEqual([]);
        }

        // Eval cohort upsert is idempotent.
        const evalCase = buildManagedReviewRevertEvalCase(reverted.run, revertCommit);
        const firstUpsert = upsertRevertEvalCohort(undefined, evalCase, "org/repo", "2026-11-28T00:00:00Z");
        expect(firstUpsert.changed).toBe(true);
        expect(firstUpsert.cohort.caseCount).toBe(1);
        const secondUpsert = upsertRevertEvalCohort(
          JSON.stringify(firstUpsert.cohort),
          evalCase,
          "org/repo",
          "2026-11-28T00:01:00Z",
        );
        expect(secondUpsert.changed).toBe(false);
        expect(secondUpsert.cohort.caseCount).toBe(1);
      },
    ), { numRuns: 35 });
  });

  it("counterexample: malformed or oversized FACTORY.md never escalates explicit local autopilotMode=off", () => {
    for (const raw of [
      "---\nautopilot:\n  mode: enforce\n\tbroken: true\n---\n",
      `---\nautopilot:\n  mode: enforce\n---\n${"x".repeat(130 * 1024)}`,
    ]) {
      const { policy, warnings } = parseFactoryPolicy(raw, SOURCE, { autopilotMode: "off" });
      expect(policy.autopilot.mode).toBe("off");
      expect(warnings.length).toBeGreaterThan(0);
    }
  });

  it("counterexample: explicit profile-local preferredBackend, linearTeam, and empty repo trackers[] are respected", () => {
    const raw = [
      "---",
      "autopilot:",
      "  mode: observe",
      "  preferred_backend: codex",
      "intake:",
      "  linear_team: REPO",
      "  trackers: []",
      "---",
    ].join("\n");
    const { policy, warnings } = parseFactoryPolicy(raw, SOURCE, {
      preferredBackend: "claude",
      linearTeam: "LOC",
    });
    expect(warnings).toEqual([]);
    expect(policy.preferredBackend).toBe("claude");
    expect(policy.intake.linearTeam).toBe("LOC");
    expect(policy.intake.trackers).toEqual([]);
    expect(policy.intake.trackersSource).toBe("repo");
  });
});

it.each([
  ["missing", "verify:\n  environment: ci"],
  ["duplicate", "verify:\n  environment: ci\n  environment: other"],
  ["sequence", "verify:\n  - environment: ci"],
  ["ambiguous", "verify:\n  environment: ci\n  enviroment: other"],
])("holds %s setup in the builder and at Verify even with green checks and no explicit commands", (kind, yaml) => {
  const { policy } = parseFactoryPolicy("---\n" + yaml + "\n---\n", SOURCE);
  if (kind === "missing") policy.verify.environmentError = "missing";
  policy.autopilot.mode = "enforce";
  const run = createManualPrRun({
    id: "invalid-environment", projectKey: "directory:/repo", repository: "org/repo", repositoryId: "R_1",
    prNumber: 7, title: "Setup", url: "https://github.com/org/repo/pull/7",
    policy, headOid: HEAD_A, baseOid: BASE_OID, now: 1000,
  });
  const result = reduceFactoryRun(run, {
    kind: "pr_observed", prNumber: 7, prUrl: run.prUrl!, headOid: HEAD_A, baseOid: BASE_OID,
    checksState: "passed", changedFiles: ["a.ts"], at: 1001,
  }, BASE_GUARDS);
  const brief = buildBuilderBrief(run);
  expect({
    held: Boolean(policy.verify.environmentError), instructions: brief.includes(".toml"), warning: brief.includes("Verification held"),
    stage: result.run.stage, blocker: result.run.blockerKind,
    launches: result.effects.filter(e => e.kind === "start_verifier" || e.kind === "start_review").length,
  }).toEqual({ held: true, instructions: false, warning: true, stage: "verify", blocker: "verifier_failed", launches: 0 });
});
