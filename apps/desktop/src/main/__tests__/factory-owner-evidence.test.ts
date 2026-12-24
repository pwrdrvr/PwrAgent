import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { FactoryPrImportPolicy } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { runGitCommand } from "../app-server/git-executable";
import * as desktopSettings from "../settings/desktop-settings-singleton";
import * as navigationIndex from "../app-server/navigation-directory-index";
import { getDesktopNavigationQueryStore } from "../app-server/navigation-query-store";
import * as gitExecutable from "../app-server/git-executable";
import { resolveReviewProvenance } from "../app-server/review-provenance";
import { collectFactoryProject, FactoryForgeCache, hasVisualProof } from "../factory/factory-evidence-collector";
import { handleOutpostCommand } from "../headless/outpost";
import { FACTORY_PR_DEFINITION, factoryEvidenceProblem } from "../openai-decisions/factory-pr-assessment";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { resolveGitHubRepoForDirectory } from "../pr-status/git-remote";
import { measureSqliteWrites, readSqliteWriteMetrics, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { createThreadReviewStorage } from "../storage/desktop-runtime-storage";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { isolateProcessGitEnvironment } from "./helpers/isolated-git";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

vi.mock(import("../pr-status/git-remote"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    resolveGitHubFetchUrl: (url: string) => actual.resolveGitHubFetchUrl(url,
      async (host) => host === "github-work" ? "github.com" : host),
  };
});
vi.mock(import("../storage/desktop-runtime-storage"), async (load) => ({
  ...await load(), createThreadReviewStorage: vi.fn(),
}));

const projectKey = "directory:/synthetic/project";
const repositoryId = "R_synthetic";
const remote = { host: "github.com", owner: "pwrdrvr", repo: "Synthetic" };
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const older = "c".repeat(40);
const check = (conclusion = "SUCCESS") => ({ name: "build", status: "COMPLETED", conclusion });
const review = (state: string, revision = headOid, url?: string) => ({ id: state, state, url, commit: { oid: revision } });

function pull(number = 7, id = repositoryId) {
  return { number, title: `Change ${number}`, state: "OPEN", isDraft: false, headRepository: { id } };
}

type ForgeFixtureOptions = {
  history?: number; limit?: number; actualHead?: string; actualBase?: string; checkHead?: string;
  checks?: ReturnType<typeof check>[]; checkRollup?: string; reviews?: ReturnType<typeof review>[];
  truncated?: boolean; reviewsTruncated?: boolean; selected?: boolean; headRepositoryId?: string;
  suites?: { status: string; workflowRun: { id: string } | null }[]; suitesTruncated?: boolean;
};

function forgeFixture({
  history = 25, limit = 25, actualHead = headOid, actualBase = baseOid, checkHead = actualHead,
  checks = [check()], checkRollup = "SUCCESS", reviews = [review("APPROVED")],
  truncated = false, reviewsTruncated = false, selected = true, headRepositoryId = repositoryId, suites = [], suitesTruncated = false,
}: ForgeFixtureOptions = {}) {
  return { data: { repository: {
    id: repositoryId, nameWithOwner: "pwrdrvr/Synthetic", createdAt: new Date(1).toISOString(),
    pullRequests: {
      nodes: Array.from({ length: Math.min(history, limit) }, (_, index) => pull(index + 1)),
      pageInfo: { hasNextPage: history > limit },
    },
    selected: selected ? {
      ...pull(7, headRepositoryId), headRefOid: actualHead, baseRefOid: actualBase, baseRef: { target: { oid: actualBase } },
      headRefName: "factory/fixture", baseRefName: "main",
      commits: { nodes: [{ commit: { oid: checkHead, checkSuites: { nodes: suites, pageInfo: { hasNextPage: suitesTruncated } }, statusCheckRollup: {
        state: checkRollup, contexts: { pageInfo: { hasNextPage: truncated }, nodes: checks },
      } } }] },
      reviews: { nodes: reviews, pageInfo: { hasPreviousPage: reviewsTruncated } },
    } : null,
  } } };
}

const request = {
  projectKey, repository: remote.repo,
  selection: {
    repositoryId, number: 7, expected: { headOid, baseOid }, requiredChecks: ["build"],
    assessment: { outcome: "Exercise the core behavior", change: "Add a guarded owner read" },
  },
};

function readEvidence(page: FactoryProjectProjection) {
  if (page.selected?.kind !== "observed") throw new Error("Expected a selected PR observation.");
  return page.selected.evidence;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(createThreadReviewStorage).mockReset();
  resetDesktopOverlayStoreForTests();
});

it.each(["checking", "degraded"] as const)("lists explicitly tracked projects when the navigation inventory is %s", async (state) => {
  const fixture = createTempStateDb("factory-startup-projects-");
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  try {
    const directory = path.join(fixture.tempDir, "registered");
    const registeredKey = `directory:${directory}`;
    const configuredKey = `directory:${path.join(fixture.tempDir, "configured")}`;
    await store.upsertDirectoryLaunchpad({
      directoryKey: registeredKey, directoryKind: "directory", directoryLabel: "Registered",
      directoryPath: directory, registeredAt: 1, backend: "codex", executionMode: "default",
      workMode: "local", prompt: "", createdAt: 1, updatedAt: 1,
    });
    vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue({
      read: () => ({ tracking: { [registeredKey]: true, [configuredKey]: true } }),
    } as never);
    const readPage = vi.spyOn(getDesktopNavigationQueryStore(), "readPage").mockResolvedValue({
      protocol: 2, queryKey: "query", generation: "generation", ownerEpoch: "owner", countsRevision: "revision",
      counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state },
      entries: [], complete: true,
    });
    const projects = await appServerService.listFactoryProjects(true);
    expect(readPage).toHaveBeenCalledOnce();
    // Profile registrations and explicit tracking do not depend on provider startup.
    expect(projects.map(({ key, tracked }) => ({ key, tracked })).sort((a, b) => a.key.localeCompare(b.key)))
      .toEqual([{ key: configuredKey, tracked: true }, { key: registeredKey, tracked: true }]);
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
  }
});

it.each(["github", "local"] as const)("lists a cold %s Git sidebar directory and tracks it with one operator command", async (kind) => {
  const fixture = createTempStateDb("factory-sidebar-");
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  const root = await mkdtemp(path.join(tmpdir(), "factory-github-sidebar-"));
  try {
    const projectKey = `directory:${root}`;
    await runGitCommand(root, ["init", "--template=", "-b", "main"]);
    if (kind === "github") await runGitCommand(root, ["remote", "add", "origin", "https://github.com/pwrdrvr/Sidebar.git"]);
    const tracking: Record<string, boolean> = {};
    vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue({ read: () => ({ tracking }) } as never);
    vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([{
      key: projectKey, kind: "directory", label: "Sidebar", path: root, launchpadPresent: false, pinnedRootCount: 0, unpinnedRootCount: 0,
      counts: { total: 0, active: 0, unread: 0, review: 0 },
    }]);
    const writeConfigPatchTargeted = vi.fn(async (input: { factory: { projectTracking: { tracked: boolean } } }) => {
      tracking[projectKey] = input.factory.projectTracking.tracked;
    });
    vi.spyOn(desktopSettings, "getDesktopSettingsService").mockReturnValue({ writeConfigPatchTargeted } as never);
    expect(await appServerService.listFactoryProjects()).toMatchObject([{
      key: projectKey, tracked: false, requiresRegistration: true,
      ...(kind === "local" ? { isGitRepository: true } : { origin: { owner: "pwrdrvr", repository: "Sidebar" } }),
    }]);
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { writes } = await measureSqliteWrites(async () => {
      await appServerService.setFactoryProjectTracking(projectKey, true, () => {});
      expect(await appServerService.listFactoryProjects()).toMatchObject([{ key: projectKey, tracked: true }]);
      if (kind === "local") {
        expect(await appServerService.readFactoryProjectsBatch({ projects: [{ projectKey }], refresh: true }))
          .toEqual([{ projectKey, ok: true, localOnly: true }]);
      }
      await appServerService.setFactoryProjectTracking(projectKey, true, () => {});
      expect(writeConfigPatchTargeted).toHaveBeenCalledTimes(1);
      await appServerService.setFactoryProjectTracking(projectKey, false, () => {});
      expect(await appServerService.listFactoryProjects()).toMatchObject([{ key: projectKey, tracked: false }]);
    });
    expectSqliteWriteBudget({ scenario: "factory-profile-tracking", writes,
      note: "Tracking, repeating and untracking a sidebar project only changes profile preferences." });
    expect((await store.getDirectoryLaunchpad({ directoryKey: projectKey }))?.registeredAt).toBeUndefined();
    await store.upsertDirectoryLaunchpad({
      directoryKey: projectKey, directoryKind: "directory", directoryLabel: "Sidebar", directoryPath: root,
      registeredAt: 1, backend: "codex", executionMode: "default", workMode: "local", prompt: "", createdAt: 1, updatedAt: 1,
    });
    expect(await appServerService.listFactoryProjects()).toMatchObject([{ key: projectKey, tracked: false }]);
    expect((await appServerService.listFactoryProjects())[0]?.requiresRegistration).toBeUndefined();
    await expect(appServerService.setFactoryProjectTracking("directory:/unlisted", true, () => {})).rejects.toThrow(/local Git checkout/);
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
    await rm(root, { recursive: true, force: true });
  }
});

