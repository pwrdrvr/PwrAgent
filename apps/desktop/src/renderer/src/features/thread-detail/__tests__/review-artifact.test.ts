import { describe, expect, it } from "vitest";
import { buildReviewArtifact } from "../review-artifact";
import type { ReviewClipboardModel } from "../review-clipboard";

const pr = {
  provider: "github.com",
  org: "org",
  repo: "repo",
  number: 12,
  url: "https://github.com/org/repo/pull/12",
  title: "A title that GitHub would otherwise repeat",
};
const model: ReviewClipboardModel = {
  context: { workspacePath: "/private/work", pullRequest: pr },
  summary: "Review /private/work",
  findings: [],
  body: "No issues.",
  reviewer: { backend: "codex" },
};

describe("published review Markdown", () => {
  it.each([
    ["/Users/alice/Client Files/repo", "/Users/alice/Client Files/repo"],
    ["/Users/alice/repo", "/Users/alice/repo"],
    ["C:\\Users\\Alice\\Client Files\\repo", "c:/users/alice/Client Files/repo"],
  ])("strips known roots in emphasis and unquoted prose, including spaces in %s", (root, spelling) => {
    const body = `_${spelling}/src/a.ts_ and ${spelling}/src/b.ts, repo=/opt/My Repo/file.ts`;
    const artifact = buildReviewArtifact({
      ...model, body, context: { workspacePath: root, repositoryPath: "/opt/My Repo" },
    }, pr, "native");
    expect(artifact.markdownBody).toContain("_src/a.ts_ and src/b.ts, repo=file.ts");
    expect(artifact.markdownBody).not.toMatch(/alice|Client Files|My Repo/i);
  });

  it("retains slash commands, API routes, regexes, HTML and web links as review evidence", () => {
    const body = "GET /api/users returns 404. POST /users/123. Run `/review`. Check /abc/i, </div> and https://example.org/private/work/docs.";
    expect(buildReviewArtifact({ ...model, body }, pr, "native").markdownBody).toContain(body);
  });

  it("preserves similar route names and hides quoted outside paths with spaces", () => {
    const body = "See `/Users/alice/Client Files/notes.txt` and /repository/status.";
    const artifact = buildReviewArtifact({ ...model, context: { workspacePath: "/repo" }, body }, pr, "native");
    expect(artifact.markdownBody).toContain("See `[local path]` and /repository/status.");
  });

  it.each([",", ";", "|", "—", "{"])("hides a checkout path after the separator %s", (separator) => {
    const body = `Changed src/a.ts${separator}/private/work/src/b.ts`;
    const artifact = buildReviewArtifact({ ...model, body }, pr, "native");
    expect(artifact.markdownBody).toContain(`Changed src/a.ts${separator}src/b.ts`);
  });

  it("links the exact reviewed merge base and head once, even when the PR base tip moved", () => {
    const headCommit = "a".repeat(40);
    const mergeBaseCommit = "b".repeat(40);
    const { markdownBody, commitOid } = buildReviewArtifact({
      ...model,
      context: {
        ...model.context!,
        headCommit: "c".repeat(40),
        pullRequestSnapshot: {
          baseCommit: "d".repeat(40), mergeBaseCommit, headCommit,
          pullRequest: pr, capturedAt: 1,
        },
      },
    }, pr, "native");
    expect(commitOid).toBe(headCommit);
    expect(markdownBody).toContain(
      `[bbbbbbbbbb...aaaaaaaaaa](https://github.com/org/repo/compare/${mergeBaseCommit}...${headCommit})`,
    );
    expect(markdownBody.split(pr.url)).toHaveLength(2);
    expect(markdownBody).not.toContain(pr.title);
    expect(markdownBody).not.toMatch(/d{40}|c{40}|Workspace|Repository|Machine/);
  });

  it.each([
    [undefined, undefined],
    ["invalid", "a".repeat(40)],
    ["a".repeat(40), "invalid"],
    ["a".repeat(40), undefined],
  ])("never invents a range for head %s and base %s", (headCommit, baseCommit) => {
    const result = buildReviewArtifact({
      ...model,
      context: { ...model.context!, headCommit, baseCommit },
    }, pr, "native");
    expect(result.markdownBody).not.toContain("/compare/");
    if (headCommit === "a".repeat(40)) {
      expect(result.markdownBody).toContain(`/commit/${headCommit}`);
    } else {
      expect(result.commitOid).toBeUndefined();
      expect(result.markdownBody).not.toContain("/commit/");
    }
  });

  it.each([
    ["/Users/private name/project", "/Users/private name/repo", "/tmp/private/other.ts"],
    ["/Users/private/work", "/Users/private/repo", "/tmp/private/other.ts"],
    ["C:\\Users\\private\\work", "D:\\private\\repo", "Z:\\private\\other.ts"],
    ["\\\\private\\share\\work", "\\\\private\\share\\repo", "\\\\private\\other\\f.ts"],
  ])("publishing is independent of checkout and private paths on %s", (workspacePath, repositoryPath, outside) => {
    const { markdownBody } = buildReviewArtifact({
      ...model,
      body: `See \`${workspacePath}/src/test.ts\` and [notes](file:///private/notes). https://example.org/docs **/tmp/private/file**`,
      context: { workspacePath, repositoryPath, projectLabel: workspacePath, pullRequest: pr },
      findings: [workspacePath + "/src/a.ts", repositoryPath + "/src/b.ts", outside].map((path) => ({
        title: `Check ${outside}`,
        body: "Keep src/relative.ts. Drop ~/private/log.",
        confidence_score: 0.9,
        code_location: { absolute_file_path: path, line_range: { start: 1, end: 2 } },
      })),
    }, pr, "native");
    expect(markdownBody).not.toMatch(/private|file:\/\/|other\.ts/);
    expect(markdownBody).toContain("`src/a.ts:1-2`");
    expect(markdownBody).toContain("`src/b.ts:1-2`");
    expect(markdownBody).toContain("`src/test.ts`");
    expect(markdownBody).toContain("src/relative.ts");
    expect(markdownBody).toContain("https://example.org/docs");
  });

  it("labels the checkout commit as a starting point for uncommitted changes", () => {
    const { markdownBody } = buildReviewArtifact({
      ...model,
      context: { ...model.context!, reviewedTree: "f".repeat(40), headCommit: "a".repeat(40) },
    }, pr, "native");
    expect(markdownBody).toContain("Working tree based on");
    expect(markdownBody).not.toContain("/compare/");
  });

  it.each([
    ["codex", "managed-review:turn:result", "PwrAgent review prompt"],
    ["codex", "provider-item", "Codex built-in"],
    ["claude", "toolu_1", "Claude Code built-in"],
    ["acp:grok", "managed-review:turn:result", "PwrAgent review prompt"],
  ] as const)("identifies %s %s without guessing missing settings", (backend, id, method) => {
    const { markdownBody } = buildReviewArtifact({ ...model, reviewer: { backend } }, pr, id);
    expect(markdownBody).toContain(method);
    expect(markdownBody).toContain("**Model:** Not recorded");
    expect(markdownBody).toContain("**Effort:** Not recorded");
  });
});
