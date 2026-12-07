import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Profiler, useEffect } from "react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotProjectSnapshot,
  FactoryPolicy,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption, FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { FactoryProjectsBatchRequest, FactoryProjectsBatchResult } from "@pwragent/shared/factory-proof";
import { FactoryWindow } from "../FactoryWindow";

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useEffect: vi.fn(react.useEffect) };
});

function makePolicy(): FactoryPolicy {
  return {
    source: { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), path: ".pwragent/FACTORY.md", found: false },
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

function mockEmptyFleet(
  projectCount: number,
  snapshotReply: (key: string) => Promise<void>,
  batchReply: () => Promise<void>,
) {
  const projects: FactoryProjectOption[] = Array.from({ length: projectCount }, (_, index) => ({
    key: `directory:/repos/Repo${index}`,
    label: `Repo${index}`,
    path: `/repos/Repo${index}`,
    tracked: true,
    origin: { owner: "pwrdrvr", repository: `Repo${index}` },
    repositoryKey: `github.com/pwrdrvr/repo${index}`,
  }));
  const callsByProject = new Map<string, string[]>();
  const readFactoryProjectsBatch = vi.fn(async (req: FactoryProjectsBatchRequest): Promise<FactoryProjectsBatchResult> => {
    await batchReply();
    return req.projects.map((item) => ({
      projectKey: item.projectKey,
      ok: true,
      projection: makeProjection(item.projectKey, item.repository ?? pathBasename(item.projectKey)),
    }));
  });
  vi.stubGlobal("pwragent", {
    listFactoryProjects: async () => projects,
    openFactoryThread: vi.fn(),
    readFactoryProject: vi.fn(async () => { throw new Error("expected batch read"); }),
    readFactoryProjectsBatch,
    factoryAutopilot: async (cmd: FactoryAutopilotCommand) => {
      if (cmd.action !== "snapshot" && cmd.action !== "sync_inventory") return undefined;
      const actions = callsByProject.get(cmd.projectKey) ?? [];
      actions.push(cmd.action);
      callsByProject.set(cmd.projectKey, actions);
      if (cmd.action === "snapshot") await snapshotReply(cmd.projectKey);
      return makeSnapshot(cmd.projectKey, `pwrdrvr/${pathBasename(cmd.projectKey)}`);
    },
  });
  function expectOneCallPerProject() {
    expect(readFactoryProjectsBatch).toHaveBeenCalledTimes(1);
    expect(callsByProject.size).toBe(projectCount);
    for (const project of projects) {
      expect(callsByProject.get(project.key), project.key).toHaveLength(1);
    }
  }
  return { callsByProject, expectOneCallPerProject };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FactoryWindow Autopilot cold-open fanout scaling", () => {
  it.each([8, 16, 32])("issues exactly 1 Autopilot IPC per empty repository at N=%i even when fleet batch settles mid-snapshot sweep", async (projectCount) => {
    const snapshots = Promise.withResolvers<void>();
    const { expectOneCallPerProject } = mockEmptyFleet(projectCount, () => snapshots.promise, async () => {});
    await act(async () => { render(<FactoryWindow />); });
    await act(async () => { snapshots.resolve(); });
    expectOneCallPerProject();
  });

  it("reuses a snapshot that settles between the fleet commit and its inventory effect", async () => {
    // Registration order is the fleet batch, the first two workers, then Repo2.
    const replies = fc.schedulerFor([1, 2, 3, 4]);
    const nextSnapshotStarted = Promise.withResolvers<void>();
    const { callsByProject, expectOneCallPerProject } = mockEmptyFleet(4, (key) => {
      if (pathBasename(key) === "Repo2") nextSnapshotStarted.resolve();
      return replies.schedule(Promise.resolve(), key);
    }, () => replies.schedule(Promise.resolve(), "fleet batch"));
    const onRender = vi.fn();
    await act(async () => {
      render(<Profiler id="factory" onRender={onRender}><FactoryWindow /></Profiler>);
    });

    // Commit the fleet batch, keeping its passive effects under the test's control.
    const { useEffect: useOriginalEffect } = await vi.importActual<typeof import("react")>("react");
    const pendingEffects: Array<() => void> = [];
    await vi.mocked(useEffect).withImplementation(function useDeferredEffect(setup, deps) {
      useOriginalEffect(() => {
        let cleanupEffect: ReturnType<typeof setup>;
        pendingEffects.push(() => { cleanupEffect = setup(); });
        return () => { cleanupEffect?.(); };
      }, deps);
    }, async () => {
      await act(async () => { await replies.waitNext(1); });
    });
    expect(pendingEffects.length).toBeGreaterThan(0);
    onRender.mockClear();

    await act(async () => {
      await replies.waitNext(1);
      // Repo2 can start only after the worker has stored Repo0's completed reply.
      // Run the inventory decision inside this act, before the snapshot render.
      await nextSnapshotStarted.promise;
      expect(onRender).not.toHaveBeenCalled();
      for (const run of pendingEffects) run();
      await replies.waitIdle();
    });
    // The inventory effect claimed the still-queued fourth repo.
    expect(callsByProject.get("directory:/repos/Repo3")).toEqual(["sync_inventory"]);
    expectOneCallPerProject();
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
