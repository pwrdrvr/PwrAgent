import type { GhStackCatalog } from "@pwragent/shared/stacks/catalog";
import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";
import { assertStackMergeAllowed } from "./stack-merge-guard";

type MergeRequest = {
  iid?: unknown;
  state?: unknown;
  source_branch?: unknown;
  target_branch?: unknown;
  source_project_id?: unknown;
  target_project_id?: unknown;
  created_at?: unknown;
  merged_at?: unknown;
};

export async function assertGitLabStackMergeAllowed(repository: ForgeRepository, number: number, mr: MergeRequest,
  catalogs: readonly GhStackCatalog[], read: (path: string) => Promise<unknown>): Promise<void> {
  const base = typeof mr.target_branch === "string" ? mr.target_branch.trim() : "";
  if (!base) throw new ForgeReadError("unavailable", `Could not confirm the base of merge request !${number}.`);
  const sameProject = (row: MergeRequest) => Number.isSafeInteger(mr.target_project_id) && row.source_project_id === mr.target_project_id;
  await assertStackMergeAllowed({
    repository, catalogs,
    candidate: { number, base, head: typeof mr.source_branch === "string" ? mr.source_branch : undefined, fromRepository: sameProject(mr) },
    readMerged: async (lower) => {
      const row = await read(`/merge_requests/${lower}`) as MergeRequest | undefined;
      return row?.iid === lower && row.state === "merged" && sameProject(row)
        && row.target_project_id === mr.target_project_id && row.target_branch === base;
    },
    findParent: async (branch) => {
      const params = new URLSearchParams({ source_branch: branch, state: "all", order_by: "updated_at", sort: "desc", per_page: "100" });
      const rows = await read(`/merge_requests?${params}`);
      if (!Array.isArray(rows)) throw new ForgeReadError("unavailable", "Could not verify GitLab stack parents.");
      const childCreated = Date.parse(String(mr.created_at ?? ""));
      const parent = (rows as MergeRequest[]).find((row) => row && (row.state === "opened" || row.state === "reopened"
        || (row.state === "merged" && Date.parse(String(row.merged_at ?? "")) >= childCreated))
        && row.source_branch === branch && sameProject(row) && Number.isSafeInteger(row.iid));
      return typeof parent?.iid === "number" ? parent.iid : undefined;
    },
  });
}
