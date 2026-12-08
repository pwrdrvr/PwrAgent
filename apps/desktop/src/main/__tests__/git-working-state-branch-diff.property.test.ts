import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GitWorkingStateService } from "../app-server/git-working-state-service";

/**
 * A branch's committed diff (`git diff <merge-base> HEAD`) is fixed by those
 * two commits. Model: a feature branch off `origin/main` whose commits,
 * main's commits, merges of main into the branch and resets to an earlier
 * branch commit arrive between reads that each miss the working-state cache.
 *
 * Oracle, per read: the reported diff is the diff of the current merge-base
 * and HEAD, and absent while HEAD has no commits past its base.
 * Work budget: one `git diff` per distinct (merge-base, HEAD) pair read, not
 * one per read: a refresh of an unchanged branch reruns no diff.
 */

type Op =
  | { kind: "commitBranch" }
  | { kind: "commitMain" }
  | { kind: "mergeMain" }
  | { kind: "resetBranch"; back: number }
  | { kind: "read" };

type BranchState = { head: string; mergeBase: string; ahead: number };

const sha = (label: string): string => label.padEnd(40, "0").slice(0, 40);

/** Deterministic stand-in for the diff two commits have. */
function diffOf(base: string, head: string): { files: number; additions: number; deletions: number } {
  let hash = 0;
  for (const char of `${base}${head}`) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return { files: 1 + (hash % 7), additions: hash % 997, deletions: (hash >>> 8) % 211 };
}

function numstat(diff: ReturnType<typeof diffOf>): string {
  return Array.from({ length: diff.files }, (_unused, index) => {
    const additions = index === 0 ? diff.additions : 0;
    const deletions = index === 0 ? diff.deletions : 0;
    return `${additions}\t${deletions}\tsrc/file-${index}.ts`;
  }).join("\n");
}

function createRepo() {
  let next = 0;
  const fresh = (prefix: string): string => sha(`${prefix}${(next++).toString(16)}`);
  const mainCommits = [sha("a0")];
  let branch: BranchState = { head: mainCommits[0], mergeBase: mainCommits[0], ahead: 0 };
  const history: BranchState[] = [branch];
  const behind = (): number => mainCommits.length - 1 - mainCommits.indexOf(branch.mergeBase);
  const diffCalls: string[] = [];

  const runGit = async (_cwd: string, args: string[]): Promise<string> => {
    const git = args.filter((arg) => arg !== "--no-optional-locks");
    const mainTip = mainCommits[mainCommits.length - 1];
    switch (git[0]) {
      case "diff":
        // Uncommitted changes: none in this model.
        if (git[git.length - 1] === "HEAD" && git.length === 3) return "";
        diffCalls.push(`${git[git.length - 2]}..${git[git.length - 1]}`);
        return numstat(diffOf(git[git.length - 2], branch.head));
      case "status":
        return "";
      case "remote":
        return "origin\thttps://github.com/example/app.git (fetch)\n";
      case "rev-parse":
        if (git.includes("--abbrev-ref")) return "feature/model\n";
        return git[git.length - 1] === "HEAD^{commit}" ? `${branch.head}\n` : `${mainTip}\n`;
      case "config":
        return "";
      case "symbolic-ref":
        return "refs/remotes/origin/main\n";
      case "for-each-ref":
        // ahead-behind:HEAD describes the ref: its own commits, then HEAD's.
        return `refs/remotes/origin/main\0${mainTip}\0${behind()} ${branch.ahead}\0`;
      case "merge-base":
        return `${branch.mergeBase}\n`;
      case "rev-list": {
        const range = git[git.length - 1];
        if (range === `${branch.mergeBase}..HEAD`) return `${branch.ahead}\n`;
        if (range.startsWith(`${branch.mergeBase}..`)) return `${behind()}\n`;
        return "0\n";
      }
      default:
        throw new Error(`Unexpected Git invocation ${git.join(" ")}`);
    }
  };

  return {
    runGit,
    diffCalls,
    current: () => branch,
    apply(op: Exclude<Op, { kind: "read" }>): void {
      if (op.kind === "commitMain") {
        mainCommits.push(fresh("c"));
        return;
      }
      if (op.kind === "commitBranch") {
        branch = { ...branch, head: fresh("b"), ahead: branch.ahead + 1 };
      } else if (op.kind === "mergeMain") {
        branch = { head: fresh("d"), mergeBase: mainCommits[mainCommits.length - 1], ahead: branch.ahead + 1 };
      } else {
        branch = history[Math.max(0, history.length - 1 - op.back)];
      }
      history.push(branch);
    },
  };
}

async function replay(ops: readonly Op[]): Promise<void> {
  const repo = createRepo();
  const service = new GitWorkingStateService({ runGit: repo.runGit });
  const readPairs = new Set<string>();
  for (const [step, op] of ops.entries()) {
    if (op.kind !== "read") {
      repo.apply(op);
      continue;
    }
    // Each read stands for one after the cache's TTL: a fresh probe.
    service.invalidate("/repo/wt");
    const state = await service.readWorkingState("/repo/wt");
    const { head, mergeBase, ahead } = repo.current();
    const expected = ahead > 0 ? diffOf(mergeBase, head) : undefined;
    if (expected) readPairs.add(`${mergeBase}..${head}`);
    expect({
      step,
      ahead: state?.baseAheadCommitCount,
      files: state?.baseDiffFiles,
      additions: state?.baseDiffAdditions,
      deletions: state?.baseDiffDeletions,
    }).toEqual({
      step,
      ahead,
      files: expected?.files,
      additions: expected?.additions,
      deletions: expected?.deletions,
    });
    expect({ step, diffs: repo.diffCalls.length }).toEqual({ step, diffs: readPairs.size });
  }
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { arbitrary: fc.constant({ kind: "commitBranch" as const }), weight: 3 },
  { arbitrary: fc.constant({ kind: "commitMain" as const }), weight: 2 },
  { arbitrary: fc.constant({ kind: "mergeMain" as const }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant("resetBranch" as const), back: fc.nat({ max: 3 }) }), weight: 1 },
  { arbitrary: fc.constant({ kind: "read" as const }), weight: 4 },
);

describe("a branch's committed diff across refreshes", () => {
  // Shrunk: two refreshes of an unchanged branch ran the diff twice.
  it("runs no second diff when a refresh finds the same base and head", () => replay([
    { kind: "commitBranch" },
    { kind: "read" },
    { kind: "read" },
  ]));

  // Shrunk: a memo keyed on the merge-base alone served the first commit's
  // counts after a second commit on the same base.
  it("reads the diff again after a new commit on the branch", () => replay([
    { kind: "commitBranch" },
    { kind: "read" },
    { kind: "commitBranch" },
    { kind: "read" },
  ]));

  // Main moving on changes neither the merge-base nor HEAD.
  it("runs no second diff when only the base branch moved", () => replay([
    { kind: "commitBranch" },
    { kind: "read" },
    { kind: "commitMain" },
    { kind: "read" },
  ]));

  // Merging main moves the merge-base; resetting back returns to a pair read before.
  it("follows a merge of main and a reset back to an earlier commit", () => replay([
    { kind: "commitBranch" },
    { kind: "read" },
    { kind: "commitMain" },
    { kind: "mergeMain" },
    { kind: "read" },
    { kind: "resetBranch", back: 1 },
    { kind: "read" },
  ]));

  it("matches the model over generated histories", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 24, size: "max" }), replay),
      { numRuns: 5 },
    );
  });
});