it("inspects only the targeted project when toggling tracking across many sidebar directories", async () => {
  const fixture = createTempStateDb("factory-track-scale-db-");
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  const root = await mkdtemp(path.join(tmpdir(), "factory-track-target-"));
  try {
    const targetKey = `directory:${root}`;
    await runGitCommand(root, ["init", "--template=", "-b", "main"]);
    await runGitCommand(root, ["remote", "add", "origin", "https://github.com/pwrdrvr/Target.git"]);
    const tracking: Record<string, boolean> = {};
    vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue({ read: () => ({ tracking }) } as never);
    const otherDirs = Array.from({ length: 8 }, (_, idx) => ({
      key: `directory:/tmp/other-sidebar-dir-${idx}`,
      kind: "directory" as const,
      label: `Other ${idx}`,
      path: `/tmp/other-sidebar-dir-${idx}`,
      launchpadPresent: false,
      pinnedRootCount: 0,
      unpinnedRootCount: 0,
      counts: { total: 0, active: 0, unread: 0, review: 0 },
    }));
    vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([
      ...otherDirs,
      {
        key: targetKey,
        kind: "directory",
        label: "Target",
        path: root,
        launchpadPresent: false,
        pinnedRootCount: 0,
        unpinnedRootCount: 0,
        counts: { total: 0, active: 0, unread: 0, review: 0 },
      },
    ]);
    const writeConfigPatchTargeted = vi.fn(async (input: { factory: { projectTracking: { tracked: boolean } } }) => {
      tracking[targetKey] = input.factory.projectTracking.tracked;
    });
    vi.spyOn(desktopSettings, "getDesktopSettingsService").mockReturnValue({ writeConfigPatchTargeted } as never);

    const gitSpy = vi.spyOn(gitExecutable, "runGitCommand");
    try {
      await appServerService.setFactoryProjectTracking(targetKey, true, () => {});
      expect(writeConfigPatchTargeted).toHaveBeenCalledTimes(1);
      expect(gitSpy).toHaveBeenCalledTimes(1);
      expect(gitSpy.mock.calls[0]?.[0]).toBe(await realpath(root));
    } finally {
      gitSpy.mockRestore();
    }
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
    await rm(root, { recursive: true, force: true });
  }
});

// A local pin survives a launchpad reset. The picker can offer that directory
// for registration, while unattended Factory callers still require registration.
it("keeps pinned local folders discoverable across launchpad and pin changes", async () => {
  const fixture = createTempStateDb("factory-pin-db-");
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  const folder = path.join(tmpdir(), "factory-pin-project");
  const key = `directory:${folder}`;
  const launchpad = {
    directoryKey: key, directoryKind: "directory" as const, directoryLabel: "Fixture", directoryPath: folder,
    backend: "codex" as const, executionMode: "default" as const, workMode: "local" as const,
    prompt: "", createdAt: 1, updatedAt: 1,
  };
  const replay = async (commands: readonly string[]) => {
    await store.removeDirectoryRegistration({ directoryKey: key });
    let pinned = false;
    let registered = false;
    let remote = false;
    let hidden = false;
    for (const cmd of commands) {
      if (cmd === "pin" || cmd === "unpin") {
        pinned = cmd === "pin";
        await store.setDirectoryPin({ directoryKey: key, pinned });
      } else if (cmd === "reset") {
        await store.resetDirectoryLaunchpad({ directoryKey: key });
        registered = false;
        remote = false;
        hidden = false;
      } else {
        registered = cmd === "register";
        remote = cmd === "remote";
        hidden = cmd === "hide";
        await store.upsertDirectoryLaunchpad({ ...launchpad, registeredAt: registered ? 1 : undefined,
          hiddenFromDirectoryList: hidden || undefined,
          federationTarget: remote ? { scope: "remote", instanceId: "peer" } : undefined });
      }
      const options = await appServerService.listFactoryProjects(true);
      expect(options.map((row) => [row.key, Boolean(row.requiresRegistration)])).toEqual(
        !remote && !hidden && (registered || pinned) ? [[key, !registered]] : [],
      );
      expect((await appServerService.listFactoryProjects()).map((row) => row.key)).toEqual(registered ? [key] : []);
    }
  };
  try {
    await replay(["draft", "pin", "reset", "remote", "hide", "register", "unpin"]);
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("pin", "unpin", "draft", "register", "remote", "hide", "reset"),
      { minLength: 1, maxLength: 12 }), replay), { numRuns: 5 });
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
  }
});

it("excludes subthread and peer launchpad keys from listFactoryProjects", async () => {
  const fixture = createTempStateDb("factory-non-dir-keys-");
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  const folder = await mkdtemp(path.join(tmpdir(), "factory-non-dir-repo-"));
  const realKey = `directory:${folder}`;
  const baseLaunchpad = {
    directoryKind: "directory" as const, directoryLabel: "PwrAgnt", directoryPath: folder,
    backend: "codex" as const, executionMode: "default" as const, workMode: "local" as const,
    prompt: "", createdAt: 1, updatedAt: 1,
  };
  try {
    await runGitCommand(folder, ["init", "--template=", "-b", "main"]);
    await runGitCommand(folder, ["remote", "add", "origin", "https://github.com/pwrdrvr/PwrAgent.git"]);
    await store.upsertDirectoryLaunchpad({ ...baseLaunchpad, directoryKey: realKey, registeredAt: 1 });
    await store.upsertDirectoryLaunchpad({ ...baseLaunchpad, directoryKey: "subthread:codex:t1:same-worktree" });
    await store.upsertDirectoryLaunchpad({ ...baseLaunchpad, directoryKey: `peer:pwr_peer:${realKey}`, registeredAt: 1 });
    const options = await appServerService.listFactoryProjects(true);
    expect(options.map((row) => ({ key: row.key, origin: row.origin }))).toEqual([
      { key: realKey, origin: { owner: "pwrdrvr", repository: "PwrAgent" } },
    ]);
    expect((await appServerService.listFactoryProjects()).map((row) => row.key)).toEqual([realKey]);
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
    await rm(folder, { recursive: true, force: true });
  }
});

