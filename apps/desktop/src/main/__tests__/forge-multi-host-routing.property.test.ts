import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { ForgeHostRegistry, setForgeHostRegistryForTesting } from "../pr-status/forge-host-registry";
import { parseForgePrRefFromUrl } from "../pr-status/forge-pr-ref";
import { GithubGraphqlPrClient } from "../pr-status/github-graphql-client";
import { buildPrPollBatches, PrPollingScheduler, type PrPollTarget } from "../pr-status/pr-polling-scheduler";
import { ForgeHostTokenBuckets } from "../pr-status/pr-status-token-bucket";
import { parseTranscriptPullRequest } from "../pr-status/transcript-pr-subscriptions";

const GITHUB_HOSTS = [
  "github.com",
  "github.shuttercorp.net",
  "acme.ghe.com",
] as const;

const OWNER_ARB = fc.constantFrom("web", "pwrdrvr", "platform-core");
const REPO_ARB = fc.constantFrom("next-web", "PwrAgent", "service-api");
const PR_NUMBER_ARB = fc.integer({ min: 1, max: 99_999 });

function makePrSummary(host: string, owner: string, repo: string, number: number): PrSummary {
  return {
    provider: host,
    org: owner,
    repo,
    number,
    url: `https://${host}/${owner}/${repo}/pull/${number}`,
    state: "passing",
    lifecycleState: "open",
  };
}

