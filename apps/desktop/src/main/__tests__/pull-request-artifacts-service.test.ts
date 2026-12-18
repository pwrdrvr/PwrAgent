import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_REVIEW_ARTIFACT_NAME, MAX_REVIEW_ARTIFACT_BODY_BYTES } from "@pwragent/shared/contracts/pull-request-artifacts";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { GithubPrToolClient } from "../pr-status/github-pr-tool-client";
import { PullRequestArtifactsService } from "../pr-status/pull-request-artifacts-service";

const tempDirs: string[] = [];
function makeTempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pwragent-pr-artifacts-svc-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const GITHUB_PR = {
  provider: "github.com",
  org: "pwrdrvr",
  repo: "PwrAgent",
  number: 5489,
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5489",
};

const GITLAB_MR = {
  provider: "gitlab.com",
  org: "pwrdrvr",
  repo: "PwrAgent",
  number: 17,
  url: "https://gitlab.com/pwrdrvr/PwrAgent/-/merge_requests/17",
};

describe("PullRequestArtifactsService", () => {
  it("refuses GitLab MRs, disabled GitHub, and unconfigured GHE hosts without calling the forge client", async () => {
    const execute = vi.fn();
    const disabled = new PullRequestArtifactsService({
      isGithubEnabled: () => false,
      isHostAllowed: () => true,
      getGithubPrToolClient: () => ({ execute }),
    });
    expect(await disabled.listPullRequestArtifacts({ pr: GITHUB_PR })).toMatchObject({
      ok: false,
      code: "provider_disabled",
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
    });

    const restricted = new PullRequestArtifactsService({
      isGithubEnabled: () => true,
      isHostAllowed: (host) => host === "github.com",
      getGithubPrToolClient: () => ({ execute }),
    });
    expect(await restricted.listPullRequestArtifacts({ pr: GITLAB_MR })).toMatchObject({
      ok: false,
      code: "unsupported_provider",
    });
    expect(await restricted.listPullRequestArtifacts({
      pr: {
        provider: "evil.example",
        org: "o",
        repo: "r",
        number: 9,
        url: "https://evil.example/o/r/pull/9",
      },
    })).toMatchObject({
      ok: false,
      code: "forbidden",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("lists metadata via ForgeCiClient ETag 304 cache, strips raw HTML bodies, and sanitizes untrusted URLs", async () => {
    let fullTransfers = 0;
    const etag = 'W/"artifacts-v1"';
    const ci = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe("/repos/pwrdrvr/PwrAgent/pulls/5489/artifacts");
        expect(url.searchParams.get("commit_oid")).toBe("all");
        if (new Headers(init?.headers).get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { etag } });
        }
        fullTransfers += 1;
        return new Response(JSON.stringify([
          {
            number: 1,
            name: "Visual Diff",
            type: "embedded_html",
            commit_oid: "a".repeat(40),
            body: "<html><script>alert('xss')</script></html>",
            creator: { login: "octocat" },
            created_at: "2026-12-15T20:00:00Z",
            updated_at: "2026-12-15T20:05:00Z",
            html_url: "https://evil.example/phish",
          },
          {
            number: 2,
            name: "PwrAgent Code Review",
            type: "generic",
            commit_oid: null,
            body: "# Review",
            creator: { login: "huntharo" },
            html_url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/2",
          },
        ]), { status: 200, headers: { "content-type": "application/json", etag } });
      },
    });
    const client = new GithubPrToolClient({ ci });
    const service = new PullRequestArtifactsService({
      isGithubEnabled: () => true,
      isHostAllowed: () => true,
      getGithubPrToolClient: () => client,
    });

    const first = await service.listPullRequestArtifacts({ pr: GITHUB_PR });
    const second = await service.listPullRequestArtifacts({ pr: GITHUB_PR });

    expect(fullTransfers).toBe(1);
    expect(first).toEqual(second);
    expect(first).toEqual({
      ok: true,
      hasMore: false,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
      artifacts: [
        {
          number: 1,
          name: "Visual Diff",
          type: "embedded_html",
          commitOid: "a".repeat(40),
          creator: "octocat",
          createdAt: "2026-12-15T20:00:00Z",
          updatedAt: "2026-12-15T20:05:00Z",
          // Untrusted html_url is replaced by canonical GitHub HTTPS URL.
          url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/1",
        },
        {
          number: 2,
          name: "PwrAgent Code Review",
          type: "generic",
          commitOid: null,
          creator: "huntharo",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/2",
        },
      ],
    });
    // Raw HTML body must never appear on returned items.
    for (const item of first.ok ? first.artifacts : []) {
      expect("body" in item).toBe(false);
    }
  });

  it("reports hasMore=true when GithubPrToolClient returns a full page of 100 artifacts (nextPage)", async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      name: `Artifact ${index + 1}`,
      type: "generic",
      commit_oid: null,
      creator: { login: "octocat" },
      html_url: `https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/${index + 1}`,
    }));
    const ci = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      fetch: async () =>
        new Response(JSON.stringify(fullPage), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const client = new GithubPrToolClient({ ci });
    const service = new PullRequestArtifactsService({
      isGithubEnabled: () => true,
      isHostAllowed: () => true,
      getGithubPrToolClient: () => client,
    });

    const result = await service.listPullRequestArtifacts({ pr: GITHUB_PR });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.artifacts).toHaveLength(100);
      expect(result.hasMore).toBe(true);
    }
  });

  it("publishes review summaries via staged bodyFile and cleans up temp files on both success and failure", async () => {
    const tempRoot = makeTempRoot();
    let seenPutBody: { type?: string; body?: string; commit_oid?: string } | undefined;
    let shouldFail = false;

    const ci = new ForgeCiClient({
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (shouldFail) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        expect(init?.method).toBe("PUT");
        expect(url.pathname).toBe(`/repos/pwrdrvr/PwrAgent/pulls/5489/artifacts/${encodeURIComponent(DEFAULT_REVIEW_ARTIFACT_NAME)}`);
        seenPutBody = JSON.parse(String(init?.body)) as { type?: string; body?: string; commit_oid?: string };
        return new Response(JSON.stringify({
          number: 11,
          name: DEFAULT_REVIEW_ARTIFACT_NAME,
          type: "generic",
          commit_oid: seenPutBody.commit_oid ?? null,
          creator: { login: "huntharo" },
          created_at: "2026-12-15T21:00:00Z",
          updated_at: "2026-12-15T21:00:00Z",
          html_url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/11",
        }), { status: 201, headers: { "content-type": "application/json" } });
      },
    });

    const client = new GithubPrToolClient({ ci, tempRoots: [tempRoot] });
    const service = new PullRequestArtifactsService({
      isGithubEnabled: () => true,
      isHostAllowed: () => true,
      getGithubPrToolClient: () => client,
      tempRoot,
    });

    const sha = "ABCDEF0123".repeat(4);
    const result = await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "# Code review\n\nNo findings.\n",
      commitOid: sha,
    });
    expect(result).toEqual({
      ok: true,
      created: true,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts",
      artifact: {
        number: 11,
        name: DEFAULT_REVIEW_ARTIFACT_NAME,
        type: "generic",
        commitOid: sha.toLowerCase(),
        creator: "huntharo",
        createdAt: "2026-12-15T21:00:00Z",
        updatedAt: "2026-12-15T21:00:00Z",
        url: "https://github.com/pwrdrvr/PwrAgent/pull/5489/artifacts/11",
      },
    });
    expect(seenPutBody).toEqual({
      type: "generic",
      body: "# Code review\n\nNo findings.\n",
      commit_oid: sha.toLowerCase(),
    });
    expect(existsSync(tempRoot)).toBe(true);
    expect(readdirSync(tempRoot)).toEqual([]);

    // Failure path also removes staged temp directory and surfaces Feature Preview guidance.
    shouldFail = true;
    const failed = await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "# Code review\n",
      commitOid: sha,
    });
    expect(failed).toMatchObject({
      ok: false,
      code: "not_found",
      message: expect.stringContaining("Feature preview → Pull Request Artifacts"),
    });
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("validates publishReviewArtifact arguments before touching the filesystem or forge", async () => {
    const execute = vi.fn();
    const service = new PullRequestArtifactsService({
      isGithubEnabled: () => true,
      isHostAllowed: () => true,
      getGithubPrToolClient: () => ({ execute }),
    });

    expect(await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      artifactName: "..",
      markdownBody: "# Review",
    })).toMatchObject({ ok: false, code: "invalid_arguments" });

    for (const invalidName of ["", "   ", "\n\t", "bad\nname", 123 as unknown as string]) {
      expect(await service.publishPullRequestReviewArtifact({
        pr: GITHUB_PR,
        artifactName: invalidName,
        markdownBody: "# Review",
      })).toMatchObject({ ok: false, code: "invalid_arguments" });
    }

    expect(await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "   ",
    })).toMatchObject({ ok: false, code: "invalid_arguments" });

    expect(await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "bad\0binary",
    })).toMatchObject({ ok: false, code: "invalid_arguments" });

    expect(await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "a".repeat(MAX_REVIEW_ARTIFACT_BODY_BYTES + 1),
    })).toMatchObject({ ok: false, code: "invalid_arguments" });

    expect(await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "# Review",
      commitOid: "not-a-sha",
    })).toMatchObject({ ok: false, code: "invalid_arguments" });

    expect(execute).not.toHaveBeenCalled();
  });

  it("returns a structured failed response when staging directory creation fails", async () => {
    const execute = vi.fn();
    const missingRoot = path.join(makeTempRoot(), "does-not-exist", "nested");
    const service = new PullRequestArtifactsService({
      isGithubEnabled: () => true,
      isHostAllowed: () => true,
      getGithubPrToolClient: () => ({ execute }),
      tempRoot: missingRoot,
    });

    const result = await service.publishPullRequestReviewArtifact({
      pr: GITHUB_PR,
      markdownBody: "# Review",
    });
    expect(result).toEqual({
      ok: false,
      code: "failed",
      message: "Could not stage review artifact for upload.",
    });
    expect(execute).not.toHaveBeenCalled();
  });
});
