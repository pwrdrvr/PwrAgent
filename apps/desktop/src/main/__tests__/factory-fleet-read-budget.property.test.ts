import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  collectFactoryProject,
  FACTORY_REPOSITORY_CACHE_LIMIT,
  FactoryForgeCache,
} from "../factory/factory-evidence-collector";
import { readFactoryProjectsBatch } from "../factory/factory-projects-batch";
import {
  FACTORY_BOARD_TOKEN_BUCKET_CAPACITY,
  FACTORY_BOARD_TOKEN_BUCKET_REFILL_PER_MINUTE,
  ForgeCiClient,
} from "../pr-status/forge-ci-client";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { ForgeHostTokenBuckets, PR_STATUS_TOKEN_BUCKET_CAPACITY } from "../pr-status/pr-status-token-bucket";
import { createScopedSshResolver, resolveGitHubFetchUrl } from "../pr-status/git-remote";

const HEAD_OID = "a".repeat(40);
const BASE_OID = "b".repeat(40);
const REPO: ForgeRepository = { provider: "github", host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };

function makeRepoPayload(owner: string, repo: string, index: number) {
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

function makeFleetFixture(count: number, initialSharedTokens: number) {
  const projects = Array.from({ length: count }, (_, index) => {
    const repo = index === count - 1 ? "PwrAgent" : `Repo${index}`;
    const label = index === count - 1 ? "PwrAgnt" : repo;
    return {
      projectKey: `directory:/workspace/${label}`,
      path: `/workspace/${label}`,
      origin: { host: "github.com", owner: "pwrdrvr", repo },
      index,
    };
  });
  const byKey = new Map(projects.map((p) => [p.projectKey, p]));
  const indexByRepo = new Map(projects.map((p) => [`${p.origin.owner}/${p.origin.repo}`.toLowerCase(), p.index]));

  const sharedBuckets = new ForgeHostTokenBuckets();
  const sharedKey = "github:github.com";
  const spend = PR_STATUS_TOKEN_BUCKET_CAPACITY - initialSharedTokens;
  for (let i = 0; i < spend; i++) {
    sharedBuckets.tryTake(sharedKey);
  }
  const sharedBefore = sharedBuckets.availableTokens(sharedKey);

  const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { owner?: string; name?: string } };
    const owner = body.variables?.owner ?? "pwrdrvr";
    const name = body.variables?.name ?? "Unknown";
    const index = indexByRepo.get(`${owner}/${name}`.toLowerCase()) ?? 0;
    return Response.json(makeRepoPayload(owner, name, index));
  });

  const ci = new ForgeCiClient({
    githubToken: async () => "fixture-token",
    gitlab: { readApi: vi.fn() },
    enabled: () => true,
    takeToken: (_source, bucketKey) => sharedBuckets.tryTake(bucketKey ?? sharedKey),
    fetch: fetcher,
  });

  const forgeCache = new FactoryForgeCache();

  const readBatch = (refresh = false) =>
    readFactoryProjectsBatch(
      {
        projects: projects.map((p) => ({ projectKey: p.projectKey, repository: p.origin.repo })),
        ...(refresh ? { refresh: true } : {}),
      },
      async (item, waitForReviewCoverage, batchRefresh) => {
        const project = byKey.get(item.projectKey);
        if (!project) throw new Error("Registered project origin unavailable.");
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
            readReview: () => undefined, prImportPolicy: () => "all" as const,
            github: (...args) => ci.requestGithubForFactoryBoard(...args),
          },
        );
      },
    );

  return {
    projects,
    ci,
    fetcher,
    sharedBuckets,
    sharedKey,
    sharedBefore,
    readBatch,
  };
}

/*
 * Rule:
 *   Opening or refreshing a Factory fleet of up to 64 tracked GitHub projects
 *   must observe every repository (including the last one in the list) without
 *   exhausting the 20-token shared PR polling bucket, and a subsequent
 *   non-refresh read of the same fleet must hit FactoryForgeCache for every
 *   repository with zero extra GitHub requests (no LRU thrashing).
 */
it("observes every tracked GitHub repository in a fleet of up to 64 without starving shared polling or thrashing the LRU cache", async () => {
  expect(FACTORY_REPOSITORY_CACHE_LIMIT).toBeGreaterThanOrEqual(64);
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 21, max: 64 }),
      fc.integer({ min: 0, max: PR_STATUS_TOKEN_BUCKET_CAPACITY }),
      async (fleetSize, sharedTokens) => {
        const fleet = makeFleetFixture(fleetSize, sharedTokens);

        const firstPass = await fleet.readBatch(false);
        expect(firstPass).toHaveLength(fleetSize);
        for (const row of firstPass) {
          expect(row.ok && "projection" in row, row.ok ? "" : `${row.projectKey}: ${row.message}`).toBe(true);
          if (row.ok && "projection" in row) {
            expect(row.projection.inventory).toBe("observed");
            expect(row.projection.pullRequests).toHaveLength(1);
          }
        }
        // Factory board reads must not consume the shared PR polling budget.
        expect(fleet.sharedBuckets.availableTokens(fleet.sharedKey)).toBe(fleet.sharedBefore);
        expect(fleet.fetcher).toHaveBeenCalledTimes(fleetSize);

        // A second non-refresh pass must hit cache for every repository (0 extra GitHub calls).
        const secondPass = await fleet.readBatch(false);
        expect(secondPass).toHaveLength(fleetSize);
        expect(secondPass.every((row) => row.ok)).toBe(true);
        expect(fleet.fetcher).toHaveBeenCalledTimes(fleetSize);
      },
    ),
    { numRuns: 10 },
  );
});

