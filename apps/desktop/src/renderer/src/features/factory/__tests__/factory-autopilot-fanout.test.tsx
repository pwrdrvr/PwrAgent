import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotProjectSnapshot,
  FactoryPolicy,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryProjectsBatchRequest, FactoryProjectsBatchResult } from "@pwragent/shared/factory-proof";
import { FactoryWindow } from "../FactoryWindow";

function makePolicy(): FactoryPolicy {
  return {
    source: { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), path: ".pwragent/factory.toml", found: false },
    autopilot: { mode: "off", dailySpendUsd: 60, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: false },
    triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" },
    seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
  };
}

function makeSnapshot(
  projectKey: string,
  repository: string,
  runs: FactoryAutopilotProjectSnapshot["runs"] = [],
): FactoryAutopilotProjectSnapshot {
  return {
    projectKey,
    repository,
    policy: makePolicy(),
    policyWarnings: [],
    todaySpendUsd: 0,
    dailySpendCapUsd: 60,
    activeRunCount: runs.length,
    maxConcurrentRuns: 3,
    runs,
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd: 0, capUsd: 60 },
    observeEntries: [],
    observedAt: 1_790_000_000_000,
  };
}

function makeProjection(projectKey: string, repo: string): FactoryProjectProjection {
  return {
    projectKey,
    repository: {
      host: "github.com",
      owner: "pwrdrvr",
      name: repo,
      id: `R_${repo}`,
      repositoryKey: `github.com/pwrdrvr/${repo}`.toLowerCase(),
    },
    authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
    inventory: "observed",
    truncated: false,
    pullRequests: [],
  };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FactoryWindow Autopilot cold-open fanout scaling", () => {
  it.each([8, 16, 32])("issues exactly 1 Autopilot IPC per empty repository at N=%i even when fleet batch settles mid-snapshot sweep", async (projectCount) => {
    const projects: FactoryProjectOption[] = Array.from({ length: projectCount }, (_, index) => ({
      key: `directory:/repos/Repo${index}`,
      label: `Repo${index}`,
      path: `/repos/Repo${index}`,
      tracked: true,
      origin: { owner: "pwrdrvr", repository: `Repo${index}` },
      repositoryKey: `github.com/pwrdrvr/repo${index}`,
    }));

    const callsByProject = new Map<string, string[]>();
    const pendingResolvers: Array<() => void> = [];

    const factoryAutopilot = vi.fn(async (cmd: FactoryAutopilotCommand): Promise<unknown> => {
      if (cmd.action !== "snapshot" && cmd.action !== "sync_inventory") return undefined;
      const list = callsByProject.get(cmd.projectKey) ?? [];
      list.push(cmd.action);
      callsByProject.set(cmd.projectKey, list);
      const repoName = pathBasename(cmd.projectKey);
      // Delay snapshot calls behind a barrier so readFactoryProjectsBatch
      // completes while most snapshots are still queued and 2 are in flight.
      if (cmd.action === "snapshot") {
        await new Promise<void>((resolve) => { pendingResolvers.push(resolve); });
      }
      return makeSnapshot(cmd.projectKey, `pwrdrvr/${repoName}`);
    });

    const readFactoryProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> =>
      req.projects.map((item) => ({
        projectKey: item.projectKey,
        ok: true as const,
        projection: makeProjection(item.projectKey, item.repository ?? pathBasename(item.projectKey)),
      })));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => projects,
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject: vi.fn(async () => { throw new Error("expected batch read"); }),
      readFactoryProjectsBatch,
      factoryAutopilot,
    });

    render(<FactoryWindow />);

    await waitFor(() => expect(readFactoryProjectsBatch).toHaveBeenCalledTimes(1));

    // Drain any queued snapshot promises iteratively until all workers finish.
    for (let wave = 0; wave < projectCount + 4; wave++) {
      await act(async () => {
        const batch = pendingResolvers.splice(0);
        for (const resolve of batch) resolve();
        await Promise.resolve();
      });
    }

    await waitFor(() => {
      expect(callsByProject.size).toBe(projectCount);
    });

    const totalCalls = [...callsByProject.values()].reduce((sum, list) => sum + list.length, 0);
    // Pre-fix: projects whose snapshot hadn't finished yet when readFactoryProjectsBatch returned
    // received BOTH `snapshot` AND `sync_inventory` (2N calls for N empty repos).
    // Fixed: each empty repo receives strictly 1 Autopilot IPC (N total).
    expect(totalCalls).toBe(projectCount);
    for (const [key, actions] of callsByProject) {
      expect(actions, `duplicate autopilot calls for ${key}: ${actions.join(", ")}`).toHaveLength(1);
    }
  });

  it("still calls sync_inventory after awaiting an in-flight snapshot that reports stale runs on an empty repo", async () => {
    const project: FactoryProjectOption = {
      key: "directory:/repos/StaleRepo",
      label: "StaleRepo",
      path: "/repos/StaleRepo",
      tracked: true,
      origin: { owner: "pwrdrvr", repository: "StaleRepo" },
      repositoryKey: "github.com/pwrdrvr/stalerepo",
    };

    const actions: string[] = [];
    let resolveSnapshot: (() => void) | undefined;

    const factoryAutopilot = vi.fn(async (cmd: FactoryAutopilotCommand): Promise<unknown> => {
      if (cmd.action !== "snapshot" && cmd.action !== "sync_inventory") return undefined;
      actions.push(cmd.action);
      if (cmd.action === "snapshot") {
        await new Promise<void>((resolve) => { resolveSnapshot = resolve; });
        return makeSnapshot(cmd.projectKey, "pwrdrvr/StaleRepo", [{
          id: "run-stale-1",
          projectKey: cmd.projectKey,
          repository: "pwrdrvr/StaleRepo",
          sourceKey: "pr:R_StaleRepo:99",
          source: {
            kind: "manual_pr",
            repository: "pwrdrvr/StaleRepo",
            repositoryId: "R_StaleRepo",
            prNumber: 99,
            url: "https://github.com/pwrdrvr/StaleRepo/pull/99",
          },
          title: "Stale PR",
          referenceLabel: "#99",
          policy: makePolicy(),
          stage: "review",
          status: "waiting",
          prNumber: 99,
          prUrl: "https://github.com/pwrdrvr/StaleRepo/pull/99",
          prLifecycle: "open",
          headOid: "b".repeat(40),
          baseOid: "c".repeat(40),
          changedFiles: [],
          spec: { required: false, approved: true },
          review: { round: 1, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
          threads: {},
          steps: [],
          spendUsd: 0,
          revision: 1,
          createdAt: 1_790_000_000_000,
          updatedAt: 1_790_000_000_000,
        }]);
      }
      return makeSnapshot(cmd.projectKey, "pwrdrvr/StaleRepo", []);
    });

    const readFactoryProject = vi.fn(async (req: { projectKey: string }) =>
      makeProjection(req.projectKey, "StaleRepo"));

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [project],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      readFactoryProjectsBatch: vi.fn(async () => { throw new Error("expected single read"); }),
      factoryAutopilot,
    });

    render(<FactoryWindow />);

    await waitFor(() => expect(readFactoryProject).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(resolveSnapshot).toBeDefined());

    await act(async () => {
      resolveSnapshot?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(actions).toEqual(["snapshot", "sync_inventory"]);
    });
  });
});

function pathBasename(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1);
}
