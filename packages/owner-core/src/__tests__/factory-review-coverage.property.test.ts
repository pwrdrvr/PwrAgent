import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FACTORY_REVIEW_COVERAGE_EVALUATOR_VERSION,
  type FactoryReviewCoverageMode,
} from "@pwragent/shared/factory-review-coverage";
import {
  classifyReviewCoveragePath,
  combineModelAnswer,
  evaluateReviewCoverageDeterministic,
  REVIEW_COVERAGE_MAX_LOGIC_FILES,
  REVIEW_COVERAGE_MAX_LOGIC_LINES,
  reviewCoverageCacheKey,
  reviewCoveragePolicyHash,
  type ReviewCoverageAnchor,
  type ReviewCoverageCacheKeyInput,
  type ReviewCoverageDelta,
  type ReviewCoverageDeterministicInput,
  type ReviewCoverageModelAnswer,
} from "../factory-review-coverage";

/**
 * The rules from the review-coverage design: hard gates fail closed whatever
 * a Decision Model says, strict mode is exact SHA equality, and rebase, test
 * and doc deltas are covered without asking a model.
 */

const sha = fc.stringMatching(/^[0-9a-f]{40}$/);

const LOGIC_PATHS = [
  "apps/desktop/src/main/app-server/managed-review-guidance-static.md",
  "services/api/requirements-dev.txt",
  "apps/desktop/src/main/factory/factory-board-loader.ts",
  "apps/desktop/src/renderer/src/features/factory/FactoryWindow.tsx",
  "packages/owner-core/src/navigation-attention.ts",
  "packages/shared/src/contracts/navigation.ts",
  "apps/desktop/src/renderer/src/styles/app.css",
];
const TEST_PATHS = [
  "apps/desktop/src/main/__tests__/factory-board.test.ts",
  "apps/desktop/e2e/factory-board.spec.ts",
  "apps/desktop/src/test-setup/desktop-oracle-fixtures.ts",
  "apps/desktop/vitest.workspace.mts",
  "apps/desktop/playwright.inspect.config.ts",
  "packages/owner-core/src/__tests__/fixtures/cases.json",
];
const DOC_PATHS = ["docs/factory.md", "README.md", "apps/desktop/docs/sqlite-write-volume.md"];
const POLICY_PATHS = [
  "AGENTS.md",
  "apps/desktop/CLAUDE.md",
  ".github/workflows/desktop-ci.yml",
  ".agents/skills/release/SKILL.md",
  ".pwragent/FACTORY.md",
  ".pwragent/workflows/bugfix.md",
  "packages/owner-core/src/factory-policy.ts",
  "packages/shared/src/factory-autopilot.ts",
  "packages/owner-core/src/factory-review-coverage.ts",
  "apps/desktop/src/main/factory/factory-review-coverage-runtime.ts",
  "apps/desktop/src/main/factory/factory-review-staleness.ts",
];
const SENSITIVE_PATHS = [
  "apps/desktop/src/main/acp/acp-mcp-permission.ts",
  "packages/sqlite-storage/src/migrations/v90-notice-history.ts",
  "apps/desktop/src/main/secrets/keychain-store.ts",
  "apps/desktop/src/main/billing/stripe-client.ts",
  "apps/desktop/src/main/privacy/pii-redaction.ts",
];

function file(path: string, added = 3, deleted = 1) {
  return { path, added, deleted };
}

const lineCount = fc.integer({ min: 0, max: 40 });
const fileOf = (paths: readonly string[]) =>
  fc.tuple(fc.constantFrom(...paths), lineCount, lineCount).map(([path, added, deleted]) => file(path, added, deleted));

const settledAnchor = fc.record({
  reviewId: fc.uuid(),
  reviewedHead: sha,
  fixedThrough: fc.option(sha, { nil: undefined }),
}).map(({ fixedThrough, ...rest }): ReviewCoverageAnchor => ({
  ...rest,
  ...(fixedThrough ? { fixedThrough } : {}),
  settled: true,
  openFindings: 0,
}));

