import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  GithubPrFetcher,
  deriveChipState,
  deriveLifecycleState,
  deriveMergeState,
  deriveReviewState,
  ghFailureLine,
  ghServerErrorStatus,
  hasChecksStillRunning,
  mergeScopeHint,
  parseGhAuthStatus,
  parseGhPrPayload,
} from "../pr-status/github-pr-fetcher";
import {
  GithubGraphqlPrClient,
  type GraphqlPrNode,
} from "../pr-status/github-graphql-client";
import { clearForgeRepositoryNames } from "../pr-status/forge-repository-names";

// JSON shape pinned from `gh pr list --json …` against pwrdrvr/PwrAgent
// running gh 2.88.1 on 2026-05-04. If gh changes the shape, update these
// fixtures FIRST so the failure is loud and obvious.
function rawMergedPr() {
  return {
    number: 178,
    title: "Retain thread pull request history",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/178",
    state: "MERGED",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    mergedAt: "2026-05-05T00:06:31Z",
    commits: [
      { oid: "a".repeat(40) },
      { oid: "b".repeat(40) },
    ],
    baseRefName: "agent/github-pr-auto-fix-settings",
    headRefName: "feat/desktop-thread-reactions-and-pr-chips",
    headRepository: { name: "PwrAgent" },
    headRepositoryOwner: { login: "pwrdrvr" },
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        conclusion: "SUCCESS",
        status: "COMPLETED",
        name: "Lint",
      },
    ],
  };
}

describe("parseGhPrPayload", () => {
  it("keys fork contributions by the destination repository", () => {
    expect(parseGhPrPayload({
      ...rawMergedPr(),
      headRepositoryOwner: { login: "contributor" },
      headRepository: { name: "renamed-fork" },
    })).toMatchObject({
      org: "pwrdrvr",
      repo: "PwrAgent",
      sourceRepository: { provider: "github.com", org: "contributor", repo: "renamed-fork" },
    });
  });

  it("maps the pinned JSON shape into a PrSummary", () => {
    expect(parseGhPrPayload(rawMergedPr())).toEqual({
      provider: "github.com",
      number: 178,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "Retain thread pull request history",
      baseRefName: "agent/github-pr-auto-fix-settings",
      headRefName: "feat/desktop-thread-reactions-and-pr-chips",
      state: "passing",
      checkState: "passing",
      lifecycleState: "merged",
      reviewState: "ready_for_review",
      mergeState: "unknown",
      headSha: "b".repeat(40),
      commitShas: ["a".repeat(40), "b".repeat(40)],
      url: "https://github.com/pwrdrvr/PwrAgent/pull/178",
    });
  });

  it("omits blank titles from PrSummary", () => {
    expect(parseGhPrPayload({ ...rawMergedPr(), title: " " })).not.toHaveProperty(
      "title",
    );
  });

  it("retains destination identity after the source repository is deleted", () => {
    const summary = parseGhPrPayload({
      ...rawMergedPr(),
      headRepository: null,
      headRepositoryOwner: null,
    });
    expect(summary.org).toBe("pwrdrvr");
    expect(summary.repo).toBe("PwrAgent");
  });

  it("retains the first safe failed-check destination", () => {
    const summary = parseGhPrPayload({
      ...rawMergedPr(),
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          conclusion: "FAILURE",
          detailsUrl: "https://github.com/pwrdrvr/PwrAgent/actions/runs/123",
          status: "COMPLETED",
        },
      ],
    });

    expect(summary.failedCheckUrl).toBe(
      "https://github.com/pwrdrvr/PwrAgent/actions/runs/123",
    );
  });

  it("retains loopback HTTP failed-check destinations", () => {
    const summary = parseGhPrPayload({
      ...rawMergedPr(),
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          conclusion: "FAILURE",
          detailsUrl: "http://localhost:3000/runs/123",
          status: "COMPLETED",
        },
      ],
    });

    expect(summary.failedCheckUrl).toBe("http://localhost:3000/runs/123");
  });

  it("rejects remote HTTP failed-check destinations", () => {
    const summary = parseGhPrPayload({
      ...rawMergedPr(),
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          conclusion: "FAILURE",
          detailsUrl: "http://ci.example.com/runs/123",
          status: "COMPLETED",
        },
      ],
    });

    expect(summary).not.toHaveProperty("failedCheckUrl");
  });
});

