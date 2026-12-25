import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  commitAndPushCheckout,
  defaultThreadGitRunner,
  formatDraftedCommitMessage,
  readCommitPushPlan,
  switchCheckoutBranch,
  type ThreadGitRunner,
} from "../app-server/thread-git-actions";
import { isolateProcessGitEnvironment, runIsolatedGit } from "./helpers/isolated-git";

// Examples against real Git for the Details rail's branch switch and
// Commit & push. The rules themselves are covered by
// thread-git-action-rules.property.test.ts.

let root: string;
let restoreGitEnv: () => void;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await runIsolatedGit(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args])).stdout.trim();
}

/** A clone of a bare remote with `main` pushed and a `feature` branch. */
async function makeRepository(name: string): Promise<{ checkout: string; remote: string }> {
  const remote = path.join(root, `${name}.git`);
  const checkout = path.join(root, name);
  await git(root, "init", "--bare", "-b", "main", remote);
  await git(root, "clone", remote, checkout);
  await git(checkout, "switch", "-c", "main");
  await writeFile(path.join(checkout, "README.md"), "hello\n");
  await git(checkout, "add", "README.md");
  await git(checkout, "commit", "-m", "init");
  await git(checkout, "push", "-u", "origin", "main");
  await git(checkout, "branch", "feature");
  return { checkout, remote };
}

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-thread-git-")));
  restoreGitEnv = isolateProcessGitEnvironment(root);
  await writeFile(path.join(root, "global-config"), "[user]\n\tname = Test\n\temail = test@example.invalid\n");
});

afterAll(async () => {
  restoreGitEnv();
  await rm(root, { recursive: true, force: true });
});

describe("switchCheckoutBranch", () => {
  it("switches a clean checkout and refuses a dirty one", async () => {
    const { checkout } = await makeRepository("switch");
    await expect(switchCheckoutBranch(defaultThreadGitRunner, checkout, "feature"))
      .resolves.toEqual({ ok: true, branch: "feature", switched: true });
    expect(await git(checkout, "branch", "--show-current")).toBe("feature");

    await writeFile(path.join(checkout, "scratch.txt"), "draft\n");
    await expect(switchCheckoutBranch(defaultThreadGitRunner, checkout, "main"))
      .resolves.toMatchObject({ ok: false, reason: "dirty" });
    expect(await git(checkout, "branch", "--show-current")).toBe("feature");
    // Choosing the branch it is on is not a switch, dirty or not.
    await expect(switchCheckoutBranch(defaultThreadGitRunner, checkout, "feature"))
      .resolves.toEqual({ ok: true, branch: "feature", switched: false });
  });

  it("refuses a branch another worktree holds, and one that exists only on the remote", async () => {
    const { checkout } = await makeRepository("held");
    const other = path.join(root, "held-wt");
    await git(checkout, "worktree", "add", other, "feature");
    await expect(switchCheckoutBranch(defaultThreadGitRunner, checkout, "feature"))
      .resolves.toMatchObject({ ok: false, reason: "branch_in_use" });

    await git(other, "switch", "-c", "remote-only");
    await git(other, "push", "origin", "remote-only");
    await git(other, "switch", "feature");
    await git(checkout, "branch", "-D", "remote-only");
    await git(checkout, "fetch", "origin");
    // `git switch` would guess a tracking branch; the rail offers local branches only.
    await expect(switchCheckoutBranch(defaultThreadGitRunner, checkout, "remote-only"))
      .resolves.toMatchObject({ ok: false, reason: "unknown_branch" });
  });
});

