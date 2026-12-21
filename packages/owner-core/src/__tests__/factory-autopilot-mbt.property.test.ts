import { factoryAgentRunActivity } from "@pwragent/shared/factory-proof";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FactoryObserveEntry,
  FactoryPolicy,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import {
  evaluateClientAutoMergeReadiness,
  FactoryAutopilotEngine,
  type FactoryAutopilotSideEffect,
  type FactoryAutopilotStore,
  type FactoryRunEvent,
} from "../factory-autopilot-engine";
import { defaultFactoryPolicy } from "../factory-policy";

class InMemoryFactoryAutopilotStore implements FactoryAutopilotStore {
  private readonly runs = new Map<string, FactoryRun>();
  private readonly observe = new Map<string, FactoryObserveEntry>();

  readRun(projectKey: string, runId: string): FactoryRun | undefined {
    const run = this.runs.get(`${projectKey}::${runId}`);
    return run ? structuredClone(run) : undefined;
  }

  readRunBySource(projectKey: string, sourceKey: string): FactoryRun | undefined {
    for (const run of this.runs.values()) {
      if (run.projectKey === projectKey && run.sourceKey === sourceKey) {
        return structuredClone(run);
      }
    }
    return undefined;
  }

  listRuns(projectKey: string, limit = 100): FactoryRun[] {
    return [...this.runs.values()]
      .filter((run) => run.projectKey === projectKey)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }

  listRunsByPrNumber(prNumber: number, limit = 50): FactoryRun[] {
    return [...this.runs.values()]
      .filter((run) => run.prNumber === prNumber)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }

  saveRunAndObserveEntries(
    previousRevision: number | undefined,
    nextRun: FactoryRun,
    newObserveEntries: readonly FactoryObserveEntry[],
  ): void {
    const key = `${nextRun.projectKey}::${nextRun.id}`;
    const existing = this.runs.get(key);
    if (previousRevision !== undefined && existing && existing.revision !== previousRevision) {
      throw new Error(`Revision conflict for ${nextRun.id}`);
    }
    this.runs.set(key, structuredClone(nextRun));
    for (const entry of newObserveEntries) {
      const obsKey = `${entry.projectKey}::${entry.runId}::${entry.dedupKey}`;
      if (!this.observe.has(obsKey)) {
        this.observe.set(obsKey, structuredClone(entry));
      }
    }
  }

  listObserveEntries(projectKey: string, sinceMs: number, limit = 200): FactoryObserveEntry[] {
    return [...this.observe.values()]
      .filter((entry) => entry.projectKey === projectKey && entry.createdAt >= sinceMs)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((entry) => structuredClone(entry));
  }

  resolveObserveEntry(
    projectKey: string,
    entryId: string,
    outcome: { personAction: string; agreed: boolean; reverted?: boolean; resolvedAt: number },
  ): FactoryObserveEntry | undefined {
    for (const [key, entry] of this.observe.entries()) {
      if (entry.projectKey === projectKey && entry.id === entryId) {
        const updated: FactoryObserveEntry = { ...entry, ...outcome };
        this.observe.set(key, updated);
        return structuredClone(updated);
      }
    }
    return undefined;
  }
}

