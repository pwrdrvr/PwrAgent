import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import { createFactoryAutopilotSteward, type FactoryAutopilotStewardPorts } from "../factory/factory-autopilot-steward";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const HEAD_3 = "3".repeat(40);
const BASE_OID = "9".repeat(40);

function makePolicy(mode: FactoryPolicy["autopilot"]["mode"]): FactoryPolicy {
  const base = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  return {
    ...base,
    autopilot: { ...base.autopilot, mode },
  };
}

function makeThreadReview(id: string, findings: Array<{ path: string; line: number; title: string }>): ThreadReview {
  return {
    id,
    threadKey: "codex:thread-builder",
    backend: "codex",
    threadId: "thread-builder",
    status: "completed",
    title: `Review ${id}`,
    summary: "Managed review completed",
    createdAt: 1000,
    updatedAt: 1000,
    items: findings.map((finding, index) => ({
      id: `${id}-item-${index}`,
      title: finding.title,
      body: finding.title,
      priority: 1,
      status: "open",
      createdAt: 1000,
      updatedAt: 1000,
      codeLocation: {
        absolute_file_path: finding.path,
        line_range: { start: finding.line, end: finding.line },
      },
    })),
  } as unknown as ThreadReview;
}

describe("createFactoryAutopilotSteward (Slice 2 review & steward chain)", () => {
  it("chains pinned review -> steward auto-fix with human/bot comments -> undo note -> new-diff rounds -> 3-round cap", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-steward-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const store = new SqliteFactoryAutopilotStore(db);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const startPinnedReview = vi.fn<FactoryAutopilotStewardPorts["startPinnedReview"]>(async () => ({
      reviewId: "rev",
      threadRef: "pwragent://thread/rev?backend=codex",
    }));
    const dispatchStewardFix = vi.fn<FactoryAutopilotStewardPorts["dispatchStewardFix"]>(async () => ({
      threadRef: "pwragent://thread/steward?backend=codex",
      turnId: "turn-1",
    }));
    const postUndoNote = vi.fn<NonNullable<FactoryAutopilotStewardPorts["postUndoNote"]>>(async () => {});

    const steward = createFactoryAutopilotSteward(engine, {
      startPinnedReview,
      dispatchStewardFix,
      postUndoNote,
      now: () => ++clock,
    });

    const projectKey = "directory:/example/aster";
    const policy = makePolicy("enforce");

    // 1. PR checks pass at HEAD_1 -> automatically starts pinned review round 1 (full_diff).
    const attached = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 412,
      title: "Fix retry backoff",
      url: "https://github.com/northwind-labs/Aster/pull/412",
      policy,
      headOid: HEAD_1,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    await steward.handleTransition(attached);
    expect(startPinnedReview).toHaveBeenCalledTimes(1);
    expect(startPinnedReview.mock.calls[0]?.[0].scope).toMatchObject({
      round: 1,
      diffScope: "full_diff",
      baseCommitOid: BASE_OID,
      headCommitOid: HEAD_1,
    });

    // 2. Human + bot review comments arrive -> Steward prompt includes both.
    const commentsTransition = engine.applyEvent(projectKey, attached.run.id, {
      kind: "review_comments_observed",
      headOid: HEAD_1,
      comments: [
        { id: "c-human-1", author: "alice", authorKind: "human", body: "Please guard empty queue", path: "src/q.ts", line: 12, createdAt: ++clock },
        { id: "c-bot-1", author: "coderabbitai", authorKind: "bot", body: "Potential null dereference", path: "src/q.ts", line: 28, createdAt: ++clock },
      ],
      at: ++clock,
    });
    await steward.handleTransition(commentsTransition);
    expect(dispatchStewardFix).toHaveBeenCalledTimes(1);
    expect(dispatchStewardFix.mock.calls[0]?.[0].prompt).toContain("[human:alice]");
    expect(dispatchStewardFix.mock.calls[0]?.[0].prompt).toContain("[bot:coderabbitai]");

    // 3. Round 1 managed review completes with 1 blocker -> Steward auto-fix dispatches.
    await steward.ingestThreadReview(
      projectKey,
      attached.run.id,
      makeThreadReview("rev-r1", [{ path: "src/q.ts", line: 40, title: "Missing retry jitter" }]),
      HEAD_1,
      "pwragent://thread/rev-r1?backend=codex",
    );
    expect(dispatchStewardFix).toHaveBeenCalledTimes(2);

    // 4. Steward pushes HEAD_2 -> posts undo note exactly once.
    const push2 = await steward.recordStewardPush({
      projectKey,
      runId: attached.run.id,
      previousHeadOid: HEAD_1,
      headOid: HEAD_2,
      summary: "Add retry jitter and guard empty queue",
    });
    expect(push2.run.steps.at(-1)?.undoNote).toContain(`git revert ${HEAD_2.slice(0, 7)}`);
    expect(postUndoNote).toHaveBeenCalledTimes(1);

    // 5. Checks pass on HEAD_2 -> auto-starts round 2 with new_diff (HEAD_1..HEAD_2).
    const obs2 = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 412,
      title: "Fix retry backoff",
      url: "https://github.com/northwind-labs/Aster/pull/412",
      policy,
      headOid: HEAD_2,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    await steward.handleTransition(obs2);
    expect(startPinnedReview).toHaveBeenCalledTimes(2);
    expect(startPinnedReview.mock.calls[1]?.[0].scope).toMatchObject({
      round: 2,
      diffScope: "new_diff",
      baseCommitOid: HEAD_1,
      headCommitOid: HEAD_2,
    });

    // 6. Round 2 finds 1 new blocker -> Steward pushes HEAD_3 -> Round 3 finds 1 new blocker -> hits cap & routes to Needs you!
    await steward.ingestThreadReview(
      projectKey,
      attached.run.id,
      makeThreadReview("rev-r2", [{ path: "src/q.ts", line: 55, title: "Handle timeout cancellation" }]),
      HEAD_2,
    );
    await steward.recordStewardPush({
      projectKey,
      runId: attached.run.id,
      previousHeadOid: HEAD_2,
      headOid: HEAD_3,
      summary: "Handle timeout cancellation",
    });
    const obs3 = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 412,
      title: "Fix retry backoff",
      url: "https://github.com/northwind-labs/Aster/pull/412",
      policy,
      headOid: HEAD_3,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    await steward.handleTransition(obs3);
    expect(startPinnedReview).toHaveBeenCalledTimes(3);

    const r3 = await steward.ingestThreadReview(
      projectKey,
      attached.run.id,
      makeThreadReview("rev-r3", [{ path: "src/q.ts", line: 70, title: "Unhandled rejection edge case" }]),
      HEAD_3,
    );
    expect(r3.run.review.round).toBe(3);
    expect(r3.run.review.roundCapHit).toBe(true);
    expect(r3.run.status).toBe("needs_you");
    expect(r3.run.blockerKind).toBe("round_cap");
    // No round 4 auto-fix or review dispatched after cap!
    expect(dispatchStewardFix).toHaveBeenCalledTimes(3);
    expect(startPinnedReview).toHaveBeenCalledTimes(3);
  });

  it("never dispatches reviews, fixes, or undo notes in observe mode", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-steward-obs-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const store = new SqliteFactoryAutopilotStore(db);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const startPinnedReview = vi.fn(async () => undefined);
    const dispatchStewardFix = vi.fn(async () => undefined);
    const postUndoNote = vi.fn(async () => {});
    const steward = createFactoryAutopilotSteward(engine, {
      startPinnedReview,
      dispatchStewardFix,
      postUndoNote,
      now: () => ++clock,
    });

    const attached = engine.attachOrUpdateManualPr({
      projectKey: "directory:/example/aster",
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 413,
      title: "Observe mode PR",
      url: "https://github.com/northwind-labs/Aster/pull/413",
      policy: makePolicy("observe"),
      headOid: HEAD_1,
      baseOid: BASE_OID,
      draft: false,
      firstParty: true,
      lifecycle: "open",
      checksState: "passed",
    });
    await steward.handleTransition(attached);
    expect(startPinnedReview).not.toHaveBeenCalled();
    expect(dispatchStewardFix).not.toHaveBeenCalled();
    expect(postUndoNote).not.toHaveBeenCalled();
  });

  it("Findings 6 & 9: ingestManagedReviewFindings forwards onTransition, and failed/skipped Reviewer or Steward dispatches roll out of active", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-steward-fail-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const store = new SqliteFactoryAutopilotStore(db);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const projectKey = "directory:/example/aster";
    const policy = makePolicy("enforce");

    // 1. startPinnedReview returning undefined rolls run out of active into needs_you (frees concurrency slot).
    const onTransition = vi.fn();
    const steward = createFactoryAutopilotSteward(engine, {
      startPinnedReview: vi.fn(async () => undefined),
      dispatchStewardFix: vi.fn(async () => undefined),
      onTransition,
      now: () => ++clock,
    });
    const pr = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 414,
      title: "Skipped review dispatch",
      url: "https://github.com/northwind-labs/Aster/pull/414",
      policy,
      headOid: HEAD_1,
      baseOid: BASE_OID,
      checksState: "passed",
    });
    expect(pr.run.status).toBe("active");
    await steward.handleTransition(pr);

    const afterSkip = engine.readRun(projectKey, pr.run.id);
    expect(afterSkip?.status).toBe("needs_you");
    expect(afterSkip?.activeRole).toBeUndefined();
    expect(afterSkip?.blockerKind).toBe("review_blocked");
    expect(engine.readProjectSnapshot({ projectKey, policy, policyWarnings: [] }).activeRunCount).toBe(0);

    // 2. ingestManagedReviewFindings with 0 findings settles review -> Land and forwards onTransition!
    const ingested = await steward.ingestManagedReviewFindings({
      projectKey,
      runId: pr.run.id,
      reviewId: "turn-review-1",
      headOid: HEAD_1,
      findings: [],
      threadRef: "pwragent://thread/rev-1?backend=codex",
    });
    expect(ingested.run.stage).toBe("land");
    expect(ingested.run.review.settled).toBe(true);
    expect(onTransition).toHaveBeenCalledTimes(1);
  });

  it("blocks unowned PR triage when this host is not the singleton Refinery, while allowing locally owned thread PRs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-steward-refinery-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const store = new SqliteFactoryAutopilotStore(db);
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const projectKey = "directory:/example/aster";
    const startPinnedReview = vi.fn(async () => ({
      reviewId: "rev-local",
      threadRef: "pwragent://thread/rev-local?backend=codex",
    }));
    const isRefineryAuthorized = vi.fn(async () => ({
      authorized: false,
      detail: "Refinery is pinned to Linux Outpost. This host is in standby.",
    }));

    const steward = createFactoryAutopilotSteward(engine, {
      startPinnedReview,
      dispatchStewardFix: vi.fn(async () => undefined),
      isRefineryAuthorized,
      now: () => ++clock,
    });

    // 1. Unowned PR (no local builder/linkedThread): Refinery standby MUST block it.
    const unowned = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 710,
      title: "Unowned PR",
      url: "https://github.com/northwind-labs/Aster/pull/710",
      policy: makePolicy("enforce"),
      headOid: HEAD_1,
      baseOid: BASE_OID,
      checksState: "passed",
    });
    await steward.handleTransition(unowned);
    expect(isRefineryAuthorized).toHaveBeenCalledTimes(1);
    expect(startPinnedReview).not.toHaveBeenCalled();

    // 2. PR with a locally owned thread: Semi-auto/Steward runs even when this host is Refinery standby.
    const owned = engine.attachOrUpdateManualPr({
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 711,
      title: "Locally owned PR",
      url: "https://github.com/northwind-labs/Aster/pull/711",
      policy: makePolicy("enforce"),
      headOid: HEAD_1,
      baseOid: BASE_OID,
      checksState: "passed",
    });
    await steward.handleTransition({
      ...owned,
      run: {
        ...owned.run,
        threads: {
          ...owned.run.threads,
          builder: "pwragent://thread/local-thr-1?backend=codex",
        },
      },
    });
    expect(startPinnedReview).toHaveBeenCalledTimes(1);
  });
});
