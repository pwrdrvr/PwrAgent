import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { NavigationThreadSummary, PrSummary } from "../contracts/navigation";
import { indexReviewWorkspacePullRequests, reviewWorkspacePullRequests } from "../pull-request-review";

function attachedPr(org: string, repo: string, number: number): PrSummary {
  return {
    provider: "github.com", org, repo, number,
    title: `${repo} #${number}`, state: "passing",
    url: `https://github.com/${org}/${repo}/pull/${number}`,
  };
}

function thread(prs: PrSummary[], names: string[]): NavigationThreadSummary {
  return {
    id: "thread", title: "Review", titleSource: "explicit", source: "codex",
    executionMode: "default", inbox: { inInbox: false }, prs,
    linkedDirectories: names.map((name) => ({
      id: `/projects/${name}`, kind: "local", label: name, path: `/projects/${name}`,
    })),
  };
}

describe("attached PR review workspace hints", () => {
  it("shows a PR for its uniquely named linked checkout when navigation has no directory row", () => {
    const prs = [attachedPr("pwrdrvr", "configure-nodejs", 16), attachedPr("pwrdrvr", "PwrAgent", 5614)];
    expect(reviewWorkspacePullRequests({
      cwd: "/projects/configure-nodejs", thread: thread(prs, ["PwrAgent", "configure-nodejs"]),
    })).toEqual([prs[0]]);
  });

  it("uses the PR URL when cached repository fields lag a rename", () => {
    const renamed = {
      ...attachedPr("pwrdrvr", "configure-nodejs", 16), repo: "old-name",
    };
    expect(reviewWorkspacePullRequests({
      cwd: "/projects/configure-nodejs", thread: thread([renamed], ["configure-nodejs"]),
    })).toEqual([renamed]);
  });

  it("keeps an explicit checkout link ahead of a matching repository name", () => {
    const linked = {
      ...attachedPr("owner", "bar", 1), linkedDirectoryPaths: ["/projects/foo"],
    };
    const sameName = attachedPr("owner", "foo", 2);
    expect(reviewWorkspacePullRequests({
      cwd: "/projects/foo", thread: thread([linked, sameName], ["foo"]),
    })).toEqual([linked]);
  });

  it("does not guess when the repository name is ambiguous or a known origin disagrees", () => {
    fc.assert(fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/), (name) => {
      const prs = [attachedPr("one", name, 1), attachedPr("two", name, 2)];
      const linked = thread(prs, [name]);
      expect(reviewWorkspacePullRequests({ cwd: `/projects/${name}`, thread: linked })).toEqual([]);
      expect(reviewWorkspacePullRequests({
        cwd: `/projects/${name}`, thread: linked,
        directory: { gitStatus: { originRepository: "github.com/other/repository" } },
      })).toEqual([]);
    }));
  });

  it("tracks attachment and origin changes using URL identity", () => {
    const operations = fc.array(fc.constantFrom(
      "attach", "rename-cache", "collide", "known-other", "forget-origin", "duplicate-checkout",
    ), { minLength: 1, maxLength: 16 });
    fc.assert(fc.property(operations, (steps) => {
      const target = attachedPr("pwrdrvr", "configure-nodejs", 16);
      const collision = attachedPr("someone-else", "configure-nodejs", 17);
      let prs: PrSummary[] = [];
      let origin: string | undefined;
      let duplicate = false;
      for (const step of steps) {
        if (step === "attach") prs = [target, ...prs.filter((pr) => pr.url !== target.url)];
        if (step === "rename-cache") prs = prs.map((pr) => pr.url === target.url ? { ...pr, repo: "old-name" } : pr);
        if (step === "collide") prs = [...prs.filter((pr) => pr.url !== collision.url), collision];
        if (step === "known-other") origin = "github.com/unrelated/other";
        if (step === "forget-origin") origin = undefined;
        if (step === "duplicate-checkout") duplicate = true;
        const attachedRepos = new Set(prs.map((pr) => pr.url.split("/").slice(2, 5).join("/").toLowerCase()));
        const expected = origin
          ? prs.filter((pr) => pr.url.split("/").slice(2, 5).join("/").toLowerCase() === origin)
          : duplicate || attachedRepos.size !== 1
            ? []
            : prs;
        expect(reviewWorkspacePullRequests({
          cwd: "/projects/configure-nodejs",
          directory: origin ? { gitStatus: { originRepository: origin } } : undefined,
          thread: thread(prs, duplicate
            ? ["configure-nodejs", "configure-nodejs"] : ["configure-nodejs"]),
        })).toEqual(expected);
      }
    }), { numRuns: 50 });
  });

  it("indexes each attached URL once across all linked workspaces", () => {
    for (const count of [8, 16, 32]) {
      let urlReads = 0;
      const prs = Array.from({ length: count }, (_, i) => {
        const pr = attachedPr("owner", `repo${i}`, i + 1);
        Object.defineProperty(pr, "url", {
          get() { urlReads++; return `https://github.com/owner/repo${i}/pull/${i + 1}`; },
        });
        return pr;
      });
      const linked = thread(prs, prs.map((pr) => pr.repo));
      const index = indexReviewWorkspacePullRequests(linked);
      for (let i = 0; i < count; i++) {
        expect(reviewWorkspacePullRequests({ cwd: `/projects/repo${i}`, thread: linked, index })).toEqual([prs[i]]);
      }
      expect(urlReads).toBe(count);
    }
  });
});
