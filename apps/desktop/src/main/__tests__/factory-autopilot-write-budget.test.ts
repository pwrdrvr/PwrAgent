import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createManualPrRun, FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { syncFactoryHeadlessInventory } from "../factory/factory-headless-inventory";
import { startFactoryInventoryScheduler } from "../factory/factory-inventory-scheduler";
import { createClientAutoMergeCoordinator, type ClientAutoMergeCoordinator } from "../factory/factory-autopilot-live-pr";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { StateDb } from "../state/state-db";
import { computePrStatusTransition } from "../pr-status/pr-transitions";
import { mergeEvidence } from "./helpers/factory-merge-evidence";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

it("keeps Factory Autopilot run lifecycle writes bounded with zero writes on unchanged polls", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const policy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });

  const projectKey = "directory:/example/aster";
  const headOid = "1".repeat(40);
  const baseOid = "2".repeat(40);

  const { writes } = await measureSqliteWrites(() => {
    // 1. Attach manual PR (1 commit for run + initial observe entry).
    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 412,
      title: "Fix queue retry",
      url: "https://github.com/northwind-labs/Aster/pull/412",
      policy,
      headOid,
      baseOid,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });

    // 2. Repeated unchanged polls write nothing (0 commits).
    for (let i = 0; i < 5; i += 1) {
      engine.attachOrUpdateManualPr({
        projectKey,
        repository: "northwind-labs/Aster",
        repositoryId: "repo-A",
        prNumber: 412,
        title: "Fix queue retry",
        url: "https://github.com/northwind-labs/Aster/pull/412",
        policy,
        headOid,
        baseOid,
        draft: false,
        firstParty: true,
        lifecycle: "open",
        checksState: "passed",
      });
    }

    // 3. Pause, resume, take over (3 commits total; duplicate take over writes nothing).
    engine.applyEvent(projectKey, attached.run.id, { kind: "pause", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "resume", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "take_over", actor: "operator", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "take_over", actor: "operator", at: ++clock });
  });

  expect(writes.commits).toBe(4);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-lifecycle",
    note: "One commit on initial PR attach (with observe entry), zero commits on repeated unchanged polls and duplicate controls, one commit each for pause, resume, and take over.",
    writes,
  });
});

it("keeps Factory Autopilot Slice 2 review and steward chain writes bounded with zero writes on duplicate findings/comments", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-review-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode: "enforce" as const } };
  const projectKey = "directory:/example/aster";
  const head1 = "1".repeat(40);
  const head2 = "2".repeat(40);
  const baseOid = "9".repeat(40);

  const attached = engine.attachOrUpdateManualPr({
    projectKey,
    repository: "northwind-labs/Aster",
    repositoryId: "repo-A",
    prNumber: 420,
    title: "Steward budget",
    url: "https://github.com/northwind-labs/Aster/pull/420",
    policy,
    headOid: head1,
    baseOid,
    draft: false,
    firstParty: true,
    lifecycle: "open",
    checksState: "passed",
  });

  const { writes } = await measureSqliteWrites(() => {
    // 1. Review round 1 finding -> 1 commit; duplicate reviewId writes nothing.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_completed",
      headOid: head1,
      reviewId: "rev-1",
      findings: [{ path: "src/a.ts", line: 10, severity: "blocker", summary: "Fix edge case" }],
      at: ++clock,
    });
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_completed",
      headOid: head1,
      reviewId: "rev-1",
      findings: [{ path: "src/a.ts", line: 10, severity: "blocker", summary: "Fix edge case" }],
      at: ++clock,
    });
    // 2. Human + bot comment -> 1 commit; re-observing same comments writes nothing.
    const comments = [
      { id: "c1", author: "alice", authorKind: "human" as const, body: "Add test", createdAt: ++clock },
      { id: "c2", author: "bot", authorKind: "bot" as const, body: "Nit", createdAt: ++clock },
    ];
    engine.applyEvent(projectKey, attached.run.id, { kind: "review_comments_observed", headOid: head1, comments, at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "review_comments_observed", headOid: head1, comments, at: ++clock });
    // 3. Steward push -> 1 commit.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "steward_pushed",
      previousHeadOid: head1,
      headOid: head2,
      summary: "Fixed edge case and comments",
      at: ++clock,
    });
  });

  expect(writes.commits).toBe(3);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-review-chain",
    note: "One commit per review completion, new review comments batch, and steward push; zero commits for duplicate review IDs or repeated comments.",
    writes,
  });
});