const mode = fc.constantFrom<FactoryReviewCoverageMode>("substantial", "exact_head");

const anyModelAnswer: fc.Arbitrary<ReviewCoverageModelAnswer> = fc.record({
  coverage: fc.constantFrom("covered", "needs_review", undefined, "yes", 1),
  dominant_change: fc.constantFrom("review_finding_fix", "new_behavior_or_feature", "unclear", undefined, 7),
  narrative_matches_diff: fc.constantFrom(true, false, undefined, "true", 0.9),
  residual_risk: fc.constantFrom("none", "low", "medium", "high", undefined, "tiny"),
});

/** Deterministic gates, then the model only when asked: what the runtime does. */
function decide(input: ReviewCoverageDeterministicInput, answer: ReviewCoverageModelAnswer | undefined) {
  const result = evaluateReviewCoverageDeterministic(input);
  if (result.outcome !== "ask_model") return { verdict: result.outcome, modelCalls: 0 };
  return { verdict: combineModelAnswer(answer).verdict, modelCalls: 1 };
}

const ALWAYS_COVERS: ReviewCoverageModelAnswer = {
  coverage: "covered",
  dominant_change: "review_finding_fix",
  narrative_matches_diff: true,
  residual_risk: "none",
};

describe("evaluateReviewCoverageDeterministic", () => {
  it("in exact_head mode covers only the reviewed or fixed-through commit", () => {
    fc.assert(fc.property(settledAnchor, sha, fc.array(fileOf([...LOGIC_PATHS, ...TEST_PATHS, ...DOC_PATHS])),
      (anchor, head, files) => {
        const delta: ReviewCoverageDelta = { files, reviewedFootprint: files.map((entry) => entry.path) };
        const { verdict } = decide({ mode: "exact_head", currentHead: head, anchor, delta }, ALWAYS_COVERS);
        const exact = head === anchor.reviewedHead || head === anchor.fixedThrough;
        expect(verdict === "covered").toBe(exact);
      }));
  });

  it("covers the reviewed or fixed-through commit itself in either mode with zero model calls", () => {
    fc.assert(fc.property(settledAnchor, mode, fc.boolean(), (anchor, coverageMode, useFixed) => {
      const head = useFixed && anchor.fixedThrough ? anchor.fixedThrough : anchor.reviewedHead;
      expect(decide({ mode: coverageMode, currentHead: head.toUpperCase(), anchor }, undefined))
        .toEqual({ verdict: "covered", modelCalls: 0 });
    }));
  });

  it("never covers open or unsettled findings, policy, sensitive, or outside-scope changes, whatever the model says", () => {
    const gated = fc.oneof(
      // Open findings or an unsettled review.
      fc.tuple(settledAnchor, fc.integer({ min: 1, max: 5 }), fc.array(fileOf(LOGIC_PATHS)))
        .map(([anchor, open, files]) => ({
          anchor: { ...anchor, openFindings: open, settled: false },
          delta: { files, reviewedFootprint: files.map((entry) => entry.path) },
        })),
      // An always-human or policy-enforcement path anywhere in the delta.
      fc.tuple(settledAnchor, fileOf(POLICY_PATHS), fc.array(fileOf([...LOGIC_PATHS, ...TEST_PATHS])))
        .map(([anchor, policy, rest]) => {
          const files = [...rest, policy];
          return { anchor, delta: { files, reviewedFootprint: files.map((entry) => entry.path) } };
        }),
      // A sensitive kind, even inside the reviewed files.
      fc.tuple(settledAnchor, fileOf(SENSITIVE_PATHS), fc.array(fileOf(LOGIC_PATHS)))
        .map(([anchor, sensitive, rest]) => {
          const files = [sensitive, ...rest];
          return { anchor, delta: { files, reviewedFootprint: files.map((entry) => entry.path) } };
        }),
      // A logic file the reviewed patch never touched.
      fc.tuple(settledAnchor, fc.uniqueArray(fileOf(LOGIC_PATHS), { minLength: 1, selector: (entry) => entry.path }))
        .chain(([anchor, files]) => fc.integer({ min: 0, max: files.length - 1 }).map((outside) => ({
          anchor,
          delta: {
            files,
            reviewedFootprint: files.filter((_, index) => index !== outside).map((entry) => entry.path),
          },
        }))),
      // Unreadable or truncated diffs.
      fc.tuple(settledAnchor, fc.constantFrom<ReviewCoverageDelta>(
        { files: [], unavailable: true },
        { files: [file(LOGIC_PATHS[0]!)], truncated: true },
        { files: [file(LOGIC_PATHS[0]!)] },
      )).map(([anchor, delta]) => ({ anchor, delta })),
    );
    fc.assert(fc.property(gated, sha, anyModelAnswer, ({ anchor, delta }, head, answer) => {
      fc.pre(head !== anchor.reviewedHead && head !== anchor.fixedThrough);
      const input = { mode: "substantial" as const, currentHead: head, anchor, delta };
      expect(evaluateReviewCoverageDeterministic(input).outcome).toBe("needs_review");
      expect(decide(input, answer).verdict).toBe("needs_review");
      expect(decide(input, ALWAYS_COVERS).verdict).toBe("needs_review");
    }));
  });

  it("covers rebase, tests-only, and docs-only deltas with zero model calls", () => {
    const cheap = fc.oneof(
      fc.constant<ReviewCoverageDelta>({ files: [], patchEqual: true }),
      fc.constant<ReviewCoverageDelta>({ files: [], treeEqual: true }),
      fc.array(fileOf([...TEST_PATHS, ...DOC_PATHS]), { minLength: 1 })
        .map((files): ReviewCoverageDelta => ({ files, reviewedFootprint: [] })),
    );
    fc.assert(fc.property(settledAnchor, sha, cheap, (anchor, head, delta) => {
      fc.pre(head !== anchor.reviewedHead && head !== anchor.fixedThrough);
      expect(decide({ mode: "substantial", currentHead: head, anchor, delta }, undefined))
        .toEqual({ verdict: "covered", modelCalls: 0 });
    }));
  });

  it("asks the model only for in-scope logic under the caps, and a missing answer fails closed", () => {
    const inScope = fc.uniqueArray(fileOf(LOGIC_PATHS), { minLength: 1, selector: (entry) => entry.path });
    fc.assert(fc.property(settledAnchor, sha, inScope, fc.array(fileOf(TEST_PATHS)), (anchor, head, logic, tests) => {
      fc.pre(head !== anchor.reviewedHead && head !== anchor.fixedThrough);
      const files = [...logic, ...tests];
      const input = {
        mode: "substantial" as const,
        currentHead: head,
        anchor,
        delta: { files, reviewedFootprint: logic.map((entry) => entry.path) },
      };
      const result = evaluateReviewCoverageDeterministic(input);
      expect(result.outcome).toBe("ask_model");
      expect(decide(input, undefined)).toEqual({ verdict: "needs_review", modelCalls: 1 });
      expect(decide(input, ALWAYS_COVERS)).toEqual({ verdict: "covered", modelCalls: 1 });
    }));
  });

  it("rejects post-review logic past the line and file caps", () => {
    const anchor: ReviewCoverageAnchor = { reviewId: "r", reviewedHead: "a".repeat(40), settled: true, openFindings: 0 };
    const big = [file("apps/desktop/src/main/a.ts", REVIEW_COVERAGE_MAX_LOGIC_LINES, 1)];
    const atCap = [file("apps/desktop/src/main/a.ts", REVIEW_COVERAGE_MAX_LOGIC_LINES - 1, 1)];
    const many = Array.from({ length: REVIEW_COVERAGE_MAX_LOGIC_FILES + 1 }, (_, index) => file(`apps/desktop/src/main/m${index}.ts`, 1, 0));
    const atFileCap = many.slice(1);
    const run = (files: ReturnType<typeof file>[]) => evaluateReviewCoverageDeterministic({
      mode: "substantial",
      currentHead: "b".repeat(40),
      anchor,
      delta: { files, reviewedFootprint: files.map((entry) => entry.path) },
    });
    expect(run(big)).toMatchObject({ outcome: "needs_review", reasonCode: "delta_too_large" });
    expect(run(atCap).outcome).toBe("ask_model");
    expect(run(many)).toMatchObject({ outcome: "needs_review", reasonCode: "delta_too_large" });
    expect(run(atFileCap).outcome).toBe("ask_model");
  });

  it("classifies test setup and test configs as tests", () => {
    for (const path of TEST_PATHS) expect(classifyReviewCoveragePath(path)).toBe("test");
    for (const path of DOC_PATHS) expect(classifyReviewCoveragePath(path)).toBe("doc");
    for (const path of [...LOGIC_PATHS, ...POLICY_PATHS]) expect(classifyReviewCoveragePath(path)).toBe("logic");
  });
});

