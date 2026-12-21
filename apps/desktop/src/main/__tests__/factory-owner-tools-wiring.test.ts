import { mergeEvidence } from "./helpers/factory-merge-evidence";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManualPrRun, FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { PwrAgentFactoryHandler } from "../agent-tools/pwragent-factory-agent-tools";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import {
  forwardBackendNotificationToConditionalMerge,
  parseGithubCompareForStaleness,
  wireOwnerFactoryTools,
} from "../factory/factory-owner-tools-wiring";
import { FactoryReviewCoverageRuntime } from "../factory/factory-review-coverage-runtime";
import { StateDb } from "../state/state-db";
import { createTempStateDb } from "./sqlite-test-utils";

const mocks = vi.hoisted(() => ({
  ghMergePullRequest: vi.fn(),
  readDecisionProvidersReadiness: vi.fn(),
  addTodo: vi.fn(),
  listTodos: vi.fn(() => []),
  iterateThreadReviews: vi.fn((_query?: { backend: string; threadId: string; status?: string }): ThreadReview[] => []),
}));

vi.mock("../pr-status/github-pr-fetcher", () => ({
  GithubPrFetcher: class {
    mergePullRequest = mocks.ghMergePullRequest;
  },
}));

vi.mock("../openai-decisions/decision-provider-targets", () => ({
  readDecisionProvidersReadiness: (...args: unknown[]) => mocks.readDecisionProvidersReadiness(...args),
}));

vi.mock("../thread-todos/thread-todo-runtime", () => ({
  getThreadTodoService: () => ({
    add: mocks.addTodo,
    list: mocks.listTodos,
  }),
}));

vi.mock("../storage/desktop-runtime-storage", () => ({
  createThreadReviewStorage: () => ({
    iterate: (query?: { backend: string; threadId: string; status?: string }) => mocks.iterateThreadReviews(query),
  }),
}));

vi.mock("../factory/factory-autopilot-landing", () => ({
  evaluateProjectAutopilotGuards: () => ({
    handsOff: false,
    mergeHeld: false,
    forgeAutomationPaused: false,
  }),
}));

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);
const REPO = "northwind-labs/Aster";
const PROJECT_KEY = "directory:/example/aster";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.clearAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("SqliteFactoryAutopilotStore restart hydration on non-active runs", () => {
  it("hydrates armed conditional merge gates on needs_you runs across real SQLite reopen", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-cm-hydrate-");
    let db = StateDb.open(dbPath);
    cleanups.push(async () => {
      try { db.close(); } catch { /* already closed */ }
      await rm(tempDir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });

    // Instance 1: create a run, force it into needs_you (e.g. previous blocker/abort),
    // then arm a conditional merge gate on it and close the database!
    const engine1 = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const attached = engine1.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-1",
      prNumber: 42,
      title: "Fix voice routing",
      url: `https://github.com/${REPO}/pull/42`,
      headOid: HEAD_A,
      baseOid: BASE_SHA,
      policy,
    });
    engine1.applyEvent(PROJECT_KEY, attached.run.id, {
      kind: "conditional_merge_updated",
      gate: {
        id: "old-aborted",
        projectKey: PROJECT_KEY,
        repository: REPO,
        prNumber: 42,
        prUrl: `https://github.com/${REPO}/pull/42`,
        method: "squash",
        requestedSkills: [],
        instructions: "first attempt",
        threadRef: "pwragent://thread/thread-42?backend=codex",
        threadBackend: "codex",
        threadId: "thread-42",
        status: "aborted",
        armedAt: clock,
        updatedAt: clock,
        reason: "CI failed previously",
      },
      at: ++clock,
    });
    expect(engine1.readRun(PROJECT_KEY, attached.run.id)?.status).toBe("needs_you");

    const coord1 = createFactoryConditionalMergeCoordinator(engine1, {
      now: () => ++clock,
      readPolicy: async () => policy,
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLiveObservation: async () => ({ lifecycle: "open", draft: false, headOid: HEAD_B }),
      mergePullRequest: async () => ({ merged: true, summary: "merged" }),
      raiseDecisionTodo: async () => ({ todoId: "todo-1" }),
    });
    await coord1.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-1",
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "Fix voice routing",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/thread-42?backend=codex",
      threadBackend: "codex",
      threadId: "thread-42",
      turnId: "turn-2",
      method: "squash",
      instructions: "Fix CI and rerun MBT",
      requestedSkills: ["$model-based-bug-hunt"],
      policy,
    });
    // Underlying run is non-active (`waiting` or `needs_you`) with an active `waiting_turn` gate.
    expect(engine1.readRun(PROJECT_KEY, attached.run.id)?.status).not.toBe("active");
    // Also persist a second run explicitly in `needs_you` with an armed gate to verify SQLite query covers both!
    const attached2 = engine1.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-1",
      prNumber: 43,
      title: "Second PR",
      url: `https://github.com/${REPO}/pull/43`,
      headOid: HEAD_A,
      baseOid: BASE_SHA,
      policy,
    });
    const run2 = engine1.readRun(PROJECT_KEY, attached2.run.id)!;
    db.raw.prepare("UPDATE factory_autopilot_runs SET status = 'needs_you', run_json = ? WHERE run_id = ?").run(
      JSON.stringify({
        ...run2,
        status: "needs_you",
        conditionalMergeGate: {
          id: "gate-needs-you",
          projectKey: PROJECT_KEY,
          repository: REPO,
          prNumber: 43,
          prUrl: `https://github.com/${REPO}/pull/43`,
          method: "squash",
          requestedSkills: [],
          instructions: "Retry",
          threadRef: "pwragent://thread/thread-43?backend=codex",
          threadBackend: "codex",
          threadId: "thread-43",
          status: "waiting_turn",
          armedAt: clock,
          updatedAt: clock,
        },
      }),
      attached2.run.id,
    );
    db.close();

    // Instance 2: reopen real SQLite database from disk; hydration MUST find both non-active runs!
    db = StateDb.open(dbPath);
    const store2 = new SqliteFactoryAutopilotStore(db);
    expect(store2.listActiveConditionalMergeRuns(25).map((r) => r.id).sort()).toEqual(
      [attached.run.id, attached2.run.id].sort(),
    );

    const engine2 = new FactoryAutopilotEngine(store2, { now: () => ++clock });
    const merged: string[] = [];
    const coord2 = createFactoryConditionalMergeCoordinator(engine2, {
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
      raiseDecisionTodo: async () => ({ todoId: "todo-2" }),
    });

    await coord2.observeTurnEvent({
      backend: "codex",
      threadId: "thread-42",
      turnId: "turn-2",
      status: "completed",
    });
    expect(merged).toEqual([HEAD_B]);
    expect(engine2.readRun(PROJECT_KEY, attached.run.id)?.conditionalMergeGate?.status).toBe("merged");
  });
});