it("keeps Factory Autopilot Slice 3 seat assessment and enqueue writes bounded", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-seats-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode: "enforce" as const } };
  const projectKey = "directory:/example/aster";
  const head1 = "1".repeat(40);
  const baseOid = "9".repeat(40);

  const attached = engine.attachOrUpdateManualPr({
    projectKey,
    repository: "northwind-labs/Aster",
    repositoryId: "repo-A",
    prNumber: 421,
    title: "Seat enqueue budget",
    url: "https://github.com/northwind-labs/Aster/pull/421",
    policy,
    headOid: head1,
    baseOid,
    draft: false,
    firstParty: true,
    lifecycle: "open",
    checksState: "passed",
  });
  engine.applyEvent(projectKey, attached.run.id, {
    kind: "review_completed",
    headOid: head1,
    reviewId: "rev-clean",
    findings: [],
    at: ++clock,
  });

  const { writes } = await measureSqliteWrites(() => {
    // 1. Risk assessment (medium -> 1 human seat needed): 1 commit.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "risk_assessed",
      commitOid: head1,
      changedFiles: ["packages/shared/src/cache.ts"],
      band: "medium",
      score: 1.7,
      jevMissing: false,
      at: ++clock,
    });
    // 2. Human approval fills seat & enqueues: 1 commit; duplicate approval writes nothing.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "approval_recorded",
      approval: { actor: "alice", actorKind: "human", commitOid: head1, approvedAt: ++clock, source: "github" },
      at: ++clock,
    });
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "approval_recorded",
      approval: { actor: "alice", actorKind: "human", commitOid: head1, approvedAt: ++clock, source: "github" },
      at: ++clock,
    });
  });

  expect(writes.commits).toBe(2);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-seats-enqueue",
    note: "One commit for seat evaluation and one commit for human approval + enqueue transition; zero commits for duplicate approvals.",
    writes,
  });
});

it("keeps Factory Autopilot Slice 4 intake and triage writes bounded with zero writes on duplicate intake polls", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-intake-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode: "observe" as const } };
  const projectKey = "directory:/example/aster";

  const { writes } = await measureSqliteWrites(() => {
    // 1. Start issue run (1 commit), then repeat 5 duplicate polls (0 commits).
    const started = engine.startIssueRun({
      projectKey,
      repository: "northwind-labs/Aster",
      source: { kind: "issue", workItem: { provider: "linear", id: "lin-1" }, referenceLabel: "PWR-301" },
      title: "Fix retry timer",
      policy,
    });
    for (let i = 0; i < 5; i += 1) {
      engine.startIssueRun({
        projectKey,
        repository: "northwind-labs/Aster",
        source: { kind: "issue", workItem: { provider: "linear", id: "lin-1" }, referenceLabel: "PWR-301" },
        title: "Fix retry timer",
        policy,
      });
    }
    // 2. Apply triage completion (1 commit with observe entries).
    engine.applyEvent(projectKey, started.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready",
        rawRoute: "agent-ready",
        kind: "bug",
        sensitive: "none",
        specNeeded: 0.2,
        duplicateOf: "none",
        overriddenBySensitive: false,
        probabilities: { route: { "agent-ready": 0.9 } },
        candidates: [],
        triagedAt: ++clock,
      },
      at: ++clock,
    });
  });

  expect(writes.commits).toBe(2);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-intake-triage",
    note: "One commit to create an intake issue run, zero commits for repeated intake polls, one commit to persist Jev triage result and observe entries.",
    writes,
  });
});

