import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import * as gitExecutable from "../app-server/git-executable";
import * as navigationIndex from "../app-server/navigation-directory-index";
import { createGitDefaultBranchPolicyReader } from "../factory/factory-autopilot-runtime";
import { readFactoryOrigin } from "../factory/factory-branch-evidence";
import { FACTORY_GIT_BUSY_MESSAGE } from "../factory/factory-evidence-collector";
import { GitLaunchCircuitOpenError } from "../git-info/git-launch-circuit-breaker";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import * as desktopSettings from "../settings/desktop-settings-singleton";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

function initGitRepo(root: string, name: string, remoteUrl: string): string {
  const dir = path.join(root, name);
  execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeCircuitError(): GitLaunchCircuitOpenError {
  return new GitLaunchCircuitOpenError({
    retryAfterMs: 5_000,
    windowLaunches: 400,
    maxLaunches: 400,
    windowMs: 2_000,
  });
}

describe("Factory project priority, Git storm avoidance, and circuit-breaker handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetDesktopOverlayStoreForTests();
    resetAppServerServiceForTests();
  });

  it("orders listDirectoryLaunchpads newest-updated first instead of INSERT OR REPLACE rowid order", async () => {
    const fixture = createTempStateDb("factory-launchpad-order-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    try {
      const base = {
        directoryKind: "directory" as const,
        registeredAt: 1,
        backend: "codex" as const,
        executionMode: "default" as const,
        workMode: "local" as const,
        prompt: "",
        createdAt: 1,
      };
      await store.upsertDirectoryLaunchpad({
        ...base,
        directoryKey: "directory:/repos/stale",
        directoryLabel: "stale",
        directoryPath: "/repos/stale",
        updatedAt: 1000,
      });
      await store.upsertDirectoryLaunchpad({
        ...base,
        directoryKey: "directory:/repos/active",
        directoryLabel: "active",
        directoryPath: "/repos/active",
        updatedAt: 2000,
      });
      // Updating the active row via INSERT OR REPLACE bumps its rowid above stale.
      db.raw.prepare("UPDATE directory_launchpads SET updated_at = 1000 WHERE directory_path = ?")
        .run("directory:/repos/stale");
      await store.upsertDirectoryLaunchpad({
        ...base,
        directoryKey: "directory:/repos/active",
        directoryLabel: "active",
        directoryPath: "/repos/active",
        updatedAt: 3000,
      });

      const ordered = (await store.listDirectoryLaunchpads()).map((row) => row.directoryKey);
      expect(ordered[0]).toBe("directory:/repos/active");
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
  });

  it("ranks listFactoryProjects by thread activity & recency and reuses cached origins during batch reads", async () => {
    const fixture = createTempStateDb("factory-rank-batch-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    const root = mkdtempSync(path.join(tmpdir(), "factory-rank-repos-"));
    setDesktopOverlayStoreForTests(store);
    resetAppServerServiceForTests();
    try {
      const staleDir = initGitRepo(root, "streaming-sitemaps", "https://github.com/shutterstock/streaming-sitemaps.git");
      const activeDir = initGitRepo(root, "PwrAgnt", "https://github.com/pwrdrvr/PwrAgent.git");
      const warmDir = initGitRepo(root, "PwrSnap", "https://github.com/pwrdrvr/PwrSnap.git");
      const now = Date.now();
      const day = 86_400_000;

      const base = {
        directoryKind: "directory" as const,
        registeredAt: 1,
        backend: "codex" as const,
        executionMode: "default" as const,
        workMode: "local" as const,
        prompt: "",
        createdAt: 1,
      };
      // Insert stale first, active last (replicating INSERT OR REPLACE rowid order).
      await store.upsertDirectoryLaunchpad({
        ...base,
        directoryKey: `directory:${staleDir}`,
        directoryLabel: "streaming-sitemaps",
        directoryPath: staleDir,
        updatedAt: now - 20 * day,
      });
      await store.upsertDirectoryLaunchpad({
        ...base,
        directoryKey: `directory:${warmDir}`,
        directoryLabel: "PwrSnap",
        directoryPath: warmDir,
        updatedAt: now - 2 * day,
      });
      await store.upsertDirectoryLaunchpad({
        ...base,
        directoryKey: `directory:${activeDir}`,
        directoryLabel: "PwrAgnt",
        directoryPath: activeDir,
        updatedAt: now - 60_000,
      });

      vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => ({ tracking: {} }),
      } as never);
      vi.spyOn(desktopSettings, "getDesktopSettingsService").mockReturnValue({
        isForgeEnabled: () => true,
      } as never);
      vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([
        {
          key: `directory:${staleDir}`,
          kind: "directory",
          label: "streaming-sitemaps",
          path: staleDir,
          launchpadPresent: true,
          pinnedRootCount: 0,
          unpinnedRootCount: 0,
          counts: { total: 0, active: 0, unread: 0, review: 0 },
          latestUpdatedAt: now - 20 * day,
        },
        {
          key: `directory:${warmDir}`,
          kind: "directory",
          label: "PwrSnap",
          path: warmDir,
          launchpadPresent: true,
          pinnedRootCount: 0,
          unpinnedRootCount: 2,
          counts: { total: 4, active: 0, unread: 1, review: 1 },
          latestUpdatedAt: now - 2 * day,
        },
        {
          key: `directory:${activeDir}`,
          kind: "directory",
          label: "PwrAgnt",
          path: activeDir,
          launchpadPresent: true,
          pinnedRootCount: 1,
          unpinnedRootCount: 5,
          counts: { total: 20, active: 2, unread: 3, review: 2 },
          latestUpdatedAt: now - 30_000,
          pinnedRank: "a",
        },
      ]);

      const listed = await appServerService.listFactoryProjects();
      expect(listed.map((row) => row.label)).toEqual(["PwrAgnt", "PwrSnap", "streaming-sitemaps"]);

      // A fleet batch read right after listFactoryProjects must reuse cached origins
      // instead of spawning another `git remote get-url` per project.
      const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { owner?: string; name?: string } };
        const owner = body.variables?.owner ?? "pwrdrvr";
        const name = body.variables?.name ?? "Unknown";
        return Response.json({
          data: {
            repository: {
              id: `R_${name}`,
              nameWithOwner: `${owner}/${name}`,
              createdAt: "2026-01-01T00:00:00Z",
              pullRequests: { nodes: [], pageInfo: { hasNextPage: false } },
            },
          },
        });
      });
      vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(new ForgeCiClient({
        gitlab: {} as never,
        enabled: () => true,
        takeToken: () => true,
        fetch: fetcher,
        githubToken: async () => "fixture-token",
      }));

      const gitSpy = vi.spyOn(gitExecutable, "runGitCommand");
      const batch = await appServerService.readFactoryProjectsBatch({
        projects: listed.map((p) => ({ projectKey: p.key, repository: p.origin?.repository })),
      });
      expect(batch.every((item) => item.ok)).toBe(true);
      const remoteCalls = gitSpy.mock.calls.filter(([, args]) => args[0] === "remote");
      expect(remoteCalls).toHaveLength(0);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses at most 2 Git spawns (for-each-ref + ls-tree) and skips blob reads when .pwragent/FACTORY.md is absent on the default branch", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "factory-policy-no-lstree-"));
    try {
      const dir = initGitRepo(root, "NoPolicyRepo", "https://github.com/pwrdrvr/NoPolicyRepo.git");
      const spy = vi.spyOn(gitExecutable, "runGitCommand");
      const reader = createGitDefaultBranchPolicyReader();
      const parsed = await reader.readDefaultBranchPolicy(dir);
      expect(parsed.policy.source.found).toBe(false);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
      const blobReadCalls = spy.mock.calls.filter(([, args]) => args[0] === "show" || args[0] === "cat-file");
      expect(blobReadCalls).toHaveLength(0);
      const lsTreeCall = spy.mock.calls.find(([, args]) => args[0] === "ls-tree");
      expect(lsTreeCall?.[2]?.env?.LC_ALL).toBe("C");
      expect(lsTreeCall?.[2]?.env?.LANGUAGE).toBe("C");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("propagates GitLaunchCircuitOpenError instead of swallowing it into a bogus registration error", async () => {
    const fixture = createTempStateDb("factory-circuit-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    const root = mkdtempSync(path.join(tmpdir(), "factory-circuit-repo-"));
    setDesktopOverlayStoreForTests(store);
    resetAppServerServiceForTests();
    try {
      const dir = initGitRepo(root, "PwrAgnt", "https://github.com/pwrdrvr/PwrAgent.git");
      const projectKey = `directory:${dir}`;
      await store.upsertDirectoryLaunchpad({
        directoryKey: projectKey,
        directoryKind: "directory",
        directoryLabel: "PwrAgnt",
        directoryPath: dir,
        registeredAt: 1,
        backend: "codex",
        executionMode: "default",
        workMode: "local",
        prompt: "",
        createdAt: 1,
        updatedAt: Date.now(),
      });

      const circuitError = makeCircuitError();
      vi.spyOn(gitExecutable, "runGitCommand").mockRejectedValue(circuitError);

      await expect(readFactoryOrigin(dir)).rejects.toThrow(/circuit breaker/i);
      await expect(appServerService.readFactoryProject({ projectKey, repository: "PwrAgent" }))
        .rejects.toThrow(FACTORY_GIT_BUSY_MESSAGE);

      const batch = await appServerService.readFactoryProjectsBatch({
        projects: [{ projectKey, repository: "PwrAgent" }],
      });
      expect(batch).toEqual([{
        ok: false,
        projectKey,
        message: FACTORY_GIT_BUSY_MESSAGE,
      }]);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to a fresh cached origin on readFactoryProject when Git is throttled and never poisons the cache on throttle", async () => {
    const fixture = createTempStateDb("factory-circuit-cache-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    const root = mkdtempSync(path.join(tmpdir(), "factory-circuit-cache-repo-"));
    setDesktopOverlayStoreForTests(store);
    resetAppServerServiceForTests();
    try {
      const dir = initGitRepo(root, "PwrAgnt", "https://github.com/pwrdrvr/PwrAgent.git");
      const projectKey = `directory:${dir}`;
      await store.upsertDirectoryLaunchpad({
        directoryKey: projectKey,
        directoryKind: "directory",
        directoryLabel: "PwrAgnt",
        directoryPath: dir,
        registeredAt: 1,
        backend: "codex",
        executionMode: "default",
        workMode: "local",
        prompt: "",
        createdAt: 1,
        updatedAt: Date.now(),
      });
      vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => ({ tracking: {} }),
      } as never);
      vi.spyOn(desktopSettings, "getDesktopSettingsService").mockReturnValue({
        isForgeEnabled: () => true,
      } as never);
      vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([]);

      // First: circuit breaker open during listFactoryProjects must NOT poison the origin cache.
      const gitSpy = vi.spyOn(gitExecutable, "runGitCommand").mockRejectedValueOnce(makeCircuitError());
      const throttledList = await appServerService.listFactoryProjects();
      expect(throttledList[0]?.origin).toBeUndefined();

      // Next call after cooldown succeeds and caches the real origin.
      gitSpy.mockRestore();
      const healthyList = await appServerService.listFactoryProjects();
      expect(healthyList[0]?.origin).toEqual({ owner: "pwrdrvr", repository: "PwrAgent" });

      // Now if Git throttles again, single-project readFactoryProject falls back to the fresh cached origin.
      const fetcher = vi.fn<typeof fetch>(async () => Response.json({
        data: {
          repository: {
            id: "R_PwrAgent",
            nameWithOwner: "pwrdrvr/PwrAgent",
            createdAt: "2026-01-01T00:00:00Z",
            pullRequests: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      }));
      vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(new ForgeCiClient({
        gitlab: {} as never,
        enabled: () => true,
        takeToken: () => true,
        fetch: fetcher,
        githubToken: async () => "fixture-token",
      }));
      vi.spyOn(gitExecutable, "runGitCommand").mockRejectedValue(makeCircuitError());

      const projection = await appServerService.readFactoryProject({ projectKey, repository: "PwrAgent" });
      expect(projection.inventory).toBe("observed");
      expect(projection.repository.name).toBe("PwrAgent");

      // If readFactoryBranch itself hits the circuit breaker while a cached origin is used,
      // collectFactoryProject must still surface the translated busy error rather than raw circuit error.
      await expect(appServerService.readFactoryProject({
        projectKey,
        repository: "PwrAgent",
        candidate: {
          issueId: "10000000-0000-4000-a000-000000000001",
          branch: "factory/test-branch",
          baseRef: "refs/heads/main",
        },
      })).rejects.toThrow(FACTORY_GIT_BUSY_MESSAGE);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
