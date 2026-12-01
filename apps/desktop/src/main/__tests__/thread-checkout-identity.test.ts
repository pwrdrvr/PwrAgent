import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveThreadCheckoutIdentity } from "../app-server/thread-checkout-identity";

// Rule: every spelling of one checkout resolves to one key, and a linked
// worktree is its own checkout, never the main one it points at. The
// checkout-wide Git reservation model (checkout-git-reservation.property.test.ts)
// stands in for this resolver with the same spellings.
describe("thread checkout identity", () => {
  let root: string;
  let repo: string;
  let linked: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "pwragent-checkout-identity-")));
    repo = path.join(root, "repo");
    linked = path.join(root, "linked");
    await mkdir(path.join(repo, "sub", "deeper"), { recursive: true });
    git(repo, "init");
    git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Fixture");
    git(repo, "worktree", "add", "--detach", linked);
    await mkdir(path.join(root, "plain"));
    await symlink(repo, path.join(root, "link"), "junction");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["the checkout itself", "repo"],
    ["a subdirectory", path.join("repo", "sub", "deeper")],
    ["a symlink to the checkout", "link"],
    ["a subdirectory through a symlink", path.join("link", "sub")],
  ])("resolves %s to the checkout", async (_label, spelling) => {
    expect(await resolveThreadCheckoutIdentity(path.join(root, spelling))).toBe(repo);
  });

  it("resolves a trailing separator to the checkout", async () => {
    expect(await resolveThreadCheckoutIdentity(repo + path.sep)).toBe(repo);
  });

  it("keeps a linked worktree as its own checkout", async () => {
    expect(await resolveThreadCheckoutIdentity(linked)).toBe(linked);
  });

  it("falls back to the real path of a folder without Git metadata", async () => {
    expect(await resolveThreadCheckoutIdentity(path.join(root, "plain"))).toBe(path.join(root, "plain"));
  });

  it("observes Git initialization above a previously resolved directory", async () => {
    const newRepo = path.join(root, "new-repo");
    const child = path.join(newRepo, "sub");
    await mkdir(child, { recursive: true });
    expect(await resolveThreadCheckoutIdentity(child)).toBe(child);
    git(newRepo, "init");
    expect(await resolveThreadCheckoutIdentity(child)).toBe(newRepo);
  });

  it("falls back to the resolved path of a folder it cannot read", async () => {
    const missing = path.join(root, "missing", "..", "gone");
    expect(await resolveThreadCheckoutIdentity(missing)).toBe(path.join(root, "gone"));
  });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
}