it.each([4, 8])("deduplicates refresh fetches across %i checkouts of 2 repositories in one readFactoryProjectsBatch", async (checkoutCount) => {
  const fixture = createTempStateDb(`factory-batch-refresh-dedup-${checkoutCount}-`);
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  const root = await mkdtemp(path.join(tmpdir(), `factory-dedup-${checkoutCount}-`));
  const repos = ["Alpha", "Beta"] as const;
  const projects: Array<{ projectKey: string; repository: string }> = [];
  const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { owner?: string; name?: string } };
    const name = body.variables?.name ?? "Alpha";
    return Response.json({
      data: {
        repository: {
          id: `R_${name}`,
          nameWithOwner: `pwrdrvr/${name}`,
          createdAt: "2026-01-01T00:00:00Z",
          pullRequests: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      },
    });
  });
  const client = new ForgeCiClient({
    githubToken: async () => "fixture-token",
    gitlab: { readApi: vi.fn() },
    enabled: () => true,
    takeToken: () => true,
    fetch: fetcher,
  });
  vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(client);
  vi.spyOn(desktopSettings, "getExistingDesktopConfigStore").mockReturnValue(undefined);
  try {
    for (let i = 0; i < checkoutCount; i++) {
      const repo = repos[i % repos.length]!;
      const dir = path.join(root, `checkout-${i}`);
      await mkdir(dir);
      await runGitCommand(dir, ["init", "--template=", "-b", "main"]);
      await runGitCommand(dir, ["remote", "add", "origin", `https://github.com/pwrdrvr/${repo}.git`]);
      const key = `directory:${dir}`;
      await store.upsertDirectoryLaunchpad({
        directoryKey: key,
        directoryKind: "directory",
        directoryLabel: `${repo}-${i}`,
        directoryPath: dir,
        backend: "codex",
        executionMode: "default",
        workMode: "local",
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
        registeredAt: 1,
      });
      projects.push({ projectKey: key, repository: repo });
    }
    const rows = await appServerService.readFactoryProjectsBatch({ projects, refresh: true });
    expect(rows).toHaveLength(checkoutCount);
    expect(rows.every((row) => row.ok)).toBe(true);
    // At most 1 GitHub GraphQL request per unique repository in one refresh batch,
    // not O(checkoutCount) as sequential workers complete and start siblings.
    expect(fetcher).toHaveBeenCalledTimes(repos.length);
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
    await rm(root, { recursive: true, force: true });
  }
});