it("keeps Factory Autopilot Slice 5 spec gate and verification writes bounded", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-exec-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = {
    ...basePolicy,
    autopilot: { ...basePolicy.autopilot, mode: "enforce" as const },
    triage: { ...basePolicy.triage, specNeededThreshold: 0.6 },
    verify: { commands: ["pnpm typecheck"], uiPaths: ["apps/desktop/src/renderer/**"] },
  };
  const projectKey = "directory:/example/aster";
  const head1 = "1".repeat(40);
  const baseOid = "9".repeat(40);

  const started = engine.startIssueRun({
    projectKey,
    repository: "northwind-labs/Aster",
    source: { kind: "issue", workItem: { provider: "linear", id: "lin-505" }, referenceLabel: "PWR-505" },
    title: "Spec and verify write budget",
    policy,
  });
  engine.applyEvent(projectKey, started.run.id, {
    kind: "triage_completed",
    result: {
      route: "agent-ready",
      rawRoute: "agent-ready",
      kind: "feature",
      sensitive: "none",
      specNeeded: 0.85,
      duplicateOf: "none",
      overriddenBySensitive: false,
      probabilities: {},
      candidates: [],
      triagedAt: ++clock,
    },
    at: ++clock,
  });

  const { writes } = await measureSqliteWrites(() => {
    // 1. Spec drafted: 1 commit.
    engine.applyEvent(projectKey, started.run.id, {
      kind: "spec_drafted",
      specPrUrl: "https://github.com/northwind-labs/Aster/pull/505",
      openQuestions: 0,
      at: ++clock,
    });
    // Agent approval is rejected (0 commits).
    engine.applyEvent(projectKey, started.run.id, {
      kind: "spec_approved",
      actor: "agent",
      actorKind: "agent",
      at: ++clock,
    });
    // 2. Human spec approval: 1 commit.
    engine.applyEvent(projectKey, started.run.id, {
      kind: "spec_approved",
      actor: "alice",
      actorKind: "human",
      at: ++clock,
    });
    // 3. Builder PR observed -> verify: 1 commit.
    engine.applyEvent(projectKey, started.run.id, {
      kind: "pr_observed",
      prNumber: 506,
      prUrl: "https://github.com/northwind-labs/Aster/pull/506",
      headOid: head1,
      baseOid,
      checksState: "passed",
      changedFiles: ["packages/owner-core/src/a.ts"],
      at: ++clock,
    });
    // 4. Verifier passed -> review: 1 commit.
    engine.applyEvent(projectKey, started.run.id, {
      kind: "verifier_completed",
      headOid: head1,
      passed: true,
      artifacts: [{ kind: "log", label: "typecheck.log", reference: "/tmp/typecheck.log" }],
      detail: "typecheck passed",
      at: ++clock,
    });
  });

  expect(writes.commits).toBe(4);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-spec-verify",
    note: "One commit each for spec drafted, human spec approval (zero for rejected agent approval), builder PR observation, and verifier pass.",
    writes,
  });
});

