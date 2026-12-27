import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artifactContentRevision } from "@pwragent/shared/artifact-review";
import { listAntigravityThreadArtifacts } from "../acp/antigravity-artifacts";
import { upsertMarkdownFileViewerSnapshot } from "../shell/markdown-file-viewer-snapshot";

describe("listAntigravityThreadArtifacts", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-antigravity-artifacts-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("discovers top-level markdown artifacts and .metadata.json strictly within the thread's brain roots", async () => {
    const homeDir = path.join(tempDir, "home");
    const brainRoot = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-own");
    const otherRoot = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-other");
    await mkdir(path.join(brainRoot, ".system_generated"), { recursive: true });
    await mkdir(path.join(brainRoot, "scratch"), { recursive: true });
    await mkdir(otherRoot, { recursive: true });

    await writeFile(
      path.join(brainRoot, "plan.md"),
      "# Migration Plan\n\n## Step 1\nDo work.\n",
      "utf8",
    );
    await writeFile(
      path.join(brainRoot, "plan.md.metadata.json"),
      JSON.stringify({
        summary: "Step-by-step migration plan.",
        updatedAt: "2026-12-21T17:30:00.000Z",
        userFacing: true,
        requestFeedback: true,
      }),
      "utf8",
    );
    await writeFile(
      path.join(brainRoot, "notes.md"),
      "Plain notes without H1 heading.\n",
      "utf8",
    );
    await writeFile(
      path.join(brainRoot, "notes.md.metadata.json"),
      JSON.stringify({
        summary: "Earlier notes.",
        updatedAt: "2026-12-21T16:00:00.000Z",
        userFacing: true,
      }),
      "utf8",
    );
    // Internal / hidden / scratch / sibling-thread files must never leak.
    await writeFile(path.join(brainRoot, ".hidden.md"), "# Secret\n", "utf8");
    await writeFile(path.join(brainRoot, "scratch", "draft.md"), "# Scratch\n", "utf8");
    await writeFile(path.join(brainRoot, ".system_generated", "log.md"), "# Internal\n", "utf8");
    await writeFile(path.join(otherRoot, "other-thread.md"), "# Other Thread\n", "utf8");

    // Symlink escaping the brain root must be rejected.
    const outsideFile = path.join(tempDir, "outside.md");
    await writeFile(outsideFile, "# Outside\n", "utf8");
    await symlink(outsideFile, path.join(brainRoot, "escaped.md"));

    const artifacts = await listAntigravityThreadArtifacts({
      backend: "acp:antigravity",
      threadId: "thread-local-id",
      agentSessionId: "conv-own",
      homeDir,
    });

    expect(artifacts.map((item) => item.name)).toEqual(["plan.md", "notes.md"]);
    expect(artifacts[0]).toMatchObject({
      name: "plan.md",
      title: "Migration Plan",
      provider: "antigravity",
      summary: "Step-by-step migration plan.",
      userFacing: true,
      requestFeedback: true,
    });
    expect(artifacts[1]).toMatchObject({
      name: "notes.md",
      title: "Notes",
      summary: "Earlier notes.",
    });
  });

  it("reports a rewrite that its sidecar has not caught up with", async () => {
    const homeDir = path.join(tempDir, "home");
    const root = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "conv-mtime");
    await mkdir(root, { recursive: true });
    const file = path.join(root, "plan.md");
    await writeFile(`${file}.metadata.json`, JSON.stringify({ updatedAt: "2026-12-21T16:00:00.000Z" }));
    const revisionAt = async (seconds: number, text: string) => {
      await writeFile(file, text);
      await utimes(file, seconds, seconds);
      const [listed] = await listAntigravityThreadArtifacts({
        backend: "acp:antigravity",
        threadId: "conv-mtime",
        homeDir,
      });
      return artifactContentRevision(listed!);
    };
    const first = await revisionAt(1_000, "# Plan A");
    expect(await revisionAt(1_000, "# Plan A")).toBe(first);
    expect(await revisionAt(2_000, "# Plan B")).not.toBe(first);
  });

  it("returns empty for non-Antigravity backends or path traversal ids", async () => {
    expect(
      await listAntigravityThreadArtifacts({
        backend: "codex",
        threadId: "conv-own",
        homeDir: tempDir,
      }),
    ).toEqual([]);
    expect(
      await listAntigravityThreadArtifacts({
        backend: "acp:antigravity",
        threadId: "../escape",
        homeDir: tempDir,
      }),
    ).toEqual([]);
  });

  it("seeds sibling artifact files and artifactReview mode into MarkdownFileViewerSnapshot", () => {
    const first = { path: "/brain/a.md", label: "a.md" };
    const second = { path: "/brain/b.md", label: "b.md" };
    const snapshot = upsertMarkdownFileViewerSnapshot(undefined, {
      context: { key: "thread-1", title: "Thread 1" },
      file: second,
      files: [first, second],
      artifactReview: true,
    });
    expect(snapshot.selectedPath).toBe("/brain/b.md");
    expect(snapshot.files.map((item) => item.path)).toEqual(["/brain/a.md", "/brain/b.md"]);
    expect(snapshot.artifactReview).toBe(true);
  });
});
