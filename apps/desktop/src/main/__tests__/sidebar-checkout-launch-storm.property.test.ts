import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import * as gitExecutable from "../app-server/git-executable";
import {
  SidebarCheckoutLaunchBudget,
  type CheckoutPathClass,
  type StackCheckoutOperation,
} from "../git-info/sidebar-checkout-launch-budget";
import { PR_METADATA_PRIORITY } from "../pr-status/pr-metadata-process";
import { StackReader, StackReadObservation } from "../stacks/stack-reader";
import * as isolatedGit from "./helpers/isolated-git";

const { isolateProcessGitEnvironment, runIsolatedGitSync } = isolatedGit;
const git = (cwd: string, ...args: string[]) => runIsolatedGitSync(cwd, args).trim();
const fixtureGit = async (signal: AbortSignal, cwd: string, ...args: string[]) => {
  signal.throwIfAborted();
  const { stdout } = await isolatedGit.runIsolatedGit(cwd, args);
  signal.throwIfAborted();
  return stdout.trim();
};
const gitConfigPath = (filePath: string) => filePath.split(path.sep).join("/");
const runRealGit = gitExecutable.runGitCommand;

async function initRepo(cwd: string, signal: AbortSignal) {
  await fixtureGit(signal, cwd, "init", "-q", "-b", "main");
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  await fixtureGit(signal, cwd, ...identity, "commit", "--allow-empty", "-q", "-m", "trunk");
  const [trunk, tree] = (await fixtureGit(signal, cwd, "rev-parse", "HEAD", "HEAD^{tree}")).split(/\r?\n/);
  const head = await fixtureGit(signal, cwd, ...identity, "commit-tree", tree!, "-p", trunk!, "-m", "topic");
  return { trunk: trunk!, head };
}

async function writeCatalog(primary: string, name: string, { trunk, head }: Awaited<ReturnType<typeof initRepo>>): Promise<void> {
  await writeFile(path.join(primary, ".git", "gh-stack"), JSON.stringify({
    schemaVersion: 1,
    repository: `github.com:fixture/${name}`,
    stacks: [{
      trunk: { branch: "main", head: trunk },
      branches: [{ branch: "topic", head, base: trunk }],
    }],
  }));
}

function threadRow(cwd: string, id: string, branch = "main", prs?: PrSummary[]): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "explicit",
    gitBranch: branch,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: cwd, path: cwd, kind: "local", label: id }],
    ...(prs ? { prs } : {}),
  };
}

type LaunchRecord = {
  cwd: string;
  verb: string;
  operation: StackCheckoutOperation;
  pathClass: CheckoutPathClass;
};

function recordStackCheckoutLaunches() {
  const records: LaunchRecord[] = [];
  const allRecords: LaunchRecord[] = [];
  const spy = vi.spyOn(gitExecutable, "runGitCommand");
  spy.mockImplementation(async (cwd, args, options, schedule) => {
    if (options?.purpose === "stack-checkout") {
      const record: LaunchRecord = {
        cwd,
        verb: args[0] ?? "",
        operation: options.stackCheckoutOperation ?? "discovery",
        pathClass: options.checkoutPathClass ?? "unclassified",
      };
      allRecords.push(record);
      if (options.stackCheckoutSource === "sidebar") records.push(record);
    }
    return await runRealGit(cwd, args, options, schedule);
  });
  return {
    records,
    allRecords,
    clear: () => {
      records.length = 0;
      allRecords.length = 0;
    },
    restore: () => { spy.mockRestore(); },
  };
}

function summarizeRecords(records: readonly LaunchRecord[]) {
  return {
    total: records.length,
    discovery: records.filter((r) => r.operation === "discovery").length,
    discoveryRoot: records.filter((r) => r.operation === "discovery" && r.pathClass === "root").length,
    rosterConfig: records.filter((r) => r.operation === "roster-config").length,
    rosterList: records.filter((r) => r.operation === "roster-list").length,
    rosterRecheck: records.filter((r) => r.operation === "roster-recheck").length,
    unclassified: records.filter((r) => r.pathClass === "unclassified").length,
  };
}

type RepoFixture = {
  name: string;
  primary: string;
  worktrees: string[];
  rows: NavigationThreadSummary[];
};

