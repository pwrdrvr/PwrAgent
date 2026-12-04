import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { collectFactoryLocalPrStates, type FactoryLocalPrStatePorts } from "../factory/factory-local-pr-state";
import {
  FactoryReviewCoverageRuntime,
  summarizePostReviewTurns,
  readReviewCoverageAnswers,
  type FactoryReviewCoverageRuntimePorts,
  type ReviewCoverageDecisionPort,
  type ReviewCoverageVerdictStore,
} from "../factory/factory-review-coverage-runtime";
import {
  buildReviewCoverageInterdiffExcerpt,
  interdiffNormalizedPatchMaps,
  normalizeUnifiedDiffByFile,
  type ReviewCoverageGitDelta,
  type ReviewCoverageInterdiffFile,
} from "../factory/factory-review-staleness";
import type { FactoryReviewCoverageVerdictRow } from "../storage/factory-admission-storage";

const REPO = { host: "github.com" as const, owner: "northwind-labs", name: "Aster" };
const BASE = "b".repeat(40);
const sha = fc.stringMatching(/^[0-9a-f]{40}$/);

function makeReview(overrides: Partial<ThreadReview> & { id: string; headCommit: string }): ThreadReview {
  const { headCommit, ...rest } = overrides;
  return {
    backend: "codex",
    threadId: "t-1",
    sourceKey: `review:${overrides.id}`,
    title: "Managed review",
    status: "handled",
    items: [],
    createdAt: 1_000,
    updatedAt: 2_000,
    context: {
      workspacePath: "/example/aster",
      headCommit,
      pullRequest: {
        provider: "github.com",
        org: "northwind-labs",
        repo: "Aster",
        number: 10,
        url: "https://github.com/northwind-labs/Aster/pull/10",
      },
    },
    ...rest,
  };
}

function localPorts(
  reviews: ThreadReview[],
  evaluate?: FactoryLocalPrStatePorts["evaluateReviewCoverage"],
  running = false,
): FactoryLocalPrStatePorts {
  return {
    linkedThreadKeys: () => new Set(["codex:t-1"]),
    readOverlays: async () => ({}),
    isArchived: () => false,
    hasActiveTurn: () => running,
    liveReviews: () => [],
    iterateThreadReviews: () => reviews,
    ...(evaluate ? { evaluateReviewCoverage: evaluate } : {}),
  };
}

function delta(overrides: Partial<ReviewCoverageGitDelta>): ReviewCoverageGitDelta {
  return { files: [], interdiff: [], ...overrides };
}

const IN_SCOPE_LOGIC = delta({
  files: [{ path: "apps/desktop/src/main/factory/factory-board-loader.ts", added: 12, deleted: 3 }],
  reviewedFootprint: ["apps/desktop/src/main/factory/factory-board-loader.ts"],
  mergeBase: BASE,
  interdiff: [{
    path: "apps/desktop/src/main/factory/factory-board-loader.ts",
    introduced: ["+  if (!head) return;"],
    dropped: [],
  }],
});

function covering(): ReviewCoverageDecisionPort & { calls: number } {
  const port = {
    label: "test",
    calls: 0,
    async ask() {
      port.calls += 1;
      return { coverage: "covered", dominant_change: "review_finding_fix", narrative_matches_diff: true, residual_risk: "low" };
    },
  };
  return port;
}

function runtime(overrides: Partial<FactoryReviewCoverageRuntimePorts>) {
  return new FactoryReviewCoverageRuntime({
    operatorRequiresExactHead: () => false,
    readDelta: async () => IN_SCOPE_LOGIC,
    modelWaitMs: 1_000,
    ...overrides,
  });
}

function evaluateWith(coverage: FactoryReviewCoverageRuntime): FactoryLocalPrStatePorts["evaluateReviewCoverage"] {
  return (request) => coverage.evaluate({
    prKey: request.prKey,
    projectDir: "/example/aster",
    currentHead: request.headOid,
    ...(request.baseOid ? { baseSha: request.baseOid } : {}),
    anchor: request.anchor,
    agentRunning: request.agentRunning,
    threads: request.threads,
  });
}

