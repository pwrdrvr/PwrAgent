import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { GitLabPrFetcher, diffStatsQuery, parseGitLabMr, parseGitLabMrUrl, pollQuery } from "../pr-status/gitlab-pr-fetcher";
import { mergeForgePullRequest, setSharedGitLabPrFetcher } from "../pr-status/forge-thread-pull-request-merge";
import { ForgePrFetcher, parseForgePrRefFromUrl } from "../pr-status/forge-pr-fetcher";
import { parsePrRefFromUrl } from "../pr-status/github-graphql-client";
import { clearGitHubRemoteCache, resolveGitHubReposForDirectory, resolveGitLabReposForDirectory } from "../pr-status/git-remote";
import { parseGlabVersionOutput } from "../settings/glab-discovery";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { applyTomlEdits } from "../settings/toml-editor";

const ref = { host: "gitlab.com", owner: "team/sub/group", repo: "project", number: 17 };
const mr = {
  iid: 17, web_url: "https://gitlab.com/team/sub/group/project/-/merge_requests/17",
  state: "opened", source_branch: "feature/a+b", target_branch: "main", sha: "new-head",
  detailed_merge_status: "mergeable", head_pipeline: { status: "success", sha: "new-head" },
};
// GitLab's REST detail has no line counts; one GraphQL read per head adds them.
const diffStats = { data: { project: { mergeRequest: {
  diffHeadSha: "new-head", commitCount: 2, diffStatsSummary: { additions: 348, deletions: 44, fileCount: 2 },
} } } };
const diffStatsCall = () => ["api", "--hostname", "gitlab.com", "--method", "POST", "--include", "--raw-field",
  `query=${diffStatsQuery("team/sub/group/project", 17)}`, "graphql"];
const discovery = { selectedCommand: "/fixture/glab", candidates: [{ command: "/fixture/glab", source: "config" as const, executable: true, selected: true, version: "1.75.0" }] };

function fixture(respond: (endpoint: string) => unknown) {
  const run = vi.fn(async (_command: string, args: string[]) => JSON.stringify(respond(args.at(-1)!)));
  const discover = vi.fn(async () => discovery);
  const fetcher = new GitLabPrFetcher({ run, discover, resolveRepos: async () => [ref] });
  return { fetcher, run, discover };
}

it("waits for a GitLab read slot and shares one provider request for queued duplicates", async () => {
  const hold = Promise.withResolvers<void>();
  const saturated = Promise.withResolvers<void>();
  const calls: string[] = [];
  const takeToken = vi.fn(() => true);
  const fetcher = new GitLabPrFetcher({
    discover: async () => discovery,
    tryTakeRequestToken: takeToken,
    run: async (_command, args) => {
      const endpoint = args.at(-1)!;
      calls.push(endpoint);
      if (calls.length === 3) saturated.resolve();
      if (endpoint !== "queued") await hold.promise;
      return JSON.stringify({ endpoint });
    },
  });
  const active = ["one", "two", "three"].map((endpoint) => fetcher.readApi(ref.host, endpoint));
  await saturated.promise;
  const queued = Promise.all([fetcher.readApi(ref.host, "queued"), fetcher.readApi(ref.host, "queued")]);
  void queued.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(takeToken).toHaveBeenCalledTimes(3);
  hold.resolve();

  await expect(queued).resolves.toEqual([{ endpoint: "queued" }, { endpoint: "queued" }]);
  await Promise.all(active);
  expect(calls).toEqual(["one", "two", "three", "queued"]);
  expect(takeToken).toHaveBeenCalledTimes(4);
});

it("waits for a GitLab write slot without coalescing changes", async () => {
  const hold = Promise.withResolvers<void>();
  const saturated = Promise.withResolvers<void>();
  let calls = 0;
  const takeToken = vi.fn(() => true);
  const fetcher = new GitLabPrFetcher({
    discover: async () => discovery,
    tryTakeRequestToken: takeToken,
    run: async () => {
      const call = ++calls;
      if (call === 3) saturated.resolve();
      await hold.promise;
      return JSON.stringify({ call });
    },
  });
  const write = () => fetcher.writeApi(ref.host, "projects/1/issues/2/notes", "POST", { body: "fixture" });
  const active = [write(), write(), write()];
  await saturated.promise;
  const queued = Promise.all([write(), write()]);
  void queued.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(takeToken).toHaveBeenCalledTimes(3);
  hold.resolve();

  const results = [...await Promise.all(active), ...await queued];
  expect(results).toHaveLength(5);
  expect(takeToken).toHaveBeenCalledTimes(5);
  expect(calls).toBe(5);
});

