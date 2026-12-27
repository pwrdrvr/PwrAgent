import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import * as forgeNames from "../pr-status/forge-repository-names";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  GitWorkingStateService,
  probeWorktreeWorkingState,
} from "../app-server/git-working-state-service";
import type { GitHubRepositoryParentLookup } from "../pr-status/github-repository-parent";
import {
  openPrBaseHints,
  type OpenPrBaseHint,
} from "../../shared/pull-request-publication";
import { readProcessFanoutBudget } from "./fixtures/process-fanout-budget";

const WORKING_STATE_MAX_GIT_COMMANDS = readProcessFanoutBudget("working-state-probe-100x").coldGitSpawns;

type FakeRef = {
  ref: string;
  tip: string;
  /** Commits on this ref that HEAD does not have (HEAD behind ref). */
  behind: number;
  /** Commits on HEAD that this ref does not have (HEAD ahead of ref). */
  ahead: number;
  symref?: string;
  disconnected?: boolean;
};

type FakeCheckout = {
  currentBranch: string;
  headCommit?: string;
  configuredBase?: string;
  originHead?: string;
  remotes: Array<{ name: string; url: string }>;
  refs: FakeRef[];
  openPrBaseHints?: OpenPrBaseHint[];
  resolveRepositoryParent?: GitHubRepositoryParentLookup;
};

function makeSha(seed: number): string {
  return seed.toString(16).padStart(40, "0").slice(-40);
}

function makeFakeGitRunner(checkout: FakeCheckout) {
  const headCommit = checkout.headCommit ?? makeSha(0xdead);
  const refsByName = new Map(checkout.refs.map((entry) => [entry.ref, entry]));
  const refsByTip = new Map(checkout.refs.map((entry) => [entry.tip, entry]));
  const calls: string[][] = [];
  const mergeBaseTargets: string[] = [];

  const runGit = async (_cwd: string, args: string[]): Promise<string> => {
    calls.push(args);
    switch (args[1]) {
      case "diff":
      case "status":
        return "";
      case "remote":
        return checkout.remotes.map(({ name, url }) => `${name}\t${url} (fetch)`).join("\n");
      case "rev-parse":
        if (args.includes("--verify")) {
          const target = args[args.length - 1]?.replace(/\^\{commit\}$/, "") ?? "";
          if (target === "HEAD") return `${headCommit}\n`;
          const ref = refsByName.get(target)
            ?? refsByName.get(`refs/${target}`)
            ?? refsByName.get(`refs/heads/${target}`)
            ?? refsByName.get(`refs/remotes/${target}`);
          if (ref) return `${ref.tip}\n`;
          throw new Error(`Unknown ref ${target}`);
        }
        return `${checkout.currentBranch}\n`;
      case "config":
        return checkout.configuredBase ? `${checkout.configuredBase}\n` : "";
      case "symbolic-ref":
        return checkout.originHead ? `${checkout.originHead}\n` : "";
      case "for-each-ref":
        return checkout.refs
          .map((entry) => [
            entry.ref,
            entry.tip,
            `${entry.behind} ${entry.ahead}`,
            ...(entry.symref ? [entry.symref] : []),
          ].join("\0"))
          .join("\n");
      case "merge-base": {
        const target = args[args.length - 1] ?? "";
        mergeBaseTargets.push(target);
        const ref = refsByTip.get(target);
        if (!ref || ref.disconnected) return "";
        return `${makeSha(Number.parseInt(ref.tip.slice(-4), 16) + 0x1000)}\n`;
      }
      case "rev-list":
        return "0\n";
      default:
        throw new Error(`Unexpected Git invocation ${args.join(" ")}`);
    }
  };

  return { runGit, calls, mergeBaseTargets };
}

async function probeFakeCheckout(checkout: FakeCheckout) {
  const { runGit, calls, mergeBaseTargets } = makeFakeGitRunner(checkout);
  const state = await probeWorktreeWorkingState("/repo/wt", {
    runGit,
    openPrBaseHints: checkout.openPrBaseHints,
    resolveRepositoryParent: checkout.resolveRepositoryParent,
  });
  return { state, calls, mergeBaseTargets };
}