describe("Factory local PR state review coverage", () => {
  // Broken rule (pre-fix): a settled review stopped counting as soon as the
  // head moved, even when the only change was a rebase onto the base branch.
  it("keeps a PR ready after a rebase-only head move following a settled review", async () => {
    await fc.assert(fc.asyncProperty(
      sha,
      fc.option(sha, { nil: undefined }),
      sha,
      fc.integer({ min: 0, max: 3 }),
      async (reviewedHead, fixedThroughCommit, head, olderDismissed) => {
        fc.pre(head !== reviewedHead && head !== fixedThroughCommit);
        const resolveDecisionPort = vi.fn(async () => covering());
        const coverage = runtime({ readDelta: async () => delta({ patchEqual: true }), resolveDecisionPort });
        const reviews = [
          makeReview({
            id: "settled",
            headCommit: reviewedHead,
            createdAt: 5_000,
            ...(fixedThroughCommit ? { fixedThroughCommit } : {}),
          }),
          ...Array.from({ length: olderDismissed }, (_, index) =>
            makeReview({ id: `old-${index}`, headCommit: reviewedHead, status: "dismissed", createdAt: 100 + index })),
        ];
        const states = await collectFactoryLocalPrStates(
          REPO,
          [{ number: 10, headOid: head, baseOid: BASE }],
          10_000,
          localPorts(reviews, evaluateWith(coverage)),
        );
        expect(states.get(10)?.managedReview).toBe("settled");
        expect(states.get(10)?.reviewCoverage).toMatchObject({
          mode: "substantial",
          verdict: "covered",
          reasonCode: "rebase_only",
          judgedBy: "deterministic",
          currentHead: head,
        });
        expect(resolveDecisionPort).not.toHaveBeenCalled();
      },
    ), { numRuns: 40 });
  });

  it("keeps the shrunk pre-fix counterexample ready: settled review, then a rebased head", async () => {
    const coverage = runtime({ readDelta: async () => delta({ patchEqual: true }) });
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: "0000000aaaaa0aaa00a0a00aaa00a0aa0aa00aaa", baseOid: BASE }],
      10_000,
      localPorts([makeReview({ id: "settled", headCommit: "aa00aaa0a000aa0aa00aa0000a0aaa0aaaa0aaaa" })], evaluateWith(coverage)),
    );
    expect(states.get(10)).toMatchObject({ managedReview: "settled", reviewCoverage: { reasonCode: "rebase_only" } });
  });

  it("is strict when the operator requires the exact head", async () => {
    const coverage = runtime({ operatorRequiresExactHead: () => true, readDelta: async () => delta({ patchEqual: true }) });
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: "d".repeat(40), baseOid: BASE }],
      10_000,
      localPorts([makeReview({ id: "r", headCommit: "a".repeat(40) })], evaluateWith(coverage)),
    );
    expect(states.get(10)?.managedReview).toBeUndefined();
    expect(states.get(10)?.reviewCoverage).toMatchObject({ mode: "exact_head", reasonCode: "strict_head_moved" });
  });

  it("keeps exact-only coverage without a runtime", async () => {
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: "d".repeat(40) }],
      10_000,
      localPorts([makeReview({ id: "r", headCommit: "a".repeat(40) })]),
    );
    expect(states.get(10)?.managedReview).toBeUndefined();
    expect(states.get(10)?.reviewCoverage).toBeUndefined();
    const exact = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: "a".repeat(40) }],
      10_000,
      localPorts([makeReview({ id: "r", headCommit: "a".repeat(40) })]),
    );
    expect(exact.get(10)).toMatchObject({ managedReview: "settled", reviewCoverage: { reasonCode: "exact_head" } });
  });

  it("reports the newest review's open findings even when it read an older head", async () => {
    const states = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: "d".repeat(40), baseOid: BASE }],
      10_000,
      localPorts([
        makeReview({ id: "old", headCommit: "a".repeat(40), createdAt: 1_000 }),
        makeReview({
          id: "new",
          headCommit: "c".repeat(40),
          status: "open",
          createdAt: 2_000,
          items: [
            { id: "i1", title: "Race", body: "", status: "open" } as ThreadReview["items"][number],
            { id: "i2", title: "Leak", body: "", status: "open" } as ThreadReview["items"][number],
          ],
        }),
      ], evaluateWith(runtime({}))),
    );
    expect(states.get(10)).toMatchObject({
      managedReview: "open_findings",
      openReviewFindings: 2,
      reviewCoverage: { verdict: "needs_review", reasonCode: "open_findings" },
    });
  });
});