describe("GitLab MR routing and status", () => {
  it("preserves nested namespaces and keeps GitLab identities out of GitHub", () => {
    expect(parseGitLabMrUrl(mr.web_url)).toEqual(ref);
    expect(parseGitLabMrUrl(mr.web_url.replace("/-/", "/"))).toEqual(ref);
    expect(parsePrRefFromUrl(mr.web_url)).toBeUndefined();
    expect(parsePrRefFromUrl("https://gitlab.com/team/project/pull/17")).toBeUndefined();
    expect(parseGitLabMrUrl("https://github.com/team/project/-/merge_requests/17")).toBeUndefined();
    expect(parseForgePrRefFromUrl(mr.web_url)).toEqual({ owner: ref.owner, repo: ref.repo, number: 17, kind: "gitlab", host: "gitlab.com" });
    expect(parseForgePrRefFromUrl("https://github.com/team/project/pull/17")).toEqual({ owner: "team", repo: "project", number: 17, kind: "github", host: "github.com" });
    expect(parseGitLabMrUrl(mr.web_url.replace("gitlab.com", "code.example.com"))?.host).toBe("code.example.com");
  });

  it("routes only matching remotes, including nested paths and SSH aliases", async () => {
    clearGitHubRemoteCache();
    const options = {
      readRemotes: async () => [
        { name: "origin", url: "git@work:team/sub/group/project.git" },
        { name: "upstream", url: "https://github.com/team/project.git" },
        { name: "other", url: "https://bitbucket.org/team/project.git" },
      ],
      resolveSshHostname: async () => "gitlab.com",
    };
    expect(await resolveGitLabReposForDirectory("/fixture/mixed", options)).toEqual([{ host: ref.host, owner: ref.owner, repo: ref.repo }]);
    expect(await resolveGitHubReposForDirectory("/fixture/mixed", options)).toEqual([{ host: "github.com", owner: "team", repo: "project" }]);
  });

  it("does not even discover glab for a checkout without GitLab remotes", async () => {
    const discover = vi.fn(async () => discovery);
    const run = vi.fn();
    const fetcher = new GitLabPrFetcher({ discover, run, resolveRepos: async () => [] });
    expect(await fetcher.fetchForBranch("/github-only", "feature")).toEqual([]);
    expect(discover).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("touches neither transport for a forge the operator disabled", async () => {
    // The switch has to bite at the fetcher, not just in Settings: an "off"
    // that still shells out to glab or mints a GitHub token is a setting
    // that lies. Each forge is gated independently, so disabling one must
    // leave the other working.
    const graphqlClient = {
      fetchPullRequests: vi.fn(async () => []),
      fetchPullRequestsForBranches: vi.fn(async () => new Map()),
    };
    const probeGhAvailable = vi.fn(async () => true);
    const { fetcher: gitlab, run } = fixture((endpoint) =>
      endpoint.includes("source_branch") ? [mr] : mr,
    );
    const fetcher = new ForgePrFetcher({
      graphqlClient,
      probeGhAvailable,
      resolveGitHubRepos: async () => [{ host: "github.com", owner: "team", repo: "project" }],
      isProviderEnabled: () => false,
    }, gitlab);

    expect(
      await fetcher.fetchAllPullRequestsForBranch({ cwd: "/mixed", branch: "feature" }),
    ).toEqual([]);
    expect(
      await fetcher.fetchPullRequestByUrl({ cwd: "/mixed", url: mr.web_url }),
    ).toBeUndefined();
    expect(
      await fetcher.getProviderAvailability(["/mixed"], [mr.web_url]),
    ).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(probeGhAvailable).not.toHaveBeenCalled();
    expect(graphqlClient.fetchPullRequests).not.toHaveBeenCalled();
    expect(graphqlClient.fetchPullRequestsForBranches).not.toHaveBeenCalled();
  });

  it("keeps GitHub working when only GitLab is disabled", async () => {
    const graphqlClient = {
      fetchPullRequests: vi.fn(async () => []),
      fetchPullRequestsForBranches: vi.fn(async () => new Map()),
    };
    const { fetcher: gitlab, run } = fixture((endpoint) =>
      endpoint.includes("source_branch") ? [mr] : mr,
    );
    const fetcher = new ForgePrFetcher({
      graphqlClient,
      probeGhAvailable: async () => true,
      resolveGitHubRepos: async () => [{ host: "github.com", owner: "team", repo: "project" }],
      isProviderEnabled: (provider) => provider === "github",
    }, gitlab);

    await fetcher.fetchAllPullRequestsForBranch({ cwd: "/mixed", branch: "feature" });
    expect(graphqlClient.fetchPullRequestsForBranches).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("never sends GitLab branches or retained MR URLs to the GitHub transport", async () => {
    const graphqlClient = { fetchPullRequests: vi.fn(async () => []), fetchPullRequestsForBranches: vi.fn(async () => new Map()) };
    const probeGhAvailable = vi.fn(async () => true);
    const { fetcher: gitlab } = fixture((endpoint) => endpoint.includes("source_branch") ? [mr] : mr);
    const fetcher = new ForgePrFetcher({ graphqlClient, probeGhAvailable, resolveGitHubRepos: async () => [] }, gitlab);
    expect(await fetcher.fetchAllPullRequestsForBranch({ cwd: "/gitlab", branch: "feature" })).toHaveLength(1);
    expect(await fetcher.fetchPullRequestByUrl({ cwd: "/gitlab", url: mr.web_url })).toMatchObject({ provider: "gitlab.com", number: 17 });
    expect(probeGhAvailable).not.toHaveBeenCalled();
    expect(graphqlClient.fetchPullRequests).not.toHaveBeenCalled();
    expect(graphqlClient.fetchPullRequestsForBranches).not.toHaveBeenCalled();
  });

  it("routes reconnect polling and preserves an already paid GitLab request", async () => {
    const graphqlClient = {
      fetchPullRequests: vi.fn(async () => []),
      fetchPullRequestsAfterReconnect: vi.fn(async () => []),
      fetchPullRequestsForBranches: vi.fn(async () => new Map()),
    };
    const tryTakeRequestToken = vi.fn(() => false);
    const run = vi.fn(async () => JSON.stringify(mr));
    const gitlab = new GitLabPrFetcher({ discover: async () => discovery, run, tryTakeRequestToken });
    const fetcher = new ForgePrFetcher({ graphqlClient }, gitlab);
    const refs = [
      parseForgePrRefFromUrl("https://github.com/team/project/pull/17")!,
      parseForgePrRefFromUrl(mr.web_url)!,
    ];
    const takeFirstRequestToken = vi.fn(() => true);
    const defer = vi.fn();
    expect(await fetcher.fetchPullRequests(refs, { reconnect: true, gitlabPoll: { takeFirstRequestToken, defer } })).toEqual([]);
    expect(graphqlClient.fetchPullRequestsAfterReconnect).toHaveBeenCalledWith([refs[0]]);
    expect(graphqlClient.fetchPullRequests).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
    // The first request uses scheduler admission. The setting read needs
    // another token, and the background scheduler retries the deferred MR.
    expect(takeFirstRequestToken).toHaveBeenCalledOnce();
    expect(defer).toHaveBeenCalledWith(17);
    expect(tryTakeRequestToken).toHaveBeenCalledOnce();
    expect(await fetcher.fetchPullRequests([refs[1]!])).toEqual([]);
    expect(tryTakeRequestToken).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledOnce();
  });

  it("queries the exact encoded project and branch and hydrates pipeline details", async () => {
    const { fetcher, run } = fixture((endpoint) => endpoint === "graphql" ? diffStats
      : endpoint.includes("source_branch") ? [mr] : mr);
    expect(await fetcher.fetchForBranch("/fixture", "feature/a+b")).toEqual([expect.objectContaining({
      provider: "gitlab.com", org: "team/sub/group", repo: "project", number: 17,
      checkState: "passing", headSha: "new-head", mergeState: "mergeable",
      additions: 348, deletions: 44, changedFiles: 2, commitCount: 2,
    })]);
    expect(run.mock.calls.map((call) => call[1])).toEqual([
      ["api", "--hostname", "gitlab.com", "--method", "GET", "projects/team%2Fsub%2Fgroup%2Fproject/merge_requests?scope=all&state=all&source_branch=feature%2Fa%2Bb&per_page=100&page=1"],
      ["api", "--hostname", "gitlab.com", "--method", "GET", "--include", "projects/team%2Fsub%2Fgroup%2Fproject/merge_requests/17"],
      // Merge trains are a project setting, read once per project and cached.
      ["api", "--hostname", "gitlab.com", "--method", "GET", "--include", "projects/team%2Fsub%2Fgroup%2Fproject"],
      diffStatsCall(),
    ]);
    // The head's stats are cached: a refresh of the same head reads only status.
    run.mockClear();
    expect(await fetcher.fetchByRef(ref)).toMatchObject({ additions: 348, deletions: 44, changedFiles: 2, commitCount: 2 });
    expect(run).toHaveBeenCalledOnce();
  });

  it("finds the MR whose head is a commit, and treats an unknown commit as no MR", async () => {
    const tip = "a".repeat(40);
    const { fetcher, run } = fixture((endpoint) => endpoint.includes("/repository/commits/")
      ? [{ ...mr, sha: tip }, { ...mr, iid: 18, sha: "b".repeat(40) }]
      : { ...mr, sha: tip, head_pipeline: { status: "success", sha: tip } });
    expect(await fetcher.fetchForCommit("/fixture", tip.toUpperCase())).toEqual([
      expect.objectContaining({ number: 17, headSha: tip }),
    ]);
    expect(run.mock.calls.map((call) => call[1])).toEqual([
      ["api", "--hostname", "gitlab.com", "--method", "GET", "--include", `projects/team%2Fsub%2Fgroup%2Fproject/repository/commits/${tip}/merge_requests?per_page=20`],
      ["api", "--hostname", "gitlab.com", "--method", "GET", "--include", "projects/team%2Fsub%2Fgroup%2Fproject/merge_requests/17"],
      // Merge trains are a project setting, read once per project and cached.
      ["api", "--hostname", "gitlab.com", "--method", "GET", "--include", "projects/team%2Fsub%2Fgroup%2Fproject"],
      diffStatsCall(),
    ]);

    const missing = vi.fn(async () => {
      throw Object.assign(new Error("exit 1"), { stdout: "HTTP/2 404 Not Found\r\n\r\n{\"message\":\"404 Commit Not Found\"}" });
    });
    const unknown = new GitLabPrFetcher({ run: missing, discover: async () => discovery, resolveRepos: async () => [ref] });
    expect(await unknown.fetchForCommit("/fixture", tip)).toEqual([]);
    expect(unknown.getLastError("gitlab.com")).toBeUndefined();

    // A project 404 looks the same, so it must not clear an error the branch
    // lookup just recorded for the host.
    await expect(unknown.fetchForBranch("/fixture", "feature/a+b")).rejects.toThrow();
    const recorded = unknown.getLastError("gitlab.com");
    expect(recorded).toBeDefined();
    expect(await unknown.fetchForCommit("/fixture", tip)).toEqual([]);
    expect(unknown.getLastError("gitlab.com")).toBe(recorded);
  });

  it.each(["opened", "locked", "merged", "closed"])("maps %s lifecycle without treating locked as terminal", (state) => {
    expect(parseGitLabMr({ ...mr, state }).lifecycleState).toBe(state === "locked" || state === "opened" ? "open" : state);
  });

  it("separates draft, conflicts, failed pipelines, running pipelines, and missing checks", () => {
    expect(parseGitLabMr({ ...mr, draft: true, detailed_merge_status: "conflict", head_pipeline: { status: "failed", web_url: "https://gitlab.com/pipeline/1" } })).toMatchObject({
      reviewState: "draft", mergeState: "conflicting", checkState: "failing", failedCheckUrl: "https://gitlab.com/pipeline/1",
    });
    expect(parseGitLabMr({ ...mr, head_pipeline: { status: "running" } })).toMatchObject({ checkState: "pending", checksStillRunning: true });
    expect(parseGitLabMr({ ...mr, head_pipeline: null }).checkState).toBe("unknown");
    expect(parseGitLabMr({ ...mr, head_pipeline: { status: "success", sha: "old-head" } }).checkState).toBe("unknown");
  });

  it("passes a skipped pipeline so a watch can end, and flags that nothing was tested", () => {
    // `[skip ci]` leaves a final pipeline with no jobs run. As `unknown` it held
    // a success watch forever.
    const skipped = parseGitLabMr({ ...mr, head_pipeline: { status: "skipped", sha: "new-head" } });
    expect(skipped).toMatchObject({ checkState: "passing", checksStillRunning: false, checksAllSkipped: true });
    expect(parseGitLabMr(mr)).not.toHaveProperty("checksAllSkipped");
  });

  it("coalesces concurrent reads and does not leak CLI diagnostics", async () => {
    const { fetcher, run } = fixture(() => mr);
    await Promise.all([fetcher.fetchByRef(ref), fetcher.fetchByRef(ref)]);
    // One MR read, one merge trains setting read, and one diff stats read, each shared.
    expect(run).toHaveBeenCalledTimes(3);
    run.mockRejectedValue(new Error("PRIVATE-TOKEN: glpat-secret-do-not-publish"));
    await expect(fetcher.fetchByRef(ref)).rejects.toThrow("GitLab request failed on gitlab.com");
    await expect(fetcher.fetchByRef(ref)).rejects.not.toThrow("glpat");
  });

  it("isolates cached login probes by host and rechecks after explicit invalidation", async () => {
    const { fetcher, run } = fixture((endpoint) => endpoint === "user" ? { username: "fixture" } : { scopes: ["read_api"] });
    const statuses = await Promise.all([fetcher.getAuthStatus(), fetcher.getAuthStatus()]);
    expect(statuses[0]).toMatchObject({ loggedIn: true, permissionState: "sufficient", scopes: ["read_api"] });
    expect(run).toHaveBeenCalledTimes(2);
    await fetcher.getAuthStatus("gitlab.example.com");
    expect(run).toHaveBeenCalledTimes(4);
    await fetcher.getAuthStatus("gitlab.com", true);
    expect(run).toHaveBeenCalledTimes(6);
  });

  it("reports missing CLI, invalid login and insufficient scopes distinctly", async () => {
    expect(await new GitLabPrFetcher({ discover: async () => ({ candidates: [] }) }).getAuthStatus()).toMatchObject({ installed: false, loggedIn: false });
    const invalid = fixture(() => { throw new Error("401"); });
    expect(await invalid.fetcher.getAuthStatus()).toMatchObject({ installed: true, loggedIn: false, permissionState: "unknown" });
    const restricted = fixture((endpoint) => endpoint === "user" ? { username: "fixture" } : { scopes: ["read_user"] });
    expect(await restricted.fetcher.getAuthStatus()).toMatchObject({ loggedIn: true, permissionState: "insufficient", hasRepoScope: false });
  });

  it("verifies actual MR read access when token introspection is unavailable", async () => {
    const { fetcher } = fixture((endpoint) => {
      if (endpoint === "user") return { username: "oauth-user" };
      if (endpoint === "personal_access_tokens/self") throw new Error("404");
      return [];
    });
    expect(await fetcher.getAuthStatus()).toMatchObject({ loggedIn: true, permissionState: "sufficient", scopes: [] });
  });

  it("verifies glab's own version signature", () => {
    expect(parseGlabVersionOutput("glab 1.75.0 (abcdef)")).toBe("1.75.0");
    expect(parseGlabVersionOutput("glab version 1.75.0")).toBe("1.75.0");
    expect(parseGlabVersionOutput("gh version 2.88.1")).toBeUndefined();
  });

  it("round-trips a glab override without changing gh or comments", () => {
    const original = '# keep\n[applications.gh]\npath = "/fixture/gh"\n';
    const written = applyTomlEdits(original, desktopSettingsPatchToEdits({ applications: { glab: { path: "/fixture/glab" } } }));
    expect(written).toContain(original.trim());
    expect(parseDesktopSettingsToml(written, "fixture.toml").applications).toMatchObject({ gh: { path: "/fixture/gh" }, glab: { path: "/fixture/glab" } });
  });
});

describe("review regressions", () => {
  it.each(["missing", "expired", "outage"])("keeps successful GitHub discovery when GitLab is %s", async (failure) => {
    const github = { ...parseGitLabMr(mr), provider: "github.com", org: "team", repo: "project",
      url: "https://github.com/team/project/pull/17" };
    const gitlab = new GitLabPrFetcher({
      discover: async () => failure === "missing" ? { candidates: [] } : discovery,
      resolveRepos: async () => [ref],
      run: async () => { throw new Error(failure); },
    });
    const fetcher = new ForgePrFetcher({
      probeGhAvailable: async () => true,
      resolveGitHubRepos: async () => [{ host: "github.com", owner: "team", repo: "project" }],
      graphqlClient: { fetchPullRequests: async () => [], fetchPullRequestsForBranches: async () => new Map([["team/project#feature", [github]]]) },
    }, gitlab);
    const onProviderFailure = vi.fn();
    expect(await fetcher.fetchAllPullRequestsForBranch({ cwd: "/mixed", branch: "feature", onProviderFailure })).toEqual([github]);
    expect(onProviderFailure).toHaveBeenCalledOnce();
  });

  it.each(["merge", "train"])("verifies the source parent of a synthetic %s pipeline", async (kind) => {
    for (const [status, expected] of [["running", "pending"], ["success", "passing"], ["failed", "failing"]]) {
      const { fetcher, run } = fixture((endpoint) => endpoint.includes("/repository/commits/")
        ? { id: "synthetic", parent_ids: ["target-or-previous-train", "new-head"] }
        : { ...mr, head_pipeline: { status, sha: "synthetic", ref: `refs/merge-requests/17/${kind}`, project_id: 123 } });
      expect(await fetcher.fetchByRef(ref)).toMatchObject({ headSha: "new-head", checkState: expected });
      expect(run).toHaveBeenCalledWith("/fixture/glab", ["api", "--hostname", "gitlab.com", "--method", "GET", "--include", "projects/123/repository/commits/synthetic"]);
    }
  });

  it("returns a renamed or transferred project's MR under its current path", async () => {
    // GitLab answers an old project path with a redirect to projects/<id>,
    // which glab follows (gitlab-org/gitlab-ce -> gitlab-org/gitlab-foss).
    const moved = { ...mr, web_url: "https://gitlab.com/platform/project-renamed/-/merge_requests/17" };
    const { fetcher, run } = fixture(() => moved);
    expect(await fetcher.fetchByRef(ref)).toMatchObject({
      provider: "gitlab.com",
      org: "platform",
      repo: "project-renamed",
      number: 17,
      url: moved.web_url,
    });
    expect(run).toHaveBeenCalledWith("/fixture/glab", [
      "api", "--hostname", "gitlab.com", "--method", "GET", "--include",
      "projects/team%2Fsub%2Fgroup%2Fproject/merge_requests/17",
    ]);

    const other = fixture(() => ({ ...moved, iid: 18, web_url: "https://gitlab.com/platform/project-renamed/-/merge_requests/18" }));
    await expect(other.fetcher.fetchByRef(ref)).rejects.toThrow("different merge request identity");
    const otherHost = fixture(() => ({ ...moved, web_url: "https://gitlab.example.com/platform/project-renamed/-/merge_requests/17" }));
    await expect(otherHost.fetcher.fetchByRef(ref)).rejects.toThrow("different merge request identity");
  });

  it("does not apply a synthetic pipeline for an older source head", async () => {
    const { fetcher } = fixture((endpoint) => endpoint.includes("/repository/commits/")
      ? { id: "synthetic", parent_ids: ["target", "old-head"] }
      : { ...mr, head_pipeline: { status: "success", sha: "synthetic", ref: "refs/merge-requests/17/train" } });
    expect(await fetcher.fetchByRef(ref)).toMatchObject({ headSha: "new-head", checkState: "unknown" });
  });

  it("charges every REST request, including synthetic commit verification", async () => {
    let remaining = 1;
    const tryTakeRequestToken = vi.fn(() => remaining-- > 0);
    const run = vi.fn(async () => JSON.stringify({ ...mr, head_pipeline: {
      status: "success", sha: "synthetic", ref: "refs/merge-requests/17/merge",
    } }));
    const fetcher = new GitLabPrFetcher({ discover: async () => discovery, run, tryTakeRequestToken });
    await expect(fetcher.fetchByRef(ref)).rejects.toThrow("budget");
    expect(run).toHaveBeenCalledTimes(1);
    expect(tryTakeRequestToken).toHaveBeenCalledTimes(2);
  });

  it("uses the scheduler's admission for exactly the initial MR request", async () => {
    const tryTakeRequestToken = vi.fn(() => true);
    const run = vi.fn(async (_command: string, args: string[]) => JSON.stringify(args.at(-1)?.includes("/repository/commits/")
      ? { id: "synthetic", parent_ids: ["target", "new-head"] }
      : { ...mr, head_pipeline: { status: "success", sha: "synthetic", ref: "refs/merge-requests/17/merge" } }));
    const fetcher = new GitLabPrFetcher({ discover: async () => discovery, run, tryTakeRequestToken });
    const takeFirstRequestToken = vi.fn(() => true);
    expect(await fetcher.pollProject([ref], { takeFirstRequestToken, defer: vi.fn() })).toMatchObject([{ checkState: "passing" }]);
    // The commit verification, the merge trains setting, and the head's diff
    // stats each take a token.
    expect(takeFirstRequestToken).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(4);
    expect(tryTakeRequestToken).toHaveBeenCalledTimes(3);
  });

  it("asks the poll page for diff stats", () => {
    // Complexity is not checked here. Measured on gitlab.com with
    // queryComplexity: 67 of 250 points for eight MRs, 66 with labels.
    const query = pollQuery("team/project", [1, 2].map((number) => ({ ...ref, number })), 2, null);
    expect(query).toContain("commitCount");
    expect(query).toContain("diffStatsSummary { additions deletions fileCount }");
  });

  it("keeps an MR's status when its diff stats read is refused or out of budget", async () => {
    const run = vi.fn(async (_command: string, args: string[]) => {
      if (args.at(-1) !== "graphql") return JSON.stringify(mr);
      throw Object.assign(new Error("exit 1"), { stdout: "HTTP/2 403\r\n\r\n{}" });
    });
    const statsReads = () => run.mock.calls.filter(([, args]) => args.at(-1) === "graphql").length;
    // Enough for the MR and merge trains setting reads, not the stats read.
    let tokens = 2;
    const fetcher = new GitLabPrFetcher({ discover: async () => discovery, run, tryTakeRequestToken: () => tokens-- > 0 });
    expect(await fetcher.fetchByRef(ref)).toMatchObject({ headSha: "new-head", checkState: "passing" });
    expect(statsReads()).toBe(0);
    // Out of budget is not an answer: the next observation asks again. A
    // refusal keeps the status, does not report the host as failing, and is
    // not asked again on every poll of that head.
    tokens = Infinity;
    expect(await fetcher.fetchByRef(ref)).not.toHaveProperty("additions");
    expect(fetcher.getLastError("gitlab.com")).toBeUndefined();
    expect(await fetcher.fetchByRef(ref)).not.toHaveProperty("additions");
    expect(statsReads()).toBe(1);
  });

  it("asks again soon for a diff GitLab is still preparing, and stops on a schema refusal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let answer: unknown = { data: { project: { mergeRequest: { diffHeadSha: "new-head", commitCount: 1, diffStatsSummary: null } } } };
      const run = vi.fn(async (_command: string, args: string[]) => JSON.stringify(args.at(-1) === "graphql" ? answer : mr));
      const statsReads = () => run.mock.calls.filter(([, args]) => args.at(-1) === "graphql").length;
      const fetcher = new GitLabPrFetcher({ discover: async () => discovery, run });
      // Just after a push: no stats yet, and not ten minutes without them.
      expect(await fetcher.fetchByRef(ref)).not.toHaveProperty("additions");
      answer = diffStats;
      expect(await fetcher.fetchByRef(ref)).not.toHaveProperty("additions");
      expect(statsReads()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await fetcher.fetchByRef(ref)).toMatchObject({ additions: 348, deletions: 44, changedFiles: 2, commitCount: 2 });
      expect(statsReads()).toBe(2);

      // A host whose schema refuses the fields is not asked again per head.
      const refusal = { errors: [{ message: "Field 'diffStatsSummary' doesn't exist", extensions: { code: "undefinedField" } }] };
      let head = "new-head";
      const old = vi.fn(async (_command: string, args: string[]) => JSON.stringify(args.at(-1) === "graphql" ? refusal
        : { ...mr, sha: head, head_pipeline: { status: "success", sha: head } }));
      const oldFetcher = new GitLabPrFetcher({ discover: async () => discovery, run: old });
      expect(await oldFetcher.fetchByRef(ref)).toMatchObject({ headSha: "new-head", checkState: "passing" });
      head = "pushed-head";
      expect(await oldFetcher.fetchByRef(ref)).toMatchObject({ headSha: "pushed-head", checkState: "passing" });
      expect(old.mock.calls.filter(([, args]) => args.at(-1) === "graphql")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs three subprocesses at a time and sheds only spillover beyond the waiting limit", async () => {
    const releases: Array<() => void> = [];
    let draining = false;
    const run = vi.fn((_command: string, args: string[]) => new Promise<string>((resolve) => {
      // The merge trains setting answers at once; only MR reads are held.
      if (!args.at(-1)?.includes("/merge_requests/")) return resolve(JSON.stringify({}));
      const number = Number(args.at(-1)?.split("/").pop());
      const release = () => resolve(JSON.stringify({ ...mr, iid: number, web_url: mr.web_url.replace(/17$/, String(number)) }));
      if (draining) release();
      else releases.push(release);
    }));
    const tryTakeRequestToken = vi.fn(() => true);
    const fetcher = new GitLabPrFetcher({ discover: async () => discovery, run, tryTakeRequestToken });
    const pending = Promise.allSettled(Array.from({ length: 40 }, (_, index) => fetcher.fetchByRef({ ...ref, number: index + 1 })));
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    draining = true;
    releases.forEach((release) => release());
    const results = await pending;
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(35);
    expect(results.filter((result) => result.status === "rejected")).toEqual(
      Array.from({ length: 5 }, () => ({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("request queue is full") }) })),
    );
    // Three active MR reads, 32 waiting, one shared merge trains setting read,
    // and one diff stats read for each of the 35 observed heads.
    expect(tryTakeRequestToken).toHaveBeenCalledTimes(71);
  });
});

it.each(["read", "write"] as const)("rechecks GitLab enablement before dispatching a queued %s", async (kind) => {
  let enabled = true;
  const hold = Promise.withResolvers<string>();
  const saturated = Promise.withResolvers<void>();
  let sent = 0;
  const takeToken = vi.fn(() => true);
  const fetcher = new GitLabPrFetcher({
    discover: async () => discovery, isEnabled: () => enabled, tryTakeRequestToken: takeToken,
    run: async () => {
      if (++sent === 3) saturated.resolve();
      return await hold.promise;
    },
  });
  const request = (endpoint: string) => kind === "read"
    ? fetcher.readApi(ref.host, endpoint)
    : fetcher.writeApi(ref.host, endpoint, "POST", {});
  const active = ["one", "two", "three"].map(request);
  await saturated.promise;
  const queued = request("queued");
  void queued.catch(() => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  enabled = false;
  hold.resolve("{}");
  await Promise.all(active);
  await expect(queued).rejects.toMatchObject({ code: "provider_disabled" });
  expect(sent).toBe(3);
  expect(takeToken).toHaveBeenCalledTimes(3);
});

it("applies a GitLab write's Retry-After to queued writes and later reads", async () => {
  let now = Date.parse("2026-11-27T13:00:00Z");
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const limited = Promise.withResolvers<string>();
  const held = Promise.withResolvers<string>();
  const saturated = Promise.withResolvers<void>();
  let sent = 0;
  const takeToken = vi.fn(() => true);
  const fetcher = new GitLabPrFetcher({
    discover: async () => discovery, tryTakeRequestToken: takeToken,
    run: async (_command, args) => {
      if (++sent === 3) saturated.resolve();
      if (args.at(-1) === "limited") return await limited.promise;
      return await held.promise;
    },
  });
  const write = (endpoint: string) => fetcher.writeApi(ref.host, endpoint, "POST", {});
  try {
    const active = Promise.allSettled([write("limited"), write("held"), write("held")]);
    await saturated.promise;
    const queued = write("queued");
    const queuedCheck = expect(queued).rejects.toMatchObject({ status: 429, retryAt: now + 120_000 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    limited.resolve("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 120\r\n\r\n{}");
    held.resolve("{}");
    await active;
    await queuedCheck;
    await expect(fetcher.readApi(ref.host, "read")).rejects.toMatchObject({ status: 429, retryAt: now + 120_000 });
    expect(takeToken).toHaveBeenCalledTimes(3);
    now += 120_000;
    await expect(write("recovered")).resolves.toEqual({});
    expect(takeToken).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
  }
});

describe("GitLab merge permissions, cached project methods, and MR merging", () => {
  it("reads viewerCanMerge from REST and GraphQL, and caches squash_option per project with zero extra requests", async () => {
    const projectPath = `${ref.owner}/${ref.repo}`;
    const projectEndpoint = `projects/${encodeURIComponent(projectPath)}`;
    const calls: string[] = [];
    const fetcher = new GitLabPrFetcher({
      discover: async () => discovery,
      run: async (_command, args) => {
        const endpoint = args.at(-1)!;
        calls.push(endpoint);
        if (endpoint === projectEndpoint) {
          return JSON.stringify({ merge_trains_enabled: false, squash_option: "always" });
        }
        if (endpoint === "graphql") {
          const query = args.find((arg) => arg.startsWith("query="))!;
          expect(query).toContain("userPermissions { canMerge }");
          return JSON.stringify({
            data: {
              project: {
                mergeRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      iid: "17", webUrl: mr.web_url, state: "opened", title: "MR 17",
                      draft: false, sourceBranch: "feat-17", targetBranch: "main",
                      diffHeadSha: "head-17", detailedMergeStatus: "mergeable", conflicts: false,
                      createdAt: "2026-11-27T12:00:00Z", mergedAt: null, closedAt: null,
                      userPermissions: { canMerge: false },
                      headPipeline: { status: "success", sha: "head-17", ref: "feat-17", path: null, project: { id: "gid://gitlab/Project/1" } },
                    },
                    {
                      iid: "18", webUrl: mr.web_url.replace("/17", "/18"), state: "opened", title: "MR 18",
                      draft: false, sourceBranch: "feat-18", targetBranch: "main",
                      diffHeadSha: "head-18", detailedMergeStatus: "mergeable", conflicts: false,
                      createdAt: "2026-11-27T12:00:00Z", mergedAt: null, closedAt: null,
                      userPermissions: { canMerge: true },
                      headPipeline: { status: "success", sha: "head-18", ref: "feat-18", path: null, project: { id: "gid://gitlab/Project/1" } },
                    },
                  ],
                },
              },
            },
          });
        }
        if (endpoint === `${projectEndpoint}/merge_requests/17`) {
          return JSON.stringify({ ...mr, user: { can_merge: false } });
        }
        throw new Error(`Unexpected GitLab request: ${endpoint}`);
      },
    });

    const polled = await fetcher.pollProject(
      [ref, { ...ref, number: 18 }],
      { takeFirstRequestToken: () => true, defer: vi.fn() },
    );
    expect(polled.map((pr) => ({ number: pr.number, viewerCanMerge: pr.viewerCanMerge, allowedMergeMethods: pr.allowedMergeMethods }))).toEqual([
      { number: 17, viewerCanMerge: false, allowedMergeMethods: ["squash"] },
      { number: 18, viewerCanMerge: true, allowedMergeMethods: ["squash"] },
    ]);

    const fetched = await fetcher.fetchByRef(ref);
    expect(fetched.viewerCanMerge).toBe(false);
    expect(fetched.allowedMergeMethods).toEqual(["squash"]);
    // The project metadata endpoint ran once across both polled MRs and the REST fetch.
    expect(calls.filter((endpoint) => endpoint === projectEndpoint)).toHaveLength(1);
    expect(parseGitLabMr(mr)).not.toHaveProperty("viewerCanMerge");
  });

  it("merges a GitLab MR directly, refuses rebase and non-writable MRs, and enqueues onto merge trains", async () => {
    const projectPath = `${ref.owner}/${ref.repo}`;
    const projectEndpoint = `projects/${encodeURIComponent(projectPath)}`;
    let mergeTrains = false;
    let canMerge = true;
    let pipelineStatus = "success";
    let trainCar: unknown = null;
    const writes: Array<{ method: string; endpoint: string }> = [];
    const fetcher = new GitLabPrFetcher({
      discover: async () => discovery,
      run: async (_command, args) => {
        const endpoint = args.at(-1)!;
        const method = args[args.indexOf("--method") + 1]!;
        if (method === "PUT" || method === "POST") {
          writes.push({ method, endpoint });
          if (endpoint.endsWith("/merge")) {
            return `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ state: "merged", web_url: mr.web_url })}`;
          }
          return `HTTP/1.1 201 Created\r\n\r\n{}`;
        }
        if (endpoint === projectEndpoint) {
          return JSON.stringify({ merge_trains_enabled: mergeTrains });
        }
        if (endpoint === `${projectEndpoint}/merge_requests/17`) {
          return JSON.stringify({
            ...mr,
            user: { can_merge: canMerge },
            head_pipeline: { status: pipelineStatus, sha: mr.sha },
          });
        }
        if (endpoint === `${projectEndpoint}/merge_trains/merge_requests/17`) {
          if (!trainCar) return "HTTP/1.1 404 Not Found\r\n\r\n{}";
          return JSON.stringify(trainCar);
        }
        throw new Error(`Unexpected GitLab request: ${method} ${endpoint}`);
      },
    });

    const guarded = {
      pullRequest: mr.web_url, method: "squash" as const, expectedHeadSha: mr.sha,
      beforeConditionalMerge: async (url: string) => {
        expect(url).toBe(mr.web_url);
        throw new Error("Owner interest expired");
      },
    };
    await expect(fetcher.mergeMergeRequest(guarded)).rejects.toThrow("Owner interest expired");
    expect(writes).toEqual([]);
    await expect(fetcher.mergeMergeRequest({ pullRequest: mr.web_url, method: "squash" }))
      .resolves.toEqual({ mergedUrl: mr.web_url, summary: "Squash-merged !17" });
    expect(writes).toEqual([{ method: "PUT", endpoint: `${projectEndpoint}/merge_requests/17/merge` }]);

    await expect(fetcher.mergeMergeRequest({ pullRequest: mr.web_url, method: "rebase" }))
      .rejects.toThrow(/Use merge or squash/);

    canMerge = false;
    await expect(fetcher.mergeMergeRequest({ pullRequest: mr.web_url, method: "squash" }))
      .rejects.toThrow(/do not have permission to merge !17/);

    // Merge train project: enqueues directly when pipeline passed, or arms auto-merge while running.
    canMerge = true;
    mergeTrains = true;
    fetcher.invalidate();
    await expect(fetcher.mergeMergeRequest(guarded)).rejects.toThrow("Owner interest expired");
    expect(writes).toHaveLength(1);
    await expect(fetcher.mergeMergeRequest({ pullRequest: mr.web_url, method: "squash" }))
      .resolves.toEqual({ queued: true, summary: "Added !17 to the merge train" });

    pipelineStatus = "running";
    await expect(fetcher.mergeMergeRequest(guarded)).rejects.toThrow(/pipeline/i);
    expect(writes).toHaveLength(2);
    await expect(fetcher.mergeMergeRequest({ pullRequest: mr.web_url, method: "squash" }))
      .resolves.toEqual({
        queued: true,
        summary: "Auto-merge on for !17: GitLab adds it to the merge train when its pipeline passes",
      });

    trainCar = { status: "merging" };
    await expect(fetcher.mergeMergeRequest({ pullRequest: mr.web_url, method: "squash" }))
      .resolves.toMatchObject({ queued: true, summary: expect.stringContaining("already on the merge train") });
  });

  it("accepts trailing web tab subpaths, follows redirected project paths, and enforces deadline aborts", async () => {
    const oldProject = "old/group/project";
    const newProject = "renamed/group/project";
    const oldPrefix = `projects/${encodeURIComponent(oldProject)}`;
    const newPrefix = `projects/${encodeURIComponent(newProject)}`;
    const newUrl = `https://gitlab.com/${newProject}/-/merge_requests/17`;
    const calls: Array<{ method: string; endpoint: string }> = [];
    const fetcher = new GitLabPrFetcher({
      discover: async () => discovery,
      run: async (_command, args) => {
        const endpoint = args.at(-1)!;
        const method = args[args.indexOf("--method") + 1]!;
        calls.push({ method, endpoint });
        if (endpoint === `${oldPrefix}/merge_requests/17`) {
          return JSON.stringify({ ...mr, web_url: newUrl, target_branch: "main", user: { can_merge: true } });
        }
        if (endpoint === newPrefix) {
          return JSON.stringify({ merge_trains_enabled: false });
        }
        if (endpoint.startsWith(`${newPrefix}/merge_requests?`)) {
          return JSON.stringify([]);
        }
        if (method === "PUT" && endpoint === `${newPrefix}/merge_requests/17/merge`) {
          return `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ state: "merged", web_url: newUrl })}`;
        }
        throw new Error(`Unexpected GitLab request: ${method} ${endpoint}`);
      },
    });

    // Trailing /diffs tab subpath is accepted, and redirected web_url routes writes to the new project.
    await expect(fetcher.mergeMergeRequest({
      pullRequest: `https://gitlab.com/${oldProject}/-/merge_requests/17/diffs`,
      method: "merge",
      checkStackOrder: true,
    })).resolves.toEqual({ mergedUrl: newUrl, summary: "Merged !17" });
    expect(calls.some((call) => call.endpoint === newPrefix)).toBe(true);
    expect(calls.some((call) => call.method === "PUT" && call.endpoint === `${newPrefix}/merge_requests/17/merge`)).toBe(true);
    expect(calls.some((call) => call.method === "PUT" && call.endpoint.startsWith(oldPrefix))).toBe(false);

    // Non-HTTPS and credential-bearing URLs are still rejected.
    await expect(fetcher.mergeMergeRequest({
      pullRequest: `http://gitlab.com/${oldProject}/-/merge_requests/17/diffs`,
      method: "merge",
    })).rejects.toThrow(/Could not identify the GitLab merge request/);
    await expect(fetcher.mergeMergeRequest({
      pullRequest: `https://user:pass@gitlab.com/${oldProject}/-/merge_requests/17/diffs`,
      method: "merge",
    })).rejects.toThrow(/Could not identify the GitLab merge request/);

    // Deadline abort stops a slow project settings read without poisoning the shared cache.
    const slowProject = Promise.withResolvers<string>();
    let projectReads = 0;
    const deadlineFetcher = new GitLabPrFetcher({
      discover: async () => discovery,
      run: async (_command, args) => {
        const endpoint = args.at(-1)!;
        if (endpoint === `${newPrefix}/merge_requests/17`) {
          return JSON.stringify({ ...mr, web_url: newUrl, user: { can_merge: true } });
        }
        if (endpoint === newPrefix) {
          projectReads += 1;
          return await slowProject.promise;
        }
        throw new Error(`Unexpected request: ${endpoint}`);
      },
    });
    await expect(deadlineFetcher.mergeMergeRequest({
      pullRequest: newUrl,
      method: "squash",
      deadlineAt: Date.now() + 25,
    })).rejects.toMatchObject({ code: "timed_out" });
    slowProject.resolve(JSON.stringify({ merge_trains_enabled: true }));
    await expect(deadlineFetcher.mergeTrainsEnabled("gitlab.com", newProject)).resolves.toBe(true);
    expect(projectReads).toBe(1);
  });

  it("enforces expectedHeadSha and forwards squash/merge commit messages through mergeForgePullRequest", async () => {
    const projectPath = "acme/group/widgets";
    const projectEndpoint = `projects/${encodeURIComponent(projectPath)}`;
    const sha = "a".repeat(40);
    const staleSha = "b".repeat(40);
    const mrUrl = `https://gitlab.com/${projectPath}/-/merge_requests/17`;
    const putBodies: Array<Record<string, unknown>> = [];
    const fetcher = new GitLabPrFetcher({
      discover: async () => discovery,
      run: async (_command, args) => {
        const endpoint = args.at(-1)!;
        const method = args[args.indexOf("--method") + 1]!;
        if (endpoint === projectEndpoint) {
          return JSON.stringify({ merge_trains_enabled: false });
        }
        if (endpoint === `${projectEndpoint}/merge_requests/17`) {
          return JSON.stringify({ ...mr, web_url: mrUrl, sha, user: { can_merge: true } });
        }
        if (method === "PUT" && endpoint === `${projectEndpoint}/merge_requests/17/merge`) {
          const inputIdx = args.indexOf("--input");
          const body = inputIdx >= 0 ? JSON.parse(readFileSync(args[inputIdx + 1]!, "utf8")) as Record<string, unknown> : {};
          putBodies.push(body);
          return `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify({ state: "merged", web_url: mrUrl })}`;
        }
        throw new Error(`Unexpected GitLab request: ${method} ${endpoint}`);
      },
    });

    // Stale expectedHeadSha fails with head_changed before issuing any PUT write.
    await expect(fetcher.mergeMergeRequest({
      pullRequest: mrUrl,
      method: "squash",
      expectedHeadSha: staleSha,
      commitTitle: "fix: should not merge",
    })).rejects.toMatchObject({ code: "head_changed" });
    expect(putBodies).toHaveLength(0);

    // Matching expectedHeadSha forwards sha and squash_commit_message via mergeForgePullRequest.
    setSharedGitLabPrFetcher(() => fetcher);
    try {
      await expect(mergeForgePullRequest({
        pullRequest: mrUrl,
        method: "squash",
        expectedHeadSha: sha,
        commitTitle: "feat: squash title",
        commitMessage: "Detailed squash body",
      })).resolves.toEqual({ mergedUrl: mrUrl, summary: "Squash-merged !17" });

      await expect(mergeForgePullRequest({
        pullRequest: mrUrl,
        method: "merge",
        expectedHeadSha: sha,
        commitTitle: "merge: title only",
      })).resolves.toEqual({ mergedUrl: mrUrl, summary: "Merged !17" });
    } finally {
      setSharedGitLabPrFetcher(undefined);
    }

    expect(putBodies).toEqual([
      {
        sha,
        squash: true,
        squash_commit_message: "feat: squash title\n\nDetailed squash body",
      },
      {
        sha,
        squash: false,
        merge_commit_message: "merge: title only",
      },
    ]);
  });
});
