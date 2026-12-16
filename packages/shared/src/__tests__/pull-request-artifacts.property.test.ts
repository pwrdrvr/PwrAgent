import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  githubPullRequestArtifactItemUrl,
  githubPullRequestArtifactsUrl,
  isValidArtifactCommitOid,
  parseGithubPullRequestArtifactTarget,
  sanitizePullRequestArtifactUrl,
  type PullRequestArtifactTarget,
} from "../contracts/pull-request-artifacts";

const SAFE_SEGMENT_ARB = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,20}$/)
  .filter((s) => s !== "." && s !== "..");

const GITHUB_HOST_ARB = fc.constantFrom(
  "github.com",
  "acme.ghe.com",
  "github.corp.example",
  "github.internal.example:8443",
);

describe("pull-request-artifacts contract and URL sanitization", () => {
  it("always produces canonical HTTPS /pull/<n>/artifacts URLs for valid GitHub PRs and rejects non-GitHub/unsafe inputs", () => {
    fc.assert(
      fc.property(
        GITHUB_HOST_ARB,
        SAFE_SEGMENT_ARB,
        SAFE_SEGMENT_ARB,
        fc.integer({ min: 1, max: 999_999 }),
        fc.constantFrom("", "/files", "/commits", "/artifacts", "?w=1#diff-123"),
        (host, org, repo, number, suffix) => {
          const pr: PullRequestArtifactTarget = {
            provider: host,
            org,
            repo,
            number,
            url: `https://${host}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/pull/${number}${suffix}`,
          };
          const parsed = parseGithubPullRequestArtifactTarget(pr);
          expect(parsed).toEqual({
            host,
            org,
            repo,
            number,
            artifactsTabUrl: `https://${host}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/pull/${number}/artifacts`,
          });
          expect(githubPullRequestArtifactsUrl(pr)).toBe(parsed!.artifactsTabUrl);
          expect(githubPullRequestArtifactItemUrl(pr, 42)).toBe(`${parsed!.artifactsTabUrl}/42`);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("rejects GitLab MRs, non-HTTPS schemes, credentials, mismatched PR numbers, and dot-segment paths", () => {
    const badTargets: PullRequestArtifactTarget[] = [
      { provider: "gitlab.com", org: "group", repo: "proj", number: 12, url: "https://gitlab.com/group/proj/-/merge_requests/12" },
      { provider: "github.com", org: "org", repo: "repo", number: 12, url: "http://github.com/org/repo/pull/12" },
      { provider: "github.com", org: "org", repo: "repo", number: 12, url: "javascript:alert(1)//github.com/org/repo/pull/12" },
      { provider: "github.com", org: "org", repo: "repo", number: 12, url: "https://user:pass@github.com/org/repo/pull/12" },
      { provider: "github.com", org: "org", repo: "repo", number: 12, url: "https://github.com/org/repo/pull/99" },
      { provider: "github.com", org: "..", repo: "repo", number: 12, url: "https://github.com/../repo/pull/12" },
      { provider: "github.com", org: "org", repo: "..", number: 12, url: "https://github.com/org/../pull/12" },
      { provider: "github.com", org: "org", repo: "repo", number: 12, url: "https://github.com/org/repo/pull/12\n" },
    ];
    for (const target of badTargets) {
      expect(parseGithubPullRequestArtifactTarget(target)).toBeUndefined();
      expect(githubPullRequestArtifactsUrl(target)).toBeUndefined();
    }
    expect(githubPullRequestArtifactItemUrl(
      { provider: "github.com", org: "org", repo: "repo", number: 12, url: "https://github.com/org/repo/pull/12" },
      0,
    )).toBeUndefined();
  });

  it("never lets untrusted candidate html_url escape the PR's HTTPS host or /artifacts prefix", () => {
    const pr: PullRequestArtifactTarget = {
      provider: "github.com",
      org: "pwrdrvr",
      repo: "PwrAgent",
      number: 5489,
      url: "https://github.com/pwrdrvr/PwrAgent/pull/5489",
    };
    const canonical = "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/7";

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 120 }),
          fc.constantFrom(
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "http://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/7",
            "https://evil.example/pwrdrvr/PwrAgent/pull/5489/artifacts/7",
            "https://user:pass@github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/7",
            "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/../../issues/1",
            "https://github.com/other/PwrAgent/pull/5489/artifacts/7",
            "https://github.com/pwrdrvr/PwrAgent/pull/9999/artifacts/7",
            "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/7?redirect=https://evil.example#frag",
            "https://github.com/PWRDRVR/pwragent/pull/5489/artifacts/7",
          ),
        ),
        (candidate) => {
          const sanitized = sanitizePullRequestArtifactUrl(candidate, pr, 7);
          expect(sanitized).toBeDefined();
          expect(sanitized!.startsWith("https://github.com/")).toBe(true);
          expect(sanitized!.toLowerCase()).toMatch(/^https:\/\/github\.com\/pwrdrvr\/pwragent\/pull\/5489\/artifacts(?:\/[^?#]+)?$/);
          expect(sanitized).not.toContain("@");
          expect(sanitized).not.toContain("?");
          expect(sanitized).not.toContain("#");
          expect(sanitized).not.toContain("..");
        },
      ),
      { numRuns: 60 },
    );

    // Untrusted redirect/host falls back to canonical item URL.
    expect(sanitizePullRequestArtifactUrl("https://evil.example/pwrdrvr/PwrAgent/pull/5489/artifacts/7", pr, 7)).toBe(canonical);
    // Valid GitHub artifact URL with query/hash is normalized cleanly.
    expect(sanitizePullRequestArtifactUrl("https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/7?tab=1#top", pr, 7)).toBe(canonical);
  });

  it("validates commitOid as empty string or 40/64-char hex SHA only", () => {
    expect(isValidArtifactCommitOid("")).toBe(true);
    expect(isValidArtifactCommitOid("a".repeat(40))).toBe(true);
    expect(isValidArtifactCommitOid("ABCDEF0123".repeat(4))).toBe(true);
    expect(isValidArtifactCommitOid("f".repeat(64))).toBe(true);
    expect(isValidArtifactCommitOid("short")).toBe(false);
    expect(isValidArtifactCommitOid("g".repeat(40))).toBe(false);
    expect(isValidArtifactCommitOid(null)).toBe(false);
  });
});
