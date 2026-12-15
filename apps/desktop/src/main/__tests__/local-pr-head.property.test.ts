import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

type GitFault = "none" | "timeout" | "exit128" | "enoent";

type DirModel = {
  cwd: string;
  branch: string;
  head: string;
  /** Commits present in this directory's object database. */
  knownCommits: Set<string>;
  /** Ancestor relation: `(a, b)` means `a` is an ancestor of `b`. */
  ancestors: Map<string, Set<string>>;
  /** `refs/remotes/<remote>/<branch>` -> tip SHA. */
  remoteRefs: Map<string, string>;
  /** Fault injected on `merge-base --is-ancestor` or `for-each-ref`. */
  mergeBaseFault: GitFault;
};

const { runPrMetadataGitMock } = vi.hoisted(() => ({
  runPrMetadataGitMock: vi.fn(),
}));

vi.mock("../pr-status/pr-metadata-process", () => ({
  runPrMetadataGit: runPrMetadataGitMock,
}));

import { readLocalHeadPastPrHead } from "../pr-status/local-pr-head";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const SHA_UNKNOWN = "f".repeat(40);

function makeGitExitError(code: number, message: string): Error & { code: number; killed: false; signal: null } {
  return Object.assign(new Error(message), { code, killed: false as const, signal: null });
}

function makeFaultError(fault: Exclude<GitFault, "none">): Error {
  if (fault === "timeout") {
    return Object.assign(new Error("Command timed out"), {
      code: null,
      killed: true,
      signal: "SIGTERM",
    });
  }
  if (fault === "exit128") {
    return makeGitExitError(128, "fatal: corrupt object");
  }
  return Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
}

function isAncestorInModel(dir: DirModel, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  return dir.ancestors.get(descendant)?.has(ancestor) ?? false;
}

function patternMatchesRef(pattern: string, refname: string): boolean {
  if (pattern === "refs/remotes/") return refname.startsWith("refs/remotes/");
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(refname);
}

type InstalledCounters = {
  gitCalls: number;
  forEachRefOutputLines: number;
};

function installGitModel(dirs: readonly DirModel[]): InstalledCounters {
  const byCwd = new Map(dirs.map((dir) => [dir.cwd, dir]));
  const counters: InstalledCounters = { gitCalls: 0, forEachRefOutputLines: 0 };

  runPrMetadataGitMock.mockImplementation(async (cwd: string, args: string[]) => {
    counters.gitCalls++;
    const dir = byCwd.get(cwd);
    if (!dir) throw makeFaultError("enoent");

    if (args[0] === "rev-parse" && args[1] === "HEAD") {
      return { stdout: `${dir.head}\n${dir.branch}\n`, stderr: "" };
    }

    if (args[0] === "cat-file" && args[1] === "-e") {
      const sha = args[2]?.replace(/\^\{commit\}$/, "").toLowerCase() ?? "";
      if (dir.knownCommits.has(sha)) return { stdout: "", stderr: "" };
      throw makeGitExitError(128, "fatal: Not a valid object name");
    }

    if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
      if (dir.mergeBaseFault !== "none") throw makeFaultError(dir.mergeBaseFault);
      const a = args[2]!.toLowerCase();
      const b = args[3]!.toLowerCase();
      if (!dir.knownCommits.has(a) || !dir.knownCommits.has(b)) {
        throw makeGitExitError(128, "fatal: Not a valid commit name");
      }
      if (isAncestorInModel(dir, a, b)) return { stdout: "", stderr: "" };
      throw makeGitExitError(1, "not an ancestor");
    }

    if (args[0] === "for-each-ref") {
      let containsSha: string | undefined;
      let pointsAtSha: string | undefined;
      let format = "%(refname)";
      const patterns: string[] = [];
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--contains") {
          containsSha = args[++i]?.toLowerCase();
        } else if (arg === "--points-at") {
          pointsAtSha = args[++i]?.toLowerCase();
        } else if (arg.startsWith("--format=")) {
          format = arg.slice("--format=".length);
        } else if (arg === "--") {
          patterns.push(...args.slice(i + 1));
          break;
        } else {
          patterns.push(arg);
        }
      }
      const effectivePatterns = patterns.length > 0 ? patterns : ["refs/remotes/"];
      const lines: string[] = [];
      for (const [refname, oid] of dir.remoteRefs) {
        if (!effectivePatterns.some((pattern) => patternMatchesRef(pattern, refname))) continue;
        if (pointsAtSha && oid !== pointsAtSha) continue;
        if (containsSha && !isAncestorInModel(dir, containsSha, oid)) continue;
        lines.push(
          format
            .replace("%(objectname)", oid)
            .replace("%(refname)", refname),
        );
      }
      counters.forEachRefOutputLines += lines.length;
      return { stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "", stderr: "" };
    }

    throw new Error(`Unexpected git args in model: ${args.join(" ")}`);
  });

  return counters;
}