describe("multi-host forge routing and rate-limit isolation (MBT)", () => {
  let registry: ForgeHostRegistry;
  let ghSelection: { mode: "all" | "selected"; allowedHosts: string[] };

  beforeEach(() => {
    ghSelection = { mode: "all", allowedHosts: [] };
    registry = new ForgeHostRegistry({
      readSelection: (kind) => (kind === "github" ? ghSelection : { mode: "all", allowedHosts: [] }),
      readExtraKnownHosts: () => [],
    });
    registry.setDiscoveredHosts("github", [
      { kind: "github", host: "github.com", accounts: ["huntharo"], activeLogin: "huntharo" },
      { kind: "github", host: "github.shuttercorp.net", accounts: ["hhunt"], activeLogin: "hhunt" },
      { kind: "github", host: "acme.ghe.com", accounts: ["harold"], activeLogin: "harold" },
    ]);
    registry.setDiscoveredHosts("gitlab", [
      { kind: "gitlab", host: "gitlab.com", accounts: ["huntharo"], activeLogin: "huntharo" },
      { kind: "gitlab", host: "code.corp.net", accounts: ["hhunt"], activeLogin: "hhunt" },
    ]);
    setForgeHostRegistryForTesting(registry);
  });

  afterEach(() => {
    setForgeHostRegistryForTesting(undefined);
  });

  it("preserves the actual host when parsing GitHub Enterprise and *.ghe.com PR URLs", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...GITHUB_HOSTS),
        OWNER_ARB,
        REPO_ARB,
        PR_NUMBER_ARB,
        (host, owner, repo, number) => {
          const url = `https://${host}/${owner}/${repo}/pull/${number}`;
          const ref = parseForgePrRefFromUrl(url);
          expect(ref).toEqual({ kind: "github", host, owner, repo, number });
        },
      ),
      { numRuns: 30 },
    );
  });

  it("routes mixed-host GraphQL batches strictly to each host and isolates per-host tokens and backoff", async () => {
    let currentTime = 1_000_000;
    const calls: Array<{ host: string; repos: string[] }> = [];
    const tokenHosts: string[] = [];
    const client = new GithubGraphqlPrClient({
      now: () => currentTime,
      sleep: async () => {},
      getToken: async (host) => {
        tokenHosts.push(host ?? "github.com");
        return `tok-${host ?? "github.com"}`;
      },
      request: async (_query, variables, host) => {
        const targetHost = host ?? "github.com";
        const repos: string[] = [];
        for (let i = 0; variables[`n${i}`] !== undefined; i++) {
          repos.push(`${String(variables[`o${i}`])}/${String(variables[`n${i}`])}`);
        }
        calls.push({ host: targetHost, repos });
        if (targetHost === "github.shuttercorp.net") {
          throw Object.assign(new Error("connect ETIMEDOUT"), { status: 503 });
        }
        const response: Record<string, unknown> = {};
        for (let i = 0; variables[`p${i}`] !== undefined; i++) {
          const owner = String(variables[`o${i}`]);
          const repo = String(variables[`n${i}`]);
          const number = Number(variables[`p${i}`]);
          response[`r${i}`] = {
            pullRequest: {
              number,
              title: `PR #${number}`,
              url: `https://${targetHost}/${owner}/${repo}/pull/${number}`,
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              baseRefName: "main",
              headRefName: `feat/${number}`,
              headRefOid: "abc1234",
              createdAt: "2026-01-01T00:00:00Z",
              commits: { totalCount: 1, nodes: [] },
            },
          };
        }
        return response;
      },
    });

    // Mixed-host call: private GHE host fails (VPN off), while github.com and acme.ghe.com succeed!
    const results = await client.fetchPullRequests([
      { host: "github.shuttercorp.net", owner: "web", repo: "next-web", number: 33241 },
      { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent", number: 42 },
      { host: "acme.ghe.com", owner: "platform-core", repo: "service-api", number: 7 },
    ]);

    expect(results.map((pr) => `${pr.provider}#${pr.number}`)).toEqual([
      "github.com#42",
      "acme.ghe.com#7",
    ]);
    // Never sent web/next-web to github.com or acme.ghe.com!
    expect(calls.filter((c) => c.host === "github.com").every((c) => c.repos.every((r) => r === "pwrdrvr/PwrAgent"))).toBe(true);
    expect(calls.filter((c) => c.host === "acme.ghe.com").every((c) => c.repos.every((r) => r === "platform-core/service-api"))).toBe(true);
    expect(new Set(tokenHosts)).toEqual(new Set(["github.shuttercorp.net", "github.com", "acme.ghe.com"]));

    // Immediately after GHE enters slow mode, github.com and acme.ghe.com still answer without backoff.
    currentTime += 1_000;
    const afterOutage = await client.fetchPullRequests([
      { host: "github.shuttercorp.net", owner: "web", repo: "next-web", number: 33241 },
      { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent", number: 42 },
    ]);
    expect(afterOutage.map((pr) => `${pr.provider}#${pr.number}`)).toEqual(["github.com#42"]);
  });

  it("never lets an exhausted host token bucket starve another host in the same poll tick", async () => {
    const polledUrls: string[] = [];
    const buckets = new ForgeHostTokenBuckets();
    // Exhaust github.com's bucket completely while leaving github.shuttercorp.net full.
    while (buckets.tryTake("github:github.com", 500_000)) {
      // drain
    }
    expect(buckets.tryTake("github:github.com", 500_000)).toBe(false);

    const targets: PrPollTarget[] = [
      {
        prKey: "github.com/pwrdrvr/PwrAgent#1",
        pr: makePrSummary("github.com", "pwrdrvr", "PwrAgent", 1),
        threadKeys: ["codex:t1"],
      },
      {
        prKey: "github.shuttercorp.net/web/next-web#33241",
        pr: makePrSummary("github.shuttercorp.net", "web", "next-web", 33241),
        threadKeys: ["codex:t2"],
      },
    ];

    const batches = buildPrPollBatches(targets);
    expect(batches).toHaveLength(2);

    const scheduler = new PrPollingScheduler({
      listTargets: () => targets,
      getFocusedThreadKeys: () => new Set(["codex:t1", "codex:t2"]),
      isWindowVisible: () => true,
      tryTakeToken: (batch = []) => {
        const ref = batch[0] ? parseForgePrRefFromUrl(batch[0].pr.url) : undefined;
        return ref ? buckets.tryTake(`${ref.kind}:${ref.host}`, 500_000) : false;
      },
      fetchPullRequests: async (refs) => {
        for (const ref of refs) {
          polledUrls.push(`https://${ref.host}/${ref.owner}/${ref.repo}/pull/${ref.number}`);
        }
        return refs.map((ref) => makePrSummary(ref.host, ref.owner, ref.repo, ref.number));
      },
      applyResults: async () => [],
      now: () => 500_000,
    });

    await scheduler.tick();
    expect(polledUrls).toEqual(["https://github.shuttercorp.net/web/next-web/pull/33241"]);
  });

  it("admits transcript PR references for enabled GHE and GitLab hosts while rejecting unknown or disabled hosts", () => {
    const ghe = parseTranscriptPullRequest("https://github.shuttercorp.net/web/next-web/pull/33241");
    expect(ghe?.provider).toBe("github.shuttercorp.net");
    expect(ghe?.number).toBe(33241);

    const gheCloud = parseTranscriptPullRequest("https://acme.ghe.com/platform-core/service-api/pull/7");
    expect(gheCloud?.provider).toBe("acme.ghe.com");

    const customGitlab = parseTranscriptPullRequest("https://code.corp.net/team/app/-/merge_requests/12");
    expect(customGitlab?.provider).toBe("code.corp.net");

    const untrusted = parseTranscriptPullRequest("https://evil.example.com/web/next-web/pull/33241");
    expect(untrusted).toBeUndefined();

    // Turning off github.shuttercorp.net immediately blocks transcript admission for it.
    ghSelection = { mode: "selected", allowedHosts: ["github.com"] };
    expect(parseTranscriptPullRequest("https://github.shuttercorp.net/web/next-web/pull/33241")).toBeUndefined();
    expect(parseTranscriptPullRequest("https://acme.ghe.com/platform-core/service-api/pull/7")).toBeUndefined();
    expect(parseTranscriptPullRequest("https://github.com/pwrdrvr/PwrAgent/pull/42")?.provider).toBe("github.com");
  });
});
