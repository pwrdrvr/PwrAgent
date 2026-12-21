import { mergeEvidence } from "./helpers/factory-merge-evidence";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import fc from "fast-check";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine, type FactoryAutopilotStore } from "@pwragent/owner-core/factory-autopilot-engine";
import {
  evaluateConditionalMergeGate,
  evaluateImmediateFactoryMergeGate,
} from "@pwragent/owner-core/factory-conditional-merge";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type {
  FactoryConditionalMergeGate,
  FactoryObserveEntry,
  FactoryRun,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import { configureFactoryProjectWorkflowSchema, setupRead } from "../agent-tools/factory-project-setup-validation";
import { buildPwrAgentFactoryToolDefinitions, buildPwrAgentFactoryToolRouter } from "../agent-tools/pwragent-factory-agent-tools";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import {
  analyzeFactoryReviewStaleness,
  classifyFactoryReviewDiff,
  classifyReviewChangedPath,
  diffNormalizedPatchMaps,
  normalizeUnifiedDiffByFile,
} from "../factory/factory-review-staleness";
import {
  resetFactoryCommandBus,
  resolveFactoryUiCommand,
  sendFactoryUiCommand,
} from "../shell/factory-command-bus";
import {
  publishOperatorFocus,
  readOperatorFocus,
  recordOperatorWindowFocus,
  resetOperatorFocusRegistry,
} from "../shell/native-voice/operator-focus-registry";

function createMemoryAutopilotStore(): FactoryAutopilotStore {
  const runs = new Map<string, FactoryRun>();
  const observe: FactoryObserveEntry[] = [];
  const key = (projectKey: string, runId: string) => `${projectKey}\0${runId}`;
  return {
    readRun: (projectKey, runId) => {
      const found = runs.get(key(projectKey, runId));
      return found ? structuredClone(found) : undefined;
    },
    readRunBySource: (projectKey, sourceKey) => {
      const found = [...runs.values()].find((r) => r.projectKey === projectKey && r.sourceKey === sourceKey);
      return found ? structuredClone(found) : undefined;
    },
    listRuns: (projectKey, limit = 100) =>
      [...runs.values()].filter((r) => r.projectKey === projectKey).slice(0, limit).map((r) => structuredClone(r)),
    listRunsByPrNumber: (prNumber, limit = 100) =>
      [...runs.values()].filter((r) => r.prNumber === prNumber).slice(0, limit).map((r) => structuredClone(r)),
    listActiveConditionalMergeRuns: (limit = 100) =>
      [...runs.values()]
        .filter((r) =>
          r.conditionalMergeGate?.status === "waiting_turn"
          || r.conditionalMergeGate?.status === "waiting_review_and_ci",
        )
        .slice(0, limit)
        .map((r) => structuredClone(r)),
    saveRunAndObserveEntries: (_previousRevision, nextRun, newObserveEntries) => {
      runs.set(key(nextRun.projectKey, nextRun.id), structuredClone(nextRun));
      for (const entry of newObserveEntries) observe.push(structuredClone(entry));
    },
    listObserveEntries: (projectKey, sinceMs, limit = 200) =>
      observe.filter((e) => e.projectKey === projectKey && e.createdAt >= sinceMs).slice(0, limit),
    resolveObserveEntry: (projectKey, entryId, outcome) => {
      const entry = observe.find((e) => e.projectKey === projectKey && e.id === entryId);
      if (!entry) return undefined;
      Object.assign(entry, outcome);
      return structuredClone(entry);
    },
  };
}

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);
const REPO = "northwind-labs/Aster";
const PROJECT_KEY = "directory:/example/aster";

const SAMPLE_PROJECT: FactoryProjectOption = {
  key: PROJECT_KEY,
  label: "Aster",
  path: "/example/aster",
  origin: { owner: "northwind-labs", repository: "Aster" },
  repositoryKey: "github.com/northwind-labs/aster",
};

function makeProjection(options: {
  prNumber?: number;
  headSha?: string;
  baseSha?: string;
  checks?: "passed" | "failed" | "pending" | "absent";
  changedFiles?: string[];
  prCount?: number;
} = {}): FactoryProjectProjection {
  const prNumber = options.prNumber ?? 42;
  const headSha = options.headSha ?? HEAD_A;
  const baseSha = options.baseSha ?? BASE_SHA;
  const checks = options.checks ?? "passed";
  const files = options.changedFiles ?? ["apps/desktop/src/main/factory/voice.ts"];
  const pullRequests = options.prCount !== undefined
    ? Array.from({ length: options.prCount }, (_, i) => ({
        number: i + 1,
        title: `PR #${i + 1}`,
        url: `https://github.com/${REPO}/pull/${i + 1}`,
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
        revision: { headOid: headSha, baseOid: baseSha },
        activity: { checks },
      }))
    : [{
        number: prNumber,
        title: `Refactor voice routing (#${prNumber})`,
        url: `https://github.com/${REPO}/pull/${prNumber}`,
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
        revision: { headOid: headSha, baseOid: baseSha },
        activity: { checks },
        localState: {
          threads: [{
            threadRef: "pwragent://thread/thread-42?backend=codex",
            running: false,
            snoozed: false,
            settled: false,
          }],
          agentRunning: false,
          snoozed: false,
          settled: false,
          managedReview: "settled" as const,
          openReviewFindings: 0,
          mergeable: "mergeable" as const,
        },
      }];

  return {
    projectKey: PROJECT_KEY,
    repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "Aster" },
    authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
    inventory: "observed",
    pullRequests,
    truncated: false,
    selected: {
      kind: "observed",
      evidence: {
        pullRequest: pullRequests[0]!,
        revision: { headOid: headSha, baseOid: baseSha },
        revisionState: "current",
        ci: checks,
        review: "absent",
        reviewCoverage: "complete",
        candidate: { kind: "none" },
        receipts: [{
          kind: "integration",
          name: "ci/build",
          source: "github",
          status: checks === "passed" ? "current" : checks === "failed" ? "failed" : "pending",
          headOid: headSha,
          baseOid: baseSha,
        }],
        digest: "digest-1",
      },
      change: {
        files: files.map((filePath) => ({ path: filePath, additions: 10, deletions: 2 })),
        truncated: false,
        additions: files.length * 10,
        deletions: files.length * 2,
        changedFiles: files.length,
        visualProof: false,
      },
    },
  };
}

function makeFakeWebContents(id: number): WebContents & { sent: Array<{ channel: string; payload: unknown }> } {
  const emitter = new EventEmitter();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  return Object.assign(emitter, {
    id,
    sent,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => { sent.push({ channel, payload }); },
  }) as unknown as WebContents & { sent: Array<{ channel: string; payload: unknown }> };
}

