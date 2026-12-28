import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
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

    // A newer timestamp alone adds no evidence.
    expect(await restarted.evaluate({ ...request, turnCursor: "42" }))
      .toMatchObject({ verdict: "covered", judgedBy: "decision_model" });
    expect(port.calls).toBe(1);
  });

  it("resolves cold read-only evidence against the persisted decision without asking or writing", async () => {
    let stored: FactoryReviewCoverageVerdictRow | undefined;
    const record = vi.fn((row: FactoryReviewCoverageVerdictRow) => {
      stored = row;
      return true;
    });
    const port = covering();
    const make = (outcome: string) => runtime({
      readPostReviewTurns: async () => [{ request: "Fix the issue", outcome }],
      resolveDecisionPort: async () => port,
      verdicts: { read: (_, key) => stored?.cacheKey === key ? stored : undefined, record },
    });
    const first = await make("Fixed").evaluate(request);
    expect(await make("Fixed").evaluate({ ...request, readOnly: true })).toEqual(first);
    expect((await make("Rewrote").evaluate({ ...request, readOnly: true })).judgedBy).toBe("pending");
    expect(port.calls).toBe(1);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("backs off an incomplete read and retries the same cursor without reusing empty evidence", async () => {
    let now = 100;
    const port = covering();
    const read = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([{ request: "Fix", outcome: "Changed feature" }]);
    const coverage = runtime({ now: () => now, readPostReviewTurns: read, resolveDecisionPort: async () => port });
    await coverage.evaluate(request);
    const updated = { ...request, turnCursor: "2" };
    expect((await coverage.evaluate(updated)).verdict).toBe("needs_review");
    expect((await coverage.evaluate(updated)).verdict).toBe("needs_review");
    expect(read).toHaveBeenCalledTimes(2);
    now += 60_000;
    expect((await coverage.evaluate(updated)).verdict).toBe("covered");
    expect(read).toHaveBeenCalledTimes(3);
    expect(port.calls).toBe(2);
  });

  it("serves the last answer for the same head while an agent runs, and waits for background callers", async () => {
    const port = covering();
    const coverage = runtime({ resolveDecisionPort: async () => port, readPostReviewTurns: async () => [] });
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

  it("ignores a successful watch report but retains a repair in the same kind of turn", () => {
    const watch = {
      role: "user" as const,
      text: "PwrAgent resumed this thread because its one-shot pull request watch completed.",
      createdAt: 100,
      origin: {
        kind: "pwragent" as const,
        prAutomation: {
          kind: "watch" as const, outcome: "success" as const,
          prKey: "github.com/example/repo#10", prNumber: 10, headSha: BASE,
        },
      },
    };
    const fix = { role: "assistant" as const, text: "CI passed. I also fixed the retry." };
    const report = { role: "assistant" as const, text: "CI is green for PR #10 at abc1234." };
    expect(summarizePostReviewTurns([watch, report], 50)).toEqual([]);
    expect(summarizePostReviewTurns([watch, fix, watch, report], 50, 1))
      .toMatchObject([{ outcome: fix.text }]);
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

describe("Factory agent tools and board review coverage agreement", () => {
  const PROJECT: FactoryProjectOption = {
    key: "directory:/example/aster",
    label: "Aster",
    path: "/example/aster",
    origin: { owner: "northwind-labs", repository: "Aster" },
    repositoryKey: "github.com/northwind-labs/aster",
  };
  const REPO_SLUG = "northwind-labs/Aster";

  function riskSnapshot(headOid: string) {
    const path = "apps/desktop/src/main/factory/factory-board-loader.ts";
    return {
      lifecycle: "open" as const, draft: false, headOid, baseOid: BASE, title: "PR #10",
      mergeableState: "clean" as const, checksPassedAtHead: true, humanApprovals: [], reviewComments: [],
      fileCount: 1, additions: 5, deletions: 1, changedFiles: [path],
      patchFiles: [{ path, status: "modified", additions: 5, deletions: 1, patch: "@@ -1 +1,5 @@\n-old\n+a\n+b\n+c\n+d\n+e" }],
    };
  }

  function makeBoardAndToolProjection(params: {
    headOid: string;
    boardState: Awaited<ReturnType<typeof collectFactoryLocalPrStates>>;
    changedFiles?: string[];
  }): FactoryProjectProjection {
    const localState = params.boardState.get(10);
    const files = params.changedFiles ?? ["apps/desktop/src/main/factory/factory-board-loader.ts"];
    const pr = {
      number: 10,
      title: "PR #10",
      url: `https://github.com/${REPO_SLUG}/pull/10`,
      lifecycle: "open" as const,
      draft: false,
      firstParty: true,
      revision: { headOid: params.headOid, baseOid: BASE },
      activity: { checks: "passed" as const },
      ...(localState ? { localState: { ...localState, mergeable: "mergeable" as const } } : {}),
    };
    return {
      projectKey: PROJECT.key,
      repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "Aster" },
      authority: { source: "local_owner_github", observedAt: 10_000 },
      inventory: "observed",
      pullRequests: [pr],
      truncated: false,
      selected: {
        kind: "observed",
        evidence: {
          pullRequest: pr,
          revision: { headOid: params.headOid, baseOid: BASE },
          revisionState: "current",
          ci: "passed",
          review: "absent",
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          receipts: [{
            kind: "integration",
            name: "ci/build",
            source: "github",
            status: "current",
            headOid: params.headOid,
            baseOid: BASE,
          }],
          digest: "d-10",
        },
        change: {
          files: files.map((filePath) => ({ path: filePath, additions: 5, deletions: 1 })),
          truncated: false,
          additions: files.length * 5,
          deletions: files.length,
          changedFiles: files.length,
          visualProof: false,
        },
      },
    };
  }

  it.each(["rebase_only", "decision_model_covered"])("agrees with the board on %s and preserves hard merge gates", async (reasonCode) => {
    const reviewedHead = "a".repeat(40);
    const movedHead = "d".repeat(40);
    const review = makeReview({ id: "rev-rebase", headCommit: reviewedHead, createdAt: 5_000 });
    const port = covering();
    const coverage = runtime({
      readDelta: async () => reasonCode === "rebase_only" ? delta({ patchEqual: true }) : IN_SCOPE_LOGIC,
      readPostReviewTurns: async () => [{ request: "Check CI", outcome: "CI is green." }],
      resolveDecisionPort: async () => port,
    });

    const boardStates = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: movedHead, baseOid: BASE }],
      10_000,
      localPorts([review], evaluateWith(coverage)),
    );
    const board = boardStates.get(10);
    expect(board?.managedReview).toBe("settled");
    expect(board?.reviewCoverage).toMatchObject({
      mode: "substantial",
      verdict: "covered",
      reasonCode,
    });

    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const invokeFactoryAssessment = vi.fn(async () => ({
      provider: "openai", model: "gpt-6-luna", name: "factory_pr_review_v1", version: 1,
      answers: [
        { name: "impact", type: "choice", choice: "limited", confidence: 1 },
        { name: "regression_risk", type: "choice", choice: "low", confidence: 1 },
        { name: "evidence_coverage", type: "score", score: 2, confidence: 1 },
      ],
    }));
    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT.key,
        repository: REPO_SLUG,
        mode: "board",
        focusedPr: { number: 10, headSha: movedHead, baseSha: BASE, title: "PR #10" },
      },
    };

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: movedHead, boardState: boardStates }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => [review],
      evaluateReviewCoverage: (req) => coverage.evaluate({ ...req, turnCursor: "new" }),
      readLivePrSnapshot: async () => riskSnapshot(movedHead),
      resolveDecisionAuthority: async () => ({
        provider: "openai",
        model: "gpt-6-luna",
        prepareDispatch: async () => () => {},
      }),
      invokeFactoryAssessment,
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      expect(evidence.data.reviews).toMatchObject({
        managedReview: "settled",
        coversCurrentHead: true,
        openReviewBlockers: 0,
      });
      expect(evidence.data.reviewStaleness).toBeDefined();
      expect(evidence.data.reviewCoverage).toMatchObject({
        mode: board!.reviewCoverage!.mode,
        verdict: board!.reviewCoverage!.verdict,
        reasonCode: board!.reviewCoverage!.reasonCode,
        reason: board!.reviewCoverage!.reason,
      });
    }

    const assessed = await handler({
      operation: "assess_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(assessed.ok).toBe(true);
    if (assessed.ok) {
      expect(assessed.data.reviewCoverage).toMatchObject({
        mode: "substantial",
        verdict: "covered",
        reasonCode,
        reason: board!.reviewCoverage!.reason,
      });
      expect(assessed.data.reviewStaleness).toBeDefined();
    }
    expect(invokeFactoryAssessment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        evidence: expect.arrayContaining([
          expect.objectContaining({ kind: "review", headSha: movedHead, reference: "review:rev-rebase" }),
        ]),
      }),
    );

    const merged = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: movedHead },
    });
    expect(merged).toMatchObject({ ok: true, data: { merged: true, headSha: movedHead } });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);

    // Hard gate preserved: stale expectedHeadSha still fails closed even though review covers movedHead.
    const staleAttempt = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: reviewedHead },
    });
    expect(staleAttempt).toMatchObject({ ok: false, error: { code: "stale_head" } });
    // A settled display verdict during a writer turn cannot authorize a merge.
    board!.agentRunning = true;
    const activeAttempt = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: movedHead },
    });
    expect(activeAttempt).toMatchObject({ ok: false, error: { code: "policy_blocked" } });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(port.calls).toBe(reasonCode === "rebase_only" ? 0 : 1);
  });

  it("agrees with the board on an outside-scope change, blocks merge, and never persists diff or transcript text", async () => {
    const reviewedHead = "a".repeat(40);
    const movedHead = "e".repeat(40);
    const review = makeReview({ id: "rev-scope", headCommit: reviewedHead, createdAt: 5_000 });
    const recorded: FactoryReviewCoverageVerdictRow[] = [];
    const verdicts: ReviewCoverageVerdictStore = {
      read: () => undefined,
      record: (row) => {
        recorded.push(row);
        return true;
      },
    };
    const outsideDelta = delta({
      files: [{ path: "apps/desktop/src/main/factory/unreviewed-service.ts", added: 8, deleted: 2 }],
      reviewedFootprint: ["apps/desktop/src/main/factory/factory-board-loader.ts"],
      interdiff: [{
        path: "apps/desktop/src/main/factory/unreviewed-service.ts",
        introduced: ["+const secretDiffSentinel = true;"],
        dropped: [],
      }],
    });
    const coverage = runtime({ readDelta: async () => outsideDelta, verdicts });

    const boardStates = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: movedHead, baseOid: BASE }],
      10_000,
      localPorts([review], evaluateWith(coverage)),
    );
    const board = boardStates.get(10);
    expect(board?.managedReview).toBeUndefined();
    expect(board?.reviewCoverage).toMatchObject({
      mode: "substantial",
      verdict: "needs_review",
      reasonCode: "outside_reviewed_scope",
    });

    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT.key,
        repository: REPO_SLUG,
        mode: "board",
        focusedPr: { number: 10, headSha: movedHead, baseSha: BASE, title: "PR #10" },
      },
    };

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({
        headOid: movedHead,
        boardState: boardStates,
        changedFiles: ["apps/desktop/src/main/factory/unreviewed-service.ts"],
      }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => [review],
      evaluateReviewCoverage: (req) => coverage.evaluate(req),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      expect(evidence.data.reviews).toMatchObject({
        coversCurrentHead: false,
        openReviewBlockers: 0,
      });
      expect(evidence.data.reviewStaleness).toBeDefined();
      expect(evidence.data.reviewCoverage).toMatchObject({
        mode: board!.reviewCoverage!.mode,
        verdict: board!.reviewCoverage!.verdict,
        reasonCode: board!.reviewCoverage!.reasonCode,
        reason: board!.reviewCoverage!.reason,
      });
    }

    const blocked = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: movedHead },
    });
    expect(blocked).toMatchObject({ ok: false, error: { code: "review_required" } });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(recorded).toEqual([]);
  });

  it("property: board managedReview and agent tool coversCurrentHead always agree across modes and deltas", async () => {
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.constantFrom("rebase_only", "outside_scope", "policy_path", "sensitive_change", "open_findings"),
      async (operatorRequiresExactHead, scenario) => {
        const reviewedHead = "a".repeat(40);
        const movedHead = "c".repeat(40);
        const review = scenario === "open_findings"
          ? makeReview({
              id: "rev-prop",
              headCommit: reviewedHead,
              status: "open",
              createdAt: 5_000,
              items: [{ id: "i1", title: "Bug", body: "", status: "open" } as ThreadReview["items"][number]],
            })
          : makeReview({ id: "rev-prop", headCommit: reviewedHead, createdAt: 5_000 });
        const gitDelta = scenario === "rebase_only"
          ? delta({ patchEqual: true })
          : scenario === "outside_scope"
            ? delta({
                files: [{ path: "apps/desktop/src/main/factory/other.ts", added: 4, deleted: 1 }],
                reviewedFootprint: ["apps/desktop/src/main/factory/factory-board-loader.ts"],
              })
            : scenario === "policy_path"
              ? delta({
                  files: [{ path: ".github/workflows/ci.yml", added: 2, deleted: 0 }],
                  reviewedFootprint: [".github/workflows/ci.yml"],
                })
              : delta({
                  files: [{ path: "src/auth/session.ts", added: 3, deleted: 1 }],
                  reviewedFootprint: ["src/auth/session.ts"],
                });
        const coverage = runtime({
          operatorRequiresExactHead: () => operatorRequiresExactHead,
          readDelta: async () => gitDelta,
        });
        const boardStates = await collectFactoryLocalPrStates(
          REPO,
          [{ number: 10, headOid: movedHead, baseOid: BASE }],
          10_000,
          localPorts([review], evaluateWith(coverage)),
        );
        const board = boardStates.get(10);
        const handler = createFactoryAgentToolsHandler({
          listProjects: async () => [PROJECT],
          readProject: async () => makeBoardAndToolProjection({ headOid: movedHead, boardState: boardStates }),
          readFocus: () => undefined,
          sendUiCommand: async () => undefined,
          readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
          readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
          readThreadReviewsForPr: () => [review],
          evaluateReviewCoverage: (req) => coverage.evaluate(req),
          resolveDecisionAuthority: async () => undefined,
          invokeFactoryAssessment: async () => ({}),
          dispatchFollowUp: async () => ({
            mode: "local_thread",
            threadRef: "pwragent://thread/t-1?backend=codex",
            backend: "codex",
            threadId: "t-1",
          }),
          mergePullRequest: async () => ({ merged: true, summary: "merged" }),
        });

        const evidence = await handler({
          operation: "read_factory_pr_evidence",
          context: { caller: { backend: "codex", threadId: "voice-manager" } },
          args: { repository: REPO_SLUG, prNumber: 10 },
        });
        expect(evidence.ok).toBe(true);
        if (!evidence.ok) return;
        const reviews = evidence.data.reviews as { coversCurrentHead: boolean; openReviewBlockers: number };
        const toolCoverage = evidence.data.reviewCoverage as {
          mode: string;
          verdict: string;
          reasonCode: string;
          reason: string;
        };
        expect(reviews.coversCurrentHead).toBe(board?.managedReview === "settled");
        expect(toolCoverage.mode).toBe(board?.reviewCoverage?.mode);
        expect(toolCoverage.verdict).toBe(board?.reviewCoverage?.verdict);
        expect(toolCoverage.reasonCode).toBe(board?.reviewCoverage?.reasonCode);
        expect(toolCoverage.reason).toBe(board?.reviewCoverage?.reason);
        if (scenario === "open_findings") {
          expect(reviews.coversCurrentHead).toBe(false);
          expect(reviews.openReviewBlockers).toBeGreaterThan(0);
        }
      },
    ), { numRuns: 20 });
  });

  it("blocks on unresolved Autopilot review blockers even when an older settled local review exists and head moved", async () => {
    const headA = "a".repeat(40);
    const headB = "b".repeat(40);
    const headC = "c".repeat(40);
    const olderLocalReview = makeReview({ id: "rev-old-local", headCommit: headA, createdAt: 1_000 });
    const readDelta = vi.fn(async () => delta({ patchEqual: true }));
    const resolveDecisionPort = vi.fn(async () => covering());
    const coverage = runtime({ readDelta, resolveDecisionPort });
    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));

    for (const currentHead of [headB, headC]) {
      readDelta.mockClear();
      resolveDecisionPort.mockClear();
      const boardStates = await collectFactoryLocalPrStates(
        REPO,
        [{ number: 10, headOid: currentHead, baseOid: BASE }],
        10_000,
        localPorts([olderLocalReview]),
      );
      const focus: OperatorFocusSnapshot = {
        view: "factory",
        factory: {
          projectKey: PROJECT.key,
          repository: REPO_SLUG,
          mode: "board",
          focusedPr: { number: 10, headSha: currentHead, baseSha: BASE, title: "PR #10" },
        },
      };
      const handler = createFactoryAgentToolsHandler({
        listProjects: async () => [PROJECT],
        readProject: async () => makeBoardAndToolProjection({ headOid: currentHead, boardState: boardStates }),
        readFocus: () => ({ focus, receivedAt: 10_000 }),
        sendUiCommand: async () => undefined,
        readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
        readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        listAutopilotRuns: () => [{
          id: "run-10",
          projectKey: PROJECT.key,
          prNumber: 10,
          review: {
            round: 1,
            maxRounds: 3,
            lastReviewedHeadOid: headB,
            lastReviewId: "autopilot-rev-b",
            postedFindingKeys: ["k1"],
            settled: false,
            openBlockers: 2,
            roundCapHit: false,
            stewardPushes: 0,
          },
          updatedAt: 9_000,
        } as never],
        readThreadReviewsForPr: () => [olderLocalReview],
        evaluateReviewCoverage: (req) => coverage.evaluate(req),
        resolveDecisionAuthority: async () => undefined,
        invokeFactoryAssessment: async () => ({}),
        dispatchFollowUp: async () => ({
          mode: "local_thread",
          threadRef: "pwragent://thread/t-1?backend=codex",
          backend: "codex",
          threadId: "t-1",
        }),
        mergePullRequest,
      });

      const evidence = await handler({
        operation: "read_factory_pr_evidence",
        context: { caller: { backend: "codex", threadId: "voice-manager" } },
        args: { repository: REPO_SLUG, prNumber: 10 },
      });
      expect(evidence.ok).toBe(true);
      if (evidence.ok) {
        expect(evidence.data.reviews).toMatchObject({
          coversCurrentHead: false,
          openReviewBlockers: 2,
        });
        expect(evidence.data.reviewCoverage).toMatchObject({
          verdict: "needs_review",
          reasonCode: "open_findings",
          judgedBy: "exact",
        });
      }
      expect(readDelta).not.toHaveBeenCalled();
      expect(resolveDecisionPort).not.toHaveBeenCalled();

      const mergeAttempt = await handler({
        operation: "merge_factory_pr",
        context: { caller: { backend: "codex", threadId: "voice-manager" } },
        args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: currentHead },
      });
      expect(mergeAttempt).toMatchObject({ ok: false, error: { code: "review_required" } });
      expect(mergePullRequest).not.toHaveBeenCalled();
    }
  });

  it("honors board localState open_findings and settled coverage when readThreadReviewsForPr returns empty", async () => {
    const movedHead = "d".repeat(40);
    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT.key,
        repository: REPO_SLUG,
        mode: "board",
        focusedPr: { number: 10, headSha: movedHead, baseSha: BASE, title: "PR #10" },
      },
    };

    // 1. Board shows open_findings, local thread review read returns empty, and GitHub human approval is present -> must block!
    const openBoardStates = new Map([[10, {
      threads: [],
      agentRunning: false,
      snoozed: false,
      settled: false,
      managedReview: "open_findings" as const,
      openReviewFindings: 3,
    }]]);
    const openHandler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: movedHead, boardState: openBoardStates }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLivePrSnapshot: async () => ({
        lifecycle: "open",
        draft: false,
        headOid: movedHead,
        baseOid: BASE,
        checksPassedAtHead: true,
        mergeableState: "clean",
        changedFiles: ["apps/desktop/src/main/factory/factory-board-loader.ts"],
        humanApprovals: [{
          actor: "reviewer",
          actorKind: "human",
          commitOid: movedHead,
          approvedAt: 10_000,
          source: "github",
        }],
        reviewComments: [],
      }),
      readThreadReviewsForPr: () => [],
      evaluateReviewCoverage: (req) => runtime({}).evaluate(req),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const openEvidence = await openHandler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(openEvidence.ok).toBe(true);
    if (openEvidence.ok) {
      expect(openEvidence.data.reviews).toMatchObject({
        managedReview: "open_findings",
        openReviewBlockers: 3,
        coversCurrentHead: false,
      });
      expect(openEvidence.data.reviewCoverage).toMatchObject({
        verdict: "needs_review",
        reasonCode: "open_findings",
      });
    }
    const blockedMerge = await openHandler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: movedHead },
    });
    expect(blockedMerge).toMatchObject({ ok: false, error: { code: "review_required" } });
    expect(mergePullRequest).not.toHaveBeenCalled();

    // 2. Board shows settled with reviewCoverage while local thread review read returns empty -> agrees with board!
    const settledBoardStates = new Map([[10, {
      threads: [],
      agentRunning: false,
      snoozed: false,
      settled: false,
      managedReview: "settled" as const,
      reviewCoverage: {
        mode: "substantial" as const,
        verdict: "covered" as const,
        reasonCode: "rebase_only" as const,
        reason: "Review covers head — only rebase since review",
        reviewedHead: "a".repeat(40),
        currentHead: movedHead,
        judgedBy: "deterministic" as const,
      },
    }]]);
    const settledHandler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: movedHead, boardState: settledBoardStates }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => [],
      evaluateReviewCoverage: (req) => runtime({}).evaluate(req),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const settledEvidence = await settledHandler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(settledEvidence.ok).toBe(true);
    if (settledEvidence.ok) {
      expect(settledEvidence.data.reviews).toMatchObject({
        managedReview: "settled",
        openReviewBlockers: 0,
        coversCurrentHead: true,
      });
      expect(settledEvidence.data.reviewCoverage).toMatchObject({
        mode: "substantial",
        verdict: "covered",
        reasonCode: "rebase_only",
      });
      expect((settledEvidence.data.reviewStaleness as { status: string }).status).not.toBe("no_review");
    }
  });

  // Pinned MBT counterexample (Bug M1): dismissing a review intentionally leaves
  // individual items `open` so reopening restores them; a dismissed review must
  // never block coverage or merge when replaced by a settled review.
  it("ignores open items on dismissed reviews so board and tools agree", async () => {
    const head = "c".repeat(40);
    const dismissedWithOpenItem = makeReview({
      id: "rev-dismissed",
      headCommit: head,
      status: "dismissed",
      createdAt: 1_000,
      items: [{ id: "i1", title: "False positive", body: "", status: "open" } as ThreadReview["items"][number]],
    });
    const cleanReplacement = makeReview({
      id: "rev-clean",
      headCommit: head,
      status: "handled",
      createdAt: 2_000,
    });
    const coverage = runtime({});
    const boardStates = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: head, baseOid: BASE }],
      10_000,
      localPorts([dismissedWithOpenItem, cleanReplacement], evaluateWith(coverage)),
    );
    expect(boardStates.get(10)).toMatchObject({
      managedReview: "settled",
      reviewCoverage: { verdict: "covered", reasonCode: "exact_head" },
    });

    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT.key,
        repository: REPO_SLUG,
        mode: "board",
        focusedPr: { number: 10, headSha: head, baseSha: BASE, title: "PR #10" },
      },
    };
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: head, boardState: boardStates }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => [dismissedWithOpenItem, cleanReplacement],
      evaluateReviewCoverage: (req) => coverage.evaluate(req),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      expect(evidence.data.reviews).toMatchObject({
        coversCurrentHead: true,
        openReviewBlockers: 0,
      });
    }
    const merged = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: head },
    });
    expect(merged).toMatchObject({ ok: true, data: { merged: true, headSha: head } });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });

  // Pinned MBT counterexample (Bug M2 + Scaling S4): a live managed review running
  // on the PR must block coversCurrentHead & merge_factory_pr and skip coverage evaluation.
  it("blocks coversCurrentHead and merge_factory_pr while a live managed review is running without invoking coverage evaluator", async () => {
    const head = "a".repeat(40);
    const oldSettled = makeReview({ id: "rev-old", headCommit: head, createdAt: 1_000 });
    const evaluateReviewCoverage = vi.fn(async (req) => runtime({}).evaluate(req));
    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const boardStates = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: head, baseOid: BASE }],
      10_000,
      {
        ...localPorts([oldSettled], evaluateWith(runtime({}))),
        liveReviews: () => [{
          parentBackend: "codex",
          parentThreadId: "t-1",
          pullRequests: [{ provider: "github.com", org: "northwind-labs", repo: "Aster", number: 10 }],
          headCommit: head,
        }],
      },
    );
    expect(boardStates.get(10)?.managedReview).toBe("running");

    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT.key,
        repository: REPO_SLUG,
        mode: "board",
        focusedPr: { number: 10, headSha: head, baseSha: BASE, title: "PR #10" },
      },
    };
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: head, boardState: boardStates }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => [oldSettled],
      evaluateReviewCoverage,
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      expect(evidence.data.reviews).toMatchObject({
        managedReview: "running",
        coversCurrentHead: false,
      });
      expect(evidence.data.reviewCoverage).toBeUndefined();
    }
    const blocked = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: head },
    });
    expect(blocked).toMatchObject({ ok: false, error: { code: "review_required" } });
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(evaluateReviewCoverage).not.toHaveBeenCalled();
  });

  // Pinned MBT counterexample (Bug M3 + Bug M4): couldNotRun reviews are stored
  // with status="open" and must never become open_findings on board/tools; a handled
  // review lacking headCommit must fall back to newestLocalAnchor like the board.
  it("excludes couldNotRun reviews from open_findings and falls back to newestLocalAnchor when exact review lacks headCommit", async () => {
    const headA = "a".repeat(40);
    const headB = "c".repeat(40);
    const couldNotRunReview = makeReview({
      id: "rev-cnr",
      headCommit: headB,
      status: "open",
      couldNotRun: { reason: "missing_context", explanation: "Missing context" },
      createdAt: 3_000,
    });
    const handledWithoutHead: ThreadReview = {
      ...makeReview({ id: "rev-no-head", headCommit: headA, createdAt: 2_000 }),
      fixedThroughCommit: headB,
      context: {
        workspacePath: "/example/aster",
        pullRequest: {
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 10,
          url: "https://github.com/northwind-labs/Aster/pull/10",
        },
      },
    };
    const olderAnchored = makeReview({ id: "rev-anchored", headCommit: headA, createdAt: 1_000 });
    const coverage = runtime({ readDelta: async () => delta({ patchEqual: true }) });
    const reviews = [couldNotRunReview, handledWithoutHead, olderAnchored];

    const boardStates = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: headB, baseOid: BASE }],
      10_000,
      localPorts(reviews, evaluateWith(coverage)),
    );
    expect(boardStates.get(10)).toMatchObject({
      managedReview: "settled",
      reviewCoverage: { verdict: "covered", reasonCode: "rebase_only" },
    });
    expect(boardStates.get(10)?.openReviewFindings).toBeUndefined();

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: headB, boardState: boardStates }),
      readFocus: () => undefined,
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => reviews,
      evaluateReviewCoverage: (req) => coverage.evaluate(req),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest: async () => ({ merged: true, summary: "merged" }),
    });
    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      expect(evidence.data.reviews).toMatchObject({
        coversCurrentHead: true,
        openReviewBlockers: 0,
      });
      expect(evidence.data.reviewCoverage).toMatchObject({
        verdict: "covered",
        reasonCode: "rebase_only",
      });
    }
  });

  // Pinned counterexample (Bug M6) + Scaling regression (S1):
  // - assess_factory_pr filters matching reviews before capping at 8.
  // - merge_factory_pr skips unused analyzeFactoryReviewStaleness (0 local diff / GitHub compare calls).
  it("includes covering review past index 8 in assess_factory_pr and skips unused staleness diff in merge_factory_pr", async () => {
    const headA = "a".repeat(40);
    const headB = "c".repeat(40);
    const headC = "d".repeat(40);
    const oldReviews = Array.from({ length: 9 }, (_, i) =>
      makeReview({ id: `rev-old-${i}`, headCommit: headA, status: "dismissed", createdAt: (i + 1) * 100 }));
    const coveringReview = makeReview({ id: "rev-covering", headCommit: headB, status: "handled", createdAt: 50_000 });
    const coverage = runtime({ readDelta: async () => delta({ patchEqual: true }) });
    const boardStates = await collectFactoryLocalPrStates(
      REPO,
      [{ number: 10, headOid: headC, baseOid: BASE }],
      10_000,
      localPorts([...oldReviews, coveringReview], evaluateWith(coverage)),
    );
    const invokeFactoryAssessment = vi.fn(async () => ({
      provider: "openai", model: "gpt-6-luna", name: "factory_pr_review_v1", version: 1,
      answers: [
        { name: "impact", type: "choice", choice: "limited", confidence: 1 },
        { name: "regression_risk", type: "choice", choice: "low", confidence: 1 },
        { name: "evidence_coverage", type: "score", score: 2, confidence: 1 },
      ],
    }));
    const readLocalDiff = vi.fn(async () => ({ patchEqual: true }));
    const readGithubCompare = vi.fn(async () => ({ files: [], truncated: false }));
    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT.key,
        repository: REPO_SLUG,
        mode: "board",
        focusedPr: { number: 10, headSha: headC, baseSha: BASE, title: "PR #10" },
      },
    };
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [PROJECT],
      readProject: async () => makeBoardAndToolProjection({ headOid: headC, boardState: boardStates }),
      readFocus: () => ({ focus, receivedAt: 10_000 }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readThreadReviewsForPr: () => [...oldReviews, coveringReview],
      evaluateReviewCoverage: (req) => coverage.evaluate(req),
      reviewDiffPorts: { readLocalDiff },
      readGithubCompare,
      readLivePrSnapshot: async () => riskSnapshot(headC),
      resolveDecisionAuthority: async () => ({
        provider: "openai",
        model: "gpt-6-luna",
        prepareDispatch: async () => () => {},
      }),
      invokeFactoryAssessment,
      dispatchFollowUp: async () => ({
        mode: "local_thread",
        threadRef: "pwragent://thread/t-1?backend=codex",
        backend: "codex",
        threadId: "t-1",
      }),
      mergePullRequest,
    });

    const assessed = await handler({
      operation: "assess_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO_SLUG, prNumber: 10 },
    });
    expect(assessed.ok).toBe(true);
    expect(invokeFactoryAssessment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        evidence: expect.arrayContaining([
          expect.objectContaining({ kind: "review", headSha: headC, reference: "review:rev-covering" }),
        ]),
      }),
    );

    readLocalDiff.mockClear();
    readGithubCompare.mockClear();
    for (let i = 0; i < 4; i += 1) {
      const merged = await handler({
        operation: "merge_factory_pr",
        context: { caller: { backend: "codex", threadId: "voice-manager" } },
        args: { repository: REPO_SLUG, prNumber: 10, expectedHeadSha: headC },
      });
      expect(merged).toMatchObject({ ok: true, data: { merged: true, headSha: headC } });
    }
    expect(readLocalDiff).not.toHaveBeenCalled();
    expect(readGithubCompare).not.toHaveBeenCalled();
  });

  // Differential MBT property covering review statuses (including dismissed with open
  // items and couldNotRun), missing headCommit, fixedThroughCommit, liveReviewRunning,
  // and boardLocalState fallback across Board and Agent Tools.
  it("differential property: Board and Agent Tools agree across arbitrary review histories, dismissed/couldNotRun reviews, and live reviews", async () => {
    const headA = "a".repeat(40);
    const headB = "c".repeat(40);
    const headC = "d".repeat(40);
    const reviewArb = fc.record({
      status: fc.constantFrom("open" as const, "handled" as const, "dismissed" as const),
      couldNotRun: fc.boolean(),
      headCommit: fc.option(fc.constantFrom(headA, headB, headC), { nil: undefined }),
      fixedThroughCommit: fc.option(fc.constantFrom(headA, headB, headC), { nil: undefined }),
      openItems: fc.integer({ min: 0, max: 2 }),
      createdAt: fc.integer({ min: 1, max: 5 }),
    });
    await fc.assert(fc.asyncProperty(
      fc.array(reviewArb, { minLength: 0, maxLength: 6, size: "max" }),
      fc.constantFrom(headA, headB, headC),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("rebase_only" as const, "in_scope_logic" as const, "outside_scope" as const),
      fc.boolean(),
      async (genReviews, currentHead, exactHead, liveReviewRunning, deltaKind, hideLocalReviewsInTool) => {
        const reviews: ThreadReview[] = genReviews.map((gen, index) => {
          const status = gen.couldNotRun ? "open" : gen.status;
          return {
            id: `rev-${index}`,
            backend: "codex",
            threadId: "t-1",
            sourceKey: `review:rev-${index}`,
            title: `Review ${index}`,
            status,
            ...(gen.couldNotRun ? { couldNotRun: { reason: "missing_context" as const, explanation: "Missing context" } } : {}),
            items: Array.from({ length: status === "handled" ? 0 : gen.openItems }, (_, i) => ({
              id: `item-${index}-${i}`,
              title: `Finding ${i}`,
              body: "",
              status: "open" as const,
            })) as ThreadReview["items"],
            createdAt: gen.createdAt * 1_000,
            updatedAt: gen.createdAt * 1_000 + 100,
            ...(gen.fixedThroughCommit ? { fixedThroughCommit: gen.fixedThroughCommit } : {}),
            context: {
              workspacePath: "/example/aster",
              ...(gen.headCommit ? { headCommit: gen.headCommit } : {}),
              pullRequest: {
                provider: "github.com",
                org: "northwind-labs",
                repo: "Aster",
                number: 10,
                url: "https://github.com/northwind-labs/Aster/pull/10",
              },
            },
          };
        });
        const gitDelta = deltaKind === "rebase_only"
          ? delta({ patchEqual: true })
          : deltaKind === "in_scope_logic"
            ? IN_SCOPE_LOGIC
            : delta({
                files: [{ path: "apps/desktop/src/main/factory/other.ts", added: 5, deleted: 1 }],
                reviewedFootprint: ["apps/desktop/src/main/factory/factory-board-loader.ts"],
              });
        const coverage = runtime({
          operatorRequiresExactHead: () => exactHead,
          readDelta: async () => gitDelta,
          resolveDecisionPort: async () => covering(),
        });
        const boardStates = await collectFactoryLocalPrStates(
          REPO,
          [{ number: 10, headOid: currentHead, baseOid: BASE }],
          10_000,
          {
            ...localPorts(reviews, evaluateWith(coverage)),
            liveReviews: () => liveReviewRunning
              ? [{
                  parentBackend: "codex",
                  parentThreadId: "t-1",
                  pullRequests: [{ provider: "github.com", org: "northwind-labs", repo: "Aster", number: 10 }],
                  headCommit: currentHead,
                }]
              : [],
          },
        );
        const board = boardStates.get(10);
        const evaluateSpy = vi.fn((req) => coverage.evaluate(req));
        const handler = createFactoryAgentToolsHandler({
          listProjects: async () => [PROJECT],
          readProject: async () => makeBoardAndToolProjection({ headOid: currentHead, boardState: boardStates }),
          readFocus: () => undefined,
          sendUiCommand: async () => undefined,
          readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE, found: true }),
          readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
          readThreadReviewsForPr: () => hideLocalReviewsInTool ? [] : reviews,
          evaluateReviewCoverage: evaluateSpy,
          resolveDecisionAuthority: async () => undefined,
          invokeFactoryAssessment: async () => ({}),
          dispatchFollowUp: async () => ({
            mode: "local_thread",
            threadRef: "pwragent://thread/t-1?backend=codex",
            backend: "codex",
            threadId: "t-1",
          }),
          mergePullRequest: async () => ({ merged: true, summary: "merged" }),
        });
        const evidence = await handler({
          operation: "read_factory_pr_evidence",
          context: { caller: { backend: "codex", threadId: "voice-manager" } },
          args: { repository: REPO_SLUG, prNumber: 10 },
        });
        expect(evidence.ok).toBe(true);
        if (!evidence.ok) return;
        const toolReviews = evidence.data.reviews as { coversCurrentHead: boolean; openReviewBlockers: number };
        const staleness = evidence.data.reviewStaleness as { status: string };
        expect(toolReviews.coversCurrentHead).toBe(board?.managedReview === "settled");
        if (board?.managedReview === "open_findings") {
          expect(toolReviews.openReviewBlockers).toBeGreaterThan(0);
        } else if (board?.managedReview !== "running") {
          expect(toolReviews.openReviewBlockers).toBe(0);
        }
        if (liveReviewRunning) {
          expect(toolReviews.coversCurrentHead).toBe(false);
          expect(evaluateSpy).not.toHaveBeenCalled();
        }
        if (toolReviews.coversCurrentHead) {
          expect(staleness.status).not.toBe("no_review");
        }
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 40) });
  });
});