async function createMultiRepoFleet(sandbox: string, repoCount: number, worktreesPerRepo: number, signal: AbortSignal) {
  const home = path.join(sandbox, "home");
  const xdg = path.join(sandbox, "xdg");
  await mkdir(home);
  await mkdir(xdg);
  // Independent repositories can seed in parallel. Within each repository Git
  // worktree registration stays sequential because those commands share refs.
  const seeded = await Promise.allSettled(Array.from({ length: repoCount }, async (_, r): Promise<RepoFixture> => {
    const name = `repo-${r}`;
    const primary = path.join(sandbox, `${name}-primary`);
    await mkdir(primary);
    const catalog = await initRepo(primary, signal);
    await writeCatalog(primary, name, catalog);
    const worktrees: string[] = [];
    for (let w = 0; w < worktreesPerRepo; w++) {
      const wtPath = path.join(sandbox, `${name}-wt-${String(w).padStart(2, "0")}`);
      const branch = w === 0 ? "topic" : `wt-${w}`;
      // The trees are empty. Exercise real linked checkouts without running
      // the checkout/reset machinery for each fixture worktree.
      await fixtureGit(signal, primary, "worktree", "add", "-q", "--no-checkout", "-b", branch, wtPath, w === 0 ? catalog.head : catalog.trunk);
      worktrees.push(wtPath);
    }
    const rows = [
      threadRow(primary, `${name}-primary`, "main"),
      ...worktrees.map((wt, w) => threadRow(wt, `${name}-wt-${w}`, w === 0 ? "topic" : `wt-${w}`)),
    ];
    return { name, primary, worktrees, rows };
  }));
  signal.throwIfAborted();
  const repos = seeded.map((repo) => {
    if (repo.status === "rejected") throw repo.reason;
    return repo.value;
  });
  return {
    sandbox,
    home,
    xdg,
    repos,
    allRows: repos.flatMap((repo) => repo.rows),
  };
}

function startMultiRepoFleet(repoCount: number, worktreesPerRepo: number, testSignal?: AbortSignal) {
  const controller = new AbortController();
  const signal = testSignal ? AbortSignal.any([testSignal, controller.signal]) : controller.signal;
  let root: string | undefined;
  const ready = (async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pwragent-sidebar-storm-"));
    return await createMultiRepoFleet(await realpath(root), repoCount, worktreesPerRepo, signal);
  })();
  return {
    ready,
    async cleanup() {
      controller.abort();
      // Let in-flight Git commands exit before deleting their working dirs.
      await Promise.allSettled([ready]);
      if (root) await rm(root, { recursive: true, force: true });
    },
  };
}

async function createTestFleet(worktreesPerRepo: number, signal: AbortSignal) {
  const fleet = startMultiRepoFleet(1, worktreesPerRepo, signal);
  onTestFinished(fleet.cleanup);
  const ready = await fleet.ready;
  signal.throwIfAborted();
  return ready;
}

