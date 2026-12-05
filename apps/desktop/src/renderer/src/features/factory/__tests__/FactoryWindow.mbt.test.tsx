import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotMode,
  FactoryAutopilotProjectSnapshot,
  FactoryPolicy,
} from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FactoryWindow } from "../FactoryWindow";

const asterKey = "directory:/example/aster";
const borealKey = "directory:/example/boreal";
const asterProject = { key: asterKey, label: "Aster", path: "/example/aster", origin: { owner: "northwind-labs", repository: "Aster" } };
const borealProject = { key: borealKey, label: "Boreal", path: "/example/boreal", origin: { owner: "northwind-labs", repository: "Boreal" } };

function makePolicy(mode: FactoryAutopilotMode): FactoryPolicy {
  return {
    source: { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), path: ".pwragent/factory.toml", found: true },
    autopilot: { mode, dailySpendUsd: 60, maxConcurrentRuns: 3 },
    intake: { label: "factory", redMain: false },
    triage: { specNeededThreshold: 0.6, sensitiveForcesHuman: true },
    verify: { commands: [], uiPaths: [] },
    review: { maxRounds: 3, laterRounds: "new_diff" },
    seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
  };
}

function makeSnapshot(projectKey: string, mode: FactoryAutopilotMode, spendUsd: number, runs: FactoryAutopilotProjectSnapshot["runs"] = []): FactoryAutopilotProjectSnapshot {
  return {
    projectKey,
    policy: makePolicy(mode),
    policyWarnings: [],
    todaySpendUsd: spendUsd,
    dailySpendCapUsd: 60,
    activeRunCount: 0,
    maxConcurrentRuns: 3,
    runs,
    observeSummary: { windowDays: 9, rows: [], mergedCount: 0, revertedCount: 0, spendUsd, capUsd: 60 },
    observeEntries: [],
    observedAt: 1_790_000_000_000,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FactoryWindow Autopilot UX race and refresh invariants", () => {
  it("clears the titlebar mode pill while switching projects and ignores stale project-A autopilot action snapshots", async () => {
    const asterPauseSnapshot = deferred<FactoryAutopilotProjectSnapshot>();
    const borealSnapshot = deferred<FactoryAutopilotProjectSnapshot>();
    let asterSnapshotCalls = 0;

    const readFactoryProject = vi.fn(async (req: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => ({
      projectKey: req.projectKey,
      repository: req.projectKey === asterKey
        ? { host: "github.com", owner: "northwind-labs", name: "Aster", id: "repo-A" }
        : { host: "github.com", owner: "northwind-labs", name: "Boreal", id: "repo-B" },
      authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
      inventory: "observed",
      truncated: false,
      pullRequests: req.projectKey === asterKey
        ? [{
          number: 1, title: "Aster PR", url: "https://github.com/northwind-labs/Aster/pull/1",
          lifecycle: "open", draft: false, firstParty: true,
          revision: { headOid: "1".repeat(40), baseOid: "9".repeat(40) },
        }]
        : [],
    }));

    const asterRun = {
      id: "run-aster-1",
      projectKey: asterKey,
      repository: "northwind-labs/Aster",
      sourceKey: "pr:repo-A:1",
      source: { kind: "manual_pr" as const, repository: "northwind-labs/Aster", repositoryId: "repo-A", prNumber: 1, url: "https://github.com/northwind-labs/Aster/pull/1" },
      title: "Aster PR",
      referenceLabel: "#1",
      policy: makePolicy("enforce"),
      stage: "review" as const,
      status: "waiting" as const,
      prNumber: 1,
      prUrl: "https://github.com/northwind-labs/Aster/pull/1",
      prLifecycle: "open" as const,
      headOid: "1".repeat(40),
      baseOid: "9".repeat(40),
      changedFiles: [],
      spec: { required: false, approved: true },
      review: { round: 0, maxRounds: 3, postedFindingKeys: [], settled: false, openBlockers: 0, roundCapHit: false, stewardPushes: 0 },
      threads: {},
      steps: [],
      spendUsd: 12,
      revision: 1,
      createdAt: 1_790_000_000_000,
      updatedAt: 1_790_000_000_000,
    };

    const factoryAutopilot = vi.fn(async (cmd: FactoryAutopilotCommand): Promise<unknown> => {
      if (cmd.action === "pause") return asterRun;
      if (cmd.action === "sync_inventory") {
        return cmd.projectKey === asterKey
          ? makeSnapshot(asterKey, "enforce", 12, [asterRun])
          : makeSnapshot(borealKey, "observe", 0, []);
      }
      if (cmd.action === "snapshot") {
        if (cmd.projectKey === asterKey) {
          asterSnapshotCalls += 1;
          if (asterSnapshotCalls === 1) return makeSnapshot(asterKey, "enforce", 12, [asterRun]);
          return await asterPauseSnapshot.promise;
        }
        return await borealSnapshot.promise;
      }
      return undefined;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [asterProject, borealProject],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      factoryAutopilot,
    });

    render(<FactoryWindow />);
    // Narrow to Aster via the v3.1 project scope menu.
    const scopeTrigger = await screen.findByTestId("factory-scope");
    await act(async () => { fireEvent.click(scopeTrigger); });
    const asterFilter = await screen.findByTestId("factory-scope-filter");
    await act(async () => { fireEvent.change(asterFilter, { target: { value: "Aster" } }); });
    await act(async () => { fireEvent.keyDown(asterFilter, { key: "Enter" }); });
    await screen.findByText(/Autopilot · Enforce/);

    // Switch to Board to select PR #1 (active run is in background) and trigger Pause.
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: /^Board/ })); });
    const prRow = await screen.findByRole("button", { name: /Aster PR/ });
    await act(async () => { fireEvent.click(prRow); });
    const pauseButton = await screen.findByRole("button", { name: "Pause" });
    await act(async () => { fireEvent.click(pauseButton); });

    // Switch immediately to Boreal while Aster's post-action snapshot is STILL in flight.
    await act(async () => { fireEvent.click(screen.getByTestId("factory-scope")); });
    const borealFilter = await screen.findByTestId("factory-scope-filter");
    await act(async () => { fireEvent.change(borealFilter, { target: { value: "Boreal" } }); });
    await act(async () => { fireEvent.keyDown(borealFilter, { key: "Enter" }); });

    // Titlebar MUST NOT keep showing Aster's "Enforce" / "$12.00" while Boreal is loading!
    expect(screen.queryByText(/Autopilot · Enforce/)).toBeNull();
    expect(screen.queryByText(/Today \$12\.00/)).toBeNull();

    // Now resolve Boreal's snapshot ("Observe", $0.00), then resolve Aster's stale snapshot AFTER it.
    await act(async () => {
      borealSnapshot.resolve(makeSnapshot(borealKey, "observe", 0, []));
      await Promise.resolve();
    });
    await screen.findByText(/Autopilot · Observe/);

    await act(async () => {
      asterPauseSnapshot.resolve(makeSnapshot(asterKey, "enforce", 12, [asterRun]));
      await Promise.resolve();
    });

    // Stale Aster snapshot MUST NOT overwrite Boreal's Observe pill!
    expect(screen.getByText(/Autopilot · Observe/)).toBeInTheDocument();
    expect(screen.queryByText(/Autopilot · Enforce/)).toBeNull();
  });

  it("refreshes the Autopilot snapshot on Refresh and retries sync_inventory after a transient failure", async () => {
    let syncAttempts = 0;
    let snapshotCalls = 0;

    const readFactoryProject = vi.fn(async (req: FactoryProjectReadRequest): Promise<FactoryProjectProjection> => ({
      projectKey: req.projectKey,
      repository: { host: "github.com", owner: "northwind-labs", name: "Aster", id: "repo-A" },
      authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
      inventory: "observed",
      truncated: false,
      pullRequests: [{
        number: 5, title: "Cache fix", url: "https://github.com/northwind-labs/Aster/pull/5",
        lifecycle: "open", draft: false, firstParty: true,
        revision: { headOid: "1".repeat(40), baseOid: "9".repeat(40) },
      }],
    }));

    const factoryAutopilot = vi.fn(async (cmd: FactoryAutopilotCommand): Promise<unknown> => {
      if (cmd.action === "sync_inventory") {
        syncAttempts += 1;
        if (syncAttempts === 1) throw new Error("Temporary lease handoff");
        return makeSnapshot(asterKey, "observe", 3, []);
      }
      if (cmd.action === "snapshot") {
        snapshotCalls += 1;
        return makeSnapshot(asterKey, "observe", snapshotCalls >= 2 ? 4 : 0, []);
      }
      return undefined;
    });

    vi.stubGlobal("pwragent", {
      listFactoryProjects: async () => [asterProject],
      openFactoryThread: vi.fn(async () => {}),
      readFactoryProject,
      factoryAutopilot,
    });

    render(<FactoryWindow />);
    await waitFor(() => expect(syncAttempts).toBe(1));

    // Clicking Refresh must re-read Autopilot snapshot AND retry sync_inventory since the first failed.
    const refresh = await screen.findByRole("button", { name: "Refresh pull requests" });
    await act(async () => { fireEvent.click(refresh); });

    await waitFor(() => expect(snapshotCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(syncAttempts).toBeGreaterThanOrEqual(2));
  });
});