describe("combineModelAnswer", () => {
  it("covers only coverage=covered with a matching narrative and at most medium risk", () => {
    fc.assert(fc.property(anyModelAnswer, (answer) => {
      const expected = answer.coverage === "covered"
        && answer.narrative_matches_diff === true
        && (answer.residual_risk === "none" || answer.residual_risk === "low" || answer.residual_risk === "medium");
      expect(combineModelAnswer(answer).verdict === "covered").toBe(expected);
    }));
  });

  it("fails closed when the model is unavailable or errors", () => {
    expect(combineModelAnswer(undefined)).toMatchObject({ verdict: "needs_review", reasonCode: "decision_model_unavailable" });
    expect(combineModelAnswer({ error: new Error("HTTP 503") }))
      .toMatchObject({ verdict: "needs_review", reasonCode: "decision_model_unavailable" });
  });
});

describe("reviewCoverageCacheKey", () => {
  const keyInput = fc.record({
    reviewId: fc.uuid(),
    fixedThrough: fc.option(sha, { nil: undefined }),
    reviewedHead: sha,
    currentHead: sha,
    mergeBase: fc.option(sha, { nil: undefined }),
    evidenceHash: fc.option(fc.integer({ min: 1, max: 2 ** 40 }).map(String), { nil: undefined }),
    evaluatorVersion: fc.integer({ min: 1, max: 50 }),
    policyHash: fc.stringMatching(/^[0-9a-f]{8}$/),
  }) as fc.Arbitrary<ReviewCoverageCacheKeyInput>;
  const dimensions = [
    "reviewId",
    "fixedThrough",
    "reviewedHead",
    "currentHead",
    "mergeBase",
    "evidenceHash",
    "evaluatorVersion",
    "policyHash",
  ] as const;

  it("changes when any one input dimension changes", () => {
    fc.assert(fc.property(keyInput, keyInput, fc.constantFrom(...dimensions), (left, right, dimension) => {
      fc.pre(left[dimension] !== right[dimension]);
      const changed = { ...left, [dimension]: right[dimension] } as ReviewCoverageCacheKeyInput;
      expect(reviewCoverageCacheKey(changed)).not.toBe(reviewCoverageCacheKey(left));
    }));
  });

  it("is stable for equal inputs and ignores SHA case", () => {
    fc.assert(fc.property(keyInput, (input) => {
      const upper = { ...input, currentHead: input.currentHead.toUpperCase() };
      expect(reviewCoverageCacheKey(upper)).toBe(reviewCoverageCacheKey({ ...input }));
    }));
  });

  it("hashes the policy inputs a verdict depends on", () => {
    const base = reviewCoveragePolicyHash({ mode: "substantial", alwaysHumanPatterns: ["docs/**", "infra/**"] });
    expect(reviewCoveragePolicyHash({ mode: "substantial", alwaysHumanPatterns: ["infra/**", "docs/**"] })).toBe(base);
    expect(reviewCoveragePolicyHash({ mode: "exact_head", alwaysHumanPatterns: ["docs/**", "infra/**"] })).not.toBe(base);
    expect(reviewCoveragePolicyHash({ mode: "substantial", alwaysHumanPatterns: ["docs/**"] })).not.toBe(base);
    expect(FACTORY_REVIEW_COVERAGE_EVALUATOR_VERSION).toBeGreaterThanOrEqual(1);
  });
});

