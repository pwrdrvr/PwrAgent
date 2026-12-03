import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { createFactoryConditionalMergeCoordinator } from "../factory/factory-conditional-merge-coordinator";
import {
  forwardBackendNotificationToConditionalMerge,
  parseGithubCompareForStaleness,
  wireOwnerFactoryTools,
} from "../factory/factory-owner-tools-wiring";
import { StateDb } from "../state/state-db";
import { createTempStateDb } from "./sqlite-test-utils";

const mocks = vi.hoisted(() => ({
  ghMergePullRequest: vi.fn(),
  readDecisionProvidersReadiness: vi.fn(),
  addTodo: vi.fn(),
  listTodos: vi.fn(() => []),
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
    iterate: () => [],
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
        changedFiles: ["apps/desktop/src/main/factory/voice.ts"],
        assessmentImpact: "limited",
        riskBand: "low",
        filledHumanSeats: 0,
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

  it("wires federated events, run.review verdicts, off-page PR checks, cached decision assessment with gate backend, expectedHeadSha, and queued merge-queue handling", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-wiring-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      db.close();
      await rm(tempDir, { recursive: true, force: true });
    });

    let clock = 1_790_000_000_000;
    const policy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const engine = new FactoryAutopilotEngine(new SqliteFactoryAutopilotStore(db), { now: () => ++clock });

    const localListeners: Array<(event: AgentEvent) => void> = [];
    const remoteListeners: Array<(event: AgentEvent) => void> = [];
    const prListeners: Array<(event: { pr: { number?: number } }) => void> = [];
    const remoteStartReview = vi.fn(async () => ({}));
    const invokeFactoryAssessment = vi.fn(async () => ({
      answers: {
        impact: "limited",
        regression_risk: "low",
        evidence_coverage: "strong",
        verification_confidence: "high",
      },
    }));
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
      // PR #42 intentionally omitted from first inventory page to test off-page selection fallback!
      pullRequests: [],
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
                ci: selectedCi,
                review: "absent",
                reviewCoverage: "complete",
                candidate: { kind: "none" },
                receipts: [],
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
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: null,
                files: { nodes: [{ path: "apps/desktop/src/main/factory/voice.ts" }] },
                reviews: { nodes: [] },
              },
            },
          },
        };
      }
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
    engine.applyEvent(PROJECT_KEY, armed.run.id, {
      kind: "review_completed",
      reviewId: "rev-autopilot-1",
      headOid: HEAD_B,
      findings: [],
      at: ++clock,
    });
    selectedCi = "passed";

    await wired.conditionalMerge!.observeReviewSettled({ projectKey: PROJECT_KEY, prNumber: 42 });

    // Decision model called ONCE with gate's real backend ("claude", not hardcoded "codex")!
    expect(invokeFactoryAssessment).toHaveBeenCalledTimes(1);
    expect(invokeFactoryAssessment).toHaveBeenCalledWith(
      { backend: "claude", threadId: "remote-t42" },
      expect.anything(),
      expect.objectContaining({ headSha: HEAD_B, baseSha: BASE_SHA }),
      expect.anything(),
    );

    // GithubPrFetcher received expectedHeadSha === HEAD_B!
    expect(mocks.ghMergePullRequest).toHaveBeenCalledWith(expect.objectContaining({
      pullRequest: `https://github.com/${REPO}/pull/42`,
      expectedHeadSha: HEAD_B,
    }));

    // Because GitHub returned `{ queued: true }`, terminal merged lifecycle MUST NOT be recorded,
    // and gate status is "queued" (not "merged")!
    expect(recordTerminalPrLifecycle).not.toHaveBeenCalled();
    const finalRun = engine.readRun(PROJECT_KEY, armed.run.id);
    expect(finalRun?.conditionalMergeGate?.status).toBe("queued");
    expect(finalRun?.prLifecycle).not.toBe("merged");
  });
});
