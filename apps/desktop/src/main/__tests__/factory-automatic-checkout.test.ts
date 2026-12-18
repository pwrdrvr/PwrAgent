import { expect, it, vi } from "vitest";
import { discoverFactoryLaunchThreads } from "../factory/factory-launch-checkout";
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
