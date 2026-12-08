import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mainBoundaryTripwire } from "@pwragent/shared/boundary-tripwire";
import { FACTORY_PROJECTS_BATCH_LIMIT } from "@pwragent/shared/factory-proof";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { GitDirectoryService } from "../app-server/git-directory-service";
import * as git from "../app-server/git-executable";
import {
  collectFactoryProject,
  FactoryForgeCache,
} from "../factory/factory-evidence-collector";
import { readFactoryProjectsBatch } from "../factory/factory-projects-batch";
import { FederationAccountingStream } from "../federation/federation-event-stream";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { clearGitHubRemoteCache } from "../pr-status/git-remote";
import { filterStoredDiscoveredPullRequests } from "../pr-status/pr-detection";
import {
  ForgeHostTokenBuckets,
  PR_STATUS_TOKEN_BUCKET_CAPACITY,
} from "../pr-status/pr-status-token-bucket";
import {
  expectProcessFanoutBudget,
  expectSubquadraticScaling,
} from "./fixtures/process-fanout-budget";

const HEAD_OID = "a".repeat(40);
const BASE_OID = "b".repeat(40);
const ORIGIN_CONFIG = ["local", "remote.origin.url\nhttps://github.com/fixture/project.git", ""].join("\0");

function makeSyntheticRepoPayload(owner: string, repo: string, index: number) {
  const repoId = `R_${index}`;
  return {
    data: {
      repository: {
        id: repoId,
        nameWithOwner: `${owner}/${repo}`,
        createdAt: "2026-01-01T00:00:00Z",
        pullRequests: {
          nodes: [
            {
              number: index + 1,
              createdAt: "2026-12-01T00:00:00Z",
              title: `PR for ${repo}`,
              state: "OPEN",
              isDraft: false,
              headRepository: { id: repoId },
              headRefOid: HEAD_OID,
              baseRefOid: BASE_OID,
              baseRef: { target: { oid: BASE_OID } },
              author: { __typename: "User", login: "operator" },
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              updatedAt: "2026-12-05T00:00:00Z",
              additions: 10,
              deletions: 2,
              changedFiles: 1,
              reviewDecision: "APPROVED",
              body: "",
              files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "src/index.ts", additions: 10, deletions: 2 }] },
              commits: { nodes: [{ commit: { oid: HEAD_OID, statusCheckRollup: { state: "SUCCESS" } } }] },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      },
    },
  };
}

