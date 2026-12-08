import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { createGitBundleHandoff } from "@pwragent/federation/git-bundle-handoff";
import {
  assertGitBundleUnchanged,
  exportGitBundleHandoff,
  handoffRepositoryIdentity,
  importGitBundleHandoff,
  prepareGitBundleHandoff,
} from "../app-server/git-instance-handoff";

const execute = promisify(execFile);
const roots: string[] = [];
const MAX = 128 * 1024 * 1024;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execute("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;
}

async function init(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "test@example.invalid");
  await git(dir, "config", "user.name", "Fixture");
  await git(dir, "config", "core.autocrlf", "false");
}

/** A source with a pushed main, a receiver clone, and their shared bare remote. */
async function fixture(options: { remote?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-bundle-handoff-"));
  roots.push(root);
  const source = path.join(root, "source");
  const receiver = path.join(root, "receiver");
  const remote = path.join(root, "origin.git");
  await init(source);
  await writeFile(path.join(source, "code.txt"), "base\n");
  await writeFile(path.join(source, "gone.txt"), "deleted later\n");
  await writeFile(path.join(source, ".gitignore"), "ignored.txt\n");
  await git(source, "add", ".");
  await git(source, "commit", "-m", "base");
  if (options.remote !== false) {
    await git(root, "clone", "--bare", source, remote);
    await git(source, "remote", "add", "origin", remote);
    await git(source, "fetch", "origin");
    await git(source, "branch", "--set-upstream-to=origin/main", "main");
    await git(root, "clone", "--config", "core.autocrlf=false", remote, receiver);
    // CI runners have no global Git identity; tests commit on the receiver too.
    await git(receiver, "config", "user.email", "test@example.invalid");
    await git(receiver, "config", "user.name", "Fixture");
  } else {
    await init(receiver);
    await writeFile(path.join(receiver, "other.txt"), "unrelated\n");
    await git(receiver, "add", ".");
    await git(receiver, "commit", "-m", "unrelated");
  }
  return { root, source, receiver, remote };
}

/** Independent remote tips and a local octopus commit that includes every tip. */
async function seedRemoteBoundary(source: string, files: readonly { name: string; content: string }[]): Promise<void> {
  const branches = files.map((_, index) => `boundary-${index}`);
  const committer = "committer Fixture <test@example.invalid> 1700000000 +0000";
  const fileCommand = ({ name, content }: { name: string; content: string }) =>
    `M 100644 inline ${name}\ndata ${Buffer.byteLength(content)}\n${content}`;
  // Build the graph with one fast-import and publish every tip with one push.
  const commits = files.map((file, index) => [
    `commit refs/heads/${branches[index]}`,
    `mark :${index + 1}`,
    committer,
    "data 0",
    "from refs/heads/main",
    fileCommand(file),
  ].join("\n"));
  const seed = execute("git", ["-C", source, "fast-import", "--quiet", "--done"], { encoding: "utf8" });
  seed.child.stdin!.end([
    ...commits,
    "commit refs/heads/octopus",
    committer,
    "data 0",
    "from :1",
    ...branches.slice(1).map((_, index) => `merge :${index + 2}`),
    ...files.slice(1).map(fileCommand),
    "done",
    "",
  ].join("\n"));
  await seed;
  await git(source, "push", "origin", ...branches);
  await git(source, "switch", "octopus");
}

/** Unpushed commit, staged edit, unstaged edit on top, unstaged deletion, untracked and ignored files. */
async function dirty(source: string): Promise<void> {
  await git(source, "switch", "-c", "feature/move");
  await writeFile(path.join(source, "unpushed.txt"), "local commit\n");
  await git(source, "add", "unpushed.txt");
  await git(source, "commit", "-m", "unpushed");
  await writeFile(path.join(source, "code.txt"), "staged\n");
  await git(source, "add", "code.txt");
  await writeFile(path.join(source, "code.txt"), "staged then edited\n");
  await rm(path.join(source, "gone.txt"));
  await writeFile(path.join(source, "new.txt"), "untracked\n");
  await writeFile(path.join(source, "ignored.txt"), "secret\n");
}

async function exportFrom(source: string) {
  const handoffId = randomUUID();
  const bundlePath = path.join(path.dirname(source), `${handoffId}.bundle`);
  const bundle = await exportGitBundleHandoff({ repository: source, handoffId, bundlePath, maxBytes: MAX });
  return { bundle, bundlePath };
}

function trackHandoffPhases(): (phase: string) => void {
  const output = process.env.PWRAGENT_GIT_BUNDLE_HANDOFF_TRACE_DIR;
  if (!output) return () => {};

  const start = performance.now();
  const directory = path.resolve(output);
  mkdirSync(directory, { recursive: true });
  const attempt = mkdtempSync(path.join(directory, "handoff-"));
  const phases = path.join(attempt, "phases.jsonl");
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  // A Windows absolute path with forward slashes works for Git for Windows.
  process.env.GIT_TRACE2_EVENT = path.join(attempt, "git-trace2.jsonl").split(path.sep).join("/");

  let finished = false;
  onTestFinished(() => {
    finished = true;
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  });

  return (phase) => {
    if (finished) return;
    // Write before the work starts so a timeout preserves the in-flight phase.
    appendFileSync(phases, `${JSON.stringify({ phase, time: new Date().toISOString(), elapsedMs: performance.now() - start })}\n`);
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Git bundle handoff", () => {
  it("recreates unpushed commits, staged, unstaged and untracked work, and leaves the source alone", async () => {
    const mark = trackHandoffPhases();
    mark("fixture-setup");
    const { root, source, receiver } = await fixture();
    mark("source-setup");
    await dirty(source);
    const statusBefore = await git(source, "status", "--porcelain=v1", "--untracked-files=all");
    const indexBefore = await readFile(path.join(source, ".git", "index"));
    mark("export");
    const { bundle, bundlePath } = await exportFrom(source);

    mark("verify-source");
    expect(bundle.stats).toEqual({ unpushedCommits: 1, stagedFiles: 1, unstagedFiles: 2, untrackedFiles: 1 });
    expect(bundle.sourceBranch).toBe("feature/move");
    expect(bundle.prerequisites.length).toBe(1);
    expect(await git(source, "status", "--porcelain=v1", "--untracked-files=all")).toBe(statusBefore);
    expect(await readFile(path.join(source, ".git", "index"))).toEqual(indexBefore);
    expect(await git(source, "for-each-ref", "refs/pwragent")).toBe("");
    await expect(assertGitBundleUnchanged(source, bundle)).resolves.toBeUndefined();

    const worktree = path.join(root, "receiver-worktree");
    mark("import");
    const imported = await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    mark("verify-receiver");
    expect(imported.warnings).toEqual([]);
    expect((await git(worktree, "rev-parse", "HEAD")).trim()).toBe(bundle.head);
    expect((await git(worktree, "symbolic-ref", "--short", "HEAD")).trim()).toBe("feature/move");
    expect(await git(worktree, "status", "--porcelain=v1", "--untracked-files=all")).toBe(statusBefore);
    expect(await readFile(path.join(worktree, "code.txt"), "utf8")).toBe("staged then edited\n");
    expect(await git(worktree, "show", ":code.txt")).toBe("staged\n");
    await expect(stat(path.join(worktree, "ignored.txt"))).rejects.toThrow();
    expect(await git(receiver, "for-each-ref", "refs/pwragent")).toBe("");
    mark("complete");
  });

  it("carries only working-tree changes when every commit is pushed", async () => {
    const { root, source, receiver } = await fixture();
    await writeFile(path.join(source, "code.txt"), "edited\n");
    await writeFile(path.join(source, "new.txt"), "untracked\n");
    const statusBefore = await git(source, "status", "--porcelain=v1", "--untracked-files=all");
    const { bundle, bundlePath } = await exportFrom(source);
    expect(bundle.stats).toEqual({ unpushedCommits: 0, stagedFiles: 0, unstagedFiles: 1, untrackedFiles: 1 });
    const worktree = path.join(root, "receiver-worktree");
    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect(await git(worktree, "status", "--porcelain=v1", "--untracked-files=all")).toBe(statusBefore);
  });

  it("refuses an edit made after the bundle was written", async () => {
    const { source } = await fixture();
    await dirty(source);
    const { bundle } = await exportFrom(source);
    await writeFile(path.join(source, "new.txt"), "edited again\n");
    await expect(assertGitBundleUnchanged(source, bundle)).rejects.toThrow("Source Git state changed during handoff");
  });

  it("fetches missing base commits from the receiver's matching remote", async () => {
    const { root, source, receiver, remote } = await fixture();
    // A commit the source pushed after the receiver cloned: a prerequisite the receiver lacks.
    await writeFile(path.join(source, "pushed.txt"), "pushed later\n");
    await git(source, "add", "pushed.txt");
    await git(source, "commit", "-m", "pushed later");
    await git(source, "push", "origin", "main");
    await dirty(source);
    const { bundle, bundlePath } = await exportFrom(source);
    const missing = bundle.prerequisites[0]!;
    await expect(git(receiver, "cat-file", "-e", `${missing}^{commit}`)).rejects.toThrow();
    expect(bundle.fetchRefs).toContain("refs/heads/main");

    const worktree = path.join(root, "receiver-worktree");
    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect(await readFile(path.join(worktree, "pushed.txt"), "utf8")).toBe("pushed later\n");
    expect(remote).toBeTruthy();
  });

  it("names the commit the receiver cannot reach", async () => {
    const { source, receiver } = await fixture();
    await writeFile(path.join(source, "local.txt"), "never pushed, then marked as pushed\n");
    await git(source, "add", "local.txt");
    await git(source, "commit", "-m", "local");
    // Pretend the remote has it, so the bundle leaves it out.
    await git(source, "update-ref", "refs/remotes/origin/main", "HEAD");
    await dirty(source);
    const { bundle } = await exportFrom(source);
    await expect(prepareGitBundleHandoff(receiver, bundle, "Studio"))
      .rejects.toThrow(/^Studio can't reach commit [0-9a-f]{7} from its remotes/);
  });

  it("bundles a repository with no remote in full", async () => {
    const { root, source, receiver } = await fixture({ remote: false });
    await dirty(source);
    const { bundle, bundlePath } = await exportFrom(source);
    expect(bundle.origin).toBeUndefined();
    expect(bundle.prerequisites).toEqual([]);
    expect(bundle.stats.unpushedCommits).toBe(2);
    const worktree = path.join(root, "receiver-worktree");
    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect(await readFile(path.join(worktree, "new.txt"), "utf8")).toBe("untracked\n");
  });

  it("fast-forwards an existing receiver branch, and rolls everything back on failure", async () => {
    const { root, source, receiver } = await fixture();
    await git(receiver, "branch", "feature/move", "main");
    const before = (await git(receiver, "rev-parse", "feature/move")).trim();
    await dirty(source);
    const { bundle, bundlePath } = await exportFrom(source);
    const worktree = path.join(root, "receiver-worktree");
    // A cwd outside the checkout fails after the branch moved.
    const broken = { ...bundle, cwdRelative: "missing-dir" };
    await expect(importGitBundleHandoff({ repository: receiver, worktree, bundle: broken, bundlePath })).rejects.toThrow();
    expect((await git(receiver, "rev-parse", "feature/move")).trim()).toBe(before);
    await expect(stat(worktree)).rejects.toThrow();
    expect(await git(receiver, "for-each-ref", "refs/pwragent")).toBe("");

    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect((await git(receiver, "rev-parse", "feature/move")).trim()).toBe(bundle.head);
  });

  it("stays detached when the receiver's branch has commits the source lacks", async () => {
    const { root, source, receiver } = await fixture();
    await git(receiver, "switch", "-c", "feature/move");
    await writeFile(path.join(receiver, "theirs.txt"), "receiver only\n");
    await git(receiver, "add", "theirs.txt");
    await git(receiver, "commit", "-m", "receiver only");
    await git(receiver, "switch", "main");
    await dirty(source);
    const { bundle, bundlePath } = await exportFrom(source);
    const worktree = path.join(root, "receiver-worktree");
    const imported = await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect(imported.warnings[0]).toContain("has commits the source lacks");
    await expect(git(worktree, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();
  });

  it("never runs repository hooks", async () => {
    const { root, source, receiver } = await fixture();
    const marker = path.join(root, "hook-ran");
    for (const repo of [source, receiver]) {
      for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) {
        const file = path.join(repo, ".git", "hooks", hook);
        await writeFile(file, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
      }
    }
    await dirty(source);
    await rm(marker, { force: true });
    const { bundle, bundlePath } = await exportFrom(source);
    await importGitBundleHandoff({ repository: receiver, worktree: path.join(root, "wt"), bundle, bundlePath });
    await expect(stat(marker)).rejects.toThrow();
  });

  it("refuses an unmerged index", async () => {
    const { source } = await fixture();
    await git(source, "switch", "-c", "a");
    await writeFile(path.join(source, "code.txt"), "a\n");
    await git(source, "commit", "-am", "a");
    await git(source, "switch", "main");
    await writeFile(path.join(source, "code.txt"), "b\n");
    await git(source, "commit", "-am", "b");
    await git(source, "merge", "a").catch(() => undefined);
    await expect(exportFrom(source)).rejects.toThrow("Resolve the merge conflicts");
  });

  it("fetches prerequisites from pushed remote branches other than upstream/default, even without origin/HEAD", async () => {
    const { root, source, receiver } = await fixture();
    await git(source, "switch", "-c", "stacked/base");
    await writeFile(path.join(source, "stacked.txt"), "stacked base\n");
    await git(source, "add", "stacked.txt");
    await git(source, "commit", "-m", "stacked base");
    await git(source, "push", "origin", "stacked/base");
    // Drop origin/HEAD and fork a child branch with no configured upstream.
    await git(source, "update-ref", "-d", "refs/remotes/origin/HEAD").catch(() => undefined);
    await git(source, "switch", "-c", "stacked/child");
    await writeFile(path.join(source, "child.txt"), "unpushed child\n");
    await git(source, "add", "child.txt");
    await git(source, "commit", "-m", "child");
    await writeFile(path.join(source, "wip.txt"), "wip\n");

    const { bundle, bundlePath } = await exportFrom(source);
    expect(bundle.fetchRefs).toContain("refs/heads/stacked/base");
    const worktree = path.join(root, "receiver-stacked");
    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect(await readFile(path.join(worktree, "stacked.txt"), "utf8")).toBe("stacked base\n");
    expect(await readFile(path.join(worktree, "child.txt"), "utf8")).toBe("unpushed child\n");
    expect(await readFile(path.join(worktree, "wip.txt"), "utf8")).toBe("wip\n");
  });

  it("falls back to excluding only fetchRefs when more than 8 remote branches form the boundary", async () => {
    const { root, source, receiver } = await fixture();
    const files = Array.from({ length: 9 }, (_, index) => ({
      name: `f${index}.txt`, content: `branch ${index}\n`,
    }));
    await seedRemoteBoundary(source, files);

    const { bundle, bundlePath } = await exportFrom(source);
    expect(bundle.fetchRefs).toHaveLength(8);
    expect(bundle.prerequisites.length).toBeGreaterThanOrEqual(8);
    const worktree = path.join(root, "receiver-octopus");
    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    for (const { name, content } of files) {
      expect(await readFile(path.join(worktree, name), "utf8")).toBe(content);
    }
  });

  it("reverts newly created and fast-forwarded branches and skips tracking config when git switch fails", async () => {
    const { root, source, receiver } = await fixture();
    await dirty(source);
    await git(source, "push", "-u", "origin", "feature/move");
    const { bundle, bundlePath } = await exportFrom(source);

    const failingSwitch = createGitBundleHandoff(async (cwd, args, options) => {
      if (args.includes("switch")) {
        throw Object.assign(new Error("switch failed"), { stderr: "simulated switch error" });
      }
      const result = await execute("git", ["-C", cwd, ...args], { encoding: "utf8", ...(options?.env ? { env: options.env } : {}) });
      return { stdout: result.stdout, stderr: result.stderr };
    }, handoffRepositoryIdentity);

    // Case 1: brand-new branch on receiver — deleted and no tracking config written.
    const wt1 = path.join(root, "receiver-wt-new");
    const importedNew = await failingSwitch.importGitBundleHandoff({ repository: receiver, worktree: wt1, bundle, bundlePath });
    expect(importedNew.warnings[0]).toContain("simulated switch error");
    await expect(git(receiver, "rev-parse", "--verify", "refs/heads/feature/move")).rejects.toThrow();
    await expect(git(receiver, "config", "--get", "branch.feature/move.remote")).rejects.toThrow();
    await expect(git(wt1, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();

    // Case 2: fast-forwarded existing branch on receiver — restored to previous commit.
    await git(receiver, "branch", "feature/move", "main");
    const before = (await git(receiver, "rev-parse", "feature/move")).trim();
    const wt2 = path.join(root, "receiver-wt-ff");
    const importedFf = await failingSwitch.importGitBundleHandoff({ repository: receiver, worktree: wt2, bundle, bundlePath });
    expect(importedFf.warnings[0]).toContain("simulated switch error");
    expect((await git(receiver, "rev-parse", "feature/move")).trim()).toBe(before);
    await expect(git(wt2, "symbolic-ref", "-q", "HEAD")).rejects.toThrow();
  });

  it("prefers main over an alphabetically earlier remote branch when origin/HEAD is unset", async () => {
    const { root, source, receiver } = await fixture();
    await git(source, "push", "origin", "main:refs/heads/aa-stale-branch");
    await git(source, "fetch", "origin");
    await git(source, "symbolic-ref", "-d", "refs/remotes/origin/HEAD").catch(() => undefined);
    await git(source, "switch", "-c", "feature/local", "main");
    await writeFile(path.join(source, "work.txt"), "local work\n");
    await git(source, "add", "work.txt");
    await git(source, "commit", "-m", "local work");

    const { bundle, bundlePath } = await exportFrom(source);
    expect(bundle.fetchRefs).toEqual(["refs/heads/main"]);
    const worktree = path.join(root, "receiver-prefer-main");
    await importGitBundleHandoff({ repository: receiver, worktree, bundle, bundlePath });
    expect(await readFile(path.join(worktree, "work.txt"), "utf8")).toBe("local work\n");
  });

  it("bounds Git process starts in export and prepare regardless of prerequisite count", async () => {
    const { root, source, receiver } = await fixture();
    await seedRemoteBoundary(source, Array.from({ length: 10 }, (_, index) => ({
      name: `s${index}.txt`, content: `scale ${index}\n`,
    })));

    let exportForEachRef = 0;
    let prepareCatFile = 0;
    let prepareRevList = 0;
    const counted = createGitBundleHandoff(async (cwd, args, options) => {
      if (args.includes("for-each-ref")) exportForEachRef += 1;
      if (args.includes("cat-file")) prepareCatFile += 1;
      if (args.includes("rev-list") && args.includes("--ignore-missing")) prepareRevList += 1;
      const result = await execute("git", ["-C", cwd, ...args], { encoding: "utf8", ...(options?.env ? { env: options.env } : {}) });
      return { stdout: result.stdout, stderr: result.stderr };
    }, handoffRepositoryIdentity);

    const bundlePath = path.join(root, "scale.bundle");
    const bundle = await counted.exportGitBundleHandoff({
      repository: source, handoffId: randomUUID(), bundlePath, maxBytes: MAX,
    });
    expect(bundle.fetchRefs).toHaveLength(8);
    expect(bundle.prerequisites.length).toBeGreaterThanOrEqual(8);
    await counted.prepareGitBundleHandoff(receiver, bundle);
    expect(exportForEachRef).toBeLessThanOrEqual(8);
    expect(prepareCatFile).toBe(0);
    expect(prepareRevList).toBeLessThanOrEqual(2);
  });
});
