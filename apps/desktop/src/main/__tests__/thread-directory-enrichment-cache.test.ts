import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createThreadDirectoryEnricher } from "../app-server/thread-directory-enricher";
import { directoryEnrichmentDiagnostics } from "../diagnostics/directory-enrichment-diagnostics";
import { readProcessFanoutBudget } from "./fixtures/process-fanout-budget";

const directoryEnrichmentBudget = readProcessFanoutBudget("directory-enrichment-100x");

const git = vi.hoisted(() => vi.fn());
const readPointer = vi.hoisted(() => vi.fn());
const observeStat = vi.hoisted(() => vi.fn());
const observeRealpath = vi.hoisted(() => vi.fn());
const observeAccess = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  readPointer.mockImplementation(actual.readFile);
  observeStat.mockImplementation(actual.stat);
  observeRealpath.mockImplementation(actual.realpath);
  observeAccess.mockImplementation(actual.access);
  return { ...actual, readFile: readPointer, stat: observeStat, realpath: observeRealpath, access: observeAccess };
});
vi.mock("../app-server/git-executable", () => ({
  runGitCommand: (cwd: string, args: string[], options: unknown) => new Promise((resolve, reject) => {
    git("git", ["-C", cwd, ...args], options, (error: Error | null, result: unknown) => {
      if (error) reject(error);
      else resolve(result);
    });
  }),
}));
vi.mock("../log", () => ({
  getMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

let root: string;
let repo: string;
let branch: string;
let fail: boolean;
// Vitest abandons a timed-out body but cannot stop it, so a long body here can still
// be running once the next test owns `root`, `repo` and the mocks this module shares.
// `afterEach` retires the fixture by bumping this counter; a body that captured an
// earlier generation stops at its next iteration instead of writing into the fixture
// or the shared mocks that now belong to another test. A body that stops this way has
// already failed its own timeout, so it cannot pass vacuously.
let fixtureGeneration = 0;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-directory-cache-")));
  repo = path.join(root, "repo");
  branch = "main";
  fail = false;
  readPointer.mockClear();
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  await fs.writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  git.mockReset();
  git.mockImplementation((
    _command: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
  ) => {
    if (fail) return callback(new Error("git temporarily unavailable"));
    const stdout = args.includes("--show-toplevel") ? args[1]
      : args.includes("--porcelain") ? `worktree ${repo}\nworktree ${args[1]}\n`
      : branch;
    callback(null, { stdout, stderr: "" });
  });
});

afterEach(async () => {
  fixtureGeneration += 1;
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function initializeRealGit(initOptions: string[] = []) {
  const generation = fixtureGeneration;
  const fixtureRoot = root;
  const fixtureRepo = repo;
  const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const run = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile("git", args, { encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  await fs.rm(path.join(fixtureRepo, ".git"), { recursive: true, force: true });
  await run(["init", "--initial-branch=main", ...initOptions, fixtureRepo]);
  await run(["-C", fixtureRepo, "config", "core.hooksPath", path.join(fixtureRoot, "empty-hooks")]);
  await run(["-C", fixtureRepo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "fixture"]);
  if (generation !== fixtureGeneration) return run;
  git.mockImplementation((
    command: string, args: string[], options: object,
    callback: (error: Error | null, result: { stdout: string; stderr: string }) => void,
  ) => execFile(command, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
    callback(error, { stdout, stderr });
  }));
  return run;
}

// Identity invalidation tests advance past the service-owned admission window.
// The burst tests below deliberately use a stationary clock instead.
function createExpiredEnricher() {
  let now = 0;
  const enrich = createThreadDirectoryEnricher({ now: () => now });
  return (...args: Parameters<typeof enrich>) => {
    now += 5_001;
    return enrich(...args);
  };
}

describe("directory enrichment invalidation", () => {
  it.each(["repository", "missing", "failed-git"])(
    "serves 120 sequential %s reads without filesystem probes or Git after the first read",
    async (kind) => {
      const generation = fixtureGeneration;
      const enrich = createThreadDirectoryEnricher({ now: () => 0 });
      const cwd = kind === "missing" ? path.join(root, "missing") : repo;
      fail = kind === "failed-git";
      const first = await enrich(cwd, "thread-list");
      observeStat.mockClear();
      observeRealpath.mockClear();
      observeAccess.mockClear();
      readPointer.mockClear();
      git.mockClear();
      for (let index = 0; index < 120; index += 1) {
        if (generation !== fixtureGeneration) return;
        expect(await enrich(cwd, "thread-list")).toEqual(first);
      }
      expect({
        stat: observeStat.mock.calls.length,
        realpath: observeRealpath.mock.calls.length,
        access: observeAccess.mock.calls.length,
        readFile: readPointer.mock.calls.length,
        git: git.mock.calls.length,
      }).toEqual({
        stat: directoryEnrichmentBudget.warmBurstFilesystemProbes,
        realpath: 0, access: 0, readFile: 0,
        git: directoryEnrichmentBudget.warmBurstGitSpawns,
      });
    },
  );

  it("records the cache decision and Git budget for each caller", async () => {
    const record = vi.spyOn(directoryEnrichmentDiagnostics, "record");
    const enrich = createExpiredEnricher();
    await enrich(repo, "thread-list");
    await enrich(repo, "selected-thread");
    branch = "feature/diagnostics";
    await fs.writeFile(path.join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    await enrich(repo, "selected-thread");
    await fs.writeFile(path.join(repo, ".git", "config"), "[core]\n bare = false\n");
    await enrich(repo, "missing-worktree-backfill");
    const decisions = record.mock.calls.filter(([, delta]) => delta.requests);
    expect(decisions.map(([context]) => [context.caller, context.reason])).toEqual([
      ["thread-list", "cold"], ["selected-thread", "cache-hit"],
      ["selected-thread", "head-changed"], ["missing-worktree-backfill", "relationship-changed"],
    ]);
    const commands = record.mock.calls.filter(([, delta]) => delta.gitStarted);
    expect(commands.map(([context]) => context.reason)).toEqual([
      "cold", "cold", "cold", "head-changed",
      "relationship-changed", "relationship-changed", "relationship-changed",
    ]);
    expect(new Set(record.mock.calls.map(([context]) => context.enricherId)).size).toBe(1);
    expect(git).toHaveBeenCalledTimes(7);
  });

  it("counts pending reuse separately from the caller that owns Git", async () => {
    const record = vi.spyOn(directoryEnrichmentDiagnostics, "record");
    const enrich = createExpiredEnricher();
    await Promise.all([enrich(repo, "thread-list"), enrich(repo, "selected-thread")]);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ caller: "selected-thread", reason: "pending-reuse" }),
      { requests: 1 },
    );
    expect(record.mock.calls.filter(([, delta]) => delta.gitStarted)
      .every(([context]) => context.caller === "thread-list")).toBe(true);
    expect(git).toHaveBeenCalledTimes(3);
  });

  it("records failed probes and missing paths without retaining a fallback", async () => {
    const record = vi.spyOn(directoryEnrichmentDiagnostics, "record");
    const enrich = createExpiredEnricher();
    fail = true;
    await enrich(repo);
    expect(record.mock.calls.filter(([, delta]) => delta.gitFailed)).toHaveLength(2);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ reason: "cold" }), { resultNotCached: 1 });
    record.mockClear();
    await enrich(path.join(root, "missing"));
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "observation-unavailable" }),
      { requests: 1, observationErrors: 0 },
    );
    expect(record.mock.calls.some(([, delta]) => delta.gitStarted)).toBe(false);
  });

  it("distinguishes observation errors from a cold cache and records rejected publication", async () => {
    const record = vi.spyOn(directoryEnrichmentDiagnostics, "record");
    const enrich = createExpiredEnricher();
    observeStat.mockRejectedValueOnce(new Error("fixture observation error"));
    expect((await enrich(repo)).observedGitBranch).toBe("main");
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "observation-unavailable" }),
      { requests: 1, observationErrors: 1 },
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "observation-unavailable" }), { resultNotCached: 1 },
    );
    record.mockClear();
    await enrich(repo);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "cold" }), { requests: 1, observationErrors: 0 },
    );
    expect(git).toHaveBeenCalledTimes(6);
  });

  it("keeps a confirmed mapping across a day of repeated reads without Git", async () => {
    const generation = fixtureGeneration;
    const fixtureRepo = repo;
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const enrich = createThreadDirectoryEnricher({ now: Date.now });
    const first = await enrich(fixtureRepo);
    git.mockClear();
    for (let round = 1; round <= 20; round += 1) {
      if (generation !== fixtureGeneration) return;
      now.mockReturnValue(1_000 + round * 86_400_000);
      expect(await enrich(fixtureRepo)).toEqual(first);
    }
    expect(git).toHaveBeenCalledTimes(directoryEnrichmentBudget.warmRepeatedListingsGitSpawns);
  });

  it("refreshes only branch data after the admission window after an external checkout", async () => {
    const enrich = createExpiredEnricher();
    const first = await enrich(repo);
    git.mockClear();
    branch = "feature/changed";
    await fs.writeFile(path.join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    expect(await enrich(repo)).toEqual({ ...first, observedGitBranch: branch });
    expect(git.mock.calls.map((call) => call[1].slice(2)))
      .toEqual([["rev-parse", "--abbrev-ref", "HEAD"]]);
    expect(git).toHaveBeenCalledTimes(directoryEnrichmentBudget.branchChangeGitSpawns);
  });

  it("forgets a removed directory after the admission window and resolves its replacement", async () => {
    const enrich = createExpiredEnricher();
    await enrich(repo);
    await fs.rm(repo, { recursive: true });
    expect(await enrich(repo)).toEqual({ linkedDirectories: [] });
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    branch = "replacement";
    await fs.writeFile(path.join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    expect((await enrich(repo)).observedGitBranch).toBe(branch);
  });

  it("retries failed probes after the negative cache expires", async () => {
    const enrich = createExpiredEnricher();
    fail = true;
    expect((await enrich(repo)).observedGitBranch).toBeUndefined();
    fail = false;
    expect((await enrich(repo)).observedGitBranch).toBe("main");
  });

  it("skips Git for a dangling worktree link across listings and resumes when its owner returns", async () => {
    const run = await initializeRealGit();
    const worktree = path.join(root, "linked");
    await run(["-C", repo, "worktree", "add", "-b", "feature/repair", worktree]);
    const moved = path.join(root, "moved-repo");
    await fs.rename(repo, moved);
    const enrich = createExpiredEnricher();
    const cwd = path.join(worktree, "sub");
    await fs.mkdir(cwd);
    for (const caller of ["thread-list", "selected-thread", "verified-directory-list"] as const) {
      const result = await enrich(cwd, caller);
      expect(result.observedGitBranch).toBeUndefined();
      expect(result.linkedDirectories).toMatchObject([{
        path: repo.replace(/\\/g, "/"), worktreePath: worktree.replace(/\\/g, "/"), kind: "worktree",
      }]);
    }
    expect(git).not.toHaveBeenCalled();
    await fs.rename(moved, repo);
    expect((await enrich(cwd, "thread-list")).observedGitBranch).toBe("feature/repair");
    expect(git).toHaveBeenCalled();
  });

  it("checks Git discovery overrides even after observing a dangling worktree link", async () => {
    const worktree = path.join(root, "linked");
    await fs.mkdir(worktree);
    await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "missing")}\n`);
    const enrich = createExpiredEnricher();
    expect((await enrich(worktree)).observedGitBranch).toBeUndefined();
    vi.stubEnv("GIT_DIR", path.join(repo, ".git"));
    try {
      expect((await enrich(worktree)).observedGitBranch).toBe("main");
      expect(git).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
    git.mockClear();
    expect((await enrich(worktree)).observedGitBranch).toBeUndefined();
    expect(git).not.toHaveBeenCalled();
  });

  it.each(["file", "missing HEAD"])("skips Git for an unusable worktree admin (%s) until repair", async (damage) => {
    const run = await initializeRealGit();
    const cwd = path.join(root, "linked");
    await run(["-C", repo, "worktree", "add", "-b", "feature/repair", cwd]);
    const admin = (await run(["-C", cwd, "rev-parse", "--absolute-git-dir"])).trim();
    const target = damage === "file" ? admin : path.join(admin, "HEAD");
    const backup = path.join(root, "backup");
    const enrich = createExpiredEnricher();
    const live = await enrich(cwd);
    await fs.rename(target, backup);
    if (damage === "file") await fs.writeFile(target, "");
    await expect(run(["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])).rejects.toThrow();
    git.mockClear();
    for (const caller of ["thread-list", "verified-directory-list"] as const) {
      expect(await enrich(cwd, caller)).toEqual({ linkedDirectories: live.linkedDirectories });
    }
    expect(git).not.toHaveBeenCalled();
    if (damage === "file") await fs.unlink(target);
    await fs.rename(backup, target);
    expect(await enrich(cwd)).toEqual(live);
  });

  it("respects Git discovery overrides after warming a healthy worktree", async () => {
    const run = await initializeRealGit();
    const cwd = path.join(root, "linked");
    await run(["-C", repo, "worktree", "add", "-b", "feature/original", cwd]);
    const enrich = createExpiredEnricher();
    const live = await enrich(cwd);
    const other = path.join(root, "other");
    await run(["clone", "--local", repo, other]);
    vi.stubEnv("GIT_DIR", path.join(other, ".git"));
    vi.stubEnv("GIT_WORK_TREE", other);
    try {
      const branch = (await run(["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
      const toplevel = (await run(["-C", cwd, "rev-parse", "--show-toplevel"])).trim();
      expect(await enrich(cwd)).toMatchObject({
        observedGitBranch: branch, linkedDirectories: [{ path: toplevel.replace(/\\/g, "/"), kind: "local" }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await enrich(cwd)).toEqual(live);
  });

  it.skipIf(process.platform === "win32")("lets Git resolve a worktree HEAD symlink into the common refs", async () => {
    const run = await initializeRealGit();
    const cwd = path.join(root, "linked");
    await run(["-C", repo, "worktree", "add", "-b", "feature/symbolic", cwd]);
    const admin = (await run(["-C", cwd, "rev-parse", "--absolute-git-dir"])).trim();
    const head = path.join(admin, "HEAD");
    await fs.unlink(head);
    await fs.symlink("refs/heads/feature/symbolic", head);
    await expect(fs.stat(head)).rejects.toMatchObject({ code: "ENOENT" });
    const branch = (await run(["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
    expect((await createExpiredEnricher()(cwd)).observedGitBranch).toBe(branch);
  });

  it.runIf(process.platform === "linux")("keeps Git's branch when a live worktree admin name contains invalid UTF-8", async () => {
    const run = await initializeRealGit();
    const worktree = path.join(root, "linked");
    await run(["-C", repo, "worktree", "add", "-b", "feature/raw-bytes", worktree]);
    const admin = (await run(["-C", worktree, "rev-parse", "--absolute-git-dir"])).trim();
    const rawAdmin = Buffer.concat([Buffer.from(admin), Buffer.from([0xff])]);
    await fs.rename(admin, rawAdmin);
    const marker = path.join(worktree, ".git");
    const enrich = createExpiredEnricher();
    // A literal U+FFFD names a different, genuinely absent directory.
    await fs.writeFile(marker, `gitdir: ${admin}\uFFFD\n`);
    expect((await enrich(worktree, "thread-list")).observedGitBranch).toBeUndefined();
    expect(git).not.toHaveBeenCalled();

    await fs.writeFile(marker, Buffer.concat([Buffer.from("gitdir: "), rawAdmin, Buffer.from("\n")]));
    const expectedBranch = (await run(["-C", worktree, "rev-parse", "--abbrev-ref", "HEAD"])).trim();
    const result = await enrich(worktree, "thread-list");
    expect(result.observedGitBranch).toBe(expectedBranch);
  });

  it("discovers a new nested repository without expiring the outer mapping", async () => {
    const nested = path.join(repo, "nested");
    await fs.mkdir(nested);
    const enrich = createExpiredEnricher();
    await enrich(nested);
    git.mockClear();
    await fs.mkdir(path.join(nested, ".git"));
    await fs.writeFile(path.join(nested, ".git", "HEAD"), "ref: refs/heads/nested\n");
    branch = "nested";
    expect((await enrich(nested)).observedGitBranch).toBe("nested");
    expect(git).toHaveBeenCalledTimes(3);
  });

  it("shares aliases and simultaneous validations for the same directory", async () => {
    const enrich = createExpiredEnricher();
    await Promise.all([enrich(repo), enrich(`${repo}${path.sep}.`), enrich(` ${repo} `)]);
    expect(git).toHaveBeenCalledTimes(3);
  });

  it("invalidates a worktree mapping when its gitdir link changes", async () => {
    const worktree = path.join(root, "worktree");
    const admin = path.join(repo, ".git", "worktrees", "first");
    await fs.mkdir(admin, { recursive: true });
    await fs.mkdir(worktree);
    await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${admin}\n`);
    await fs.writeFile(path.join(admin, "commondir"), "../..\n");
    await fs.writeFile(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
    const enrich = createExpiredEnricher();
    await enrich(worktree);
    git.mockClear();
    const nextAdmin = path.join(repo, ".git", "worktrees", "second");
    await fs.mkdir(nextAdmin);
    await fs.writeFile(path.join(nextAdmin, "commondir"), "../..\n");
    await fs.writeFile(path.join(nextAdmin, "HEAD"), "ref: refs/heads/second\n");
    await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${nextAdmin}\n`);
    branch = "second";
    expect((await enrich(worktree)).observedGitBranch).toBe("second");
    expect(git).toHaveBeenCalledTimes(2);
  });

  it("does not rediscover topology for ordinary edits, commits or sibling worktrees", async () => {
    const enrich = createExpiredEnricher();
    const first = await enrich(repo);
    git.mockClear();
    await fs.writeFile(path.join(repo, "edited.txt"), "edited\n");
    await fs.mkdir(path.join(repo, ".git", "refs", "heads"), { recursive: true });
    await fs.writeFile(path.join(repo, ".git", "refs", "heads", "main"), "new-commit\n");
    await fs.mkdir(path.join(repo, ".git", "worktrees", "sibling"), { recursive: true });
    expect(await enrich(repo)).toEqual(first);
    expect(git).not.toHaveBeenCalled();
  });

  it("retains unchanged worktree pointer contents across later observations", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const worktree = path.join(root, "worktree");
    const admin = path.join(repo, ".git", "worktrees", "pointer-budget");
    await fs.mkdir(admin, { recursive: true });
    await fs.mkdir(worktree);
    await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${admin}\n`);
    await fs.writeFile(path.join(admin, "commondir"), "../..\n");
    await fs.writeFile(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
    const enrich = createThreadDirectoryEnricher({ now: Date.now });
    await enrich(worktree);
    readPointer.mockClear();
    now.mockReturnValue(86_400_000);
    await enrich(worktree);
    expect(readPointer).not.toHaveBeenCalled();
  });

  it("invalidates topology when per-worktree configuration appears", async () => {
    const enrich = createExpiredEnricher();
    await enrich(repo);
    git.mockClear();
    await fs.writeFile(path.join(repo, ".git", "config.worktree"), "[core]\n bare = false\n");
    await enrich(repo);
    expect(git).toHaveBeenCalledTimes(2);
  });

  it("invalidates a directory symlink when its target changes", async () => {
    const alias = path.join(root, "alias");
    await fs.symlink(repo, alias, "junction");
    const enrich = createExpiredEnricher();
    await enrich(alias);
    const other = path.join(root, "other");
    await fs.mkdir(path.join(other, ".git"), { recursive: true });
    await fs.writeFile(path.join(other, ".git", "HEAD"), "ref: refs/heads/other\n");
    await fs.rm(alias, { recursive: true });
    await fs.symlink(other, alias, "junction");
    branch = "other";
    expect((await enrich(alias)).observedGitBranch).toBe("other");
  });

  it("does not retain a failed branch refresh", async () => {
    const enrich = createExpiredEnricher();
    await enrich(repo);
    branch = "after-failure";
    await fs.writeFile(path.join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
    fail = true;
    expect((await enrich(repo)).observedGitBranch).toBeUndefined();
    fail = false;
    expect((await enrich(repo)).observedGitBranch).toBe(branch);
  });

  it("does not spawn Git for an unversioned directory and detects git init after the admission window", async () => {
    const plain = path.join(root, "plain");
    await fs.mkdir(plain);
    const enrich = createExpiredEnricher();
    expect((await enrich(plain)).linkedDirectories[0]?.kind).toBe("local");
    await enrich(plain);
    expect(git).not.toHaveBeenCalled();
    await fs.mkdir(path.join(plain, ".git"));
    await fs.writeFile(path.join(plain, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect((await enrich(plain)).observedGitBranch).toBe("main");
    expect(git).toHaveBeenCalledTimes(3);
  });

  it("does not publish a cache entry if HEAD changes while Git is running", async () => {
    const record = vi.spyOn(directoryEnrichmentDiagnostics, "record");
    const enrich = createExpiredEnricher();
    const invoke = git.getMockImplementation()!;
    let release: () => void = () => {};
    let started: () => void = () => {};
    const probing = new Promise<void>((resolve) => { started = resolve; });
    git.mockImplementationOnce((...args: Parameters<typeof invoke>) => {
      release = () => invoke(...args);
      started();
    });
    const pending = enrich(repo);
    await probing;
    await fs.writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/new-head\n");
    release();
    await pending;
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "cold" }), { observationChangedDuringProbe: 1 },
    );
    branch = "new-head";
    git.mockClear();
    expect((await enrich(repo)).observedGitBranch).toBe(branch);
    expect(git).toHaveBeenCalledTimes(2);
  });

  it("shares one Git worktree inventory across cold sibling checkouts", async () => {
    const generation = fixtureGeneration;
    const fixtureRoot = root;
    const fixtureRepo = repo;
    // Two full mapper batches of 8 and a partial third: the first coalesces
    // pending discoveries, the later ones reuse the settled inventory. Each
    // sibling costs one combined discovery, so the count only scales the sum
    // (#2085 reported 216 siblings: 648 commands before the fix, 217 after).
    const worktrees = Array.from({ length: 17 }, (_, index) => path.join(fixtureRoot, `linked-${index}`));
    for (const [index, cwd] of worktrees.entries()) {
      if (generation !== fixtureGeneration) return;
      const admin = path.join(fixtureRepo, ".git", "worktrees", `${index}`);
      await fs.mkdir(admin, { recursive: true });
      await fs.mkdir(cwd);
      await fs.writeFile(path.join(cwd, ".git"), `gitdir: ${admin}\n`);
      await fs.writeFile(path.join(admin, "commondir"), "../..\n");
      await fs.writeFile(path.join(admin, "HEAD"), "ref: refs/heads/main\n");
    }
    if (generation !== fixtureGeneration) return;
    git.mockImplementation((_command: string, args: string[], _options: unknown,
      callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
      callback(null, { stdout: args.includes("--show-toplevel")
        ? args.includes("--abbrev-ref") ? `${args[1]}\nmain` : args[1]
        : args.includes("--abbrev-ref") ? "main" : [fixtureRepo, ...worktrees].map((cwd) => `worktree ${cwd}`).join("\n"), stderr: "" });
    });
    const enrich = createExpiredEnricher();
    // Separate batches exercise both pending coalescing and settled reuse.
    for (let offset = 0; offset < worktrees.length; offset += 8) {
      if (generation !== fixtureGeneration) return;
      const batch = worktrees.slice(offset, offset + 8);
      const values = await Promise.all(batch.map((cwd) => enrich(cwd, "selected-thread")));
      values.forEach((value, index) => expect(value).toMatchObject({
        observedGitBranch: "main", linkedDirectories: [{
          path: fixtureRepo.replace(/\\/g, "/"), worktreePath: batch[index].replace(/\\/g, "/"), kind: "worktree",
        }],
      }));
    }
    expect(git).toHaveBeenCalledTimes(worktrees.length + 1);
    expect(git.mock.calls.filter(([, args]) => args.includes("--porcelain"))).toHaveLength(1);
  });

  it("lets Git reject discovery across an inherited ceiling", async () => {
    await initializeRealGit();
    const cwd = path.join(repo, "sub");
    await fs.mkdir(cwd);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", repo);
    try {
      expect(await createExpiredEnricher()(cwd)).toMatchObject({
        linkedDirectories: [{ path: cwd.replace(/\\/g, "/"), kind: "local" }],
      });
      expect(git.mock.calls.every(([, args]) => args.includes("--show-toplevel"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves real Git worktree mappings, branch switches and detached HEAD", async () => {
    const run = await initializeRealGit();
    const worktree = path.join(root, "linked");
    await run(["-C", repo, "worktree", "add", "-b", "feature/fixture", worktree]);
    const enrich = createExpiredEnricher();
    const first = await enrich(worktree);
    const normalized = (value: string) => value.replace(/\\/g, "/");
    expect(first).toMatchObject({
      observedGitBranch: "feature/fixture",
      linkedDirectories: [{ path: normalized(repo), worktreePath: normalized(worktree), kind: "worktree" }],
    });
    git.mockClear();
    expect(await enrich(worktree)).toEqual(first);
    expect(git).not.toHaveBeenCalled();
    await run(["-C", worktree, "checkout", "-b", "feature/next"]);
    expect((await enrich(worktree)).observedGitBranch).toBe("feature/next");
    expect(git).toHaveBeenCalledTimes(1);
    git.mockClear();
    await run(["-C", worktree, "checkout", "--detach"]);
    expect((await enrich(worktree)).observedGitBranch).toBe("HEAD");
    expect(git).toHaveBeenCalledTimes(1);
  });

  it("discovers the physical repository behind a symlinked subdirectory", async () => {
    await initializeRealGit();
    const subdirectory = path.join(repo, "subdirectory");
    const alias = path.join(root, "alias-to-subdirectory");
    await fs.mkdir(subdirectory);
    await fs.symlink(subdirectory, alias, "junction");
    const enrich = createExpiredEnricher();
    const first = await enrich(alias);
    expect(first).toMatchObject({
      observedGitBranch: "main",
      linkedDirectories: [{ path: repo.replace(/\\/g, "/"), kind: "local" }],
    });
    git.mockClear();
    expect(await enrich(alias)).toEqual(first);
    expect(git).not.toHaveBeenCalled();
  });

  it.each(["worktree", "common"])("invalidates branch evidence for the %s reftable stack", async (stack) => {
    const worktree = path.join(root, "linked-stack");
    const admin = path.join(repo, ".git", "worktrees", "linked-stack");
    await fs.mkdir(worktree);
    await fs.mkdir(admin, { recursive: true });
    await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${admin}\n`);
    await fs.writeFile(path.join(admin, "commondir"), "../..\n");
    await fs.writeFile(path.join(admin, "HEAD"), "ref: refs/heads/.invalid\n");
    const tables = path.join(stack === "worktree" ? admin : path.join(repo, ".git"), "reftable");
    await fs.mkdir(tables);
    await fs.writeFile(path.join(tables, "tables.list"), "first.ref\n");
    const enrich = createExpiredEnricher();
    const first = await enrich(worktree);
    git.mockClear();
    branch = "changed-stack";
    await fs.writeFile(path.join(tables, "tables.list.lock"), "second.ref\n");
    await fs.rename(path.join(tables, "tables.list.lock"), path.join(tables, "tables.list"));
    expect(await enrich(worktree)).toEqual({ ...first, observedGitBranch: branch });
    expect(git).toHaveBeenCalledTimes(1);
  });

  it.for([false, true])("refreshes real reftable branches (linked worktree: %s)", async (linked, context) => {
    const run = await initializeRealGit(["--ref-format=reftable"]).catch((error: unknown) => {
      // Older supported Git releases cannot construct a reftable fixture.
      // Only that explicit capability failure skips this real-Git case.
      if (error instanceof Error && /unknown option.*ref-format/.test(error.message)) {
        context.skip("Installed Git does not support reftable initialization");
      }
      throw error;
    });
    const cwd = linked ? path.join(root, "reftable-linked") : repo;
    if (linked) await run(["-C", repo, "worktree", "add", "-b", "feature/linked", cwd]);
    const enrich = createExpiredEnricher();
    const first = await enrich(cwd);
    expect(first.observedGitBranch).toBe(linked ? "feature/linked" : "main");
    const headPath = (await run([
      "-C", cwd, "rev-parse", "--path-format=absolute", "--git-path", "HEAD",
    ])).trim();
    const headBefore = await fs.readFile(headPath, "utf8");
    git.mockClear();
    expect(await enrich(cwd)).toEqual(first);
    expect(git).not.toHaveBeenCalled();
    await run(["-C", cwd, "checkout", "-b", "feature/reftable-next"]);
    expect(await fs.readFile(headPath, "utf8")).toBe(headBefore);
    expect(await enrich(cwd)).toEqual({ ...first, observedGitBranch: "feature/reftable-next" });
    expect(git).toHaveBeenCalledTimes(1);
    git.mockClear();
    await run(["-C", cwd, "checkout", "--detach"]);
    expect((await enrich(cwd)).observedGitBranch).toBe("HEAD");
    expect(git).toHaveBeenCalledTimes(1);
    git.mockClear();
    await enrich(cwd);
    expect(git).not.toHaveBeenCalled();
  });
});