it("reads a parked or checked-out issue candidate without a forge call and keeps its identity after publication", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const root = await mkdtemp(path.join(tmpdir(), "factory-branch-"));
  const projectPath = path.join(root, "project");
  const worktree = path.join(root, "literal", "review");
  const restoreEnv = isolateProcessGitEnvironment(root);
  const dbFixture = createTempStateDb("factory-branch-db-");
  const db = openFreshStateDb(dbFixture.dbPath);
  try {
    await mkdir(projectPath);
    const commit = ["-c", "user.name=Factory", "-c", "user.email=factory@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m"];
    await runGitCommand(projectPath, ["init", "--template=", "-b", "main"]);
    await writeFile(path.join(projectPath, "answer.txt"), "40\n");
    await runGitCommand(projectPath, ["add", "--", "answer.txt"]);
    await runGitCommand(projectPath, [...commit, "base"]);
    await mkdir(path.dirname(worktree));
    await runGitCommand(projectPath, ["worktree", "add", "-b", "factory/fixture", worktree]);
    const answer = path.join(worktree, "answer.txt");
    await writeFile(answer, "41\n");
    await runGitCommand(worktree, ["add", "--", "answer.txt"]);
    await runGitCommand(worktree, [...commit, "candidate"]);
    const actualHead = (await runGitCommand(worktree, ["rev-parse", "HEAD"])).stdout.trim();
    const actualBase = (await runGitCommand(projectPath, ["rev-parse", "HEAD"])).stdout.trim();
    await runGitCommand(projectPath, ["remote", "add", "origin", "https://github.com/pwrdrvr/Synthetic.git"]);
    await runGitCommand(projectPath, ["update-ref", "refs/remotes/origin/main", actualBase]);
    const store = new SqliteOverlayStore(db);
    const key = `directory:${projectPath}`;
    await store.upsertDirectoryLaunchpad({
      directoryKey: key, directoryKind: "directory", directoryLabel: "Synthetic", directoryPath: projectPath,
      registeredAt: 1, backend: "codex", executionMode: "default", workMode: "local", prompt: "", createdAt: 1, updatedAt: 1,
    });
    // A reviewer reading the checkout saw the unstaged fix. The committed
    // branch still returns the wrong answer even after that review settles.
    await writeFile(answer, "42\n");
    const context = await resolveReviewProvenance({
      cwd: worktree, target: { type: "baseBranch", branch: "origin/main" },
    });
    expect(context).toMatchObject({ headCommit: actualHead, baseCommit: actualBase });
    expect(context?.reviewedTree).toBeUndefined();
    expect((await runGitCommand(worktree, ["show", "HEAD:answer.txt"])).stdout.trim()).toBe("41");
    expect((await runGitCommand(worktree, ["diff", actualBase, "--", "answer.txt"])).stdout).toContain("+42");
    await writeFile(answer, "41\n");
    expect(await readFile(answer, "utf8")).toBe("41\n");
    expect((await runGitCommand(worktree, ["status", "--porcelain"])).stdout).toBe("");
    const reviews = new SqliteThreadReviewStorage(db);
    reviews.insert({
      backend: "codex", threadId: "fixture-thread", id: "fixture-review", origin: "automatic", sourceKey: "fixture-artifact",
      title: "Synthetic review", status: "handled", items: [], createdAt: 1, updatedAt: 1,
      context: { ...context!, repositoryPath: projectPath },
    });
    setDesktopOverlayStoreForTests(store);
    vi.mocked(createThreadReviewStorage).mockReturnValue(reviews);
    resetAppServerServiceForTests();
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(forgeFixture({ actualHead, actualBase })));
    vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(new ForgeCiClient({
      gitlab: {} as never, enabled: () => true, takeToken: () => true, fetch: fetcher, githubToken: async () => "synthetic-token",
    }));
    const services = { service: appServerService } as Parameters<typeof handleOutpostCommand>[0];
    const read = (params: Record<string, unknown>) => handleOutpostCommand(services, "factory-board", params) as Promise<FactoryProjectProjection>;
    const candidate = {
      issueId: "10000000-0000-4000-a000-000000000001", branch: "factory/fixture", baseRef: "refs/remotes/origin/main",
      worktree, reviewIds: ["fixture-review"], assessment: request.selection.assessment,
    };
    const caseVariant = path.join(root, "literal", "Review");
    const sameDirectory = await stat(caseVariant).then(() => true, () => false);
    if (!sameDirectory) await mkdir(caseVariant);
    reviews.insert({
      backend: "codex", threadId: "fixture-thread", id: "case-review", origin: "automatic", sourceKey: "fixture-case",
      title: "Review from a case variant", status: "handled", items: [], createdAt: 1, updatedAt: 1,
      context: { ...context!, workspacePath: caseVariant },
    });
    if (process.platform !== "win32") {
      const different = path.join(root, "literal\\review");
      await mkdir(different);
      reviews.insert({
        backend: "codex", threadId: "fixture-thread", id: "different-path-review", origin: "automatic", sourceKey: "fixture-path",
        title: "Review from a different directory", status: "handled", items: [], createdAt: 1, updatedAt: 1,
        context: { ...context!, workspacePath: different },
      });
    }
    const params = { projectKey: key, repository: remote.repo, candidate };
    const { writes } = await measureSqliteWrites(async () => {
      await runGitCommand(projectPath, ["remote", "set-url", "origin", "git@github-work:pwrdrvr/Synthetic.git"]);
      await runGitCommand(projectPath, ["branch", "fixture+ipc", actualHead]);
      await runGitCommand(projectPath, ["branch", "target+ipc", actualBase]);
      const plus = await read({ ...params, candidate: { ...candidate, branch: "fixture+ipc", baseRef: "refs/heads/target+ipc" } });
      expect(plus.candidate).toMatchObject({ headOid: actualHead, baseOid: actualBase });
      const gitEntryChecks = () => lstat.mock.calls.filter(([target]) => String(target).endsWith(`${path.sep}.git`)).length;
      const lstat = vi.spyOn(fs.promises, "lstat");
      expect(await appServerService.listFactoryProjects()).toEqual([
        {
          key,
          label: "Synthetic",
          tracked: false,
          path: projectPath,
          origin: { owner: "pwrdrvr", repository: "Synthetic" },
          repositoryKey: "github.com/pwrdrvr/synthetic",
          repositoryKeys: ["github.com/pwrdrvr/synthetic"],
          lastActivityAt: expect.any(Number),
        },
      ]);
      // A clone's `.git` is a directory, so it is not reported as a linked worktree.
      expect(gitEntryChecks()).toBe(1);
      // Factory re-lists on every window focus; that must not run Git or
      // re-check `.git` per project each time.
      const relist = vi.spyOn(gitExecutable, "runGitCommand");
      expect(await appServerService.listFactoryProjects()).toEqual([
        {
          key,
          label: "Synthetic",
          tracked: false,
          path: projectPath,
          origin: { owner: "pwrdrvr", repository: "Synthetic" },
          repositoryKey: "github.com/pwrdrvr/synthetic",
          repositoryKeys: ["github.com/pwrdrvr/synthetic"],
          lastActivityAt: expect.any(Number),
        },
      ]);
      expect(relist).not.toHaveBeenCalled();
      expect(gitEntryChecks()).toBe(1);
      relist.mockRestore();
      lstat.mockRestore();
      const git = vi.spyOn(gitExecutable, "runGitCommand");
      const unpublished = await read(params);
      const gitCalls = git.mock.calls.map(([, args]) => args);
      expect(gitCalls).toHaveLength(7);
      expect(gitCalls.filter(([command]) => command === "symbolic-ref")).toEqual([["symbolic-ref", "--quiet", "HEAD"]]);
      expect(gitCalls.every(([command]) =>
        ["remote", "rev-parse", "for-each-ref", "symbolic-ref", "config"].includes(command))).toBe(true);
      await expect(read({ ...params, candidate: { ...candidate, branch: "fixture*ipc" } })).rejects.toThrow();
      expect(unpublished.authority.source).toBe("local_owner_git");
      expect(unpublished.inventory).toBe("unobserved");
      expect(unpublished.pullRequests).toEqual([]);
      expect(unpublished.selected).toBeUndefined();
      expect.soft(unpublished.candidate).toMatchObject({
        stage: "branch", publication: "unobserved", headOid: actualHead, baseOid: actualBase,
        authority: { source: "local_owner_git", runtimeInstanceId: expect.any(String), profile: expect.any(String) },
        receipts: [{ source: "owner_review", kind: "review", status: "inconclusive" }],
      });
      expect.soft(unpublished.candidate?.receipts[0]).not.toHaveProperty("headOid");
      expect.soft(unpublished.candidate?.assessment?.evidence).toEqual([]);
      expect(unpublished.candidate?.assessment).not.toHaveProperty("pullRequest");
      expect(validateOpenAIDecisionInput(FACTORY_PR_DEFINITION.inputSchema, unpublished.candidate?.assessment).ok).toBe(true);
      expect(factoryEvidenceProblem(unpublished.candidate?.assessment)).toBeUndefined();
      const parked = await read({ ...params, candidate: { ...candidate, worktree: undefined } });
      expect(parked.candidate).toMatchObject({ stage: "parked", headOid: actualHead, outcomeId: unpublished.candidate?.outcomeId });
      expect(parked.candidate?.receipts).toHaveLength(1);
      const caseRead = await read({ ...params, candidate: { ...candidate, reviewIds: ["case-review"] } });
      expect.soft(caseRead.candidate?.receipts).toHaveLength(sameDirectory ? 1 : 0);
      if (process.platform !== "win32") {
        const otherPath = await read({ ...params, candidate: { ...candidate, reviewIds: ["different-path-review"] } });
        expect.soft(otherPath.candidate?.receipts).toHaveLength(0);
      }
      await runGitCommand(projectPath, ["update-ref", "refs/tags/refs/heads/missing", actualHead]);
      const absent = await read({ ...params, candidate: { ...candidate, branch: "missing" } });
      expect(absent.candidate?.headOid).toBeUndefined();
      expect(absent.candidate?.assessment).toBeUndefined();
      expect(fetcher).not.toHaveBeenCalled();
      const { issueId, ...branch } = candidate;
      const workItems = [
        { provider: "github", kind: "issue", repositoryId, number: 7 },
        { provider: "github", kind: "pull_request", repositoryId, number: 7 },
        { provider: "jira", siteId: "site-a", id: "10007" },
        { provider: "jira", siteId: "site-b", id: "10007" },
        { provider: "linear", id: issueId },
      ];
      const keys = new Set<string>();
      for (const workItem of workItems) {
        const observed = (await read({ ...params, candidate: { ...branch, workItem } })).candidate!;
        expect(observed.workItem).toEqual(workItem);
        expect(observed.stage).toBe("branch");
        expect(observed.assessment).toMatchObject({ candidate: { issue: observed.outcomeId } });
        if (workItem.provider === "linear") expect(observed.outcomeId).toBe(unpublished.candidate?.outcomeId);
        keys.add(observed.outcomeId);
      }
      expect(keys.size).toBe(workItems.length);
      await expect(read({ ...params, candidate: { ...candidate, workItem: workItems[0] } })).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
      const published = await read({ ...params, selection: { repositoryId, number: 7 } });
      expect(readEvidence(published).revision).toEqual({ headOid: actualHead, baseOid: actualBase });
      expect(published.candidate).toMatchObject({ stage: "published", publication: "confirmed", outcomeId: unpublished.candidate?.outcomeId });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const selectPr = (number: number, repoId: string) => read({ ...params, selection: { repositoryId, number: 7 },
        candidate: { ...branch, workItem: { provider: "github", kind: "pull_request", repositoryId: repoId, number } } });
      expect((await selectPr(7, repositoryId)).candidate?.publication).toBe("confirmed");
      expect((await selectPr(8, repositoryId)).candidate?.publication).toBe("mismatch");
      expect((await selectPr(7, "another-repository")).candidate?.publication).toBe("mismatch");
      fetcher.mockResolvedValueOnce(Response.json(forgeFixture({ actualHead: older, actualBase })));
      const changed = await read({ ...params, refresh: true, selection: { repositoryId, number: 7, expected: { headOid: actualHead, baseOid: actualBase } } });
      expect(readEvidence(changed).revisionState).toBe("head_changed");
      expect(changed.candidate).toMatchObject({ publication: "revision_changed", outcomeId: unpublished.candidate?.outcomeId });
      fetcher.mockResolvedValueOnce(Response.json(forgeFixture({ actualHead, actualBase: older })));
      const movedBase = await read({ ...params, refresh: true, selection: { repositoryId, number: 7 } });
      expect(movedBase.candidate).toMatchObject({ publication: "revision_changed", outcomeId: unpublished.candidate?.outcomeId });
      await runGitCommand(projectPath, ["symbolic-ref", "refs/heads/local-default", "refs/heads/main"]);
      const localDefault = await read({ ...params, refresh: true, candidate: { ...candidate, baseRef: "refs/heads/local-default" },
        selection: { repositoryId, number: 7 } });
      expect(localDefault.candidate).toMatchObject({ baseOid: actualBase, publication: "confirmed" });
      await runGitCommand(projectPath, ["symbolic-ref", "refs/remotes/unregistered/HEAD", "refs/heads/main"]);
      const unregistered = await read({ ...params, candidate: { ...candidate, baseRef: "refs/remotes/unregistered/HEAD" },
        selection: { repositoryId, number: 7 } });
      expect(unregistered.candidate).toMatchObject({ baseOid: undefined, publication: "mismatch" });
      await runGitCommand(projectPath, [...commit, "advance target"]);
      const advanced = (await runGitCommand(projectPath, ["rev-parse", "HEAD"])).stdout.trim();
      await runGitCommand(projectPath, ["update-ref", "refs/remotes/origin/main", advanced]);
      const behind = await read(params);
      expect(behind.candidate?.receipts).toContainEqual(expect.objectContaining({ status: "inconclusive", name: "fixture-review" }));
      expect.soft(behind.candidate?.assessment?.evidence).toEqual([]);
      await runGitCommand(projectPath, ["config", "--replace-all", "remote.origin.fetch", "+refs/heads/main:refs/cache/target"]);
      await runGitCommand(projectPath, ["update-ref", "refs/cache/target", actualBase]);
      await runGitCommand(projectPath, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/cache/target"]);
      const symbolic = { ...params, refresh: true, candidate: { ...candidate, baseRef: "refs/remotes/origin/HEAD" }, selection: { repositoryId, number: 7 } };
      expect.soft((await read(symbolic)).candidate).toMatchObject({ baseOid: actualBase, publication: "confirmed" });
      await runGitCommand(projectPath, ["config", "--add", "remote.origin.fetch", "+refs/heads/release:refs/cache/target"]);
      expect.soft((await read(symbolic)).candidate).toMatchObject({ publication: "mismatch", baseOid: undefined });
    });
    expect(writes).toMatchObject({ commits: 0, statements: 0, rowsChanged: 0 });
  } finally {
    db.close();
    removeTempStateDbDir(dbFixture.tempDir);
    restoreEnv();
    await rm(root, { recursive: true, force: true });
  }
});

