import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  parsePullRequestArtifactUrl,
  pullRequestArtifactKey,
  pullRequestArtifactPrKey,
} from "../pull-request-artifacts";

const SAFE_SEGMENT = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/)
  .filter((segment) => segment !== "." && segment !== "..");

const GITHUB_HOST = fc.constantFrom(
  "github.com",
  "GITHUB.COM",
  "github.com:443",
  "git.corp.example",
  "tenant.ghe.com",
);

const POSITIVE_INT = fc.integer({ min: 1, max: 99_999 });

const SUB_PATH = fc.oneof(
  fc.constant({ path: "", expected: "neither" as const }),
  fc.constant({ path: "/files", expected: "neither" as const }),
  fc.constant({ path: "/commits", expected: "neither" as const }),
  fc.constant({ path: "/checks", expected: "neither" as const }),
  fc.constant({ path: "/artifacts", expected: "tab" as const }),
  fc.constant({ path: "/artifacts/", expected: "tab" as const }),
  fc.constant({ path: "/artifacts/0", expected: "neither" as const }),
  fc.constant({ path: "/artifacts/01", expected: "neither" as const }),
  fc.constant({ path: "/artifacts/abc", expected: "neither" as const }),
  fc.constant({ path: "/artifacts/1/extra", expected: "neither" as const }),
  fc.constant({ path: "/artifacts//1", expected: "neither" as const }),
  POSITIVE_INT.map((k) => ({ path: `/artifacts/${k}`, expected: "item" as const, k })),
  POSITIVE_INT.map((k) => ({ path: `/artifacts/${k}/`, expected: "item" as const, k })),
);

const SUFFIX = fc.constantFrom("", "?tab=preview", "#section-1", "?v=2#top");

describe("parsePullRequestArtifactUrl (property + evidence examples)", () => {
  it("matches an independent oracle across GitHub hosts, casing, sub-paths, queries, and fragments", () => {
    fc.assert(
      fc.property(
        GITHUB_HOST,
        SAFE_SEGMENT,
        SAFE_SEGMENT,
        POSITIVE_INT,
        SUB_PATH,
        SUFFIX,
        (host, org, repo, prNumber, subPath, suffix) => {
          const href = `https://${host}/${org}/${repo}/pull/${prNumber}${subPath.path}${suffix}`;
          const parsed = parsePullRequestArtifactUrl(href);

          if (subPath.expected === "neither") {
            expect(parsed).toBeUndefined();
            return;
          }

          expect(parsed).toBeDefined();
          const canonicalHost = host.toLowerCase().replace(/:443$/, "");
          const expectedTabUrl = `https://${canonicalHost}/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/pull/${prNumber}/artifacts`;

          expect(parsed!.kind).toBe(subPath.expected);
          expect(parsed!.pr.provider).toBe(canonicalHost);
          expect(parsed!.pr.org).toBe(org);
          expect(parsed!.pr.repo).toBe(repo);
          expect(parsed!.pr.number).toBe(prNumber);
          expect(parsed!.artifactsTabUrl).toBe(expectedTabUrl);

          if (subPath.expected === "item") {
            expect(parsed!.kind).toBe("item");
            if (parsed!.kind === "item") {
              expect(parsed!.artifactNumber).toBe(subPath.k);
              expect(parsed!.url).toBe(`${expectedTabUrl}/${subPath.k}`);
              expect(pullRequestArtifactKey(parsed!)).toBe(
                `${canonicalHost}/${org.toLowerCase()}/${repo.toLowerCase()}#${prNumber}/${subPath.k}`,
              );
            }
          } else {
            expect(parsed!.url).toBe(expectedTabUrl);
            expect(pullRequestArtifactKey(parsed!)).toBe(
              `${canonicalHost}/${org.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`,
            );
          }
        },
      ),
    );
  });

  it("rejects non-HTTPS, credentials, GitLab hosts, and GitLab MR paths", () => {
    fc.assert(
      fc.property(
        SAFE_SEGMENT,
        SAFE_SEGMENT,
        POSITIVE_INT,
        POSITIVE_INT,
        (org, repo, prNumber, k) => {
          expect(parsePullRequestArtifactUrl(`http://github.com/${org}/${repo}/pull/${prNumber}/artifacts/${k}`)).toBeUndefined();
          expect(parsePullRequestArtifactUrl(`https://user:pass@github.com/${org}/${repo}/pull/${prNumber}/artifacts/${k}`)).toBeUndefined();
          expect(parsePullRequestArtifactUrl(`https://gitlab.com/${org}/${repo}/-/merge_requests/${prNumber}/artifacts/${k}`)).toBeUndefined();
          expect(parsePullRequestArtifactUrl(`https://gitlab.com/${org}/${repo}/pull/${prNumber}/artifacts/${k}`)).toBeUndefined();
        },
      ),
    );
  });

  it("normalizes mixed-case evidence thread URLs (pwrdrvr/pwragent vs pwrdrvr/PwrAgent) to one PR key", () => {
    const item1Lower = parsePullRequestArtifactUrl(
      "https://github.com/pwrdrvr/pwragent/pull/5517/artifacts/1",
    );
    const item1Mixed = parsePullRequestArtifactUrl(
      "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1?from=comment#top",
    );
    const item2 = parsePullRequestArtifactUrl(
      "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/2",
    );
    const tab = parsePullRequestArtifactUrl(
      "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/",
    );

    expect(item1Lower).toBeDefined();
    expect(item1Mixed).toBeDefined();
    expect(item2).toBeDefined();
    expect(tab).toBeDefined();

    expect(pullRequestArtifactPrKey(item1Lower!.pr)).toBe("github.com/pwrdrvr/pwragent#5517");
    expect(pullRequestArtifactPrKey(item1Mixed!.pr)).toBe("github.com/pwrdrvr/pwragent#5517");
    expect(pullRequestArtifactPrKey(item2!.pr)).toBe("github.com/pwrdrvr/pwragent#5517");
    expect(pullRequestArtifactPrKey(tab!.pr)).toBe("github.com/pwrdrvr/pwragent#5517");

    expect(pullRequestArtifactKey(item1Lower!)).toBe("github.com/pwrdrvr/pwragent#5517/1");
    expect(pullRequestArtifactKey(item1Mixed!)).toBe("github.com/pwrdrvr/pwragent#5517/1");
    expect(pullRequestArtifactKey(item2!)).toBe("github.com/pwrdrvr/pwragent#5517/2");
    expect(pullRequestArtifactKey(tab!)).toBe("github.com/pwrdrvr/pwragent#5517");

    // Canonical URL strips query, fragment, and trailing slash.
    expect(item1Mixed!.url).toBe("https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1");
    expect(tab!.url).toBe("https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts");
  });
});
