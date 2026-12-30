import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  GitWorkingStateService,
  probeWorktreeWorkingState,
} from "../app-server/git-working-state-service";
import { openPrBaseHints } from "../../shared/pull-request-publication";
import { readProcessFanoutBudget } from "./fixtures/process-fanout-budget";

const execFileAsync = promisify(execFile);

type GitCall = { cwd: string; args: string[]; input?: string };

function makeTempPrefix(): string {
  return path.join(os.tmpdir(), "pwragent-git-working-state-");
}

function normalizeTestPath(value: string): string {
  return path.resolve(value).replace(/\\/g, "/");
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

function fakeGit(
  responder: (args: string[], input?: string) => string | undefined,
): {
  runGit: (
    cwd: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    input?: string,
  ) => Promise<string>;
  calls: GitCall[];
} {
  const calls: GitCall[] = [];
  const runGit = async (
    cwd: string,
    args: string[],
    _env?: NodeJS.ProcessEnv,
    input?: string,
  ): Promise<string> => {
    calls.push({ cwd, args, input });
    const result = responder(args, input);
    if (result === undefined) {
      throw new Error(`unexpected git invocation: ${args.join(" ")}`);
    }
    return result;
  };
  return { runGit, calls };
}

function respondWorkingState(args: string[]): string | undefined {
  if (args.includes("--numstat")) {
    // A binary file ("-\t-") counts as a dirty file with no line totals.
    return "3\t1\tsrc/a.ts\n-\t-\tassets/logo.png\n";
  }
  if (args.includes("status")) {
    return " M src/a.ts\n?? scratch/new.txt\n?? scratch/other.txt\n";
  }
  if (args[args.length - 1] === "--verbose") {
    return "origin\n";
  }
  if (args.includes("rev-list")) {
    return "4\n";
  }
  return undefined;
}

describe("probeWorktreeWorkingState", () => {
  it("compares a PR branch after the checkout switches to a different branch", async () => {
    const root = await mkdtemp(makeTempPrefix());
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.name", "PwrAgent Test");
      await git(root, "config", "user.email", "test@example.com");
      await git(root, "commit", "--allow-empty", "-m", "common");
      await git(root, "checkout", "-b", "feat/managed-local-embeddings");
      await git(root, "commit", "--allow-empty", "-m", "PR one");
      await git(root, "commit", "--allow-empty", "-m", "PR two");
      const headSha = (await git(root, "rev-parse", "HEAD")).trim();
      await git(root, "checkout", "main");
      for (let index = 0; index < 3; index++) {
        await git(root, "commit", "--allow-empty", "-m", `main ${index}`);
      }
      const baseSha = (await git(root, "rev-parse", "HEAD")).trim();
      await git(root, "checkout", "-b", "feat/embedding-providers");
      await git(root, "commit", "--allow-empty", "-m", "new work");
      const state = await probeWorktreeWorkingState(root, {
        openPrBaseHints: openPrBaseHints([{
          provider: "github.com", org: "acme", repo: "orbit", number: 5605,
          url: "https://github.com/acme/orbit/pull/5605", state: "pending", lifecycleState: "open",
          headRefName: "feat/managed-local-embeddings", baseRefName: "main", baseSha, headSha,
        }]),
      });
      expect(state?.prBaseDrifts).toEqual([{ baseSha, headSha, behind: 3, ahead: 2 }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compares an attached PR's own head with its provider base and shares the Git work", async () => {
    const baseSha = "a".repeat(40);
    const headSha = "b".repeat(40);
    const { runGit, calls } = fakeGit((args) => {
      if (args.includes("--left-right") && args.includes(`${baseSha}...${headSha}`)) return "22\t8\n";
      return respondWorkingState(args);
    });
    const service = new GitWorkingStateService({ runGit });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/managed-local-embeddings",
      baseRefName: "main", baseSha, headSha,
    }];
    const [first, second] = await Promise.all([
      service.readWorkingState("/repo/first", { openPrBaseHints }),
      service.readWorkingState("/repo/second", { openPrBaseHints }),
    ]);
    expect(first?.prBaseDrifts).toEqual([{ baseSha, headSha, behind: 22, ahead: 8 }]);
    expect(second?.prBaseDrifts).toEqual(first?.prBaseDrifts);
    expect(calls.filter((call) => call.args.includes("--left-right"))).toHaveLength(1);
  });

  it.each([1, 2, 4])("starts one comparison per distinct PR pair across worktrees (%i PRs)", async (count) => {
    const { runGit, calls } = fakeGit((args) => {
      if (args.includes("--left-right")) return "22\t8\n";
      return respondWorkingState(args);
    });
    const service = new GitWorkingStateService({ runGit });
    const openPrBaseHints = Array.from({ length: count }, (_, index) => ({
      repositoryKey: "github.com/acme/orbit", headRefName: `feat/change-${index}`,
      baseRefName: "main", baseSha: "a".repeat(40), headSha: (index + 1).toString(16).repeat(40),
    }));
    await Promise.all(["/repo/one", "/repo/two", "/repo/three", "/repo/four"].map((worktreePath) =>
      service.readWorkingState(worktreePath, { openPrBaseHints })));
    expect(calls.filter((call) => call.args.includes("--left-right"))).toHaveLength(count);
  });

  it("starts up to four distinct PR comparisons before waiting for any to finish", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let comparing!: () => void;
    const firstComparison = new Promise<void>((resolve) => { comparing = resolve; });
    let active = 0;
    let peak = 0;
    let started = 0;
    const runGit = async (_cwd: string, args: string[]): Promise<string> => {
      if (args.includes("--left-right")) {
        started++;
        active++;
        peak = Math.max(peak, active);
        comparing();
        await gate;
        active--;
        return "22\t8\n";
      }
      return respondWorkingState(args) ?? "";
    };
    const openPrBaseHints = Array.from({ length: 8 }, (_, index) => ({
      repositoryKey: "github.com/acme/orbit", headRefName: `feat/change-${index}`,
      baseRefName: "main", baseSha: "a".repeat(40), headSha: (index + 1).toString(16).repeat(40),
    }));
    const probe = probeWorktreeWorkingState("/repo/wt", { runGit, openPrBaseHints });
    try {
      // The probe stats untracked files before it compares, and disk reads
      // take any number of event-loop turns. The comparisons start together,
      // so one more turn after the first shows them all.
      await Promise.race([firstComparison, probe]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).toBe(4);
      expect(peak).toBe(4);
    } finally {
      release();
      await probe;
    }
    expect(peak).toBe(4);
    expect(started).toBe(8);
  });

  it("keeps missing PR comparisons warm on unrelated worktree invalidations", async () => {
    let attempts = 0;
    const service = new GitWorkingStateService({
      cacheTtlMs: 0,
      runGit: async (_cwd, args) => {
        if (args.includes("--left-right")) return ++attempts === 1 ? "" : "1\t2";
        return "";
      },
    });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/change",
      baseRefName: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    }];
    const read = () => service.readWorkingState("/repo/wt", { openPrBaseHints });
    await read();
    service.invalidate("/repo/wt-other");
    await read();
    expect(attempts).toBe(1);
    service.invalidate("/repo/wt");
    expect((await read())?.prBaseDrifts).toMatchObject([{ behind: 1, ahead: 2 }]);
    expect(attempts).toBe(2);
  });

  it("retries in the updated checkout when an older PR comparison misses after invalidation", async () => {
    let started!: () => void;
    const comparing = new Promise<void>((resolve) => { started = resolve; });
    let release!: (output: string) => void;
    const first = new Promise<string>((resolve) => { release = resolve; });
    let attempts = 0;
    const service = new GitWorkingStateService({
      runGit: async (_cwd, args) => {
        if (!args.includes("--left-right")) return "";
        if (++attempts > 1) return "1\t2";
        started();
        return first;
      },
    });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/change",
      baseRefName: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    }];
    const read = () => service.readWorkingState("/repo/wt", { openPrBaseHints });
    const old = read();
    await comparing;
    service.invalidate("/repo/wt");
    const fresh = read();
    await new Promise<void>((resolve) => setImmediate(resolve));
    release("");
    await old;
    expect((await fresh)?.prBaseDrifts).toMatchObject([{ behind: 1, ahead: 2 }]);
    expect(await read()).toBe(await fresh);
    expect(attempts).toBe(2);
  });

  it("uses a second checkout's objects when the first cannot resolve a PR pair", async () => {
    const service = new GitWorkingStateService({
      cacheTtlMs: 0,
      runGit: async (cwd, args) => cwd === "/complete" && args.includes("--left-right") ? "1\t2" : "",
    });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/change",
      baseRefName: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    }];
    const read = (cwd: string) => service.readWorkingState(cwd, { openPrBaseHints });
    expect((await read("/shallow"))?.prBaseDrifts).toBeUndefined();
    expect((await read("/complete"))?.prBaseDrifts).toMatchObject([{ behind: 1, ahead: 2 }]);
    expect((await read("/shallow"))?.prBaseDrifts).toMatchObject([{ behind: 1, ahead: 2 }]);
  });

  it("lets a concurrent checkout retry a shared miss with its own objects", async () => {
    const service = new GitWorkingStateService({
      runGit: async (cwd, args) => cwd === "/complete" && args.includes("--left-right") ? "1\t2" : "",
    });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/change",
      baseRefName: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    }];
    const [, complete] = await Promise.all(["/shallow", "/complete"].map((cwd) =>
      service.readWorkingState(cwd, { openPrBaseHints })));
    expect(complete?.prBaseDrifts).toMatchObject([{ behind: 1, ahead: 2 }]);
  });

  it("retains a successful PR retry when a third checkout overlaps it and lacks the objects", async () => {
    const first = Promise.withResolvers<string>();
    const retry = Promise.withResolvers<string>();
    const third = Promise.withResolvers<string>();
    const retryStarted = Promise.withResolvers<void>();
    const probes: string[] = [];
    const service = new GitWorkingStateService({
      cacheTtlMs: 0,
      runGit: async (cwd, args) => {
        if (!args.includes("--left-right")) return "";
        probes.push(cwd);
        if (cwd === "/first") return first.promise;
        if (cwd === "/retry") {
          retryStarted.resolve();
          return retry.promise;
        }
        return third.promise;
      },
    });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/change",
      baseRefName: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    }];
    const read = (cwd: string) => service.readWorkingState(cwd, { openPrBaseHints });
    const a = read("/first");
    const b = read("/retry");
    await new Promise<void>((resolve) => setImmediate(resolve));
    first.resolve("");
    await retryStarted.promise;
    const c = read("/third");
    await new Promise<void>((resolve) => setImmediate(resolve));
    retry.resolve("1\t2");
    await b;
    third.resolve("");
    await Promise.all([a, c]);
    // Once any checkout resolved the immutable pair, even a checkout
    // with a cached miss can use that result immediately.
    expect((await read("/first"))?.prBaseDrifts).toMatchObject([{ behind: 1, ahead: 2 }]);
    expect(probes).toEqual(["/first", "/retry"]);
  });

  it("caches a missing PR commit briefly and retries after Git invalidation", async () => {
    let comparisons = 0;
    const runGit = async (_cwd: string, args: string[]): Promise<string> => {
      if (args.includes("--left-right")) {
        comparisons++;
        throw new Error("object unavailable");
      }
      return respondWorkingState(args) ?? "";
    };
    const service = new GitWorkingStateService({ runGit, cacheTtlMs: 0 });
    const openPrBaseHints = [{
      repositoryKey: "github.com/acme/orbit", headRefName: "feat/change",
      baseRefName: "main", baseSha: "a".repeat(40), headSha: "b".repeat(40),
    }];
    await service.readWorkingState("/repo/wt", { openPrBaseHints });
    await service.readWorkingState("/repo/wt", { openPrBaseHints });
    expect(comparisons).toBe(1);
    service.invalidate("/repo/wt");
    await service.readWorkingState("/repo/wt", { openPrBaseHints });
    expect(comparisons).toBe(2);
  });

  it("parses dirty, untracked, and unpushed counts and passes --no-optional-locks", async () => {
    const { runGit, calls } = fakeGit(respondWorkingState);

    const state = await probeWorktreeWorkingState("/repo/wt", { runGit });

    expect(state).toEqual({
      dirtyFiles: 4,
      dirtyAdditions: 3,
      dirtyDeletions: 1,
      untrackedFiles: 2,
      unpushedCommits: 4,
    });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.cwd).toBe("/repo/wt");
      expect(call.args[0]).toBe("--no-optional-locks");
    }
  });

  it("reports zero unpushed commits and skips rev-list when no remotes exist", async () => {
    const { runGit, calls } = fakeGit((args) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "";
      if (args.includes("rev-list")) return "9\n";
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", { runGit });

    expect(state).toEqual({
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
    });
    expect(calls.some((call) => call.args.includes("rev-list"))).toBe(false);
  });

  it("does not count a merged PR head or its ancestors as unpushed", async () => {
    const mergedPrHeadSha = "a".repeat(40);
    const mergedPrAncestorSha = "c".repeat(40);
    const localOnlySha = "b".repeat(40);
    const { runGit, calls } = fakeGit((args, input) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "origin\n";
      if (args.includes("rev-list")) {
        return input?.includes(mergedPrHeadSha)
          ? "1\n"
          : `${mergedPrHeadSha}\n${mergedPrAncestorSha}\n${localOnlySha}\n`;
      }
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", {
      runGit,
      acceptedPushedCommitShas: [mergedPrHeadSha],
    });

    expect(state?.unpushedCommits).toBe(1);
    expect(calls.find((call) => call.args.includes("rev-list"))?.args).toEqual([
      "--no-optional-locks",
      "rev-list",
      "--ignore-missing",
      "--count",
      "HEAD",
      "--not",
      "--remotes",
      "--stdin",
    ]);
    expect(calls.find((call) => call.args.includes("rev-list"))?.input)
      .toBe(`^${mergedPrHeadSha}\n`);
  });

  it("does not count a deleted multi-commit PR worktree after a squash merge", async () => {
    const root = await mkdtemp(makeTempPrefix());
    const primary = path.join(root, "primary");
    const remote = path.join(root, "remote.git");
    const worktree = path.join(root, "feature-worktree");

    try {
      await mkdir(primary);
      await git(root, "init", "--bare", remote);
      await git(primary, "init", "-b", "main");
      await git(primary, "config", "user.email", "test@example.com");
      await git(primary, "config", "user.name", "PwrAgent Test");
      await writeFile(path.join(primary, "base.txt"), "base\n");
      await git(primary, "add", "base.txt");
      await git(primary, "commit", "-m", "base");
      await git(primary, "remote", "add", "origin", remote);
      await git(primary, "push", "-u", "origin", "main");

      await git(primary, "worktree", "add", "-b", "feature", worktree, "main");
      for (let index = 1; index <= 3; index += 1) {
        const file = `feature-${index}.txt`;
        await writeFile(path.join(worktree, file), `feature ${index}\n`);
        await git(worktree, "add", file);
        await git(worktree, "commit", "-m", `feature ${index}`);
      }
      await git(worktree, "push", "-u", "origin", "feature");
      const mergedPrHeadSha = (await git(worktree, "rev-parse", "HEAD")).trim();

      await git(primary, "merge", "--squash", "feature");
      await git(primary, "commit", "-m", "squash feature");
      await git(primary, "push", "origin", "main");
      await git(primary, "push", "origin", "--delete", "feature");

      const beforePrMetadata = await probeWorktreeWorkingState(worktree);
      const afterPrMetadata = await probeWorktreeWorkingState(worktree, {
        acceptedPushedCommitShas: [mergedPrHeadSha],
      });

      expect(beforePrMetadata?.unpushedCommits).toBe(3);
      expect(afterPrMetadata?.unpushedCommits).toBe(0);
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    }
  }, 20_000);

  it("uses a published PR head with stale remote refs and no branch tracker", async () => {
    const root = await mkdtemp(makeTempPrefix());
    const primary = path.join(root, "primary");
    const remote = path.join(root, "remote.git");
    const worktree = path.join(root, "feature-worktree");
    const publisher = path.join(root, "publisher");

    try {
      await mkdir(primary);
      await git(root, "init", "--bare", remote);
      await git(primary, "init", "-b", "main");
      await git(primary, "config", "user.email", "test@example.com");
      await git(primary, "config", "user.name", "PwrAgent Test");
      await git(primary, "commit", "--allow-empty", "-m", "base");
      await git(primary, "remote", "add", "origin", remote);
      await git(primary, "push", "origin", "main");
      await git(primary, "worktree", "add", "-b", "feature", worktree, "main");
      await git(worktree, "push", "origin", "feature");
      const staleRemoteHead = (await git(worktree, "rev-parse", "origin/feature")).trim();
      await git(worktree, "commit", "--allow-empty", "-m", "published feature");
      const publishedHead = (await git(worktree, "rev-parse", "HEAD")).trim();
      // Publish from a separate clone, matching an agent that pushes outside
      // this checkout's remote. No push updates another repository's refs, so
      // origin/feature stays stale. Since Git 2.56, a push from this checkout
      // to a URL that matches origin's advances it.
      await git(root, "clone", primary, publisher);
      await git(publisher, "push", remote, `${publishedHead}:refs/heads/feature`);
      expect((await git(worktree, "ls-remote", remote, "refs/heads/feature"))
        .split(/\s+/)[0]).toBe(publishedHead);
      expect((await git(worktree, "rev-parse", "origin/feature")).trim()).toBe(staleRemoteHead);
      expect(await git(worktree, "for-each-ref", "--format=%(upstream)", "refs/heads/feature")).toBe("\n");
      expect((await probeWorktreeWorkingState(worktree))?.unpushedCommits).toBe(1);

      const options = { acceptedPushedCommitShas: [publishedHead] };
      const service = new GitWorkingStateService();
      expect((await probeWorktreeWorkingState(worktree, options))?.unpushedCommits).toBe(0);
      expect((await service.listUnpublishedCommits(worktree, options)).totalCommits).toBe(0);

      await git(worktree, "commit", "--allow-empty", "-m", "local follow-up");
      const localHead = (await git(worktree, "rev-parse", "HEAD")).trim();
      expect((await probeWorktreeWorkingState(worktree, options))?.unpushedCommits).toBe(1);
      const unpublished = await service.listUnpublishedCommits(worktree, options);
      expect(unpublished.totalCommits).toBe(1);
      expect(unpublished.commits.map((commit) => commit.sha)).toEqual([localHead]);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }, 20_000);

  it("falls back to the raw local count when PR exclusion input fails", async () => {
    const mergedPrHeadSha = "a".repeat(40);
    const { runGit, calls } = fakeGit((args) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "origin\n";
      if (args.includes("rev-list")) {
        return args.includes("--stdin") ? undefined : "3\n";
      }
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", {
      runGit,
      acceptedPushedCommitShas: [mergedPrHeadSha],
    });

    expect(state?.unpushedCommits).toBe(3);
    expect(calls.filter((call) => call.args.includes("rev-list"))).toHaveLength(2);
  });

  it("infers the likely base branch and behind-base count from git refs", async () => {
    const headCommit = "a".repeat(40);
    const mainTip = "b".repeat(40);
    const mainBase = "c".repeat(40);
    const releaseTip = "d".repeat(40);
    const releaseBase = "e".repeat(40);
    const { runGit } = fakeGit((args) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "origin\n";
      if (args.includes("rev-parse") && args.includes("--verify")) {
        const target = args[args.length - 1]?.replace(/refs\/(heads|remotes)\//g, "");
        if (target === "HEAD^{commit}") return `${headCommit}\n`;
        if (target === "origin/main^{commit}") return `${mainTip}\n`;
        if (target === "main^{commit}") return `${mainTip}\n`;
        if (target === "releases/4.3^{commit}") return `${releaseTip}\n`;
        if (target === "origin/releases/4.3^{commit}") return `${releaseTip}\n`;
      }
      if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
        return "feature/work\n";
      }
      if (args.includes("config")) return "";
      if (args.includes("symbolic-ref")) return "refs/remotes/origin/main\n";
      if (args.includes("for-each-ref")) {
        return [
          "refs/heads/main",
          "refs/heads/releases/4.3",
          "refs/heads/feature/work",
          "refs/remotes/origin/main",
          "refs/remotes/origin/releases/4.3",
        ].join("\n");
      }
      if (args.includes("merge-base")) {
        if (args.at(-1) === mainTip) return `${mainBase}\n`;
        if (args.at(-1) === releaseTip) return `${releaseBase}\n`;
      }
      if (args.includes("rev-list") && args.includes("--count")) {
        const range = args.at(-1);
        if (range === `${mainBase}..${mainTip}`) return "7\n";
        if (range === `${mainBase}..${headCommit}`) return "30\n";
        if (range === `${releaseBase}..${releaseTip}`) return "2\n";
        if (range === `${releaseBase}..${headCommit}`) return "5\n";
      }
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", { runGit });

    expect(state).toMatchObject({
      baseBranch: "releases/4.3",
      baseCommit: releaseBase,
      baseTipCommit: releaseTip,
      baseBehindCommitCount: 2,
      baseAheadCommitCount: 5,
      isBehindBase: true,
    });
  });

  it("counts a fork branch's distance from the upstream default branch without another Git process", async () => {
    const headCommit = "a".repeat(40);
    const baseCommit = "b".repeat(40);
    const probe = async (refs: string[], remoteHead = "refs/remotes/origin/main\n") => {
      const { runGit, calls } = fakeGit((args) => {
        if (args.includes("--numstat")) return "";
        if (args.includes("status")) return "";
        if (args[args.length - 1] === "--verbose") return "origin\nupstream\n";
        if (args.includes("rev-parse") && args.includes("--verify")) return `${headCommit}\n`;
        if (args.includes("rev-parse") && args.includes("--abbrev-ref")) return "test/benchmark\n";
        if (args.includes("config")) return "";
        if (args.includes("symbolic-ref")) return remoteHead;
        if (args.includes("for-each-ref")) return refs.join("\n");
        if (args.includes("merge-base")) return `${baseCommit}\n`;
        if (args.includes("rev-list") && args.includes("--count")) return "0\n";
        return undefined;
      });
      return { state: await probeWorktreeWorkingState("/repo/wt", { runGit }), calls };
    };
    // The fork's main is synced and current; the upstream has moved on.
    const fork = `refs/remotes/origin/main\0${"1".repeat(40)}\x000 3`;
    const upstream = `refs/remotes/upstream/main\0${"2".repeat(40)}\x0037 3`;
    const withUpstream = await probe([upstream, fork]);
    expect(withUpstream.state).toMatchObject({
      baseBranch: "main",
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 3,
      upstreamBranch: "upstream/main",
      upstreamBehindCommitCount: 37,
    });
    const forkOnly = await probe([fork]);
    expect(forkOnly.state).not.toHaveProperty("upstreamBranch");
    expect(withUpstream.calls).toHaveLength(forkOnly.calls.length);
    // The upstream row compares like with like: a release base is never
    // measured against upstream's main.
    const release = await probe([
      `refs/remotes/origin/release/4.3\0${"3".repeat(40)}\x002 1`,
      upstream,
    ], "");
    expect(release.state).toMatchObject({ baseBranch: "release/4.3" });
    expect(release.state).not.toHaveProperty("upstreamBranch");
    const releaseUpstream = await probe([
      `refs/remotes/origin/release/4.3\0${"3".repeat(40)}\x002 1`,
      `refs/remotes/upstream/release/4.3\0${"4".repeat(40)}\x005 1`,
    ], "");
    expect(releaseUpstream.state).toMatchObject({
      baseBranch: "release/4.3",
      upstreamBranch: "upstream/release/4.3",
      upstreamBehindCommitCount: 5,
    });
  });

  it("keeps cold base inference inside the fixed Git subprocess budget", async () => {
    const candidateCount = 24;
    const baselineGitCommands = 105;
    const workingStateBudget = readProcessFanoutBudget("working-state-probe-100x");
    const headCommit = "a".repeat(40);
    const baseCommit = "b".repeat(40);
    const candidateNames = [
      "main",
      "master",
      "develop",
      "development",
      "trunk",
      ...Array.from(
        { length: candidateCount - 5 },
        (_unused, index) => `release/${index}`,
      ),
    ];
    const { runGit, calls } = fakeGit((args) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "origin\n";
      if (args.includes("rev-parse") && args.includes("--verify")) {
        return `${headCommit}\n`;
      }
      if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
        return "feature/fixed-budget\n";
      }
      if (args.includes("config")) return "";
      if (args.includes("symbolic-ref")) return "refs/remotes/origin/main\n";
      if (args.includes("for-each-ref")) {
        return candidateNames.map((name, index) => {
          const ahead = name === "release/0" ? 1 : index + 10;
          const behind = name === "release/0" ? 2 : index + 20;
          return `refs/remotes/origin/${name}\0${String(index + 1).padStart(40, "0")}\0${ahead} ${behind}`;
        }).join("\n");
      }
      if (args.includes("merge-base")) return `${baseCommit}\n`;
      if (args.includes("rev-list") && args.includes("--count")) return "0\n";
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", { runGit });

    expect(state).toMatchObject({
      baseBranch: "release/0",
      baseCommit,
      baseBehindCommitCount: 1,
      baseAheadCommitCount: 2,
    });
    expect(candidateNames).toHaveLength(candidateCount);
    expect(3 + 5 + (candidateNames.length * 4) + 1).toBe(baselineGitCommands);
    expect(calls).toHaveLength(workingStateBudget.coldGitSpawns);
  });

  it("does not infer a release base for an attached default branch checkout", async () => {
    const mainTip = "1".repeat(40);
    const releaseTip = "2".repeat(40);
    const { runGit } = fakeGit((args) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "origin\n";
      if (args.includes("rev-parse") && args.includes("--verify")) {
        const target = args[args.length - 1];
        if (target === "HEAD^{commit}") return `${mainTip}\n`;
        if (target === "releases/4.3^{commit}") return `${releaseTip}\n`;
      }
      if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
        return "main\n";
      }
      if (args.includes("rev-list") && args.includes("--count")) return "0\n";
      if (
        args.includes("config") ||
        args.includes("symbolic-ref") ||
        args.includes("for-each-ref") ||
        args.includes("merge-base")
      ) {
        throw new Error(`base inference should short-circuit before ${args.join(" ")}`);
      }
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", { runGit });

    expect(state).toEqual({
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      headCommit: "1111111111111111111111111111111111111111",
    });
  });

  it("keeps base metadata when detached HEAD is exactly at the base tip", async () => {
    const baseTip = "f".repeat(40);
    const { runGit } = fakeGit((args) => {
      if (args.includes("--numstat")) return "";
      if (args.includes("status")) return "";
      if (args[args.length - 1] === "--verbose") return "";
      if (args.includes("rev-parse") && args.includes("--verify")) {
        const target = args[args.length - 1];
        if (target === "HEAD^{commit}") return `${baseTip}\n`;
        if (target === "refs/heads/main^{commit}") return `${baseTip}\n`;
      }
      if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
        return "HEAD\n";
      }
      if (args.includes("symbolic-ref")) return "";
      if (args.includes("for-each-ref")) return "refs/heads/main\n";
      if (args.includes("merge-base")) return `${baseTip}\n`;
      if (args.includes("rev-list") && args.includes("--count")) return "0\n";
      return undefined;
    });

    const state = await probeWorktreeWorkingState("/repo/wt", { runGit });

    expect(state).toMatchObject({
      baseBranch: "main",
      baseCommit: baseTip,
      baseTipCommit: baseTip,
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 0,
      isBehindBase: false,
    });
  });

  it("returns undefined when the directory is not a git checkout", async () => {
    const { runGit } = fakeGit(() => undefined);
    expect(await probeWorktreeWorkingState("/not/a/repo", { runGit })).toBeUndefined();
  });

  it("matches real git rev-list and merge-base for upstream/main in a 3-remote checkout", async () => {
    const root = await mkdtemp(makeTempPrefix());
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.name", "PwrAgent Test");
      await git(root, "config", "user.email", "test@example.com");
      await git(root, "commit", "--allow-empty", "-m", "common ancestor");
      const ancestor = (await git(root, "rev-parse", "HEAD")).trim();

      // origin/main diverges by 3 commits (like pwrdrvr/PwrDisk).
      await git(root, "commit", "--allow-empty", "-m", "origin 1");
      await git(root, "commit", "--allow-empty", "-m", "origin 2");
      await git(root, "commit", "--allow-empty", "-m", "origin 3");
      const originTip = (await git(root, "rev-parse", "HEAD")).trim();
      await git(root, "remote", "add", "origin", "git@github.com:pwrdrvr/PwrDisk.git");
      await git(root, "remote", "add", "huntharo", "git@github.com:huntharo/disktree.git");
      await git(root, "remote", "add", "upstream", "git@github.com:tobi/disktree.git");
      await git(root, "update-ref", "refs/remotes/origin/main", originTip);
      await git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      await git(root, "update-ref", "refs/remotes/huntharo/main", ancestor);

      // upstream/main advances by 2 commits from common ancestor.
      await git(root, "checkout", "-b", "ci/memory-budget-gate", ancestor);
      await git(root, "commit", "--allow-empty", "-m", "upstream 1");
      await git(root, "commit", "--allow-empty", "-m", "upstream 2");
      const upstreamTip = (await git(root, "rev-parse", "HEAD")).trim();
      await git(root, "update-ref", "refs/remotes/upstream/main", upstreamTip);
      await git(root, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");

      // Feature branch adds 1 commit on top of upstream/main.
      await git(root, "commit", "--allow-empty", "-m", "ci memory budget test");

      const expectedMergeBase = (await git(root, "merge-base", "HEAD", "refs/remotes/upstream/main")).trim();
      const [expectedBehind, expectedAhead] = (
        await git(root, "rev-list", "--left-right", "--count", "refs/remotes/upstream/main...HEAD")
      ).trim().split(/\s+/).map(Number);

      const state = await probeWorktreeWorkingState(root, {
        runGit: async (_cwd, args) => git(root, ...args),
      });

      expect(state).toMatchObject({
        baseBranch: "upstream/main",
        baseRepository: "github.com/tobi/disktree",
        baseCommit: expectedMergeBase,
        baseTipCommit: upstreamTip,
        baseBehindCommitCount: expectedBehind,
        baseAheadCommitCount: expectedAhead,
        isBehindBase: false,
      });
      expect(state).not.toHaveProperty("upstreamBranch");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("honors a same-name fork base but ignores the topic's own tracking ref", async () => {
    const root = await mkdtemp(makeTempPrefix());
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.name", "PwrAgent Test");
      await git(root, "config", "user.email", "test@example.com");
      await git(root, "commit", "--allow-empty", "-m", "main");
      await git(root, "checkout", "-b", "feat/topic");
      await git(root, "remote", "add", "origin", "https://github.com/parent/app.git");
      await git(root, "remote", "add", "fork", "https://github.com/contributor/app.git");
      await writeFile(path.join(root, "file.txt"), "parent\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "parent topic");
      await git(root, "update-ref", "refs/remotes/origin/feat/topic", "HEAD");
      await writeFile(path.join(root, "file.txt"), "parent\nchange\n");
      await git(root, "commit", "-am", "fork change");
      await git(root, "update-ref", "refs/remotes/fork/feat/topic", "HEAD");
      await git(root, "branch", "--set-upstream-to=fork/feat/topic");
      const read = () => probeWorktreeWorkingState(root, {
        runGit: async (_cwd, args) => git(root, ...args),
      });
      await git(root, "config", "branch.feat/topic.vscode-merge-base", "origin/feat/topic");
      expect(await read()).toMatchObject({
        baseRepository: "github.com/parent/app",
        baseTipCommit: (await git(root, "rev-parse", "origin/feat/topic")).trim(),
        baseAheadCommitCount: 1, baseDiffAdditions: 1,
      });
      await git(root, "config", "branch.feat/topic.vscode-merge-base", "fork/feat/topic");
      expect(await read()).toMatchObject({ baseBranch: "main", baseAheadCommitCount: 2, baseDiffAdditions: 2 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Oracle: the committed diff a pull request from this branch would show is
  // Git's three-dot diff against the base. A branch with everything committed
  // and no PR yet must still report it; uncommitted work is not part of it.
  it("reports two unpushed maintenance commits against main like a pull request would", async () => {
    const root = await mkdtemp(makeTempPrefix());
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.name", "PwrAgent Test");
      await git(root, "config", "user.email", "test@example.com");
      // A forge finds renames whatever this checkout's config says.
      await git(root, "config", "diff.renames", "false");
      await writeFile(path.join(root, "kept.txt"), "one\ntwo\nthree\n");
      await writeFile(path.join(root, "moved.txt"), "a\nb\nc\nd\n");
      await writeFile(path.join(root, "gone.txt"), "x\ny\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "base");

      await git(root, "checkout", "-b", "maintenance/recover-stale-pack-pins");
      await writeFile(path.join(root, "kept.txt"), "one\nTWO\nthree\nfour\n");
      await git(root, "mv", "moved.txt", "renamed.txt");
      await git(root, "rm", "-q", "gone.txt");
      await writeFile(path.join(root, "logo.png"), Buffer.from([0, 1, 2, 3, 0, 255]));
      await git(root, "add", ".");
      await git(root, "commit", "-m", "feature 1");
      await writeFile(path.join(root, "added.txt"), "new 1\nnew 2\nnew 3\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "feature 2");

      // main moves on: its new commits are not the branch's changes.
      await git(root, "checkout", "-q", "main");
      await writeFile(path.join(root, "main-only.txt"), "m1\nm2\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "main moves");
      await git(root, "checkout", "-q", "maintenance/recover-stale-pack-pins");

      await git(root, "remote", "add", "origin", root);
      await git(root, "update-ref", "refs/remotes/origin/main", "main");
      await git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      // Uncommitted work stays in the dirty totals only.
      await writeFile(path.join(root, "kept.txt"), "one\nTWO\nthree\nfour\nfive\n");
      await writeFile(path.join(root, "scratch.txt"), "draft\n");

      const oracle = (await git(root, "diff", "--numstat", "--find-renames", "main...HEAD"))
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t"));
      const sum = (column: 0 | 1): number => oracle.reduce(
        (total, fields) => total + (fields[column] === "-" ? 0 : Number(fields[column])),
        0,
      );

      const state = await probeWorktreeWorkingState(root, {
        runGit: async (_cwd, args) => git(root, ...args),
      });

      expect(state).toMatchObject({
        baseBranch: "main",
        baseAheadCommitCount: 2,
        baseBehindCommitCount: 1,
        unpushedCommits: 2,
        baseDiffFiles: oracle.length,
        baseDiffAdditions: sum(0),
        baseDiffDeletions: sum(1),
        dirtyAdditions: 2,
        dirtyDeletions: 0,
      });
      // kept.txt, the rename, gone.txt, logo.png and added.txt.
      expect(oracle).toHaveLength(5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs the branch diff once per base and head across real refreshes", async () => {
    const root = await mkdtemp(makeTempPrefix());
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.name", "PwrAgent Test");
      await git(root, "config", "user.email", "test@example.com");
      await writeFile(path.join(root, "kept.txt"), "one\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "base");
      await git(root, "checkout", "-b", "feat/refresh");
      await writeFile(path.join(root, "kept.txt"), "one\ntwo\n");
      await git(root, "commit", "-am", "feature 1");

      const diffs: string[][] = [];
      const service = new GitWorkingStateService({
        runGit: async (_cwd, args) => {
          if (args.includes("diff") && args.includes("--find-renames")) diffs.push(args);
          return git(root, ...args);
        },
      });
      const read = async () => {
        service.invalidate(root);
        return service.readWorkingState(root);
      };

      expect(await read()).toMatchObject({ baseDiffAdditions: 1, baseDiffDeletions: 0 });
      expect(await read()).toMatchObject({ baseDiffAdditions: 1, baseDiffDeletions: 0 });
      expect(diffs).toHaveLength(1);

      await writeFile(path.join(root, "kept.txt"), "ONE\ntwo\nthree\n");
      await git(root, "commit", "-am", "feature 2");
      expect(await read()).toMatchObject({ baseDiffAdditions: 3, baseDiffDeletions: 1 });
      expect(diffs).toHaveLength(2);
      // The diff names the commit it measured, never the moving HEAD.
      expect(diffs.at(-1)!.at(-1)).toBe((await git(root, "rev-parse", "HEAD")).trim());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports no branch diff when HEAD has no commits past its base", async () => {
    const root = await mkdtemp(makeTempPrefix());
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.name", "PwrAgent Test");
      await git(root, "config", "user.email", "test@example.com");
      await writeFile(path.join(root, "kept.txt"), "one\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "base");
      await git(root, "checkout", "-b", "feat/no-commits-yet");
      await writeFile(path.join(root, "kept.txt"), "one\ntwo\n");

      const state = await probeWorktreeWorkingState(root, {
        runGit: async (_cwd, args) => git(root, ...args),
      });

      expect(state).toMatchObject({ baseBranch: "main", baseAheadCommitCount: 0, dirtyAdditions: 1 });
      expect(state).not.toHaveProperty("baseDiffFiles");
      expect(state).not.toHaveProperty("baseDiffAdditions");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("includes cheap untracked text additions in the dirty working-state totals", async () => {
    const tmpRoot = await mkdtemp(makeTempPrefix());
    try {
      await writeFile(path.join(tmpRoot, "note.txt"), "alpha\nbeta\n", "utf8");
      await writeFile(path.join(tmpRoot, "archive.zip"), Buffer.from([0, 1, 2, 3]));
      const { runGit } = fakeGit((args) => {
        if (args.includes("--numstat")) return "3\t1\tsrc/a.ts\n";
        if (args.includes("status")) {
          return " M src/a.ts\0?? note.txt\0?? archive.zip\0?? scratch/\0";
        }
        if (args[args.length - 1] === "--verbose") return "";
        return undefined;
      });

      const state = await probeWorktreeWorkingState(tmpRoot, { runGit });

      expect(state).toEqual({
        dirtyFiles: 4,
        dirtyAdditions: 5,
        dirtyDeletions: 1,
        untrackedFiles: 3,
        unpushedCommits: 0,
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("expands collapsed untracked directories before computing dirty totals", async () => {
    const tmpRoot = await mkdtemp(makeTempPrefix());
    try {
      const skillRoot = path.join(tmpRoot, ".codex", "skills", "diagnose-jvm-memory");
      await mkdir(path.join(skillRoot, "agents"), { recursive: true });
      await mkdir(path.join(skillRoot, "references"), { recursive: true });
      await writeFile(path.join(skillRoot, "SKILL.md"), "one\ntwo\n", "utf8");
      await writeFile(path.join(skillRoot, "agents", "openai.yaml"), "agent\n", "utf8");
      await writeFile(
        path.join(skillRoot, "references", "example-jvm-memory.md"),
        "alpha\nbeta\ngamma\n",
        "utf8",
      );
      const { runGit } = fakeGit((args) => {
        if (args.includes("--numstat")) return "";
        if (args.includes("status")) return "?? .codex/skills/\0";
        if (args.includes("ls-files")) {
          return [
            ".codex/skills/diagnose-jvm-memory/SKILL.md",
            ".codex/skills/diagnose-jvm-memory/agents/openai.yaml",
            ".codex/skills/diagnose-jvm-memory/references/example-jvm-memory.md",
          ].join("\0");
        }
        if (args[args.length - 1] === "--verbose") return "";
        return undefined;
      });

      const state = await probeWorktreeWorkingState(tmpRoot, { runGit });

      expect(state).toEqual({
        dirtyFiles: 3,
        dirtyAdditions: 6,
        dirtyDeletions: 0,
        untrackedFiles: 3,
        unpushedCommits: 0,
      });
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("GitWorkingStateService", () => {
  it("coalesces concurrent probes of the same worktree into one git run", async () => {
    const responder = vi.fn(respondWorkingState);
    const { runGit } = fakeGit(responder);
    const service = new GitWorkingStateService({ runGit });

    const [a, b] = await Promise.all([
      service.readWorkingState("/repo/wt"),
      service.readWorkingState("/repo/wt"),
    ]);

    expect(a).toEqual(b);
    // numstat + status + remote + base HEAD probe + rev-list = 5 git calls for ONE probe.
    expect(responder).toHaveBeenCalledTimes(5);
  });

  it("serves a fresh cache entry without re-probing, and re-probes after invalidate", async () => {
    const responder = vi.fn(respondWorkingState);
    const { runGit } = fakeGit(responder);
    const service = new GitWorkingStateService({ runGit, cacheTtlMs: 60_000 });

    await service.readWorkingState("/repo/wt");
    expect(responder).toHaveBeenCalledTimes(5);

    await service.readWorkingState("/repo/wt");
    expect(responder).toHaveBeenCalledTimes(5); // cached

    service.invalidate("/repo/wt");
    await service.readWorkingState("/repo/wt");
    expect(responder).toHaveBeenCalledTimes(10); // re-probed
  });

  it("invalidates only the changed worktree's variants without scanning other paths", async () => {
    const service = new GitWorkingStateService({
      cacheTtlMs: 60_000,
      runGit: async (_cwd, args) => args.includes("--numstat") ? "1\t0\tfile" : "",
    });
    const paths = Array.from({ length: 32 }, (_, i) => `/repo/${i}`);
    const read = (path: string) => Promise.all([
      service.readWorkingState(path),
      service.readWorkingState(path, { acceptedPushedCommitShas: ["a".repeat(40)] }),
    ]);
    const before = await Promise.all(paths.map(read));
    const startsWith = vi.spyOn(String.prototype, "startsWith");
    try {
      service.invalidate("/repo/1");
      service.invalidate("/repo/missing");
      const visits = startsWith.mock.calls.filter(([prefix]) => prefix === "/repo/1\0" || prefix === "/repo/missing\0");
      expect(visits.length).toBeLessThanOrEqual(4);
    } finally {
      startsWith.mockRestore();
    }
    for (const [i, path] of paths.entries()) {
      const after = await read(path);
      for (const [variant, state] of after.entries()) {
        expect(state?.dirtyAdditions).toBe(1);
        expect(state === before[i][variant]).toBe(i !== 1);
      }
    }
  });

  it("streams entries for many worktrees", async () => {
    const { runGit } = fakeGit(respondWorkingState);
    const service = new GitWorkingStateService({ runGit });

    const seen = new Map<string, unknown>();
    for await (const entry of service.readWorkingStateEntries([
      "/repo/one",
      "/repo/two",
    ])) {
      seen.set(entry.worktreePath, entry.gitWorkingState);
    }

    expect([...seen.keys()].sort()).toEqual(["/repo/one", "/repo/two"]);
    expect(seen.get("/repo/one")).toMatchObject({ dirtyFiles: 4 });
  });

  it("lists other worktree changes with excluded turn paths filtered before the cap", async () => {
    const worktreePath = "/repo/wt";
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) {
        return [
          " M src/turn.ts",
          " M docs/PwrAgnt v2.html",
          "A  src/other-b.ts",
          "?? scratch/",
          "",
        ].join("\0");
      }
      if (args.includes("--numstat")) {
        return "2\t1\tdocs/PwrAgnt v2.html\n4\t0\tsrc/other-b.ts\n";
      }
      if (args.includes("ls-files")) {
        return "scratch/new.txt\0";
      }
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listOtherChanges(worktreePath, {
      excludePaths: [`${worktreePath}/src/turn.ts`],
      maxFiles: 2,
    });

    expect(response).toEqual({
      changes: [
        {
          path: normalizeTestPath(`${worktreePath}/docs/PwrAgnt v2.html`),
          repoPath: "docs/PwrAgnt v2.html",
          status: "modified",
          staged: false,
          unstaged: true,
          additions: 2,
          removals: 1,
        },
        {
          path: normalizeTestPath(`${worktreePath}/src/other-b.ts`),
          repoPath: "src/other-b.ts",
          status: "added",
          staged: true,
          unstaged: false,
          additions: 4,
          removals: 0,
        },
      ],
      totalChanges: 3,
      truncated: true,
      maxFiles: 2,
    });
  });

  it("expands collapsed untracked directories without an unbounded status scan", async () => {
    const worktreePath = "/repo/wt";
    const { runGit, calls } = fakeGit((args) => {
      if (args.includes("status")) {
        return "?? .tmp/\0";
      }
      if (args.includes("ls-files")) {
        return ".tmp/monitors/run/stdout.log\0.tmp/monitors/run/stderr.log\0";
      }
      if (args.includes("--numstat")) return "";
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listOtherChanges(worktreePath);

    expect(
      calls.some(
        (call) =>
          call.args.includes("status") &&
          call.args.includes("--untracked-files=normal"),
      ),
    ).toBe(true);
    expect(calls.some((call) => call.args.includes("ls-files"))).toBe(true);
    expect(response.changes).toEqual([
      {
        path: normalizeTestPath(`${worktreePath}/.tmp/monitors/run/stdout.log`),
        repoPath: ".tmp/monitors/run/stdout.log",
        status: "untracked",
        staged: false,
        unstaged: true,
      },
      {
        path: normalizeTestPath(`${worktreePath}/.tmp/monitors/run/stderr.log`),
        repoPath: ".tmp/monitors/run/stderr.log",
        status: "untracked",
        staged: false,
        unstaged: true,
      },
    ]);
  });

  it("caps expansion of large untracked directory trees", async () => {
    const worktreePath = "/repo/wt";
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) return "?? node_modules/\0";
      if (args.includes("ls-files")) {
        return [
          "node_modules/a.js",
          "node_modules/b.js",
          "node_modules/c.js",
          "node_modules/d.js",
        ].join("\0");
      }
      if (args.includes("--numstat")) return "";
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listOtherChanges(worktreePath, { maxFiles: 2 });

    expect(response.changes).toEqual([
      {
        path: normalizeTestPath(`${worktreePath}/node_modules/a.js`),
        repoPath: "node_modules/a.js",
        status: "untracked",
        staged: false,
        unstaged: true,
      },
      {
        path: normalizeTestPath(`${worktreePath}/node_modules/b.js`),
        repoPath: "node_modules/b.js",
        status: "untracked",
        staged: false,
        unstaged: true,
      },
    ]);
    expect(response.totalChanges).toBe(3);
    expect(response.truncated).toBe(true);
  });

  it("does not let excluded files consume the untracked directory expansion cap", async () => {
    const worktreePath = "/repo/wt";
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) return "?? scratch/\0";
      if (args.includes("ls-files")) {
        return [
          "scratch/turn-a.txt",
          "scratch/turn-b.txt",
          "scratch/other.txt",
        ].join("\0");
      }
      if (args.includes("--numstat")) return "";
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listOtherChanges(worktreePath, {
      excludePaths: [
        `${worktreePath}/scratch/turn-a.txt`,
        `${worktreePath}/scratch/turn-b.txt`,
      ],
      maxFiles: 1,
    });

    expect(response.changes).toEqual([
      {
        path: normalizeTestPath(`${worktreePath}/scratch/other.txt`),
        repoPath: "scratch/other.txt",
        status: "untracked",
        staged: false,
        unstaged: true,
      },
    ]);
    expect(response.totalChanges).toBe(1);
    expect(response.truncated).toBe(false);
  });

  it("caps displayed changes from any single top-level directory", async () => {
    const worktreePath = "/repo/wt";
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) return "?? node_modules/\0?? src/readme.md\0";
      if (args.includes("ls-files")) {
        return Array.from(
          { length: 25 },
          (_, index) => `node_modules/pkg-${index}.js`,
        ).join("\0");
      }
      if (args.includes("--numstat")) return "";
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listOtherChanges(worktreePath);

    expect(
      response.changes.filter((change) =>
        change.repoPath.startsWith("node_modules/"),
      ),
    ).toHaveLength(20);
    expect(response.changes.at(-1)).toMatchObject({
      repoPath: "src/readme.md",
      status: "untracked",
    });
    expect(response.totalChanges).toBe(22);
    expect(response.truncated).toBe(true);
  });

  it("recovers unstaged status records after git stdout trimming", async () => {
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) {
        return "M apps/desktop/src/main/__tests__/git-working-state-service.test.ts\0";
      }
      if (args.includes("--numstat")) {
        return "";
      }
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listOtherChanges("/repo/wt", {
      excludePaths: [
        "/repo/wt/apps/desktop/src/main/__tests__/git-working-state-service.test.ts",
      ],
    });

    expect(response.changes).toEqual([]);
    expect(response.totalChanges).toBe(0);
  });

  it("reports added-line totals for small untracked text files and byte sizes for binary files", async () => {
    const tmpRoot = await mkdtemp(makeTempPrefix());
    try {
      await writeFile(path.join(tmpRoot, "note.txt"), "alpha\nbeta\n", "utf8");
      await writeFile(path.join(tmpRoot, "archive.zip"), Buffer.from([0, 1, 2, 3]));
      const { runGit } = fakeGit((args) => {
        if (args.includes("status")) return "?? note.txt\0?? archive.zip\0";
        if (args.includes("--numstat")) return "";
        return undefined;
      });
      const service = new GitWorkingStateService({ runGit });

      const response = await service.listOtherChanges(tmpRoot);

      expect(response.changes).toEqual([
        {
          path: normalizeTestPath(path.join(tmpRoot, "note.txt")),
          repoPath: "note.txt",
          status: "untracked",
          staged: false,
          unstaged: true,
          sizeBytes: 11,
          additions: 2,
          removals: 0,
        },
        {
          path: normalizeTestPath(path.join(tmpRoot, "archive.zip")),
          repoPath: "archive.zip",
          status: "untracked",
          staged: false,
          unstaged: true,
          binary: true,
          sizeBytes: 4,
        },
      ]);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("does not report line totals for tracked binary changes", async () => {
    const tmpRoot = await mkdtemp(makeTempPrefix());
    try {
      await writeFile(path.join(tmpRoot, "asset.png"), Buffer.from([0, 1, 2]));
      const { runGit } = fakeGit((args) => {
        if (args.includes("status")) return " M asset.png\0";
        if (args.includes("--numstat")) return "-\t-\tasset.png\n";
        return undefined;
      });
      const service = new GitWorkingStateService({ runGit });

      const response = await service.listOtherChanges(tmpRoot);

      expect(response.changes).toEqual([
        {
          path: normalizeTestPath(path.join(tmpRoot, "asset.png")),
          repoPath: "asset.png",
          status: "modified",
          staged: false,
          unstaged: true,
          binary: true,
          sizeBytes: 3,
        },
      ]);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("lists unpublished commit files and loads their diffs on demand", async () => {
    const root = await mkdtemp(makeTempPrefix());
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");

    try {
      await mkdir(repo);
      await git(root, "init", "--bare", remote);
      await git(repo, "init", "-b", "main");
      await git(repo, "config", "user.email", "test@example.com");
      await git(repo, "config", "user.name", "PwrAgent Test");
      await writeFile(path.join(repo, "tracked.txt"), "base\n");
      await git(repo, "add", "tracked.txt");
      await git(repo, "commit", "-m", "base");
      await git(repo, "remote", "add", "origin", remote);
      await git(repo, "push", "-u", "origin", "main");
      const pushedSha = (await git(repo, "rev-parse", "HEAD")).trim();

      await writeFile(path.join(repo, "tracked.txt"), "base\nlocal\n");
      await writeFile(path.join(repo, "café.txt"), "new\n");
      await git(repo, "add", "tracked.txt", "café.txt");
      await git(repo, "commit", "-m", "local changes");
      const localSha = (await git(repo, "rev-parse", "HEAD")).trim();
      await git(repo, "checkout", "--detach");

      const service = new GitWorkingStateService();
      const response = await service.listUnpublishedCommits(repo);

      expect(response).toMatchObject({
        totalCommits: 1,
        truncated: false,
        commits: [
          {
            sha: localSha,
            subject: "local changes",
            totalFiles: 2,
            filesTruncated: false,
            additions: 2,
            removals: 0,
          },
        ],
      });
      expect(response.commits[0]?.files.map((file) => file.repoPath).sort())
        .toEqual(["café.txt", "tracked.txt"]);

      const detail = await service.getUnpublishedCommitDiff(
        repo,
        localSha,
        path.join(repo, "tracked.txt"),
      );
      expect(detail.detail?.fileDiff).toMatchObject({
        kind: "update",
        additions: 1,
        removals: 0,
      });
      expect(detail.detail?.fileDiff?.diff).toContain("+local");

      const pushed = await service.getUnpublishedCommitDiff(
        repo,
        pushedSha,
        path.join(repo, "tracked.txt"),
      );
      expect(pushed.detail).toBeUndefined();

      const accepted = await service.listUnpublishedCommits(repo, {
        acceptedPushedCommitShas: [localSha],
      });
      expect(accepted.commits).toEqual([]);
      expect(accepted.totalCommits).toBe(0);
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    }
  }, 20_000);

  it("preserves tabs and newlines in NUL-delimited unpublished paths", async () => {
    const sha = "a".repeat(40);
    const repoPath = "folder/odd\tline\nname.txt";
    const summaryOutput = [
      sha,
      sha.slice(0, 7),
      "odd path",
      "1718000000",
      `\n3\t1\t${repoPath}`,
    ].join("\0") + "\0";
    const { runGit, calls } = fakeGit((args) => {
      if (args[args.length - 1] === "remote") return "origin\n";
      if (args.includes("--count")) return "1\n";
      if (args.includes("--max-count=21")) return `${sha}\n`;
      if (args.includes("show")) return summaryOutput;
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listUnpublishedCommits("/repo/wt");

    expect(response.commits[0]?.files[0]).toMatchObject({
      path: normalizeTestPath(path.join("/repo/wt", repoPath)),
      repoPath,
      additions: 3,
      removals: 1,
    });
    expect(calls.find((call) => call.args.includes("show"))?.args)
      .toEqual(expect.arrayContaining(["--first-parent", "--numstat", "-z"]));
  });

  it("bounds concurrent unpublished commit summary probes", async () => {
    const shas = Array.from(
      { length: 12 },
      (_, index) => index.toString(16).padStart(40, "0"),
    );
    let activeShows = 0;
    let maxActiveShows = 0;
    const runGit = vi.fn(async (
      _cwd: string,
      args: string[],
    ): Promise<string> => {
      if (args[args.length - 1] === "remote") return "origin\n";
      if (args.includes("--count")) return `${shas.length}\n`;
      if (args.includes("--max-count=21")) return `${shas.join("\n")}\n`;
      if (args.includes("show")) {
        const sha = args.at(-2) ?? "";
        activeShows += 1;
        maxActiveShows = Math.max(maxActiveShows, activeShows);
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        activeShows -= 1;
        return [
          sha,
          sha.slice(0, 7),
          `commit ${sha.slice(-2)}`,
          "1718000000",
          "\n1\t0\tfile.txt",
        ].join("\0") + "\0";
      }
      throw new Error(`unexpected git invocation: ${args.join(" ")}`);
    });
    const service = new GitWorkingStateService({ runGit });

    const response = await service.listUnpublishedCommits("/repo/wt");

    expect(response.commits.map((commit) => commit.sha)).toEqual(shas);
    expect(maxActiveShows).toBeGreaterThan(1);
    expect(maxActiveShows).toBeLessThanOrEqual(4);
  });

  it("summarizes and loads a merge commit against its first parent", async () => {
    const root = await mkdtemp(makeTempPrefix());
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");

    try {
      await mkdir(repo);
      await git(root, "init", "--bare", remote);
      await git(repo, "init", "-b", "main");
      await git(repo, "config", "user.email", "test@example.com");
      await git(repo, "config", "user.name", "PwrAgent Test");
      await writeFile(path.join(repo, "base.txt"), "base\n");
      await git(repo, "add", "base.txt");
      await git(repo, "commit", "-m", "base");
      await git(repo, "remote", "add", "origin", remote);
      await git(repo, "push", "-u", "origin", "main");

      await git(repo, "checkout", "-b", "feature");
      await writeFile(path.join(repo, "feature.txt"), "merged content\n");
      await git(repo, "add", "feature.txt");
      await git(repo, "commit", "-m", "feature work");
      await git(repo, "push", "-u", "origin", "feature");
      await git(repo, "checkout", "main");
      await git(repo, "merge", "--no-ff", "feature", "-m", "merge feature");
      const mergeSha = (await git(repo, "rev-parse", "HEAD")).trim();

      const service = new GitWorkingStateService();
      const response = await service.listUnpublishedCommits(repo);

      expect(response).toMatchObject({
        totalCommits: 1,
        commits: [
          {
            sha: mergeSha,
            subject: "merge feature",
            totalFiles: 1,
            additions: 1,
            removals: 0,
          },
        ],
      });
      expect(response.commits[0]?.files[0]?.repoPath).toBe("feature.txt");

      const detail = await service.getUnpublishedCommitDiff(
        repo,
        mergeSha,
        path.join(repo, "feature.txt"),
      );
      expect(detail.detail?.fileDiff).toMatchObject({
        kind: "add",
        additions: 1,
        removals: 0,
      });
      expect(detail.detail?.fileDiff?.diff).toContain("+merged content");
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    }
  }, 20_000);

  it("builds a single-file diff on demand for an untracked file", async () => {
    const tmpRoot = await mkdtemp(makeTempPrefix());
    const filePath = path.join(tmpRoot, "note.txt");
    await writeFile(filePath, "hello\nworld\n", "utf8");
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) return "?? note.txt";
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    try {
      const response = await service.getOtherChangeDiff(tmpRoot, filePath);

      expect(response.detail?.fileDiff).toMatchObject({
        kind: "add",
        additions: 2,
        removals: 0,
      });
      expect(response.detail?.fileDiff?.diff).toContain("+++ b/note.txt");
      expect(response.detail?.fileDiff?.diff).toContain("+hello");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("does not build an edited-file detail for an untracked directory", async () => {
    const tmpRoot = await mkdtemp(makeTempPrefix());
    const dirPath = path.join(tmpRoot, ".tmp");
    await mkdir(dirPath);
    const { runGit } = fakeGit((args) => {
      if (args.includes("status")) return "?? .tmp/";
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    try {
      const response = await service.getOtherChangeDiff(tmpRoot, dirPath);

      expect(response.detail).toBeUndefined();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("nested linked worktrees", () => {
  async function createCheckoutWithNestedWorktree(): Promise<{
    root: string;
    primary: string;
    nested: string;
  }> {
    const root = await mkdtemp(makeTempPrefix());
    const primary = path.join(root, "primary");
    await mkdir(primary);
    await git(primary, "init", "-b", "main");
    await git(primary, "config", "user.email", "test@example.com");
    await git(primary, "config", "user.name", "PwrAgent Test");
    await writeFile(path.join(primary, "base.txt"), "base\n");
    await git(primary, "add", "base.txt");
    await git(primary, "commit", "-m", "base");
    // Claude Code creates linked worktrees of the same repository here.
    const nested = path.join(primary, ".claude", "worktrees", "agent-a14a89e0");
    await git(primary, "worktree", "add", "-b", "agent", nested);
    await writeFile(path.join(nested, "agent-work.txt"), "agent\n");
    return { root, primary, nested };
  }

  async function removeRoot(root: string): Promise<void> {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  it("does not count a nested worktree of the same repository as an uncommitted change", async () => {
    const { root, primary } = await createCheckoutWithNestedWorktree();
    try {
      // Git itself reports the nested checkout as untracked content.
      expect(await git(primary, "status", "--porcelain")).toBe("?? .claude/\n");

      const state = await probeWorktreeWorkingState(primary);
      const changes = await new GitWorkingStateService().listOtherChanges(primary);

      expect(state).toMatchObject({ dirtyFiles: 0, untrackedFiles: 0 });
      expect(changes).toMatchObject({ changes: [], totalChanges: 0, truncated: false });
    } finally {
      await removeRoot(root);
    }
  }, 20_000);

  it("still reports a stray file beside the nested worktree and an independent nested repository", async () => {
    const { root, primary } = await createCheckoutWithNestedWorktree();
    try {
      await writeFile(path.join(primary, ".claude", "notes.md"), "stray\n");
      const independent = path.join(primary, "vendor", "tool");
      await mkdir(independent, { recursive: true });
      await git(independent, "init", "-b", "main");

      const state = await probeWorktreeWorkingState(primary);
      const changes = await new GitWorkingStateService().listOtherChanges(primary);

      // notes.md, plus the independent repository, which is not a worktree
      // of this one and so stays visible.
      expect(state).toMatchObject({ dirtyFiles: 2, untrackedFiles: 2 });
      expect(changes.changes.map((change) => change.repoPath)).toEqual([".claude/notes.md"]);
    } finally {
      await removeRoot(root);
    }
  }, 20_000);

  it("reads the nested worktree's own changes when it is the checkout being read", async () => {
    const { root, nested } = await createCheckoutWithNestedWorktree();
    try {
      const state = await probeWorktreeWorkingState(nested);

      expect(state).toMatchObject({ dirtyFiles: 1, untrackedFiles: 1 });
    } finally {
      await removeRoot(root);
    }
  }, 20_000);
});

describe("GitWorkingStateService.resolveEditCommitStates", () => {
  function respondCommitStates(args: string[]): string | undefined {
    if (args.includes("diff") && args.includes("--name-only")) {
      return "src/a.ts\n"; // a.ts still has uncommitted changes
    }
    if (args.includes("ls-files")) {
      return ""; // nothing untracked
    }
    if (args.includes("log")) {
      const paths = args.slice(args.indexOf("--") + 1);
      if (paths.some((p) => p.endsWith("/src/b.ts"))) return `${"b".repeat(40)}\n`;
      if (paths.some((p) => p.endsWith("/src/c.ts"))) return `${"c".repeat(40)}\n`;
      return "";
    }
    if (args.includes("rev-list")) {
      const sha = args[args.indexOf("-1") + 1];
      // c-commit is local-only (rev-list returns it); b-commit is pushed (empty).
      return sha?.startsWith("c") ? sha : "";
    }
    return undefined;
  }

  it("classifies groups as uncommitted vs committed with sha + push state", async () => {
    const { runGit, calls } = fakeGit(respondCommitStates);
    const service = new GitWorkingStateService({ runGit });

    const states = await service.resolveEditCommitStates("/repo/wt", [
      { key: "g-a", paths: ["/repo/wt/src/a.ts"] },
      { key: "g-b", paths: ["/repo/wt/src/b.ts"] },
      { key: "g-c", paths: ["/repo/wt/src/c.ts"] },
      // Not dirty (git ignores it) and no commit in history — e.g. a
      // `.gitignore`'d PR.md the agent wrote. Must NOT be "committed".
      { key: "g-ignored", paths: ["/repo/wt/PR.md"] },
    ]);

    expect(states["g-a"]).toEqual({ committed: false });
    expect(states["g-b"]).toEqual({
      committed: true,
      commitSha: "b".repeat(40),
      shortSha: "bbbbbbb",
      pushed: true,
    });
    expect(states["g-c"]).toEqual({
      committed: true,
      commitSha: "c".repeat(40),
      shortSha: "ccccccc",
      pushed: false,
    });
    expect(states["g-ignored"]).toEqual({ committed: false });
    // Every probe is lock-safe.
    for (const call of calls) {
      expect(call.args[0]).toBe("--no-optional-locks");
    }
  });

  it("flags gitignored paths and excludes them from the committed judgement", async () => {
    const responder = (args: string[]): string | undefined => {
      if (args.includes("diff") && args.includes("--name-only")) return "";
      if (args.includes("ls-files")) return "";
      if (args.includes("check-ignore")) {
        // Report the relative inputs ending in PR.md as ignored.
        const inputs = args.slice(args.indexOf("--") + 1);
        return inputs.filter((value) => value.endsWith("PR.md")).join("\n");
      }
      if (args.includes("log")) {
        const paths = args.slice(args.indexOf("--") + 1);
        return paths.some((p) => p.endsWith("src/b.ts"))
          ? `${"b".repeat(40)}\n`
          : "";
      }
      if (args.includes("rev-list")) return ""; // pushed
      return undefined;
    };
    const { runGit, calls } = fakeGit(responder);
    const service = new GitWorkingStateService({ runGit });

    const states = await service.resolveEditCommitStates("/repo/wt", [
      // Mixed: a committed tracked file alongside a gitignored one. The group
      // still reads committed/pushed from the tracked file, but the ignored
      // file is surfaced separately rather than implied committed.
      { key: "g-mixed", paths: ["/repo/wt/src/b.ts", "/repo/wt/PR.md"] },
      // All-ignored: no tracked files ⇒ not committed, but flagged ignored.
      { key: "g-ignored", paths: ["/repo/wt/PR.md"] },
    ]);

    expect(states["g-mixed"]).toEqual({
      committed: true,
      commitSha: "b".repeat(40),
      shortSha: "bbbbbbb",
      pushed: true,
      ignoredPaths: ["/repo/wt/PR.md"],
    });
    expect(states["g-ignored"]).toEqual({
      committed: false,
      ignoredPaths: ["/repo/wt/PR.md"],
    });
    // The ignored set is resolved once over the union, lock-safe.
    expect(
      calls.filter((call) => call.args.includes("check-ignore")),
    ).toHaveLength(1);
    for (const call of calls) {
      expect(call.args[0]).toBe("--no-optional-locks");
    }
  });

  it("runs the remote-reachability check once per unique commit", async () => {
    const { runGit, calls } = fakeGit(respondCommitStates);
    const service = new GitWorkingStateService({ runGit });

    // Two groups resolving to the same commit must share one `rev-list`.
    const states = await service.resolveEditCommitStates("/repo/wt", [
      { key: "g-b", paths: ["/repo/wt/src/b.ts"] },
      { key: "g-b2", paths: ["/repo/wt/src/b.ts"] },
    ]);

    expect(states["g-b"]).toMatchObject({ committed: true, pushed: true });
    expect(states["g-b2"]).toMatchObject({ committed: true, pushed: true });
    expect(calls.filter((call) => call.args.includes("rev-list"))).toHaveLength(1);
  });

  it("treats ancestors of merged PR heads as pushed even when no remote ref contains them", async () => {
    const mergedPrHeadSha = "d".repeat(40);
    const mergedPrAncestorSha = "e".repeat(40);
    const responder = (args: string[], input?: string): string | undefined => {
      if (args.includes("diff") && args.includes("--name-only")) return "";
      if (args.includes("ls-files")) return "";
      if (args.includes("check-ignore")) return "";
      if (args.includes("log")) return `${mergedPrAncestorSha}\n`;
      if (args.includes("rev-list")) {
        return input?.includes(mergedPrHeadSha) ? "" : `${mergedPrAncestorSha}\n`;
      }
      return undefined;
    };
    const { runGit, calls } = fakeGit(responder);
    const service = new GitWorkingStateService({ runGit });

    const states = await service.resolveEditCommitStates(
      "/repo/wt",
      [{ key: "g-merged", paths: ["/repo/wt/src/merged.ts"] }],
      { acceptedPushedCommitShas: [mergedPrHeadSha] },
    );

    expect(states["g-merged"]).toMatchObject({
      committed: true,
      commitSha: mergedPrAncestorSha,
      pushed: true,
    });
    expect(calls.find((call) => call.args.includes("rev-list"))?.args).toEqual([
      "--no-optional-locks",
      "rev-list",
      "--ignore-missing",
      "-1",
      mergedPrAncestorSha,
      "--not",
      "--remotes",
      "--stdin",
    ]);
    expect(calls.find((call) => call.args.includes("rev-list"))?.input)
      .toBe(`^${mergedPrHeadSha}\n`);
  });

  it("fails closed when commit reachability cannot be determined", async () => {
    const commitSha = "f".repeat(40);
    const { runGit } = fakeGit((args) => {
      if (args.includes("diff") && args.includes("--name-only")) return "";
      if (args.includes("ls-files")) return "";
      if (args.includes("check-ignore")) return "";
      if (args.includes("log")) return `${commitSha}\n`;
      return undefined;
    });
    const service = new GitWorkingStateService({ runGit });

    const states = await service.resolveEditCommitStates(
      "/repo/wt",
      [{ key: "g-unknown", paths: ["/repo/wt/src/unknown.ts"] }],
    );

    expect(states["g-unknown"]).toMatchObject({
      committed: true,
      commitSha,
      pushed: false,
    });
  });

  it("returns an empty map for no worktree or no groups", async () => {
    const { runGit, calls } = fakeGit(respondCommitStates);
    const service = new GitWorkingStateService({ runGit });

    expect(await service.resolveEditCommitStates("", [{ key: "g", paths: ["/x"] }])).toEqual({});
    expect(await service.resolveEditCommitStates("/repo/wt", [])).toEqual({});
    expect(calls).toHaveLength(0);
  });
});