describe("wireOwnerFactoryTools production wiring", () => {
  it("maps turn/completed interrupted/cancelled statuses and turn/cancelled accurately, and forwards federated events with instanceId", () => {
    const observeTurnEvent = vi.fn(async () => {});
    const observeThreadReviewSettled = vi.fn(async () => {});
    const target = { observeTurnEvent, observeThreadReviewSettled };

    // 1. turn/completed with turn.status === "interrupted" MUST NOT map to "completed"!
    forwardBackendNotificationToConditionalMerge({
      backend: "codex",
      notification: { method: "turn/completed", params: { threadId: "t1", turn: { id: "turn-1", status: "interrupted" } } },
    } as unknown as AgentEvent, target);
    expect(observeTurnEvent).toHaveBeenLastCalledWith({
      backend: "codex",
      threadId: "t1",
      turnId: "turn-1",
      status: "interrupted",
    });

    // 2. turn/completed with turn.status === "cancelled" maps to "cancelled".
    forwardBackendNotificationToConditionalMerge({
      backend: "codex",
      notification: { method: "turn/completed", params: { threadId: "t1", turn: { id: "turn-2", status: "cancelled" } } },
    } as unknown as AgentEvent, target);
    expect(observeTurnEvent).toHaveBeenLastCalledWith({
      backend: "codex",
      threadId: "t1",
      turnId: "turn-2",
      status: "cancelled",
    });

    // 3. turn/cancelled notification maps to "cancelled".
    forwardBackendNotificationToConditionalMerge({
      backend: "claude",
      notification: { method: "turn/cancelled", params: { threadId: "t2", turnId: "turn-3" } },
    } as unknown as AgentEvent, target);
    expect(observeTurnEvent).toHaveBeenLastCalledWith({
      backend: "claude",
      threadId: "t2",
      turnId: "turn-3",
      status: "cancelled",
    });

    // 4. Remote federated turn completion preserves instanceId.
    forwardBackendNotificationToConditionalMerge({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "peer-mac" },
      notification: { method: "turn/completed", params: { threadId: "t3", turn: { id: "turn-4", status: "completed" } } },
    } as unknown as AgentEvent, target);
    expect(observeTurnEvent).toHaveBeenLastCalledWith({
      instanceId: "peer-mac",
      backend: "codex",
      threadId: "t3",
      turnId: "turn-4",
      status: "completed",
    });
  });

  it("parseGithubCompareForStaleness fails closed on diverged/behind and accepts ahead/identical", () => {
    expect(parseGithubCompareForStaleness({ status: "diverged", files: [] })).toBeUndefined();
    expect(parseGithubCompareForStaleness({ status: "behind", files: [] })).toBeUndefined();
    expect(parseGithubCompareForStaleness({ files: [{ filename: "README.md" }] })).toBeUndefined();
    expect(parseGithubCompareForStaleness({ status: "ahead", files: [{ filename: "README.md" }] })).toEqual({
      files: ["README.md"],
      truncated: false,
    });
    expect(parseGithubCompareForStaleness({ status: "identical", files: [] })).toEqual({
      files: [],
      truncated: false,
    });
  });

  it.each(["off-page", "pre-publication"])("checks selected evidence with %s review and the gate backend", async (mode) => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-wiring-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      db.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });

    policy.seats.byBand.medium = 0;
    const localListeners: Array<(event: AgentEvent) => void> = [];
    const remoteListeners: Array<(event: AgentEvent) => void> = [];
    const prListeners: Array<(event: { pr: { number?: number } }) => void> = [];
    const remoteStartReview = vi.fn(async () => ({}));
    const settle = vi.fn(async () => {});
    const reserveSpend = vi.fn(async () => settle);
    const invokeFactoryAssessment = vi.fn(async (_caller, authority) => {
      (await authority.prepareDispatch())();
      return {
        name: "factory_pr_review_v1", version: 1,
        provider: "openai",
        model: "gpt-6-luna",
        answers: [
          { name: "impact", type: "choice", choice: "limited", confidence: 1 },
          { name: "evidence_coverage", type: "score", score: 3, confidence: 1 },
          { name: "regression_risk", type: "choice", choice: "low", confidence: 1 },
        ],
        usage: { priceStatus: "estimated", estimatedCostUsd: 0.0001 },
      };
    });
    const recordTerminalPrLifecycle = vi.fn();
    mocks.addTodo.mockReturnValue({ todo: { id: "todo-wired-1" } });
    mocks.readDecisionProvidersReadiness.mockResolvedValue({
      providers: [
        { provider: "openai", ready: true },
        { provider: "jev", ready: false },
      ],
    });
    mocks.ghMergePullRequest.mockResolvedValue({
      queued: true,
      summary: "Sent #42 to the merge queue",
    });

    let selectedCi: "pending" | "passed" = "pending";
    const readFactoryProject = vi.fn(async (req: { selection?: { number: number } }): Promise<FactoryProjectProjection> => ({
      projectKey: PROJECT_KEY,
      repository: { host: "github.com", id: "repo-offpage", owner: "northwind-labs", name: "Aster" },
      authority: { source: "local_owner_github", observedAt: clock },
      inventory: "observed",
      // An inventory SUCCESS can hide a queued workflow without check runs.
      pullRequests: mode === "off-page" ? [] : [{
        number: 42, title: "PR 42", url: `https://github.com/${REPO}/pull/42`, lifecycle: "open", draft: false,
        firstParty: true, revision: { headOid: HEAD_B, baseOid: BASE_SHA }, activity: { checks: "passed" },
      }],
      truncated: true,
      ...(req.selection?.number === 42
        ? {
            selected: {
              kind: "observed",
              evidence: {
                pullRequest: {
                  number: 42,
                  title: "PR 42",
                  url: `https://github.com/${REPO}/pull/42`,
                  lifecycle: "open",
                  draft: false,
                  firstParty: true,
                  revision: { headOid: HEAD_B, baseOid: BASE_SHA },
                },
                revision: { headOid: HEAD_B, baseOid: BASE_SHA },
                revisionState: "current",
                ...(mode === "pre-publication" && selectedCi === "passed"
                  ? { ci: "inconclusive" as const, completeHeadRollup: true as const }
                  : { ci: selectedCi }),
                review: "absent",
                reviewCoverage: "complete",
                candidate: { kind: "none" },
                receipts: [
                  { kind: "test", name: "Build", source: "github", status: selectedCi === "pending" ? "pending" : "current", headOid: HEAD_B },
                  { kind: "integration", name: "Merge candidate", source: "github", status: "absent", headOid: HEAD_B, baseOid: BASE_SHA },
                ],
                digest: "d1",
              },
            },
          }
        : {}),
    }));

    const requestGithub = vi.fn(async (_slug: unknown, req: { graphql?: boolean; path: string }) => {
      if (req.graphql) {
        return {
          data: {
            repository: {
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                headRefOid: HEAD_B,
                baseRefOid: BASE_SHA,
                baseRef: { target: { oid: BASE_SHA } },
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: null,
                title: "Update docs",
                additions: 1, deletions: 0, changedFiles: 1,
                commits: { nodes: [{ commit: { oid: HEAD_B, statusCheckRollup: { state: "SUCCESS" } } }] },
                files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "docs/voice.md" }] },
                reviews: { nodes: [] },
              },
            },
          },
        };
      }
      if (req.path.includes("/files")) return [{
        filename: "docs/voice.md", changes: 1, additions: 1, deletions: 0,
        ...(mode === "off-page" ? { status: "renamed", previous_filename: "src/voice.ts" } : { status: "added" }),
        patch: "@@ -0,0 +1 @@\n+Updated documentation",
      }];
      return undefined;
    });

    let registeredHandler: unknown;
    const subs = new Set<() => void>();
    const wired = wireOwnerFactoryTools({
      host: {
        starMap: { sendCommand: vi.fn(), readFocus: () => undefined },
        factory: { sendCommand: vi.fn(), readFocus: () => undefined },
      } as never,
      registry: {
        onEvent: (cb: (event: AgentEvent) => void) => {
          localListeners.push(cb);
          return () => {};
        },
        setPwrAgentFactoryHandler: (handler: unknown) => { registeredHandler = handler; },
        submitReview: vi.fn(async () => ({})),
        submitTurn: vi.fn(),
        startThread: vi.fn(),
      } as never,
      service: {
        listFactoryProjects: async () => [],
        readFactoryProject,
        getForgeCiClient: () => ({ requestGithub }),
        onPrStatusTransition: (cb: (event: { pr: { number?: number } }) => void) => {
          prListeners.push(cb);
          return () => {};
        },
      } as never,
      settings: {
        isForgeEnabled: () => true,
        resolveOpenAIDecisionsSettings: () => ({ apiKeyId: "fixture" }),
      } as never,
      federationRuntime: {
        onRemoteBackendEvent: (cb: (event: AgentEvent) => void) => {
          remoteListeners.push(cb);
          return () => {};
        },
        remoteBackend: () => ({
          startTurn: vi.fn(),
          startReview: remoteStartReview,
        }),
      } as never,
      readRiskAutomation: async () => ({
        spendUsd: settle.mock.calls.length ? 0.0799 : 0.08, dailySpendUsd: 0.08,
        models: { decision: "gpt-6-luna" }, planDigest: "plan",
      }),
      reserveSpend,
      decisionHandler: { invokeFactoryAssessment } as never,
      factoryAutopilot: {
        engine,
        readPolicy: async () => ({ policy }),
      } as never,
      recordTerminalPrLifecycle,
      ownerSubscriptions: subs,
    });

    expect(registeredHandler).toBeDefined();
    expect(wired.conditionalMerge).toBeDefined();

    // Arm conditional merge on a federated Claude thread (peer-mac).
    const armed = await wired.conditionalMerge!.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-offpage",
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/remote-t42?backend=claude&instanceId=peer-mac",
      threadBackend: "claude",
      threadId: "remote-t42",
      threadInstanceId: "peer-mac",
      turnId: "turn-remote-1",
      lowRiskOnly: true,
      method: "squash",
      instructions: "Run MBT",
      requestedSkills: ["$model-based-bug-hunt"],
      policy,
    });

    // Remote turn completes -> federated listener wakes gate, CI is still pending ->
    // triggers remote review on peer-mac, does NOT call external decision model yet!
    remoteListeners[0]!({
      backend: "claude",
      federationTarget: { scope: "remote", instanceId: "peer-mac" },
      notification: {
        method: "turn/completed",
        params: { threadId: "remote-t42", turn: { id: "turn-remote-1", status: "completed" } },
      },
    } as unknown as AgentEvent);

    await vi.waitFor(() => {
      expect(remoteStartReview).toHaveBeenCalledWith({
        backend: "claude",
        threadId: "remote-t42",
        target: { type: "pullRequest", url: `https://github.com/${REPO}/pull/42` },
      });
    });
    expect(invokeFactoryAssessment).not.toHaveBeenCalled();

    // Ingest Autopilot run.review settled verdict (from separate reviewer thread!) and turn CI green off-page.
    engine.attachOrUpdateManualPr({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-offpage",
      prNumber: 42,
      title: "PR 42",
      url: `https://github.com/${REPO}/pull/42`,
      headOid: HEAD_B,
      baseOid: BASE_SHA,
      policy,
    });
    if (mode === "pre-publication") {
      const gate = {
        ...engine.readRun(PROJECT_KEY, armed.run.id)!.conditionalMergeGate!,
        publication: true, initialHeadOid: HEAD_B, publishedBaseOid: BASE_SHA, reviewedHeadOid: HEAD_B,
      };
      engine.applyEvent(PROJECT_KEY, armed.run.id, { kind: "conditional_merge_updated", gate, at: ++clock });
      readFactoryProject.mockClear();
      await wired.conditionalMerge!.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 42 });
      expect(readFactoryProject).toHaveBeenCalledWith(expect.objectContaining({ selection: { repositoryId: "repo-offpage", number: 42 } }));
      expect(invokeFactoryAssessment).not.toHaveBeenCalled();
    } else {
      engine.applyEvent(PROJECT_KEY, armed.run.id, {
        kind: "review_completed",
        reviewId: "rev-autopilot-1",
        headOid: HEAD_B,
        findings: [],
        at: ++clock,
      });
    }
    selectedCi = "passed";

    await wired.conditionalMerge!.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 42 });

    // The last affordable decision remains valid after settlement and on replay.
    expect(engine.readRun(PROJECT_KEY, armed.run.id)?.conditionalMergeGate?.assessment?.status).toBe("assessed");
    await wired.conditionalMerge!.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 42 });
    expect(engine.readRun(PROJECT_KEY, armed.run.id)?.conditionalMergeGate?.assessment?.status).toBe("assessed");
    // Decision model called ONCE with gate's real backend ("claude", not hardcoded "codex")!
    expect(invokeFactoryAssessment).toHaveBeenCalledTimes(1);
    expect(invokeFactoryAssessment).toHaveBeenCalledWith(
      { backend: "claude", threadId: "remote-t42" },
      expect.anything(),
      expect.objectContaining({
        headSha: HEAD_B, baseSha: BASE_SHA,
        change: expect.stringContaining("+Updated documentation"),
        evidence: expect.arrayContaining([
          expect.objectContaining({ kind: "test", observation: expect.stringContaining("Build") }),
          expect.objectContaining({ kind: "integration", observation: expect.stringContaining("absent") }),
          expect.objectContaining({ kind: "review" }),
        ]),
      }),
      expect.anything(),
    );

    expect(reserveSpend).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(0.0001);
    // A model answer and a projected green rollup cannot authorize a merge.
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();
    expect(recordTerminalPrLifecycle).not.toHaveBeenCalled();
    const finalRun = engine.readRun(PROJECT_KEY, armed.run.id);
    expect(finalRun?.conditionalMergeGate?.status).toBe("waiting_review_and_ci");
    expect(finalRun?.conditionalMergeGate?.reason).toContain("activity");
    expect(finalRun?.prLifecycle).not.toBe("merged");
    expect(finalRun?.conditionalMergeGate).toMatchObject({
      lowRiskOnly: true, riskBand: mode === "off-page" ? "medium" : "low", requiredHumanSeats: 0,
      assessment: {
        headOid: HEAD_B, baseOid: BASE_SHA, additions: 1, deletions: 0,
        files: [{ path: "docs/voice.md", ...(mode === "off-page" ? { previousPath: "src/voice.ts" } : {}) }],
      },
    });
    // Cached answers must lose their authority when the enrolled provider is unavailable.
    mocks.readDecisionProvidersReadiness.mockResolvedValue({ providers: [] });
    await wired.conditionalMerge!.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 42 });
    const held = engine.readRun(PROJECT_KEY, armed.run.id)?.conditionalMergeGate;
    expect(held?.assessment?.status).toBe("hold");
    expect(held?.riskBand).toBeUndefined();
    expect(held?.requiredHumanSeats).toBeUndefined();
    expect(invokeFactoryAssessment).toHaveBeenCalledTimes(1);
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();
  });

  it("shares review coverage between wired agent tools and conditional merge for rebase-only vs outside-scope head moves", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-wiring-coverage-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      db.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const settledReview: ThreadReview = {
      id: "rev-wired-1",
      backend: "codex",
      threadId: "t-42",
      sourceKey: "review:rev-wired-1",
      title: "Managed review",
      status: "handled",
      items: [],
      createdAt: 1_000,
      updatedAt: 2_000,
      context: {
        workspacePath: "/example/aster",
        headCommit: HEAD_A,
        pullRequest: {
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 42,
          url: `https://github.com/${REPO}/pull/42`,
        },
      },
    };
    mocks.iterateThreadReviews.mockReturnValue([settledReview]);
    mocks.readDecisionProvidersReadiness.mockResolvedValue({ providers: [] });
    mocks.ghMergePullRequest.mockResolvedValue({ queued: false, summary: "Merged #42" });

    let mode: "rebase_only" | "outside_scope" = "outside_scope";
    const makeRuntime = () => new FactoryReviewCoverageRuntime({
      operatorRequiresExactHead: () => false,
      readDelta: async () => mode === "rebase_only"
        ? { patchEqual: true, files: [], interdiff: [] }
        : {
            files: [{ path: "apps/desktop/src/main/factory/new-logic.ts", added: 10, deleted: 2 }],
            reviewedFootprint: ["apps/desktop/src/main/factory/voice.ts"],
            interdiff: [],
          },
    });
    let activeRuntime = makeRuntime();

    const submitReview = vi.fn(async () => ({}));
    let offPage = false;
    const readFactoryProject = vi.fn(async (): Promise<FactoryProjectProjection> => ({
      projectKey: PROJECT_KEY,
      repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "Aster" },
      authority: { source: "local_owner_github", observedAt: clock },
      inventory: "observed",
      pullRequests: offPage
        ? []
        : [{
            number: 42,
            title: "PR 42",
            url: `https://github.com/${REPO}/pull/42`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD_B, baseOid: BASE_SHA },
            activity: { checks: "passed" },
            localState: {
              threads: [{
                threadRef: "pwragent://thread/t-42?backend=codex",
                running: false,
                snoozed: false,
                settled: false,
              }],
              agentRunning: false,
              snoozed: false,
              settled: false,
            },
          }],
      truncated: offPage,
      selected: {
        kind: "observed",
        evidence: {
          pullRequest: {
            number: 42,
            title: "PR 42",
            url: `https://github.com/${REPO}/pull/42`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD_B, baseOid: BASE_SHA },
          },
          revision: { headOid: HEAD_B, baseOid: BASE_SHA },
          revisionState: "current",
          ci: "passed",
          review: "absent",
          reviewCoverage: "complete",
          candidate: { kind: "none" },
          receipts: [],
          digest: "d-cov",
        },
      },
    }));
    const requestGithub = vi.fn(async (_slug: unknown, req: { graphql?: boolean }) => req.graphql
      ? {
          data: {
            repository: {
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                headRefOid: HEAD_B,
                baseRefOid: BASE_SHA,
                baseRef: { target: { oid: BASE_SHA } },
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: null,
                files: { nodes: [{ path: "apps/desktop/src/main/factory/voice.ts" }] },
                reviews: { nodes: [] },
              },
            },
          },
        }
      : undefined);

    let registeredHandler: PwrAgentFactoryHandler | undefined;
    const wired = wireOwnerFactoryTools({
      host: {
        starMap: { sendCommand: vi.fn(), readFocus: () => undefined },
        factory: { sendCommand: vi.fn(), readFocus: () => undefined },
      } as never,
      registry: {
        onEvent: () => () => {},
        setPwrAgentFactoryHandler: (handler: PwrAgentFactoryHandler) => { registeredHandler = handler; },
        submitReview,
        submitTurn: vi.fn(),
        startThread: vi.fn(),
      } as never,
      service: {
        listFactoryProjects: async () => [{
          key: PROJECT_KEY,
          label: "Aster",
          path: "/example/aster",
          origin: { owner: "northwind-labs", repository: "Aster" },
          repositoryKey: "github.com/northwind-labs/aster",
        }],
        readFactoryProject,
        getForgeCiClient: () => ({ requestGithub }),
        onPrStatusTransition: () => () => {},
      } as never,
      settings: { isForgeEnabled: () => true } as never,
      federationRuntime: {
        onRemoteBackendEvent: () => () => {},
        remoteBackend: () => ({ startTurn: vi.fn(), startReview: vi.fn() }),
      } as never,
      decisionHandler: { invokeFactoryAssessment: vi.fn(async () => ({})) } as never,
      factoryAutopilot: {
        engine,
        readPolicy: async () => ({ policy }),
      } as never,
      evaluateReviewCoverage: (req) => activeRuntime.evaluate(req),
      recordTerminalPrLifecycle: vi.fn(),
      ownerSubscriptions: new Set(),
    });

    // 1. Outside-scope change: agent tool reports needs_review and off-page conditional merge requests a new review without merging.
    const outsideEvidence = await registeredHandler!({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO, prNumber: 42 },
    });
    expect(outsideEvidence.ok).toBe(true);
    if (outsideEvidence.ok) {
      expect(outsideEvidence.data.reviews).toMatchObject({ coversCurrentHead: false });
      expect(outsideEvidence.data.reviewCoverage).toMatchObject({
        mode: "substantial",
        verdict: "needs_review",
        reasonCode: "outside_reviewed_scope",
      });
    }

    offPage = true;
    const armedOutside = await wired.conditionalMerge!.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-1",
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/t-42?backend=codex",
      threadBackend: "codex",
      threadId: "t-42",
      turnId: "turn-outside",
      method: "squash",
      instructions: "Update code",
      requestedSkills: [],
      policy,
    });
    await wired.conditionalMerge!.observeTurnEvent({
      backend: "codex",
      threadId: "t-42",
      turnId: "turn-outside",
      status: "completed",
    });
    expect(submitReview).toHaveBeenCalledTimes(1);
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();
    expect(engine.readRun(PROJECT_KEY, armedOutside.run.id)?.conditionalMergeGate?.status).toBe("waiting_review_and_ci");

    // 2. Rebase-only move: agent tool reports covered (rebase_only) without a duplicate review. Missing requirements still hold.
    mode = "rebase_only";
    activeRuntime = makeRuntime();
    submitReview.mockClear();

    offPage = false;
    const rebaseEvidence = await registeredHandler!({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "voice-manager" } },
      args: { repository: REPO, prNumber: 42 },
    });
    expect(rebaseEvidence.ok).toBe(true);
    if (rebaseEvidence.ok) {
      expect(rebaseEvidence.data.reviews).toMatchObject({ coversCurrentHead: true });
      expect(rebaseEvidence.data.reviewCoverage).toMatchObject({
        mode: "substantial",
        verdict: "covered",
        reasonCode: "rebase_only",
      });
    }

    offPage = true;
    await wired.conditionalMerge!.observePrEvent({ prNumber: 42 });
    expect(submitReview).not.toHaveBeenCalled();
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();
    expect(engine.readRun(PROJECT_KEY, armedOutside.run.id)?.conditionalMergeGate?.status).toBe("waiting_review_and_ci");
  });

  it("propagates prRow agentRunning/live review holds and resolves projectDir when custom evaluateReviewCoverage overrides service evaluator", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-wiring-agent-running-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      db.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const settledReview: ThreadReview = {
      id: "rev-wired-2",
      backend: "codex",
      threadId: "t-42",
      sourceKey: "review:rev-wired-2",
      title: "Managed review",
      status: "handled",
      items: [],
      createdAt: 1_000,
      updatedAt: 2_000,
      context: {
        workspacePath: "/example/aster",
        headCommit: HEAD_A,
        pullRequest: {
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 42,
          url: `https://github.com/${REPO}/pull/42`,
        },
      },
    };
    mocks.iterateThreadReviews.mockReturnValue([settledReview]);
    mocks.readDecisionProvidersReadiness.mockResolvedValue({ providers: [] });
    mocks.ghMergePullRequest.mockResolvedValue({ queued: false, summary: "Merged #42" });

    let otherThreadRunning = true;
    let liveReviewRunning = false;
    const modelAsk = vi.fn(async () => ({
      coverage: "covered",
      dominant_change: "review_finding_fix",
      narrative_matches_diff: true,
      residual_risk: "low",
    }));
    let readDeltaMode: "in_scope_logic" | "rebase_only" = "in_scope_logic";
    const buildCustomRuntime = () => new FactoryReviewCoverageRuntime({
      operatorRequiresExactHead: () => false,
      readDelta: async () => readDeltaMode === "rebase_only"
        ? { patchEqual: true, files: [], interdiff: [] }
        : {
            files: [{ path: "apps/desktop/src/main/factory/voice.ts", added: 4, deleted: 1 }],
            reviewedFootprint: ["apps/desktop/src/main/factory/voice.ts"],
            interdiff: [],
          },
      resolveDecisionPort: async () => ({ label: "test-model", ask: modelAsk }),
    });
    let customRuntime = buildCustomRuntime();
    const observedRequests: Array<{ projectDir?: string; agentRunning?: boolean }> = [];
    const serviceEvaluator = vi.fn();
    const submitReview = vi.fn(async () => ({}));

    const wired = wireOwnerFactoryTools({
      host: {
        starMap: { sendCommand: vi.fn(), readFocus: () => undefined },
        factory: { sendCommand: vi.fn(), readFocus: () => undefined },
      } as never,
      registry: {
        onEvent: () => () => {},
        setPwrAgentFactoryHandler: () => {},
        reviewsInProgress: () => liveReviewRunning
          ? [{
              parentBackend: "codex",
              parentThreadId: "t-other",
              context: {
                pullRequest: {
                  provider: "github.com",
                  org: "northwind-labs",
                  repo: "Aster",
                  number: 42,
                },
              },
            }]
          : [],
        submitReview,
        submitTurn: vi.fn(),
        startThread: vi.fn(),
      } as never,
      service: {
        // Real service also defines evaluateFactoryReviewCoverage, overridden by options.evaluateReviewCoverage below.
        evaluateFactoryReviewCoverage: serviceEvaluator,
        listFactoryProjects: async () => [{
          key: PROJECT_KEY,
          label: "Aster",
          path: "/example/aster",
          origin: { owner: "northwind-labs", repository: "Aster" },
          repositoryKey: "github.com/northwind-labs/aster",
        }],
        readFactoryProject: async (): Promise<FactoryProjectProjection> => ({
          projectKey: PROJECT_KEY,
          repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "Aster" },
          authority: { source: "local_owner_github", observedAt: clock },
          inventory: "observed",
          pullRequests: [{
            number: 42,
            title: "PR 42",
            url: `https://github.com/${REPO}/pull/42`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD_B, baseOid: BASE_SHA },
            activity: { checks: "passed" },
            localState: {
              threads: [
                { threadRef: "pwragent://thread/t-42?backend=codex", running: false, snoozed: false, settled: false },
                { threadRef: "pwragent://thread/t-other?backend=codex", running: otherThreadRunning, snoozed: false, settled: false },
              ],
              agentRunning: otherThreadRunning || liveReviewRunning,
              snoozed: false,
              settled: false,
              ...(liveReviewRunning ? { managedReview: "running" as const } : {}),
            },
          }],
          truncated: false,
          selected: {
            kind: "observed",
            evidence: {
              pullRequest: {
                number: 42,
                title: "PR 42",
                url: `https://github.com/${REPO}/pull/42`,
                lifecycle: "open",
                draft: false,
                firstParty: true,
                revision: { headOid: HEAD_B, baseOid: BASE_SHA },
              },
              revision: { headOid: HEAD_B, baseOid: BASE_SHA },
              revisionState: "current",
              ci: "passed",
              review: "absent",
              reviewCoverage: "complete",
              candidate: { kind: "none" },
              receipts: [],
              digest: "d-running",
            },
          },
        }),
        getForgeCiClient: () => ({
          requestGithub: async (_slug: unknown, req: { graphql?: boolean }) => req.graphql
            ? {
                data: {
                  repository: {
                    pullRequest: {
                      state: "OPEN",
                      isDraft: false,
                      headRefOid: HEAD_B,
                      baseRefOid: BASE_SHA,
                      baseRef: { target: { oid: BASE_SHA } },
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: null,
                      files: { nodes: [{ path: "apps/desktop/src/main/factory/voice.ts" }] },
                      reviews: { nodes: [] },
                    },
                  },
                },
              }
            : undefined,
        }),
        onPrStatusTransition: () => () => {},
      } as never,
      settings: { isForgeEnabled: () => true } as never,
      federationRuntime: {
        onRemoteBackendEvent: () => () => {},
        remoteBackend: () => ({ startTurn: vi.fn(), startReview: vi.fn() }),
      } as never,
      decisionHandler: { invokeFactoryAssessment: vi.fn(async () => ({})) } as never,
      factoryAutopilot: {
        engine,
        readPolicy: async () => ({ policy }),
      } as never,
      evaluateReviewCoverage: (req) => {
        observedRequests.push({ projectDir: req.projectDir, agentRunning: req.agentRunning });
        return customRuntime.evaluate(req);
      },
      recordTerminalPrLifecycle: vi.fn(),
      ownerSubscriptions: new Set(),
    });

    const armed = await wired.conditionalMerge!.armGate({
      projectKey: PROJECT_KEY,
      repository: REPO,
      repositoryId: "repo-1",
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/t-42?backend=codex",
      threadBackend: "codex",
      threadId: "t-42",
      turnId: "turn-1",
      method: "squash",
      instructions: "Polish",
      requestedSkills: [],
      policy,
    });

    // 1. Gate's turn completes while another linked thread is still running:
    //    projectDir MUST still resolve despite service.evaluateFactoryReviewCoverage existing,
    //    agentRunning MUST be true, and the Decision Model MUST NOT be called!
    await wired.conditionalMerge!.observeTurnEvent({
      backend: "codex",
      threadId: "t-42",
      turnId: "turn-1",
      status: "completed",
    });
    expect(serviceEvaluator).not.toHaveBeenCalled();
    expect(observedRequests.at(-1)).toEqual({ projectDir: "/example/aster", agentRunning: true });
    expect(modelAsk).not.toHaveBeenCalled();
    expect(submitReview).not.toHaveBeenCalled();
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();

    // 2. While a live managed review is running on the PR, even a rebase-only head does NOT auto-merge
    //    and does not submit a duplicate review.
    otherThreadRunning = false;
    liveReviewRunning = true;
    readDeltaMode = "rebase_only";
    customRuntime = buildCustomRuntime();
    await wired.conditionalMerge!.observePrEvent({ prNumber: 42 });
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();
    expect(submitReview).not.toHaveBeenCalled();

    // 3. Once the live review finishes (and no other thread is running), review coverage alone cannot authorize a merge.
    liveReviewRunning = false;
    await wired.conditionalMerge!.observePrEvent({ prNumber: 42 });
    expect(mocks.ghMergePullRequest).not.toHaveBeenCalled();
    expect(engine.readRun(PROJECT_KEY, armed.run.id)?.conditionalMergeGate?.status).toBe("waiting_review_and_ci");
  });

  // Pinned MBT counterexamples (Bug M7) + Scaling regressions (S2, S3):
  // - Live review in progress never poisons triggeredReviews after it finishes uncovered.
  // - Gate's isolated thread is always included when reading linked reviews even if omitted from prRow.localState.threads.
  // - resolveProjectDirForCoverage negative-caches & deduplicates listFactoryProjects() across repeated misses.
  // - readThreadReviewsForPr deduplicates repeated local linkedThreads entries.
  it("preserves conditional merge trigger liveness after live review, reads isolated gate thread reviews, and bounds project/thread lookups", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-wiring-liveness-scaling-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      db.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });
    const settledGateReview: ThreadReview = {
      id: "rev-isolated-gate",
      backend: "codex",
      threadId: "t-isolated",
      sourceKey: "review:rev-isolated-gate",
      title: "Managed review",
      status: "handled",
      items: [],
      createdAt: 2_000,
      updatedAt: 3_000,
      context: {
        workspacePath: "/example/aster",
        headCommit: HEAD_B,
        pullRequest: {
          provider: "github.com",
          org: "northwind-labs",
          repo: "Aster",
          number: 42,
          url: `https://github.com/${REPO}/pull/42`,
        },
      },
    };

    let gateThreadHasSettledReview = false;
    const iteratedThreads: string[] = [];
    mocks.iterateThreadReviews.mockImplementation(((query?: { backend: string; threadId: string }) => {
      if (query) iteratedThreads.push(`${query.backend}:${query.threadId}`);
      if (query?.threadId === "t-isolated" && gateThreadHasSettledReview) return [settledGateReview];
      return [];
    }) as never);
    mocks.readDecisionProvidersReadiness.mockResolvedValue({ providers: [] });
    mocks.ghMergePullRequest.mockResolvedValue({ queued: false, summary: "Merged #42" });

    let liveReviewInProgress = true;
    const submitReview = vi.fn(async () => ({}));
    const listFactoryProjects = vi.fn(async () => []);
    const customRuntime = new FactoryReviewCoverageRuntime({
      operatorRequiresExactHead: () => false,
      readDelta: async () => ({
        files: [{ path: "apps/desktop/src/main/factory/other.ts", added: 5, deleted: 1 }],
        reviewedFootprint: ["apps/desktop/src/main/factory/voice.ts"],
        interdiff: [],
      }),
    });

    const wired = wireOwnerFactoryTools({
      host: {
        starMap: { sendCommand: vi.fn(), readFocus: () => undefined },
        factory: { sendCommand: vi.fn(), readFocus: () => undefined },
      } as never,
      registry: {
        onEvent: () => () => {},
        setPwrAgentFactoryHandler: () => {},
        reviewsInProgress: () => liveReviewInProgress
          ? [{
              parentBackend: "codex",
              parentThreadId: "t-old",
              context: {
                headCommit: HEAD_A,
                pullRequest: {
                  provider: "github.com",
                  org: "northwind-labs",
                  repo: "Aster",
                  number: 42,
                },
              },
            }]
          : [],
        submitReview,
        submitTurn: vi.fn(),
        startThread: vi.fn(),
      } as never,
      service: {
        listFactoryProjects,
        readFactoryProject: async (): Promise<FactoryProjectProjection> => ({
          projectKey: "directory:/unmatched",
          repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "Aster" },
          authority: { source: "local_owner_github", observedAt: clock },
          inventory: "observed",
          pullRequests: [{
            number: 42,
            title: "PR 42",
            url: `https://github.com/${REPO}/pull/42`,
            lifecycle: "open",
            draft: false,
            firstParty: true,
            revision: { headOid: HEAD_B, baseOid: BASE_SHA },
            activity: { checks: "passed" },
            localState: {
              // Deliberately includes duplicate t-old entries and omits t-isolated.
              threads: [
                { threadRef: "pwragent://thread/t-old?backend=codex", running: false, snoozed: false, settled: false },
                { threadRef: "pwragent://thread/t-old?backend=codex", running: false, snoozed: false, settled: false },
              ],
              agentRunning: liveReviewInProgress,
              snoozed: false,
              settled: false,
              ...(liveReviewInProgress ? { managedReview: "running" as const } : {}),
            },
          }],
          truncated: false,
        }),
        getForgeCiClient: () => ({
          requestGithub: async (_slug: unknown, req: { graphql?: boolean }) => req.graphql
            ? {
                data: {
                  repository: {
                    pullRequest: {
                      state: "OPEN",
                      isDraft: false,
                      headRefOid: HEAD_B,
                      baseRefOid: BASE_SHA,
                      baseRef: { target: { oid: BASE_SHA } },
                      mergeable: "MERGEABLE",
                      mergeStateStatus: "CLEAN",
                      reviewDecision: null,
                      files: { nodes: [{ path: "apps/desktop/src/main/factory/voice.ts" }] },
                      reviews: { nodes: [] },
                    },
                  },
                },
              }
            : undefined,
        }),
        onPrStatusTransition: () => () => {},
      } as never,
      settings: { isForgeEnabled: () => true } as never,
      federationRuntime: {
        onRemoteBackendEvent: () => () => {},
        remoteBackend: () => ({ startTurn: vi.fn(), startReview: vi.fn() }),
      } as never,
      decisionHandler: { invokeFactoryAssessment: vi.fn(async () => ({})) } as never,
      factoryAutopilot: { engine, readPolicy: async () => ({ policy }) } as never,
      evaluateReviewCoverage: (req) => customRuntime.evaluate(req),
      recordTerminalPrLifecycle: vi.fn(),
      ownerSubscriptions: new Set(),
    });

    const armed = await wired.conditionalMerge!.armGate({
      projectKey: "directory:/unmatched",
      repository: REPO,
      repositoryId: "repo-1",
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: "PR 42",
      initialHeadOid: HEAD_A,
      threadRef: "pwragent://thread/t-isolated?backend=codex",
      threadBackend: "codex",
      threadId: "t-isolated",
      turnId: "turn-1",
      method: "squash",
      instructions: "Polish",
      requestedSkills: [],
      policy,
    });

    // Step 1: Turn completes while older live review is running -> waits without submitting duplicate review.
    iteratedThreads.length = 0;
    await wired.conditionalMerge!.observeTurnEvent({
      backend: "codex",
      threadId: "t-isolated",
      turnId: "turn-1",
      status: "completed",
    });
    expect(submitReview).not.toHaveBeenCalled();
    // Scaling S3: duplicate t-old entries iterated once, plus t-isolated once.
    expect(iteratedThreads).toEqual(["codex:t-old", "codex:t-isolated"]);

    // Step 2: Older live review ends without covering HEAD_B -> MUST now trigger independent review!
    liveReviewInProgress = false;
    await wired.conditionalMerge!.observePrEvent({ prNumber: 42 });
    expect(submitReview).toHaveBeenCalledTimes(1);

    // Step 3: Repeated evaluation while waiting still does not duplicate review or re-scan listFactoryProjects.
    await wired.conditionalMerge!.observePrEvent({ prNumber: 42 });
    expect(submitReview).toHaveBeenCalledTimes(1);

    // Step 4: Review settles on t-isolated (omitted from prRow.localState.threads) but missing requirements hold.
    gateThreadHasSettledReview = true;
    await wired.conditionalMerge!.observePrEvent({ prNumber: 42 });
    expect(engine.readRun("directory:/unmatched", armed.run.id)?.conditionalMergeGate?.status).toBe("waiting_review_and_ci");
    // Scaling S2: 4 evaluations for unmatched projectKey triggered listFactoryProjects only once.
    expect(listFactoryProjects).toHaveBeenCalledTimes(1);
  });
});