describe("derive PR states", () => {
  it("keeps lifecycle separate from check state", () => {
    const row = { ...rawMergedPr(), state: "MERGED" };
    expect(deriveLifecycleState(row)).toBe("merged");
    expect(deriveChipState(row)).toBe("passing");
  });

  it("keeps closed lifecycle separate from check state", () => {
    const row = {
      ...rawMergedPr(),
      state: "CLOSED",
      mergedAt: null,
    };
    expect(deriveLifecycleState(row)).toBe("closed");
    expect(deriveChipState(row)).toBe("passing");
  });

  it("keeps draft review state separate from check state", () => {
    const row = {
      ...rawMergedPr(),
      state: "OPEN",
      isDraft: true,
    };
    expect(deriveReviewState(row)).toBe("draft");
    expect(deriveChipState(row)).toBe("passing");
  });

  it("detects merge conflicts separately from check state", () => {
    const row = {
      ...rawMergedPr(),
      state: "OPEN",
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
    };
    expect(deriveMergeState(row)).toBe("conflicting");
    expect(deriveChipState(row)).toBe("passing");
  });

  it.each([
    {
      name: "returns passing when all checks SUCCEEDED",
      firstName: "Lint",
      firstStatus: "COMPLETED",
      secondConclusion: "SUCCESS",
      secondName: "Test",
      secondStatus: "COMPLETED",
    },
    {
      name: "returns passing when checks include SKIPPED / NEUTRAL",
      firstName: "Lint",
      firstStatus: "COMPLETED",
      secondConclusion: "SKIPPED",
      secondName: "Optional",
      secondStatus: "COMPLETED",
    },
    {
      name: "treats a successful conclusion as final even when gh reports stale progress status",
      firstName: "Install Dependencies",
      firstStatus: "IN_PROGRESS",
      secondConclusion: "SUCCESS",
      secondName: "Test",
      secondStatus: "COMPLETED",
    },
  ] as const)("$name", ({
    firstName,
    firstStatus,
    secondConclusion,
    secondName,
    secondStatus,
  }) => {
    expect(
      deriveChipState({
        ...rawMergedPr(),
        state: "OPEN",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            conclusion: "SUCCESS",
            status: firstStatus,
            name: firstName,
          },
          {
            __typename: "CheckRun",
            conclusion: secondConclusion,
            status: secondStatus,
            name: secondName,
          },
        ],
      }),
    ).toBe("passing");
  });

  it("returns failing when any check FAILED / CANCELLED / TIMED_OUT", () => {
    for (const conclusion of ["FAILURE", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]) {
      expect(
        deriveChipState({
          ...rawMergedPr(),
          state: "OPEN",
          statusCheckRollup: [
            {
              __typename: "CheckRun",
              conclusion: "SUCCESS",
              status: "COMPLETED",
              name: "Lint",
            },
            {
              __typename: "CheckRun",
              conclusion,
              status: "COMPLETED",
              name: "Bad",
            },
          ],
        }),
      ).toBe("failing");
    }
  });

  it("keeps a failure while sibling checks are still running", () => {
    const row = {
      ...rawMergedPr(),
      state: "OPEN",
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          conclusion: "FAILURE",
          status: "COMPLETED",
          name: "Lint",
        },
        {
          __typename: "CheckRun",
          conclusion: null,
          status: "IN_PROGRESS",
          name: "Desktop E2E",
        },
      ],
    };

    expect(deriveChipState(row)).toBe("failing");
    expect(hasChecksStillRunning(row.statusCheckRollup ?? [])).toBe(true);
    expect(parseGhPrPayload(row)).toMatchObject({
      checkState: "failing",
      checksStillRunning: true,
    });
  });

  it("returns pending when any check is still running", () => {
    expect(
      deriveChipState({
        ...rawMergedPr(),
        state: "OPEN",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            conclusion: "SUCCESS",
            status: "COMPLETED",
            name: "Lint",
          },
          {
            __typename: "CheckRun",
            conclusion: null,
            status: "IN_PROGRESS",
            name: "Build",
          },
        ],
      }),
    ).toBe("pending");
  });

  it("derives status-context failures independently from pending siblings", () => {
    const row = {
      ...rawMergedPr(),
      state: "OPEN",
      statusCheckRollup: [
        { __typename: "StatusContext", state: "FAILURE" },
        { __typename: "StatusContext", state: "PENDING" },
      ],
    };

    expect(deriveChipState(row)).toBe("failing");
    expect(hasChecksStillRunning(row.statusCheckRollup ?? [])).toBe(true);
  });

  it("does not mistake a completed conclusion with a stale progress status for work in flight", () => {
    expect(hasChecksStillRunning([
      {
        __typename: "CheckRun",
        conclusion: "SUCCESS",
        status: "IN_PROGRESS",
      },
    ])).toBe(false);
  });

  it("returns unknown when an OPEN PR has no checks at all", () => {
    expect(
      deriveChipState({
        ...rawMergedPr(),
        state: "OPEN",
        statusCheckRollup: [],
      }),
    ).toBe("unknown");
  });

  it("returns unknown for an unrecognized check conclusion", () => {
    expect(
      deriveChipState({
        ...rawMergedPr(),
        state: "OPEN",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            conclusion: "BIZARRE_FUTURE_CONCLUSION",
            status: "COMPLETED",
            name: "Future",
          },
        ],
      }),
    ).toBe("unknown");
  });
});

describe("parseGhAuthStatus", () => {
  // Pinned against `gh auth status --hostname github.com` from gh 2.88.1.
  const loggedInOutput = `github.com
  ✓ Logged in to github.com account fixtureuser (keyring)
  - Active account: true
  - Git operations protocol: ssh
  - Token: gho_************************************
  - Token scopes: 'repo', 'read:org', 'workflow'`;

  it("flags installed=true, loggedIn=true, hasRepoScope=true on a healthy login", () => {
    const result = parseGhAuthStatus({
      stdout: "",
      stderr: loggedInOutput,
      ok: true,
    });
    expect(result.installed).toBe(true);
    expect(result.loggedIn).toBe(true);
    expect(result.account).toBe("fixtureuser");
    expect(result.scopes).toEqual(["repo", "read:org", "workflow"]);
    expect(result.hasRepoScope).toBe(true);
    expect(result.permissionState).toBe("sufficient");
    // A resting success state carries no reason line. The org-SSO and
    // per-repository caveats are only actionable on the PR that hits them.
    expect(result.reason).toBeUndefined();
  });

  it("flags missing repo scope when scopes are present but `repo` is not", () => {
    const result = parseGhAuthStatus({
      stdout: "",
      stderr: loggedInOutput.replace(
        "'repo', 'read:org', 'workflow'",
        "'read:org', 'workflow'",
      ),
      ok: true,
    });
    expect(result.loggedIn).toBe(true);
    expect(result.hasRepoScope).toBe(false);
    expect(result.reason).toMatch(/repo.*scope/);
  });

  it("accepts public_repo as a sufficient scope for read-only access", () => {
    const result = parseGhAuthStatus({
      stdout: "",
      stderr: loggedInOutput.replace("'repo'", "'public_repo'"),
      ok: true,
    });
    expect(result.hasRepoScope).toBe(true);
  });

  it("flags loggedIn=false when no auth status is present", () => {
    const result = parseGhAuthStatus({
      stdout: "",
      stderr: "You are not logged into any GitHub hosts.\n",
      ok: false,
    });
    expect(result.installed).toBe(true);
    expect(result.loggedIn).toBe(false);
    expect(result.account).toBeUndefined();
    expect(result.scopes).toEqual([]);
    // No reason line for a signed-out account: the pill says "Not signed in"
    // and the pane's sign-in field carries the copyable command.
    expect(result.reason).toBeUndefined();
  });

  it("supports the older 'Logged in to github.com as <name>' format", () => {
    const result = parseGhAuthStatus({
      stdout: "",
      stderr: "github.com\n  ✓ Logged in to github.com as legacy-name\n",
      ok: true,
    });
    expect(result.account).toBe("legacy-name");
    expect(result.loggedIn).toBe(true);
  });
});

