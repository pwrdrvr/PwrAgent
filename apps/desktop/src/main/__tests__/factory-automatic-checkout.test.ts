import { expect, it, vi } from "vitest";
import * as evidence from "../factory/factory-branch-evidence";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { confirmFactoryLaunchCheckout, discoverFactoryLaunchThreads } from "../factory/factory-launch-checkout";
import type { FactoryOwnershipThreadSummary } from "../factory/factory-local-threads";

it("samples each linked checkout once and refuses to reuse counts for a different branch, head or worktree", async () => {
  const project = "directory:/work/project";
  const oid = "1".repeat(40);
  const head = "2".repeat(40);
  const thread = (index: number) => ({
    id: String(index), source: "codex", projectKey: project, factoryTurnCwd: "/work/linked",
    linkedDirectories: [{ path: "/work/project", worktreePath: "/work/linked", kind: "worktree", gitBranch: "topic" }],
  }) as FactoryOwnershipThreadSummary;
  const git = vi.fn(async (_cwd: string, args: string[]) => args.includes("rev-list") ? "2\t3"
    : `# branch.oid ${head}\0# branch.head topic\0`);
  const rows = Array.from({ length: 16 }, (_, index) => thread(index));
  const { candidates, readLaunchBase } = await discoverFactoryLaunchThreads([
    ...rows, { ...thread(20), gitBranch: "other" }, { ...thread(21), threadStatus: "active" },
  ], new Map([[project, { branch: "main", oid }]]), git);
  expect(candidates).toHaveLength(16);
  expect(await readLaunchBase("/work/linked", project, "main", head)).toEqual({
    baseTipCommit: oid, baseAheadCommitCount: 3, baseBehindCommitCount: 2,
  });
  expect(await readLaunchBase("/work/linked", project, "main", oid)).toBeUndefined();
  expect(await readLaunchBase("/work/linked", project, "other", head)).toBeUndefined();
  expect(await readLaunchBase("/work/other", project, "main", head)).toBeUndefined();
  expect(git).toHaveBeenCalledTimes(2);
});

it.each(["branch", "base"])("checks for a %s change during the final cleanliness check", async (field) => {
  const current = automaticFixture().item();
  const revision = {
    headOid: current.headOid, baseOid: current.git.baseTipCommit, active: true, baseBranch: current.baseBranch,
  };
  const read = vi.spyOn(evidence, "readFactoryBranchRevision").mockResolvedValueOnce(revision as never)
    .mockResolvedValue({ ...revision, ...(field === "branch" ? { active: false } : { baseOid: "new" }) } as never);
  const check = vi.spyOn(evidence, "verifyFactoryReviewRange").mockResolvedValue("merge-base");
  try {
    await expect(confirmFactoryLaunchCheckout(current, "/test", "github.com/example/project", "origin")).rejects.toThrow();
    expect(check).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
    check.mockRestore();
  }
});
