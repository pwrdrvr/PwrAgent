import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  effectiveBaseAheadCommitCount,
  effectiveUnpushedCommitCount,
  resolveLandedPullRequest,
} from "@pwragent/shared/landed-pull-request";
import {
  addNavigationThreadGitCounts,
  navigationThreadGitKinds,
  passesNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { GitWorkingStateService } from "../app-server/git-working-state-service";
import { PrStatusRegistry } from "../pr-status/pr-status-registry";
import { readCommitPushPlan, type ThreadGitRunner } from "../app-server/thread-git-actions";
import { mergedPrCommitShas, publishedPrCommitShas } from "../../shared/pull-request-publication";
import { threadPromptContext } from "../saved-prompts/prompt-context-tokens";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function shaFor(id: number): string {
  return id.toString(16).padStart(40, "0");
}

function makePr(params: {
  number: number;
  org?: string;
  repo?: string;
  branch: string;
  headSha: string;
  lifecycleState: "open" | "merged" | "closed";
  mergedAt?: number;
}): PrSummary {
  const org = params.org ?? "pwrdrvr";
  const repo = params.repo ?? "dormer";
  return {
    provider: "github.com",
    org,
    repo,
    number: params.number,
    headRefName: params.branch,
    baseRefName: "main",
    headSha: params.headSha,
    commitShas: [params.headSha],
    state: params.lifecycleState === "closed" ? "closed" : "passing",
    checkState: "passing",
    lifecycleState: params.lifecycleState,
    ...(params.mergedAt !== undefined ? { mergedAt: params.mergedAt } : {}),
    url: `https://github.com/${org}/${repo}/pull/${params.number}`,
  };
}

type Op =
  | { kind: "commit" }
  | { kind: "push" }
  | { kind: "openPr" }
  | { kind: "mergePr"; method: "squash" | "rebase" | "merge"; deleteRemote: boolean }
  | { kind: "closePr"; deleteRemote: boolean }
  | { kind: "toggleDirty" }
  | { kind: "probeWorkingState" }
  | { kind: "deliverPrUpdate" }
  | { kind: "clockJump"; deltaMs: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.constant({ kind: "commit" as const }),
  fc.constant({ kind: "push" as const }),
  fc.constant({ kind: "openPr" as const }),
  fc.record({
    kind: fc.constant("mergePr" as const),
    method: fc.constantFrom("squash" as const, "rebase" as const, "merge" as const),
    deleteRemote: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("closePr" as const),
    deleteRemote: fc.boolean(),
  }),
  fc.constant({ kind: "toggleDirty" as const }),
  fc.constant({ kind: "probeWorkingState" as const }),
  fc.constant({ kind: "deliverPrUpdate" as const }),
  fc.record({
    kind: fc.constant("clockJump" as const),
    deltaMs: fc.integer({ min: -5_000, max: 15_000 }),
  }),
);

describe("landed pull request DST, MBT, and scaling audit", () => {
  it("keeps working-state probes, PR status updates, Commit & Push, and filters consistent under arbitrary async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 4, maxLength: 18, size: "max" }),
        async (scheduler, ops) => {
          const clock = createSimulatedClock();
          try {
            const branch = "feat/dst-branch";
            const baseCommit = shaFor(1);
            let nextCommitId = 2;
            // Ground-truth linear commit history above baseCommit.
            const commits: string[] = [shaFor(nextCommitId++)];
            let remoteTip: string | undefined = commits[0];
            let dirty = false;
            let baseAhead = 1;
            let baseBehind = 0;

            // Ground-truth forge PRs vs delivered cache PRs (modeling async lag).
            let nextPrNum = 100;
            const forgePrs: PrSummary[] = [];
            const registry = new PrStatusRegistry();
            let attachedPrs: PrSummary[] = [];

            const currentHead = () => commits[commits.length - 1]!;
            const isAncestorOrEqual = (ancestor: string, descendant: string): boolean => {
              const a = commits.indexOf(ancestor);
              const d = commits.indexOf(descendant);
              return a >= 0 && d >= 0 && a <= d;
            };
            const countUnpushed = (excludedShas: ReadonlySet<string>): number => {
              const headIdx = commits.length - 1;
              let coveredMaxIdx = -1;
              if (remoteTip) {
                const idx = commits.indexOf(remoteTip);
                if (idx > coveredMaxIdx) coveredMaxIdx = idx;
              }
              for (const sha of excludedShas) {
                const idx = commits.indexOf(sha);
                if (idx > coveredMaxIdx) coveredMaxIdx = idx;
              }
              return Math.max(0, headIdx - coveredMaxIdx);
            };
            const parseExcludedInput = (input?: string): Set<string> => {
              const set = new Set<string>();
              for (const line of (input ?? "").split(/\r?\n/)) {
                const trimmed = line.trim();
                if (trimmed.startsWith("^")) set.add(trimmed.slice(1).toLowerCase());
              }
              return set;
            };

            // Real GitWorkingStateService driven by scheduled async git commands.
            const runGit = async (
              _cwd: string,
              args: string[],
              _env?: NodeJS.ProcessEnv,
              input?: string,
            ): Promise<string> => {
              // Capture snapshot at invocation, deliver response via scheduler.
              const head = currentHead();
              const isDirty = dirty;
              const ahead = baseAhead;
              const behind = baseBehind;
              const unpushed = countUnpushed(parseExcludedInput(input));
              return await scheduler.schedule(Promise.resolve().then(() => {
                if (args.includes("--numstat") && args.includes("HEAD")) {
                  return isDirty ? "2\t1\tsrc/a.ts\n" : "";
                }
                if (args.includes("status")) {
                  return isDirty ? " M src/a.ts\0" : "";
                }
                if (args.includes("remote") && args.includes("--verbose")) {
                  return "origin\thttps://github.com/pwrdrvr/dormer.git (fetch)\n";
                }
                if (args.includes("rev-parse") && args.includes("HEAD^{commit}")) {
                  return `${head}\n`;
                }
                if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
                  return `${branch}\n`;
                }
                if (args.includes("symbolic-ref")) {
                  return "refs/remotes/origin/main\n";
                }
                if (args.includes("for-each-ref")) {
                  return `refs/remotes/origin/main\0${baseCommit}\0${behind} ${ahead}\0\n`;
                }
                if (args.includes("merge-base")) {
                  return `${baseCommit}\n`;
                }
                if (args.includes("diff") && args.includes("--numstat")) {
                  return ahead > 0 ? "10\t2\tsrc/a.ts\n" : "";
                }
                if (args.includes("rev-list") && args.includes("--count")) {
                  return `${unpushed}\n`;
                }
                return "";
              }), `git:${args[1] ?? args[0]}`);
            };

            const threadGitRunner: ThreadGitRunner = async (_cwd, args, options) => {
              const head = currentHead();
              if (args[0] === "symbolic-ref" && args.includes("HEAD")) return `refs/heads/${branch}\n`;
              if (args[0] === "remote" && args.length === 1) return "origin\n";
              if (args[0] === "remote" && args[1] === "get-url") return "https://github.com/pwrdrvr/dormer.git\n";
              if (args[0] === "rev-parse" && args.includes("HEAD")) return `${head}\n`;
              if (args[0] === "rev-parse" && args.includes("@{upstream}")) return remoteTip ? `refs/remotes/origin/${branch}\n` : "";
              if (args[0] === "rev-list" && args.includes("--count")) {
                return `${countUnpushed(parseExcludedInput(options?.input))}\n`;
              }
              if (args[0] === "status") return dirty ? " M src/a.ts\n" : "";
              if (args[0] === "ls-files") return "";
              return "";
            };

            const service = new GitWorkingStateService({ cacheTtlMs: 0, runGit });
            let cachedWorkingState: Awaited<ReturnType<typeof service.readWorkingState>>;
            let pendingProbes = 0;

            const startProbe = () => {
              pendingProbes += 1;
              const accepted = new Set(publishedPrCommitShas(attachedPrs));
              if (cachedWorkingState?.headCommit) {
                for (const sha of publishedPrCommitShas([...registry.atHead(cachedWorkingState.headCommit)])) {
                  accepted.add(sha);
                }
              }
              void service.readWorkingState("/repo/wt", {
                acceptedPushedCommitShas: [...accepted],
              }).then((result) => {
                cachedWorkingState = result;
              }).finally(() => {
                pendingProbes -= 1;
              });
            };

            const deliverPrSnapshot = () => {
              const snapshot = forgePrs.map((pr) => ({ ...pr }));
              void scheduler.schedule(Promise.resolve().then(() => {
                for (const pr of snapshot) {
                  registry.set(`github.com/pwrdrvr/dormer#${pr.number}`, { pr, fetchedAt: clock.now() });
                }
                attachedPrs = snapshot;
              }), "pr:deliver");
            };

            for (const op of ops) {
              if (op.kind === "commit") {
                commits.push(shaFor(nextCommitId++));
                baseAhead += 1;
              } else if (op.kind === "push") {
                remoteTip = currentHead();
                const open = forgePrs.find((pr) => pr.lifecycleState === "open");
                if (open) {
                  open.headSha = currentHead();
                  open.commitShas = [currentHead()];
                }
              } else if (op.kind === "openPr") {
                if (!forgePrs.some((pr) => pr.lifecycleState === "open")) {
                  remoteTip = currentHead();
                  forgePrs.push(makePr({
                    number: nextPrNum++,
                    branch,
                    headSha: currentHead(),
                    lifecycleState: "open",
                  }));
                }
              } else if (op.kind === "mergePr") {
                const open = forgePrs.find((pr) => pr.lifecycleState === "open");
                if (open) {
                  open.lifecycleState = "merged";
                  open.mergedAt = clock.now();
                  baseBehind += 1;
                  if (op.method === "merge") {
                    baseAhead = Math.max(0, commits.length - 1 - commits.indexOf(open.headSha!));
                  }
                  if (op.deleteRemote) remoteTip = undefined;
                }
              } else if (op.kind === "closePr") {
                const open = forgePrs.find((pr) => pr.lifecycleState === "open");
                if (open) {
                  open.lifecycleState = "closed";
                  open.state = "closed";
                  if (op.deleteRemote) remoteTip = undefined;
                }
              } else if (op.kind === "toggleDirty") {
                dirty = !dirty;
              } else if (op.kind === "probeWorkingState") {
                startProbe();
              } else if (op.kind === "deliverPrUpdate") {
                deliverPrSnapshot();
              } else if (op.kind === "clockJump") {
                clock.jump(op.deltaMs);
              }

              // Drain a random step so overlapping probes/deliveries genuinely race.
              if (scheduler.count() > 0) {
                await scheduler.waitOne();
              }
            }

            // Final convergence: deliver latest PR state, then run a fresh working-state probe.
            deliverPrSnapshot();
            await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && pendingProbes === 0);
            startProbe();
            await drainSchedulerUntil(scheduler, () => scheduler.count() === 0 && pendingProbes === 0);

            expect(cachedWorkingState).toBeDefined();
            expect(cachedWorkingState?.headCommit).toBe(currentHead());

            // Independent oracle from ground-truth Git + Forge state.
            const hasOpenPr = forgePrs.some((pr) => pr.lifecycleState === "open");
            const headMerged = !hasOpenPr && forgePrs.some((pr) =>
              pr.lifecycleState === "merged" && pr.headSha === currentHead(),
            );
            const landed = resolveLandedPullRequest({
              prs: attachedPrs,
              gitWorkingState: cachedWorkingState,
              branch,
              repositoryKey: "github.com/pwrdrvr/dormer",
            });

            if (headMerged) {
              expect(landed).toBeDefined();
              expect(effectiveBaseAheadCommitCount({
                prs: attachedPrs,
                gitWorkingState: cachedWorkingState,
                branch,
              })).toBe(0);
              expect(effectiveUnpushedCommitCount({
                prs: attachedPrs,
                gitWorkingState: cachedWorkingState,
                branch,
              })).toBe(0);
            } else if (hasOpenPr || baseAhead > 0) {
              expect(landed).toBeUndefined();
            }

            // Cross-layer agreement between filter kinds, counts, and effectiveUnpushedCommitCount.
            const effUnpushed = effectiveUnpushedCommitCount({
              prs: attachedPrs,
              gitWorkingState: cachedWorkingState,
              branch,
            });
            const kinds = navigationThreadGitKinds(cachedWorkingState, { prs: attachedPrs, branch });
            expect(kinds?.includes("unpushed")).toBe(effUnpushed > 0);
            expect(kinds?.includes("uncommitted")).toBe(dirty);
            const counts = { uncommitted: 0, unpushed: 0, unknown: 0 };
            addNavigationThreadGitCounts(counts, cachedWorkingState, { prs: attachedPrs, branch });
            expect(counts.unpushed).toBe(effUnpushed > 0 ? 1 : 0);
            expect(passesNavigationThreadFilter({
              inbox: { inInbox: false },
              prs: attachedPrs,
              gitBranch: branch,
              gitWorkingState: cachedWorkingState,
            }, { git: { include: ["unpushed"] } })).toBe(effUnpushed > 0);

            // Commit & Push oracle: merged PR commits are never unpushed,
            // while closed-unmerged PR commits with deleted remote ARE pushable!
            const plan = await readCommitPushPlan(threadGitRunner, "/repo/wt", {
              acceptedPushedCommitShas: mergedPrCommitShas(attachedPrs),
            });
            const mergedShas = new Set(
              forgePrs
                .filter((pr) => pr.lifecycleState === "merged" && pr.headSha)
                .map((pr) => pr.headSha!),
            );
            const expectedPushable = countUnpushed(mergedShas);
            expect(plan.remotes[0]?.unpushedCommits).toBe(expectedPushable);
            if (headMerged) {
              expect(plan.remotes[0]?.unpushedCommits).toBe(0);
            }
            const hasClosedUnmergedHead = !remoteTip
              && !hasOpenPr
              && !forgePrs.some((pr) => pr.lifecycleState === "merged" && isAncestorOrEqual(currentHead(), pr.headSha!));
            if (hasClosedUnmergedHead) {
              expect(plan.remotes[0]?.unpushedCommits).toBeGreaterThan(0);
            }
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(20) },
    );
  });

  it("isolates multi-folder threads via repositoryKey when baseRepository is absent", () => {
    const headSha = shaFor(42);
    const mergedRepoA = makePr({
      number: 10,
      org: "pwrdrvr",
      repo: "repo-a",
      branch: "feat/shared",
      headSha,
      lifecycleState: "merged",
    });
    const openRepoB = makePr({
      number: 20,
      org: "pwrdrvr",
      repo: "repo-b",
      branch: "feat/shared",
      headSha: shaFor(99),
      lifecycleState: "open",
    });

    // Local base branch (baseRepository undefined), primary checkout is repo-a.
    expect(resolveLandedPullRequest({
      prs: [mergedRepoA, openRepoB],
      gitWorkingState: { headCommit: headSha, baseAheadCommitCount: 3, unpushedCommits: 0 },
      branch: "feat/shared",
      repositoryKey: "github.com/pwrdrvr/repo-a",
    })).toBe(mergedRepoA);
  });

  it("keeps Commit & Push pushable after a closed (unmerged) PR deletes its remote branch", async () => {
    const headSha = shaFor(77);
    const closedPr = makePr({
      number: 88,
      branch: "feat/abandoned-then-resumed",
      headSha,
      lifecycleState: "closed",
    });
    expect(mergedPrCommitShas([closedPr])).toEqual([]);
    expect(publishedPrCommitShas([closedPr])).toEqual([headSha]);

    const runner: ThreadGitRunner = async (_cwd, args, options) => {
      if (args[0] === "symbolic-ref") return "refs/heads/feat/abandoned-then-resumed\n";
      if (args[0] === "remote" && args.length === 1) return "origin\n";
      if (args[0] === "remote" && args[1] === "get-url") return "https://github.com/pwrdrvr/dormer.git\n";
      if (args[0] === "rev-parse" && args.includes("HEAD")) return `${headSha}\n`;
      if (args[0] === "rev-list") {
        return options?.input?.includes(`^${headSha}`) ? "0\n" : "2\n";
      }
      return "";
    };

    const plan = await readCommitPushPlan(runner, "/repo/wt", {
      acceptedPushedCommitShas: mergedPrCommitShas([closedPr]),
    });
    expect(plan.remotes[0]?.unpushedCommits).toBe(2);
  });

  it("avoids PR scans when unpushedCommits is 0 and keeps PrStatusRegistry.atHead O(1) across scale", () => {
    // Scaling probe: 200 threads × 32 open PRs each with unpushedCommits = 0.
    // A PR array getter counts whether `prs` is even touched on the 0-unpushed fast path.
    let prsTouches = 0;
    const openPrs = Array.from({ length: 32 }, (_, idx) => makePr({
      number: idx + 1,
      branch: `feat/branch-${idx}`,
      headSha: shaFor(1000 + idx),
      lifecycleState: "open",
    }));
    const working = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: 0,
      headCommit: shaFor(9999),
      baseAheadCommitCount: 0,
    };
    const context = {
      get prs() {
        prsTouches += 1;
        return openPrs;
      },
      branch: "feat/branch-0",
    };
    for (let i = 0; i < 200; i += 1) {
      expect(navigationThreadGitKinds(working, context)).toEqual([]);
    }
    expect(prsTouches).toBe(0);

    // PrStatusRegistry.atHead O(1) lookup across 1,600 PRs regardless of case.
    const registry = new PrStatusRegistry();
    for (let i = 0; i < 1_600; i += 1) {
      const sha = shaFor(50_000 + i);
      registry.set(`github.com/pwrdrvr/dormer#${i}`, {
        pr: makePr({ number: i, branch: `b/${i}`, headSha: sha.toUpperCase(), lifecycleState: "merged" }),
        fetchedAt: i,
      });
    }
    const targetSha = shaFor(50_777);
    const hits = [...registry.atHead(targetSha)];
    expect(hits.map((pr) => pr.number)).toEqual([777]);
  });

  it("uses canonicalized merged PR status in threadPromptContext over stale overlay.prs", () => {
    const headSha = shaFor(303);
    const staleOpenOverlayPr = makePr({
      number: 114,
      branch: "feat/squashed",
      headSha,
      lifecycleState: "open",
    });
    const canonicalMergedPr = makePr({
      number: 114,
      branch: "feat/squashed",
      headSha,
      lifecycleState: "merged",
    });
    const thread = {
      id: "t-1",
      source: "codex" as const,
      title: "Prompt context",
      linkedDirectories: [{
        id: "/repo",
        label: "dormer",
        path: "/repo",
        kind: "worktree" as const,
        worktreePath: "/repo/wt",
        gitBranch: "feat/squashed",
        repositoryKey: "github.com/pwrdrvr/dormer",
      }],
      gitWorkingState: {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 0,
        headCommit: headSha,
        baseBranch: "main",
        baseAheadCommitCount: 4,
        baseBehindCommitCount: 6,
        baseDiffFiles: 49,
        baseDiffAdditions: 4604,
        baseDiffDeletions: 530,
      },
    };
    const overlay = {
      prs: [staleOpenOverlayPr],
      extraLinkedDirectories: [],
    };
    // Both explicit canonicalPrs and single canonical pr override stale overlay.prs.
    const withCanonicalList = threadPromptContext(
      "t-1",
      thread as never,
      overlay as never,
      canonicalMergedPr,
      [canonicalMergedPr],
    );
    expect(withCanonicalList.git?.diff_stat).toBe("0 files, +0 -0");

    const withSingleCanonicalPr = threadPromptContext(
      "t-1",
      thread as never,
      overlay as never,
      canonicalMergedPr,
    );
    expect(withSingleCanonicalPr.git?.diff_stat).toBe("0 files, +0 -0");
  });
});