describe("GitHub authentication sufficiency", () => {
  it("does not report a failed login as connected or return token output", () => {
    const status = parseGhAuthStatus({ stdout: "", stderr: "Logged in to github.com account fixture\nToken: secret", ok: false });
    expect(status.loggedIn).toBe(false);
    expect(status.rawOutput).toBeUndefined();
  });

  it("distinguishes public-only scope from unreported fine-grained permissions", () => {
    const status = (scopes: string) => parseGhAuthStatus({ stdout: "", stderr: `Logged in to github.com account fixture\n${scopes}`, ok: true });
    expect(status("Token scopes: 'public_repo'").permissionState).toBe("limited");
    expect(status("").permissionState).toBe("unknown");
  });
});

describe("GithubPrFetcher", () => {
  const primedRepos = [{ host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" }];
  const primedPr = {
    provider: "github.com",
    number: 42,
    org: "pwrdrvr",
    repo: "PwrAgent",
    state: "passing" as const,
    checkState: "passing" as const,
    lifecycleState: "open" as const,
    url: "https://github.com/pwrdrvr/PwrAgent/pull/42",
  };
  const mergedPr = parseGhPrPayload(rawMergedPr());

  function buildFetcher(overrides: {
    branchError?: Error;
    branchResults?: (ref: {
      owner: string;
      repo: string;
      branch: string;
    }) => PrSummary[] | undefined;
    ghAvailable?: boolean;
    repos?: Array<{ host: string; owner: string; repo: string }>;
    retainedError?: Error;
    retainedPrs?: PrSummary[];
  } = {}) {
    const fetchPullRequestsForBranches = vi.fn(async (refs: Array<{
      owner: string;
      repo: string;
      branch: string;
    }>) => {
      if (overrides.branchError) throw overrides.branchError;
      return new Map(
        refs.flatMap((ref) => {
          const prs = overrides.branchResults?.(ref) ?? [];
          return [[
            `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.branch}`,
            prs,
          ] as const];
        }),
      );
    });
    const fetchPullRequests = vi.fn(async () => {
      if (overrides.retainedError) throw overrides.retainedError;
      return overrides.retainedPrs ?? [];
    });
    const resolveGitHubRepos = vi.fn(async () =>
      overrides.repos ?? [{
        host: "github.com",
        owner: "pwrdrvr",
        repo: "PwrAgent",
      }],
    );
    const probeGhAvailable = vi.fn(async () => overrides.ghAvailable ?? true);
    const fetcher = new GithubPrFetcher({
      graphqlClient: {
        fetchPullRequests,
        fetchPullRequestsForBranches,
      },
      probeGhAvailable,
      resolveGitHubRepos,
    });
    return {
      fetcher,
      fetchPullRequests,
      fetchPullRequestsForBranches,
      probeGhAvailable,
      resolveGitHubRepos,
    };
  }

  describe("primeBranchLookup (batched in-process discovery)", () => {
    it.each([
      [{ host: "github.com", owner: "fixture", repo: "new-remote" }],
      [{ host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" }, { host: "github.com", owner: "fixture", repo: "extra" }],
      [],
    ].map((repos) => ({ repos })))("matches a normal lookup when the primed repository set differs ($repos)", async ({ repos }) => {
      const options = { branchResults: () => [primedPr] };
      const request = { cwd: "/repo", branch: "feat/x" };
      const expected = await buildFetcher(options).fetcher.fetchAllPullRequestsForBranch(request);
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher(options);
      const entry = { ...request, repos, prs: [] };
      fetcher.primeBranchLookup([entry]);
      await expect(fetcher.fetchAllPullRequestsForBranch(request)).resolves.toEqual(expected);
      expect(fetchPullRequestsForBranches).toHaveBeenCalledExactlyOnceWith([{ owner: "pwrdrvr", repo: "PwrAgent", branch: "feat/x" }]);
    });

    it("rejects unrelated fork results from both fresh and primed branch lookups", async () => {
      const unrelatedPr = {
        ...primedPr,
        number: 99,
        sourceRepository: { provider: "github.com", org: "unrelated", repo: "PwrAgent" },
        url: "https://github.com/pwrdrvr/PwrAgent/pull/99",
      };
      const { fetcher } = buildFetcher({ branchResults: () => [unrelatedPr, primedPr] });
      const onProviderFailure = vi.fn();
      await expect(fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo", branch: "feat/x", onProviderFailure,
      })).resolves.toEqual([primedPr]);
      fetcher.primeBranchLookup([{ cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [unrelatedPr, primedPr] }]);
      await expect(fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo", branch: "feat/x", onProviderFailure,
      })).resolves.toEqual([primedPr]);
      await expect(fetcher.fetchOpenPullRequests({ cwd: "/repo", branches: ["feat/x"] }))
        .resolves.toEqual([primedPr]);
      expect(onProviderFailure).not.toHaveBeenCalled();
    });

    it("answers from the primed value without another GraphQL request", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      fetcher.primeBranchLookup([
        { cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [primedPr] },
      ]);

      const result = await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/x",
      });

      expect(result).toEqual([primedPr]);
      expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
    });

    it("accepts the same repositories in a different order and case", async () => {
      const other = { host: "github.com", owner: "fixture", repo: "other" };
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({ repos: [...primedRepos, other] });
      const request = { cwd: "/repo", branch: "feat/x" };
      fetcher.primeBranchLookup([{
        ...request, repos: [{ ...other, repo: "OTHER" }, ...primedRepos], prs: [primedPr],
      }]);
      await expect(fetcher.fetchAllPullRequestsForBranch(request)).resolves.toEqual([primedPr]);
      expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
    });

    it("honors a primed empty answer — that is an authoritative 'no PRs'", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      fetcher.primeBranchLookup([{ cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [] }]);

      await expect(
        fetcher.fetchAllPullRequestsForBranch({ cwd: "/repo", branch: "feat/x" }),
      ).resolves.toEqual([]);
      expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
    });

    it("is single-use, so a later refresh gets its own fresh read", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      fetcher.primeBranchLookup([
        { cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [primedPr] },
      ]);

      await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/x",
      });
      await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/x",
      });

      expect(fetchPullRequestsForBranches).toHaveBeenCalledTimes(1);
    });

    it("discards a primed discovery result for an authoritative user refresh", async () => {
      const freshPr = {
        ...primedPr,
        mergeState: "conflicting" as const,
      };
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({
        branchResults: () => [freshPr],
      });
      fetcher.primeBranchLookup([
        { cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [primedPr] },
      ]);

      const result = await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/x",
        allowPrimed: false,
      });

      expect(result).toEqual([
        expect.objectContaining({
          number: freshPr.number,
          mergeState: "conflicting",
        }),
      ]);
      expect(fetchPullRequestsForBranches).toHaveBeenCalledOnce();

      await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/x",
      });
      expect(fetchPullRequestsForBranches).toHaveBeenCalledTimes(2);
    });

    it("does not answer for a different branch or directory", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      fetcher.primeBranchLookup([
        { cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [primedPr] },
      ]);

      await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/other",
      });
      await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/other-repo",
        branch: "feat/x",
      });

      expect(fetchPullRequestsForBranches).toHaveBeenCalledTimes(2);
    });

    it("runs GraphQL once the primed value has expired", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      fetcher.primeBranchLookup(
        [{ cwd: "/repo", branch: "feat/x", repos: primedRepos, prs: [primedPr] }],
        -1,
      );

      await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/repo",
        branch: "feat/x",
      });

      expect(fetchPullRequestsForBranches).toHaveBeenCalledTimes(1);
    });
  });

  describe("a checkout whose remote still has the repository's old name", () => {
    // GitHub redirects pwrdrvr/PwrAgnt to pwrdrvr/PwrAgent: the repository
    // answers under its new name, and so does every PR in it.
    const renamedNode: GraphqlPrNode = {
      number: 3192,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/3192",
      state: "OPEN",
      isDraft: false,
      headRefName: "fix/renamed",
      headRepository: { name: "PwrAgent" },
      headRepositoryOwner: { login: "pwrdrvr" },
    };

    afterEach(() => {
      clearForgeRepositoryNames();
    });

    function buildRenamedFetcher(remote = { host: "github.com", owner: "pwrdrvr", repo: "PwrAgnt" }) {
      const request = vi.fn(async (query: string) => query.includes("associatedPullRequests")
        ? {
            r0: {
              nameWithOwner: "pwrdrvr/PwrAgent",
              object: { associatedPullRequests: { nodes: [{ ...renamedNode, headRefOid: "c".repeat(40) }] } },
            },
          }
        : { r0: { nameWithOwner: "pwrdrvr/PwrAgent", pullRequests: { nodes: [renamedNode] } } });
      const fetcher = new GithubPrFetcher({
        graphqlClient: new GithubGraphqlPrClient({
          request,
          getToken: async () => "token",
          sleep: async () => {},
        }),
        probeGhAvailable: async () => true,
        resolveGitHubRepos: async () => [remote],
      });
      return { fetcher, request };
    }

    it("keeps the branch's PR that GitHub returns under the new name", async () => {
      const { fetcher, request } = buildRenamedFetcher();

      await expect(fetcher.fetchAllPullRequestsForBranch({ cwd: "/repo", branch: "fix/renamed" }))
        .resolves.toEqual([expect.objectContaining({ number: 3192, org: "pwrdrvr", repo: "PwrAgent" })]);
      expect(request.mock.calls[0]![0]).toContain("nameWithOwner");
      await expect(fetcher.fetchOpenPullRequests({ cwd: "/repo", branches: ["fix/renamed"] }))
        .resolves.toEqual([expect.objectContaining({ number: 3192 })]);
      await expect(fetcher.fetchPullRequestsForCommit({ cwd: "/repo", sha: "c".repeat(40) }))
        .resolves.toEqual([expect.objectContaining({ number: 3192 })]);
    });

    it("keeps a primed PR once GitHub has named the remote", async () => {
      const { fetcher } = buildRenamedFetcher();
      await fetcher.fetchAllPullRequestsForBranch({ cwd: "/repo", branch: "fix/renamed" });
      const primed = { ...primedPr, number: 3193, url: "https://github.com/pwrdrvr/PwrAgent/pull/3193" };
      fetcher.primeBranchLookup([{ cwd: "/repo", branch: "fix/primed", repos: [{ ...primedRepos[0]!, repo: "PwrAgnt" }], prs: [primed] }]);

      await expect(fetcher.fetchAllPullRequestsForBranch({ cwd: "/repo", branch: "fix/primed" }))
        .resolves.toEqual([primed]);
    });

    it("treats a remote that differs only in case as the same repository", async () => {
      const { fetcher } = buildRenamedFetcher({ host: "github.com", owner: "PWRDRVR", repo: "pwragent" });

      await expect(fetcher.fetchAllPullRequestsForBranch({ cwd: "/repo", branch: "fix/renamed" }))
        .resolves.toEqual([expect.objectContaining({ number: 3192 })]);
    });
  });

  describe("fetchOpenPullRequests (batched by repo)", () => {
    it("returns [] without GraphQL when gh auth is not available", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({
        ghAvailable: false,
      });
      const result = await fetcher.fetchOpenPullRequests({
        cwd: "/tmp/repo",
        branches: ["feat/x"],
      });
      expect(result).toEqual([]);
      expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
    });

    it("returns [] without GraphQL when no branches are requested", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      const result = await fetcher.fetchOpenPullRequests({
        cwd: "/tmp/repo",
        branches: [],
      });
      expect(result).toEqual([]);
      expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
    });

    it("combines requested branches and filters terminal PRs", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({
        branchResults: (ref) => [
          {
            ...primedPr,
            number: ref.branch === "feat/a" ? 1 : 3,
            url: `${primedPr.url}-${ref.branch}`,
          },
          mergedPr,
        ],
      });
      const result = await fetcher.fetchOpenPullRequests({
        cwd: "/tmp/repo",
        branches: ["feat/a", "feat/c"],
      });
      expect(result.map((pr) => pr.number)).toEqual([1, 3]);
      expect(fetchPullRequestsForBranches).toHaveBeenCalledWith([
        { owner: "pwrdrvr", repo: "PwrAgent", branch: "feat/a" },
        { owner: "pwrdrvr", repo: "PwrAgent", branch: "feat/c" },
      ]);
    });

    it("returns [] on in-process lookup failure", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({
        branchError: new Error("GraphQL unavailable"),
      });
      const first = await fetcher.fetchOpenPullRequests({
        cwd: "/tmp/repo",
        branches: ["feat/x"],
      });
      const second = await fetcher.fetchOpenPullRequests({
        cwd: "/tmp/repo",
        branches: ["feat/x"],
      });
      expect(first).toEqual([]);
      expect(second).toEqual([]);
      expect(fetchPullRequestsForBranches).toHaveBeenCalledTimes(2);
    });

    it("does not probe gh or GraphQL for a non-GitHub checkout", async () => {
      const {
        fetcher,
        fetchPullRequestsForBranches,
        probeGhAvailable,
      } = buildFetcher({ repos: [] });

      await expect(fetcher.fetchOpenPullRequests({
        cwd: "/tmp/repo",
        branches: ["feat/x"],
      })).resolves.toEqual([]);
      expect(probeGhAvailable).not.toHaveBeenCalled();
      expect(fetchPullRequestsForBranches).not.toHaveBeenCalled();
    });
  });

  describe("fetchAllPullRequestsForBranch (single thread, all states)", () => {
    it("reports an unanswered branch instead of confirming no PRs", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher();
      fetchPullRequestsForBranches.mockResolvedValueOnce(new Map());
      const onProviderFailure = vi.fn();
      await expect(fetcher.fetchAllPullRequestsForBranch({
        cwd: "/tmp/repo", branch: "feat/x", onProviderFailure,
      })).resolves.toEqual([]);
      expect(onProviderFailure).toHaveBeenCalledOnce();
    });

    it("accepts an explicitly answered empty branch", async () => {
      const { fetcher } = buildFetcher();
      const onProviderFailure = vi.fn();
      await expect(fetcher.fetchAllPullRequestsForBranch({
        cwd: "/tmp/repo", branch: "feat/x", onProviderFailure,
      })).resolves.toEqual([]);
      expect(onProviderFailure).not.toHaveBeenCalled();
    });

    it("retains successful siblings while reporting a partially unanswered lookup", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({ repos: [
        { host: "github.com", owner: "operator", repo: "PwrAgent" },
        { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" },
      ] });
      fetchPullRequestsForBranches.mockResolvedValueOnce(new Map([
        ["pwrdrvr/pwragent#feat/x", [primedPr]],
      ]));
      const onProviderFailure = vi.fn();
      await expect(fetcher.fetchAllPullRequestsForBranch({
        cwd: "/tmp/repo", branch: "feat/x", onProviderFailure,
      })).resolves.toEqual([primedPr]);
      expect(onProviderFailure).toHaveBeenCalledOnce();
    });

    it("uses the in-process all-state branch query", async () => {
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({
        branchResults: () => [mergedPr],
      });
      const result = await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/tmp/repo",
        branch: "feat/x",
      });
      expect(result).toEqual([mergedPr]);
      expect(fetchPullRequestsForBranches).toHaveBeenCalledWith([
        { owner: "pwrdrvr", repo: "PwrAgent", branch: "feat/x" },
      ]);
    });

    it("returns [] on in-process lookup failure", async () => {
      const { fetcher } = buildFetcher({
        branchError: new Error("GraphQL unavailable"),
      });
      const result = await fetcher.fetchAllPullRequestsForBranch({
        cwd: "/tmp/repo",
        branch: "feat/x",
      });
      expect(result).toEqual([]);
    });

    it("queries fork and upstream remotes and deduplicates their answers", async () => {
      const upstreamPr = { ...primedPr, number: 43, url: `${primedPr.url}-43` };
      const { fetcher, fetchPullRequestsForBranches } = buildFetcher({
        repos: [
          { host: "github.com", owner: "operator", repo: "PwrAgent" },
          { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" },
        ],
        branchResults: (ref) =>
          ref.owner === "operator"
            ? [primedPr]
            : [primedPr, upstreamPr],
      });

      await expect(fetcher.fetchAllPullRequestsForBranch({
        cwd: "/tmp/repo",
        branch: "feat/x",
      })).resolves.toEqual([primedPr, upstreamPr]);
      expect(fetchPullRequestsForBranches).toHaveBeenCalledWith([
        { owner: "operator", repo: "PwrAgent", branch: "feat/x" },
        { owner: "pwrdrvr", repo: "PwrAgent", branch: "feat/x" },
      ]);
    });
  });

  describe("fetchPullRequestByUrl", () => {
    it("batches related PRs only when every URL is a supported GitHub pull request", async () => {
      const { fetcher, fetchPullRequests } = buildFetcher({ retainedPrs: [mergedPr] });
      const first = "https://github.com/pwrdrvr/PwrAgent/pull/178";
      await expect(fetcher.fetchPullRequestsByUrls([first, "https://github.com/example/other/pull/178"]))
        .resolves.toEqual([mergedPr]);
      expect(fetchPullRequests).toHaveBeenCalledWith([
        { owner: "pwrdrvr", repo: "PwrAgent", number: 178 },
        { owner: "example", repo: "other", number: 178 },
      ]);
      await expect(fetcher.fetchPullRequestsByUrls([first, "https://github.com/pwrdrvr/PwrAgent/issues/179"]))
        .resolves.toEqual([]);
      expect(fetchPullRequests).toHaveBeenCalledTimes(1);
    });

    it("uses the in-process by-number query for retained PR chips", async () => {
      const { fetcher, fetchPullRequests } = buildFetcher({
        retainedPrs: [mergedPr],
      });
      const result = await fetcher.fetchPullRequestByUrl({
        cwd: "/tmp/repo",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/178",
      });
      expect(result).toEqual(mergedPr);
      expect(fetchPullRequests).toHaveBeenCalledWith([
        { owner: "pwrdrvr", repo: "PwrAgent", number: 178 },
      ]);
    });

    it("returns undefined on in-process lookup failure", async () => {
      const { fetcher } = buildFetcher({
        retainedError: new Error("GraphQL unavailable"),
      });
      const result = await fetcher.fetchPullRequestByUrl({
        cwd: "/tmp/repo",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/178",
      });
      expect(result).toBeUndefined();
    });

    it("rejects a URL that does not identify a GitHub pull request", async () => {
      const { fetcher, fetchPullRequests } = buildFetcher();

      await expect(fetcher.fetchPullRequestByUrl({
        cwd: "/tmp/repo",
        url: "https://github.com/pwrdrvr/PwrAgent/issues/178",
      })).resolves.toBeUndefined();
      expect(fetchPullRequests).not.toHaveBeenCalled();
    });
  });

  describe("isGhAvailable / invalidateGhAvailable", () => {
    it("caches the probe and re-uses for repeated calls within the TTL", async () => {
      const { fetcher, probeGhAvailable } = buildFetcher();
      await fetcher.isGhAvailable();
      await fetcher.isGhAvailable();
      await fetcher.isGhAvailable();
      expect(probeGhAvailable).toHaveBeenCalledTimes(1);
    });

    it("re-probes after invalidateGhAvailable() — backs the Re-check button", async () => {
      const { fetcher, probeGhAvailable } = buildFetcher();
      await fetcher.isGhAvailable();
      fetcher.invalidateGhAvailable();
      await fetcher.isGhAvailable();
      expect(probeGhAvailable).toHaveBeenCalledTimes(2);
    });
  });

  describe("getAuthStatus / invalidateGhCaches", () => {
    function buildAuthFetcher() {
      const probeGhAvailable = vi.fn(async () => true);
      const runGhAuthStatus = vi.fn(async () => ({
        stdout:
          "github.com\n  ✓ Logged in to github.com account fixtureuser\n  - Token scopes: 'gist', 'repo', 'workflow'\n",
        stderr: "",
        ok: true,
      }));
      const fetcher = new GithubPrFetcher({
        probeGhAvailable,
        runGhAuthStatus,
      });
      return { fetcher, probeGhAvailable, runGhAuthStatus };
    }

    it("caches the auth status across repeat calls — second call hits the cache", async () => {
      // The Applications settings panel mounts twice in dev under
      // React StrictMode. The first call probes; the second must
      // return the cached value WITHOUT spawning `gh auth status`
      // again.
      const { fetcher, runGhAuthStatus } = buildAuthFetcher();
      const first = await fetcher.getAuthStatus();
      const second = await fetcher.getAuthStatus();
      expect(runGhAuthStatus).toHaveBeenCalledTimes(1);
      // Cached value carries the same parsed shape.
      expect(second.installed).toBe(first.installed);
      expect(second.loggedIn).toBe(first.loggedIn);
      expect(second.scopes).toEqual(first.scopes);
    });

    it("evicts the cache after authStatusCacheTtlMs and re-probes on next call", async () => {
      // TTL is constructor-injectable so this test runs without
      // timer mocks. ttl=0 means every call is a cache miss.
      const probeGhAvailable = vi.fn(async () => true);
      const runGhAuthStatus = vi.fn(async () => ({
        stdout:
          "github.com\n  ✓ Logged in to github.com account fixtureuser\n  - Token scopes: 'repo'\n",
        stderr: "",
        ok: true,
      }));
      const fetcher = new GithubPrFetcher({
        probeGhAvailable,
        runGhAuthStatus,
        authStatusCacheTtlMs: 0,
      });
      await fetcher.getAuthStatus();
      await fetcher.getAuthStatus();
      expect(runGhAuthStatus).toHaveBeenCalledTimes(2);
    });

    it("dedupes concurrent calls — two parallel callers share one subprocess", async () => {
      // The bug this is locking in: the StrictMode dev double-mount
      // fires both IPC calls in parallel. Both miss the resolved-
      // value cache (which is only populated after the subprocess
      // returns). Without in-flight dedup, both spawn `gh auth
      // status` and both log. With it, the second caller awaits the
      // first's promise.
      const probeGhAvailable = vi.fn(async () => true);
      let resolveProbe: (() => void) | undefined;
      const runGhAuthStatus = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          resolveProbe = resolve;
        });
        return {
          stdout:
            "github.com\n  ✓ Logged in to github.com account fixtureuser\n  - Token scopes: 'repo'\n",
          stderr: "",
          ok: true,
        };
      });
      const fetcher = new GithubPrFetcher({
        probeGhAvailable,
        runGhAuthStatus,
      });

      // Fire two calls before either resolves.
      const firstPromise = fetcher.getAuthStatus();
      const secondPromise = fetcher.getAuthStatus();

      // Let the (single) subprocess finish.
      await new Promise<void>((resolve) => setImmediate(resolve));
      resolveProbe?.();

      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      // Only one subprocess invocation across both callers.
      expect(runGhAuthStatus).toHaveBeenCalledTimes(1);
      // Both callers see the same parsed value.
      expect(first.loggedIn).toBe(true);
      expect(second.loggedIn).toBe(true);
    });

    it("re-runs after invalidateGhCaches() — drives the Re-check button", async () => {
      const { fetcher, probeGhAvailable, runGhAuthStatus } = buildAuthFetcher();
      await fetcher.getAuthStatus();
      fetcher.invalidateGhCaches();
      await fetcher.getAuthStatus();
      expect(runGhAuthStatus).toHaveBeenCalledTimes(2);
      // invalidateGhCaches must clear the gh-availability cache too,
      // otherwise the `gh --version` probe stays stale across a
      // Re-check.
      expect(probeGhAvailable).toHaveBeenCalledTimes(2);
    });

    it("caches the negative result when gh is not installed", async () => {
      const probeGhAvailable = vi.fn(async () => false);
      const runGhAuthStatus = vi.fn(async () => ({
        stdout: "",
        stderr: "",
        ok: false,
      }));
      const fetcher = new GithubPrFetcher({
        probeGhAvailable,
        runGhAuthStatus,
      });
      const first = await fetcher.getAuthStatus();
      const second = await fetcher.getAuthStatus();
      expect(first.installed).toBe(false);
      expect(second.installed).toBe(false);
      // Never spawned `gh auth status` when gh wasn't installed —
      // and the negative result is cached too (probe only fires once).
      expect(runGhAuthStatus).not.toHaveBeenCalled();
      expect(probeGhAvailable).toHaveBeenCalledTimes(1);
    });
  });
});