it("reads unattached project PRs and a selected revision through the Outpost operator command with zero SQLite writes", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const root = await mkdtemp(path.join(tmpdir(), "factory-owner-origin-"));
  const restoreEnv = isolateProcessGitEnvironment(root);
  const key = `directory:${root}`;
  const fixture = createTempStateDb("factory-evidence-");
  const db = openFreshStateDb(fixture.dbPath);
  const store = new SqliteOverlayStore(db);
  try {
    await runGitCommand(root, ["init", "--template=", "-b", "main"]);
    await runGitCommand(root, ["remote", "add", "origin", "https://github.com/pwrdrvr/Synthetic.git"]);
    setDesktopOverlayStoreForTests(store);
    await store.upsertDirectoryLaunchpad({
      directoryKey: key, directoryKind: "directory", directoryLabel: "Synthetic",
      directoryPath: root, registeredAt: 1, backend: "codex", executionMode: "default",
      workMode: "local", prompt: "", createdAt: 1, updatedAt: 1,
    });
    expect(readSqliteWriteMetrics()?.commits).toBeGreaterThan(0);
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body));
      expect(query).toContain("repository(owner: $owner, name: $name)");
      expect(variables).toMatchObject({ owner: remote.owner, name: remote.repo, limit: 25 });
      return Response.json(forgeFixture());
    });
    const client = new ForgeCiClient({
      gitlab: {} as never, enabled: () => true, takeToken: () => true, fetch: fetcher,
      githubToken: async () => "synthetic-token",
    });
    const pr: PrSummary = {
      provider: "github.com", org: remote.owner, repo: remote.repo, number: 7,
      url: "https://github.com/pwrdrvr/Synthetic/pull/7", state: "unknown",
      lifecycleState: "open", headSha: headOid, baseSha: baseOid, checkState: "failing",
    };
    const prKey = buildPullRequestStatusKey(pr);
    await store.writePrStatusCacheEntries([
      { prKey, pr, provider: pr.provider, fetchedAt: Date.now() - 1_000 },
      ...Array.from({ length: 100 }, (_, i) => {
        const unrelated = { ...pr, number: i + 8, url: `https://github.com/pwrdrvr/Synthetic/pull/${i + 8}` };
        return { prKey: buildPullRequestStatusKey(unrelated), pr: unrelated, provider: pr.provider, fetchedAt: Date.now() };
      }),
    ]);
    resetAppServerServiceForTests();
    vi.spyOn(appServerService, "getForgeCiClient").mockReturnValue(client);
    // An operator-owned repository set to import every open PR, so unattached PRs list.
    vi.spyOn(desktopSettings, "getExistingDesktopConfigStore")
      .mockReturnValue({ read: () => ({ projectPolicies: { [key]: { prImport: "all" } } }) } as never);
    const services = { service: appServerService } as Parameters<typeof handleOutpostCommand>[0];
    const durable = vi.spyOn(store, "readPrStatusCache");
    const { writes } = await measureSqliteWrites(async () => {
      const list = { projectKey: key, repository: remote.repo };
      const select = { ...request, projectKey: key };
      const counts: number[] = [];
      const read = async (args: FactoryProjectReadRequest) => {
        const page = await handleOutpostCommand(services, "factory-board", { ...args }) as FactoryProjectProjection;
        counts.push(fetcher.mock.calls.length);
        return page;
      };
      const first = await read(list);
      expect(first.pullRequests).toHaveLength(25);
      expect(first.repository).toEqual({
        host: remote.host,
        id: repositoryId,
        owner: remote.owner,
        name: remote.repo,
        repositoryKey: "github.com/pwrdrvr/synthetic",
      });
      expect(first.selected).toBeUndefined();
      const second = await read(select);
      const evidence = readEvidence(second);
      expect(evidence).toMatchObject({ revision: { headOid, baseOid }, ci: "passed", review: "inconclusive", candidate: { kind: "none" } });
      expect(evidence.assessment?.evidence).toContainEqual(expect.objectContaining({ observation: expect.stringContaining("build") }));
      expect(factoryEvidenceProblem(evidence.assessment)).toBeUndefined();
      expect(validateOpenAIDecisionInput(FACTORY_PR_DEFINITION.inputSchema, evidence.assessment).ok).toBe(true);
      await read(select); // Reselect.
      await read(list); // Refocus and list the board again.
      await read({ ...list, refresh: true });
      await read({ ...select, refresh: true });
      expect(counts).toEqual([1, 2, 2, 2, 3, 4]);
      await expect(handleOutpostCommand(services, "factory-board", { ...request, projectKey: "directory:/other-profile" }))
        .rejects.toThrow("Select a registered first-party project");
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(durable).toHaveBeenCalledTimes(6);
    expect(durable.mock.calls.every(([keys]) => Array.isArray(keys) && keys.length === 25 && keys.includes(prKey))).toBe(true);
    expect(Object.keys(await durable.mock.results[0]?.value)).toHaveLength(19);
    expect(appServerService.getCachedPrStatus(prKey)).toBeUndefined();
    expect(writes).toMatchObject({ commits: 0, statements: 0, rowsChanged: 0, walBytes: 0 });

    const readDurable = SqliteOverlayStore.prototype.readPrStatusCache.bind(store);
    const pointRead = Promise.withResolvers<void>();
    const releasePoint = Promise.withResolvers<void>();
    durable.mockImplementationOnce(async (...args) => {
      const entries = await readDurable(...args);
      pointRead.resolve();
      await releasePoint.promise;
      return entries;
    });
    const board = appServerService.readFactoryProject({ ...request, projectKey: key });
    await Promise.race([pointRead.promise, board]);
    expect(durable).toHaveBeenCalledTimes(7);
    await store.writePrStatusCacheEntries([{
      prKey, pr: { ...pr, checkState: "passing" }, provider: pr.provider, fetchedAt: Date.now(),
    }]);
    try {
      await appServerService.canonicalizeStoredPullRequests([pr], undefined, false);
    } finally {
      releasePoint.resolve();
    }
    expect(readEvidence(await board)).toEqual(readEvidence(await appServerService.readFactoryProject({ ...request, projectKey: key })));
    expect(durable.mock.calls.slice(6)).toEqual([[expect.arrayContaining([prKey])], []]);

    vi.mocked(vi.spyOn(desktopSettings, "getDesktopSettingsService"), { partial: true }).mockReturnValue({
      isForgeEnabled: () => true,
    });
    const fleet = await measureSqliteWrites(async () => {
      const rows = await appServerService.readFactoryProjectsBatch({
        projects: [{ projectKey: key }, { projectKey: key, repository: "Unrelated" }],
      });
      expect(rows[0]).toMatchObject({ ok: true, projectKey: key, projection: { repository: { id: repositoryId } } });
      expect(rows[1]).toMatchObject({ ok: false, projectKey: key });
      const refusal = await appServerService.mergeFactoryPullRequest({
        projectKey: key, prUrl: "https://github.com/other/Synthetic/pull/7", prNumber: 7, expectedHeadOid: headOid,
      });
      expect(refusal).toMatchObject({ ok: false, code: "invalid_request" });
      fetcher.mockResolvedValueOnce(Response.json({
        data: { repository: { pullRequest: { state: "OPEN", isDraft: false, headRefOid: older } } },
      }));
      const stale = await appServerService.mergeFactoryPullRequest({
        projectKey: key, prUrl: pr.url, prNumber: 7, expectedHeadOid: headOid,
      });
      expect(stale).toMatchObject({ ok: false, code: "head_changed", currentHeadOid: older });
    });
    expect(fleet.writes).toMatchObject({ commits: 0, walCommits: 0 });
    expect(fetcher).toHaveBeenCalledTimes(5);

    const git = vi.spyOn(gitExecutable, "runGitCommand");
    const discoverySampled = Promise.withResolvers<void>();
    const releaseDiscovery = Promise.withResolvers<void>();
    const staleDiscovery = resolveGitHubRepoForDirectory(root, {
      readRemotes: async () => {
        const { stdout } = await runGitCommand(root, ["remote", "get-url", "origin"]);
        discoverySampled.resolve();
        await releaseDiscovery.promise;
        return [{ name: "origin", url: stdout.trim() }];
      },
    });
    await discoverySampled.promise;
    await runGitCommand(root, ["remote", "add", "upstream", "https://github.com/other/Other.git"]);
    await runGitCommand(root, ["remote", "set-url", "origin", "git@github-work:second-fork/Synthetic.git"]);
    git.mockClear();
    const fork = forgeFixture();
    fork.data.repository.nameWithOwner = "second-fork/Synthetic";
    fork.data.repository.id = "R_second_fork";
    fetcher.mockResolvedValueOnce(Response.json(fork));
    const switched = appServerService.readFactoryProject({ projectKey: key, repository: remote.repo });
    // Let the new owner read start while the earlier discovery is still pending.
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseDiscovery.resolve();
    expect(await staleDiscovery).toMatchObject(remote);
    expect((await switched).repository).toMatchObject({ owner: "second-fork", id: "R_second_fork" });
    expect(git.mock.calls.map(([, args]) => args)).toEqual([["remote", "get-url", "--", "origin"]]);
    await runGitCommand(root, ["remote", "remove", "origin"]);
    await expect(appServerService.readFactoryProject({ projectKey: key, repository: remote.repo }))
      .rejects.toThrow("Select a registered first-party project");
  } finally {
    db.close();
    removeTempStateDbDir(fixture.tempDir);
    restoreEnv();
    await rm(root, { recursive: true, force: true });
  }
});

