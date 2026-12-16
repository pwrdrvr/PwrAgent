import type { GhStackCatalog } from "@pwragent/shared/stacks/catalog";
import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";
import { assertStackMergeAllowed } from "./stack-merge-guard";

type MergeRequest = {
  iid?: unknown;
  project_id?: unknown;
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
  const project = mr.target_project_id;
  const sameProject = (row: MergeRequest) => typeof project === "number" && Number.isSafeInteger(project) && project > 0
    && row.source_project_id === project && row.target_project_id === project && (row.project_id === undefined || row.project_id === project);
  const isOpen = (row: MergeRequest) => row.state === "opened" || row.state === "reopened";
  type NumberedRequest = MergeRequest & { iid: number };
  const lookups = new Map<string, Promise<NumberedRequest[]>>();
  const readBranchPages = async (branch: string): Promise<NumberedRequest[]> => {
    const matches: NumberedRequest[] = [];
    const params = new URLSearchParams({ scope: "all", source_branch: branch, state: "all", order_by: "created_at", sort: "desc", per_page: "100" });
    for (let page = 1; page <= 10; page++) {
      params.set("page", String(page));
      const rows = await read(`/merge_requests?${params}`);
      if (!Array.isArray(rows)) throw new ForgeReadError("unavailable", "Could not verify GitLab stack parents.");
      for (const row of rows as MergeRequest[]) {
        if (row && typeof row.iid === "number" && Number.isSafeInteger(row.iid) && row.iid > 0 && row.iid !== number
          && row.source_branch === branch && sameProject(row)) matches.push({ ...row, iid: row.iid });
      }
      if (rows.length < 100) return matches;
    }
    throw new ForgeReadError("unavailable", `Could not verify the complete GitLab merge request history for branch ${branch}.`);
  };
  const readBranch = (branch: string) => {
    let pending = lookups.get(branch);
    if (!pending) {
      pending = readBranchPages(branch);
      lookups.set(branch, pending);
    }
    return pending;
  };
  await assertStackMergeAllowed({
    repository, catalogs,
    candidate: { number, base, head: typeof mr.source_branch === "string" ? mr.source_branch : undefined, fromRepository: sameProject(mr) },
    readMerged: async (lower) => {
      const row = await read(`/merge_requests/${lower}`) as MergeRequest | undefined;
      return row?.iid === lower && row.state === "merged" && sameProject(row) && row.target_branch === base;
    },
    findLayer: async (branch, bases) => {
      const matches = (await readBranch(branch)).filter((row) => (isOpen(row) || row.state === "merged")
        && typeof row.target_branch === "string" && bases.includes(row.target_branch));
      return matches.length === 1 ? matches[0]?.iid : undefined;
    },
    findParent: async (branch) => {
      const childCreated = Date.parse(String(mr.created_at ?? ""));
      return (await readBranch(branch)).find((row) => isOpen(row)
        || (row.state === "merged" && Date.parse(String(row.merged_at ?? "")) >= childCreated))?.iid;
    },
  });
}
