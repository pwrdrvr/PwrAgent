import { afterEach, describe, expect, it, vi } from "vitest";
import { createManualPrRun } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";

const mockState = vi.hoisted(() => ({
  runsByProject: new Map<string, FactoryRun[]>(),
  listRunsCalls: 0,
  tracking: {} as Record<string, boolean>,
}));

vi.mock("../storage/factory-admission-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../storage/factory-admission-storage")>();
  return {
    ...actual,
    createFactoryAutopilotStorage: () => ({
      listRuns: (projectKey: string, limit = 100) => {
        mockState.listRunsCalls += 1;
        return (mockState.runsByProject.get(projectKey) ?? []).slice(0, limit);
      },
    }),
  };
});

vi.mock("../settings/desktop-settings-singleton", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings/desktop-settings-singleton")>();
  return {
    ...actual,
    getExistingDesktopConfigStore: () => ({
      read: (domain: string) => (domain === "factory" ? { tracking: mockState.tracking } : {}),
    }),
  };
});

import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";

const BASE_OID = "b".repeat(40);
const HEAD_OID = "a".repeat(40);

function makePrNode(number: number, repoId: string) {
  return {
    number,
    createdAt: "2026-04-01T00:00:00Z",
    updatedAt: "2026-04-02T00:00:00Z",
    title: `PR #${number}`,
    state: "OPEN",
    isDraft: false,
    headRefName: `feat/pr-${number}`,
    baseRefName: "main",
    headRepository: { id: repoId },
    headRefOid: HEAD_OID,
    baseRefOid: BASE_OID,
    baseRef: { target: { oid: BASE_OID } },
    author: { __typename: "User", login: "other-dev" },
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    reviewDecision: null,
    body: "",
    files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/a.ts", additions: 5, deletions: 1 }] },
    commits: { totalCount: 1, nodes: [{ commit: { oid: HEAD_OID, statusCheckRollup: { state: "SUCCESS" } } }] },
  };
}

