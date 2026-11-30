import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
    await mkdir(path.join(repo, ".git", "worktrees", "linked"), { recursive: true });
    await mkdir(path.join(repo, "sub", "deeper"), { recursive: true });
    await mkdir(linked);
    await writeFile(path.join(linked, ".git"), `gitdir: ${path.join(repo, ".git", "worktrees", "linked")}\n`);
    await mkdir(path.join(root, "plain"));
    await symlink(repo, path.join(root, "link"), "junction");
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["the checkout itself", "repo"],
    ["a trailing separator", `repo${path.sep}`],
    ["a subdirectory", path.join("repo", "sub", "deeper")],
    ["a symlink to the checkout", "link"],
    ["a subdirectory through a symlink", path.join("link", "sub")],
  ])("resolves %s to the checkout", async (_label, spelling) => {
    expect(await resolveThreadCheckoutIdentity(path.join(root, spelling))).toBe(repo);
  });

  it("keeps a linked worktree as its own checkout", async () => {
    expect(await resolveThreadCheckoutIdentity(linked)).toBe(linked);
  });

  it("falls back to the real path of a folder without Git metadata", async () => {
    expect(await resolveThreadCheckoutIdentity(path.join(root, "plain"))).toBe(path.join(root, "plain"));
  });

  it("falls back to the resolved path of a folder it cannot read", async () => {
    const missing = path.join(root, "missing", "..", "gone");
    expect(await resolveThreadCheckoutIdentity(missing)).toBe(path.join(root, "gone"));
  });
});