function statusForSelected(pr: Partial<PrSummary>, fetchedAt: number) {
  return () => new Map([[buildPullRequestStatusKey({
    provider: remote.host, org: remote.owner, repo: remote.repo, number: 7,
  }), { pr, fetchedAt }]]);
}

function collector(fixture = forgeFixture()) {
  return {
    forgeCache: new FactoryForgeCache(),
    resolveProject: vi.fn(async () => ({ path: "/synthetic/project", origin: remote })),
    github: vi.fn(async () => fixture),
    cachedStatuses: vi.fn(() => new Map()),
    readReview: vi.fn(() => undefined),
    // These tests read evidence, not scope: the repository imports every open PR.
    prImportPolicy: (): FactoryPrImportPolicy | undefined => "all",
    now: () => 100_000,
  };
}

it("retires open inventory and selected evidence when the owner observes a merge during review enrichment", async () => {
  const ports = collector();
  const status = statusForSelected({ lifecycleState: "merged", headSha: headOid, checkState: "passing" }, 100_001);
  let merged = false;
  const result = await collectFactoryProject(request, {
    ...ports,
    liveStatus: (key) => merged ? status().get(key) : undefined,
    readLocalPrStates: async () => {
      merged = true;
      return new Map();
    },
  });
  expect(result.pullRequests.map((pr) => pr.number)).not.toContain(7);
  expect(result.terminalPullRequestNumbers).toContain(7);
  expect(result.mergedPullRequestHeads).toEqual([{ number: 7, headOid }]);
  expect(result.selected?.kind).toBe("revision_changed");
  expect(ports.github).toHaveBeenCalledTimes(1);
});

it("reads each listed PR's author, size, review decision and the rollup of its own head", async () => {
  const listed = (number: number, rollup: { oid: string; statusCheckRollup: { state: string } | null }, extra = {}) => ({
    ...pull(number), headRefOid: headOid, baseRefOid: baseOid, baseRef: { target: { oid: baseOid } },
    commits: { nodes: [{ commit: rollup }] }, ...extra,
  });
  const fixture = forgeFixture();
  fixture.data.repository.pullRequests.nodes = [
    listed(1, { oid: headOid, statusCheckRollup: { state: "FAILURE" } }, {
      author: { login: "octo", __typename: "Bot" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", updatedAt: "2026-11-28T18:00:00Z", additions: 12, deletions: 3, changedFiles: 2,
      reviewDecision: "CHANGES_REQUESTED",
      files: { pageInfo: { hasNextPage: false }, nodes: [
        { path: "package.json", additions: 10, deletions: 2 }, { path: "pnpm-lock.yaml", additions: 2, deletions: 1 },
      ] },
    }),
    // GitHub reported the rollup of an older commit; it says nothing about this head.
    listed(2, { oid: older, statusCheckRollup: { state: "SUCCESS" } }),
    listed(3, { oid: headOid, statusCheckRollup: null }, { mergeable: "MERGEABLE", mergeStateStatus: "UNKNOWN" }),
    listed(4, { oid: headOid, statusCheckRollup: { state: "EXPECTED" } }, { reviewDecision: "SOMETHING_NEW" }),
  ] as never;
  const ports = collector(fixture);
  ports.prImportPolicy = () => "linked";
  const defaultResult = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
  // No thread owns these PRs, so the default policy lists all four as remote.
  expect(defaultResult.pullRequests).toEqual([]);
  expect(defaultResult.remotePullRequests?.map((pr) => [pr.number, pr.category])).toEqual([
    [1, "bot"], [2, "unattributed"], [3, "unattributed"], [4, "unattributed"],
  ]);
  ports.prImportPolicy = () => "all";
  const result = await collectFactoryProject({ projectKey, repository: remote.repo }, ports);
  // Changing the import policy re-filters the warm Forge cache without a second GitHub query.
  expect(ports.github).toHaveBeenCalledTimes(1);
  expect(ports.github).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    body: expect.objectContaining({ query: expect.stringMatching(/author \{ __typename login \} mergeable mergeStateStatus/) }),
  }));
  expect(ports.github).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    body: expect.objectContaining({ query: expect.stringContaining("files(first: 100) { pageInfo { hasNextPage } nodes { path additions deletions } }") }),
  }));
  expect(result.pullRequests.map((pr) => pr.activity)).toEqual([
    {
      author: "octo", isBot: true, mergeable: "clean", updatedAt: Date.parse("2026-11-28T18:00:00Z"), size: { additions: 12, deletions: 3, files: 2 },
      checks: "failed", review: "changes_requested", rollbackKind: "careful_deps",
      changedFiles: ["package.json", "pnpm-lock.yaml"],
      files: [{ path: "package.json", additions: 10, deletions: 2 }, { path: "pnpm-lock.yaml", additions: 2, deletions: 1 }],
    },
    { isBot: false },
    { checks: "absent", isBot: false, mergeable: "unknown" },
    { checks: "pending", isBot: false },
  ]);
  expect(result.selected).toBeUndefined();
});