it("keeps Factory Autopilot Slice 6 post-merge and revert watch writes bounded", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-postmerge-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode: "enforce" as const } };
  const projectKey = "directory:/example/aster";
  const head1 = "1".repeat(40);
  const merge1 = "5".repeat(40);
  const revert1 = "6".repeat(40);

  const attached = engine.attachOrUpdateManualPr({
    projectKey,
    repository: "northwind-labs/Aster",
    repositoryId: "repo-A",
    prNumber: 620,
    title: "Post-merge write budget",
    url: "https://github.com/northwind-labs/Aster/pull/620",
    policy,
    headOid: head1,
    checksState: "passed",
  });

  const { writes } = await measureSqliteWrites(() => {
    // 1. PR merged: 1 commit.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "pr_observed",
      prNumber: 620,
      prUrl: "https://github.com/northwind-labs/Aster/pull/620",
      headOid: head1,
      mergeCommitOid: merge1,
      lifecycle: "merged",
      at: ++clock,
    });
    // 2. Post-merge follow-up complete: 1 commit.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "post_merge_completed",
      mergeCommitOid: merge1,
      requesterNotified: true,
      requesterNotice: "Merged #620",
      changelogAppended: true,
      changelogEntry: "- Post-merge write budget (#620)",
      at: ++clock,
    });
    // 3. Revert detected on main: 1 commit; duplicate detection writes 0 commits.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "main_revert_detected",
      revertCommitOid: revert1,
      revertSubject: 'Revert "Post-merge write budget" (#620)',
      evalCaseId: "pr620-revert-6666666",
      at: ++clock,
    });
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "main_revert_detected",
      revertCommitOid: revert1,
      revertSubject: 'Revert "Post-merge write budget" (#620)',
      evalCaseId: "pr620-revert-6666666",
      at: ++clock,
    });
  });

  expect(writes.commits).toBe(3);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-post-merge",
    note: "One commit each for PR merge, post-merge follow-up completion, and main revert detection; zero commits for repeated revert observations.",
    writes,
  });
});

it("keeps Factory Autopilot semi-auto walkthrough actions bounded with zero writes on duplicate snooze, queue, or spend", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-semi-auto-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode: "semi_auto" as const } };
  const projectKey = "directory:/example/aster";
  const head1 = "1".repeat(40);
  const baseOid = "9".repeat(40);

  const attached = engine.attachOrUpdateManualPr({
    projectKey,
    repository: "northwind-labs/Aster",
    repositoryId: "repo-A",
    prNumber: 650,
    title: "Semi-auto walkthrough budget",
    url: "https://github.com/northwind-labs/Aster/pull/650",
    policy,
    headOid: head1,
    baseOid,
    draft: false,
    firstParty: true,
    lifecycle: "open",
    mergeableState: "clean",
    checksState: "pending",
  });

  const snoozeUntil = clock + 7_200_000;
  const { writes } = await measureSqliteWrites(() => {
    // 1. Snooze run -> 1 commit; duplicate same snooze timestamp -> 0 commits.
    engine.applyEvent(projectKey, attached.run.id, { kind: "snooze_updated", snoozedUntil: snoozeUntil, at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "snooze_updated", snoozedUntil: snoozeUntil, at: ++clock });

    // 2. Arm client-side auto-merge -> 1 commit; re-arming same head -> 0 commits.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "client_merge_queued",
      prNumber: 650,
      prUrl: "https://github.com/northwind-labs/Aster/pull/650",
      headOid: head1,
      armedBy: "operator",
      at: ++clock,
    });
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "client_merge_queued",
      prNumber: 650,
      prUrl: "https://github.com/northwind-labs/Aster/pull/650",
      headOid: head1,
      armedBy: "operator",
      at: ++clock,
    });

    // 3. Cancel client-side auto-merge -> 1 commit; duplicate cancel -> 0 commits.
    engine.applyEvent(projectKey, attached.run.id, { kind: "client_merge_cancelled", reason: "Cancelled by operator", at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "client_merge_cancelled", reason: "Cancelled by operator", at: ++clock });

    // 4. Sync finalized thread spend -> 1 commit; unchanged spend poll -> 0 commits.
    engine.applyEvent(projectKey, attached.run.id, { kind: "spend_recorded", totalSpendUsd: 1.85, at: ++clock });
    engine.applyEvent(projectKey, attached.run.id, { kind: "spend_recorded", totalSpendUsd: 1.85, at: ++clock });
  });

  expect(writes.commits).toBe(4);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-semi-auto-walkthrough",
    note: "One commit each for snooze, arming client auto-merge, cancelling client auto-merge, and spend increase; zero commits on repeated unchanged polls or duplicate commands.",
    writes,
  });
});

