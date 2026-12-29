import { describe, expect, it, vi } from "vitest";
import { evaluateImmediateFactoryMergeGate } from "@pwragent/owner-core/factory-conditional-merge";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { isOperatorFocusFactory } from "@pwragent/shared/contracts/factory-tools";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const BASE_SHA = "1".repeat(40);
const REPO_SLUG = "northwind-labs/aster";
const PROJECT_KEY = "directory:/example/aster";

const project: FactoryProjectOption = {
  key: PROJECT_KEY,
  path: "/example/aster",
  label: "Aster",
  repositoryKey: `github.com/${REPO_SLUG}`,
  origin: { owner: "northwind-labs", repository: "aster" },
};

describe("Director Voice Morning Decision Queue integration", () => {
  it("read_factory_state returns structured Morning Decision Queue buckets (readyToLand vs needsYou with risk tags)", async () => {
    const projection: FactoryProjectProjection = {
      projectKey: PROJECT_KEY,
      authority: { source: "local_owner_github", observedAt: 1_800_000_000_000 },
      inventory: "observed",
      repository: { host: "github.com", id: "R_aster", owner: "northwind-labs", name: "aster" },
      truncated: false,
      pullRequests: [
        {
          number: 518,
          title: "Add health probe timeout",
          url: `https://github.com/${REPO_SLUG}/pull/518`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/health.ts"] },
          localState: {
            mergeable: "mergeable",
            agentRunning: false,
            snoozed: false,
            settled: false,
            openReviewFindings: 0,
            reviewCoverage: {
              verdict: "covered",
              mode: "exact_head",
              currentHead: HEAD_A,
              reviewedHead: HEAD_A,
              reasonCode: "exact_head",
              reason: "Reviewed at head",
              judgedBy: "exact",
            },
            threads: [],
          },
        },
        {
          number: 519,
          title: "ALTER TABLE migrations for audit log",
          url: `https://github.com/${REPO_SLUG}/pull/519`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_B, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["migrations/042_audit.sql"] },
          localState: {
            mergeable: "mergeable",
            agentRunning: false,
            snoozed: false,
            settled: false,
            openReviewFindings: 0,
            reviewCoverage: {
              verdict: "covered",
              mode: "exact_head",
              currentHead: HEAD_B,
              reviewedHead: HEAD_B,
              reasonCode: "exact_head",
              reason: "Reviewed at head",
              judgedBy: "exact",
            },
            threads: [],
          },
        },
        {
          number: 521,
          title: "Fix retry jitter",
          url: `https://github.com/${REPO_SLUG}/pull/521`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "failed", review: "review_required" },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, threads: [] },
        },
        {
          number: 524,
          title: "Draft: compact tool output",
          url: `https://github.com/${REPO_SLUG}/pull/524`,
          lifecycle: "open",
          draft: true,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "review_required" },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, threads: [] },
        },
      ],
    };

    const focus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT_KEY,
        repository: REPO_SLUG,
        mode: "queue",
        focusedPr: { number: 518, headSha: HEAD_A, title: "Add health probe timeout" },
        queuePrNumbers: [518, 519, 521, 524],
        queueSummary: {
          readyCount: 1,
          cantUndoCount: 1,
          blockedCount: 1,
          needsReviewCount: 1,
          backgroundCount: 0,
          readyPrNumbers: [518],
          needsYouPrNumbers: [519, 521, 524],
        },
      },
    };
    expect(isOperatorFocusFactory(focus.factory)).toBe(true);

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [project],
      readProject: async () => projection,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readFocus: () => ({ focus, receivedAt: 1_800_000_000_000 }),
      sendUiCommand: vi.fn(),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(),
      dispatchFollowUp: vi.fn(),
      mergePullRequest: vi.fn(),
    });

    const response = await handler({
      operation: "read_factory_state",
      context: { now: 1_800_000_000_000 },
      args: { projectKey: PROJECT_KEY },
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const queue = response.data.queue as {
      readyToLand: Array<{ number: number; tag: string }>;
      needsYou: Array<{ number: number; tag: string }>;
      summary: Record<string, number>;
    };
    expect(queue.readyToLand.map((item) => item.number)).toEqual([518]);
    expect(queue.needsYou.map((item) => [item.number, item.tag])).toEqual([
      [519, "cant_undo"],
      [521, "blocked"],
    ]);
    expect(queue.summary).toEqual({
      readyCount: 1,
      cantUndoCount: 1,
      blockedCount: 1,
      needsReviewCount: 0,
      draftReadyCount: 0,
      backgroundCount: 1,
      heldCount: 0,
    });
  });

  it("evaluateImmediateFactoryMergeGate accepts Factory v3 Queue focus while enforcing head/CI/review gates", () => {
    const queueFocus: OperatorFocusSnapshot = {
      view: "factory",
      factory: {
        projectKey: PROJECT_KEY,
        repository: REPO_SLUG,
        mode: "queue",
        focusedPr: { number: 518, headSha: HEAD_A, baseSha: BASE_SHA, title: "Add health probe timeout" },
      },
    };
    const allowed = evaluateImmediateFactoryMergeGate({
      args: {
        repository: REPO_SLUG,
        prNumber: 518,
        expectedHeadSha: HEAD_A,
        confirmedPrNumber: 518,
      },
      focus: queueFocus,
      livePr: {
        repository: REPO_SLUG,
        prNumber: 518,
        lifecycle: "open",
        draft: false,
        headSha: HEAD_A,
        checksHeadOid: HEAD_A,
        checksState: "passed",
        mergeableState: "clean",
        independentReviewCoversHead: true,
        openReviewBlockers: 0,
      },
      guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
    });
    expect(allowed.allowed).toBe(true);

    // Stale head is still refused even in Queue mode.
    const refusedStale = evaluateImmediateFactoryMergeGate({
      args: {
        repository: REPO_SLUG,
        prNumber: 518,
        expectedHeadSha: HEAD_B,
        confirmedPrNumber: 518,
      },
      focus: queueFocus,
      livePr: {
        repository: REPO_SLUG,
        prNumber: 518,
        lifecycle: "open",
        draft: false,
        headSha: HEAD_A,
        checksHeadOid: HEAD_A,
        checksState: "passed",
        mergeableState: "clean",
        independentReviewCoversHead: true,
        openReviewBlockers: 0,
      },
      guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
    });
    expect(refusedStale.allowed).toBe(false);
    if (!refusedStale.allowed) expect(refusedStale.code).toBe("stale_head");
  });

  it("read_factory_state fails closed for unobserved/truncated files, alwaysHuman paths, migration rollbackKind, open_findings, and routes external/merge-queued PRs to background", async () => {
    const baseCovered = (headOid: string) => ({
      verdict: "covered" as const,
      mode: "exact_head" as const,
      currentHead: headOid,
      reviewedHead: headOid,
      reasonCode: "exact_head" as const,
      reason: "Reviewed at head",
      judgedBy: "exact" as const,
    });
    const projection: FactoryProjectProjection = {
      projectKey: PROJECT_KEY,
      authority: { source: "local_owner_github", observedAt: 1_800_000_000_000 },
      inventory: "observed",
      repository: { host: "github.com", id: "R_aster", owner: "northwind-labs", name: "aster" },
      truncated: false,
      pullRequests: [
        // 601: unobserved changedFiles -> must NOT enter readyToLand
        {
          number: 601,
          title: "Minor utility helper",
          url: `https://github.com/${REPO_SLUG}/pull/601`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved" },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
        // 602: truncated changedFiles (>100 files) -> cant_undo
        {
          number: 602,
          title: "Large refactor",
          url: `https://github.com/${REPO_SLUG}/pull/602`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/a.ts"], changedFilesTruncated: true },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
        // 603: touches policy alwaysHuman path -> needs_review (held from Ready to land; a Git revert still repairs it)
        {
          number: 603,
          title: "Update auth middleware",
          url: `https://github.com/${REPO_SLUG}/pull/603`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["security/auth-policy.ts"] },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
        // 604: activity.rollbackKind flags careful_migration despite benign title/path -> cant_undo
        {
          number: 604,
          title: "Adjust index definition",
          url: `https://github.com/${REPO_SLUG}/pull/604`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/store.ts"], rollbackKind: "careful_migration" },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
        // 605: managedReview open_findings with undefined count -> blocked
        {
          number: 605,
          title: "Refactor parser",
          url: `https://github.com/${REPO_SLUG}/pull/605`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/parser.ts"] },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, managedReview: "open_findings", reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
        // 606: external contributor PR -> background
        {
          number: 606,
          title: "Community typo fix",
          url: `https://github.com/${REPO_SLUG}/pull/606`,
          lifecycle: "open",
          draft: false,
          firstParty: false,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["README.md"] },
          localState: { mergeable: "mergeable", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
        // 607: already queued in GitHub merge queue -> background
        {
          number: 607,
          title: "Queued telemetry fix",
          url: `https://github.com/${REPO_SLUG}/pull/607`,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: HEAD_A, baseOid: BASE_SHA },
          activity: { checks: "passed", review: "approved", changedFiles: ["src/telemetry.ts"] },
          localState: { mergeable: "mergeable", mergeQueueState: "queued", agentRunning: false, snoozed: false, settled: false, openReviewFindings: 0, reviewCoverage: baseCovered(HEAD_A), threads: [] },
        },
      ],
    };

    const basePolicy = defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true });
    const policy = {
      ...basePolicy,
      seats: {
        ...basePolicy.seats,
        alwaysHuman: [...basePolicy.seats.alwaysHuman, "security/**"],
      },
    };

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [project],
      readProject: async () => projection,
      readPolicy: async () => policy,
      readFocus: () => undefined,
      sendUiCommand: vi.fn(),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(),
      dispatchFollowUp: vi.fn(),
      mergePullRequest: vi.fn(),
    });

    const response = await handler({
      operation: "read_factory_state",
      context: { now: 1_800_000_000_000 },
      args: { projectKey: PROJECT_KEY },
    });

    expect(response.ok).toBe(true);
    if (!response.ok) return;
    const queue = response.data.queue as {
      readyToLand: Array<{ number: number; tag: string }>;
      needsYou: Array<{ number: number; tag: string; reason: string }>;
      backgroundCount: number;
    };
    expect(queue.readyToLand).toEqual([]);
    expect(queue.needsYou.map((item) => [item.number, item.tag])).toEqual([
      [602, "cant_undo"],
      [604, "cant_undo"],
      [605, "blocked"],
      [601, "needs_review"],
      [603, "needs_review"],
    ]);
    expect(queue.needsYou.find((item) => item.number === 603)?.reason).toBe("touches policy");
    expect(queue.backgroundCount).toBe(2);
  });

  it.each([20, 50])("keeps the tool limit %i within the owner's page budget and includes local decisions", async (limit) => {
    const readProject = vi.fn(async (request: { limit?: number }) => {
      if ((request.limit ?? 0) > 25) throw new Error("Bad input");
      return {
        projectKey: PROJECT_KEY, authority: { source: "local_owner_github" as const, observedAt: 1 },
        inventory: "observed" as const, repository: { host: "github.com" as const, id: "R_aster", owner: "northwind-labs", name: "aster" },
        truncated: true, pullRequests: [],
      };
    });
    let localOnly = false;
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [localOnly ? { ...project, origin: undefined } : project], readProject,
      readLocalItems: vi.fn().mockResolvedValue([{
        projectKey: PROJECT_KEY, key: "thread:codex:new", title: "New work", threadRef: "pwragent://thread/codex/new",
        disposition: { lane: "needs_you", reasonRank: 2, pillKind: "blocked", reasonLine: "Commit changes" },
      }]),
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readFocus: () => undefined, sendUiCommand: vi.fn(), readGuards: vi.fn(), resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(), dispatchFollowUp: vi.fn(), mergePullRequest: vi.fn(),
    });
    const response = await handler({ operation: "read_factory_state", args: { projectKey: PROJECT_KEY, limit }, context: { now: 1 } });
    expect(readProject).toHaveBeenCalledWith(expect.objectContaining({ limit: Math.min(25, limit) }));
    expect(response).toMatchObject({ ok: true, data: {
      truncated: true, lanes: { "Needs you": [{ title: "New work" }] },
      queue: { needsYou: [{ title: "New work", tag: "blocked" }], summary: { blockedCount: 1 } },
    } });
    localOnly = true;
    const local = await handler({ operation: "read_factory_state", args: { projectKey: PROJECT_KEY, limit }, context: { now: 1 } });
    expect(local).toMatchObject({ ok: true, data: { localItemCount: 1, pullRequestCount: 0, truncated: false } });
    expect(readProject).toHaveBeenCalledTimes(1);
  });

  it("adds the project's machines only on request, and keeps the board when they cannot be read", async () => {
    const readFleet = vi.fn(async () => ({
      readAt: 1_800_000_000_000,
      hosts: [{
        instanceId: "pwr_worker", label: "Worker", isLocal: false, isContainedOutpost: false,
        reach: "disconnected" as const, reachDetail: "The machine is not connected.",
      }],
      projects: [],
    }));
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [project],
      readProject: async () => ({
        projectKey: PROJECT_KEY,
        authority: { source: "local_owner_github", observedAt: 1_800_000_000_000 },
        inventory: "observed",
        repository: { host: "github.com", id: "R_aster", owner: "northwind-labs", name: "aster" },
        truncated: false,
        pullRequests: [],
      }),
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: BASE_SHA, found: true }),
      readFleet,
      readFocus: () => undefined,
      sendUiCommand: vi.fn(),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(),
      dispatchFollowUp: vi.fn(),
      mergePullRequest: vi.fn(),
    });
    const read = async (includeFleet?: boolean) => {
      const response = await handler({
        operation: "read_factory_state",
        context: { now: 1_800_000_000_000 },
        args: { projectKey: PROJECT_KEY, ...(includeFleet === undefined ? {} : { includeFleet }) },
      });
      if (!response.ok) throw new Error("The read failed.");
      return response.data;
    };

    expect(await read()).not.toHaveProperty("fleet");
    expect(readFleet).not.toHaveBeenCalled();
    expect(await read(true)).toMatchObject({
      fleet: { machines: [{ instanceId: "pwr_worker", reach: "disconnected", reachDetail: "The machine is not connected." }] },
    });
    expect(readFleet).toHaveBeenCalledWith(project.repositoryKey);
    readFleet.mockRejectedValueOnce(new Error("offline"));
    const failed = await read(true);
    expect(failed).toHaveProperty("lanes");
    expect(failed.fleet).toEqual({ error: "The machines of this project could not be read." });
  });
});