describe("Factory PR scope scaling probes", () => {
  afterEach(() => {
    mockState.runsByProject.clear();
    mockState.listRunsCalls = 0;
    mockState.tracking = {};
    resetAppServerServiceForTests();
    vi.restoreAllMocks();
  });

  it("keeps readFactoryFederatedThreads O(1) and listRuns <= P across batch sizes P = 4, 8, 16 (including repo: remote-only projects)", async () => {
    const policy = defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: BASE_OID, found: false });

    for (const projectCount of [4, 8, 16]) {
      mockState.runsByProject.clear();
      mockState.listRunsCalls = 0;
      mockState.tracking = {};

      resetAppServerServiceForTests();
      const service = getDesktopAppServerService();
      const internal = service as unknown as {
        resolveFactoryProject: (key: string) => Promise<{
          path: string;
          origin?: { host: "github.com"; owner: string; repo: string };
          remoteOnly?: boolean;
        } | undefined>;
        readFactoryFederatedThreads: () => Promise<unknown[]>;
        readFactoryCachedPrStatuses: () => Map<string, unknown>;
        getForgeCiClient: () => { requestGithub: (remote: { owner: string; repo: string }, req: { body?: unknown }) => Promise<unknown> };
      };

      let federatedThreadReads = 0;
      vi.spyOn(internal, "readFactoryFederatedThreads").mockImplementation(async () => {
        federatedThreadReads += 1;
        return [];
      });
      vi.spyOn(internal, "readFactoryCachedPrStatuses").mockReturnValue(new Map());

      const projects: Array<{ projectKey: string; repository: string; remoteOnly?: boolean }> = [];
      for (let i = 0; i < projectCount; i++) {
        // Last project is a remote-only repo: sharing the same repository as project 0 so sibling pin sharing is exercised.
        const isRemoteOnly = i === projectCount - 1;
        const repoName = isRemoteOnly ? "repo-0" : `repo-${i}`;
        const projectKey = isRemoteOnly ? `repo:github.com/pwrdrvr/${repoName}` : `directory:/work/${repoName}`;
        projects.push({ projectKey, repository: repoName, remoteOnly: isRemoteOnly });
        mockState.tracking[projectKey] = true;
        if (isRemoteOnly) {
          mockState.runsByProject.set(projectKey, [
            createManualPrRun({
              id: `run-remote-${i}`,
              projectKey,
              repository: `pwrdrvr/${repoName}`,
              repositoryId: `R_${repoName}`,
              prNumber: 777,
              title: "Imported on remote-only project",
              url: `https://github.com/pwrdrvr/${repoName}/pull/777`,
              policy,
              importedAt: 1_000,
              now: 1_000,
            }),
          ]);
        }
      }

      vi.spyOn(internal, "resolveFactoryProject").mockImplementation(async (key: string) => {
        const match = projects.find((entry) => entry.projectKey === key);
        if (!match) return undefined;
        return {
          path: match.remoteOnly ? "" : `/work/${match.repository}`,
          origin: { host: "github.com", owner: "pwrdrvr", repo: match.repository },
          ...(match.remoteOnly ? { remoteOnly: true } : {}),
        };
      });

      vi.spyOn(internal, "getForgeCiClient").mockReturnValue({
        requestGithub: async (remote, req) => {
          const query = String((req.body as { query?: string } | undefined)?.query ?? "");
          const repoId = `R_${remote.repo}`;
          const repoData: Record<string, unknown> = {
            id: repoId,
            nameWithOwner: `${remote.owner}/${remote.repo}`,
            createdAt: "2026-01-01T00:00:00Z",
            pullRequests: {
              nodes: [makePrNode(1, repoId)],
              pageInfo: { hasNextPage: true },
            },
          };
          if (query.includes("pinned777:")) {
            repoData.pinned777 = makePrNode(777, repoId);
          }
          return {
            data: {
              viewer: { login: "huntharo" },
              viewerPullRequests: { nodes: [] },
              repository: repoData,
            },
          };
        },
      });

      const results = await service.readFactoryProjectsBatch({
        projects: projects.map(({ projectKey, repository }) => ({ projectKey, repository })),
        refresh: true,
        waitForReviewCoverage: false,
      });

      expect(results).toHaveLength(projectCount);
      expect(results.every((entry) => entry.ok)).toBe(true);
      // Remote-only project's explicitly imported #777 must survive sibling-checkout sharing on repo-0.
      const remoteOnlyResult = results[projectCount - 1]!;
      expect(remoteOnlyResult.ok && "projection" in remoteOnlyResult && remoteOnlyResult.projection.pullRequests.map((pr) => pr.number)).toContain(777);

      // O(1) federated thread reads across the entire batch (NOT P + 1!).
      expect(federatedThreadReads).toBeLessThanOrEqual(1);
      // At most 1 listRuns query per project in the batch (NOT 2P!).
      expect(mockState.listRunsCalls).toBeLessThanOrEqual(projectCount);
    }
  });

  it("reads federated threads at most once during a single readFactoryProject call", async () => {
    resetAppServerServiceForTests();
    const service = getDesktopAppServerService();
    const internal = service as unknown as {
      resolveFactoryProject: () => Promise<{ path: string; origin: { host: "github.com"; owner: string; repo: string } }>;
      readFactoryFederatedThreads: () => Promise<unknown[]>;
      readFactoryCachedPrStatuses: () => Map<string, unknown>;
      getForgeCiClient: () => { requestGithub: () => Promise<unknown> };
    };
    let federatedThreadReads = 0;
    vi.spyOn(internal, "readFactoryFederatedThreads").mockImplementation(async () => {
      federatedThreadReads += 1;
      return [];
    });
    vi.spyOn(internal, "readFactoryCachedPrStatuses").mockReturnValue(new Map());
    vi.spyOn(internal, "resolveFactoryProject").mockResolvedValue({
      path: "/work/PwrAgnt",
      origin: { host: "github.com", owner: "pwrdrvr", repo: "PwrAgnt" },
    });
    vi.spyOn(internal, "getForgeCiClient").mockReturnValue({
      requestGithub: async () => ({
        data: {
          viewer: { login: "huntharo" },
          viewerPullRequests: { nodes: [] },
          repository: {
            id: "R_single",
            nameWithOwner: "pwrdrvr/PwrAgnt",
            createdAt: "2026-01-01T00:00:00Z",
            pullRequests: {
              nodes: [makePrNode(1, "R_single")],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      }),
    });

    await service.readFactoryProject({
      projectKey: "directory:/work/PwrAgnt",
      repository: "PwrAgnt",
      refresh: true,
      waitForReviewCoverage: false,
    });
    expect(federatedThreadReads).toBe(1);
  });
});