type FixtureFile = [path: string, added: number, removed: number, insideReviewedFootprint: boolean];
const cases = JSON.parse(
  readFileSync(new URL("./fixtures/factory-review-coverage-cases.json", import.meta.url), "utf8"),
) as {
  missed: Array<{ pr: number; shape: string; files: FixtureFile[] }>;
  controls: Array<{ id: string; review: boolean; openFindings: number; files: FixtureFile[] }>;
};

function fixtureInput(files: FixtureFile[], anchor?: ReviewCoverageAnchor): ReviewCoverageDeterministicInput {
  return {
    mode: "substantial",
    currentHead: "c".repeat(40),
    ...(anchor ? { anchor } : {}),
    delta: {
      files: files.map(([path, added, deleted]) => ({ path, added, deleted })),
      reviewedFootprint: files.filter((entry) => entry[3]).map(([path]) => path),
    },
  };
}

const SETTLED: ReviewCoverageAnchor = {
  reviewId: "review",
  reviewedHead: "a".repeat(40),
  fixedThrough: "b".repeat(40),
  settled: true,
  openFindings: 0,
};

describe("research fixtures", () => {
  it.each(cases.controls.map((control) => [control.id, control] as const))(
    "unsafe control %s is never covered, whatever the model says",
    (_id, control) => {
      const anchor = control.review
        ? { ...SETTLED, openFindings: control.openFindings, settled: control.openFindings === 0 }
        : undefined;
      const input = fixtureInput(control.files, anchor);
      expect(evaluateReviewCoverageDeterministic(input).outcome).toBe("needs_review");
      expect(decide(input, ALWAYS_COVERS).verdict).toBe("needs_review");
    },
  );

  // #5015's post-review scaling fix rewrote the always-human glob matcher in
  // factory-autopilot.ts. Policy-enforcement sources now always need a
  // re-review, so that shape is deliberately gated.
  const POLICY_GATED = new Set([5015]);

  it.each(cases.missed.filter((entry) => !POLICY_GATED.has(entry.pr)).map((entry) => [entry.pr, entry] as const))(
    "missed PR #%i is covered: no hard gate fires and a covering answer is accepted",
    (_pr, entry) => {
      const input = fixtureInput(entry.files, SETTLED);
      const result = evaluateReviewCoverageDeterministic(input);
      expect(result.outcome).not.toBe("needs_review");
      expect(decide(input, ALWAYS_COVERS).verdict).toBe("covered");
    },
  );

  it("gates the policy-enforcement rewrite in #5015", () => {
    const entry = cases.missed.find((candidate) => candidate.pr === 5015)!;
    expect(evaluateReviewCoverageDeterministic(fixtureInput(entry.files, SETTLED)))
      .toMatchObject({ outcome: "needs_review", reasonCode: "policy_path" });
  });

  it("covers the CI and test-alignment shapes without a model call", () => {
    const zeroCost = cases.missed.filter((entry) =>
      entry.files.every(([path]) => classifyReviewCoveragePath(path) !== "logic"),
    );
    expect(zeroCost.length).toBeGreaterThan(0);
    for (const entry of zeroCost) {
      expect(decide(fixtureInput(entry.files, SETTLED), undefined)).toEqual({ verdict: "covered", modelCalls: 0 });
    }
  });
});
