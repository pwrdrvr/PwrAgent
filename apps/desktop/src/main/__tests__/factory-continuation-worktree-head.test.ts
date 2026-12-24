import { describe, expect, it, vi } from "vitest";
import {
  parseWorktreeHeadStatus,
  readFactoryContinuationWorktreeHead,
} from "../factory/factory-continuation-worktree-head";

const HEAD = "a".repeat(40);

describe("parseWorktreeHeadStatus", () => {
  it("reads HEAD and a clean worktree from the branch headers", () => {
    expect(parseWorktreeHeadStatus(`# branch.oid ${HEAD}\0# branch.head feat/wave\0`)).toEqual({
      headOid: HEAD,
      branch: "feat/wave",
      dirty: false,
    });
  });

  it.each([
    ["ordinary change", `1 .M N... 100644 100644 100644 ${HEAD} ${HEAD} src/a.ts`],
    ["rename", `2 R. N... 100644 100644 100644 ${HEAD} ${HEAD} R100 src/b.ts\0src/a.ts`],
    ["conflict", `u UU N... 100644 100644 100644 100644 ${HEAD} ${HEAD} ${HEAD} src/a.ts`],
    ["untracked file", "? notes.txt"],
    ["submodule at a new commit", `1 .M SC.. 160000 160000 160000 ${HEAD} ${HEAD} sub`],
    ["submodule with tracked changes", `1 .M S.M. 160000 160000 160000 ${HEAD} ${HEAD} sub`],
  ])("reports a dirty worktree for an %s", (_label, record) => {
    expect(parseWorktreeHeadStatus(`# branch.oid ${HEAD}\0${record}\0`)).toEqual({
      headOid: HEAD,
      dirty: true,
    });
  });

  // `git diff --numstat HEAD` omits a submodule whose only change is untracked
  // content, so the thread's working-state summary shows it clean.
  it("keeps a submodule with only untracked content clean", () => {
    expect(parseWorktreeHeadStatus(
      `# branch.oid ${HEAD}\x001 .M S..U 160000 160000 160000 ${HEAD} ${HEAD} sub\0`,
    )).toEqual({ headOid: HEAD, dirty: false });
  });

  it("omits HEAD on an unborn branch", () => {
    expect(parseWorktreeHeadStatus("# branch.oid (initial)\0# branch.head main\0? a.txt\0")).toEqual({
      dirty: true,
    });
  });
});

describe("readFactoryContinuationWorktreeHead", () => {
  it("reads HEAD and the dirty state from one lock-free porcelain v2 status", async () => {
    const runGit = vi.fn(async () => `# branch.oid ${HEAD}\0`);
    await expect(readFactoryContinuationWorktreeHead("/repo", runGit)).resolves.toEqual({
      headOid: HEAD,
      dirty: false,
    });
    expect(runGit).toHaveBeenCalledTimes(1);
    expect(runGit).toHaveBeenCalledWith([
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "-z",
      "--branch",
      "--untracked-files=normal",
    ]);
  });

  it("returns undefined when Git fails", async () => {
    const runGit = vi.fn(async () => {
      throw new Error("not a git repository");
    });
    await expect(readFactoryContinuationWorktreeHead("/repo", runGit)).resolves.toBeUndefined();
  });
});