describe("mergeScopeHint", () => {
  it("names the command when gh reports the missing workflow scope", () => {
    expect(mergeScopeHint(
      "GraphQL: refusing to allow an OAuth App to create or update workflow "
      + "`.github/workflows/release.yml` without `workflow` scope (mergePullRequest)",
    )).toBe(". Run `gh auth refresh -s workflow`, then retry.");
  });

  it("adds nothing to other merge failures", () => {
    expect(mergeScopeHint("Pull request #12 is not mergeable: the base branch policy prohibits the merge."))
      .toBe("");
  });
});

describe("a merge GitHub answers with a 5xx", () => {
  const url = "https://github.com/fixture/gateway/pull/3631";
  const statuses = fc.constantFrom(
    ["502", "Bad Gateway"], ["503", "Service Unavailable"], ["504", "Gateway Time-out"], ["500", "Internal Server Error"],
  );
  const htmlBody = fc.tuple(fc.constantFrom("nginx", "cloudflare", "GitHub"), fc.string({ maxLength: 40 }))
    .map(([server, text]) => `<html>\\r\\n<head><title>${text}</title></head>\\r\\n<body><center>${server}</center></body></html>`);
  const ghLine = fc.constantFrom(
    (code: string, reason: string, body: string) => `non-200 OK status code: ${code} ${reason} body: "${body}"`,
    (code: string, reason: string) => `HTTP ${code}: ${reason} (https://api.github.com/graphql)`,
  );
  // What the PR status client answers afterwards; "unanswered" is its slow mode or a missing token.
  const afterwards = fc.constantFrom("MERGED", "OPEN", "unreadable", "unanswered");

  /** `merges` records every gh call: the merge is the only one. */
  function fetcherFor(failure: string | Error, state: string, merges: string[][]) {
    const fetchPullRequests = vi.fn(async (): Promise<PrSummary[]> => {
      if (state === "unreadable") throw new Error("GitHub GraphQL request failed: 502");
      if (state === "unanswered") return [];
      if (state === "hung") return await new Promise<PrSummary[]>(() => {});
      return [{ lifecycleState: state === "MERGED" ? "merged" : "open" } as PrSummary];
    });
    return new GithubPrFetcher({
      graphqlClient: { fetchPullRequests, fetchPullRequestsForBranches: vi.fn() },
      discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
      runGhCommand: async (_command, args) => {
        merges.push(args);
        throw typeof failure === "string" ? Object.assign(new Error("exit 1"), { stderr: `${failure}\n` }) : failure;
      },
    });
  }

  it("names the status without the proxy's page, and reports a merge that landed", async () => {
    await fc.assert(fc.asyncProperty(statuses, htmlBody, ghLine, afterwards, async ([code, reason], body, line, state) => {
      const merges: string[][] = [];
      const merge = fetcherFor(line(code, reason, body), state, merges).mergePullRequest({ pullRequest: url, method: "squash" });
      if (state === "MERGED") {
        await expect(merge).resolves.toMatchObject({ mergedUrl: url });
      } else {
        const message = await merge.then(() => "", (error: Error) => error.message);
        expect(message).toContain(`GitHub returned ${code} ${reason}`);
        expect(message).toContain("#3631");
        expect(message).not.toMatch(/[<>]|body:|\\r\\n/);
        // The merge can still land after the read, so the card never says it failed.
        expect(message).not.toMatch(/did not merge/);
        expect(message).toMatch(state === "OPEN" ? /had not merged when checked/ : /could not be checked/);
      }
      expect(merges).toHaveLength(1);
    }), { numRuns: 60 });
  });

  it("reads the state before reporting a gh it had to kill", async () => {
    await fc.assert(fc.asyncProperty(afterwards, async (state) => {
      const merges: string[][] = [];
      const killed = Object.assign(new Error("Command failed: gh pr merge"), { killed: true, signal: "SIGTERM", stderr: "" });
      const merge = fetcherFor(killed, state, merges).mergePullRequest({ pullRequest: url, method: "squash" });
      if (state === "MERGED") {
        await expect(merge).resolves.toMatchObject({ mergedUrl: url });
      } else {
        await expect(merge).rejects.toThrow(state === "OPEN" ? /within 60 seconds, and it had not merged/ : /within 60 seconds, and its state could not be checked/);
      }
    }), { numRuns: 10 });
  });

  it("reads the state before reporting a merge whose connection was lost", async () => {
    // GitHub can merge and then lose the connection, so gh's error alone never proves the merge failed.
    const reasons = ["EOF", "read tcp 10.0.0.2:50000->140.82.114.5:443: read: connection reset by peer", "net/http: TLS handshake timeout",
      "dial tcp: lookup api.github.com: no such host", "context deadline exceeded (Client.Timeout exceeded while awaiting headers)"];
    const lines = [...reasons.map((reason) => `Post "https://api.github.com/graphql": ${reason}`), "error connecting to api.github.com"];
    await fc.assert(fc.asyncProperty(fc.constantFrom(...lines), afterwards, async (line, state) => {
      const merges: string[][] = [];
      const merge = fetcherFor(line, state, merges).mergePullRequest({ pullRequest: url, method: "squash" });
      if (state === "MERGED") {
        await expect(merge).resolves.toMatchObject({ mergedUrl: url });
      } else {
        await expect(merge).rejects.toThrow(state === "OPEN"
          ? /^The connection to GitHub was lost while merging #3631, and it had not merged when checked/
          : /^The connection to GitHub was lost while merging #3631, and its state could not be checked/);
      }
      expect(merges).toHaveLength(1);
    }), { numRuns: 40 });
  });

  it("reports the failure once the state read passes its deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const merges: string[][] = [];
      const merge = fetcherFor("non-200 OK status code: 502 Bad Gateway", "hung", merges)
        .mergePullRequest({ pullRequest: url, method: "squash" })
        .then(() => "", (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(14_999);
      let settled = false;
      void merge.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await merge).toBe("GitHub returned 502 Bad Gateway while merging #3631, and its state could not be checked."
        + " Retry the merge: one that went through reports as already merged.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a refusal's reason but not an HTML body gh attached", async () => {
    await fc.assert(fc.asyncProperty(htmlBody, async (body) => {
      const merges: string[][] = [];
      const failure = `non-200 OK status code: 405 Method Not Allowed body: "${body}"`;
      const message = await fetcherFor(failure, "OPEN", merges).mergePullRequest({ pullRequest: url, method: "squash" })
        .then(() => "", (error: Error) => error.message);
      expect(message).toBe("gh pr merge failed: non-200 OK status code: 405 Method Not Allowed");
    }), { numRuns: 30 });
  });

  it("reads a refusal's own status, not a 5xx quoted in its body", async () => {
    await fc.assert(fc.asyncProperty(statuses, fc.constantFrom("405 Method Not Allowed", "422 Unprocessable Entity"), async ([code], refusal) => {
      const failure = `non-200 OK status code: ${refusal} body: "{\\"message\\":\\"upstream HTTP ${code}\\"}"`;
      expect(ghServerErrorStatus(failure)).toBeUndefined();
      const message = await fetcherFor(failure, "OPEN", []).mergePullRequest({ pullRequest: url, method: "squash" })
        .then(() => "", (error: Error) => error.message);
      expect(message).toBe(`gh pr merge failed: ${failure}`);
    }), { numRuns: 20 });
  });

  it("names a 5xx without its page on every gh read in the merge", () => {
    fc.assert(fc.property(statuses, htmlBody, ghLine, ([code, reason], body, line) => {
      const failure = ghFailureLine(`${line(code, reason, body)}\nmore output`);
      expect(failure).toBe(`GitHub returned ${code} ${reason}, which is usually temporary`);
    }));
  });
});

it("marks only the specified draft ready with the selected GitHub CLI", async () => {
  const url = "https://github.com/example/Aster/pull/42";
  const runGhCommand = vi.fn(async () => ({ stdout: "" }));
  const client = new GithubPrFetcher({
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
    runGhCommand,
  });
  await client.markPullRequestReady(url);
  expect(runGhCommand.mock.calls).toEqual([["/fixture/gh", ["pr", "ready", url], { timeout: 30_000 }]]);
});

it("forwards expectedHeadSha, commitTitle, and commitMessage to gh pr merge and suppresses commit flags on rebase", async () => {
  const url = "https://github.com/example/Aster/pull/42";
  const sha = "a".repeat(40);
  const recorded: string[][] = [];
  const client = new GithubPrFetcher({
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
    runGhCommand: async (_command, args) => {
      recorded.push(args);
      return { stdout: "" };
    },
  });

  await client.mergePullRequest({
    pullRequest: url,
    method: "squash",
    expectedHeadSha: sha,
    commitTitle: "feat: squash title",
    commitMessage: "Squash body text",
  });
  await client.mergePullRequest({
    pullRequest: url,
    method: "merge",
    expectedHeadSha: sha,
    commitTitle: "merge: empty body",
    commitMessage: "",
  });
  await client.mergePullRequest({
    pullRequest: url,
    method: "rebase",
    expectedHeadSha: sha,
    commitTitle: "ignored on rebase",
    commitMessage: "ignored body",
  });

  expect(recorded).toEqual([
    ["pr", "merge", url, "--squash", "--match-head-commit", sha, "--subject", "feat: squash title", "--body", "Squash body text"],
    ["pr", "merge", url, "--merge", "--match-head-commit", sha, "--subject", "merge: empty body", "--body", ""],
    ["pr", "merge", url, "--rebase", "--match-head-commit", sha],
  ]);
});

it("does not dispatch the SHA-guarded write after conditional authority is revoked", async () => {
  const url = "https://github.com/fixture/merge/pull/42";
  const sha = "a".repeat(40);
  const recorded: string[][] = [];
  const client = new GithubPrFetcher({
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
    runGhCommand: async (_command, args) => {
      if (args[0] === "api") return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
        id: "fixture", state: "OPEN", headRefOid: sha, baseRefName: "main", isMergeQueueEnabled: false,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
      } } } }) };
      recorded.push(args);
      return { stdout: "" };
    },
  });
  const params = { pullRequest: url, method: "squash" as const, expectedHeadSha: sha };
  await expect(client.mergePullRequest({
    ...params,
    beforeConditionalMerge: async () => { throw new Error("revoked"); },
  })).rejects.toThrow("revoked");
  expect(recorded).toEqual([]);
  await client.mergePullRequest({ ...params, beforeConditionalMerge: async (target) => { expect(target).toBe(url); } });
  expect(recorded).toEqual([["pr", "merge", url, "--squash", "--match-head-commit", sha]]);
});