/**
 * Independent mathematical oracle for `readLocalHeadPastPrHead`.
 *
 * Rules:
 * - Directories are inspected in order.
 * - First directory whose branch matches `headRefName` (or any branch when
 *   `headRefName` is omitted) decides immediately (returns `head` or `undefined`).
 * - A directory on a different branch (e.g. `codex/pr-777`) only matches when
 *   `head !== cachedHeadSha`, a remote-tracking ref for `headRefName` points
 *   directly at `head`, `cachedHeadSha` is known in that directory, `head` is
 *   NOT an ancestor of `cachedHeadSha`, and no Git fault occurred; otherwise
 *   inspection continues to the next directory!
 * - A directory on `headRefName` matches when `head !== cachedHeadSha`, no Git
 *   fault occurred, and either:
 *   (a) `cachedHeadSha` is an ancestor of `head` and a remote-tracking ref for
 *       `headRefName` contains `head`, OR
 *   (b) `headRefName` is set, `cachedHeadSha` is known, `head` is NOT an
 *       ancestor of `cachedHeadSha`, and a remote-tracking ref for `headRefName`
 *       points directly at `head` (rebased force-push).
 */
function oracleLocalHeadPastPrHead(params: {
  dirs: readonly DirModel[];
  cachedHeadSha: string;
  headRefName?: string;
}): string | undefined {
  const cached = params.cachedHeadSha.toLowerCase();
  for (const dir of params.dirs) {
    const onPrBranch = !params.headRefName || dir.branch === params.headRefName;
    const remoteBranchName = (refname: string) =>
      refname.slice("refs/remotes/".length).split("/").slice(1).join("/");
    const hasExactRemoteTip = (branchName: string) =>
      Array.from(dir.remoteRefs.entries()).some(([refname, oid]) => {
        const branch = remoteBranchName(refname);
        return branch.length > 0 && branch !== "HEAD" && branch === branchName && oid === dir.head;
      });
    const hasContainingRemote = (branchName?: string) =>
      Array.from(dir.remoteRefs.entries()).some(([refname, oid]) => {
        const branch = remoteBranchName(refname);
        if (branch.length === 0 || branch === "HEAD") return false;
        if (branchName !== undefined && branch !== branchName) return false;
        return isAncestorInModel(dir, dir.head, oid);
      });

    if (!onPrBranch) {
      if (dir.head === cached) continue;
      if (
        dir.mergeBaseFault === "none"
        && dir.knownCommits.has(cached)
        && dir.knownCommits.has(dir.head)
        && !isAncestorInModel(dir, dir.head, cached)
        && hasExactRemoteTip(params.headRefName!)
      ) {
        return dir.head;
      }
      continue;
    }

    if (dir.head === cached) return undefined;
    if (dir.mergeBaseFault !== "none") return undefined;
    if (!dir.knownCommits.has(cached) || !dir.knownCommits.has(dir.head)) return undefined;
    if (isAncestorInModel(dir, cached, dir.head)) {
      return hasContainingRemote(params.headRefName) ? dir.head : undefined;
    }
    if (
      params.headRefName
      && !isAncestorInModel(dir, dir.head, cached)
      && hasExactRemoteTip(params.headRefName)
    ) {
      return dir.head;
    }
    return undefined;
  }
  return undefined;
}

// DAG: A -> B -> C (linear), A -> D (diverged rebase from B/C).
function standardAncestors(): Map<string, Set<string>> {
  return new Map([
    [SHA_A, new Set()],
    [SHA_B, new Set([SHA_A])],
    [SHA_C, new Set([SHA_A, SHA_B])],
    [SHA_D, new Set([SHA_A])],
  ]);
}

const dirArb: fc.Arbitrary<DirModel> = fc.record({
  branch: fc.constantFrom("feature", "dependabot/font", "codex/pr-777", "main", "HEAD"),
  head: fc.constantFrom(SHA_A, SHA_B, SHA_C, SHA_D),
  knowsCached: fc.boolean(),
  remoteFeatureTip: fc.constantFrom<string | undefined>(undefined, SHA_A, SHA_B, SHA_C, SHA_D),
  remoteDepTip: fc.constantFrom<string | undefined>(undefined, SHA_A, SHA_B, SHA_C, SHA_D),
  mergeBaseFault: fc.constantFrom<GitFault>("none", "none", "none", "timeout", "exit128", "enoent"),
}).map((spec) => {
  const knownCommits = new Set([SHA_A, SHA_B, SHA_C, SHA_D]);
  if (!spec.knowsCached) {
    // Caller may query SHA_B or SHA_UNKNOWN; omit SHA_B when simulates unfetched PR head.
    knownCommits.delete(SHA_B);
  }
  knownCommits.add(spec.head);
  const remoteRefs = new Map<string, string>();
  if (spec.remoteFeatureTip) remoteRefs.set("refs/remotes/origin/feature", spec.remoteFeatureTip);
  if (spec.remoteDepTip) remoteRefs.set("refs/remotes/origin/dependabot/font", spec.remoteDepTip);
  remoteRefs.set("refs/remotes/origin/HEAD", SHA_A);
  return {
    cwd: "/repo/dir",
    branch: spec.branch,
    head: spec.head,
    knownCommits,
    ancestors: standardAncestors(),
    remoteRefs,
    mergeBaseFault: spec.mergeBaseFault,
  };
});