describe("FactoryReviewCoverageRuntime", () => {
  const anchor = {
    reviewId: "review-1",
    reviewedHead: "a".repeat(40),
    fixedThrough: "c".repeat(40),
    settled: true,
    openFindings: 0,
    createdAt: 1_000,
    findings: [],
  };
  const request = {
    prKey: "github.com/northwind-labs/aster#10",
    projectDir: "/example/aster",
    currentHead: "d".repeat(40),
    baseSha: BASE,
    anchor,
    threads: [{ backend: "codex" as const, threadId: "t-1" }],
  };

  it("fails closed when no decision model is configured or it errors", async () => {
    const none = runtime({ resolveDecisionPort: async () => undefined });
    expect(await none.evaluate(request)).toMatchObject({
      verdict: "needs_review",
      reasonCode: "decision_model_unavailable",
      reason: "Decision model unavailable; exact-head check applies",
    });
    const failing = runtime({
      resolveDecisionPort: async () => ({ label: "broken", ask: async () => { throw new Error("HTTP 503"); } }),
    });
    expect(await failing.evaluate(request)).toMatchObject({ verdict: "needs_review", reasonCode: "decision_model_unavailable" });
  });

  it("makes zero model calls for rebase, tests-only, and docs-only deltas", async () => {
    const port = covering();
    for (const cheap of [
      delta({ patchEqual: true }),
      delta({ treeEqual: true }),
      delta({ files: [{ path: "apps/desktop/src/test-setup/fixtures.ts", added: 4, deleted: 0 }], reviewedFootprint: [] }),
      delta({ files: [{ path: "docs/factory.md", added: 4, deleted: 0 }], reviewedFootprint: [] }),
    ]) {
      const coverage = runtime({ readDelta: async () => cheap, resolveDecisionPort: async () => port });
      expect((await coverage.evaluate(request)).verdict).toBe("covered");
      expect(coverage.modelCallCount).toBe(0);
    }
    expect(port.calls).toBe(0);
  });

  it("asks once per cache key and reuses a persisted verdict after restart", async () => {
    const rows = new Map<string, FactoryReviewCoverageVerdictRow>();
    const store: ReviewCoverageVerdictStore = {
      read: (prKey, cacheKey) => {
        const row = rows.get(prKey);
        return row?.cacheKey === cacheKey ? row : undefined;
      },
      record: (row) => {
        rows.set(row.prKey, row);
        return true;
      },
    };
    const port = covering();
    const first = runtime({ resolveDecisionPort: async () => port, verdicts: store });
    const answer = await first.evaluate(request);
    expect(answer).toMatchObject({ verdict: "covered", reasonCode: "decision_model_covered", judgedBy: "decision_model" });
    await first.evaluate(request);
    expect(port.calls).toBe(1);
    expect(rows.size).toBe(1);
    expect(JSON.stringify([...rows.values()])).not.toContain("if (!head)");

    const restarted = runtime({ resolveDecisionPort: async () => port, verdicts: store });
    expect(await restarted.evaluate(request)).toMatchObject({ verdict: "covered", judgedBy: "decision_model" });
    expect(port.calls).toBe(1);

    // New turns, same code: keep serving the last answer while re-asking.
    expect(await restarted.evaluate({ ...request, turnCursor: "42" }))
      .toMatchObject({ verdict: "covered", judgedBy: "decision_model" });
    await vi.waitFor(() => expect(port.calls).toBe(2));
  });

  it("serves the last answer for the same head while an agent runs, and waits for background callers", async () => {
    const port = covering();
    const coverage = runtime({ resolveDecisionPort: async () => port });
    expect(await coverage.evaluate({ ...request, waitForModel: true })).toMatchObject({ verdict: "covered" });
    expect(await coverage.evaluate({ ...request, turnCursor: "7", agentRunning: true }))
      .toMatchObject({ verdict: "covered", judgedBy: "decision_model" });
    expect(port.calls).toBe(1);
  });

  it("never blocks a caller on the model: caps calls in flight and reports when each lands", async () => {
    // Scaling regression: a serial coordinator reconcile used to wait for every
    // PR's model answer in turn (N x latency, one call at a time).
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const slow: ReviewCoverageDecisionPort = {
      label: "slow",
      ask: async (input, signal) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => gates.push(resolve));
        active -= 1;
        return covering().ask(input, signal);
      },
    };
    const coverage = runtime({ resolveDecisionPort: async () => slow });
    let settled = 0;
    const heads = Array.from({ length: 10 }, (_, index) => index.toString(16).padStart(40, "f"));
    for (const [index, currentHead] of heads.entries()) {
      expect(await coverage.evaluate({
        ...request,
        prKey: `github.com/northwind-labs/aster#${index}`,
        currentHead,
        waitUntil: Date.now(),
        onSettled: () => { settled += 1; },
      })).toMatchObject({ reasonCode: "decision_model_pending" });
    }
    await vi.waitFor(() => expect(gates.length).toBe(4));
    expect(peak).toBe(4);
    while (settled < heads.length) {
      gates.shift()?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(peak).toBe(4);
    expect(settled).toBe(heads.length);
  });

  it("stops waiting at a shared page deadline", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow: ReviewCoverageDecisionPort = { label: "slow", ask: async (input, signal) => { await gate; return covering().ask(input, signal); } };
    const coverage = runtime({ resolveDecisionPort: async () => slow, modelWaitMs: 60_000 });
    const started = Date.now();
    expect(await coverage.evaluate({ ...request, waitUntil: Date.now() - 1 }))
      .toMatchObject({ reasonCode: "decision_model_pending" });
    expect(Date.now() - started).toBeLessThan(1_000);
    release();
  });

  it("reports a slow answer as pending and serves it once it arrives", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const port = covering();
    const slow: ReviewCoverageDecisionPort = { label: "slow", ask: async (input, signal) => { await gate; return port.ask(input, signal); } };
    const coverage = runtime({ resolveDecisionPort: async () => slow, modelWaitMs: 5 });
    expect(await coverage.evaluate(request)).toMatchObject({ verdict: "needs_review", reasonCode: "decision_model_pending", judgedBy: "pending" });
    release();
    await vi.waitFor(async () => {
      expect(await coverage.evaluate(request)).toMatchObject({ verdict: "covered", judgedBy: "decision_model" });
    });
    expect(port.calls).toBe(1);
  });

  it("reads Git once per (anchor, head, base) however many PRs and board reads ask", async () => {
    const readDelta = vi.fn(async () => IN_SCOPE_LOGIC);
    const port = covering();
    const coverage = runtime({ readDelta, resolveDecisionPort: async () => port });
    const heads = Array.from({ length: 20 }, (_, index) => index.toString(16).padStart(40, "e"));
    for (let read = 0; read < 5; read += 1) {
      await Promise.all(heads.map((currentHead, index) =>
        coverage.evaluate({ ...request, prKey: `github.com/northwind-labs/aster#${index}`, currentHead })));
    }
    expect(readDelta).toHaveBeenCalledTimes(heads.length);
    expect(port.calls).toBe(heads.length);
  });

  it("does not ask while an agent is still changing the PR", async () => {
    const port = covering();
    const coverage = runtime({ resolveDecisionPort: async () => port });
    expect(await coverage.evaluate({ ...request, agentRunning: true })).toMatchObject({ reasonCode: "agent_running" });
    expect(port.calls).toBe(0);
  });

  it("lets a repository's exact_head policy override a lenient operator setting", async () => {
    const coverage = runtime({ readRepositoryPolicy: async () => ({ coverage: "exact_head", alwaysHuman: [] }) });
    expect(await coverage.evaluate(request)).toMatchObject({ mode: "exact_head", reasonCode: "strict_head_moved" });
  });

  it("gates a repository's extra always-human paths", async () => {
    const coverage = runtime({
      readRepositoryPolicy: async () => ({ alwaysHuman: ["apps/desktop/src/main/factory/**"] }),
      resolveDecisionPort: async () => covering(),
    });
    expect(await coverage.evaluate(request)).toMatchObject({ verdict: "needs_review", reasonCode: "policy_path" });
  });
});