it("keeps Factory Autopilot two-tier review triage writes bounded with zero writes on duplicate or stale-head triage", async () => {
  const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-review-triage-budget-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = new SqliteFactoryAutopilotStore(db);
  let clock = 1_790_000_000_000;
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = { ...basePolicy, autopilot: { ...basePolicy.autopilot, mode: "enforce" as const } };
  const projectKey = "directory:/example/aster";
  const head1 = "1".repeat(40);
  const head2 = "2".repeat(40);
  const baseOid = "9".repeat(40);

  const attached = engine.attachOrUpdateManualPr({
    projectKey,
    repository: "northwind-labs/Aster",
    repositoryId: "repo-A",
    prNumber: 710,
    title: "Two-tier review triage budget",
    url: "https://github.com/northwind-labs/Aster/pull/710",
    policy,
    headOid: head1,
    baseOid,
    draft: false,
    firstParty: true,
    lifecycle: "open",
    checksState: "passed",
  });

  const triage1 = {
    headOid: head1,
    baseOid,
    scope: "first_review" as const,
    commitCount: 1,
    unitMode: "hunks" as const,
    totalUnits: 6,
    threshold: 0.5,
    protectedPaths: [],
    tier2SkippedClean: false,
    claims: { intent: "Retry policy", statedRisk: "Low", touchedAreas: ["API"] },
    tier1: { provider: "typesafe_jev" as const, modelLabel: "Jev", calls: 3, estimatedUsd: 0.003, durationMs: 1_200 },
    tier2: { batchesDispatched: 1, maxAgentBatches: 2, estimatedUsd: 0.12, statusLabel: "done" },
    batches: [{
      category: "API" as const,
      hunks: 6,
      files: ["webhooks/retry.ts"],
      score: 0.78,
      note: "Retry cap widened.",
      route: "agent" as const,
      alwaysHumanMatches: [],
    }],
    findings: [{
      id: "f-1",
      batchCategory: "API" as const,
      severity: "block" as const,
      title: "Add circuit breaker",
      location: "webhooks/retry.ts:44",
      body: "Guard burst retries.",
      status: "final" as const,
    }],
    verdict: "request_changes" as const,
    commitsTable: [{
      oid: head1,
      message: "Initial retry policy",
      scope: "full" as const,
      tier1Usd: 0.003,
      tier2Usd: 0.12,
      verdict: "1 blocker",
      isHead: true,
      superseded: false,
      reviewedAt: clock + 1,
    }],
    triagedAt: clock + 1,
  };

  const { writes } = await measureSqliteWrites(() => {
    // 1. Persist Tier-1/Tier-2 triage for head1 -> 1 commit.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_triage_completed",
      headOid: head1,
      triage: triage1,
      at: ++clock,
    });
    // 2. Duplicate triage replay -> 0 commits.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_triage_completed",
      headOid: head1,
      triage: triage1,
      at: ++clock,
    });
    // 3. Stale-head triage -> 0 commits.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_triage_completed",
      headOid: head2,
      triage: { ...triage1, headOid: head2 },
      at: ++clock,
    });
    // 4. Advance head to head2 (invalidates head1 clearance -> 1 commit).
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "pr_observed",
      prNumber: 710,
      prUrl: "https://github.com/northwind-labs/Aster/pull/710",
      headOid: head2,
      baseOid,
      checksState: "passed",
      at: ++clock,
    });
    // 5. Persist clean delta triage on head2 -> 1 commit.
    engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_triage_completed",
      headOid: head2,
      triage: {
        ...triage1,
        headOid: head2,
        lastReviewedHeadOid: head1,
        scope: "delta",
        tier2SkippedClean: true,
        tier2: { batchesDispatched: 0, maxAgentBatches: 2, estimatedUsd: 0, statusLabel: "skipped" },
        batches: [{
          category: "API",
          hunks: 2,
          files: ["webhooks/retry.ts"],
          score: 0.14,
          note: "Circuit breaker added.",
          route: "clear",
          alwaysHumanMatches: [],
        }],
        findings: [],
        verdict: "clean",
        commitsTable: [
          { ...triage1.commitsTable[0]!, isHead: false, superseded: true, verdict: "superseded" },
          {
            oid: head2,
            message: "Add circuit breaker",
            scope: "delta",
            tier1Usd: 0.002,
            tier2Usd: 0,
            verdict: "clean",
            isHead: true,
            superseded: false,
            reviewedAt: clock + 1,
          },
        ],
        triagedAt: clock + 1,
      },
      at: ++clock,
    });
  });

  expect(writes.commits).toBe(3);
  expectSqliteWriteBudget({
    scenario: "factory-autopilot-review-triage",
    note: "One commit per head triage snapshot and one commit on head advance supersession; zero commits on duplicate or stale-head triage.",
    writes,
  });
});