beforeEach(() => {
  resetOperatorFocusRegistry();
  resetFactoryCommandBus();
});

afterEach(() => {
  resetOperatorFocusRegistry();
  resetFactoryCommandBus();
});

describe("Factory review-vs-logic staleness classification", () => {
  it("property: policy/instruction files and source edits always mark logicChanged=true; pure docs/tests never do", () => {
    const docPath = fc.constantFrom("README.md", "docs/design/factory.md", "CHANGELOG.md", "docs/notes.txt");
    const testPath = fc.constantFrom(
      "apps/desktop/src/main/__tests__/foo.test.ts",
      "packages/shared/src/bar.spec.ts",
      "apps/desktop/e2e/factory.e2e.ts",
      "apps/desktop/src/main/factory/foo.property.test.ts",
    );
    const logicPath = fc.constantFrom(
      "apps/desktop/src/main/factory/voice.ts",
      "packages/owner-core/src/factory-conditional-merge.ts",
      "AGENTS.md",
      "apps/desktop/AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/model-based-bug-hunt/SKILL.md",
      ".pwragent/FACTORY.md",
      ".pwragent/workflows/bugfix.md",
      ".github/workflows/ci.yml",
    );

    fc.assert(
      fc.property(
        fc.array(docPath, { maxLength: 6 }),
        fc.array(testPath, { maxLength: 6 }),
        fc.array(logicPath, { maxLength: 4 }),
        fc.boolean(),
        (docs, tests, logic, truncated) => {
          const files = [...docs, ...tests, ...logic];
          const result = classifyFactoryReviewDiff({
            reviewedHeadSha: HEAD_A,
            currentHeadSha: HEAD_B,
            changedFiles: files,
            truncated,
          });
          if (logic.length > 0) {
            expect(result.status).toBe("stale_logic_changed");
            expect(result.classification).toBe("logic_changed");
            expect(result.logicChanged).toBe(true);
            expect(result.changedFilesSinceReview.logicFiles.length).toBeGreaterThan(0);
          } else if (truncated) {
            expect(result.status).toBe("stale_unknown");
            expect(result.classification).toBe("unknown");
            expect(result.logicChanged).toBe(true);
          } else {
            expect(result.logicChanged).toBe(false);
            if (docs.length === 0 && tests.length === 0) expect(result.classification).toBe("rebase_only");
            else if (docs.length > 0 && tests.length === 0) expect(result.classification).toBe("docs_only");
            else if (docs.length === 0 && tests.length > 0) expect(result.classification).toBe("tests_only");
            else expect(result.classification).toBe("docs_and_tests_only");
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("never downgrades AGENTS.md, CLAUDE.md, skills, FACTORY.md, or workflows to doc-only", () => {
    for (const file of [
      "AGENTS.md",
      "apps/desktop/AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/foo/SKILL.md",
      ".claude/skills/foo/SKILL.md",
      ".pwragent/FACTORY.md",
      ".pwragent/workflows/bugfix.md",
      ".github/workflows/release.yml",
    ]) {
      expect(classifyReviewChangedPath(file)).toBe("logic");
    }
  });

  it("pinned: never misclassifies code files under security/ or docs/ or named security.ts/license.ts as doc-only", () => {
    for (const file of [
      "src/security/auth.ts",
      "packages/shared/src/security.ts",
      "packages/shared/src/license.ts",
      "src/notice.ts",
      "docs/scripts/deploy.ts",
      "apps/desktop/src/docs/loader.tsx",
    ]) {
      expect(classifyReviewChangedPath(file)).toBe("logic");
    }
    for (const doc of [
      "README",
      "README.md",
      "LICENSE",
      "SECURITY.md",
      "docs/architecture.md",
      "CHANGELOG.txt",
    ]) {
      expect(classifyReviewChangedPath(doc)).toBe("doc");
    }
  });

  it("distinguishes no_review, current, rebase_only, docs_only, and fail-closed unknown", async () => {
    expect((await analyzeFactoryReviewStaleness({ currentHeadSha: HEAD_A })).status).toBe("no_review");
    expect((await analyzeFactoryReviewStaleness({ reviewedHeadSha: HEAD_A, currentHeadSha: HEAD_A })).status).toBe("current");

    const rebase = await analyzeFactoryReviewStaleness(
      { projectDir: "/example/aster", reviewedHeadSha: HEAD_A, currentHeadSha: HEAD_B, baseSha: BASE_SHA },
      { readLocalDiff: async () => ({ files: [], patchEqual: true }) },
    );
    expect(rebase.classification).toBe("rebase_only");
    expect(rebase.logicChanged).toBe(false);

    const fallbackDocs = await analyzeFactoryReviewStaleness(
      { projectDir: "/example/aster", reviewedHeadSha: HEAD_A, currentHeadSha: HEAD_B },
      {
        readLocalDiff: async () => undefined,
        readGithubCompare: async () => ({ files: ["docs/readme.md"], truncated: false }),
      },
    );
    expect(fallbackDocs.classification).toBe("docs_only");
    expect(fallbackDocs.logicChanged).toBe(false);

    const failClosed = await analyzeFactoryReviewStaleness(
      { projectDir: "/example/aster", reviewedHeadSha: HEAD_A, currentHeadSha: HEAD_B },
      { readLocalDiff: async () => undefined, readGithubCompare: async () => undefined },
    );
    expect(failClosed.classification).toBe("unknown");
    expect(failClosed.logicChanged).toBe(true);
  });

  it("pinned: normalizes unified diffs ignoring volatile index hashes and @@ line shifts in O(1)", () => {
    const beforeRebase = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "index 1111111..2222222 100644",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -10,1 +10,2 @@",
      "+export const a = 1;",
    ].join("\n");
    const afterRebase = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "index 3333333..4444444 100644",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -42,1 +42,2 @@",
      "+export const a = 1;",
    ].join("\n");
    const afterLogicEdit = [
      "diff --git a/src/foo.ts b/src/foo.ts",
      "index 3333333..5555555 100644",
      "--- a/src/foo.ts",
      "+++ b/src/foo.ts",
      "@@ -42,1 +42,2 @@",
      "+export const a = 2;",
    ].join("\n");

    expect(diffNormalizedPatchMaps(
      normalizeUnifiedDiffByFile(beforeRebase),
      normalizeUnifiedDiffByFile(afterRebase),
    )).toEqual({ files: [], patchEqual: true });

    expect(diffNormalizedPatchMaps(
      normalizeUnifiedDiffByFile(beforeRebase),
      normalizeUnifiedDiffByFile(afterLogicEdit),
    )).toEqual({ files: ["src/foo.ts"], patchEqual: false });
  });
});

describe("Owner-gated immediate merge (merge_factory_pr)", () => {
  it("property: allows merge iff focus matches exact (repo, prNumber, headSha), CI is green, review covers head with 0 blockers, and guards are clear", () => {
    const viewArb = fc.constantFrom("factory", "thread", "star_map", "launchpad") as fc.Arbitrary<OperatorFocusSnapshot["view"]>;
    const shaArb = fc.constantFrom(HEAD_A, HEAD_B);
    const checksArb = fc.constantFrom("passed", "failed", "pending", "absent", "conflict") as fc.Arbitrary<
      "passed" | "failed" | "pending" | "absent" | "conflict"
    >;

    fc.assert(
      fc.property(
        viewArb,
        fc.boolean(),
        shaArb,
        shaArb,
        checksArb,
        fc.boolean(),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        (view, hasFocusedPr, focusedSha, liveSha, checksState, coversHead, openBlockers, mergeHeld) => {
          const focus: OperatorFocusSnapshot = view === "factory"
            ? {
                view: "factory",
                factory: {
                  mode: "board",
                  repository: REPO,
                  ...(hasFocusedPr
                    ? { focusedPr: { number: 42, headSha: focusedSha, title: "PR 42" } }
                    : {}),
                },
              }
            : { view };

          const result = evaluateImmediateFactoryMergeGate({
            args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
            focus,
            livePr: {
              repository: REPO,
              prNumber: 42,
              lifecycle: "open",
              draft: false,
              headSha: liveSha,
              checksHeadOid: liveSha,
              mergeableState: "clean",
              checksState,
              independentReviewCoversHead: coversHead,
              openReviewBlockers: openBlockers,
            },
            guards: { handsOff: false, mergeHeld, forgeAutomationPaused: false },
          });

          const expectedAllowed =
            view === "factory"
            && hasFocusedPr
            && focusedSha === HEAD_A
            && liveSha === HEAD_A
            && checksState === "passed"
            && coversHead
            && openBlockers === 0
            && !mergeHeld;

          expect(result.allowed).toBe(expectedAllowed);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("refuses missing focus, stale head after push, non-green CI, unreviewed head, and rejects camera-cue fields", async () => {
    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    let currentFocus: OperatorFocusSnapshot | undefined;
    let currentLiveHead = HEAD_A;
    let currentChecks: "passed" | "failed" | "pending" = "passed";
    let currentReviewHead: string | undefined = HEAD_A;
    let currentOpenFindings = 0;

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [SAMPLE_PROJECT],
      readProject: async () => makeProjection({ headSha: currentLiveHead, checks: currentChecks }),
      readFocus: () => currentFocus ? { focus: currentFocus, receivedAt: Date.now() } : undefined,
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      readThreadReviewsForPr: () => currentReviewHead
        ? [{
            id: "rev-1",
            backend: "codex",
            threadId: "thread-42",
            status: currentOpenFindings > 0 ? "open" : "handled",
            createdAt: 1,
            updatedAt: 2,
            context: { headCommit: currentReviewHead },
            items: Array.from({ length: currentOpenFindings }, (_, i) => ({
              id: `item-${i}`,
              title: "Blocker",
              status: "open" as const,
            })),
          } as never]
        : [],
      dispatchFollowUp: async () => ({ mode: "local_thread", threadRef: "pwragent://thread/thread-42?backend=codex", backend: "codex", threadId: "thread-42" }),
      mergePullRequest,
    });

    const router = buildPwrAgentFactoryToolRouter(handler);

    const callerContext = { caller: { backend: "codex" as const, threadId: "voice-manager" } };

    // 1. Rejects camera-cue / extra fields at schema boundary.
    const cameraAttempt = await router.handleDynamicToolCall({
      call: {
        callId: "call-1",
        threadId: "voice-manager",
        turnId: "turn-1",
        namespace: null,
        tool: "merge_factory_pr",
        arguments: {
          repository: REPO,
          prNumber: 42,
          expectedHeadSha: HEAD_A,
          cameraCue: "nod",
        },
      },
      backend: "codex",
    });
    expect(cameraAttempt.success).toBe(false);
    expect(mergePullRequest).not.toHaveBeenCalled();

    // 2. Refuses when no Factory PR is focused.
    const noFocus = await handler({
      operation: "merge_factory_pr",
      context: callerContext,
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(noFocus).toMatchObject({ ok: false, error: { code: "focus_required" } });

    // 3. Focus PR #42 at HEAD_A, then push HEAD_B -> stale_head refusal!
    currentFocus = {
      view: "factory",
      factory: { mode: "board", repository: REPO, focusedPr: { number: 42, headSha: HEAD_A, title: "PR 42" } },
    };
    currentLiveHead = HEAD_B;
    const stale = await handler({
      operation: "merge_factory_pr",
      context: callerContext,
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(stale).toMatchObject({ ok: false, error: { code: "stale_head" } });

    // 4. Head matches, CI failed -> ci_not_green refusal!
    currentLiveHead = HEAD_A;
    currentChecks = "failed";
    const badCi = await handler({
      operation: "merge_factory_pr",
      context: callerContext,
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(badCi).toMatchObject({ ok: false, error: { code: "ci_not_green" } });

    // 5. CI green, open review blocker -> review_required refusal!
    currentChecks = "passed";
    currentOpenFindings = 1;
    const blockedReview = await handler({
      operation: "merge_factory_pr",
      context: callerContext,
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(blockedReview).toMatchObject({ ok: false, error: { code: "review_required" } });

    // 5b. A couldNotRun managed review never covers headSha even if marked handled/dismissed.
    currentOpenFindings = 0;
    const couldNotRunHandler = createFactoryAgentToolsHandler({
      listProjects: async () => [SAMPLE_PROJECT],
      readProject: async () => makeProjection({ headSha: HEAD_A, checks: "passed" }),
      readFocus: () => ({ focus: currentFocus!, receivedAt: Date.now() }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      readThreadReviewsForPr: () => [{
        id: "rev-could-not-run",
        backend: "codex",
        threadId: "thread-42",
        status: "handled",
        createdAt: 1,
        updatedAt: 2,
        context: { headCommit: HEAD_A },
        couldNotRun: { reason: "tool_unavailable", explanation: "git diff unavailable" },
        items: [],
      } as never],
      dispatchFollowUp: async () => ({ mode: "local_thread", threadRef: "pwragent://thread/thread-42?backend=codex", backend: "codex", threadId: "thread-42" }),
      mergePullRequest,
    });
    const unrunBlocked = await couldNotRunHandler({
      operation: "merge_factory_pr",
      context: callerContext,
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(unrunBlocked).toMatchObject({ ok: false, error: { code: "review_required" } });

    // 6. All gates green -> merges at exact HEAD_A!
    currentOpenFindings = 0;
    const ok = await handler({
      operation: "merge_factory_pr",
      context: callerContext,
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(ok).toMatchObject({ ok: true, data: { merged: true, queued: false, prNumber: 42, headSha: HEAD_A } });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(mergePullRequest).toHaveBeenCalledWith(expect.objectContaining({ headOid: HEAD_A, prNumber: 42 }));

    // 7. Unmatched explicit repository or projectKey fails closed with not_found (never falls back to SAMPLE_PROJECT).
    const badRepo = await handler({
      operation: "read_factory_pr_evidence",
      context: callerContext,
      args: { repository: "other-org/unknown-repo", prNumber: 42 },
    });
    expect(badRepo).toMatchObject({ ok: false, error: { code: "not_found" } });

    const badKey = await handler({
      operation: "prepare_factory_pr",
      context: callerContext,
      args: { projectKey: "directory:/nonexistent", prNumber: 42, instructions: "Run tests" },
    });
    expect(badKey).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("pinned: handleMergePr re-reads focus after GitHub refresh and refuses if operator switched away or checks are unanchored", async () => {
    const mergePullRequest = vi.fn(async () => ({ merged: true, summary: "merged" }));
    let currentFocus: OperatorFocusSnapshot = {
      view: "factory",
      factory: { mode: "board", repository: REPO, focusedPr: { number: 42, headSha: HEAD_A, title: "PR 42" } },
    };
    let driftFocusDuringRead = true;
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [SAMPLE_PROJECT],
      readProject: async () => {
        if (driftFocusDuringRead) {
          // Simulate operator switching to another PR while GitHub refresh is in flight!
          currentFocus = {
            view: "factory",
            factory: { mode: "board", repository: REPO, focusedPr: { number: 99, headSha: HEAD_B, title: "PR 99" } },
          };
        }
        return makeProjection({ headSha: HEAD_A, checks: "passed" });
      },
      readFocus: () => ({ focus: currentFocus, receivedAt: Date.now() }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      readThreadReviewsForPr: () => [{
        id: "rev-1",
        backend: "codex",
        threadId: "thread-42",
        status: "handled",
        createdAt: 1,
        updatedAt: 2,
        context: { headCommit: HEAD_A },
        items: [],
      } as never],
      dispatchFollowUp: async () => ({ mode: "local_thread", threadRef: "pwragent://thread/t?backend=codex", backend: "codex", threadId: "t" }),
      mergePullRequest,
    });

    const drifted = await handler({
      operation: "merge_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
    });
    expect(drifted).toMatchObject({ ok: false, error: { code: "focus_mismatch" } });
    expect(mergePullRequest).not.toHaveBeenCalled();

    // Unanchored checks (checksHeadOid omitted or mismatched) refuse immediate merge.
    driftFocusDuringRead = false;
    const unanchored = evaluateImmediateFactoryMergeGate({
      args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
      focus: {
        view: "factory",
        factory: { mode: "board", repository: REPO, focusedPr: { number: 42, headSha: HEAD_A, title: "PR 42" } },
      },
      livePr: {
        repository: REPO,
        prNumber: 42,
        lifecycle: "open",
        draft: false,
        headSha: HEAD_A,
        checksHeadOid: HEAD_B,
        mergeableState: "clean",
        checksState: "passed",
        independentReviewCoversHead: true,
        openReviewBlockers: 0,
      },
      guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
    });
    expect(unanchored).toMatchObject({ allowed: false, code: "ci_not_green" });
  });
});

describe("Durable conditional merge gate (schedule_factory_merge_after_ready)", () => {
  it("MBT sequence property: never silently merges on failed CI, open blockers, alwaysHuman paths, or severe impact; deduplicates Decision cards across restarts", async () => {
    type Step =
      | { kind: "turn"; state: "completed" | "failed" | "interrupted" }
      | {
          kind: "observe";
          ci: "passed" | "failed" | "pending" | "conflict";
          coversHead: boolean;
          openBlockers: number;
          alwaysHuman: boolean;
          severe: boolean;
        }
      | { kind: "restart" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("turn" as const), state: fc.constantFrom("completed", "failed", "interrupted") }),
      fc.record({
        kind: fc.constant("observe" as const),
        ci: fc.constantFrom("passed", "failed", "pending", "conflict"),
        coversHead: fc.boolean(),
        openBlockers: fc.integer({ min: 0, max: 2 }),
        alwaysHuman: fc.boolean(),
        severe: fc.boolean(),
      }),
      fc.constant({ kind: "restart" as const }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 6 }), async (steps) => {
        const store = createMemoryAutopilotStore();
        let clock = 1_790_000_000_000;
        const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
        const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

        let liveObs = {
          lifecycle: "open" as const,
          draft: false,
          headOid: HEAD_B,
          checksHeadOid: HEAD_B,
          checksState: "pending" as "passed" | "failed" | "pending" | "conflict",
          mergeableState: "clean" as const,
          reviewDecision: undefined as "approved" | "changes_requested" | "review_required" | undefined,
          independentReviewCoversHead: false,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_B, BASE_SHA),
          assessmentImpact: "limited" as "limited" | "disruptive" | "severe" | "unknown",
          riskBand: "low" as const,
        };

        const mergeCalls: string[] = [];
        const decisionCards: Array<{ kind: string; reason: string }> = [];
        const reviewTriggers: number[] = [];

        const buildCoordinator = () => createFactoryConditionalMergeCoordinator(engine, {
          now: () => ++clock,
          readPolicy: async () => policy,
          readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
          readLiveObservation: async () => ({ ...liveObs }),
          triggerIndependentReview: async (gate) => { reviewTriggers.push(gate.prNumber); },
          mergePullRequest: async ({ headOid }) => {
            // Safety oracle: merge MUST ONLY occur when all 4 invariants hold.
            expect(liveObs.checksState).toBe("passed");
            expect(liveObs.independentReviewCoversHead).toBe(true);
            expect(liveObs.openReviewBlockers).toBe(0);
            expect(liveObs.changedFiles).not.toContain("AGENTS.md");
            expect(liveObs.assessmentImpact).not.toBe("severe");
            mergeCalls.push(headOid);
            return { merged: true, summary: "merged" };
          },
          raiseDecisionTodo: async ({ violationKind, reason }) => {
            decisionCards.push({ kind: violationKind, reason });
            return { todoId: `todo-${decisionCards.length}` };
          },
        });

        let coordinator = buildCoordinator();
        const armed = await coordinator.armGate({
          projectKey: PROJECT_KEY,
          repository: REPO,
          prNumber: 42,
          prUrl: `https://github.com/${REPO}/pull/42`,
          prTitle: "PR 42",
          initialHeadOid: HEAD_A,
          threadRef: "pwragent://thread/thread-42?backend=codex",
          threadBackend: "codex",
          threadId: "thread-42",
          turnId: "turn-1",
          method: "squash",
          instructions: "Run MBT and scaling audit",
          requestedSkills: ["$model-based-bug-hunt", "$pwragent-scaling-audit"],
        });

        let turnCompleted = false;
        for (const step of steps) {
          if (step.kind === "restart") {
            coordinator = buildCoordinator();
          } else if (step.kind === "turn") {
            if (step.state === "completed") turnCompleted = true;
            await coordinator.observeTurnEvent({
              backend: "codex",
              threadId: "thread-42",
              turnId: "turn-1",
              status: step.state,
            });
          } else {
            liveObs = {
              ...liveObs,
              checksState: step.ci,
              independentReviewCoversHead: step.coversHead,
              openReviewBlockers: step.openBlockers,
              changedFiles: step.alwaysHuman ? ["AGENTS.md"] : ["docs/example.md"],
              assessmentImpact: step.severe ? "severe" : "limited",
            };
            await coordinator.observePrEvent({ prNumber: 42 });
          }
        }

        // Invariants: at most 1 merge, at most 1 Decision card, never both.
        expect(mergeCalls.length).toBeLessThanOrEqual(1);
        expect(decisionCards.length).toBeLessThanOrEqual(1);
        expect(mergeCalls.length + decisionCards.length).toBeLessThanOrEqual(1);
        if (mergeCalls.length === 1) {
          expect(turnCompleted).toBe(true);
          expect(mergeCalls[0]).toBe(HEAD_B);
        }
        // Durable persistence in run state.
        const persisted = engine.readRun(PROJECT_KEY, armed.run.id)?.conditionalMergeGate;
        expect(persisted).toBeDefined();
        if (mergeCalls.length === 1) expect(persisted?.status).toBe("merged");
        if (decisionCards.length === 1) expect(persisted?.status).toBe("aborted");
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  it("aborts and explains each specific policy violation (alwaysHuman path, severe impact, failed CI, open review blocker)", () => {
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const baseGate: FactoryConditionalMergeGate = {
      id: "gate-1",
      status: "waiting_review_and_ci",
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      initialHeadOid: HEAD_A,
      targetHeadOid: HEAD_B,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      method: "squash",
      instructions: "Run skills",
      requestedSkills: ["$model-based-bug-hunt"],
      armedAt: 1,
      updatedAt: 2,
      turnCompletedAt: 2,
    };
    const greenObs = {
      lifecycle: "open" as const,
      draft: false,
      headOid: HEAD_B,
      checksHeadOid: HEAD_B,
      checksState: "passed" as const,
      mergeableState: "clean" as const,
      independentReviewCoversHead: true,
      openReviewBlockers: 0,
      ...mergeEvidence(HEAD_B, BASE_SHA),
      assessmentImpact: "limited" as const,
      riskBand: "low" as const,
    };
    const clearGuards = { handsOff: false, mergeHeld: false, forgeAutomationPaused: false };

    expect(evaluateConditionalMergeGate({
      gate: baseGate,
      observation: { ...greenObs, changedFiles: ["AGENTS.md"] },
      policy,
      guards: clearGuards,
    })).toMatchObject({ outcome: "abort", violationKind: "always_human_path" });

    expect(evaluateConditionalMergeGate({
      gate: baseGate,
      observation: { ...greenObs, assessmentImpact: "severe" },
      policy,
      guards: clearGuards,
    })).toMatchObject({ outcome: "abort", violationKind: "severe_impact" });

    expect(evaluateConditionalMergeGate({
      gate: baseGate,
      observation: { ...greenObs, checksState: "failed" },
      policy,
      guards: clearGuards,
    })).toMatchObject({ outcome: "abort", violationKind: "ci_failed" });

    expect(evaluateConditionalMergeGate({
      gate: baseGate,
      observation: { ...greenObs, openReviewBlockers: 2 },
      policy,
      guards: clearGuards,
    })).toMatchObject({ outcome: "abort", violationKind: "review_blocker" });

    expect(evaluateConditionalMergeGate({
      gate: baseGate,
      observation: greenObs,
      policy,
      guards: clearGuards,
    })).toMatchObject({ outcome: "merge", headOid: HEAD_B });
  });

  it("pinned: survives process restart before turn completion and before thread review settlement (no restart amnesia)", async () => {
    const store = createMemoryAutopilotStore();
    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

    let obs = {
      lifecycle: "open" as const,
      draft: false,
      headOid: HEAD_B,
      checksHeadOid: HEAD_B,
      checksState: "passed" as const,
      mergeableState: "clean" as const,
      independentReviewCoversHead: false,
      openReviewBlockers: 0,
      ...mergeEvidence(HEAD_B, BASE_SHA),
      assessmentImpact: "limited" as const,
      riskBand: "low" as const,
    };
    const merged: string[] = [];
    const build = () => createFactoryConditionalMergeCoordinator(engine, {
      now: () => ++clock,
      readPolicy: async () => policy,
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => ({ ...obs }),
      mergePullRequest: async ({ headOid }) => {
        merged.push(headOid);
        return { merged: true, summary: "merged" };
      },
      raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
    });

    // Arm on instance 1, then simulate full process restart (fresh coordinator, empty in-memory maps).
    const coord1 = build();
    await coord1.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      method: "squash",
      instructions: "Run MBT",
      requestedSkills: ["$model-based-bug-hunt"],
    });

    // Instance 2 receives turn completion after restart.
    const coord2 = build();
    await coord2.observeTurnEvent({
      backend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      status: "completed",
    });

    // Instance 3 receives thread-level review settlement after another restart.
    obs = { ...obs, independentReviewCoversHead: true };
    const coord3 = build();
    await coord3.observeThreadReviewSettled?.({ backend: "codex", threadId: "thread-42" });

    expect(merged).toEqual([HEAD_B]);
  });

  it("pinned: coalesces concurrent PR/review events arriving while evaluateGate is in flight (no lost wakeup)", async () => {
    const store = createMemoryAutopilotStore();
    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

    let releaseObs2!: () => void;
    const obs2Blocking = new Promise<void>((resolve) => { releaseObs2 = resolve; });
    let callCount = 0;
    const merged: string[] = [];

    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      now: () => ++clock,
      readPolicy: async () => policy,
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => {
        callCount += 1;
        // Call 1 (turn completed): CI is pending -> enters waiting_review_and_ci.
        // Call 2 (first PR event): sees CI pending while blocked in flight.
        // Call 3 (coalesced re-evaluation): sees CI passed -> merges!
        if (callCount === 2) {
          await obs2Blocking;
          return {
            lifecycle: "open" as const,
            draft: false,
            headOid: HEAD_B,
            checksHeadOid: HEAD_B,
            checksState: "pending" as const,
            mergeableState: "clean" as const,
            independentReviewCoversHead: true,
            openReviewBlockers: 0,
            ...mergeEvidence(HEAD_B, BASE_SHA),
            assessmentImpact: "limited" as const,
            riskBand: "low" as const,
          };
        }
        return {
          lifecycle: "open" as const,
          draft: false,
          headOid: HEAD_B,
          checksHeadOid: HEAD_B,
          checksState: callCount >= 3 ? ("passed" as const) : ("pending" as const),
          mergeableState: "clean" as const,
          independentReviewCoversHead: true,
          openReviewBlockers: 0,
          ...mergeEvidence(HEAD_B, BASE_SHA),
          assessmentImpact: "limited" as const,
          riskBand: "low" as const,
        };
      },
      mergePullRequest: async ({ headOid }) => {
        merged.push(headOid);
        return { merged: true, summary: "merged" };
      },
      raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
    });

    await coordinator.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      method: "squash",
      instructions: "Run MBT",
      requestedSkills: [],
    });

    // Move gate into waiting_review_and_ci cleanly first.
    await coordinator.observeTurnEvent({
      backend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      status: "completed",
    });

    // Start PR observation #2 (blocks in flight with stale pending result).
    const inFlightEval = coordinator.observePrEvent({ prNumber: 42 });
    await Promise.resolve();
    await Promise.resolve();

    // While #2 is in flight, a newer PR event arrives announcing CI passed!
    const concurrentPrEvent = coordinator.observePrEvent({ prNumber: 42 });
    releaseObs2();

    await Promise.all([inFlightEval, concurrentPrEvent]);
    expect(merged).toEqual([HEAD_B]);
  });

  it("pinned: externally merged PR settles conditional merge gate without raising a spurious Decision card, and unanchored checks never authorize merge", async () => {
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const baseGate: FactoryConditionalMergeGate = {
      id: "gate-ext",
      status: "waiting_review_and_ci",
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      initialHeadOid: HEAD_A,
      targetHeadOid: HEAD_B,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      method: "squash",
      instructions: "Run MBT",
      requestedSkills: [],
      armedAt: 1,
      updatedAt: 2,
      turnCompletedAt: 2,
    };

    // Unanchored "passed" checks without checksHeadOid must wait rather than merge.
    expect(evaluateConditionalMergeGate({
      gate: baseGate,
      observation: {
        lifecycle: "open",
        draft: false,
        headOid: HEAD_B,
        checksState: "passed",
        mergeableState: "clean",
        independentReviewCoversHead: true,
        openReviewBlockers: 0,
        ...mergeEvidence(HEAD_B, BASE_SHA),
        assessmentImpact: "limited",
        riskBand: "low",
      },
      policy,
      guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
    })).toMatchObject({ outcome: "wait" });

    // Externally merged PR settles cleanly without raising a Decision card.
    const store = createMemoryAutopilotStore();
    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const raiseDecisionTodo = vi.fn(async () => ({ todoId: "todo-spurious" }));
    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      now: () => ++clock,
      readPolicy: async () => policy,
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => ({
        lifecycle: "merged" as const,
        draft: false,
        headOid: HEAD_B,
      }),
      mergePullRequest: async () => ({ merged: true, summary: "merged" }),
      raiseDecisionTodo,
    });
    const armed = await coordinator.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      method: "squash",
      instructions: "Run MBT",
      requestedSkills: [],
    });
    await coordinator.observeTurnEvent({
      backend: "codex",
      threadId: "thread-42",
      turnId: "turn-1",
      status: "completed",
    });
    expect(raiseDecisionTodo).not.toHaveBeenCalled();
    expect(engine.readRun(PROJECT_KEY, armed.run.id)?.conditionalMergeGate?.status).toBe("cancelled");
  });

  it("pinned: immediate merge gate refuses when Factory is in policy/todos/prepare/brief mode even if a stale focusedPr is present", () => {
    for (const mode of ["policy", "todos", "prepare", "brief"] as const) {
      const result = evaluateImmediateFactoryMergeGate({
        args: { repository: REPO, prNumber: 42, expectedHeadSha: HEAD_A },
        focus: {
          view: "factory",
          factory: { mode, repository: REPO, focusedPr: { number: 42, headSha: HEAD_A, title: "PR 42" } },
        },
        livePr: {
          repository: REPO,
          prNumber: 42,
          lifecycle: "open",
          draft: false,
          headSha: HEAD_A,
          checksHeadOid: HEAD_A,
          mergeableState: "clean",
          checksState: "passed",
          independentReviewCoversHead: true,
          openReviewBlockers: 0,
        },
        guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
      });
      expect(result).toMatchObject({ allowed: false, code: "focus_required" });
    }
  });

  it("pinned: fast turn completion arriving before armGate completes is buffered and replayed upon armGate", async () => {
    const store = createMemoryAutopilotStore();
    let clock = 1_790_000_000_000;
    const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const merged: string[] = [];

    const coordinator = createFactoryConditionalMergeCoordinator(engine, {
      now: () => ++clock,
      readPolicy: async () => policy,
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => ({
        lifecycle: "open",
        draft: false,
        headOid: HEAD_B,
        checksHeadOid: HEAD_B,
        checksState: "passed",
        mergeableState: "clean",
        independentReviewCoversHead: true,
        openReviewBlockers: 0,
        ...mergeEvidence(HEAD_B, BASE_SHA),
        assessmentImpact: "limited",
        riskBand: "low",
      }),
      mergePullRequest: async ({ headOid }) => {
        merged.push(headOid);
        return { merged: true, summary: "merged" };
      },
      raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
    });

    // Fast turn completion fires BEFORE armGate runs!
    await coordinator.observeTurnEvent({
      backend: "codex",
      threadId: "thread-fast",
      turnId: "turn-fast-1",
      status: "completed",
    });

    const armed = await coordinator.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-fast?backend=codex",
      threadBackend: "codex",
      threadId: "thread-fast",
      turnId: "turn-fast-1",
      method: "squash",
      instructions: "Run MBT",
      requestedSkills: [],
      policy,
    });

    expect(merged).toEqual([HEAD_B]);
    expect(armed.gate.status).toBe("merged");
  });
});

describe("assess_factory_pr invokes registered factory_pr_review_v1 model", () => {
  it.each(["independent", "published", "base moved", "missing files"])("checks revision and evidence contracts (%s)", async (source) => {
    const invokeFactoryAssessment = vi.fn(async () => ({
      name: "factory_pr_review_v1", version: 1, provider: "openai", model: "gpt-6-luna",
      answers: [
        { name: "impact", type: "choice", choice: "limited", confidence: 1 },
        { name: "regression_risk", type: "choice", choice: "low", confidence: 1 },
        { name: "evidence_coverage", type: "score", score: 3, confidence: 1 },
      ],
    }));

    const path = "apps/desktop/src/main/factory/voice.ts";
    let hasProvider = false;
    const projection = makeProjection({ prNumber: 42, headSha: HEAD_A, baseSha: BASE_SHA });
    if (source === "missing files") delete projection.selected;
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [SAMPLE_PROJECT],
      readProject: async () => projection,
      listAutopilotRuns: () => source === "independent" || source === "missing files" ? [] : [{
        prNumber: 42, review: { settled: false }, conditionalMergeGate: {
          publication: true, reviewedHeadOid: HEAD_A, publishedBaseOid: source === "published" ? BASE_SHA : HEAD_B,
        },
      } as FactoryRun],
      readLivePrSnapshot: async () => source === "missing files" ? Promise.reject(new Error("offline")) : ({
        title: "Refactor voice routing (#42)", lifecycle: "open", draft: false, headOid: HEAD_A, baseOid: BASE_SHA,
        mergeableState: "clean", checksPassedAtHead: true, humanApprovals: [], reviewComments: [],
        changedFiles: [path], fileCount: 1, additions: 1, deletions: 1,
        patchFiles: [{ path, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" }],
      }),
      readThreadReviewsForPr: () => source !== "independent" ? [] : [{
        id: "voice-review", title: "Independent review", sourceKey: "review:voice", threadId: "voice-reviewer",
        backend: "codex", status: "handled", items: [], createdAt: 1, updatedAt: 2,
        context: { workspacePath: "/example/aster", headCommit: HEAD_A },
      }],
      readFocus: () => ({
        focus: { view: "factory", factory: { mode: "board", repository: REPO, focusedPr: { number: 42, headSha: HEAD_A } } },
        receivedAt: Date.now(),
      }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => hasProvider
        ? { provider: "openai", model: "gpt-6-luna", prepareDispatch: async () => () => {} }
        : undefined,
      invokeFactoryAssessment,
      dispatchFollowUp: async () => ({ mode: "local_thread", threadRef: "pwragent://thread/t?backend=codex", backend: "codex", threadId: "t" }),
      mergePullRequest: async () => ({ merged: true, summary: "merged" }),
    });

    if (source === "missing files" || source === "base moved") {
      hasProvider = true;
      const result = await handler({
        operation: source === "missing files" ? "read_factory_pr_evidence" : "assess_factory_pr",
        context: { caller: { backend: "codex", threadId: "voice-manager" } },
        args: { prNumber: 42 },
      });
      expect(result).toMatchObject({ ok: true, data: source === "missing files"
        ? { change: { files: [], changedFiles: 0, truncated: true } }
        : { held: true, riskAssessment: { status: "hold" } } });
      expect(invokeFactoryAssessment).not.toHaveBeenCalled();
      return;
    }
    const unavailable = await handler({
      operation: "assess_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { prNumber: 42 },
    });
    expect(unavailable).toMatchObject({
      ok: true, data: { held: true, riskAssessment: { status: "hold", reason: expect.stringContaining("decision model") } },
    });
    expect(invokeFactoryAssessment).not.toHaveBeenCalled();

    hasProvider = true;
    const assessed = await handler({
      operation: "assess_factory_pr",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { prNumber: 42 },
    });
    expect(assessed.ok).toBe(true);
    expect(invokeFactoryAssessment).toHaveBeenCalledTimes(1);
    expect(invokeFactoryAssessment).toHaveBeenCalledWith(
      { backend: "codex", threadId: "voice-manager" },
      expect.objectContaining({ provider: "openai", model: "gpt-6-luna" }),
      expect.objectContaining({
        pullRequest: `https://github.com/${REPO}/pull/42`,
        headSha: HEAD_A,
        baseSha: BASE_SHA,
      }),
    );
    if (assessed.ok) {
      expect(assessed.data).toMatchObject({
        preset: "factory_pr_review_v1",
        landingRisk: { bandRange: ["low", "low"] },
        riskAssessment: { status: "assessed", band: "medium", headOid: HEAD_A, baseOid: BASE_SHA },
        prNumber: 42,
        headSha: HEAD_A,
        baseSha: BASE_SHA,
      });
    }
  });
});

describe("focus_factory_item round-trip and FactoryCommandBus sender verification", () => {
  it("rejects command results from non-target WebContents and updates OperatorFocusSnapshot before returning", async () => {
    const factoryWc = makeFakeWebContents(10);
    const otherWc = makeFakeWebContents(20);

    const pending = sendFactoryUiCommand(
      { kind: "focus_item", args: { prNumber: 42, mode: "board" } },
      {
        webContents: () => factoryWc,
        timeoutMs: 2_000,
      },
    );

    await Promise.resolve();
    expect(factoryWc.sent).toHaveLength(1);
    const command = factoryWc.sent[0]!.payload as { requestId: string };

    // Impostor WebContents cannot resolve the pending Factory command.
    expect(resolveFactoryUiCommand({
      senderId: otherWc.id,
      result: {
        requestId: command.requestId,
        kind: "focus_item",
        response: {
          ok: true,
          data: {
            actionSummary: "Impostor",
            focus: { view: "factory", factory: { mode: "board", repository: REPO, focusedPr: { number: 999 } } },
          },
        },
      },
    })).toBe(false);

    // Real Factory window publishes updated focus first, then resolves.
    const updatedFocus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT_KEY,
        repository: REPO,
        mode: "board",
        focusedPr: { number: 42, headSha: HEAD_A, baseSha: BASE_SHA, title: "PR 42" },
        queuePrNumbers: [42, 43],
      },
    };
    recordOperatorWindowFocus(factoryWc, "factory");
    publishOperatorFocus({ webContents: factoryWc, focus: updatedFocus });
    expect(resolveFactoryUiCommand({
      senderId: factoryWc.id,
      result: {
        requestId: command.requestId,
        kind: "focus_item",
        response: {
          ok: true,
          data: {
            actionSummary: "Focused PR #42",
            focus: updatedFocus,
          },
        },
      },
    })).toBe(true);

    const result = await pending;
    expect(result).toMatchObject({
      ok: true,
      data: {
        focus: { view: "factory", factory: { focusedPr: { number: 42, headSha: HEAD_A } } },
      },
    });
    expect(readOperatorFocus()?.focus).toEqual(updatedFocus);
  });
});

describe("Factory Voice scaling probes (linear O(n) work)", () => {
  it("keeps review-diff classification and read_factory_state linear across n, 2n, 4n inputs", async () => {
    // 1. classifyFactoryReviewDiff linear in changed file count.
    const counts = [50, 100, 200];
    for (const n of counts) {
      const files = Array.from({ length: n }, (_, i) => (i % 3 === 0 ? `docs/doc-${i}.md` : `src/mod-${i}.ts`));
      const res = classifyFactoryReviewDiff({
        reviewedHeadSha: HEAD_A,
        currentHeadSha: HEAD_B,
        changedFiles: files,
        truncated: false,
      });
      expect(res.logicChanged).toBe(true);
      expect(res.changedFilesSinceReview.total).toBe(n);
    }

    // 2. read_factory_state calls readProject exactly once regardless of PR count.
    for (const n of [10, 20, 40]) {
      const readProject = vi.fn(async () => makeProjection({ prCount: n }));
      const handler = createFactoryAgentToolsHandler({
        listProjects: async () => [SAMPLE_PROJECT],
        readProject,
        readFocus: () => undefined,
        sendUiCommand: async () => undefined,
        readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
        readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        resolveDecisionAuthority: async () => undefined,
        invokeFactoryAssessment: async () => ({}),
        dispatchFollowUp: async () => ({ mode: "local_thread", threadRef: "pwragent://thread/t?backend=codex", backend: "codex", threadId: "t" }),
        mergePullRequest: async () => ({ merged: true, summary: "merged" }),
      });
      const response = await handler({
        operation: "read_factory_state",
        context: { caller: { backend: "codex", threadId: "voice-manager" } },
        args: { projectKey: PROJECT_KEY, limit: 50 },
      });
      expect(response.ok).toBe(true);
      expect(readProject).toHaveBeenCalledTimes(1);
    }
  });
});

it("advertises the same setup fields the first-use validators accept", () => {
  const tools = buildPwrAgentFactoryToolDefinitions(undefined);
  const schemaFor = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema;
  const actions = configureFactoryProjectWorkflowSchema.options;
  // Codex requires one top-level object. Each action's specific fields are
  // optional in discovery and validated together on dispatch.
  const configure = setupRead.extend({
    ...Object.fromEntries(actions.flatMap(({ shape }) =>
      Object.entries(shape).map(([name, field]) => [name, field.optional()]),
    )),
    ...setupRead.shape,
    action: z.enum(actions.map(({ shape }) => shape.action.value)),
  });
  expect(schemaFor("read_factory_project_setup")).toEqual(z.toJSONSchema(setupRead));
  expect(schemaFor("configure_factory_project_workflow")).toEqual(z.toJSONSchema(configure));
});

it("accepts a kind-specific step option exactly when the workflow serializer supports it", () => {
  const options = [
    ["prompt", { when: "logic" }], ["prompt", { text: "test" }], ["prompt", { snippetId: "snippet" }],
    ["review", { resolveFindings: false }], ["review", { fixRounds: 2 }],
    ["commit", { autoCommitIdleMin: null }], ["open_pr", { draft: false }],
  ] as const;
  for (const kind of ["commit", "open_pr", "rebase", "review", "prompt"]) {
    for (const [owner, option] of options) {
      const args = { action: "assign_workflow", projectKey: "directory:/test", workflowId: "pr-late",
        steps: [{ id: kind, kind, label: "Step", gate: "auto", ...option }] };
      expect(configureFactoryProjectWorkflowSchema.safeParse(args).success, JSON.stringify(args)).toBe(kind === owner);
    }
  }
});

it("accepts project setup only for workflow assignments and dry-run enrollment", async () => {
  const handler = vi.fn(() => ({ ok: true as const, data: {} }));
  const router = buildPwrAgentFactoryToolRouter(handler);
  await fc.assert(fc.asyncProperty(
    fc.constantFrom({ mode: "live" }, { autoMerge: true }, { dailySpendUsd: 100 }, { standing: true }),
    async (unsafe) => {
      handler.mockClear();
      const call = (args: Parameters<typeof router.handleDynamicToolCall>[0]["call"]["arguments"]) => router.handleDynamicToolCall({
        backend: "codex",
        call: { callId: "setup", threadId: "voice", turnId: "turn", namespace: "pwragent",
          tool: "configure_factory_project_workflow", arguments: args },
      });
      const safe = { projectKey: SAMPLE_PROJECT.key, action: "enroll_dry_run" };
      expect((await call(safe)).success).toBe(true);
      expect((await call({ ...safe, ...unsafe })).success).toBe(false);
      expect((await call({ projectKey: SAMPLE_PROJECT.key, workflowId: "pr-late", action: "assign_workflow",
        steps: [{ id: "review", label: "Review", kind: "review", gate: "pause", ...unsafe }] })).success).toBe(false);
      expect(handler).toHaveBeenCalledTimes(1);
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("preserves a low-risk-only request and rejects an attempted opt-out", async () => {
  const calls: unknown[] = [];
  const tool = buildPwrAgentFactoryToolDefinitions(async (request) => {
    calls.push(request.args);
    return { ok: true, data: {} };
  }).find((entry) => entry.name === "schedule_factory_merge_after_ready")!;
  const instructions = "Run the tests";
  for (const lowRiskOnly of [true, false, "true"]) {
    await tool.dispatch({ instructions, lowRiskOnly }, {
      backend: "codex", threadId: "thread", turnId: "turn", transport: "codex_dynamic_tool",
    });
  }
  expect(calls).toEqual([{ instructions, lowRiskOnly: true }]);
});
