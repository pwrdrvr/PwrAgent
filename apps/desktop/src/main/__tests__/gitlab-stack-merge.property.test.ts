import fc from "fast-check";
import { expect, it } from "vitest";
import type { GhStackCatalog } from "@pwragent/shared/stacks/catalog";
import { assertGitLabStackMergeAllowed } from "../stacks/gitlab-stack-merge";

const repo = { provider: "gitlab", host: "gitlab.com", owner: "fixture", repo: "stack" } as const;
const childNumber = 2000;
const project = { source_project_id: 7, target_project_id: 7 };
const catalog: GhStackCatalog = { schemaVersion: 1, repository: "gitlab.com:fixture/stack", stacks: [{
  trunk: { branch: "main" }, branches: [{ branch: "lower" }, { branch: "upper", pullRequest: { number: childNumber } }],
}] };

function branchHistory(history: number, placements: readonly number[], tracked = true) {
  const rows = Array.from({ length: history }, (_, index) => ({ ...project, iid: index + 1,
    source_branch: "lower", target_branch: placements.includes(index) ? "main" : "previous-target",
    state: placements.includes(index) && !tracked ? "opened" : "merged",
  }));
  const byNumber = new Map(rows.map((row) => [row.iid, row]));
  const pages: number[] = [];
  const details: number[] = [];
  const check = assertGitLabStackMergeAllowed(repo, childNumber, {
    ...project, iid: childNumber, source_branch: "upper", target_branch: tracked ? "main" : "lower",
  }, tracked ? [catalog] : [], async (path) => {
    if (!path.includes("?")) {
      const iid = Number(path.split("/").at(-1));
      details.push(iid);
      return byNumber.get(iid);
    }
    const params = new URLSearchParams(path.split("?")[1]);
    expect(params.get("source_branch")).toBe("lower");
    const page = Number(params.get("page") ?? 1);
    pages.push(page);
    return rows.slice((page - 1) * 100, page * 100);
  });
  return { check, pages, details };
}

it("blocks a retargeted child when another matching lower MR is beyond the first page", async () => {
  const { check, pages, details } = branchHistory(101, [0, 100]);
  await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
  expect(pages).toEqual([1, 2]);
  expect(details).toEqual([]);
});

it("resolves a unique merged lower MR beyond the first page", async () => {
  const { check, pages, details } = branchHistory(101, [100]);
  await expect(check).resolves.toBeUndefined();
  expect(pages).toEqual([1, 2]);
  expect(details).toEqual([101]);
});

it("checks the empty trailing page when the first page is exactly full", async () => {
  const { check, pages, details } = branchHistory(100, []);
  await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
  expect(pages).toEqual([1, 2]);
  expect(details).toEqual([]);
});

it("blocks an uncataloged child when its open parent is beyond the first page", async () => {
  const { check, pages } = branchHistory(101, [100], false);
  await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
  expect(pages).toEqual([1, 2]);
});

it("fails closed when pagination cannot establish that the lower MR is unique", async () => {
  const { check, pages, details } = branchHistory(1001, [0]);
  await expect(check).rejects.toMatchObject({ code: "unavailable" });
  expect(pages).toHaveLength(10);
  expect(details).toEqual([]);
});

it("matches the complete-history merge oracle across branch-list page boundaries", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 95, max: 305 }), fc.array(fc.integer({ min: 0, max: 305 }),
    { maxLength: 4 }), async (length, positions) => {
    const matching = new Set(positions.filter((position) => position < length));
    const { check, pages, details } = branchHistory(length, [...matching]);
    if (matching.size === 1) await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
    expect(pages).toEqual(Array.from({ length: Math.floor(length / 100) + 1 }, (_, index) => index + 1));
    expect(details).toEqual(matching.size === 1 ? [...matching].map((position) => position + 1) : []);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