it("reads the selected PR's changed files and whether its body shows the change", async () => {
  const fixture = forgeFixture();
  Object.assign(fixture.data.repository.selected!, {
    additions: 140, deletions: 2, changedFiles: 3,
    body: "## Screenshots\n\n![After](https://github.com/user-attachments/assets/0d6e5c1a)",
    files: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { path: "apps/desktop/src/renderer/src/features/factory/FactoryWindow.tsx", additions: 120, deletions: 2 },
        { path: "docs/factory.md", additions: 20, deletions: 0 },
        { path: "bad\u0000path", additions: 0, deletions: 0 },
      ],
    },
  });
  const result = await collectFactoryProject(request, collector(fixture));
  expect(result.selected).toMatchObject({ kind: "observed", change: {
    files: [
      { path: "apps/desktop/src/renderer/src/features/factory/FactoryWindow.tsx", additions: 120, deletions: 2 },
      { path: "docs/factory.md", additions: 20, deletions: 0 },
    ],
    // GitHub counted three files and Factory kept two, so the list is incomplete.
    truncated: true, additions: 140, deletions: 2, changedFiles: 3, visualProof: true,
  } });

  const fork = forgeFixture({ headRepositoryId: "R_fork" });
  Object.assign(fork.data.repository.selected!, { files: { pageInfo: { hasNextPage: false }, nodes: [] } });
  const forked = await collectFactoryProject(request, collector(fork));
  expect(forked.selected).toMatchObject({ kind: "observed" });
  expect(forked.selected?.kind === "observed" && forked.selected.change).toBeFalsy();
});

it("counts an image or a recording in the PR body as visual proof, not a mention of an image file", () => {
  expect(hasVisualProof("![Before](https://github.com/user-attachments/assets/abc)")).toBe(true);
  expect(hasVisualProof('<img width="600" alt="After" src="https://example.com/a.png">')).toBe(true);
  expect(hasVisualProof("Recording: https://example.com/clip.mp4")).toBe(true);
  expect(hasVisualProof("Updates build/icon.png and docs/screenshots.md.")).toBe(false);
  expect(hasVisualProof("Replaces https://github.com/pwrdrvr/PwrAgent/blob/main/build/icon.png")).toBe(false);
  expect(hasVisualProof("No UI change.")).toBe(false);
  expect(hasVisualProof(undefined)).toBe(false);
});

it("compares an open PR against the live target tip even when its recorded base has not changed", async () => {
  const fixture = forgeFixture();
  fixture.data.repository.selected!.baseRef.target.oid = older;
  const evidence = readEvidence(await collectFactoryProject(request, collector(fixture)));
  expect(evidence).toMatchObject({ revision: { headOid, baseOid: older }, revisionState: "base_changed" });
  expect(evidence.assessment).toBeUndefined();
});

it("resolves repository ownership from the registered project", async () => {
  const fixture = forgeFixture();
  fixture.data.repository.nameWithOwner = "AnotherTeam/Synthetic";
  const ports = {
    ...collector(fixture),
    resolveProject: vi.fn(async () => ({ path: "/synthetic/project", origin: { ...remote, owner: "AnotherTeam" } })),
  };
  const result = await collectFactoryProject(request, ports);
  expect(result.repository.owner).toBe("AnotherTeam");
  expect(ports.github).toHaveBeenCalledTimes(1);
});

it("carries a failing rollup and blocked review into the advisory evidence even when another test passed", async () => {
  const result = await collectFactoryProject(request, collector(forgeFixture({
    checks: [check(), { ...check("FAILURE"), name: "upgrade" }], checkRollup: "FAILURE",
    reviews: [review("CHANGES_REQUESTED")],
  })));
  const packet = readEvidence(result).assessment;
  expect(packet?.evidence).toEqual(expect.arrayContaining([
    expect.objectContaining({ observation: expect.stringMatching(/failed/i) }),
    expect.objectContaining({ observation: expect.stringMatching(/blocked/i) }),
  ]));
  expect(factoryEvidenceProblem(packet)).toBeUndefined();
});

it("distinguishes empty, failed, skipped, incomplete and conflicting CI receipts", async () => {
  const examples = [
    { checks: [], checkRollup: "SUCCESS", ci: "absent" },
    { checks: [check("FAILURE")], checkRollup: "FAILURE", ci: "failed" },
    { checks: [check("SKIPPED")], checkRollup: "SUCCESS", ci: "inconclusive" },
    { checks: [check()], truncated: true, ci: "inconclusive" },
    { checks: [check(), check("FAILURE")], ci: "conflict" },
    { checkHead: older, ci: "inconclusive" },
    { suites: [{ status: "QUEUED", workflowRun: { id: "run" } }], ci: "pending" },
    { suites: [{ status: "QUEUED", workflowRun: null }], ci: "passed" },
    { suitesTruncated: true, ci: "inconclusive" },
  ];
  for (const { ci, ...example } of examples) {
    const evidence = readEvidence(await collectFactoryProject(request, collector(forgeFixture(example))));
    expect(evidence.ci).toBe(ci);
    expect(evidence.candidate.kind).toBe("none");
  }
});

it("does not treat an old review or stale cache as evidence for the selected revision", async () => {
  const fixture = forgeFixture({ actualBase: older, reviews: [review("APPROVED", older)] });
  const ports = {
    ...collector(fixture),
    cachedStatuses: statusForSelected({ headSha: headOid, baseSha: baseOid, checkState: "passing" }, 99_999),
  };
  const evidence = readEvidence(await collectFactoryProject(request, ports));
  expect(evidence).toMatchObject({ revisionState: "base_changed", review: "stale_head" });
  expect(evidence.receipts).toContainEqual(expect.objectContaining({ source: "owner_pr_status", status: "stale_base" }));
  expect(evidence.assessment).toBeUndefined();
});

it("distinguishes current contradictory receipts from an expired cache observation", async () => {
  const ports = collector(forgeFixture({ reviews: [review("APPROVED"), review("CHANGES_REQUESTED")] }));
  const pr = { headSha: headOid, baseSha: baseOid, checkState: "failing" as const };
  const conflicting = readEvidence(await collectFactoryProject(request, {
    ...ports, cachedStatuses: statusForSelected(pr, 100_000),
  }));
  expect(conflicting).toMatchObject({ ci: "conflict", review: "conflict" });
  expect(conflicting.receipts).toContainEqual(expect.objectContaining({ source: "owner_pr_status", status: "conflict" }));
  const expired = readEvidence(await collectFactoryProject(request, {
    ...ports, cachedStatuses: statusForSelected(pr, 1),
  }));
  expect(expired.ci).toBe("passed");
  expect(expired.receipts).toContainEqual(expect.objectContaining({ source: "owner_pr_status", status: "stale" }));
});

it("refuses a different immutable repo and withholds evidence for forks and missing PRs", async () => {
  await expect(collectFactoryProject({
    ...request, selection: { ...request.selection, repositoryId: "R_replacement" },
  }, collector())).rejects.toThrow("could not be confirmed");
  const fork = readEvidence(await collectFactoryProject(request, collector(forgeFixture({ headRepositoryId: "R_other" }))));
  expect(fork).toMatchObject({ revisionState: "outside_scope", ci: "absent", review: "absent" });
  expect(fork.revision).toBeUndefined();
  expect(fork.assessment).toBeUndefined();
  const missing = await collectFactoryProject(request, collector(forgeFixture({ selected: false })));
  expect(missing.selected).toEqual({ kind: "absent" });
});