describe("commitAndPushCheckout", () => {
  it("commits everything, pushes the branch to its own name and leaves main alone", async () => {
    const { checkout, remote } = await makeRepository("push");
    const mainBefore = await git(remote, "rev-parse", "main");
    // A worktree-style branch cut from origin/main tracks main.
    await git(checkout, "switch", "-c", "topic/x", "--track", "origin/main");
    await writeFile(path.join(checkout, "README.md"), "hello again\n");
    await writeFile(path.join(checkout, "new.txt"), "untracked\n");

    const plan = await readCommitPushPlan(defaultThreadGitRunner, checkout);
    expect(plan).toMatchObject({
      branch: "topic/x",
      defaultBranch: "main",
      upstream: { remote: "origin", branch: "main" },
      defaultRemote: "origin",
      changedFiles: 2,
    });

    const result = await commitAndPushCheckout(defaultThreadGitRunner, checkout, {
      message: "feat: say hello again\n\nAnd add a file.",
      remote: "origin",
    });
    expect(result).toMatchObject({ ok: true, branch: "topic/x", remote: "origin" });
    expect(await git(remote, "rev-parse", "main")).toBe(mainBefore);
    expect(await git(remote, "rev-parse", "topic/x")).toBe(await git(checkout, "rev-parse", "HEAD"));
    expect(await git(checkout, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/topic/x");
    expect(await git(checkout, "status", "--porcelain")).toBe("");
    expect(await git(checkout, "log", "-1", "--format=%B")).toBe("feat: say hello again\n\nAnd add a file.");

    await expect(commitAndPushCheckout(defaultThreadGitRunner, checkout, { message: "", remote: "origin" }))
      .resolves.toMatchObject({ ok: false, reason: "nothing_to_push" });
  });

  it("leaves the index as it was when a hook rejects the commit", async () => {
    const { checkout } = await makeRepository("hook");
    await git(checkout, "switch", "-c", "topic/hook");
    await writeFile(path.join(checkout, "README.md"), "staged\n");
    await git(checkout, "add", "README.md");
    await writeFile(path.join(checkout, "README.md"), "staged then edited\n");
    await writeFile(path.join(checkout, "new.txt"), "untracked\n");
    const before = await git(checkout, "status", "--porcelain");
    const hook = path.join(checkout, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\necho rejected by hook >&2\nexit 1\n", { mode: 0o755 });

    const result = await commitAndPushCheckout(defaultThreadGitRunner, checkout, { message: "fix: a", remote: "origin" });
    expect(result).toMatchObject({ ok: false, reason: "failed" });
    expect(result.ok ? "" : result.message).toContain("rejected by hook");
    expect(await git(checkout, "status", "--porcelain")).toBe(before);
  });

  // Found by a local model of these writes over real Git: `add --all` marked
  // the conflict resolved, and the commit recorded the markers and pushed.
  // The rail's "N changed" counts each file in a new directory; the dialog
  // counted the directory once, so the two disagreed.
  it("counts each file in a new directory, as the rail does", async () => {
    const { checkout } = await makeRepository("count");
    await mkdir(path.join(checkout, "notes"));
    await writeFile(path.join(checkout, "notes", "a.md"), "a\n");
    await writeFile(path.join(checkout, "notes", "b.md"), "b\n");
    await writeFile(path.join(checkout, "README.md"), "edited\n");
    await expect(readCommitPushPlan(defaultThreadGitRunner, checkout)).resolves.toMatchObject({ changedFiles: 3 });
  });

  it("refuses to commit over a conflicted merge and stages nothing", async () => {
    const { checkout, remote } = await makeRepository("conflict");
    await git(checkout, "switch", "-c", "other");
    await writeFile(path.join(checkout, "README.md"), "theirs\n");
    await git(checkout, "commit", "-am", "theirs");
    await git(checkout, "switch", "-c", "topic/conflict", "main");
    await writeFile(path.join(checkout, "README.md"), "ours\n");
    await git(checkout, "commit", "-am", "ours");
    await expect(git(checkout, "merge", "other")).rejects.toThrow();
    const before = await git(checkout, "ls-files", "--stage");

    await expect(readCommitPushPlan(defaultThreadGitRunner, checkout)).resolves.toMatchObject({ conflictedFiles: 1 });
    const result = await commitAndPushCheckout(defaultThreadGitRunner, checkout, { message: "fix: merge", remote: "origin" });
    expect(result).toMatchObject({ ok: false, reason: "conflicted" });
    expect(await git(checkout, "ls-files", "--stage")).toBe(before);
    expect(await git(remote, "branch", "--list", "topic/conflict")).toBe("");
  });

  it("does not push when the commit fails, and never forces", async () => {
    const calls: string[][] = [];
    const fake: ThreadGitRunner = async (_cwd, args) => {
      calls.push(args);
      const joined = args.join(" ");
      if (joined === "symbolic-ref --quiet HEAD") return "refs/heads/feature\n";
      if (joined === "remote") return "origin\n";
      if (joined.startsWith("rev-parse --verify --quiet HEAD")) return "abc\n";
      if (joined.startsWith("rev-list --count")) return "0\n";
      if (joined.startsWith("status --porcelain")) return " M a.txt\n";
      if (args[0] === "ls-files") return "";
      if (args[0] === "add") return "";
      if (args[0] === "commit") throw Object.assign(new Error("hook failed"), { stderr: "pre-commit hook rejected\n" });
      if (args[0] === "push") throw new Error("must not push");
      throw new Error("not configured");
    };
    const result = await commitAndPushCheckout(fake, "/repo", { message: "fix: a", remote: "origin" });
    expect(result).toMatchObject({ ok: false, reason: "failed" });
    expect(result.ok ? "" : result.message).toContain("pre-commit hook rejected");
    expect(calls.some((args) => args[0] === "push")).toBe(false);
    expect(calls.flat()).not.toContain("--force");
  });
});

describe("formatDraftedCommitMessage", () => {
  it.each([
    [{ subject: "fix: a", body: "" }, "fix: a"],
    [{ subject: " fix: a \nsecond line", body: "Why.\n" }, "fix: a\n\nWhy."],
    [{ subject: "", body: "Why." }, undefined],
    ["fix: a", undefined],
  ])("formats %j", (object, expected) => {
    expect(formatDraftedCommitMessage(object)).toBe(expected);
  });
});