const HEADS = ["1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
const BASE_OID = "9".repeat(40);
const MERGE_OID = "5".repeat(40);
const REVERT_OID = "6".repeat(40);
const PROJECT_KEY = "directory:/repo";
const REPOSITORY = "org/repo";
const REPO_ID = "R_1";

type Op =
  | { kind: "start_issue"; issueId: string }
  | { kind: "triage"; route: "agent-ready" | "needs-human" | "unclear"; sensitive: "none" | "auth"; specNeeded: number }
  | { kind: "spec_drafted"; openQuestions: number }
  | { kind: "spec_approved"; actorKind: "human" | "agent" }
  | { kind: "attach_or_sync_pr"; prNumber: number; headIdx: number; checksState: "passed" | "failed" | "pending"; draft: boolean; lifecycle: "open" | "merged"; queued?: boolean }
  | { kind: "pr_observed"; headIdx: number; checksState: "passed" | "failed" | "pending"; draft: boolean; lifecycle: "open" | "merged"; queued?: boolean }
  | { kind: "verifier_completed"; headIdx: number; passed: boolean; spendUsd: number }
  | { kind: "review_completed"; headIdx: number; reviewId: string; blockers: number; spendUsd: number }
  | { kind: "review_comments"; headIdx: number; commentId: string; authorKind: "human" | "bot" }
  | { kind: "steward_pushed"; headIdx: number; spendUsd: number }
  | { kind: "risk_assessed"; headIdx: number; band: "low" | "medium" | "high"; jevMissing: boolean }
  | { kind: "approval"; headIdx: number; actor: string; actorKind: "human" | "agent" }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "take_over" }
  | { kind: "main_revert" }
  | { kind: "advance_day" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("start_issue" as const), issueId: fc.constantFrom("PWR-1", "PWR-2") }),
  fc.record({
    kind: fc.constant("triage" as const),
    route: fc.constantFrom("agent-ready" as const, "needs-human" as const, "unclear" as const),
    sensitive: fc.constantFrom("none" as const, "auth" as const),
    specNeeded: fc.constantFrom(0.2, 0.8),
  }),
  fc.record({ kind: fc.constant("spec_drafted" as const), openQuestions: fc.constantFrom(0, 2) }),
  fc.record({ kind: fc.constant("spec_approved" as const), actorKind: fc.constantFrom("human" as const, "agent" as const) }),
  fc.record({
    kind: fc.constant("attach_or_sync_pr" as const),
    prNumber: fc.constantFrom(101, 102),
    headIdx: fc.constantFrom(0, 1, 2),
    checksState: fc.constantFrom("passed" as const, "failed" as const, "pending" as const),
    draft: fc.boolean(),
    lifecycle: fc.constantFrom("open" as const, "open" as const, "open" as const, "merged" as const),
    queued: fc.constantFrom(undefined, true, false),
  }),
  fc.record({
    kind: fc.constant("pr_observed" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    checksState: fc.constantFrom("passed" as const, "failed" as const, "pending" as const),
    draft: fc.boolean(),
    lifecycle: fc.constantFrom("open" as const, "open" as const, "open" as const, "merged" as const),
    queued: fc.constantFrom(undefined, true, false),
  }),
  fc.record({
    kind: fc.constant("verifier_completed" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    passed: fc.boolean(),
    spendUsd: fc.constantFrom(0, 1.5),
  }),
  fc.record({
    kind: fc.constant("review_completed" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    reviewId: fc.constantFrom("r1", "r2", "r3", "r4"),
    blockers: fc.constantFrom(0, 1),
    spendUsd: fc.constantFrom(0, 2),
  }),
  fc.record({
    kind: fc.constant("review_comments" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    commentId: fc.constantFrom("c1", "c2"),
    authorKind: fc.constantFrom("human" as const, "bot" as const),
  }),
  fc.record({
    kind: fc.constant("steward_pushed" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    spendUsd: fc.constantFrom(0, 3),
  }),
  fc.record({
    kind: fc.constant("risk_assessed" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    band: fc.constantFrom("low" as const, "medium" as const, "high" as const),
    jevMissing: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("approval" as const),
    headIdx: fc.constantFrom(0, 1, 2),
    actor: fc.constantFrom("alice", "bob", "codex"),
    actorKind: fc.constantFrom("human" as const, "agent" as const),
  }),
  fc.constant({ kind: "pause" as const }),
  fc.constant({ kind: "resume" as const }),
  fc.constant({ kind: "take_over" as const }),
  fc.constant({ kind: "main_revert" as const }),
  fc.constant({ kind: "advance_day" as const }),
);

type Scenario = {
  mode: "off" | "observe" | "semi_auto" | "enforce";
  requireVerifyCmd: boolean;
  ops: Op[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  mode: fc.constantFrom("off" as const, "observe" as const, "semi_auto" as const, "enforce" as const),
  requireVerifyCmd: fc.boolean(),
  ops: fc.array(opArb, { minLength: 3, maxLength: 24, size: "max" }),
});

function makePolicy(mode: Scenario["mode"], requireVerifyCmd: boolean): FactoryPolicy {
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  return {
    ...base,
    autopilot: { ...base.autopilot, mode, dailySpendUsd: 100 },
    verify: {
      commands: requireVerifyCmd ? ["pnpm typecheck"] : [],
      uiPaths: [],
    },
  };
}

function assertInvariants(
  engine: FactoryAutopilotEngine,
  policy: FactoryPolicy,
  stepLabel: string,
  expectedTodaySpendFloor: number,
  lastEffects: readonly FactoryAutopilotSideEffect[],
  previousById: Map<string, FactoryRun>,
) {
  const snap = engine.readProjectSnapshot({ projectKey: PROJECT_KEY, policy, policyWarnings: [] });

  // 1. Observe & Off modes NEVER emit side effects.
  if (policy.autopilot.mode !== "enforce") {
    const disallowed = policy.autopilot.mode === "semi_auto"
      ? lastEffects.filter(({ kind }) => kind !== "run_post_merge" && kind !== "record_revert_eval")
      : lastEffects;
    expect({ stepLabel, effects: disallowed }).toEqual({ stepLabel, effects: [] });
  }

  // Only an explicit dequeue or a different head permits another enqueue.
  if (!stepLabel.endsWith(":queued=false")) {
    for (const effect of lastEffects) {
      if (effect.kind !== "enqueue") continue;
      const previous = previousById.get(effect.runId);
      const alreadyQueued = previous?.headOid === effect.headOid && previous.queuedInMergeQueue === true;
      expect({ stepLabel, alreadyQueued }).toEqual({ stepLabel, alreadyQueued: false });
    }
  }

  // 2. No duplicate runs for the same PR number in a project.
  const prOwners = new Map<number, string[]>();
  for (const run of snap.runs) {
    if (run.prNumber !== undefined) {
      const list = prOwners.get(run.prNumber) ?? [];
      list.push(run.id);
      prOwners.set(run.prNumber, list);
    }
  }
  for (const [prNumber, ids] of prOwners) {
    expect({ stepLabel, prNumber, runIds: ids }).toEqual({ stepLabel, prNumber, runIds: [ids[0]] });
  }

  // 3. Per-run structural invariants.
  for (const run of snap.runs) {
    // Stale blockerKind must NEVER linger when status is not needs_you.
    if (run.status !== "needs_you") {
      expect({ stepLabel, runId: run.id, status: run.status, blockerKind: run.blockerKind }).toEqual({
        stepLabel,
        runId: run.id,
        status: run.status,
        blockerKind: undefined,
      });
    }

    // No deadlocked Land stage: active/waiting/needs_you Land (except reverted or already in GitHub merge queue)
    // MUST have settled review & zero pending comments.
    if (
      run.stage === "land"
      && run.prLifecycle === "open"
      && !run.queuedInMergeQueue
      && run.status !== "paused"
      && run.status !== "taken_over"
      && run.blockerKind !== "reverted"
    ) {
      expect({
        stepLabel,
        runId: run.id,
        stage: run.stage,
        settled: run.review.settled,
        pendingComments: run.review.pendingComments?.length ?? 0,
      }).toEqual({
        stepLabel,
        runId: run.id,
        stage: "land",
        settled: true,
        pendingComments: 0,
      });
    }

    // Round cap must never be exceeded.
    expect(run.review.round).toBeLessThanOrEqual(run.review.maxRounds);

    // If headOid changed since previous step and queued was not explicitly asserted, queuedInMergeQueue must not carry over.
    const prev = previousById.get(run.id);
    if (prev && prev.headOid && run.headOid && prev.headOid !== run.headOid && !stepLabel.includes("queued=true")) {
      expect({ stepLabel, runId: run.id, queuedAfterHeadMove: Boolean(run.queuedInMergeQueue) }).toEqual({
        stepLabel,
        runId: run.id,
        queuedAfterHeadMove: false,
      });
    }
  }

  // 4. Today's spend must never exceed total spend or include prior-day-only spend.
  expect(snap.todaySpendUsd).toBeGreaterThanOrEqual(0);
  if (expectedTodaySpendFloor === 0) {
    expect({ stepLabel, todaySpendUsd: snap.todaySpendUsd }).toEqual({ stepLabel, todaySpendUsd: 0 });
  }
}

function replay(scenario: Scenario) {
  const store = new InMemoryFactoryAutopilotStore();
  let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const policy = makePolicy(scenario.mode, scenario.requireVerifyCmd);

  let activeRunId: string | undefined;
  let spentToday = 0;
  let nextFreshPr = 200;

  for (const [idx, op] of scenario.ops.entries()) {
    const previousById = new Map(
      engine.listRuns(PROJECT_KEY, 100).map((run) => [run.id, run]),
    );
    let effects: readonly FactoryAutopilotSideEffect[] = [];
    let stepLabel = `${idx}:${op.kind}`;

    if (op.kind === "advance_day") {
      clock += 25 * 60 * 60 * 1000;
      spentToday = 0;
    } else if (op.kind === "start_issue") {
      const started = engine.startIssueRun({
        projectKey: PROJECT_KEY,
        repository: REPOSITORY,
        source: { kind: "issue", workItem: { provider: "linear", id: op.issueId }, referenceLabel: op.issueId },
        title: `Issue ${op.issueId}`,
        policy,
      });
      activeRunId = started.run.id;
    } else if (op.kind === "attach_or_sync_pr") {
      stepLabel += `:queued=${String(op.queued)}`;
      const existingPrs = engine.listRuns(PROJECT_KEY, 100)
        .map((r) => r.prNumber)
        .filter((n): n is number => n !== undefined);
      const targetPrNumber = op.prNumber === 102 && existingPrs.length > 0
        ? existingPrs[0]!
        : op.prNumber;
      const res = engine.attachOrUpdateManualPr({
        projectKey: PROJECT_KEY,
        repository: REPOSITORY,
        repositoryId: REPO_ID,
        prNumber: targetPrNumber,
        title: `PR #${targetPrNumber}`,
        url: `https://github.com/${REPOSITORY}/pull/${targetPrNumber}`,
        policy,
        headOid: HEADS[op.headIdx],
        baseOid: BASE_OID,
        mergeCommitOid: op.lifecycle === "merged" ? MERGE_OID : undefined,
        draft: op.draft,
        firstParty: true,
        lifecycle: op.lifecycle,
        checksState: op.checksState,
        queuedInMergeQueue: op.queued,
      });
      activeRunId = res.run.id;
      effects = res.effects;
    } else if (activeRunId) {
      let event: FactoryRunEvent | undefined;
      switch (op.kind) {
        case "triage":
          event = {
            kind: "triage_completed",
            result: {
              route: op.route,
              rawRoute: op.route,
              kind: "feature",
              sensitive: op.sensitive,
              specNeeded: op.specNeeded,
              duplicateOf: "none",
              overriddenBySensitive: false,
              probabilities: {},
              candidates: [],
              triagedAt: ++clock,
            },
            at: ++clock,
          };
          break;
        case "spec_drafted":
          event = { kind: "spec_drafted", specPrUrl: "https://github.com/org/repo/pull/999", openQuestions: op.openQuestions, at: ++clock };
          break;
        case "spec_approved":
          event = { kind: "spec_approved", actor: op.actorKind === "human" ? "alice" : "codex", actorKind: op.actorKind, at: ++clock };
          break;
        case "pr_observed": {
          stepLabel += `:queued=${String(op.queued)}`;
          const currentActive = engine.readRun(PROJECT_KEY, activeRunId);
          const prNum = currentActive?.prNumber ?? ++nextFreshPr;
          event = {
            kind: "pr_observed",
            prNumber: prNum,
            prUrl: `https://github.com/${REPOSITORY}/pull/${prNum}`,
            headOid: HEADS[op.headIdx],
            baseOid: BASE_OID,
            mergeCommitOid: op.lifecycle === "merged" ? MERGE_OID : undefined,
            draft: op.draft,
            firstParty: true,
            lifecycle: op.lifecycle,
            checksState: op.checksState,
            queuedInMergeQueue: op.queued,
            at: ++clock,
          };
          break;
        }
        case "verifier_completed":
          event = {
            kind: "verifier_completed",
            headOid: HEADS[op.headIdx],
            passed: op.passed,
            artifacts: [{ kind: "log", label: "log", reference: "/tmp/log" }],
            detail: op.passed ? "Passed" : "Failed",
            spendUsd: op.spendUsd,
            at: ++clock,
          };
          break;
        case "review_completed":
          event = {
            kind: "review_completed",
            headOid: HEADS[op.headIdx],
            reviewId: op.reviewId,
            findings: op.blockers > 0
              ? [{ path: "src/a.ts", line: 10, severity: "blocker", summary: `Bug ${op.reviewId}` }]
              : [],
            spendUsd: op.spendUsd,
            at: ++clock,
          };
          break;
        case "review_comments":
          event = {
            kind: "review_comments_observed",
            headOid: HEADS[op.headIdx],
            comments: [{
              id: op.commentId,
              author: op.authorKind === "human" ? "sam" : "bot",
              authorKind: op.authorKind,
              body: "Please adjust",
              createdAt: ++clock,
            }],
            at: ++clock,
          };
          break;
        case "steward_pushed":
          event = {
            kind: "steward_pushed",
            headOid: HEADS[op.headIdx],
            summary: "Steward fix",
            spendUsd: op.spendUsd,
            at: ++clock,
          };
          break;
        case "risk_assessed":
          event = {
            kind: "risk_assessed",
            commitOid: HEADS[op.headIdx],
            changedFiles: ["src/a.ts"],
            band: op.band,
            score: 1.0,
            jevMissing: op.jevMissing,
            at: ++clock,
          };
          break;
        case "approval":
          event = {
            kind: "approval_recorded",
            approval: {
              actor: op.actor,
              actorKind: op.actorKind,
              commitOid: HEADS[op.headIdx],
              approvedAt: ++clock,
              source: "github",
            },
            at: ++clock,
          };
          break;
        case "pause":
          event = { kind: "pause", at: ++clock };
          break;
        case "resume":
          event = { kind: "resume", at: ++clock };
          break;
        case "take_over":
          event = { kind: "take_over", actor: "alice", at: ++clock };
          break;
        case "main_revert":
          event = {
            kind: "main_revert_detected",
            revertCommitOid: REVERT_OID,
            revertSubject: 'Revert "PR" (#101)',
            at: ++clock,
          };
          break;
      }
      if (event) {
        const res = engine.applyEvent(PROJECT_KEY, activeRunId, event);
        effects = res.effects;
        if (res.changed && "spendUsd" in event && event.spendUsd) {
          spentToday += event.spendUsd;
        }
      }
    }

    assertInvariants(engine, policy, stepLabel, spentToday, effects, previousById);
  }

  return activeRunId ? engine.readRun(PROJECT_KEY, activeRunId) : undefined;
}

describe("FactoryAutopilotEngine wide model-based bug hunt", () => {
  it("preserves all run-engine invariants across arbitrary interleaved lifecycle sequences", () => {
    fc.assert(fc.property(scenarioArb, (scenario) => {
      replay(scenario);
    }), {
      numRuns: Number(process.env.MBT_RUNS ?? 20),
    });
  });

  it("pause then resume preserves unresolved gates (spec approval, round cap, reverted)", () => {
    const store = new InMemoryFactoryAutopilotStore();
    let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const policy = makePolicy("enforce", false);

    // 1. Spec approval gate survives pause -> resume.
    const started = engine.startIssueRun({
      projectKey: PROJECT_KEY,
      repository: REPOSITORY,
      source: { kind: "issue", workItem: { provider: "linear", id: "PWR-SPEC" }, referenceLabel: "PWR-SPEC" },
      title: "Spec gate pause/resume",
      policy,
    });
    engine.applyEvent(PROJECT_KEY, started.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready",
        rawRoute: "agent-ready",
        kind: "feature",
        sensitive: "none",
        specNeeded: 0.9,
        duplicateOf: "none",
        overriddenBySensitive: false,
        probabilities: {},
        candidates: [],
        triagedAt: ++clock,
      },
      at: ++clock,
    });
    engine.applyEvent(PROJECT_KEY, started.run.id, {
      kind: "spec_drafted",
      specPrUrl: "https://github.com/org/repo/pull/888",
      openQuestions: 1,
      at: ++clock,
    });
    engine.applyEvent(PROJECT_KEY, started.run.id, { kind: "pause", at: ++clock });
    const resumedSpec = engine.applyEvent(PROJECT_KEY, started.run.id, { kind: "resume", at: ++clock });
    expect(resumedSpec.run.status).toBe("needs_you");
    expect(resumedSpec.run.blockerKind).toBe("spec_approval");

    // 2. Reverted PR gate survives pause -> resume.
    const pr = engine.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY,
      repository: REPOSITORY,
      repositoryId: REPO_ID,
      prNumber: 777,
      title: "Merged then reverted",
      url: "https://github.com/org/repo/pull/777",
      policy,
      headOid: HEADS[0],
      baseOid: BASE_OID,
      mergeCommitOid: MERGE_OID,
      lifecycle: "merged",
    });
    engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "main_revert_detected",
      revertCommitOid: REVERT_OID,
      revertSubject: 'Revert "Merged then reverted" (#777)',
      at: ++clock,
    });
    engine.applyEvent(PROJECT_KEY, pr.run.id, { kind: "pause", at: ++clock });
    const resumedRevert = engine.applyEvent(PROJECT_KEY, pr.run.id, { kind: "resume", at: ++clock });
    expect(resumedRevert.run.status).toBe("needs_you");
    expect(resumedRevert.run.blockerKind).toBe("reverted");
  });

  // Pinned shrunk counterexamples discovered by fast-check during MBT bug hunt:
  it("pinned (seed -1532937663): take_over clears stale blockerKind and blockerReason", () => {
    replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 0, checksState: "failed", draft: false, lifecycle: "open" },
        { kind: "take_over" },
        { kind: "pause" },
      ],
    });
  });

  it("pinned (seed -41428212): stale open PR poll after merge never un-merges a completed run", () => {
    replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 0, checksState: "passed", draft: false, lifecycle: "merged" },
        { kind: "pr_observed", headIdx: 0, checksState: "passed", draft: false, lifecycle: "open" },
      ],
    });
  });

  it("pinned (seed 279533185): converting a queued PR back to draft exits land and clears merge queue", () => {
    replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 0, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "pr_observed", headIdx: 0, checksState: "passed", draft: true, lifecycle: "open" },
      ],
    });
  });

  // A GitHub queue entry can put an unreviewed head in Land. Losing that entry
  // restores the normal gates even when the PR file list has not arrived.
  it("pinned: dequeue with passing checks returns an unreviewed head to Review", () => {
    const run = replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: false },
      ],
    });
    expect(run).toMatchObject({ stage: "review", queuedInMergeQueue: false, review: { settled: false } });
  });

  it("pinned: dequeue with pending checks returns the head to Verify", () => {
    const run = replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "pr_observed", headIdx: 1, checksState: "pending", draft: false, lifecycle: "open", queued: false },
      ],
    });
    expect(run).toMatchObject({ stage: "verify", queuedInMergeQueue: false });
  });

  it("pinned: dequeue preserves a failed current-head verifier", () => {
    const run = replay({
      mode: "enforce",
      requireVerifyCmd: true,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open" },
        { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "verifier_completed", headIdx: 1, passed: false, spendUsd: 0 },
        { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: false },
      ],
    });
    expect(run).toMatchObject({
      stage: "verify",
      status: "needs_you",
      blockerKind: "verifier_failed",
      blockerReason: "Failed",
      verification: { headOid: HEADS[1], checksState: "passed", verifierPassed: false },
    });
  });

  it("pinned: resume after dequeue restores Verify with the failed verifier", () => {
    const run = replay({
      mode: "enforce",
      requireVerifyCmd: true,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open" },
        { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "verifier_completed", headIdx: 1, passed: false, spendUsd: 0 },
        { kind: "pause" },
        { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: false },
        { kind: "resume" },
      ],
    });
    expect(run).toMatchObject({
      stage: "verify",
      status: "needs_you",
      blockerKind: "verifier_failed",
      verification: { headOid: HEADS[1], verifierPassed: false },
    });
  });

  it("pinned: resume after dequeue returns an unreviewed head to Review", () => {
    const run = replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "pause" },
        { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: false },
        { kind: "resume" },
      ],
    });
    expect(run).toMatchObject({ stage: "review", queuedInMergeQueue: false, review: { settled: false } });
  });

  // Risk evidence arriving while GitHub still owns the queue entry must keep the run in Land.
  it("pinned: risk assessment preserves Land while the head is still queued", () => {
    const run = replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "risk_assessed", headIdx: 1, band: "low", jevMissing: false },
      ],
    });
    expect(run).toMatchObject({ stage: "land", queuedInMergeQueue: true, review: { settled: false } });
  });

  it("pinned: late risk assessment surfaces missing approval while the head is queued", () => {
    const scenario: Scenario = {
      mode: "enforce",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "review_completed", headIdx: 1, reviewId: "r1", blockers: 0, spendUsd: 0 },
        { kind: "risk_assessed", headIdx: 1, band: "low", jevMissing: false },
        { kind: "risk_assessed", headIdx: 1, band: "medium", jevMissing: false },
      ],
    };
    const missingApproval = {
      stage: "land",
      queuedInMergeQueue: true,
      status: "needs_you",
      blockerKind: "seats_needed",
      seats: { filledSeats: 0, requiredSeats: 1 },
    };
    const assessed = replay(scenario);
    expect(assessed).toMatchObject(missingApproval);

    const queuedPoll: Op = { kind: "pr_observed", headIdx: 1, checksState: "passed", draft: false, lifecycle: "open", queued: true };
    expect(replay({ ...scenario, ops: [...scenario.ops, queuedPoll] })).toMatchObject({
      ...missingApproval,
      revision: assessed?.revision,
    });
    expect(replay({
      ...scenario,
      ops: [...scenario.ops, { kind: "pause" }, { kind: "resume" }],
    })).toMatchObject(missingApproval);
    expect(replay({
      ...scenario,
      ops: [...scenario.ops, queuedPoll, { kind: "approval", headIdx: 1, actor: "alice", actorKind: "human" }],
    })).toMatchObject({ stage: "land", queuedInMergeQueue: true, status: "waiting", blockerKind: undefined });
  });

  it("pinned (seed 2007813340): late triage_completed cannot rewind a merged or reverted run", () => {
    replay({
      mode: "enforce",
      requireVerifyCmd: false,
      ops: [
        { kind: "start_issue", issueId: "PWR-2" },
        { kind: "pr_observed", headIdx: 0, checksState: "passed", draft: false, lifecycle: "merged" },
        { kind: "main_revert" },
        { kind: "triage", route: "agent-ready", sensitive: "none", specNeeded: 0.2 },
      ],
    });
  });

  it("pinned (seed -911769074): checks failing in the merge queue return stage to verify", () => {
    replay({
      mode: "off",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 2, checksState: "passed", draft: false, lifecycle: "open", queued: true },
        { kind: "pr_observed", headIdx: 2, checksState: "failed", draft: false, lifecycle: "open" },
      ],
    });
  });

  it("pinned: sync_inventory updates an issue-started PR run in place without duplicating, and day rollover resets todaySpendUsd", () => {
    replay({
      mode: "enforce",
      requireVerifyCmd: false,
      ops: [
        { kind: "start_issue", issueId: "PWR-1" },
        { kind: "triage", route: "agent-ready", sensitive: "none", specNeeded: 0.2 },
        { kind: "pr_observed", headIdx: 0, checksState: "passed", draft: false, lifecycle: "open" },
        { kind: "review_completed", headIdx: 0, reviewId: "r1", blockers: 1, spendUsd: 2 },
        { kind: "attach_or_sync_pr", prNumber: 102, headIdx: 0, checksState: "passed", draft: false, lifecycle: "open" },
        { kind: "advance_day" },
        { kind: "pr_observed", headIdx: 0, checksState: "passed", draft: false, lifecycle: "open" },
      ],
    });
  });

  it("pinned: review_completed with zero blockers and pending comments never deadlocks in land", () => {
    replay({
      mode: "observe",
      requireVerifyCmd: false,
      ops: [
        { kind: "attach_or_sync_pr", prNumber: 101, headIdx: 0, checksState: "passed", draft: false, lifecycle: "open" },
        { kind: "review_comments", headIdx: 0, commentId: "c1", authorKind: "human" },
        { kind: "review_completed", headIdx: 0, reviewId: "r1", blockers: 0, spendUsd: 0 },
      ],
    });
  });

  // Review findings 1, 2, 7, 8 regression tests:
  it("Finding 1: spend and concurrency cap pauses are never overwritten by else branches in enforce mode", () => {
    const base = makePolicy("enforce", true);
    const cappedPolicy: FactoryPolicy = {
      ...base,
      autopilot: { ...base.autopilot, dailySpendUsd: 5, maxConcurrentRuns: 1 },
    };

    // (a) spec_approved at spend cap stays needs_you/spend_cap.
    const storeA = new InMemoryFactoryAutopilotStore();
    let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const engA = new FactoryAutopilotEngine(storeA, { now: () => ++clock });
    // Burn $5 spend on an existing PR run so daily cap is reached.
    const spender = engA.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
      prNumber: 901, title: "Spender", url: "https://github.com/org/repo/pull/901",
      policy: cappedPolicy, headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed",
    });
    engA.applyEvent(PROJECT_KEY, spender.run.id, {
      kind: "verifier_completed", headOid: HEADS[0], passed: true,
      artifacts: [], detail: "ok", spendUsd: 5, at: ++clock,
    });

    const specRun = engA.startIssueRun({
      projectKey: PROJECT_KEY, repository: REPOSITORY,
      source: { kind: "issue", workItem: { provider: "linear", id: "PWR-CAP" }, referenceLabel: "PWR-CAP" },
      title: "Cap test", policy: cappedPolicy,
    });
    engA.applyEvent(PROJECT_KEY, specRun.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready", rawRoute: "agent-ready", kind: "feature", sensitive: "none",
        specNeeded: 0.9, duplicateOf: "none", overriddenBySensitive: false, probabilities: {}, candidates: [], triagedAt: ++clock,
      },
      at: ++clock,
    });
    const specApproved = engA.applyEvent(PROJECT_KEY, specRun.run.id, {
      kind: "spec_approved", actor: "alice", actorKind: "human", at: ++clock,
    });
    expect(specApproved.run.status).toBe("needs_you");
    expect(specApproved.run.blockerKind).toBe("spend_cap");

    // (b) verify with verify.commands at spend cap stays needs_you/spend_cap.
    const prVerify = engA.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
      prNumber: 902, title: "Verify cap", url: "https://github.com/org/repo/pull/902",
      policy: cappedPolicy, headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed",
    });
    expect(prVerify.run.status).toBe("needs_you");
    expect(prVerify.run.blockerKind).toBe("spend_cap");

    // (c) review_completed with blockers and review_comments_observed at spend cap stay needs_you/spend_cap.
    const noVerifyPolicy: FactoryPolicy = { ...cappedPolicy, verify: { commands: [], uiPaths: [] } };
    const prRev = engA.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
      prNumber: 903, title: "Review cap", url: "https://github.com/org/repo/pull/903",
      policy: noVerifyPolicy, headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed",
    });
    const revBlocker = engA.applyEvent(PROJECT_KEY, prRev.run.id, {
      kind: "review_completed", headOid: HEADS[0], reviewId: "rev-cap-1",
      findings: [{ path: "src/a.ts", line: 10, severity: "blocker", summary: "Fix bug" }],
      at: ++clock,
    });
    expect(revBlocker.run.status).toBe("needs_you");
    expect(revBlocker.run.blockerKind).toBe("spend_cap");

    const revComment = engA.applyEvent(PROJECT_KEY, prRev.run.id, {
      kind: "review_comments_observed", headOid: HEADS[0],
      comments: [{ id: "c-cap", author: "bob", authorKind: "human", body: "Please update", createdAt: ++clock }],
      at: ++clock,
    });
    expect(revComment.run.status).toBe("needs_you");
    expect(revComment.run.blockerKind).toBe("spend_cap");
  });

  it.each(["before", "after"] as const)("invalidates risk delivered %s a base-only advance with identical paths", (order) => {
    const engine = new FactoryAutopilotEngine(new InMemoryFactoryAutopilotStore());
    const url = "https://github.com/org/repo/pull/909";
    const { run } = engine.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
      prNumber: 909, title: "Same head, new base", url, policy: makePolicy("observe", false),
      headOid: HEADS[0], baseOid: BASE_OID, changedFiles: ["guide.md"],
    });
    const assess = (baseOid: string) => engine.applyEvent(PROJECT_KEY, run.id, {
      kind: "risk_assessed", commitOid: HEADS[0], baseOid, band: "low", jevMissing: false,
      changedFiles: ["guide.md"], at: 1,
    });
    if (order === "before") expect(assess(BASE_OID).run.seats?.band).toBe("low");
    engine.applyEvent(PROJECT_KEY, run.id, {
      kind: "pr_observed", prNumber: 909, prUrl: url, headOid: HEADS[0], baseOid: HEADS[1],
      changedFiles: ["guide.md"], at: 2,
    });
    if (order === "after") expect(assess(BASE_OID).changed).toBe(false);
    expect(engine.readRun(PROJECT_KEY, run.id)?.seats?.band).toBeUndefined();
    expect(assess(HEADS[1]).run.seats?.band).toBe("low");
  });

  it("Finding 2: new head commits reset prior low-risk assessment and require fresh seat evaluation", () => {
    const store = new InMemoryFactoryAutopilotStore();
    let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const policy = makePolicy("enforce", false);

    const pr = engine.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
      prNumber: 910, title: "Seat reset on head push", url: "https://github.com/org/repo/pull/910",
      policy, headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed",
    });
    // Assess commit A as low risk (0 seats).
    engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "risk_assessed", commitOid: HEADS[0], changedFiles: ["src/util.ts"],
      band: "low", score: 0.8, jevMissing: false, at: ++clock,
    });

    // Push new commit B via pr_observed -> MUST invalidate low-risk band & force strict unassessed seat policy.
    const moved = engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "pr_observed", prNumber: 910, prUrl: "https://github.com/org/repo/pull/910",
      headOid: HEADS[1], baseOid: BASE_OID, checksState: "passed",
      changedFiles: ["src/auth/oauth.ts"], at: ++clock,
    });
    expect(moved.run.seats?.commitOid).toBe(HEADS[1]);
    expect(moved.run.seats?.band).toBeUndefined();
    expect(moved.run.seats?.jevMissing).toBe(true);
    expect(moved.run.seats?.requiredSeats).toBe(2);
    expect(moved.run.seats?.satisfied).toBe(false);

    // Settling review on commit B MUST NOT enqueue without fresh risk_assessed + human seats.
    const settled = engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "review_completed", headOid: HEADS[1], reviewId: "rev-b", findings: [], at: ++clock,
    });
    expect(settled.effects.some((e) => e.kind === "enqueue")).toBe(false);
    expect(settled.run.status).toBe("needs_you");
    expect(settled.run.blockerKind).toBe("seats_needed");
  });

  it("Finding 7: same-head polls never clobber active Steward and exhausted review rounds escalate to round_cap", () => {
    const store = new InMemoryFactoryAutopilotStore();
    let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const policy: FactoryPolicy = { ...makePolicy("enforce", false), review: { maxRounds: 2, laterRounds: "new_diff" } };

    const pr = engine.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
      prNumber: 920, title: "Steward & round cap", url: "https://github.com/org/repo/pull/920",
      policy, headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed",
    });
    // Round 1 finds a blocker -> Steward becomes active.
    const r1 = engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "review_completed", headOid: HEADS[0], reviewId: "r1",
      findings: [{ path: "src/a.ts", line: 10, severity: "blocker", summary: "Fix bug" }], at: ++clock,
    });
    expect(r1.run.status).toBe("active");
    expect(r1.run.activeRole).toBe("Steward");

    // Same-head PR poll arrives while Steward is working -> MUST NOT clobber Steward or emit start_review!
    const poll = engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "pr_observed", prNumber: 920, prUrl: "https://github.com/org/repo/pull/920",
      headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed", at: ++clock,
    });
    expect(poll.run.activeRole).toBe("Steward");
    expect(poll.effects.some((e) => e.kind === "start_review")).toBe(false);

    // Steward pushes HEADS[1] -> Round 2 settles cleanly (round === maxRounds === 2, roundCapHit === false).
    engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "steward_pushed", previousHeadOid: HEADS[0], headOid: HEADS[1], summary: "Fixed", at: ++clock,
    });
    engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "pr_observed", prNumber: 920, prUrl: "https://github.com/org/repo/pull/920",
      headOid: HEADS[1], baseOid: BASE_OID, checksState: "passed", at: ++clock,
    });
    engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "review_completed", headOid: HEADS[1], reviewId: "r2", findings: [], at: ++clock,
    });

    // Now a 3rd commit HEADS[2] is pushed and checks pass -> round === maxRounds MUST escalate to round_cap, not stall!
    const afterPush3 = engine.applyEvent(PROJECT_KEY, pr.run.id, {
      kind: "pr_observed", prNumber: 920, prUrl: "https://github.com/org/repo/pull/920",
      headOid: HEADS[2], baseOid: BASE_OID, checksState: "passed", at: ++clock,
    });
    expect(afterPush3.run.status).toBe("needs_you");
    expect(afterPush3.run.blockerKind).toBe("round_cap");
    expect(afterPush3.run.review.roundCapHit).toBe(true);
  });

  it("Finding 8: pr_observed merge never emits run_post_merge on paused or taken-over runs", () => {
    for (const stopEvent of ["pause", "take_over"] as const) {
      const store = new InMemoryFactoryAutopilotStore();
      let clock = Date.UTC(2026, 10, 28, 12, 0, 0);
      const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
      const policy = makePolicy("enforce", false);
      const pr = engine.attachOrUpdateManualPr({
        projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID,
        prNumber: 930, title: "Manual merge after stop", url: "https://github.com/org/repo/pull/930",
        policy, headOid: HEADS[0], baseOid: BASE_OID, checksState: "passed",
      });
      engine.applyEvent(PROJECT_KEY, pr.run.id, { kind: stopEvent, at: ++clock });
      const merged = engine.applyEvent(PROJECT_KEY, pr.run.id, {
        kind: "pr_observed", prNumber: 930, prUrl: "https://github.com/org/repo/pull/930",
        headOid: HEADS[0], baseOid: BASE_OID, mergeCommitOid: MERGE_OID, lifecycle: "merged", at: ++clock,
      });
      expect(merged.run.status).toBe("completed");
      expect(merged.effects.some((e) => e.kind === "run_post_merge")).toBe(false);
    }
  });

  it("keeps identical PR numbers from different repository identities in separate runs", () => {
    const engine = new FactoryAutopilotEngine(new InMemoryFactoryAutopilotStore());
    const scope = { projectKey: PROJECT_KEY, repository: REPOSITORY, policy: makePolicy("observe", false) };
    const items = [{ prNumber: 5, title: "PR", url: "https://github.com/org/repo/pull/5", headOid: HEADS[0] }];
    const [first] = engine.syncManualPrBatch({ ...scope, repositoryId: REPO_ID, items });
    const [next] = engine.syncManualPrBatch({ ...scope, repositoryId: "replacement-repository", items });
    expect(next!.run.id).not.toBe(first!.run.id);
  });

  it("retains stable repository identity through a rename and requires positive file evidence across pushes", () => {
    const engine = new FactoryAutopilotEngine(new InMemoryFactoryAutopilotStore());
    const scope = { projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID, policy: makePolicy("semi_auto", false) };
    const pr = { prNumber: 5, title: "PR", url: "https://github.com/org/repo/pull/5", headOid: HEADS[0] };
    const first = engine.attachOrUpdateManualPr({ ...scope, ...pr });
    expect(first.run.prFilesIncomplete).toBe(true);
    expect(factoryAgentRunActivity({ ...first.run, linkedThread: { backend: "codex", threadId: "old",
      threadRef: "pwragent://thread/old", updatedAt: 100, running: false, openPrCount: 1, canCloseAndSettle: false } })).toBe(100);
    engine.applyEvent(PROJECT_KEY, first.run.id, {
      kind: "client_merge_queued", prNumber: 5, prUrl: pr.url, headOid: HEADS[0], armedBy: "operator", at: Date.now(),
    });
    const repository = "org/renamed";
    const url = `https://github.com/${repository}/pull/5`;
    const [renamed] = engine.syncManualPrBatch({ ...scope, repository, items: [{ ...pr, url, changedFiles: ["docs/guide.md"] }] });
    expect(renamed!.run).toMatchObject({ id: first.run.id, repository, sourceKey: first.run.sourceKey, source: { repository, url } });
    expect(renamed!.run.clientMergeQueue?.status).toBe("cancelled");
    const pushed = engine.applyEvent(PROJECT_KEY, first.run.id, { kind: "steward_pushed", previousHeadOid: HEADS[0], headOid: HEADS[1], summary: "Fix", at: Date.now() });
    expect(pushed.run).toMatchObject({ changedFiles: [], prFilesIncomplete: true });
  });

  it("reassesses seats when a complete same-head list reveals a protected file", () => {
    const engine = new FactoryAutopilotEngine(new InMemoryFactoryAutopilotStore());
    const scope = { projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID, policy: makePolicy("enforce", false) };
    const pr = { prNumber: 3, title: "PR", url: "https://github.com/org/repo/pull/3", headOid: HEADS[0] };
    const first = engine.attachOrUpdateManualPr({ ...scope, ...pr });
    engine.applyEvent(PROJECT_KEY, first.run.id, { kind: "risk_assessed", commitOid: HEADS[0], band: "low",
      changedFiles: ["guide.md"], filesIncomplete: true, at: Date.now() });
    const [complete] = engine.syncManualPrBatch({ ...scope, items: [{ ...pr, changedFiles: ["guide.md", "AGENTS.md"] }] });
    expect(complete!.run.seats?.alwaysHumanMatches).toContain("AGENTS.md");
    expect(complete!.run.seats?.satisfied).toBe(false);
    expect(complete!.effects.some((effect) => effect.kind === "enqueue")).toBe(false);

    const assessed = engine.applyEvent(PROJECT_KEY, first.run.id, {
      kind: "risk_assessed", commitOid: HEADS[0], band: "low", changedFiles: ["guide.md", "AGENTS.md"], at: Date.now(),
    });
    const [reordered] = engine.syncManualPrBatch({ ...scope, items: [{ ...pr, changedFiles: ["AGENTS.md", "guide.md"] }] });
    expect(reordered!.run.seats).toEqual(assessed.run.seats);
  });

  it("reuses a legacy slug-only run and discards its old files on a head-only update", () => {
    const engine = new FactoryAutopilotEngine(new InMemoryFactoryAutopilotStore());
    const scope = { projectKey: PROJECT_KEY, repository: REPOSITORY, policy: makePolicy("observe", false) };
    const pr = { prNumber: 3, title: "PR", url: "https://github.com/org/repo/pull/3" };
    const first = engine.attachOrUpdateManualPr({ ...scope, ...pr, repositoryId: REPOSITORY, headOid: HEADS[0], changedFiles: ["readme.md"] });
    const [next] = engine.syncManualPrBatch({ ...scope, repositoryId: REPO_ID, items: [{ ...pr, headOid: HEADS[1] }] });
    expect(next!.run).toMatchObject({ id: first.run.id, changedFiles: [], prFilesIncomplete: true });
  });

  it("uses the current project mode for an already-tracked PR and holds incomplete file observations", () => {
    const engine = new FactoryAutopilotEngine(new InMemoryFactoryAutopilotStore());
    const pr = { prNumber: 5, title: "Large change", url: "https://github.com/org/repo/pull/5", headOid: HEADS[0] };
    const scope = { projectKey: PROJECT_KEY, repository: REPOSITORY, repositoryId: REPO_ID };
    const [created] = engine.syncManualPrBatch({
      ...scope, policy: makePolicy("semi_auto", false), items: [{ ...pr, filesIncomplete: true, checksState: "passed" }],
    });
    expect(created!.run.prFilesIncomplete).toBe(true);
    expect(created!.effects).toEqual([]);
    const [merged] = engine.syncManualPrBatch({
      ...scope, policy: makePolicy("observe", false), items: [{ ...pr, lifecycle: "merged", changedFiles: ["README.md"] }],
    });
    expect(merged!.run).toMatchObject({ id: created!.run.id, prLifecycle: "merged", policy: { autopilot: { mode: "observe" } } });
    expect(merged!.run.prFilesIncomplete).toBeUndefined();
    expect(merged!.effects).toEqual([]);
  });

  it("semi_auto never emits autonomous agent dispatches and client auto-merge cancels on any head change or non-clean state", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"open" | "closed" | "merged">("open", "closed", "merged"),
        fc.boolean(),
        fc.constantFrom<0 | 1>(0, 1),
        fc.constantFrom<"passed" | "failed" | "pending" | "absent" | "conflict">("passed", "failed", "pending", "absent", "conflict"),
        fc.constantFrom<"clean" | "mergeable" | "conflicting" | "dirty" | "blocked" | "unknown">("clean", "mergeable", "conflicting", "dirty", "blocked", "unknown"),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (lifecycle, draft, headIdx, checksState, mergeableState, handsOff, mergeHeld, forgeAutomationPaused) => {
          const store = new InMemoryFactoryAutopilotStore();
          let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
          const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
          const policy = makePolicy("semi_auto", false);
          const attached = engine.attachOrUpdateManualPr({
            projectKey: PROJECT_KEY,
            repository: REPOSITORY,
            repositoryId: REPO_ID,
            prNumber: 940,
            title: "Semi-auto client merge invariant",
            changedFiles: ["src/cache.ts"],
            url: "https://github.com/org/repo/pull/940",
            policy,
            headOid: HEADS[0],
            baseOid: BASE_OID,
            draft: false,
            checksState: "pending",
            mergeableState: "clean",
          });
          expect(attached.effects).toEqual([]);

          const armed = engine.applyEvent(PROJECT_KEY, attached.run.id, {
            kind: "client_merge_queued",
            prNumber: 940,
            prUrl: "https://github.com/org/repo/pull/940",
            headOid: HEADS[0],
            armedBy: "operator",
            at: ++clock,
          });
          expect(armed.effects).toEqual([]);
          expect(armed.run.clientMergeQueue?.status).toBe("waiting");

          const observedHead = HEADS[headIdx];
          const readiness = evaluateClientAutoMergeReadiness(
            armed.run,
            { lifecycle, draft, headOid: observedHead, checksState, mergeableState },
            { handsOff, mergeHeld, forgeAutomationPaused },
          );
          const shouldBeReady = lifecycle === "open"
            && !draft
            && observedHead === HEADS[0]
            && checksState === "passed"
            && (mergeableState === "clean" || mergeableState === "mergeable")
            && !handsOff
            && !mergeHeld
            && !forgeAutomationPaused;
          expect(readiness.ready).toBe(shouldBeReady);

          // Applying pr_observed with a moved head or terminal lifecycle MUST clear waiting status.
          const afterObserve = engine.applyEvent(PROJECT_KEY, attached.run.id, {
            kind: "pr_observed",
            prNumber: 940,
            prUrl: "https://github.com/org/repo/pull/940",
            headOid: observedHead,
            baseOid: BASE_OID,
            draft,
            lifecycle,
            checksState,
            mergeableState,
            at: ++clock,
          });
          expect(afterObserve.effects.map(({ kind }) => kind)).toEqual(lifecycle === "merged" ? ["run_post_merge"] : []);
          if (lifecycle === "merged") {
            expect(afterObserve.run.clientMergeQueue?.status).toBe("merged");
          } else if (lifecycle === "closed" || observedHead !== HEADS[0]) {
            expect(afterObserve.run.clientMergeQueue?.status).toBe("cancelled");
          } else {
            expect(afterObserve.run.clientMergeQueue?.status).toBe("waiting");
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