describe("review coverage helpers", () => {
  it("summarizes only turns after the review, bounded", () => {
    const turns = summarizePostReviewTurns([
      { role: "user", text: "before", createdAt: 10 },
      { role: "assistant", text: "old", createdAt: 11 },
      { role: "user", text: "Run the MBT bug hunt", createdAt: 100 },
      { role: "assistant", text: "thinking", createdAt: 101 },
      { role: "assistant", text: `Fixed the race ${"x".repeat(500)}`, createdAt: 102 },
      { role: "user", text: "Fix CI", createdAt: 200 },
      { role: "assistant", text: "Typecheck fixed", createdAt: 201 },
    ], 50);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.request).toBe("Run the MBT bug hunt");
    expect(turns[0]!.outcome.startsWith("Fixed the race")).toBe(true);
    expect(turns[0]!.outcome.length).toBeLessThanOrEqual(240);
    expect(summarizePostReviewTurns([{ role: "user", text: "x", createdAt: 1 }], 50)).toEqual([]);
  });

  it("reads decision answers from either provider shape", () => {
    expect(readReviewCoverageAnswers([
      { type: "choice", name: "coverage", choice: "covered" },
      { type: "choice", name: "dominant_change", choice: "ci_build_lint_fix" },
      { type: "predicate", name: "narrative_matches_diff", probability: 0.8 },
      { type: "score", name: "residual_risk", score: 1.5 },
    ])).toEqual({
      coverage: "covered",
      dominant_change: "ci_build_lint_fix",
      narrative_matches_diff: true,
      residual_risk: "medium",
    });
  });

  it("never averages a real high-risk read down to an accepted level", () => {
    const risk = (probabilities: number[]) => readReviewCoverageAnswers([{
      type: "score",
      name: "residual_risk",
      score: probabilities.reduce((sum, p, index) => sum + p * index, 0),
      probabilities: ["none", "low", "medium", "high"].map((label, value) => ({ label, value, probability: probabilities[value]! })),
    }]).residual_risk;
    expect(risk([0.55, 0, 0, 0.45])).toBe("high");
    expect(risk([0.9, 0.08, 0.02, 0])).toBe("none");
    expect(risk([0.2, 0.6, 0.15, 0.05])).toBe("low");
  });

  it("computes a per-file interdiff that ignores rebase offsets", () => {
    const reviewed = normalizeUnifiedDiffByFile([
      "diff --git a/src/a.ts b/src/a.ts",
      "index 111..222 100644",
      "@@ -10,0 +11,2 @@",
      "+const a = 1;",
      "+const b = 2;",
    ].join("\n"));
    const rebased = normalizeUnifiedDiffByFile([
      "diff --git a/src/a.ts b/src/a.ts",
      "index 333..444 100644",
      "@@ -40,0 +41,2 @@",
      "+const a = 1;",
      "+const b = 2;",
    ].join("\n"));
    expect(interdiffNormalizedPatchMaps(reviewed, rebased)).toEqual([]);
    const fixed = normalizeUnifiedDiffByFile([
      "diff --git a/src/a.ts b/src/a.ts",
      "@@ -40,0 +41,2 @@",
      "+const a = 1;",
      "+const b = 3;",
      "diff --git a/src/b.test.ts b/src/b.test.ts",
      "@@ -1,0 +1,1 @@",
      "+it('works', () => {});",
    ].join("\n"));
    expect(interdiffNormalizedPatchMaps(reviewed, fixed)).toEqual([
      { path: "src/a.ts", introduced: ["+const b = 3;"], dropped: ["+const b = 2;"] },
      { path: "src/b.test.ts", introduced: ["+it('works', () => {});"], dropped: [] },
    ]);
    const plusPlus = normalizeUnifiedDiffByFile([
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,0 +1,1 @@",
      "+++counter;",
    ].join("\n"));
    expect(interdiffNormalizedPatchMaps(new Map(), plusPlus)).toEqual([
      { path: "src/a.ts", introduced: ["+++counter;"], dropped: [] },
    ]);
  });

  it("keeps the interdiff excerpt within budget, policy and logic before tests", () => {
    const fileArb: fc.Arbitrary<ReviewCoverageInterdiffFile> = fc.record({
      path: fc.constantFrom(
        "apps/desktop/src/main/a.ts",
        "apps/desktop/src/main/__tests__/a.test.ts",
        "docs/a.md",
        ".github/workflows/ci.yml",
        "apps/desktop/src/main/b.ts",
      ),
      introduced: fc.array(fc.string({ maxLength: 200 }).map((text) => `+${text}`), { maxLength: 80 }),
      dropped: fc.array(fc.string({ maxLength: 200 }).map((text) => `-${text}`), { maxLength: 20 }),
    });
    fc.assert(fc.property(fc.uniqueArray(fileArb, { selector: (entry) => entry.path, minLength: 1, maxLength: 5 }), fc.integer({ min: 200, max: 12_000 }), (files, maxChars) => {
      const excerpt = buildReviewCoverageInterdiffExcerpt(files, { maxChars });
      expect(excerpt.length).toBeLessThanOrEqual(maxChars);
      const headers = [...excerpt.matchAll(/^### (\S+)/gm)].map((match) => match[1]!);
      const rank = (path: string) => path.startsWith(".github/") ? 0 : path.includes("__tests__") ? 2 : path.startsWith("docs/") ? 3 : 1;
      for (let index = 1; index < headers.length; index += 1) {
        expect(rank(headers[index - 1]!)).toBeLessThanOrEqual(rank(headers[index]!));
      }
    }), { numRuns: 50 });
  });
});