it.each(["unchanged", "merged", "blocked"] as const)("budgets a headless inventory tick (%s)", async (outcome) => {
  const prev = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "factory-periodic-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  const projectKey = "directory:/example";
  const headOid = "a".repeat(40);
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: headOid, found: true });
  policy.autopilot.mode = "semi_auto";
  const runtime = createOwnerFactoryAutopilot({
    store: new SqliteFactoryAutopilotStore(db), leaseHeld: () => true, resolveProjectDir: async () => dir,
    readLocalPolicy: () => ({ prImport: "all" }),
    policyReader: { readDefaultBranchPolicy: async () => ({ policy, warnings: [] }) },
    onClientMergeCandidate: (run, state) => coordinator.evaluateRun(run, state),
  });
  const coordinator: ClientAutoMergeCoordinator = createClientAutoMergeCoordinator(runtime.engine, {
    readGuards: () => ({}),
    readLiveState: async () => ({ headOid, lifecycle: "open", draft: false, mergeableState: "clean",
      repositoryId: "repo", checksPassedAtHead: true }),
    squashMergePullRequest: async () => ({ merged: outcome === "merged", summary: outcome }),
  });
  const inventory: FactoryProjectProjection = {
    projectKey, authority: { source: "local_owner_github", observedAt: 1 },
    repository: { host: "github.com", owner: "org", name: "repo", id: "repo" }, inventory: "observed", truncated: false,
    pullRequests: [{
      number: 1, title: "Fix", url: "https://github.com/org/repo/pull/1", lifecycle: "open", firstParty: true, draft: false,
      revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
      activity: { changedFiles: ["src/index.ts"], checks: "pending", mergeable: "clean" },
    }],
  };
  const scheduler = startFactoryInventoryScheduler({
    list: async () => [{ key: projectKey, path: dir, label: "Example", tracked: true }],
    mode: async () => policy.autopilot.mode, leaseHeld: () => true, failed: (err) => { throw err; },
    sync: (_project, active) => syncFactoryHeadlessInventory(projectKey, inventory, active, runtime,
      async () => ({ data: { repository: { id: "repo" } } }),
      async () => { throw new Error("Unexpected commit observer"); }),
  });
  try {
    await scheduler.tick();
    expect(runtime.engine.listRuns(projectKey)).toHaveLength(1);
    const run = runtime.engine.listRuns(projectKey)[0]!;
    if (outcome !== "unchanged") {
      await runtime.command({ action: "queue_client_auto_merge", projectKey, runId: run.id, headOid,
        prNumber: 1, prUrl: run.prUrl! });
      expect(runtime.engine.readRun(projectKey, run.id)?.clientMergeQueue?.status).toBe("waiting");
      inventory.pullRequests[0]!.activity!.checks = "passed";
    }
    const { writes } = await measureSqliteWrites(() => scheduler.tick());
    if (outcome !== "unchanged") {
      expect(runtime.engine.readRun(projectKey, run.id)?.clientMergeQueue?.status).toBe(outcome);
      expectSqliteWriteBudget({ scenario: `factory-headless-client-merge-${outcome}`, writes,
        note: "One green inventory observation, followed by the armed merge attempt and its terminal result." });
      return;
    }
    expectSqliteWriteBudget({ scenario: "factory-headless-unchanged-poll", writes,
      note: "Repeated identical GitHub inventory at the owner scheduler entry point performs zero commits." });
  } finally {
    scheduler.stop();
    db.close();
    if (prev === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(["base-only", "mixed"] as const)("budgets revocation on a %s advance", async (kind) => {
  const prev = process.env[SQLITE_WRITE_METRICS_ENV];
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const dir = await mkdtemp(path.join(tmpdir(), "factory-base-tip-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    if (prev === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = prev;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = new SqliteFactoryAutopilotStore(db);
  const projectKey = "directory:/fixture/aster";
  const repository = "northwind/Aster";
  const headOid = "a".repeat(40);
  const baseOid = "b".repeat(40);
  const url = "https://github.com/northwind/Aster/pull/42";
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: baseOid, found: true });
  const run = createManualPrRun({
    projectKey, repository, repositoryId: repository, url, prNumber: 42, title: "Fixture", headOid, baseOid, policy, now: 1,
  });
  run.conditionalMergeGate = {
    projectKey, repository, prNumber: 42, prUrl: url, id: run.id, threadBackend: "codex", threadId: run.id,
    threadRef: "fixture", method: "squash", requestedSkills: [], instructions: "", armedAt: 1, updatedAt: 1,
    status: "waiting_review_and_ci", assessment: mergeEvidence(headOid, baseOid).assessment, riskBand: "low",
  };
  if (kind === "mixed") {
    run.clientMergeQueue = {
      status: "waiting", prNumber: 42, prUrl: url, headOid, method: "squash", armedBy: "operator", armedAt: 1, updatedAt: 1,
    };
  }
  store.saveRunAndObserveEntries(undefined, run, []);
  const notified = Promise.withResolvers<void>();
  const calls: string[] = [];
  const runtime = createOwnerFactoryAutopilot({
    store, leaseHeld: () => true, resolveProjectDir: async () => dir,
    policyReader: { readDefaultBranchPolicy: async () => { calls.push("policy"); return { policy, warnings: [] }; } },
    onTransition: () => { calls.push("automation"); notified.resolve(); },
    onError: (message) => calls.push(message),
  });
  const pr = { provider: "github.com" as const, org: "northwind", repo: "Aster", number: 42, url,
    headSha: headOid, baseSha: baseOid, state: "passing" as const };
  const advanced = { ...pr, baseSha: "c".repeat(40), headSha: kind === "mixed" ? "d".repeat(40) : headOid };
  const event = computePrStatusTransition(pr, advanced);
  expect(event).toBeDefined();
  const { writes } = await measureSqliteWrites(async () => {
    runtime.observePrStatusTransition(event!);
    runtime.observePrStatusTransition(event!);
    if (kind === "mixed") await notified.promise;
  });
  const saved = store.readRun(projectKey, run.id)!;
  expect(saved.baseOid).toBe(advanced.baseSha);
  expect(saved.conditionalMergeGate?.assessment).toBeUndefined();
  expect(saved.conditionalMergeGate?.recommendation).toBe("hold");
  if (kind === "mixed") {
    expect(saved.clientMergeQueue?.status).toBe("cancelled");
    expect(writes.commits).toBe(2);
    expectSqliteWriteBudget({
      scenario: "factory-mixed-pr-revocation", writes,
      note: "One synchronous commit revokes the claim and queue together. One guarded commit applies the latest PR snapshot.",
    });
    return;
  }
  expect(calls).toEqual([]);
  expect(writes.commits).toBe(1);
  expectSqliteWriteBudget({
    scenario: "factory-base-only-invalidation", writes,
    note: "One commit to invalidate the saved assessment. Duplicate base notifications make zero writes.",
  });
});