it("passes --admin when bypassChecks is requested for an operator merge and refuses it for automated merges", async () => {
  const url = "https://github.com/fixture/merge/pull/43";
  const sha = "b".repeat(40);
  const recorded: string[][] = [];
  const client = new GithubPrFetcher({
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
    runGhCommand: async (_command, args) => {
      recorded.push(args);
      return { stdout: "" };
    },
  });

  await client.mergePullRequest({ pullRequest: url, method: "merge", expectedHeadSha: sha, bypassChecks: true });
  await client.mergePullRequest({ pullRequest: url, method: "rebase", expectedHeadSha: sha, bypassChecks: true });
  expect(recorded).toEqual([
    ["pr", "merge", url, "--merge", "--admin", "--match-head-commit", sha],
    ["pr", "merge", url, "--rebase", "--admin", "--match-head-commit", sha],
  ]);

  await expect(client.mergePullRequest({
    pullRequest: url,
    method: "squash",
    expectedHeadSha: sha,
    bypassChecks: true,
    beforeConditionalMerge: async () => {},
  })).rejects.toThrow("Automated merges cannot bypass branch protection.");
  expect(recorded).toHaveLength(2);
});

it.each(["pending", "pending-direct", "missing", "enabled"])("checks the cold queue before a conditional merge (%s)", async (mode) => {
  const sha = "a".repeat(40);
  const calls: string[] = [];
  const client = new GithubPrFetcher({
    discoverGhCommands: async () => ({ selectedCommand: "/fixture/gh" }) as never,
    runGhCommand: async (_command, args) => {
      calls.push(args.join(" "));
      if (args.some((arg) => arg.includes("enqueuePullRequest"))) {
        return { stdout: JSON.stringify({ data: { enqueuePullRequest: {
          mergeQueueEntry: { state: "QUEUED", enqueuedAt: "2026-01-01T00:00:00Z" },
        } } }) };
      }
      return { stdout: JSON.stringify({ data: { repository: { pullRequest: {
        id: "fixture", state: "OPEN", headRefOid: sha, baseRefName: "main",
        isMergeQueueEnabled: mode === "missing" ? undefined : mode !== "pending-direct",
        commits: { nodes: [{ commit: { statusCheckRollup: { state: mode.startsWith("pending") ? "PENDING" : "SUCCESS" } } }] },
      } } } }) };
    },
  });
  const result = client.mergePullRequest({
    pullRequest: "https://github.com/fixture/cold-queue/pull/42", method: "squash",
    expectedHeadSha: sha, beforeConditionalMerge: async () => {},
  });
  if (mode === "enabled") {
    await expect(result).resolves.toMatchObject({ queued: true });
    expect(calls[1]).toContain("enqueuePullRequest");
    expect(calls[1]).toContain(sha);
  } else {
    await expect(result).rejects.toThrow();
    expect(calls).toHaveLength(1);
  }
  expect(calls.join(" ")).not.toMatch(/pr merge|enablePullRequestAutoMerge/);
});