it("binds evidence and the advisory packet to exactly the observed head/base pair", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), async (moveHead, moveBase, reverse) => {
    const actualHead = moveHead ? older : headOid;
    const actualBase = moveBase ? older : baseOid;
    const checks = [check(), { ...check(), name: "lint" }];
    const fixture = forgeFixture({ actualHead, actualBase, checks: reverse ? checks.toReversed() : checks });
    const evidence = readEvidence(await collectFactoryProject(request, collector(fixture)));
    const oracle = moveHead ? moveBase ? "head_and_base_changed" : "head_changed" : moveBase ? "base_changed" : "current";
    expect(evidence.revisionState).toBe(oracle);
    expect(evidence.revision).toEqual({ headOid: actualHead, baseOid: actualBase });
    expect(evidence.assessment !== undefined).toBe(!moveHead && !moveBase);
    const baseline = readEvidence(await collectFactoryProject(request, collector(forgeFixture({ actualHead, actualBase, checks }))));
    expect(evidence.digest).toBe(baseline.digest);
  }), { seed: 41073, numRuns: 5 });
});

it.each([25, 50, 100])("reads one bounded page and one selected PR at a project size of %s", async (history) => {
  const fixture = forgeFixture({ history });
  const rows = fixture.data.repository.pullRequests.nodes;
  Object.assign(rows[0]!, { headRefOid: headOid, baseRefOid: older, baseRef: { target: { oid: baseOid } } });
  Object.assign(rows[1]!, { headRefOid: headOid, baseRefOid: older });
  Object.assign(rows[2]!, { headRepository: { id: "R_fork" }, headRefOid: headOid, baseRef: { target: { oid: baseOid } } });
  const ports = collector(fixture);
  const result = await collectFactoryProject(request, ports);
  expect(result.pullRequests).toHaveLength(25);
  expect(result.truncated).toBe(history > 25);
  expect(result.pullRequests[0]?.revision).toEqual({ headOid, baseOid });
  expect(result.pullRequests[1]?.revision).toBeNull();
  expect(result.pullRequests[2]?.revision).toBeUndefined();
  expect(ports.github).toHaveBeenCalledTimes(1);
  expect(ports.github).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    body: expect.objectContaining({
      query: expect.stringContaining("headRefOid baseRefOid baseRef { target { oid } }"),
    }),
  }));
  expect(ports.resolveProject).toHaveBeenCalledTimes(1);
  expect(ports.cachedStatuses).toHaveBeenCalledTimes(1);
});

it("accepts only a selected-PR NOT_FOUND partial response through ForgeCiClient", async () => {
  const missing = forgeFixture({ selected: false });
  const error = { type: "NOT_FOUND", path: ["repository", "selected"], message: "Could not resolve pull request" };
  const fetcher = vi.fn<typeof fetch>();
  const client = new ForgeCiClient({
    gitlab: {} as never, enabled: () => true, takeToken: () => true, fetch: fetcher, githubToken: async () => "synthetic-token",
  });
  const read = () => collectFactoryProject(request, { ...collector(), github: client.requestGithub.bind(client) });
  for (const errors of [
    [{ ...error, type: "FORBIDDEN" }],
    [{ ...error, path: ["repository"] }],
    [{ ...error, path: ["repository", "selected", "commits"] }],
    [error, { ...error, path: ["repository", "pullRequests"] }],
  ]) {
    fetcher.mockResolvedValueOnce(Response.json({ ...missing, errors }));
    await expect(read()).rejects.toThrow("GitHub GraphQL refused");
  }
  fetcher.mockResolvedValueOnce(Response.json({ ...forgeFixture(), errors: [error] }));
  await expect(read()).rejects.toThrow("GitHub GraphQL refused");
  const partial = (repository: object) => Response.json({ data: { repository }, errors: [error] });
  fetcher.mockResolvedValueOnce(partial({ ...missing.data.repository, id: "incorrect-repository" }));
  await expect(read()).rejects.toThrow("could not be confirmed");
  fetcher.mockResolvedValueOnce(partial({ ...missing.data.repository, pullRequests: null }));
  await expect(read()).rejects.toThrow("invalid project PR list");
  fetcher.mockResolvedValueOnce(Response.json({ ...missing, errors: [error] }));
  await expect(read()).resolves.toMatchObject({ inventory: "observed", selected: { kind: "absent" } });
});

it("qualifies review coverage when GitHub has earlier opinionated reviews", async () => {
  for (const state of [undefined, "CHANGES_REQUESTED"]) {
    const ports = collector(forgeFixture({ reviews: state ? [review(state)] : [], reviewsTruncated: true }));
    const evidence = readEvidence(await collectFactoryProject(request, ports));
    expect.soft(ports.github.mock.calls[0]).toEqual([
      expect.anything(),
      expect.objectContaining({ body: expect.objectContaining({ query: expect.stringContaining("hasPreviousPage") }) }),
    ]);
    expect.soft(evidence).toMatchObject({ reviewCoverage: "incomplete", review: state ? "blocked" : "inconclusive" });
    expect(ports.github).toHaveBeenCalledOnce();
  }
});

it.each([64, 65, 128, 256])("distinguishes a missing required check from the unread tail of %s contexts", async (count) => {
  const checks = Array.from({ length: count }, (_, i) => ({ ...check(), name: i === 64 ? "build" : `extra-${i}` }));
  const ports = collector(forgeFixture({ checks: checks.slice(0, 64), truncated: count > 64 }));
  const evidence = readEvidence(await collectFactoryProject(request, ports));
  expect(ports.github).toHaveBeenCalledOnce();
  expect(evidence.receipts.find(({ required, name }) => required && name === "build")?.status)
    .toBe(count > 64 ? "inconclusive" : "absent");
});

it("treats live ERROR and FAILURE as conflicting with a fresh passing cache for the same revision", async () => {
  for (const checkRollup of ["FAILURE", "ERROR"]) {
    const evidence = readEvidence(await collectFactoryProject(request, {
      ...collector(forgeFixture({ checkRollup })),
      cachedStatuses: statusForSelected({ headSha: headOid, baseSha: baseOid, checkState: "passing" }, 100_000),
    }));
    expect(evidence.ci).toBe("conflict");
  }
});

it("opens GitHub review permalinks without credentials, query, or arbitrary fragments", async () => {
  const canonical = "https://github.com/pwrdrvr/Synthetic/pull/7";
  for (const [url, expected] of [
    ["https://reader:token@github.com/pwrdrvr/Synthetic/pull/7?private=yes#pullrequestreview-123", canonical + "#pullrequestreview-123"],
    [canonical + "?private=yes#pullrequestreview-nope", canonical],
    [canonical + "#unrelated", canonical],
    ["https://example.invalid/pull/7#pullrequestreview-123", canonical],
    ["blob:" + canonical + "#pullrequestreview-123", canonical],
  ]) {
    const fixture = forgeFixture({ reviews: [review("CHANGES_REQUESTED", headOid, url)] });
    const evidence = readEvidence(await collectFactoryProject(request, collector(fixture)));
    expect.soft(evidence.receipts).toContainEqual(expect.objectContaining({ kind: "review", reference: expected }));
  }
});

it.each([25, 50, 100])("reads an off-page immutable PR once at a project size of %s", async (history) => {
  const number = history + 1;
  const fixture = forgeFixture({ history });
  Object.assign(fixture.data.repository.selected!, pull(number));
  const ports = collector(fixture);
  const result = await collectFactoryProject({ ...request, selection: { ...request.selection, number } }, ports);

  expect(result.pullRequests).toHaveLength(25);
  expect(result.pullRequests.some((pr) => pr.number === number)).toBe(false);
  expect(readEvidence(result).pullRequest.number).toBe(number);
  expect(ports.github).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
    body: expect.objectContaining({ variables: expect.objectContaining({ limit: 25, number }) }),
  }));
  expect(ports.resolveProject).toHaveBeenCalledTimes(1);
  expect(ports.cachedStatuses).toHaveBeenCalledTimes(1);
});