beforeEach(() => {
  runPrMetadataGitMock.mockReset();
});

describe("readLocalHeadPastPrHead model-based & scaling invariants", () => {
  it("does not treat a Git timeout or exit-128 error on merge-base as a pushed force-push", async () => {
    const dir: DirModel = {
      cwd: "/repo/timeout",
      branch: "codex/pr-777",
      head: SHA_B,
      knownCommits: new Set([SHA_A, SHA_B, SHA_C]),
      ancestors: standardAncestors(),
      remoteRefs: new Map([["refs/remotes/origin/feature", SHA_B]]),
      mergeBaseFault: "timeout",
    };
    installGitModel([dir]);
    // HEAD (B) is actually BEHIND cachedHeadSha (C), and merge-base timed out!
    await expect(readLocalHeadPastPrHead({
      directories: [dir.cwd],
      cachedHeadSha: SHA_C,
      headRefName: "feature",
    })).resolves.toBeUndefined();
  });

  it("continues checking later directories when an earlier non-PR branch is at cachedHeadSha", async () => {
    const dirMain: DirModel = {
      cwd: "/repo/main-at-cached",
      branch: "main",
      head: SHA_B,
      knownCommits: new Set([SHA_A, SHA_B]),
      ancestors: standardAncestors(),
      remoteRefs: new Map(),
      mergeBaseFault: "none",
    };
    const dirFeature: DirModel = {
      cwd: "/repo/feature-pushed",
      branch: "feature",
      head: SHA_C,
      knownCommits: new Set([SHA_A, SHA_B, SHA_C]),
      ancestors: standardAncestors(),
      remoteRefs: new Map([["refs/remotes/origin/feature", SHA_C]]),
      mergeBaseFault: "none",
    };
    installGitModel([dirMain, dirFeature]);
    await expect(readLocalHeadPastPrHead({
      directories: [dirMain.cwd, dirFeature.cwd],
      cachedHeadSha: SHA_B,
      headRefName: "feature",
    })).resolves.toBe(SHA_C);
  });

  it("keeps for-each-ref output O(1) as unrelated remote branches grow (scaling regression)", async () => {
    const makeRepoWithBranches = (unrelatedCount: number): DirModel => {
      const remoteRefs = new Map<string, string>([
        ["refs/remotes/origin/feature", SHA_D],
      ]);
      for (let i = 0; i < unrelatedCount; i++) {
        remoteRefs.set(`refs/remotes/origin/branch-${i}`, SHA_A);
      }
      return {
        cwd: `/repo/branches-${unrelatedCount}`,
        branch: "codex/pr-777",
        head: SHA_D,
        knownCommits: new Set([SHA_A, SHA_B, SHA_D]),
        ancestors: standardAncestors(),
        remoteRefs,
        mergeBaseFault: "none",
      };
    };

    const small = makeRepoWithBranches(50);
    const smallCounters = installGitModel([small]);
    await expect(readLocalHeadPastPrHead({
      directories: [small.cwd],
      cachedHeadSha: SHA_B,
      headRefName: "feature",
    })).resolves.toBe(SHA_D);

    const large = makeRepoWithBranches(400);
    const largeCounters = installGitModel([large]);
    await expect(readLocalHeadPastPrHead({
      directories: [large.cwd],
      cachedHeadSha: SHA_B,
      headRefName: "feature",
    })).resolves.toBe(SHA_D);

    // Output lines from git for-each-ref must stay O(1), not O(remote branches),
    // and total git invocations must stay bounded (rev-parse + for-each-ref + merge-base = 3).
    expect(largeCounters.forEachRefOutputLines).toBeLessThanOrEqual(2);
    expect(largeCounters.forEachRefOutputLines).toBe(smallCounters.forEachRefOutputLines);
    expect(largeCounters.gitCalls).toBeLessThanOrEqual(3);
  });

  it("matches the independent Git DAG oracle across multi-directory scenarios and faults", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(dirArb, { minLength: 1, maxLength: 3, size: "max" }),
        fc.constantFrom(SHA_A, SHA_B, SHA_C, SHA_D, SHA_UNKNOWN),
        fc.constantFrom<string | undefined>("feature", "dependabot/font", undefined),
        async (dirs, cachedHeadSha, headRefName) => {
          // Ensure unique cwds within each scenario.
          const uniqueDirs = dirs.map((dir, index) => ({ ...dir, cwd: `/repo/dir-${index}` }));
          installGitModel(uniqueDirs);
          const actual = await readLocalHeadPastPrHead({
            directories: uniqueDirs.map((dir) => dir.cwd),
            cachedHeadSha,
            ...(headRefName ? { headRefName } : {}),
          });
          const expected = oracleLocalHeadPastPrHead({
            dirs: uniqueDirs,
            cachedHeadSha,
            headRefName,
          });
          expect(actual).toBe(expected);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 50) },
    );
  });
});
