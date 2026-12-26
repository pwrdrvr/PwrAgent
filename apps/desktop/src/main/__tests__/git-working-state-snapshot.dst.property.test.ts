import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BranchDiffMemo, GitWorkingStateService } from "../app-server/git-working-state-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const root = "a".repeat(40);
const tip = "b".repeat(40);
const main = "refs/remotes/origin/main";

// A linear history with two commits from root to tip. Either ref can move
// during a probe. The reported head and base tip determine the entire diff.
function checkout(branch = "feat/topic") {
  let head = tip;
  let base = root;
  let diffs = 0;
  const resolve = (ref: string) => ref === "HEAD" ? head : ref === main ? base : ref;

  function git(args: string[]): string {
    const last = args.at(-1)!;
    switch (args[1]) {
      case "remote": return "origin\thttps://github.com/org/app.git (fetch)";
      case "status":
      case "config": return "";
      case "rev-parse": return args.includes("--verify") ? head : branch;
      case "symbolic-ref": return main;
      case "for-each-ref": {
        const target = resolve(last.match(/ahead-behind:([^)]+)/)![1]);
        const counts = base === target ? "0 0" : base === root ? "0 2" : "2 0";
        return [main, base, counts, ""].join("\0");
      }
      case "merge-base": return resolve(args[2]) === tip && resolve(last) === tip ? tip : root;
      case "rev-list": return resolve(args[4]) === tip && base === root ? "2" : "0";
      case "diff":
        if (!args.includes("--find-renames")) return "";
        diffs++;
        return args.at(-2) === last ? "" : "5\t3\tfile.txt";
      default: throw new Error(args.join(" "));
    }
  }
  return {
    git,
    diffs: () => diffs,
    reset: () => { head = root; },
    advance: () => { base = tip; },
  };
}

async function replay(move: "reset" | "advance", after: string | number, scheduler?: fc.Scheduler) {
  const repo = checkout();
  const service = new GitWorkingStateService({
    runGit: async (_cwd, args) => {
      if (scheduler) await scheduler.schedule(Promise.resolve(), args.join(" "));
      const output = repo.git(args);
      if (args[1] === after) repo[move]();
      return output;
    },
  });
  const read = service.readWorkingState("/work");
  if (scheduler && typeof after === "number") {
    // Race a mutation and a fresh read against the first probe. The old
    // result may finish last, but cannot become the next cache hit.
    const update = async () => {
      for (let step = 0; step < after; step++) {
        await scheduler.schedule(Promise.resolve(), move);
      }
      repo[move]();
      service.invalidate("/work");
      return service.readWorkingState("/work");
    };
    let done = false;
    const both = Promise.all([read, update()]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [, fresh] = await both;
    expect(fresh).toMatchObject({
      headCommit: move === "reset" ? root : tip,
      baseTipCommit: move === "reset" ? root : tip,
      baseAheadCommitCount: 0,
      unpushedCommits: 0,
    });
    expect(fresh?.baseDiffFiles).toBeUndefined();
    expect(await service.readWorkingState("/work")).toBe(fresh);
  }
  const state = await read;
  const ahead = state?.headCommit === tip && state.baseTipCommit === root;
  expect(state?.headCommit).toBeDefined();
  expect(state?.baseTipCommit).toBeDefined();
  expect(state?.baseAheadCommitCount).toBe(ahead ? 2 : 0);
  expect(state?.baseDiffAdditions).toBe(ahead ? 5 : undefined);
  if (move === "reset") expect(state?.unpushedCommits).toBe(ahead ? 2 : 0);
}

describe("committed changes on a thread card", () => {
  it.each(["maintenance", "release", "releases", "stable", "support"])(
    "compares %s topic branches with their base",
    async (prefix) => {
      const repo = checkout(`${prefix}/fix-pack`);
      const service = new GitWorkingStateService({ runGit: async (_cwd, args) => repo.git(args) });
      expect(await service.readWorkingState("/work")).toMatchObject({
        unpushedCommits: 2, baseBranch: "main", baseDiffAdditions: 5, baseDiffDeletions: 3,
      });
    },
  );

  it("keeps the captured commit when HEAD resets before ref enumeration", () => replay("reset", "rev-parse"));
  it("counts unpushed commits at the captured head after a late reset", () => replay("reset", "merge-base"));
  it("keeps the captured base when main advances before merge-base", () => replay("advance", "for-each-ref"));

  it("agrees with the captured commit pair under reordered Git reads", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("reset" as const, "advance" as const),
      fc.integer({ min: 1, max: 8 }),
      fc.scheduler(),
      replay,
    ), { numRuns: dstRunCount(10) });
  });

  it("retries a failed shared diff in the healthy checkout and reuses its totals", async () => {
    const repo = checkout();
    const probes: string[] = [];
    const service = new GitWorkingStateService({
      runGit: async (cwd, args) => {
        if (args.includes("--find-renames")) {
          probes.push(cwd);
          if (cwd === "/missing") throw new Error("missing blob");
        }
        return repo.git(args);
      },
    });
    const [missing, healthy] = await Promise.all([
      service.readWorkingState("/missing"),
      service.readWorkingState("/healthy"),
    ]);
    expect(missing?.baseDiffFiles).toBeUndefined();
    expect(healthy).toMatchObject({ baseDiffFiles: 1, baseDiffAdditions: 5, baseDiffDeletions: 3 });
    expect((await service.readWorkingState("/other"))?.baseDiffAdditions).toBe(5);
    expect(probes).toEqual(["/missing", "/healthy"]);
  });

  it("keeps a successful retry when a waiter joined another retry that failed", async () => {
    const memo = new BranchDiffMemo();
    const pair = `${root}..${tip}`;
    const totals = { files: 1, additions: 5, deletions: 3 };
    const first = Promise.withResolvers<typeof totals>();
    const late = Promise.withResolvers<typeof totals>();
    const good = Promise.withResolvers<typeof totals>();
    const initial = memo.read(pair, () => first.promise);
    const healthy = memo.read(pair, () => good.promise);
    const slow = memo.read(pair, () => late.promise);
    first.reject(new Error("missing checkout"));
    await initial;
    let extra = 0;
    const waiting = memo.read(pair, async () => {
      extra++;
      throw new Error("missing blob");
    });
    good.resolve(totals);
    await healthy;
    late.reject(new Error("missing object"));
    expect(await slow).toEqual(totals);
    expect(await waiting).toEqual(totals);
    expect(extra).toBe(0);
  });

  it("shares one committed diff across concurrent worktrees and retries failed reads", async () => {
    const repo = checkout();
    const service = new GitWorkingStateService({
      runGit: async (_cwd, args) => {
        const output = repo.git(args);
        if (args.includes("--find-renames") && repo.diffs() === 1) throw new Error("interrupted");
        return output;
      },
    });
    expect((await service.readWorkingState("/first"))?.baseDiffFiles).toBeUndefined();
    const states = await Promise.all(["/a", "/b", "/c"].map((path) => service.readWorkingState(path)));
    expect(states.map((s) => s?.baseDiffFiles)).toEqual([1, 1, 1]);
    expect(repo.diffs()).toBe(2);
  });
});