function spyOnBundledDirectoryStatusGit() {
  let spawns = 0;
  let bundledHeadCalls = 0;
  let active = 0;
  let peakConcurrency = 0;

  const spy = vi.spyOn(git, "runGitCommand").mockImplementation(async (cwd, args) => {
    spawns += 1;
    active += 1;
    peakConcurrency = Math.max(peakConcurrency, active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active -= 1;

    const verb = args[0];
    if (verb === "rev-parse" && args.includes("--path-format=absolute") && args.includes("--show-toplevel")) {
      bundledHeadCalls += 1;
      const normalizedCwd = path.resolve(cwd);
      return {
        stdout: `${normalizedCwd}\n${path.join(normalizedCwd, ".git")}\ntrue\ntopic\n`,
        stderr: "",
      };
    }
    if (verb === "rev-parse") {
      if (args.includes("--show-toplevel")) return { stdout: path.resolve(cwd), stderr: "" };
      if (args.includes("--git-common-dir")) return { stdout: path.join(path.resolve(cwd), ".git"), stderr: "" };
      if (args.includes("--git-dir")) return { stdout: path.join(path.resolve(cwd), ".git"), stderr: "" };
      if (args.includes("--is-inside-work-tree")) return { stdout: "true", stderr: "" };
      if (args.includes("--abbrev-ref") && args.includes("@{upstream}")) return { stdout: "origin/main", stderr: "" };
      if (args.includes("--abbrev-ref")) return { stdout: "topic", stderr: "" };
      if (args.includes("--verify")) return { stdout: HEAD_OID, stderr: "" };
      return { stdout: HEAD_OID, stderr: "" };
    }
    if (verb === "symbolic-ref") return { stdout: "refs/remotes/origin/main", stderr: "" };
    if (verb === "for-each-ref") return { stdout: "main\ntopic", stderr: "" };
    if (verb === "log") return { stdout: `${HEAD_OID}\x1faaaaaaa\x1f1765000000\x1fSynthetic commit`, stderr: "" };
    if (verb === "config") return { stdout: "remote.origin.url https://github.com/fixture/project.git", stderr: "" };
    if (verb === "rev-list") return { stdout: "1\t0", stderr: "" };
    if (verb === "status") return { stdout: "", stderr: "" };
    if (verb === "worktree") return { stdout: `worktree ${path.resolve(cwd)}\nHEAD ${HEAD_OID}\nbranch refs/heads/topic\n`, stderr: "" };
    return { stdout: "", stderr: "" };
  });

  return {
    spy,
    readCounts: () => ({ spawns, bundledHeadCalls, peakConcurrency }),
    resetSpawns: () => { spawns = 0; },
  };
}

async function collectEntries<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

describe("quantitative process and fanout budgets (10x / 100x topologies)", () => {
  beforeEach(() => {
    clearGitHubRemoteCache();
    mainBoundaryTripwire.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearGitHubRemoteCache();
    mainBoundaryTripwire.clear();
  });

  it("keeps bundled directory status hydration linear cold, bounded in concurrency, and zero warm across 10x and 100x", async () => {
    const runTopology = async (size: number) => {
      const stub = spyOnBundledDirectoryStatusGit();
      try {
        const cleanEnv = { ...process.env };
        delete cleanEnv.PWRAGENT_GIT_PATH;
        const service = new GitDirectoryService({ gitEnv: cleanEnv });
        const directories = Array.from({ length: size }, (_, index) => ({
          key: `directory:/synthetic-topology-${size}/dir-${index}`,
          path: path.resolve(`/synthetic-topology-${size}/dir-${index}`),
        }));

        // Two concurrent `readDirectoryStatusEntries` waves exercise both
        // `statusConcurrency` bounding and in-flight coalescing on the real
        // bundled-head Git path.
        const [wave1, wave2] = await Promise.all([
          collectEntries(service.readDirectoryStatusEntries(directories)),
          collectEntries(service.readDirectoryStatusEntries(directories)),
        ]);
        expect(wave1).toHaveLength(size);
        expect(wave2).toEqual(wave1);
        expect(wave1.every((entry) => entry.gitStatus?.currentBranch === "topic" && entry.gitStatus.syncState === "ahead")).toBe(true);
        const { spawns: coldGitSpawns, bundledHeadCalls, peakConcurrency } = stub.readCounts();
        expect(bundledHeadCalls).toBe(size);

        // Warm repeat wave must hit statusCache with 0 Git launches.
        stub.resetSpawns();
        const warmWave = await collectEntries(service.readDirectoryStatusEntries(directories));
        expect(warmWave).toEqual(wave1);
        const warmGitSpawns = stub.readCounts().spawns;

        return { bundledHeadCalls, coldGitSpawns, peakConcurrency, warmGitSpawns };
      } finally {
        stub.spy.mockRestore();
      }
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "directory-status-hydration-10x",
      note: "10 tracked directories via readDirectoryStatusEntries + bundled head probe: 2 concurrent cold waves + 1 warm wave",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "directory-status-hydration-100x",
      note: "100 tracked directories via readDirectoryStatusEntries + bundled head probe: 2 concurrent cold waves + 1 warm wave",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "directory-status cold Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.coldGitSpawns,
      largeCount: large.coldGitSpawns,
      maxRatio: 10,
    });
    expectSubquadraticScaling({
      name: "directory-status warm Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmGitSpawns,
      largeCount: large.warmGitSpawns,
      maxRatio: 1,
    });
    expect(large.peakConcurrency).toBeLessThanOrEqual(small.peakConcurrency * 2);
  });

  it("bounds PR metadata discovery Git spawns across valid and broken checkouts at 10x and 100x", async () => {
    const runTopology = async (size: number) => {
      clearGitHubRemoteCache();
      let active = 0;
      let peakConcurrency = 0;
      const directories = Array.from({ length: size }, (_, index) => `synthetic-pr-topo-${size}/${index}`);
      const brokenLinks = new Set(directories.filter((_, index) => index % 3 === 0));

      const runner = vi.spyOn(git, "runGitCommand").mockImplementation(async (cwd, args) => {
        active += 1;
        peakConcurrency = Math.max(peakConcurrency, active);
        await new Promise<void>((resolve) => setImmediate(resolve));
        active -= 1;
        const stdout = args[0] === "symbolic-ref"
          ? "origin/main\n"
          : brokenLinks.has(cwd) ? "" : ORIGIN_CONFIG;
        return { stdout, stderr: "" };
      });

      const prs: PrSummary[] = directories.map((cwd, index) => ({
        provider: "github.com",
        org: "fixture",
        repo: "project",
        number: index + 1,
        state: "merged",
        headRefName: "main",
        url: `https://github.com/fixture/project/pull/${index + 1}`,
        linkedDirectoryPaths: [cwd],
      }));

      // 3 concurrent cold waves over the same N checkouts (including broken links).
      const results = await Promise.all([
        filterStoredDiscoveredPullRequests(prs),
        filterStoredDiscoveredPullRequests(prs),
        filterStoredDiscoveredPullRequests(prs),
      ]);
      expect(results[0]).toHaveLength(brokenLinks.size);
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
      const coldGitSpawns = runner.mock.calls.length;

      // 2 subsequent warm repeat sweeps must launch 0 Git processes (including broken links).
      await filterStoredDiscoveredPullRequests(prs);
      await filterStoredDiscoveredPullRequests(prs);
      const warmGitSpawns = runner.mock.calls.length - coldGitSpawns;

      runner.mockRestore();
      return { coldGitSpawns, peakConcurrency, warmGitSpawns };
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "pr-metadata-discovery-10x",
      note: "10 checkouts (4 broken, 6 valid): 3 concurrent cold sweeps + 2 warm sweeps",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "pr-metadata-discovery-100x",
      note: "100 checkouts (34 broken, 66 valid): 3 concurrent cold sweeps + 2 warm sweeps",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "pr-metadata cold Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.coldGitSpawns,
      largeCount: large.coldGitSpawns,
      maxRatio: 10.5,
    });
    expectSubquadraticScaling({
      name: "pr-metadata warm Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmGitSpawns,
      largeCount: large.warmGitSpawns,
      maxRatio: 1,
    });
    expect(large.peakConcurrency).toBeLessThanOrEqual(8);
  });

  it("keeps Factory fleet GraphQL fanout linear cold, zero warm, and isolated from shared PR polling at 10x and 100x", async () => {
    const runTopology = async (size: number) => {
      const projects = Array.from({ length: size }, (_, index) => ({
        projectKey: `directory:/workspace/Repo${index}`,
        path: `/workspace/Repo${index}`,
        origin: { host: "github.com", owner: "pwrdrvr", repo: `Repo${index}` },
        index,
      }));
      const byKey = new Map(projects.map((p) => [p.projectKey, p]));
      const indexByRepo = new Map(
        projects.map((p) => [`${p.origin.owner}/${p.origin.repo}`.toLowerCase(), p.index]),
      );

      const sharedBuckets = new ForgeHostTokenBuckets();
      const sharedKey = "github:github.com";
      const sharedBefore = sharedBuckets.availableTokens(sharedKey);
      expect(sharedBefore).toBe(PR_STATUS_TOKEN_BUCKET_CAPACITY);

      const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          variables?: { owner?: string; name?: string };
        };
        const owner = body.variables?.owner ?? "pwrdrvr";
        const name = body.variables?.name ?? "Repo0";
        const index = indexByRepo.get(`${owner}/${name}`.toLowerCase()) ?? 0;
        return Response.json(makeSyntheticRepoPayload(owner, name, index));
      });

      const ci = new ForgeCiClient({
        githubToken: async () => "fixture-token",
        gitlab: { readApi: vi.fn() },
        enabled: () => true,
        takeToken: (_source, bucketKey) => sharedBuckets.tryTake(bucketKey ?? sharedKey),
        fetch: fetcher,
      });
      const forgeCache = new FactoryForgeCache();

      const readBatch = async () => {
        const allRows = [];
        for (let offset = 0; offset < projects.length; offset += FACTORY_PROJECTS_BATCH_LIMIT) {
          const slice = projects.slice(offset, offset + FACTORY_PROJECTS_BATCH_LIMIT);
          const batch = await readFactoryProjectsBatch(
            { projects: slice.map((p) => ({ projectKey: p.projectKey, repository: p.origin.repo })) },
            async (item, waitForReviewCoverage, batchRefresh) => {
              const project = byKey.get(item.projectKey)!;
              return collectFactoryProject(
                {
                  projectKey: item.projectKey,
                  repository: item.repository ?? project.origin.repo,
                  waitForReviewCoverage,
                  ...(batchRefresh ? { refresh: true } : {}),
                },
                {
                  forgeCache,
                  resolveProject: async () => ({ path: project.path, origin: project.origin }),
                  cachedStatuses: () => new Map(),
                  readReview: () => undefined,
                  github: (...args) => ci.requestGithubForFactoryBoard(...args),
                },
              );
            },
          );
          allRows.push(...batch);
        }
        return allRows;
      };

      const coldRows = await readBatch();
      expect(coldRows.filter((row) => row.ok)).toHaveLength(size);
      const coldForgeRequests = fetcher.mock.calls.length;

      const warmRows = await readBatch();
      expect(warmRows.filter((row) => row.ok)).toHaveLength(size);
      const warmForgeRequests = fetcher.mock.calls.length - coldForgeRequests;
      const sharedBucketConsumed = sharedBefore - sharedBuckets.availableTokens(sharedKey);

      return { coldForgeRequests, sharedBucketConsumed, warmForgeRequests };
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "factory-fleet-pr-status-10x",
      note: "10 Factory GitHub projects: cold batch read + warm cached batch read",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "factory-fleet-pr-status-100x",
      note: "100 Factory GitHub projects: cold batch read + warm cached batch read (within 256-repo cache)",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "factory-fleet cold GraphQL requests",
      smallN: 10,
      largeN: 100,
      smallCount: small.coldForgeRequests,
      largeCount: large.coldForgeRequests,
      maxRatio: 10,
    });
    expectSubquadraticScaling({
      name: "factory-fleet warm GraphQL requests",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmForgeRequests,
      largeCount: large.warmForgeRequests,
      maxRatio: 1,
    });
  });

  it("keeps Federation accounting delta encoding O(1) per working-set update across 10x/100x fleets", () => {
    const makeSubAgents = (threadIndex: number, completedCount = 0) =>
      Array.from({ length: 12 }, (_, subIndex) => ({
        monitorId: `sub-${threadIndex}-${subIndex}`,
        task: `Verify build shard ${subIndex} for thread ${threadIndex}`,
        status: subIndex < completedCount ? ("success" as const) : ("running" as const),
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000 + (subIndex < completedCount ? 1_000 : 0),
      }));

    const runTopology = (size: number) => {
      mainBoundaryTripwire.clear();
      const encoder = new FederationAccountingStream();
      const decoder = new FederationAccountingStream();
      let sequence = 0;
      let baselineFullFrames = 0;
      let updateDeltaFrames = 0;
      let updateFullFallbacks = 0;
      let updatePatchChanges = 0;

      for (let index = 0; index < size; index += 1) {
        sequence += 1;
        const event: AgentEvent = {
          backend: "codex",
          notification: {
            method: "thread/subAgents/updated",
            params: {
              threadId: `thread-${index}`,
              subAgents: makeSubAgents(index, 0),
            },
          },
        };
        const wire = encoder.encode(event, { epoch: "ep-1", sequence });
        if (wire.accountingPatch === undefined) {
          baselineFullFrames += 1;
        }
        expect(decoder.decode(wire)).toEqual(event);
      }

      // Update an active working-set thread (most recent thread, retained within
      // default maxEntries=32) 5 times sequentially and assert real delta patches.
      const activeIndex = size - 1;
      for (let step = 1; step <= 5; step += 1) {
        sequence += 1;
        const updateEvent: AgentEvent = {
          backend: "codex",
          notification: {
            method: "thread/subAgents/updated",
            params: {
              threadId: `thread-${activeIndex}`,
              subAgents: makeSubAgents(activeIndex, step),
            },
          },
        };
        const updateWire = encoder.encode(updateEvent, { epoch: "ep-1", sequence });
        if (updateWire.accountingPatch) {
          updateDeltaFrames += 1;
          updatePatchChanges += updateWire.accountingPatch.changes.length;
        } else {
          updateFullFallbacks += 1;
        }
        expect(decoder.decode(updateWire)).toEqual(updateEvent);
      }

      return {
        baselineFullFrames,
        boundaryTripwires: mainBoundaryTripwire.snapshot().total,
        updateDeltaFrames,
        updateFullFallbacks,
        updatePatchChanges,
      };
    };

    const small = runTopology(10);
    const large = runTopology(100);

    expectProcessFanoutBudget({
      scenario: "federation-event-fanout-10x",
      note: "10 federated threads (12 subAgents each): baseline encodes + 5 sequential working-set delta updates",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "federation-event-fanout-100x",
      note: "100 federated threads (12 subAgents each): baseline encodes + 5 sequential working-set delta updates",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "federation baseline full frames",
      smallN: 10,
      largeN: 100,
      smallCount: small.baselineFullFrames,
      largeCount: large.baselineFullFrames,
      maxRatio: 10,
    });
    expectSubquadraticScaling({
      name: "federation working-set delta patch changes",
      smallN: 10,
      largeN: 100,
      smallCount: small.updatePatchChanges,
      largeCount: large.updatePatchChanges,
      maxRatio: 1,
    });
    expect(large.updateDeltaFrames).toBe(5);
    expect(large.updateFullFallbacks).toBe(0);
  });
});