it("keeps a canceled fleet owned until the last setup command exits", async () => {
  const started = Promise.withResolvers<string>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseLast = Promise.withResolvers<void>();
  const run = vi.spyOn(isolatedGit, "runIsolatedGit")
    .mockImplementationOnce(async () => {
      await releaseFirst.promise;
      return { stdout: "", stderr: "" };
    })
    .mockImplementationOnce(async (cwd) => {
      started.resolve(path.dirname(cwd));
      await releaseLast.promise;
      return { stdout: "", stderr: "" };
    });
  const controller = new AbortController();
  const deadline = new Error("controlled setup deadline");
  const fleet = startMultiRepoFleet(2, 1, controller.signal);
  const outcome = fleet.ready.catch((error: unknown) => error);
  onTestFinished(async () => {
    releaseFirst.resolve();
    releaseLast.resolve();
    await fleet.cleanup();
    run.mockRestore();
  });

  const root = await started.promise;
  controller.abort(deadline);
  const cleanup = fleet.cleanup();
  releaseFirst.resolve();
  expect((await stat(root)).isDirectory()).toBe(true);
  releaseLast.resolve();

  expect(await outcome).toBe(deadline);
  await cleanup;
  expect(run).toHaveBeenCalledTimes(2);
  await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

describe("sidebar stack-checkout Git launch storm regressions and scaling model", () => {
  let largeFleet: ReturnType<typeof startMultiRepoFleet> | undefined;
  let generatedFleet: ReturnType<typeof startMultiRepoFleet> | undefined;
  let activeFixtureWork: Promise<unknown> | undefined;

  // Register the linked worktrees before measuring the sidebar observations.
  // Every observation below still runs against real Git with a fresh reader.
  beforeAll(async () => {
    largeFleet = startMultiRepoFleet(3, 10);
    await largeFleet.ready;
  });
  beforeAll(async () => {
    generatedFleet = startMultiRepoFleet(2, 5);
    await generatedFleet.ready;
  });
  afterAll(async () => {
    await Promise.all([largeFleet?.cleanup(), generatedFleet?.cleanup()]);
  });

  afterEach(async () => {
    // A test deadline can reject before a replay or checkout replacement has
    // unwound. Keep the isolated Git environment until the work settles.
    if (activeFixtureWork) {
      await Promise.allSettled([activeFixtureWork]);
      activeFixtureWork = undefined;
    }
    vi.unstubAllEnvs();
  });

  // Pinned counterexamples 1-4: 3 repos x 10 worktrees (33 roots) warm sidebar
  // passes under declined rosters (depth-3 nested includes + multiline [alias]),
  // harmless .git/config edits, subset/selected-detail flips, PR attachment
  // aliases, TTL expiry waves, and single-worktree HEAD moves.
  it("keeps warm sidebar observations bounded across 3 repos x 10 worktrees under declined rosters, config edits, subset flips, nested includes, and TTL waves", async ({ signal }) => {
    const fleet = await largeFleet!.ready;
    signal.throwIfAborted();
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    vi.stubEnv("XDG_CONFIG_HOME", fleet.xdg);

    // Depth-3 nested include under `onbranch:topic` (declines roster admission)
    // plus a multiline `[alias]` shell snippet whose continuation line starts with `[`.
    const level1 = path.join(fleet.home, ".gitconfig-l1");
    const level2 = path.join(fleet.home, ".gitconfig-l2");
    const level3 = path.join(fleet.home, ".gitconfig-l3");
    await writeFile(level3, "[user]\n\tname = Level3\n");
    await writeFile(level2, `[include]\n\tpath = ${gitConfigPath(level3)}\n`);
    await writeFile(level1, `[include]\n\tpath = ${gitConfigPath(level2)}\n`);
    await writeFile(
      path.join(fleet.home, ".gitconfig"),
      [
        "[alias]",
        '\tcheck = "!sh -c \\"true \\',
        '[ -d . ] && echo ok\\""',
        '[includeIf "onbranch:topic"]',
        `\tpath = ${gitConfigPath(level1)}`,
        "",
      ].join("\n"),
    );

    // Attach a PR whose `linkedDirectoryPaths` references a subdirectory of a
    // declined-roster worktree so `resolveAttachmentCheckouts` exercises caching.
    const wtSubdir = path.join(fleet.repos[0]!.worktrees[0]!, "nested-dir");
    await mkdir(wtSubdir);
    const attachedPr: PrSummary = {
      number: 7,
      provider: "github.com",
      org: "fixture",
      repo: "repo-0",
      lifecycleState: "open",
      state: "passing",
      headRefName: "topic",
      baseRefName: "main",
      url: "https://github.com/fixture/repo-0/pull/7",
      linkedDirectoryPaths: [wtSubdir],
    };
    const allRows = fleet.allRows.map((entry) =>
      entry.id === "repo-0-wt-0" ? { ...entry, prs: [attachedPr] } : entry,
    );

    let now = 1_000;
    const reader = new StackReader(() => now);
    const recorder = recordStackCheckoutLaunches();
    onTestFinished(recorder.restore);

    const runSidebar = async (rows = allRows, backend: "all" | "codex" = "all") => {
      recorder.clear();
      const result = await reader.read(
        rows,
        [],
        undefined,
        undefined,
        new StackReadObservation({ signal }, { source: "sidebar", backend }),
      );
      return { result, counts: summarizeRecords(recorder.records) };
    };

    // Cold startup pass warms the shared StackReader caches.
    const cold = await reader.read(
      allRows,
      [],
      undefined,
      undefined,
      new StackReadObservation({ signal }, { source: "owner-navigation" }),
    );
    expect(cold.stacks).toHaveLength(3);
    expect(cold.stacks.map((s) => s.layers[0]?.thread?.key)).toEqual([
      "codex:repo-0-wt-0",
      "codex:repo-1-wt-0",
      "codex:repo-2-wt-0",
    ]);

    // Counterexample 1: warm steady-state pass (including depth-3 nested include,
    // multiline [alias], and PR attachment subdir) must launch 0 Git commands.
    // Pre-fix: 33 launches (30 discovery + 3 roster-config), tripping capacity=32.
    now += 2_000;
    const warmSteady = await runSidebar();
    expect(warmSteady.result.stacks.map((s) => s.layers[0]?.thread?.key)).toEqual([
      "codex:repo-0-wt-0",
      "codex:repo-1-wt-0",
      "codex:repo-2-wt-0",
    ]);
    expect(recorder.records).toEqual([]);
    expect(warmSteady.counts.total).toBe(0);

    // Counterexample 2: harmless `.git/config` branch-tracking updates across all 3
    // repos must NOT re-discover any of the 30 linked worktrees.
    // Pre-fix: 36 launches (33 discovery + 3 roster-config), tripping capacity=32.
    now += 2_000;
    for (const repo of fleet.repos) {
      git(repo.primary, "config", "branch.wt-1.description", "tracked-branch");
    }
    const afterRepoConfig = await runSidebar();
    expect(afterRepoConfig.result.stacks.map((s) => s.layers[0]?.thread?.key)).toEqual([
      "codex:repo-0-wt-0",
      "codex:repo-1-wt-0",
      "codex:repo-2-wt-0",
    ]);
    expect(afterRepoConfig.counts.rosterConfig).toBe(3);
    const linkedWorktrees = new Set(fleet.repos.flatMap((repo) => repo.worktrees));
    expect(recorder.records.filter((r) => r.operation === "discovery" && linkedWorktrees.has(r.cwd))).toEqual([]);
    expect(afterRepoConfig.counts.discoveryRoot).toBeLessThanOrEqual(3);
    expect(afterRepoConfig.counts.total).toBeLessThanOrEqual(7);

    // Counterexample 3: narrow single-backend pass (<5 worktrees/repo) and a
    // selected-detail pass interleaved with `backend=all` must not thrash cache keys.
    // Pre-fix: 12 launches (9 discovery + 3 roster-config) on the return to `all`.
    now += 2_000;
    const subsetRows = fleet.repos.flatMap((repo) => repo.rows.slice(0, 4));
    const subset = await runSidebar(subsetRows, "codex");
    expect(recorder.records).toEqual([]);
    expect(subset.counts.total).toBe(0);
    now += 500;
    await reader.read(
      subsetRows,
      [],
      undefined,
      undefined,
      new StackReadObservation(
        { signal, priority: () => PR_METADATA_PRIORITY.selected },
        { source: "selected-detail" },
      ),
    );
    now += 500;
    const afterFlip = await runSidebar();
    expect(recorder.records).toEqual([]);
    expect(afterFlip.counts.total).toBe(0);

    // Single-worktree branch switch while fresh invalidates only that worktree.
    now += 1_000;
    const movedWt = fleet.repos[1]!.worktrees[0]!;
    git(movedWt, "checkout", "-q", "-b", "other-branch");
    const afterHeadMove = await runSidebar();
    expect(afterHeadMove.result.stacks[1]?.layers[0]?.thread).toBeUndefined();
    expect(afterHeadMove.counts.total).toBeLessThanOrEqual(2);

    // Counterexample 4: synchronized 30s TTL expiry across all 3 repos + 30 worktrees
    // must stay strictly within `backgroundTtlRevalidationBudget` (16 total) per pass.
    // Pre-fix: 21 launches (3 unbudgeted seeds + 3 unbudgeted roster-config + 15 TTL).
    now += 35_000;
    const afterTtl1 = await runSidebar();
    expect(afterTtl1.result.stacks).toHaveLength(3);
    expect(afterTtl1.counts.total).toBeLessThanOrEqual(16);
  });

    // Soundness oracle: nested depth-3 include corruption/restoration, narrow-pass
    // sibling invalidation (Finding 1), PR attachment subdirectory invalidation
    // (Finding 2), narrow-pass cachedRoster TTL expiry (Finding 6), and repo
    // `.git/config` corruption must all invalidate immediately and match live Git.
  it("invalidates cached declined-roster checkouts immediately on nested include, narrow-pass siblings, attachment subdirs, expired roster TTL, and repo config corruption", async ({ signal }) => {
    const fleet = await createTestFleet(6, signal);
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    vi.stubEnv("XDG_CONFIG_HOME", fleet.xdg);

    const level1 = path.join(fleet.home, ".gitconfig-l1");
    const level2 = path.join(fleet.home, ".gitconfig-l2");
    const level3 = path.join(fleet.home, ".gitconfig-l3");
    await writeFile(level3, "[user]\n\tname = Level3\n");
    await writeFile(level2, `[include]\n\tpath = ${gitConfigPath(level3)}\n`);
    await writeFile(level1, `[include]\n\tpath = ${gitConfigPath(level2)}\n`);
    await writeFile(
      path.join(fleet.home, ".gitconfig"),
      `[includeIf "onbranch:topic"]\n\tpath = ${gitConfigPath(level1)}\n`,
    );

    const wt0Subdir = path.join(fleet.repos[0]!.worktrees[0]!, "nested-dir");
    await mkdir(wt0Subdir);
    const attachedPr: PrSummary = {
      number: 11,
      provider: "github.com",
      org: "fixture",
      repo: "repo-0",
      lifecycleState: "open",
      state: "passing",
      headRefName: "topic",
      baseRefName: "main",
      url: "https://github.com/fixture/repo-0/pull/11",
      linkedDirectoryPaths: [wt0Subdir],
    };
    const allRows = fleet.allRows.map((entry) =>
      entry.id === "repo-0-wt-0" ? { ...entry, prs: [attachedPr] } : entry,
    );
    // Narrow subset (<5 worktrees -> checkRegistration === false) ordered so a
    // non-topic sibling runs BEFORE `wt-0` (Finding 1 regression).
    const narrowRows = [
      allRows.find((entry) => entry.id === "repo-0-wt-1")!,
      allRows.find((entry) => entry.id === "repo-0-wt-0")!,
    ];

    let now = 1_000;
    const reader = new StackReader(() => now, 3);
    signal.throwIfAborted();
    const recorder = recordStackCheckoutLaunches();
    onTestFinished(recorder.restore);
    const readSidebar = async (rows = allRows, backend: "all" | "codex" = "all") => {
      recorder.clear();
      const result = await reader.read(
        rows,
        [],
        undefined,
        undefined,
        new StackReadObservation({ signal }, { source: "sidebar", backend }),
      );
      return { result, counts: summarizeRecords(recorder.records) };
    };

    // Cold pass warms the shared StackReader caches.
    const cold = await reader.read(
      allRows,
      [],
      undefined,
      undefined,
      new StackReadObservation({ signal }, { source: "owner-navigation" }),
    );
    expect(cold.stacks[0]?.layers[0]?.thread?.key).toBe("codex:repo-0-wt-0");

    // Warm attachment subdir hit must stay at 0 launches while external config is unchanged.
    now += 1_000;
    expect((await readSidebar()).counts.total).toBe(0);

    // Finding 1 & Finding 2: corrupt 3rd-level nested include target without touching
    // ~/.gitconfig. First visit a narrow pass where `wt-1` invalidates `cachedRosters`
    // before sibling `wt-0` runs: `wt-0` MUST NOT falsely match raw `before.version`,
    // and `wt0Subdir` (attachment fallback) MUST NOT stay cached with infinite TTL!
    now += 1_000;
    const brokenNarrow = await readSidebar(narrowRows, "codex");
    expect(brokenNarrow.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:repo-0-wt-0");
    await writeFile(level3, "[broken nested target\n");
    now += 500;
    const afterCorruptNarrow = await readSidebar(narrowRows, "codex");
    expect(afterCorruptNarrow.result.stacks[0]?.layers[0]?.thread).toBeUndefined();

    // Wide pass while corrupted must also agree with live Git and clear stale entries
    // even if `readEffectiveConfig` fails; subsequent narrow pass must not hit stale cache.
    const brokenNested = await readSidebar();
    const freshBroken = await new StackReader().read(allRows, []);
    expect(brokenNested.result.stacks[0]?.layers[0]?.thread?.key).toBe(freshBroken.stacks[0]?.layers[0]?.thread?.key);
    expect(brokenNested.result.stacks[0]?.layers[0]?.thread).toBeUndefined();
    const narrowAfterWideBroken = await readSidebar(narrowRows, "codex");
    expect(narrowAfterWideBroken.result.stacks[0]?.layers[0]?.thread).toBeUndefined();

    // Restore nested include target -> binding returns immediately.
    now += 1_000;
    await writeFile(level3, "[user]\n\tname = Level3\n");
    expect((await readSidebar()).result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:repo-0-wt-0");

    // Finding 6: past the 30s cachedRoster TTL, a narrow pass must NOT reuse the
    // expired cachedRoster to extend declined-roster entries indefinitely.
    now += 35_000;
    const expiredNarrow = await readSidebar(narrowRows, "codex");
    expect(expiredNarrow.counts.discovery).toBeGreaterThanOrEqual(2);

    // Re-warm wide pass, then verify TTL rotation with budget=3 caps every pass
    // at <= 3 launches and settles to 0 once all entries have rotated.
    now += 1_000;
    await readSidebar();
    now += 35_000;
    for (let pass = 0; pass < 3; pass++) {
      const rotated = await readSidebar();
      expect(rotated.counts.total).toBeLessThanOrEqual(3);
      now += 1_000;
    }
    expect((await readSidebar()).counts.total).toBe(0);

    // Corrupt repo `.git/config` directly -> must invalidate immediately despite
    // harmless-edit caching.
    now += 1_000;
    const repoConfigPath = path.join(fleet.repos[0]!.primary, ".git", "config");
    await writeFile(repoConfigPath, "[broken repo config\n");
    const brokenRepo = await readSidebar();
    expect(brokenRepo.result.stacks[0]?.layers[0]?.thread).toBeUndefined();
  });

  // Pinned counterexample 5: common `includeIf "gitdir:~/..."` and ancestor
  // `gitdir:/.../` patterns accept the roster (0 warm launches, no recheck spawns),
  // while worktree-specific `gitdir:<adminPrefix>/<wt>` still declines soundly.
  it("accepts rosters under uniform gitdir:~/ and ancestor gitdir:/ patterns while declining worktree-specific gitdir includes", async ({ signal }) => {
    const fleet = await createTestFleet(6, signal);
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    vi.stubEnv("XDG_CONFIG_HOME", fleet.xdg);

    const repo = fleet.repos[0]!;
    const ancestorPrefix = `${path.dirname(repo.primary).split(path.sep).join("/")}/`;
    await writeFile(path.join(fleet.home, ".gitconfig-shared"), "[user]\n\tname = Shared\n");
    await writeFile(
      path.join(fleet.home, ".gitconfig"),
      [
        '[includeIf "gitdir:~/unrelated/"]',
        "\tpath = ~/.gitconfig-shared",
        `[includeIf "gitdir:${ancestorPrefix}"]`,
        "\tpath = ~/.gitconfig-shared",
        "",
      ].join("\n"),
    );

    let now = 1_000;
    const reader = new StackReader(() => now);
    signal.throwIfAborted();
    const recorder = recordStackCheckoutLaunches();
    onTestFinished(recorder.restore);

    const runSidebar = async () => {
      recorder.clear();
      const result = await reader.read(
        fleet.allRows,
        [],
        undefined,
        undefined,
        new StackReadObservation({ signal }, { source: "sidebar", backend: "all" }),
      );
      return { result, counts: summarizeRecords(recorder.records) };
    };

    // Cold pass accepts the roster (runs roster-list, only 1 seed + 1 primary discovery, 0 roster-recheck).
    const cold = await runSidebar();
    expect(cold.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:repo-0-wt-0");
    expect(cold.counts.rosterList).toBe(1);
    expect(cold.counts.rosterRecheck).toBe(0);
    expect(cold.counts.discovery).toBeLessThanOrEqual(2);

    // Warm pass hits the cached accepted roster with 0 Git launches.
    now += 2_000;
    const warm = await runSidebar();
    expect(warm.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:repo-0-wt-0");
    expect(warm.counts.total).toBe(0);

    // Worktree-specific `gitdir:` pointing to wt-0's admin dir with broken config
    // must immediately decline the roster and agree with live Git.
    const wt0Admin = (await realpath(git(repo.worktrees[0]!, "rev-parse", "--absolute-git-dir"))).split(path.sep).join("/");
    await writeFile(path.join(fleet.home, "broken.gitconfig"), "[broken\n");
    await writeFile(
      path.join(fleet.home, ".gitconfig"),
      `[includeIf "gitdir/i:${wt0Admin}"]\n\tpath = broken.gitconfig\n`,
    );
    now += 1_000;
    const broken = await runSidebar();
    expect(broken.result.stacks[0]?.layers[0]?.thread).toBeUndefined();
    expect(broken.counts.rosterList).toBe(0);

    // Symlinked HOME targeting a specific worktree still declines soundly.
    const symlinkHome = path.join(fleet.sandbox, "home-link");
    await symlink(path.dirname(wt0Admin), symlinkHome, "junction");
    vi.stubEnv("HOME", symlinkHome);
    vi.stubEnv("USERPROFILE", symlinkHome);
    await writeFile(
      path.join(symlinkHome, ".gitconfig"),
      `[includeIf "gitdir:~/${path.basename(wt0Admin)}"]\n\tpath = ${gitConfigPath(path.join(fleet.home, "broken.gitconfig"))}\n`,
    );
    now += 1_000;
    const symlinkBroken = await runSidebar();
    expect(symlinkBroken.result.stacks[0]?.layers[0]?.thread).toBeUndefined();
    expect(symlinkBroken.counts.rosterList).toBe(0);

    // Finding 3: restore uniform config to re-cache an accepted `ready` roster, then
    // replace its unpruned seed worktree (wt-00) with an unrelated repository. The
    // next warm pass within TTL must invalidate the cached ready roster immediately.
    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    await writeFile(
      path.join(fleet.home, ".gitconfig"),
      `[includeIf "gitdir:${ancestorPrefix}"]\n\tpath = ~/.gitconfig-shared\n`,
    );
    now += 1_000;
    const reAccepted = await runSidebar();
    expect(reAccepted.counts.rosterList).toBe(1);
    expect(reAccepted.result.stacks[0]?.layers[0]?.thread?.key).toBe("codex:repo-0-wt-0");

    const seedPath = repo.worktrees[0]!;
    await rm(seedPath, { recursive: true, force: true });
    await mkdir(seedPath);
    activeFixtureWork = initRepo(seedPath, signal);
    await activeFixtureWork;
    now += 1_000;
    const afterSeedReplaced = await runSidebar();
    expect(afterSeedReplaced.counts.rosterList).toBe(1);
    expect(afterSeedReplaced.result.stacks[0]?.layers[0]?.thread).toBeUndefined();
  });

  // Finding 5: rejected multi-unit reserved TTL claims must release their
  // reservation slot rather than permanently leaking pass budget.
  it("releases rejected multi-unit TTL reservations so remaining pass budget stays usable", () => {
    const obs = new StackReadObservation({}, { source: "sidebar", backend: "all" });
    expect(obs.reserveBackgroundTtlRevalidation("roster:a", 4)).toBe(true);
    expect(obs.claimBackgroundTtlRevalidation("cwd:1", 4, 1)).toBe(true);
    expect(obs.claimBackgroundTtlRevalidation("cwd:2", 4, 1)).toBe(true);
    // Remaining budget is 2; reserved 3-unit ready-roster claim cannot fit and must fail
    // without keeping its 1-unit reservation stuck in `reservedTtlRevalidations`.
    expect(obs.claimBackgroundTtlRevalidation("roster:a", 4, 3)).toBe(false);
    // Both remaining slots must still be claimable by 1-unit checkouts.
    expect(obs.claimBackgroundTtlRevalidation("cwd:3", 4, 1)).toBe(true);
    expect(obs.claimBackgroundTtlRevalidation("cwd:4", 4, 1)).toBe(true);
    expect(obs.claimBackgroundTtlRevalidation("cwd:5", 4, 1)).toBe(false);
  });

  type ModelStep =
    | { kind: "sidebarAll" }
    | { kind: "sidebarSubset" }
    | { kind: "selectedDetail" }
    | { kind: "advance"; ms: number }
    | { kind: "touchRepoConfig"; repoIndex: number }
    | { kind: "toggleTargetBroken" };

  type FleetFixture = Awaited<ReturnType<typeof createMultiRepoFleet>>;

  async function replaySidebarModel(
    fleet: FleetFixture,
    mode: "declined" | "accepted",
    budget: number,
    steps: readonly ModelStep[],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const targetCfg = path.join(fleet.home, ".gitconfig-topic");
    const globalCfg = path.join(fleet.home, ".gitconfig");
    const subsetRows = fleet.repos.flatMap((repo) => repo.rows.slice(0, 3));

    let targetBroken = false;
    await writeFile(targetCfg, "[user]\n\temail = topic@example.invalid\n");
    await writeFile(
      globalCfg,
      mode === "declined"
        ? `[includeIf "onbranch:topic"]\n\tpath = ${gitConfigPath(targetCfg)}\n`
        : '[includeIf "gitdir:~/unrelated/"]\n\tpath = ~/.gitconfig-topic\n',
    );

    let now = 1_000;
    let configEditCounter = 0;
    const warnings: Record<string, unknown>[] = [];
    const launchBudget = new SidebarCheckoutLaunchBudget(32, 2_000, () => now, (details) => {
      warnings.push(details);
    });
    const reader = new StackReader(() => now, budget);
    const recorder = recordStackCheckoutLaunches();

    type CacheEntryState = { expiresAt: number; invalidated: boolean; kind: "roster" | "primary" | "wt" };
    const entries = new Map<string, CacheEntryState>();
    const repoIndexForCwd = (cwd: string) =>
      fleet.repos.findIndex((repo) => repo.primary === cwd || repo.worktrees.includes(cwd));

    const applyObservedLaunches = (launched: readonly LaunchRecord[], isWidePass: boolean) => {
      const refreshed = new Set<string>();
      for (const record of launched) {
        const repoIdx = repoIndexForCwd(record.cwd);
        if (repoIdx < 0) continue;
        const repo = fleet.repos[repoIdx]!;
        if ((mode === "declined" && record.operation === "roster-config")
          || (mode === "accepted" && record.operation === "roster-list")) {
          if (isWidePass && !targetBroken) refreshed.add(`roster:${repoIdx}`);
        } else if (record.operation === "discovery") {
          if (record.cwd === repo.primary) {
            refreshed.add(`primary:${repoIdx}`);
          } else if (mode === "declined") {
            const wtKey = `wt:${record.cwd}`;
            const rosterEntry = entries.get(`roster:${repoIdx}`)!;
            if (isWidePass && !targetBroken) {
              refreshed.add(wtKey);
            } else if (!isWidePass) {
              // Narrow passes cannot reuse an invalidated or TTL-expired roster witness;
              // any worktree they rewrite will mismatch the next wide pass.
              if (targetBroken || rosterEntry.invalidated || rosterEntry.expiresAt <= now) {
                entries.get(wtKey)!.invalidated = true;
              } else {
                refreshed.add(wtKey);
              }
            }
          }
        }
      }
      for (const key of refreshed) {
        const entry = entries.get(key)!;
        entry.expiresAt = now + 30_000;
        entry.invalidated = false;
      }
      if (isWidePass && !targetBroken) {
        for (const [key, entry] of entries) {
          if (!refreshed.has(key)) entry.invalidated = false;
        }
      }
    };

    try {
      await reader.read(
        fleet.allRows,
        [],
        undefined,
        undefined,
        new StackReadObservation({ signal }, { source: "owner-navigation" }),
      );

      for (let r = 0; r < fleet.repos.length; r++) {
        entries.set(`roster:${r}`, { expiresAt: now + 30_000, invalidated: false, kind: "roster" });
        entries.set(`primary:${r}`, { expiresAt: now + 30_000, invalidated: false, kind: "primary" });
        if (mode === "declined") {
          for (const wt of fleet.repos[r]!.worktrees) {
            entries.set(`wt:${wt}`, { expiresAt: now + 30_000, invalidated: false, kind: "wt" });
          }
        }
      }

      for (const step of steps) {
        signal.throwIfAborted();
        if (step.kind === "advance") {
          now += step.ms;
          continue;
        }
        if (step.kind === "touchRepoConfig") {
          configEditCounter += 1;
          const repoIdx = step.repoIndex % fleet.repos.length;
          const repo = fleet.repos[repoIdx]!;
          git(repo.primary, "config", "branch.wt-1.description", `desc-${configEditCounter}`);
          entries.get(`roster:${repoIdx}`)!.invalidated = true;
          entries.get(`primary:${repoIdx}`)!.invalidated = true;
          continue;
        }
        if (step.kind === "toggleTargetBroken") {
          targetBroken = !targetBroken;
          await writeFile(
            targetCfg,
            targetBroken ? "[broken config\n" : "[user]\n\temail = topic@example.invalid\n",
          );
          for (const entry of entries.values()) {
            if (entry.kind === "roster" || entry.kind === "wt") entry.invalidated = true;
          }
          continue;
        }
        if (step.kind === "sidebarSubset") {
          recorder.clear();
          await reader.read(
            subsetRows,
            [],
            undefined,
            undefined,
            new StackReadObservation({ signal }, { source: "sidebar", backend: "codex" }),
          );
          applyObservedLaunches(recorder.allRecords, false);
          continue;
        }
        if (step.kind === "selectedDetail") {
          recorder.clear();
          await reader.read(
            subsetRows,
            [],
            undefined,
            undefined,
            new StackReadObservation(
              { signal, priority: () => PR_METADATA_PRIORITY.selected },
              { source: "selected-detail" },
            ),
          );
          applyObservedLaunches(recorder.allRecords, false);
          continue;
        }

        recorder.clear();
        const result = await reader.read(
          fleet.allRows,
          [],
          undefined,
          undefined,
          new StackReadObservation({ signal }, { source: "sidebar", backend: "all" }),
        );
        const counts = summarizeRecords(recorder.records);
        const expectedBound = mode === "declined" && targetBroken ? undefined : "codex:repo-0-wt-0";
        expect(result.stacks[0]?.layers[0]?.thread?.key).toBe(expectedBound);

        for (const record of recorder.records) {
          await launchBudget.run(
            record.operation,
            undefined,
            async (started) => { started(); },
            { id: 1, backend: "all" },
            undefined,
            { cwd: record.cwd, pathClass: record.pathClass },
          );
        }

        if (targetBroken) {
          // Syntactically broken included config intentionally fails closed (cannot witness
          // or cache config state), while still remaining bounded under the launch circuit.
          const maxBroken = mode === "declined"
            ? fleet.allRows.length + fleet.repos.length
            : fleet.repos.length * 4 + fleet.repos.length;
          expect(counts.total).toBeLessThanOrEqual(maxBroken);
          applyObservedLaunches(recorder.allRecords, true);
        } else {
          let invalidatedMax = 0;
          let ttlExpiredCount = 0;
          for (const entry of entries.values()) {
            if (entry.invalidated) {
              invalidatedMax += entry.kind === "roster" && mode === "accepted" ? 3 : 1;
            } else if (entry.expiresAt <= now) {
              ttlExpiredCount += 1;
            }
          }
          if (invalidatedMax === 0 && ttlExpiredCount === 0) {
            expect(counts.total).toBe(0);
          } else if (invalidatedMax === 0) {
            expect(counts.total).toBeLessThanOrEqual(budget);
          } else {
            expect(counts.total).toBeLessThanOrEqual(invalidatedMax + (ttlExpiredCount > 0 ? budget : 0));
          }
          applyObservedLaunches(recorder.allRecords, true);
        }
        expect(warnings).toEqual([]);
      }
    } finally {
      recorder.restore();
    }
  }

  // Pinned model regressions: split TTL advances across a warm hit, multi-pass TTL
  // rotation, and repeated observations across syntactically broken included config
  // followed by recovery (in both declined and accepted modes).
  it("models split TTL advances, multi-pass rotation, and broken-config fail-closed recovery accurately", async ({ signal }) => {
    const fleet = await createTestFleet(5, signal);
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    vi.stubEnv("XDG_CONFIG_HOME", fleet.xdg);

    await replaySidebarModel(fleet, "declined", 4, [
      { kind: "advance", ms: 15_000 },
      { kind: "sidebarAll" },
      { kind: "advance", ms: 15_000 },
      { kind: "sidebarAll" },
    ], signal);
    await replaySidebarModel(fleet, "declined", 4, [
      { kind: "advance", ms: 31_000 },
      { kind: "sidebarAll" },
      { kind: "sidebarAll" },
      { kind: "sidebarAll" },
      { kind: "sidebarAll" },
    ], signal);
    // Exact CI counterexample: repeated sidebarAll while included config is syntactically
    // broken fails closed, then returns to 0 warm launches once config is restored.
    for (const mode of ["declined", "accepted"] as const) {
      await replaySidebarModel(fleet, mode, 4, [
        { kind: "toggleTargetBroken" },
        { kind: "sidebarAll" },
        { kind: "sidebarAll" },
        { kind: "toggleTargetBroken" },
        { kind: "sidebarSubset" },
        { kind: "sidebarAll" },
        { kind: "sidebarAll" },
      ], signal);
    }
  });

  // Scaling & MBT state-machine property: models repeated warm sidebar observations
  // across multi-repo fleets (accepted & declined rosters, TTL waves, subset flips,
  // harmless .git/config updates, and live config edits) while asserting
  // SidebarCheckoutLaunchBudget(32, 2000) never trips on warm passes.
  it("maintains O(1)/budgeted warm launch bounds across generated sidebar observation sequences", async ({ signal }) => {
    const fleet = await generatedFleet!.ready;
    signal.throwIfAborted();
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    vi.stubEnv("XDG_CONFIG_HOME", fleet.xdg);

    const stepArb: fc.Arbitrary<ModelStep> = fc.oneof(
      fc.constant({ kind: "sidebarAll" as const }),
      fc.constant({ kind: "sidebarSubset" as const }),
      fc.constant({ kind: "selectedDetail" as const }),
      fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(2_000, 15_000, 31_000) }),
      fc.record({ kind: fc.constant("touchRepoConfig" as const), repoIndex: fc.constantFrom(0, 1) }),
      fc.constant({ kind: "toggleTargetBroken" as const }),
    );

    const scenarioArb = fc.tuple(
      fc.constantFrom("declined" as const, "accepted" as const),
      fc.integer({ min: 4, max: 6 }),
      fc.array(stepArb, { minLength: 5, maxLength: 8, size: "max" }),
    );

    activeFixtureWork = fc.assert(
      fc.asyncProperty(scenarioArb, async ([mode, budget, steps]) => {
        await replaySidebarModel(fleet, mode, budget, steps, signal);
      }),
      { numRuns: 3 },
    );
    await activeFixtureWork;
  });
});
