import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import * as gitExecutable from "../app-server/git-executable";
import * as navigationIndex from "../app-server/navigation-directory-index";
import { GitLaunchCircuitOpenError } from "../git-info/git-launch-circuit-breaker";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import * as desktopSettings from "../settings/desktop-settings-singleton";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

function makeCircuitError(): GitLaunchCircuitOpenError {
  return new GitLaunchCircuitOpenError({
    retryAfterMs: 5_000,
    windowLaunches: 400,
    maxLaunches: 400,
    windowMs: 2_000,
  });
}

function makeEmptyRepoResponse(owner: string, name: string) {
  return Response.json({
    data: {
      repository: {
        id: `R_${owner}_${name}`,
        nameWithOwner: `${owner}/${name}`,
        createdAt: "2026-01-01T00:00:00Z",
        pullRequests: { nodes: [], pageInfo: { hasNextPage: false } },
      },
    },
  });
}

describe("Factory origin cache MBT and Git scaling audit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetDesktopOverlayStoreForTests();
    resetAppServerServiceForTests();
  });

  it("keeps factoryOrigins coherent after fresh remote switches or removals (shrunk MBT counterexample)", async () => {
    const fixture = createTempStateDb("factory-origin-coherence-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    const root = mkdtempSync(path.join(tmpdir(), "factory-origin-coherence-repo-"));
    setDesktopOverlayStoreForTests(store);
    resetAppServerServiceForTests();
    try {
      const dir = path.join(root, "Repo");
      execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/org-a/Repo.git"], { cwd: dir, stdio: "ignore" });
      const projectKey = `directory:${dir}`;
      await store.upsertDirectoryLaunchpad({
        directoryKey: projectKey,
        directoryKind: "directory",
        directoryLabel: "Repo",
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
      vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(new ForgeCiClient({
        gitlab: {} as never,
        enabled: () => true,
        takeToken: () => true,
        fetch: vi.fn<typeof fetch>(async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { owner?: string; name?: string } };
          return makeEmptyRepoResponse(body.variables?.owner ?? "org-a", body.variables?.name ?? "Repo");
        }),
        githubToken: async () => "fixture-token",
      }));

      // 1. listFactoryProjects caches org-a/Repo.
      const listed1 = await appServerService.listFactoryProjects();
      expect(listed1[0]?.origin).toEqual({ owner: "org-a", repository: "Repo" });

      // 2. Origin switches on disk to org-b/Repo, observed by a fresh single-project read.
      execFileSync("git", ["remote", "set-url", "origin", "https://github.com/org-b/Repo.git"], { cwd: dir, stdio: "ignore" });
      const fresh = await appServerService.readFactoryProject({ projectKey, repository: "Repo" });
      expect(fresh.repository.owner).toBe("org-b");

      // 3. A subsequent non-refresh batch read and relist must NOT regress to stale org-a!
      const batch = await appServerService.readFactoryProjectsBatch({
        projects: [{ projectKey, repository: "Repo" }],
      });
      expect(batch[0]?.ok && "projection" in batch[0]).toBe(true);
      if (batch[0]?.ok && "projection" in batch[0]) {
        expect(batch[0].projection.repository.owner).toBe("org-b");
      }
      const listed2 = await appServerService.listFactoryProjects();
      expect(listed2[0]?.origin).toEqual({ owner: "org-b", repository: "Repo" });

      // 4. Origin is removed on disk, observed by fresh readFactoryProject, then Git throttles.
      //    Throttled fallback must NOT resurrect the removed org-b origin.
      execFileSync("git", ["remote", "remove", "origin"], { cwd: dir, stdio: "ignore" });
      await expect(appServerService.readFactoryProject({ projectKey, repository: "Repo" }))
        .rejects.toThrow("Select a registered first-party project");

      vi.spyOn(gitExecutable, "runGitCommand").mockRejectedValue(makeCircuitError());
      await expect(appServerService.readFactoryProject({ projectKey, repository: "Repo" }))
        .rejects.toThrow(/temporarily busy/i);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops hammering an open Git circuit breaker during listFactoryProjects and scales linearly in O(N) cache probes", async () => {
    const fixture = createTempStateDb("factory-scale-list-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);
    resetAppServerServiceForTests();
    try {
      const count = 40;
      const now = Date.now();
      for (let i = 0; i < count; i++) {
        const dir = `/synthetic/scale-repo-${i}`;
        await store.upsertDirectoryLaunchpad({
          directoryKey: `directory:${dir}`,
          directoryKind: "directory",
          directoryLabel: `scale-repo-${i}`,
          directoryPath: dir,
          registeredAt: 1,
          backend: "codex",
          executionMode: "default",
          workMode: "local",
          prompt: "",
          createdAt: 1,
          updatedAt: now - i * 1_000,
        });
      }
      vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => ({ tracking: {} }),
      } as never);
      vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([]);

      // Verify O(N) scaling across three workload sizes (16, 32, 64) on both cold list and warm relist.
      const gitSpy = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (cwd) => ({
        stdout: `https://github.com/pwrdrvr/${path.basename(cwd)}.git\n`,
        stderr: "",
      }));

      for (const size of [16, 32, 64]) {
        const sizeFixture = createTempStateDb(`factory-scale-${size}-`);
        const sizeDb = openFreshStateDb(sizeFixture.dbPath);
        const sizeStore = new SqliteOverlayStore(sizeDb);
        setDesktopOverlayStoreForTests(sizeStore);
        resetAppServerServiceForTests();
        try {
          for (let i = 0; i < size; i++) {
            const dir = `/synthetic/scale-${size}-repo-${i}`;
            await sizeStore.upsertDirectoryLaunchpad({
              directoryKey: `directory:${dir}`,
              directoryKind: "directory",
              directoryLabel: `scale-repo-${i}`,
              directoryPath: dir,
              registeredAt: 1,
              backend: "codex",
              executionMode: "default",
              workMode: "local",
              prompt: "",
              createdAt: 1,
              updatedAt: now - i * 1_000,
            });
          }

          const sizeOriginsMap = (appServerService as unknown as { factoryOrigins: Map<string, unknown> }).factoryOrigins;
          let sizeMapIterated = 0;
          const origSizeIter = sizeOriginsMap[Symbol.iterator].bind(sizeOriginsMap);
          vi.spyOn(sizeOriginsMap, Symbol.iterator).mockImplementation(function* (): MapIterator<[string, unknown]> {
            for (const entry of origSizeIter()) {
              sizeMapIterated += 1;
              yield entry;
            }
            return undefined;
          });

          gitSpy.mockClear();
          const cold = await appServerService.listFactoryProjects();
          expect(cold).toHaveLength(size);
          expect(gitSpy).toHaveBeenCalledTimes(size);
          // Cold pass: map starts empty, point lookups do not iterate the map (0 steps vs N*(N-1)/2 pre-fix).
          expect(sizeMapIterated).toBeLessThanOrEqual(size);

          // Warm relist: single O(N) prune pass, 0 Git spawns, linear map iteration.
          sizeMapIterated = 0;
          gitSpy.mockClear();
          const warm = await appServerService.listFactoryProjects();
          expect(warm).toHaveLength(size);
          expect(gitSpy).toHaveBeenCalledTimes(0);
          expect(sizeMapIterated).toBeLessThanOrEqual(size);
        } finally {
          sizeDb.close();
          removeTempStateDbDir(sizeFixture.tempDir);
        }
      }

      // Restore the 40-repo fixture and trip the circuit breaker on the 5th Git spawn:
      // listFactoryProjects must stop spawning instead of hammering the open breaker for all 35 remaining repos.
      setDesktopOverlayStoreForTests(store);
      resetAppServerServiceForTests();
      let calls = 0;
      gitSpy.mockImplementation(async (cwd) => {
        calls += 1;
        if (calls >= 5) throw makeCircuitError();
        return { stdout: `https://github.com/pwrdrvr/${path.basename(cwd)}.git\n`, stderr: "" };
      });
      await appServerService.listFactoryProjects();
      // At most 2 batches of 4 (<= 8 spawns) before latching throttle for the rest of the 40-repo pass.
      expect(calls).toBeLessThanOrEqual(8);
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
  });

  it("matches an independent origin-cache model across arbitrary switch, remove, relist, refresh, and throttle sequences", async () => {
    type RepoOrigin = "org-a" | "org-b" | undefined;
    type Command =
      | { kind: "setOrigin"; origin: RepoOrigin }
      | { kind: "setThrottled"; throttled: boolean }
      | { kind: "advanceTtl" }
      | { kind: "list" }
      | { kind: "readFresh" }
      | { kind: "readBatch"; refresh: boolean };

    const commandArb: fc.Arbitrary<Command> = fc.oneof(
      fc.record({ kind: fc.constant("setOrigin" as const), origin: fc.constantFrom<RepoOrigin>("org-a", "org-b", undefined) }),
      fc.record({ kind: fc.constant("setThrottled" as const), throttled: fc.boolean() }),
      fc.constant({ kind: "advanceTtl" as const }),
      fc.constant({ kind: "list" as const }),
      fc.constant({ kind: "readFresh" as const }),
      fc.record({ kind: fc.constant("readBatch" as const), refresh: fc.boolean() }),
    );

    const fixture = createTempStateDb("factory-origin-mbt-");
    const db = openFreshStateDb(fixture.dbPath);
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);
    const dir = "/synthetic/mbt-repo";
    const projectKey = `directory:${dir}`;
    await store.upsertDirectoryLaunchpad({
      directoryKey: projectKey,
      directoryKind: "directory",
      directoryLabel: "MbtRepo",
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

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(commandArb, { minLength: 1, maxLength: 16, size: "max" }),
          async (commands) => {
            resetAppServerServiceForTests();
            let clock = 1_790_000_000_000;
            vi.spyOn(Date, "now").mockImplementation(() => clock);
            let diskOrigin: RepoOrigin = "org-a";
            let throttled = false;
            // Independent model of the last confirmed origin observed within the 30s TTL.
            let lastObserved: { known: boolean; origin: RepoOrigin } = { known: false, origin: undefined };

            vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async () => {
              if (throttled) throw makeCircuitError();
              if (!diskOrigin) {
                throw Object.assign(new Error("error: No such remote 'origin'"), { code: 2 });
              }
              return { stdout: `https://github.com/${diskOrigin}/MbtRepo.git\n`, stderr: "" };
            });
            vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(new ForgeCiClient({
              gitlab: {} as never,
              enabled: () => true,
              takeToken: () => true,
              fetch: vi.fn<typeof fetch>(async (_input, init) => {
                const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { owner?: string; name?: string } };
                return makeEmptyRepoResponse(body.variables?.owner ?? "org-a", body.variables?.name ?? "MbtRepo");
              }),
              githubToken: async () => "fixture-token",
            }));

            for (const cmd of commands) {
              if (cmd.kind === "setOrigin") {
                diskOrigin = cmd.origin;
              } else if (cmd.kind === "setThrottled") {
                throttled = cmd.throttled;
              } else if (cmd.kind === "advanceTtl") {
                clock += 35_000;
                lastObserved = { known: false, origin: undefined };
              } else if (cmd.kind === "list") {
                const rows = await appServerService.listFactoryProjects();
                if (!lastObserved.known && !throttled) {
                  lastObserved = { known: true, origin: diskOrigin };
                }
                const expectedOwner = lastObserved.known ? lastObserved.origin : undefined;
                expect(rows[0]?.origin?.owner).toBe(expectedOwner);
              } else if (cmd.kind === "readFresh") {
                if (!throttled) {
                  lastObserved = { known: true, origin: diskOrigin };
                  if (diskOrigin) {
                    const proj = await appServerService.readFactoryProject({ projectKey, repository: "MbtRepo" });
                    expect(proj.repository.owner).toBe(diskOrigin);
                  } else {
                    await expect(appServerService.readFactoryProject({ projectKey, repository: "MbtRepo" }))
                      .rejects.toThrow("Select a registered first-party project");
                  }
                } else if (lastObserved.known && lastObserved.origin) {
                  const proj = await appServerService.readFactoryProject({ projectKey, repository: "MbtRepo" });
                  expect(proj.repository.owner).toBe(lastObserved.origin);
                } else {
                  await expect(appServerService.readFactoryProject({ projectKey, repository: "MbtRepo" }))
                    .rejects.toThrow(/temporarily busy/i);
                }
              } else {
                const results = await appServerService.readFactoryProjectsBatch({
                  projects: [{ projectKey, repository: "MbtRepo" }],
                  ...(cmd.refresh ? { refresh: true } : {}),
                });
                const item = results[0]!;
                if (cmd.refresh) {
                  if (!throttled) lastObserved = { known: true, origin: diskOrigin };
                } else if (!lastObserved.known && !throttled) {
                  lastObserved = { known: true, origin: diskOrigin };
                }
                if (lastObserved.known && lastObserved.origin) {
                  expect(item.ok && "projection" in item).toBe(true);
                  if (item.ok && "projection" in item) expect(item.projection.repository.owner).toBe(lastObserved.origin);
                } else if (throttled && (!lastObserved.known || cmd.refresh)) {
                  expect(item.ok).toBe(false);
                  if (!item.ok) expect(item.message).toMatch(/temporarily busy/i);
                } else {
                  expect(item.ok).toBe(false);
                }
              }
            }
          },
        ),
        { numRuns: 5 },
      );
    } finally {
      db.close();
      removeTempStateDbDir(fixture.tempDir);
    }
  });
});
