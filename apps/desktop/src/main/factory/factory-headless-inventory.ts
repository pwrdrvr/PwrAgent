import { factoryRunMatchesRepository, type FactoryRun, type FactoryAutopilotSyncPrInput } from "@pwragent/shared/factory-autopilot";
import { factoryInventorySyncInputs, type FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import { isGitObjectId } from "@pwragent/shared/git-object-id";
import type { MainBranchCommit } from "@pwragent/owner-core/factory-autopilot-post-merge";
import type { FactoryAutopilotRuntime } from "./factory-autopilot-runtime";
import type { FactoryAutopilotPostMerge } from "./factory-autopilot-post-merge";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";

const MAX_OUTCOME_ALIASES_PER_QUERY = 50;

/** Missing rows on the capped open-PR page are not evidence of a merge. Ask GitHub
 * about those tracked numbers and sample the default branch in bounded reads. */
export async function readFactoryHeadlessOutcomes(
  inventory: FactoryProjectProjection,
  runs: readonly FactoryRun[],
  request: ForgeCiClient["requestGithub"],
  active = () => true,
): Promise<{ terminal: FactoryAutopilotSyncPrInput[]; commits: MainBranchCommit[] }> {
  const { host, owner, name, id } = inventory.repository;
  const terminal: FactoryAutopilotSyncPrInput[] = [];
  const commits: MainBranchCommit[] = [];
  const listed = new Set(inventory.pullRequests.map((pr) => pr.number));
  const tracked = new Map<number, FactoryRun>();
  let watchMain = false;
  for (const run of runs.slice(0, 200)) {
    if (!id || !factoryRunMatchesRepository(run, `${owner}/${name}`, id)
      || !run.prNumber || !Number.isSafeInteger(run.prNumber) || run.prNumber < 1) continue;
    if (run.prLifecycle === "merged" && !run.postMerge?.revertCommitOid) watchMain = true;
    if (run.prLifecycle !== "merged" && run.prLifecycle !== "closed" && !listed.has(run.prNumber)) tracked.set(run.prNumber, run);
  }
  if (!watchMain && !tracked.size) return { terminal, commits };

  const trackedEntries = Array.from(tracked.entries());
  const chunks: Array<Array<[number, FactoryRun]>> = trackedEntries.length === 0
    ? [[]]
    : [];
  for (let start = 0; start < trackedEntries.length; start += MAX_OUTCOME_ALIASES_PER_QUERY) {
    chunks.push(trackedEntries.slice(start, start + MAX_OUTCOME_ALIASES_PER_QUERY));
  }

  const isPerPrNotFound = (error: unknown): boolean => {
    if (!error || typeof error !== "object") return false;
    const record = error as { type?: unknown; path?: unknown };
    return record.type === "NOT_FOUND"
      && Array.isArray(record.path)
      && record.path.length === 2
      && record.path[0] === "repository"
      && typeof record.path[1] === "string"
      && /^pr\d+$/.test(record.path[1]);
  };

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex]!;
    const includeDefaultBranch = chunkIndex === 0;
    const fields = chunk.map(([n]) => `pr${n}: pullRequest(number: ${n}) { number state headRefOid mergeCommit { oid } }`);
    const defaultBranchField = includeDefaultBranch
      ? "defaultBranchRef { target { ... on Commit { history(first: 32) { nodes { oid messageHeadline messageBody } } } } }"
      : "";
    const query = `query FactoryOutcomes($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { id ${fields.join("\n")}
        ${defaultBranchField}
      }
    }`;
    if (!active()) return { terminal: [], commits: [] };
    const raw = await request({ host, owner, repo: name, provider: "github" }, {
      graphql: true, path: "", body: { query, variables: { owner, name } },
    }) as { errors?: unknown[]; data?: { repository?: {
      id?: string; defaultBranchRef?: { target?: { history?: { nodes?: Array<{ oid?: string; messageHeadline?: string; messageBody?: string }> } } };
      [key: `pr${number}`]: { number: number; state: string; headRefOid?: string; mergeCommit?: { oid?: string } } | undefined;
    } } } | undefined;
    const repo = raw?.data?.repository;
    const fatalErrors = (raw?.errors ?? []).filter((error) => !isPerPrNotFound(error));
    if (!repo || fatalErrors.length > 0 || repo.id !== id) throw new Error("GitHub could not verify the tracked Factory outcomes.");
    for (const [number, run] of chunk) {
      const pr = repo[`pr${number}`];
      if (pr?.number !== number || !run.prUrl || (pr.state !== "MERGED" && pr.state !== "CLOSED")) continue;
      terminal.push({
        prNumber: number, title: run.title, url: run.prUrl, lifecycle: pr.state === "MERGED" ? "merged" : "closed",
        headOid: pr.headRefOid && isGitObjectId(pr.headRefOid) ? pr.headRefOid : undefined,
        mergeCommitOid: pr.mergeCommit?.oid && isGitObjectId(pr.mergeCommit.oid) ? pr.mergeCommit.oid : undefined,
      });
    }
    if (includeDefaultBranch) {
      for (const node of repo.defaultBranchRef?.target?.history?.nodes ?? []) {
        if (node?.oid && isGitObjectId(node.oid) && typeof node.messageHeadline === "string") {
          commits.push({ oid: node.oid, subject: node.messageHeadline.slice(0, 1024), body: node.messageBody?.slice(0, 8192) });
        }
      }
    }
  }
  return { terminal, commits };
}