it("loads PwrAgnt at position 49 of 49 tracked GitHub projects and keeps all 49 cached across passes", async () => {
  // Real-world counterexample from default profile: 49 registered GitHub repositories
  // with PwrAgnt (pwrdrvr/PwrAgent) at the end of directory_launchpads.
  const fleet = makeFleetFixture(49, 0);

  const pass1 = await fleet.readBatch(false);
  const pwrAgnt = pass1[48]!;
  expect(pwrAgnt.projectKey).toBe("directory:/workspace/PwrAgnt");
  expect(pwrAgnt.ok && "projection" in pwrAgnt, pwrAgnt.ok ? "" : pwrAgnt.message).toBe(true);
  if (pwrAgnt.ok && "projection" in pwrAgnt) {
    expect(pwrAgnt.projection.pullRequests).toHaveLength(1);
    expect(pwrAgnt.projection.repository.name).toBe("PwrAgent");
  }
  expect(pass1.every((row) => row.ok)).toBe(true);
  expect(fleet.fetcher).toHaveBeenCalledTimes(49);

  // Subsequent non-refresh open must not evict earlier projects or refetch.
  const pass2 = await fleet.readBatch(false);
  expect(pass2.every((row) => row.ok)).toBe(true);
  expect(fleet.fetcher).toHaveBeenCalledTimes(49);

  // Explicit refresh of all 49 projects must also succeed in one pass.
  const refreshed = await fleet.readBatch(true);
  expect(refreshed.every((row) => row.ok)).toBe(true);
  expect(fleet.fetcher).toHaveBeenCalledTimes(98);
});

it("bounds the Factory board reserve, falls back to the shared budget, and refills at the configured rate", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 4 }),
      fc.integer({ min: 1, max: 4 }),
      async (sharedTokens, refillTokens) => {
        let now = 1_000_000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        let remainingShared = sharedTokens;
        const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
        const ci = new ForgeCiClient({
          githubToken: async () => "fixture-token",
          gitlab: { readApi: vi.fn() },
          enabled: () => true,
          takeToken: () => {
            if (remainingShared === 0) return false;
            remainingShared--;
            return true;
          },
          fetch: fetcher,
        });
        const request = { path: "repos/pwrdrvr/PwrAgent/pulls" };
        try {
          for (let read = 0; read < FACTORY_BOARD_TOKEN_BUCKET_CAPACITY; read++) {
            await ci.requestGithubForFactoryBoard(REPO, request);
          }
          expect(remainingShared).toBe(sharedTokens);
          for (let read = 0; read < sharedTokens; read++) {
            await ci.requestGithubForFactoryBoard(REPO, request);
          }
          await expect(ci.requestGithubForFactoryBoard(REPO, request)).rejects.toMatchObject({ code: "rate_limited" });
          expect(fetcher).toHaveBeenCalledTimes(FACTORY_BOARD_TOKEN_BUCKET_CAPACITY + sharedTokens);

          const msPerToken = Math.ceil(60_000 / FACTORY_BOARD_TOKEN_BUCKET_REFILL_PER_MINUTE);
          now += refillTokens * msPerToken;
          for (let read = 0; read < refillTokens; read++) {
            await ci.requestGithubForFactoryBoard(REPO, request);
          }
          await expect(ci.requestGithubForFactoryBoard(REPO, request)).rejects.toMatchObject({ code: "rate_limited" });
        } finally {
          clock.mockRestore();
        }
      },
    ),
    { numRuns: 5 },
  );
});

it.each([16, 32, 64])("coalesces concurrent resolveGitHubFetchUrl SSH host lookups across %i repositories on one host", async (repoCount) => {
  const resolveSsh = vi.fn(async (host: string) => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return host === "github.com" ? "github.com" : undefined;
  });
  const resolved = await Promise.all(
    Array.from({ length: repoCount }, (_, i) => resolveGitHubFetchUrl(`git@github.com:pwrdrvr/Repo${i}.git`, resolveSsh)),
  );
  expect(resolved.every((r) => r?.host === "github.com")).toBe(true);
  // Concurrent resolution of N SSH repos on 1 host must spawn 1 SSH lookup, not N.
  expect(resolveSsh).toHaveBeenCalledTimes(1);
});

it.each([16, 32, 64])("reuses one SSH host lookup across sequential 4-wide fleet waves for %i repos and re-evaluates on a new scan", async (repoCount) => {
  let hostResult = "github.com";
  const resolveSsh = vi.fn(async () => hostResult);
  const scoped = createScopedSshResolver(resolveSsh);
  for (let start = 0; start < repoCount; start += 4) {
    const wave = await Promise.all(
      Array.from({ length: Math.min(4, repoCount - start) }, (_, j) =>
        resolveGitHubFetchUrl(`git@github-alias:pwrdrvr/Repo${start + j}.git`, scoped)),
    );
    expect(wave.every((r) => r?.host === "github.com")).toBe(true);
  }
  expect(resolveSsh).toHaveBeenCalledTimes(1);

  // A new scan creates a fresh scoped resolver so OpenSSH Include/Match changes take effect.
  hostResult = "ghe.example.test";
  const nextScan = createScopedSshResolver(resolveSsh);
  const updated = await resolveGitHubFetchUrl("git@github-alias:pwrdrvr/Repo0.git", nextScan);
  expect(updated?.host).toBe("ghe.example.test");
  expect(resolveSsh).toHaveBeenCalledTimes(2);
});
