import path from "node:path";
import { describe, expect, it } from "vitest";
import { groupClaudeActivities } from "../claude/claude-activity";
import {
  claudeArtifactResult, claudeArtifactShowsOutput, claudeFileDiff, claudeTodoSteps, claudeToolDetail, claudeTurnDiff,
} from "../claude/claude-tool-activity";

describe("Claude tool activity", () => {
  it("names a file outside the workspace by its full path in the diff", () => {
    const outside = path.join(path.parse(process.cwd()).root, "elsewhere", "file.txt");
    const edit = claudeFileDiff({
      filePath: outside, structuredPatch: [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 2, lines: [" a", "+b"] }],
    }, path.join(path.parse(process.cwd()).root, "workspace"));
    expect(edit?.diff.split("\n")[0]).toBe("diff --git a/elsewhere/file.txt b/elsewhere/file.txt");
    expect(edit?.fileDiff).toMatchObject({ kind: "update", additions: 1, removals: 0 });
  });

  it("keeps a large diff's counts but not its text", () => {
    const lines = Array.from({ length: 30_000 }, (_, index) => `+line ${index} ${"x".repeat(20)}`);
    const edit = claudeFileDiff({
      type: "create", filePath: "/w/big.txt", structuredPatch: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines }],
    }, "/w");
    expect(edit).toMatchObject({ diff: "", fileDiff: { kind: "add", diff: "", additions: 30_000, omittedReason: expect.any(String) } });
  });

  it("ignores results that are not file edits", () => {
    expect(claudeFileDiff("The file has been updated.", "/w")).toBeUndefined();
    expect(claudeFileDiff({ filePath: "/w/a", structuredPatch: [{ lines: "nope" }] }, "/w")).toBeUndefined();
    expect(claudeFileDiff({ filePath: "/w/a", structuredPatch: [] }, "/w")).toBeUndefined();
  });

  it("maps todos to plan steps and drops malformed ones", () => {
    expect(claudeTodoSteps({ todos: [
      { content: "Do it", status: "in_progress" }, { content: "", status: "pending" }, { content: "Later", status: "blocked" }, null,
    ] })).toEqual([{ step: "Do it", status: "in_progress" }, { step: "Later", status: "pending" }]);
    expect(claudeTodoSteps({})).toBeUndefined();
  });

  it("leaves other tools, and calls missing their target, to the generic row", () => {
    expect(claudeToolDetail({ id: "1", name: "Skill", input: { skill: "x" }, status: "in_progress" })).toBeUndefined();
    expect(claudeToolDetail({ id: "1", name: "Read", input: {}, status: "in_progress" })).toBeUndefined();
    expect(claudeToolDetail({ id: "1", name: "Glob", input: { pattern: "**/*.ts" }, status: "completed" }))
      .toEqual({ id: "1", kind: "read", label: "Listed **/*.ts", status: "completed" });
  });

  it("names artifact calls, linking to the page they name", () => {
    const detail = (name: string, input: Record<string, unknown>) =>
      claudeToolDetail({ id: "1", name, input, status: "in_progress" });
    const page = "https://claude.ai/artifact/DEUQW4g8qq7csZHvDLZKyt";
    // A publish takes the action by default, and never the source as its path.
    expect(detail("Artifact", { file_path: "/w/settings.html", title: "Settings screen" }))
      .toEqual({ id: "1", kind: "write", label: "Published Settings screen", status: "in_progress" });
    expect(detail("Artifact", { file_path: "/w/settings.html" })).toMatchObject({ label: "Published settings.html" });
    // Non-HTML basenames like compat.json are never titles.
    expect(detail("Artifact", { file_path: "/w/compat.json" })).toMatchObject({ label: "Published an artifact" });
    expect(detail("Artifact", { action: "publish", type: "design" })).toMatchObject({ label: "Published an artifact" });
    expect(detail("Artifact", { action: "quickstart", intent: "design" })).toMatchObject({ kind: "read", label: "Read how to start an artifact" });
    expect(detail("Artifact", { action: "list", limit: 3 })).toEqual({ id: "1", kind: "read", label: "Listed artifacts", status: "in_progress" });
    expect(detail("Artifact", { action: "read", url: page })).toMatchObject({ kind: "read", label: "Read an artifact", url: page });
    expect(detail("Artifact", { action: "open", url: page })).toMatchObject({ kind: "read", label: "Opened an artifact", url: page });
    expect(detail("Artifact", { action: "watch", url: page })).toMatchObject({ kind: "read", label: "Watched an artifact", url: page });
    expect(detail("Artifact", { action: "unwatch", url: page })).toMatchObject({ kind: "read", label: "Unwatched an artifact", url: page });
    expect(detail("Artifact", { action: "status", url: page })).toMatchObject({ kind: "read", label: "Checked artifact watches", url: page });
    // A deleted artifact's link no longer opens.
    expect(detail("Artifact", { action: "delete", url: page })).toEqual({
      id: "1", kind: "write", label: "Deleted an artifact", status: "in_progress",
    });
    expect(detail("ArtifactComments", { action: "read", url: page })).toMatchObject({ kind: "read", label: "Read artifact comments", url: page });
    expect(detail("ArtifactComments", { action: "reply", url: page })).toMatchObject({ kind: "write", label: "Replied to an artifact comment" });
    expect(detail("ArtifactData", { action: "list", url: page, collection: "notes" })).toMatchObject({ kind: "read", label: "Read artifact data" });
    expect(detail("ArtifactData", { action: "delete", url: page, collection: "notes" })).toMatchObject({ kind: "write", label: "Wrote artifact data" });
    // Only an https link is offered, and an unlisted action keeps the generic row.
    expect(detail("Artifact", { action: "read", url: "javascript:alert(1)" })).not.toHaveProperty("url");
    expect(detail("Artifact", { action: "unlisted_future_action", url: page })).toBeUndefined();
  });

  it("shows the operator only the artifact results written for them", () => {
    const page = { url: "https://claude.ai/artifact/x", title: "Deck" };
    expect(["list", "comments", "read_db", "read_asset"].every((action) => claudeArtifactShowsOutput(action, {}))).toBe(true);
    expect(claudeArtifactShowsOutput("quickstart", {})).toBe(false);
    expect(claudeArtifactShowsOutput("publish", page)).toBe(false);
    expect(claudeArtifactShowsOutput("read", { read: page })).toBe(false);
    expect(claudeArtifactShowsOutput("open", page)).toBe(false);
    expect(claudeArtifactShowsOutput("delete", { artifact_delete: { url: page.url, deleted: true } })).toBe(false);
    // A result that does not confirm the row keeps the text that explains it.
    expect(claudeArtifactShowsOutput("publish", undefined)).toBe(true);
    expect(claudeArtifactShowsOutput("read", { read: {} })).toBe(true);
    expect(claudeArtifactShowsOutput("open", {})).toBe(true);
    expect(claudeArtifactShowsOutput("delete", { artifact_delete: { url: page.url, deleted: false } })).toBe(true);
  });

  it("names the page and structures metadata from ArtifactOutput results", () => {
    const published = { id: "1", kind: "write" as const, label: "Published settings.html", status: "in_progress" as const };
    // Captured from Claude Code 2.1.303's publish result.
    expect(claudeArtifactResult(published, "publish", {
      url: "https://claude.ai/artifact/DEUQW4g8qq7csZHvDLZKyt", path: "/w/settings.html",
      artifact_id: "630f38d3-9e88-4301-bf28-0d6e5f81bd5b", title: "Settings screen", owned: true, audience: "owner",
    }, { file_path: "/w/settings.html" })).toEqual({
      ...published,
      label: "Published Settings screen",
      url: "https://claude.ai/artifact/DEUQW4g8qq7csZHvDLZKyt",
      artifact: {
        id: "630f38d3-9e88-4301-bf28-0d6e5f81bd5b",
        url: "https://claude.ai/artifact/DEUQW4g8qq7csZHvDLZKyt",
        title: "Settings screen",
        change: "created",
      },
    });
    // Canvas publish whose file_path is compat.json gets title from result and pageName from single .dc.html,
    // and links to that page: the canvas otherwise opens on its entry page.
    expect(claudeArtifactResult(published, "publish", {
      url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      path: "/w/compat.json",
      artifact_id: "483c1a30-1111-4222-8333-444444444444",
      title: "PwrGit",
      version: "49",
      updated: true,
    }, {
      file_path: "/w/compat.json",
      files: { "Upstream Tags After Moving On – UX Review.dc.html": "<html/>" },
    })).toEqual({
      ...published,
      label: "Updated PwrGit · v49 · Upstream Tags After Moving On – UX Review",
      url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk#page-Upstream-Tags-After-Moving-On---UX-Review",
      artifact: {
        id: "483c1a30-1111-4222-8333-444444444444",
        url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk#page-Upstream-Tags-After-Moving-On---UX-Review",
        title: "PwrGit",
        version: "v49",
        pageName: "Upstream Tags After Moving On – UX Review",
        change: "updated",
      },
    });
    // Unchanged publish marks change: "unchanged" and appends "no changes" on the work row.
    expect(claudeArtifactResult(published, "publish", {
      url: "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk",
      title: "PwrGit",
      unchanged: true,
    })).toMatchObject({
      label: "Published PwrGit · no changes",
      artifact: { change: "unchanged", title: "PwrGit" },
    });
    // A publish that creates the artifact from a type names no source file.
    expect(claudeArtifactResult(published, "publish", { url: "https://claude.ai/artifact/UJ29qnGYNBbYgJY1TAEkoW" }))
      .toEqual({
        ...published,
        url: "https://claude.ai/artifact/UJ29qnGYNBbYgJY1TAEkoW",
        artifact: { url: "https://claude.ai/artifact/UJ29qnGYNBbYgJY1TAEkoW", change: "created" },
      });
    const read = { id: "2", kind: "read" as const, label: "Read an artifact" };
    expect(claudeArtifactResult(read, "read", { read: { url: "https://claude.ai/artifact/x", title: "Deck", code: 200, result: "<html>" } }))
      .toEqual({
        ...read,
        label: "Read Deck",
        url: "https://claude.ai/artifact/x",
        artifact: { url: "https://claude.ai/artifact/x", title: "Deck", change: "read" },
      });
    // Open creates an opened artifact ref and labels Opened <title>.
    const opened = { id: "3", kind: "read" as const, label: "Opened an artifact" };
    expect(claudeArtifactResult(opened, "open", { url: "https://claude.ai/artifact/x", title: "Deck" }))
      .toEqual({
        ...opened,
        label: "Opened Deck",
        url: "https://claude.ai/artifact/x",
        artifact: { url: "https://claude.ai/artifact/x", title: "Deck", change: "opened" },
      });
    // Delete strips detail.url and emits change: "deleted".
    const del = { id: "4", kind: "write" as const, label: "Deleted an artifact", url: "https://claude.ai/artifact/x" };
    expect(claudeArtifactResult(del, "delete", { artifact_delete: { url: "https://claude.ai/artifact/x", title: "Draft", deleted: true } }))
      .toEqual({
        id: "4",
        kind: "write",
        label: "Deleted Draft",
        artifact: { url: "https://claude.ai/artifact/x", title: "Draft", change: "deleted" },
      });
    // Pin and upload_asset keep their work-row label as today and emit a touched artifact ref.
    const pin = { id: "5", kind: "write" as const, label: "Pinned an artifact" };
    expect(claudeArtifactResult(pin, "pin", { pin: { action: "pin", url: "https://claude.ai/artifact/x", pinned: true, title: "Deck" } }))
      .toEqual({
        ...pin,
        artifact: { url: "https://claude.ai/artifact/x", title: "Deck", change: "touched" },
      });
    const upload = { id: "6", kind: "write" as const, label: "Uploaded a file to an artifact" };
    expect(claudeArtifactResult(upload, "upload_asset", {
      written: { url: "https://claude.ai/artifact/x" },
      asset_upload: { id: "a1", url: "https://cdn.claude.ai/asset/a1", size_bytes: 10, content_type: "image/png", file_name: "a.png" },
    })).toEqual({
      ...upload,
      artifact: { url: "https://claude.ai/artifact/x", change: "touched" },
    });
    expect(claudeArtifactResult(read, "list", { artifacts: [], total: 0 })).toBeUndefined();
    expect(claudeArtifactResult(published, "publish", "Published")).toBeUndefined();
    expect(claudeArtifactResult(published, "publish", { url: "http://claude.ai/artifact/x" })).toBeUndefined();
    expect(claudeArtifactResult(published, "publish", { url: "https://user:secret@claude.ai/artifact/x" })).toBeUndefined();
  });

  it("links a design-canvas publish to the page it changed, as the canvas resolves page links", () => {
    // The canvas editor resolves `#page-<x>` by comparing x with each page's file name,
    // both lowercased, runs of other characters as one `-`, `.dc.html` dropped.
    const editorKey = (value: string) =>
      value.replace(/\.dc\.html$/iu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
    const canvas = "https://claude.ai/artifact/9vMQKXLMcp8phcnzjsJaUk";
    const detail = { id: "artifact-1", kind: "write" as const, label: "Artifact" };
    const pages = [
      "Upstream Tags After Moving On - UX Review.dc.html",
      "Published Tags - UX Review.dc.html",
      "Reset to Remote - Forks - UX Review.dc.html",
      "Multi-Stash Rail - UX Review.dc.html",
      "Study B.html.dc.html",
      "Café — Notes (v2).dc.html",
    ];
    for (const page of pages) {
      const result = claudeArtifactResult(detail, "publish", { url: canvas, title: "PwrGit", updated: true }, {
        file_path: "/w/project/compat.json",
        files: { [`project/${page}`]: `project/${page}` },
      });
      const link = new URL(result?.artifact?.url ?? "");
      expect(result?.url).toBe(link.href);
      expect(`${link.origin}${link.pathname}`).toBe(canvas);
      expect(link.hash.startsWith("#page-")).toBe(true);
      const matched = pages.filter((file) => editorKey(file) === editorKey(link.hash.slice("#page-".length)));
      expect(matched).toEqual([page]);
    }

    // A migrated canvas's page can be a plain `.html` file, published with the page list.
    const plainPage = claudeArtifactResult(detail, "publish", { url: canvas, title: "PwrGit", updated: true }, {
      file_path: "/w/project/compat.json",
      files: { "project/Sign Up Flow.html": "project/Sign Up Flow.html" },
    });
    expect(plainPage?.artifact).toMatchObject({ url: `${canvas}#page-Sign-Up-Flow`, pageName: "Sign Up Flow" });

    // A page named like the canvas is still linked, though the meta line does not repeat its name.
    const titledPage = claudeArtifactResult(detail, "publish", { url: canvas, title: "PwrGit", updated: true }, {
      file_path: "/w/project/compat.json",
      files: { "project/PwrGit.dc.html": "project/PwrGit.dc.html" },
    });
    expect(titledPage?.artifact?.url).toBe(`${canvas}#page-PwrGit`);
    expect(titledPage?.artifact?.pageName).toBeUndefined();

    // Other artifacts keep their own link: a fragment there would be the page's own.
    expect(claudeArtifactResult(detail, "publish", { url: canvas, title: "Site", updated: true }, {
      file_path: "/w/index.html",
      files: { "about.html": "about.html" },
    })?.artifact?.url).toBe(canvas);
  });

  it("preserves entry-level artifact refs when grouping consecutive Claude activities", () => {
    const grouped = groupClaudeActivities([
      {
        type: "activity",
        id: "t1",
        summary: "Read PwrGit",
        createdAt: 1000,
        status: "completed",
        details: [{
          id: "t1",
          kind: "read",
          label: "Read PwrGit",
          url: "https://claude.ai/artifact/x",
          status: "completed",
          artifact: { url: "https://claude.ai/artifact/x", title: "PwrGit", change: "read" },
        }],
        artifacts: [{ url: "https://claude.ai/artifact/x", title: "PwrGit", change: "read", touchedAt: 1000 }],
        turn: { id: "turn-1", status: "completed" },
      },
      {
        type: "activity",
        id: "t2",
        summary: "Updated PwrGit · v49",
        createdAt: 2000,
        status: "completed",
        details: [{
          id: "t2",
          kind: "write",
          label: "Updated PwrGit · v49",
          url: "https://claude.ai/artifact/x",
          status: "completed",
          artifact: { url: "https://claude.ai/artifact/x", title: "PwrGit", version: "v49", change: "updated" },
        }],
        artifacts: [{ url: "https://claude.ai/artifact/x", title: "PwrGit", version: "v49", change: "updated", touchedAt: 2000 }],
        turn: { id: "turn-1", status: "completed" },
      },
    ]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      summary: "Used 2 tools",
      artifacts: [
        { url: "https://claude.ai/artifact/x", title: "PwrGit", change: "read", touchedAt: 1000 },
        { url: "https://claude.ai/artifact/x", title: "PwrGit", version: "v49", change: "updated", touchedAt: 2000 },
      ],
    });
  });

  it("does not mutate input artifact arrays when extending a grouped tool run", () => {
    const firstArtifacts = [{ url: "https://claude.ai/artifact/x", title: "PwrGit", change: "created" as const, touchedAt: 1000 }];
    const grouped = groupClaudeActivities([
      {
        type: "activity",
        id: "t1",
        summary: "Published PwrGit",
        createdAt: 1000,
        status: "completed",
        details: [{ id: "t1", kind: "write", label: "Published PwrGit", status: "completed" }],
        artifacts: firstArtifacts,
        turn: { id: "turn-1", status: "completed" },
      },
      {
        type: "activity",
        id: "t2",
        summary: "Read a.ts",
        createdAt: 1100,
        status: "completed",
        details: [{ id: "t2", kind: "read", label: "Read a.ts", status: "completed" }],
        turn: { id: "turn-1", status: "completed" },
      },
      {
        type: "activity",
        id: "t3",
        summary: "Updated PwrGit",
        createdAt: 1200,
        status: "completed",
        details: [{ id: "t3", kind: "write", label: "Updated PwrGit", status: "completed" }],
        artifacts: [{ url: "https://claude.ai/artifact/x", title: "PwrGit", version: "v2", change: "updated", touchedAt: 1200 }],
        turn: { id: "turn-1", status: "completed" },
      },
    ]);
    expect(firstArtifacts).toHaveLength(1);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.type === "activity" ? grouped[0].artifacts : []).toHaveLength(2);
  });

  it("keeps one section per file in a turn diff, in first-edit order", () => {
    const a1 = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-1\n+2";
    const b = "diff --git a/b b/b\n--- /dev/null\n+++ b/b\n@@ -0,0 +1,1 @@\n+new";
    const a2 = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-2\n+3";
    expect(claudeTurnDiff([a1, b, a2])).toBe([
      "diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1,1 +1,1 @@", "-1", "+2", "@@ -1,1 +1,1 @@", "-2", "+3",
      "diff --git a/b b/b", "--- /dev/null", "+++ b/b", "@@ -0,0 +1,1 @@", "+new",
    ].join("\n"));
  });
});