describe("multi-remote base branch resolution", () => {
  // Pinned counterexample from disktree: origin is pwrdrvr/PwrDisk (199 behind, 71 ahead),
  // huntharo is a fork (0 behind, 71 ahead), upstream is tobi/disktree (0 behind, 1 ahead).
  it("selects upstream/main over diverged origin/main when upstream/main is closer to HEAD", async () => {
    const { state, calls, mergeBaseTargets } = await probeFakeCheckout({
      currentBranch: "ci/memory-budget-gate",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "huntharo", url: "git@github.com:huntharo/disktree.git" },
        { name: "origin", url: "git@github.com:pwrdrvr/PwrDisk.git" },
        { name: "upstream", url: "git@github.com:tobi/disktree.git" },
      ],
      refs: [
        { ref: "refs/heads/ci/memory-budget-gate", tip: makeSha(1), behind: 0, ahead: 0 },
        { ref: "refs/remotes/huntharo/ci/memory-budget-gate", tip: makeSha(1), behind: 0, ahead: 0 },
        { ref: "refs/remotes/upstream/HEAD", tip: makeSha(2), behind: 0, ahead: 1, symref: "refs/remotes/upstream/main" },
        { ref: "refs/remotes/upstream/main", tip: makeSha(2), behind: 0, ahead: 1 },
        { ref: "refs/heads/main", tip: makeSha(3), behind: 199, ahead: 71 },
        { ref: "refs/remotes/origin/HEAD", tip: makeSha(3), behind: 199, ahead: 71, symref: "refs/remotes/origin/main" },
        { ref: "refs/remotes/origin/main", tip: makeSha(3), behind: 199, ahead: 71 },
        { ref: "refs/remotes/huntharo/main", tip: makeSha(4), behind: 0, ahead: 71 },
      ],
    });

    expect(state).toMatchObject({
      baseBranch: "upstream/main",
      baseRepository: "github.com/tobi/disktree",
      baseTipCommit: makeSha(2),
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 1,
      isBehindBase: false,
    });
    expect(state).not.toHaveProperty("upstreamBranch");
    expect(mergeBaseTargets).toEqual([makeSha(2)]);
    expect(calls.length).toBeLessThanOrEqual(WORKING_STATE_MAX_GIT_COMMANDS);
  });

  // Stale local main sitting at the branch point (behind=0) must not beat fresh origin/main (behind=12)
  // when both have the same ahead distance from HEAD.
  it("prefers fresh remote main over stale local main when ahead counts tie", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "feat/fresh-origin",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "https://github.com/acme/repo.git" }],
      refs: [
        { ref: "refs/heads/main", tip: makeSha(10), behind: 0, ahead: 3 },
        { ref: "refs/remotes/origin/main", tip: makeSha(11), behind: 12, ahead: 3 },
      ],
    });

    expect(state).toMatchObject({
      baseBranch: "main",
      baseRepository: "github.com/acme/repo",
      baseTipCommit: makeSha(11),
      baseBehindCommitCount: 12,
      baseAheadCommitCount: 3,
      isBehindBase: true,
    });
  });

  // When HEAD branched off unpushed commits on local main (ahead=1 vs origin/main ahead=5),
  // local main is strictly closer and must win.
  it("prefers local main when HEAD branched from unpushed commits on local main", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "feat/from-local-main",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "https://github.com/acme/repo.git" }],
      refs: [
        { ref: "refs/heads/main", tip: makeSha(20), behind: 0, ahead: 1 },
        { ref: "refs/remotes/origin/main", tip: makeSha(21), behind: 0, ahead: 5 },
      ],
    });

    expect(state).toMatchObject({
      baseBranch: "main",
      baseTipCommit: makeSha(20),
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 1,
    });
    expect(state).not.toHaveProperty("baseRepository");
  });

  it("matches same-head PR hints without resolving every repository for every hint", async () => {
    const remotes = Array.from({ length: 16 }, (_, i) => ({
      name: `mirror-${i}`, url: `https://github.com/team-${i}/app.git`,
    }));
    const openPrBaseHints = remotes.map(({ name }, i) => ({
      repositoryKey: `github.com/team-${i}/app`, headRefName: "feat/topic", baseRefName: `stack/${name}`,
    }));
    const resolve = vi.spyOn(forgeNames, "forgeRepositoryName");
    try {
      const { state } = await probeFakeCheckout({
        currentBranch: "feat/topic", remotes, openPrBaseHints,
        refs: [
          { ref: "refs/remotes/mirror-0/main", tip: makeSha(1), behind: 0, ahead: 1 },
          { ref: "refs/remotes/mirror-9/stack/mirror-9", tip: makeSha(2), behind: 1, ahead: 2 },
        ],
      });
      expect(state?.baseBranch).toBe("mirror-9/stack/mirror-9");
      expect(resolve.mock.calls.length).toBeLessThanOrEqual(2 * (remotes.length + openPrBaseHints.length));
    } finally {
      resolve.mockRestore();
    }
  });

  it("ignores a configured comparison with the topic itself", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "feat/topic",
      configuredBase: "origin/feat/topic",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "https://github.com/org/app.git" }],
      refs: [
        { ref: "refs/remotes/origin/feat/topic", tip: makeSha(9), behind: 0, ahead: 0 },
        { ref: "refs/remotes/origin/main", tip: makeSha(10), behind: 1, ahead: 2 },
      ],
    });
    expect(state).toMatchObject({ baseBranch: "main", baseAheadCommitCount: 2 });
  });

  it("does not scan every slash-named remote for each ref", async () => {
    const remotes = Array.from({ length: 16 }, (_, i) => ({
      name: `mirror/team-${i}`, url: `https://github.com/team-${i}/app.git`,
    }));
    const refs = Array.from({ length: 32 }, (_, i) => ({
      ref: `refs/remotes/mirror/team-9/feature/${i}`, tip: makeSha(i), behind: 0, ahead: 0,
    }));
    const prefixes = new Set(remotes.map(({ name }) => `${name}/`));
    const startsWith = vi.spyOn(String.prototype, "startsWith");
    try {
      const { state } = await probeFakeCheckout({
        currentBranch: "feat/topic",
        remotes: [...remotes, { name: "mirror", url: "https://github.com/org/app.git" }],
        refs: [...refs, { ref: "refs/remotes/mirror/team-9/main", tip: makeSha(42), behind: 1, ahead: 2 }],
      });
      expect(state?.baseBranch).toBe("mirror/team-9/main");
      expect(startsWith.mock.calls.filter(([prefix]) => prefixes.has(prefix)).length).toBeLessThan(refs.length * 4);
    } finally {
      startsWith.mockRestore();
    }
  });

  // Remote names with slashes (e.g. contributor/fork) must still be recognized as likely bases.
  it("recognizes likely base branches on remotes whose names contain slashes", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "feat/slash-remote",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "https://github.com/acme/repo.git" },
        { name: "contributor/fork", url: "https://github.com/contributor/repo.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(30), behind: 50, ahead: 20 },
        { ref: "refs/remotes/contributor/fork/main", tip: makeSha(31), behind: 0, ahead: 2 },
      ],
    });

    expect(state).toMatchObject({
      baseBranch: "contributor/fork/main",
      baseRepository: "github.com/contributor/repo",
      baseTipCommit: makeSha(31),
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 2,
    });
  });

  // Current branch "v1" must not exclude base branch "release/v1" via naive suffix matching.
  it("does not exclude release/v1 when the current branch is named v1", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "v1",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "https://github.com/acme/repo.git" }],
      refs: [
        { ref: "refs/heads/v1", tip: makeSha(40), behind: 0, ahead: 0 },
        { ref: "refs/remotes/origin/main", tip: makeSha(41), behind: 100, ahead: 50 },
        { ref: "refs/remotes/origin/release/v1", tip: makeSha(42), behind: 1, ahead: 2 },
      ],
    });

    expect(state).toMatchObject({
      baseBranch: "release/v1",
      baseTipCommit: makeSha(42),
      baseBehindCommitCount: 1,
      baseAheadCommitCount: 2,
    });
  });

  // When a branch is based on a renamed fork-parent remote (project-a), an unrelated remote
  // named "upstream" must not appear as spurious upstreamBranch drift.
  it("omits spurious upstream drift when base is already the fork parent remote", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "feat/on-parent",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "https://github.com/contributor/engine.git" },
        { name: "project-a", url: "https://github.com/Project/Engine.git" },
        { name: "upstream", url: "https://github.com/unrelated/engine.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(50), behind: 40, ahead: 30 },
        { ref: "refs/remotes/project-a/main", tip: makeSha(51), behind: 2, ahead: 1 },
        { ref: "refs/remotes/upstream/main", tip: makeSha(52), behind: 999, ahead: 80 },
      ],
      resolveRepositoryParent: (fork) =>
        fork.owner === "contributor" ? { host: "github.com", owner: "Project", repo: "Engine" } : undefined,
    });

    expect(state).toMatchObject({
      baseBranch: "project-a/main",
      baseRepository: "github.com/project/engine",
      baseBehindCommitCount: 2,
      baseAheadCommitCount: 1,
    });
    expect(state).not.toHaveProperty("upstreamBranch");
  });

  // Non-standard remote HEAD targets (e.g. upstream/HEAD -> upstream/next) are discovered from
  // the same for-each-ref walk without extra Git calls, and checking out `next` infers no base.
  it("discovers non-standard remote HEAD targets from for-each-ref symrefs", async () => {
    const feature = await probeFakeCheckout({
      currentBranch: "feat/on-next",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "https://github.com/fork/app.git" },
        { name: "upstream", url: "https://github.com/org/app.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(60), behind: 30, ahead: 20 },
        { ref: "refs/remotes/upstream/HEAD", tip: makeSha(61), behind: 0, ahead: 2, symref: "refs/remotes/upstream/next" },
        { ref: "refs/remotes/upstream/next", tip: makeSha(61), behind: 0, ahead: 2 },
      ],
    });
    expect(feature.state).toMatchObject({
      baseBranch: "upstream/next",
      baseRepository: "github.com/org/app",
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 2,
    });
    expect(feature.calls.length).toBeLessThanOrEqual(WORKING_STATE_MAX_GIT_COMMANDS);

    const onDefault = await probeFakeCheckout({
      currentBranch: "next",
      originHead: "refs/remotes/origin/next",
      remotes: [{ name: "origin", url: "https://github.com/org/app.git" }],
      refs: [
        { ref: "refs/remotes/origin/HEAD", tip: makeSha(61), behind: 0, ahead: 0, symref: "refs/remotes/origin/next" },
        { ref: "refs/remotes/origin/next", tip: makeSha(61), behind: 0, ahead: 0 },
        { ref: "refs/remotes/origin/release/1.0", tip: makeSha(62), behind: 5, ahead: 10 },
      ],
    });
    expect(onDefault.state).not.toHaveProperty("baseBranch");
  });

  // Open PR target disambiguates tied ahead counts (fork origin/main at 0 behind vs moved upstream/main at 15 behind)
  // and resolves stacked PR targets without spawning extra Git commands.
  it("uses attached open PR target base for tied-ahead fork branches and stacked PRs", async () => {
    const tiedFork = await probeFakeCheckout({
      currentBranch: "feat/upstream-pr",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "git@github.com:huntharo/disktree.git" },
        { name: "upstream", url: "git@github.com:tobi/disktree.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(70), behind: 0, ahead: 2 },
        { ref: "refs/remotes/upstream/main", tip: makeSha(71), behind: 15, ahead: 2 },
      ],
      openPrBaseHints: [{
        headRefName: "feat/upstream-pr",
        baseRefName: "main",
        repositoryKey: "github.com/tobi/disktree",
      }],
    });
    expect(tiedFork.state).toMatchObject({
      baseBranch: "upstream/main",
      baseRepository: "github.com/tobi/disktree",
      baseBehindCommitCount: 15,
      baseAheadCommitCount: 2,
      isBehindBase: true,
    });
    expect(tiedFork.state).not.toHaveProperty("upstreamBranch");
    expect(tiedFork.calls.length).toBeLessThanOrEqual(WORKING_STATE_MAX_GIT_COMMANDS);

    const stacked = await probeFakeCheckout({
      currentBranch: "ci/memory-budget-gate",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "git@github.com:pwrdrvr/PwrDisk.git" },
        { name: "upstream", url: "git@github.com:tobi/disktree.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(72), behind: 199, ahead: 71 },
        { ref: "refs/remotes/upstream/main", tip: makeSha(73), behind: 0, ahead: 8 },
        { ref: "refs/remotes/upstream/perf/compact-tree", tip: makeSha(74), behind: 0, ahead: 1 },
      ],
      openPrBaseHints: [{
        headRefName: "ci/memory-budget-gate",
        baseRefName: "perf/compact-tree",
        repositoryKey: "github.com/tobi/disktree",
      }],
    });
    expect(stacked.state).toMatchObject({
      baseBranch: "upstream/perf/compact-tree",
      baseRepository: "github.com/tobi/disktree",
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 1,
    });
  });

  // When upstream/main has not been fetched yet, an open PR targeting upstream's `main`
  // must not promote stale local `refs/heads/main` ahead of fresh `refs/remotes/origin/main`.
  it("does not promote stale local main when PR target remote ref is unfetched", async () => {
    const { state } = await probeFakeCheckout({
      currentBranch: "feat/unfetched-upstream",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "git@github.com:pwrdrvr/PwrDisk.git" },
        { name: "upstream", url: "git@github.com:tobi/disktree.git" },
      ],
      refs: [
        { ref: "refs/heads/main", tip: makeSha(80), behind: 0, ahead: 3 },
        { ref: "refs/remotes/origin/main", tip: makeSha(81), behind: 10, ahead: 3 },
      ],
      openPrBaseHints: [{
        headRefName: "feat/unfetched-upstream",
        baseRefName: "main",
        repositoryKey: "github.com/tobi/disktree",
      }],
    });
    expect(state).toMatchObject({
      baseBranch: "main",
      baseRepository: "github.com/pwrdrvr/pwrdisk",
      baseBehindCommitCount: 10,
      baseAheadCommitCount: 3,
    });
  });

  // Explicit vscode-merge-base overrides PR hints, and PRs for unrelated repos or other branches are ignored.
  it("respects vscode-merge-base precedence and ignores unrelated PR hints", async () => {
    const configured = await probeFakeCheckout({
      currentBranch: "feat/override",
      configuredBase: "refs/remotes/origin/release/2.0",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "https://github.com/acme/repo.git" },
        { name: "upstream", url: "https://github.com/org/repo.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(82), behind: 0, ahead: 1 },
        { ref: "refs/remotes/origin/release/2.0", tip: makeSha(83), behind: 4, ahead: 5 },
        { ref: "refs/remotes/upstream/main", tip: makeSha(84), behind: 0, ahead: 1 },
      ],
      openPrBaseHints: [{
        headRefName: "feat/override",
        baseRefName: "main",
        repositoryKey: "github.com/org/repo",
      }],
    });
    expect(configured.state).toMatchObject({
      baseBranch: "release/2.0",
      baseBehindCommitCount: 4,
      baseAheadCommitCount: 5,
    });

    const unrelated = await probeFakeCheckout({
      currentBranch: "feat/my-branch",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "https://github.com/acme/repo.git" }],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(85), behind: 1, ahead: 2 },
        { ref: "refs/remotes/origin/other-base", tip: makeSha(86), behind: 0, ahead: 1 },
      ],
      openPrBaseHints: [
        { headRefName: "feat/other-branch", baseRefName: "other-base", repositoryKey: "github.com/acme/repo" },
        { headRefName: "feat/my-branch", baseRefName: "other-base", repositoryKey: "github.com/other/repo" },
      ],
    });
    expect(unrelated.state).toMatchObject({
      baseBranch: "main",
      baseBehindCommitCount: 1,
      baseAheadCommitCount: 2,
    });
  });

  it("omits baseRepository for unexpanded SSH host aliases while preserving canonical forge hosts", async () => {
    const githubAlias = await probeFakeCheckout({
      currentBranch: "feat/ssh-alias",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "git@github-work-unexpanded:org/repo.git" }],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(90), behind: 0, ahead: 2 },
      ],
    });
    expect(githubAlias.state).toMatchObject({
      baseBranch: "main",
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 2,
    });
    expect(githubAlias.state).not.toHaveProperty("baseRepository");

    const gitlabCanonical = await probeFakeCheckout({
      currentBranch: "feat/gitlab-ssh",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "git@gitlab.com:group/sub/repo.git" }],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(91), behind: 1, ahead: 2 },
      ],
    });
    expect(gitlabCanonical.state).toMatchObject({
      baseBranch: "main",
      baseRepository: "gitlab.com/group/sub/repo",
    });

    const ssh443 = await probeFakeCheckout({
      currentBranch: "feat/github-443",
      originHead: "refs/remotes/origin/main",
      remotes: [{ name: "origin", url: "ssh://git@ssh.github.com:443/Org/Repo.git" }],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(92), behind: 0, ahead: 1 },
      ],
    });
    expect(ssh443.state).toMatchObject({
      baseBranch: "main",
      baseRepository: "github.com/org/repo",
    });
  });

  it("extracts open PR base hints only from open attached PRs in deterministic order", () => {
    const basePr = (overrides: Partial<PrSummary>): PrSummary => ({
      provider: "github.com",
      number: 1,
      org: "tobi",
      repo: "disktree",
      state: "passing",
      lifecycleState: "open",
      headRefName: "ci/memory-budget-gate",
      baseRefName: "main",
      url: "https://github.com/tobi/disktree/pull/1",
      ...overrides,
    });
    const hints = openPrBaseHints([
      basePr({ number: 2, org: "Tobi", repo: "DiskTree", baseRefName: "main", url: "https://github.com/Tobi/DiskTree/pull/2" }),
      basePr({ number: 3, org: "tobi", repo: "disktree", baseRefName: "main", url: "https://github.com/tobi/disktree/pull/3" }),
      // Legacy GitHub row whose org/repo still hold the source fork while url names destination.
      basePr({
        number: 144,
        org: "huntharo",
        repo: "disktree",
        baseRefName: "stacked-base",
        url: "https://github.com/tobi/disktree/pull/144",
      }),
      basePr({ number: 4, lifecycleState: "merged", baseRefName: "merged-base", url: "https://github.com/tobi/disktree/pull/4" }),
      basePr({ number: 5, lifecycleState: "closed", baseRefName: "closed-base", url: "https://github.com/tobi/disktree/pull/5" }),
      basePr({
        number: 6,
        provider: "ssh.github.com",
        org: "pwrdrvr",
        repo: "PwrDisk",
        baseRefName: "release/1.0",
        url: "https://github.com/pwrdrvr/PwrDisk/pull/6",
      }),
    ]);
    expect(hints).toEqual([
      {
        headRefName: "ci/memory-budget-gate",
        baseRefName: "release/1.0",
        repositoryKey: "github.com/pwrdrvr/pwrdisk",
      },
      {
        headRefName: "ci/memory-budget-gate",
        baseRefName: "main",
        repositoryKey: "github.com/tobi/disktree",
      },
      {
        headRefName: "ci/memory-budget-gate",
        baseRefName: "stacked-base",
        repositoryKey: "github.com/tobi/disktree",
      },
    ]);
  });

  it("picks the strictly closest remote base regardless of ref ordering and stays within the Git subprocess budget", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          otherRemote: fc.constantFrom("upstream", "tobi", "project-a", "team/upstream"),
          branch: fc.constantFrom("main", "master", "release/1.0"),
          otherAhead: fc.integer({ min: 0, max: 10 }),
          extraOriginAhead: fc.integer({ min: 1, max: 80 }),
          otherBehind: fc.integer({ min: 0, max: 200 }),
          originBehind: fc.integer({ min: 0, max: 200 }),
          localStaleBehind: fc.integer({ min: 0, max: 5 }),
          reverseOrder: fc.boolean(),
        }),
        async (input) => {
          const originAhead = input.otherAhead + input.extraOriginAhead;
          const refs: FakeRef[] = [
            { ref: `refs/remotes/origin/${input.branch}`, tip: makeSha(100), behind: input.originBehind, ahead: originAhead },
            { ref: `refs/heads/${input.branch}`, tip: makeSha(101), behind: input.localStaleBehind, ahead: originAhead },
            { ref: `refs/remotes/${input.otherRemote}/${input.branch}`, tip: makeSha(102), behind: input.otherBehind, ahead: input.otherAhead },
          ];
          if (input.reverseOrder) refs.reverse();

          const { state, calls, mergeBaseTargets } = await probeFakeCheckout({
            currentBranch: "feat/prop-test",
            originHead: `refs/remotes/origin/${input.branch}`,
            remotes: [
              { name: "origin", url: "https://github.com/fork/app.git" },
              { name: input.otherRemote, url: "https://github.com/upstream-org/app.git" },
            ],
            refs,
          });

          expect(state).toMatchObject({
            baseBranch: `${input.otherRemote}/${input.branch}`,
            baseRepository: "github.com/upstream-org/app",
            baseTipCommit: makeSha(102),
            baseAheadCommitCount: input.otherAhead,
            baseBehindCommitCount: input.otherBehind,
            isBehindBase: input.otherBehind > 0,
          });
          expect(mergeBaseTargets).toEqual([makeSha(102)]);
          expect(calls.length).toBeLessThanOrEqual(WORKING_STATE_MAX_GIT_COMMANDS);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("GitWorkingStateService base-hint cache and scaling model", () => {
  type ModelCommand =
    | { kind: "read" }
    | { kind: "readReorderedWithDuplicates" }
    | { kind: "setTarget"; target: "none" | "upstream-main" | "upstream-stacked" }
    | { kind: "invalidate" };

  const commandArb: fc.Arbitrary<ModelCommand> = fc.oneof(
    fc.constant({ kind: "read" as const }),
    fc.constant({ kind: "readReorderedWithDuplicates" as const }),
    fc.record({
      kind: fc.constant("setTarget" as const),
      target: fc.constantFrom("none" as const, "upstream-main" as const, "upstream-stacked" as const),
    }),
    fc.constant({ kind: "invalidate" as const }),
  );

  async function replayCacheModel(commands: ModelCommand[]) {
    const checkout: FakeCheckout = {
      currentBranch: "ci/memory-budget-gate",
      originHead: "refs/remotes/origin/main",
      remotes: [
        { name: "origin", url: "git@github.com:huntharo/disktree.git" },
        { name: "upstream", url: "git@github.com:tobi/disktree.git" },
      ],
      refs: [
        { ref: "refs/remotes/origin/main", tip: makeSha(200), behind: 0, ahead: 3 },
        { ref: "refs/remotes/upstream/main", tip: makeSha(201), behind: 12, ahead: 3 },
        { ref: "refs/remotes/upstream/perf/stack", tip: makeSha(202), behind: 1, ahead: 1 },
      ],
    };
    const { runGit, calls } = makeFakeGitRunner(checkout);
    const service = new GitWorkingStateService({
      runGit,
      cacheTtlMs: 60_000,
    });

    type Target = "none" | "upstream-main" | "upstream-stacked";
    let target: Target = "none";
    const warmTargets = new Set<Target>();

    const hintsFor = (current: Target, duplicated: boolean): OpenPrBaseHint[] => {
      if (current === "none") return [];
      const baseRefName = current === "upstream-main" ? "main" : "perf/stack";
      const primary: OpenPrBaseHint = {
        headRefName: "ci/memory-budget-gate",
        baseRefName,
        repositoryKey: "github.com/tobi/disktree",
      };
      const unrelated: OpenPrBaseHint = {
        headRefName: "other/branch",
        baseRefName: "main",
        repositoryKey: "github.com/tobi/disktree",
      };
      return duplicated
        ? [unrelated, primary, { ...primary, repositoryKey: "GITHUB.COM/TOBI/DISKTREE" }, unrelated]
        : [primary, unrelated];
    };

    const expectedBase = (current: Target) =>
      current === "none"
        ? { baseBranch: "main", baseBehindCommitCount: 0, baseAheadCommitCount: 3 }
        : current === "upstream-main"
          ? { baseBranch: "upstream/main", baseBehindCommitCount: 12, baseAheadCommitCount: 3 }
          : { baseBranch: "upstream/perf/stack", baseBehindCommitCount: 1, baseAheadCommitCount: 1 };

    for (const cmd of commands) {
      if (cmd.kind === "setTarget") {
        target = cmd.target;
        continue;
      }
      if (cmd.kind === "invalidate") {
        service.invalidate("/repo/wt");
        warmTargets.clear();
        continue;
      }

      const beforeCalls = calls.length;
      const state = await service.readWorkingState("/repo/wt", {
        openPrBaseHints: hintsFor(target, cmd.kind === "readReorderedWithDuplicates"),
      });
      const deltaCalls = calls.length - beforeCalls;
      expect(state).toMatchObject(expectedBase(target));
      if (warmTargets.has(target)) {
        // Repeated reads with unchanged or reordered/duplicate PR hints must
        // never re-spawn Git while the cache entry is warm.
        expect(deltaCalls).toBe(0);
      } else {
        expect(deltaCalls).toBeLessThanOrEqual(WORKING_STATE_MAX_GIT_COMMANDS);
        warmTargets.add(target);
      }
    }
  }

  it("never re-probes on reordered or duplicate PR hints and converges after retarget or invalidation", async () => {
    await replayCacheModel([
      { kind: "setTarget", target: "upstream-stacked" },
      { kind: "read" },
      { kind: "readReorderedWithDuplicates" },
      { kind: "read" },
      { kind: "setTarget", target: "upstream-main" },
      { kind: "read" },
      { kind: "readReorderedWithDuplicates" },
      { kind: "invalidate" },
      { kind: "read" },
      { kind: "read" },
    ]);

    await fc.assert(
      fc.asyncProperty(
        fc.array(commandArb, { minLength: 4, maxLength: 24, size: "max" }),
        replayCacheModel,
      ),
      { numRuns: 25 },
    );
  });

  // Scaling probe across n, 2n, 4n refs, remotes, and PR hints: Git subprocess count
  // and merge-base count stay O(1) independent of input size.
  it.each([1, 2, 4])("keeps Git subprocesses constant at %ix scale (refs, remotes, PR hints)", async (scale) => {
    const remoteCount = 2 * scale;
    const refsPerRemote = 25 * scale;
    const remotes: Array<{ name: string; url: string }> = [
      { name: "origin", url: "https://github.com/fork/app.git" },
      { name: "upstream", url: "https://github.com/org/app.git" },
      ...Array.from({ length: remoteCount - 2 }, (_, index) => ({
        name: `mirror-${index}`,
        url: `https://github.com/mirror-${index}/app.git`,
      })),
    ];
    const refs: FakeRef[] = [
      { ref: "refs/remotes/origin/main", tip: makeSha(1), behind: 200, ahead: 50 },
      { ref: "refs/remotes/upstream/main", tip: makeSha(2), behind: 0, ahead: 1 },
    ];
    let shaCounter = 10;
    for (const remote of remotes) {
      for (let index = 0; index < refsPerRemote; index += 1) {
        refs.push({
          ref: `refs/remotes/${remote.name}/release/${index}`,
          tip: makeSha(shaCounter++),
          behind: 10 + index,
          ahead: 10 + index,
        });
      }
    }
    const openPrBaseHints: OpenPrBaseHint[] = Array.from({ length: 10 * scale }, (_, index) => ({
      headRefName: index === 0 ? "ci/memory-budget-gate" : `feat/other-${index}`,
      baseRefName: "main",
      repositoryKey: "github.com/org/app",
    }));

    const { runGit, calls, mergeBaseTargets } = makeFakeGitRunner({
      currentBranch: "ci/memory-budget-gate",
      originHead: "refs/remotes/origin/main",
      remotes,
      refs,
    });
    const service = new GitWorkingStateService({ runGit, cacheTtlMs: 60_000 });

    const cold = await service.readWorkingState("/repo/wt", { openPrBaseHints });
    expect(cold).toMatchObject({
      baseBranch: "upstream/main",
      baseRepository: "github.com/org/app",
      baseBehindCommitCount: 0,
      baseAheadCommitCount: 1,
    });
    expect(calls.length).toBe(WORKING_STATE_MAX_GIT_COMMANDS);
    expect(mergeBaseTargets).toEqual([makeSha(2)]);

    // Repeated warm reads (10 * scale) trigger 0 additional Git processes.
    for (let repeat = 0; repeat < 10 * scale; repeat += 1) {
      await service.readWorkingState("/repo/wt", { openPrBaseHints });
    }
    expect(calls.length).toBe(WORKING_STATE_MAX_GIT_COMMANDS);
  });
});