export async function syncFactoryHeadlessInventory(
  projectKey: string, inventory: FactoryProjectProjection | undefined, active: () => boolean,
  runtime: Pick<FactoryAutopilotRuntime, "syncInventory" | "engine" | "readPolicy">,
  request: ForgeCiClient["requestGithub"],
  observeCommits: (input: Parameters<FactoryAutopilotPostMerge["observeMainCommits"]>[0]) => Promise<void>,
  checked?: () => void,
): Promise<void> {
  if (!active() || !inventory?.repository.id || inventory.inventory !== "observed") return;
  const repository = `${inventory.repository.owner}/${inventory.repository.name}`;
  const repositoryId = inventory.repository.id;
  let applied = false;
  const outOfScopePrNumbers = inventory.remotePullRequests?.map((pr) => pr.number);
  await runtime.syncInventory({
    action: "sync_inventory", projectKey,
    repository, repositoryId,
    pullRequests: factoryInventorySyncInputs(inventory.pullRequests),
    ...(inventory.viewerLogin ? { viewerLogin: inventory.viewerLogin } : {}),
    ...(outOfScopePrNumbers && outOfScopePrNumbers.length > 0 ? { outOfScopePrNumbers } : {}),
  }, active, () => { applied = true; });
  if (!active()) return;
  const runs = runtime.engine.listRuns(projectKey, 200);
  const { terminal, commits } = await readFactoryHeadlessOutcomes(inventory, runs, request, active);
  if (!active()) return;
  if (terminal.length) {
    const initialApplied = applied;
    applied = false;
    await runtime.syncInventory({
      action: "sync_inventory", projectKey,
      repository, repositoryId,
      pullRequests: terminal,
    }, active, () => { applied = initialApplied; });
  }
  const hasMergedRuns = terminal.some((pr) => pr.lifecycle === "merged")
    || runs.some((run) =>
      factoryRunMatchesRepository(run, repository, repositoryId)
      && (run.prLifecycle === "merged" || Boolean(run.postMerge))
      && !run.postMerge?.revertCommitOid);
  if (commits.length && hasMergedRuns && active()) {
    const mode = (await runtime.readPolicy(projectKey)).policy.autopilot.mode;
    if ((mode === "observe" || mode === "semi_auto") && active()) {
      await observeCommits({ projectKey, repository: { slug: repository, id: repositoryId }, commits, effectiveMode: mode, active });
    }
  }
  if (applied && active() && !inventory.truncated && runs.length < 200) checked?.();
}
