import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import * as gitExecutable from "../app-server/git-executable";
import {
  SidebarCheckoutLaunchBudget,
  type CheckoutPathClass,
  type StackCheckoutOperation,
} from "../git-info/sidebar-checkout-launch-budget";
import { PR_METADATA_PRIORITY } from "../pr-status/pr-metadata-process";
import { StackReader, StackReadObservation } from "../stacks/stack-reader";
import { isolateProcessGitEnvironment, runIsolatedGitSync } from "./helpers/isolated-git";

const git = (cwd: string, ...args: string[]) => runIsolatedGitSync(cwd, args).trim();
const gitConfigPath = (filePath: string) => filePath.split(path.sep).join("/");

function initRepo(cwd: string): string {
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-q", "-m", "trunk");
  git(cwd, "checkout", "-q", "-b", "topic");
  git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-q", "-m", "topic");
  git(cwd, "checkout", "-q", "main");
  return git(cwd, "rev-parse", "main");
}

async function writeCatalog(primary: string, name: string): Promise<void> {
  const trunk = git(primary, "rev-parse", "main");
  const head = git(primary, "rev-parse", "topic");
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
  const original = gitExecutable.runGitCommand;
  const spy = vi.spyOn(gitExecutable, "runGitCommand");
  spy.mockImplementation(async (cwd, args, options, schedule) => {
    if (options?.purpose === "stack-checkout" && options?.stackCheckoutSource === "sidebar") {
      records.push({
        cwd,
        verb: args[0] ?? "",
        operation: options.stackCheckoutOperation ?? "discovery",
        pathClass: options.checkoutPathClass ?? "unclassified",
      });
    }
    return await original(cwd, args, options, schedule);
  });
  return {
    records,
    clear: () => { records.length = 0; },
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

async function createMultiRepoFleet(repoCount: number, worktreesPerRepo: number) {
  const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-sidebar-storm-")));
  const home = path.join(sandbox, "home");
  const xdg = path.join(sandbox, "xdg");
  await Promise.all([mkdir(home), mkdir(xdg)]);
  const repos: RepoFixture[] = [];
  for (let r = 0; r < repoCount; r++) {
    const name = `repo-${r}`;
    const primary = path.join(sandbox, `${name}-primary`);
    await mkdir(primary);
    initRepo(primary);
    await writeCatalog(primary, name);
    const worktrees: string[] = [];
    for (let w = 0; w < worktreesPerRepo; w++) {
      const wtPath = path.join(sandbox, `${name}-wt-${String(w).padStart(2, "0")}`);
      if (w === 0) git(primary, "worktree", "add", "-q", wtPath, "topic");
      else git(primary, "worktree", "add", "-q", "-b", `wt-${w}`, wtPath);
      worktrees.push(wtPath);
    }
    const rows = [
      threadRow(primary, `${name}-primary`, "main"),
      ...worktrees.map((wt, w) => threadRow(wt, `${name}-wt-${w}`, w === 0 ? "topic" : `wt-${w}`)),
    ];
    repos.push({ name, primary, worktrees, rows });
  }
  return {
    sandbox,
    home,
    xdg,
    repos,
    allRows: repos.flatMap((repo) => repo.rows),
    cleanup: () => rm(sandbox, { recursive: true, force: true }),
  };
}

describe("sidebar stack-checkout Git launch storm regressions and scaling model", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Pinned counterexamples 1-4: 3 repos x 10 worktrees (33 roots) warm sidebar
  // passes under declined rosters (depth-3 nested includes + multiline [alias]),
  // harmless .git/config edits, subset/selected-detail flips, PR attachment
  // aliases, TTL expiry waves, and single-worktree HEAD moves.
  it("keeps warm sidebar observations bounded across 3 repos x 10 worktrees under declined rosters, config edits, subset flips, nested includes, and TTL waves", async () => {
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    const fleet = await createMultiRepoFleet(3, 10);
    onTestFinished(fleet.cleanup);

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
        new StackReadObservation({}, { source: "sidebar", backend }),
      );
      return { result, counts: summarizeRecords(recorder.records) };
    };

    // Cold startup pass warms the shared StackReader caches.
    const cold = await reader.read(
      allRows,
      [],
      undefined,
      undefined,
      new StackReadObservation({}, { source: "owner-navigation" }),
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
    expect(subset.counts.total).toBe(0);
    now += 500;
    await reader.read(
      subsetRows,
      [],
      undefined,
      undefined,
      new StackReadObservation(
        { priority: () => PR_METADATA_PRIORITY.selected },
        { source: "selected-detail" },
      ),
    );
    now += 500;
    const afterFlip = await runSidebar();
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
  it("invalidates cached declined-roster checkouts immediately on nested include, narrow-pass siblings, attachment subdirs, expired roster TTL, and repo config corruption", async () => {
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    const fleet = await createMultiRepoFleet(1, 6);
    onTestFinished(fleet.cleanup);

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
    const recorder = recordStackCheckoutLaunches();
    onTestFinished(recorder.restore);
    const readSidebar = async (rows = allRows, backend: "all" | "codex" = "all") => {
      recorder.clear();
      const result = await reader.read(
        rows,
        [],
        undefined,
        undefined,
        new StackReadObservation({}, { source: "sidebar", backend }),
      );
      return { result, counts: summarizeRecords(recorder.records) };
    };

    // Cold pass warms the shared StackReader caches.
    const cold = await reader.read(
      allRows,
      [],
      undefined,
      undefined,
      new StackReadObservation({}, { source: "owner-navigation" }),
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
  it("accepts rosters under uniform gitdir:~/ and ancestor gitdir:/ patterns while declining worktree-specific gitdir includes", async () => {
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    const fleet = await createMultiRepoFleet(1, 6);
    onTestFinished(fleet.cleanup);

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
    const recorder = recordStackCheckoutLaunches();
    onTestFinished(recorder.restore);

    const runSidebar = async () => {
      recorder.clear();
      const result = await reader.read(
        fleet.allRows,
        [],
        undefined,
        undefined,
        new StackReadObservation({}, { source: "sidebar", backend: "all" }),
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
    initRepo(seedPath);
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

  // Scaling & MBT state-machine property: models repeated warm sidebar observations
  // across multi-repo fleets (accepted & declined rosters, TTL waves, subset flips,
  // harmless .git/config updates, and live config edits) while asserting
  // SidebarCheckoutLaunchBudget(32, 2000) never trips on warm passes.
  it("maintains O(1)/budgeted warm launch bounds across generated sidebar observation sequences", async () => {
    const restoreEnv = isolateProcessGitEnvironment();
    onTestFinished(() => restoreEnv());

    const fleet = await createMultiRepoFleet(2, 5);
    onTestFinished(fleet.cleanup);

    vi.stubEnv("HOME", fleet.home);
    vi.stubEnv("USERPROFILE", fleet.home);
    vi.stubEnv("XDG_CONFIG_HOME", fleet.xdg);

    const targetCfg = path.join(fleet.home, ".gitconfig-topic");
    const globalCfg = path.join(fleet.home, ".gitconfig");
    const subsetRows = fleet.repos.flatMap((repo) => repo.rows.slice(0, 3));

    type Step =
      | { kind: "sidebarAll" }
      | { kind: "sidebarSubset" }
      | { kind: "selectedDetail" }
      | { kind: "advance"; ms: number }
      | { kind: "touchRepoConfig"; repoIndex: number }
      | { kind: "toggleTargetBroken" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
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

    const replay = async ([mode, budget, steps]: [
      "declined" | "accepted",
      number,
      Step[],
    ]) => {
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

      try {
        await reader.read(
          fleet.allRows,
          [],
          undefined,
          undefined,
          new StackReadObservation({}, { source: "owner-navigation" }),
        );

        let touchedReposSinceLastAll = 0;
        let globalConfigChangedSinceLastAll = false;
        let narrowAfterInvalidation = false;
        // Track actual TTL-bearing entries so split advances (`15s -> read -> 15s`)
        // and multi-pass TTL rotations model real cache expiration accurately.
        const totalTtlEntries = mode === "declined"
          ? fleet.repos.length + fleet.repos.reduce((sum, repo) => sum + repo.worktrees.length, 0)
          : fleet.repos.length;
        const ttlExpiries = Array.from({ length: totalTtlEntries }, () => now + 30_000);
        const advanceOldestExpired = (count: number, nextExpiry: number) => {
          let remaining = count;
          for (let index = 0; index < ttlExpiries.length && remaining > 0; index++) {
            if (ttlExpiries[index]! <= now) {
              ttlExpiries[index] = nextExpiry;
              remaining -= 1;
            }
          }
          ttlExpiries.sort((a, b) => a - b);
        };

        for (const step of steps) {
          if (step.kind === "advance") {
            now += step.ms;
            continue;
          }
          if (step.kind === "touchRepoConfig") {
            configEditCounter += 1;
            const repo = fleet.repos[step.repoIndex]!;
            git(repo.primary, "config", "branch.wt-1.description", `desc-${configEditCounter}`);
            touchedReposSinceLastAll = Math.min(fleet.repos.length, touchedReposSinceLastAll + 1);
            continue;
          }
          if (step.kind === "toggleTargetBroken") {
            targetBroken = !targetBroken;
            await writeFile(
              targetCfg,
              targetBroken ? "[broken config\n" : "[user]\n\temail = topic@example.invalid\n",
            );
            globalConfigChangedSinceLastAll = true;
            continue;
          }
          if (step.kind === "sidebarSubset") {
            if (ttlExpiries.some((expiry) => expiry <= now) || touchedReposSinceLastAll > 0 || globalConfigChangedSinceLastAll) {
              narrowAfterInvalidation = true;
            }
            recorder.clear();
            await reader.read(
              subsetRows,
              [],
              undefined,
              undefined,
              new StackReadObservation({}, { source: "sidebar", backend: "codex" }),
            );
            continue;
          }
          if (step.kind === "selectedDetail") {
            if (ttlExpiries.some((expiry) => expiry <= now) || touchedReposSinceLastAll > 0 || globalConfigChangedSinceLastAll) {
              narrowAfterInvalidation = true;
            }
            await reader.read(
              subsetRows,
              [],
              undefined,
              undefined,
              new StackReadObservation(
                { priority: () => PR_METADATA_PRIORITY.selected },
                { source: "selected-detail" },
              ),
            );
            continue;
          }

          recorder.clear();
          const result = await reader.read(
            fleet.allRows,
            [],
            undefined,
            undefined,
            new StackReadObservation({}, { source: "sidebar", backend: "all" }),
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

          const expiredCount = ttlExpiries.filter((expiry) => expiry <= now).length;
          if (!globalConfigChangedSinceLastAll && touchedReposSinceLastAll === 0 && !narrowAfterInvalidation) {
            if (expiredCount === 0) {
              expect(counts.total).toBe(0);
            } else {
              expect(counts.total).toBeLessThanOrEqual(budget);
              const refreshed = mode === "accepted" ? counts.rosterList : counts.total;
              advanceOldestExpired(refreshed, now + 30_000);
            }
          } else if (!globalConfigChangedSinceLastAll) {
            const maxExtra = touchedReposSinceLastAll * 4 + (narrowAfterInvalidation ? subsetRows.length : 0);
            expect(counts.total).toBeLessThanOrEqual(maxExtra + budget);
            const refreshed = mode === "accepted" ? counts.rosterList : counts.total;
            advanceOldestExpired(refreshed, now + 30_000);
          } else {
            ttlExpiries.fill(now + 30_000);
          }
          expect(warnings).toEqual([]);

          touchedReposSinceLastAll = 0;
          globalConfigChangedSinceLastAll = false;
          narrowAfterInvalidation = false;
        }
      } finally {
        recorder.restore();
      }
    };

    // Pinned Finding 4 regressions: split advances across a warm hit and
    // back-to-back multi-pass TTL rotation in declined mode must both model cleanly.
    await replay([
      "declined",
      4,
      [
        { kind: "advance", ms: 15_000 },
        { kind: "sidebarAll" },
        { kind: "advance", ms: 15_000 },
        { kind: "sidebarAll" },
      ],
    ]);
    await replay([
      "declined",
      4,
      [
        { kind: "advance", ms: 31_000 },
        { kind: "sidebarAll" },
        { kind: "sidebarAll" },
        { kind: "sidebarAll" },
        { kind: "sidebarAll" },
      ],
    ]);

    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: 3,
    });
  });
});