async function replayPrWake(repositories: number, events: number) {
  const { dbPath, tempDir } = createTempStateDb("factory-pr-wake-");
  const db = StateDb.open(dbPath);
  cleanups.push(async () => {
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });
  const store = new SqliteFactoryAutopilotStore(db);
  const policy = defaultFactoryPolicy({ ref: "main", commitOid: BASE_SHA, found: true });
  for (let index = 0; index < repositories; index++) {
    const repository = `owner${index}/Aster`;
    const projectKey = `directory:/repo-${index}`;
    const url = `https://github.com/${repository}/pull/42`;
    const run = createManualPrRun({
      projectKey, repository, repositoryId: repository, url, prNumber: 42, title: repository,
      policy, headOid: HEAD_A, baseOid: BASE_SHA, now: 100 + index,
    });
    run.conditionalMergeGate = {
      projectKey, repository, prNumber: 42, prUrl: url, id: run.id,
      threadBackend: "codex", threadId: run.id, threadRef: "fixture", method: "squash",
      requestedSkills: [], instructions: "", armedAt: 1, updatedAt: 1, status: "waiting_review_and_ci",
    };
    store.saveRunAndObserveEntries(undefined, run, []);
  }
  const reads: string[] = [];
  const lookup = vi.spyOn(store, "listRunsByPrNumber");
  const subscribe = vi.fn((_listener: (event: unknown) => void) => () => {});
  const wired = wireOwnerFactoryTools({
    registry: { onEvent: vi.fn(), setPwrAgentFactoryHandler: vi.fn() } as never,
    service: {
      onPrStatusTransition: subscribe,
      getForgeCiClient: () => ({ requestGithub: async (repo: { owner: string }) => { reads.push(repo.owner); } }),
      readFactoryProject: async () => undefined,
    } as never,
    host: {} as never, settings: { isForgeEnabled: () => true } as never,
    federationRuntime: {} as never, decisionHandler: {} as never,
    factoryAutopilot: { engine: new FactoryAutopilotEngine(store), readPolicy: async () => ({ policy }) } as never,
    recordTerminalPrLifecycle: vi.fn(), ownerSubscriptions: new Set(),
  });
  const observe = vi.spyOn(wired.conditionalMerge!, "observePrEvent");
  const notify = subscribe.mock.calls[0]![0];
  for (let index = 0; index < events; index++) {
    notify({ pr: { provider: "github.com", org: "OWNER0", repo: "aster", number: 42 } });
    await observe.mock.results.at(-1)?.value;
  }
  notify({ pr: { provider: "gitlab.com", org: "owner0", repo: "aster", number: 42 } });
  await observe.mock.results.at(-1)?.value;
  const rows = lookup.mock.results.reduce((sum, result) => sum + (result.type === "return" ? result.value.length : 0), 0);
  return { reads, rows };
}

it("routes PR transitions to the destination repository before limiting or hydrating runs", async () => {
  // The target is older than the 25 most recent unrelated PRs with the same number.
  const result = await replayPrWake(26, 2);
  expect(result).toEqual({ reads: ["owner0", "owner0"], rows: 2 });
});
