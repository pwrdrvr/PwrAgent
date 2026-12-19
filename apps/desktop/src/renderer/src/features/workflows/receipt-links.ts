import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowPrRun, WorkflowReceipt, WorkflowRunInfo } from "@pwragent/shared/workflow-setup";

export type ReceiptStep = NonNullable<WorkflowReceipt["steps"]>[number] & {
  attempt?: number;
  retryOfSeq?: number;
  retryAt?: number;
};

export function linkedRun(rows: WorkflowPrRun[], head?: string) {
  const candidates = head ? rows.filter(row => row.headSha?.toLowerCase() === head.toLowerCase()) : rows;
  // Multiple Agents can react to the same commit. Require an explicit choice.
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function originLinks(run: WorkflowRunInfo) {
  // Only canonical owner status keys. Never use a URL from an input,
  // preview, step output or the viewer's currently selected repository.
  const match = /^([a-z\d.-]+)\/([\w.-]+(?:\/[\w.-]+)+)#([1-9]\d*)$/.exec(run.prKey ?? "");
  if (!match || match[2]!.split("/").some(part => part === "." || part === "..")) return;
  const provider = run.forgeProvider ?? (match[1] === "gitlab.com" ? "gitlab" : match[1] === "github.com" ? "github" : undefined);
  if (!provider || !match[1]!.split(".").every(part => part && !part.startsWith("-") && !part.endsWith("-"))) return;
  // Status keys discard ports. Use the owner-admitted authority, and
  // decline legacy self-hosted destinations without a recorded authority.
  const host = run.forgeHost?.toLowerCase() ?? (match[1] === provider + ".com" ? match[1] : undefined);
  const authority = /^([a-z\d.-]+)(?::([1-9]\d{0,4}))?$/.exec(host ?? "");
  if (!authority || authority[1] !== match[1] || Number(authority[2]) > 65535) return;
  const gitlab = provider === "gitlab";
  const root = "https://" + host + "/" + match[2] + (gitlab ? "/-/" : "/");
  return {
    pr: root + (gitlab ? "merge_requests/" : "pull/") + match[3],
    head: run.headSha && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(run.headSha)
      ? root + "commit/" + run.headSha : undefined,
  };
}

export function groupVisits(steps: ReceiptStep[]) {
  const groups = new Map<string, ReceiptStep[]>();
  for (const step of steps) {
    // Legacy steps without a visit counter can't be coalesced by node.
    const key = JSON.stringify([step.slug, step.version, step.node, step.iteration ?? null, step.iteration ? null : step.seq]);
    const visits = groups.get(key);
    if (visits) visits.push(step);
    else groups.set(key, [step]);
  }
  return [...groups.values()];
}

export async function readRunPage(
  id: string, slug: string, detail: Promise<unknown>, definition: (version: number) => Promise<unknown>,
  current: () => boolean,
) {
  const receipt = await detail as WorkflowReceipt;
  if (!current()) return;
  const run = receipt.runs[0];
  if (!run || run.id !== id || run.slug !== slug || !Number.isSafeInteger(run.version) || run.version < 1) {
    throw new Error("The selected run is unavailable.");
  }
  const graph = await definition(run.version) as WorkflowGraph;
  if (!current()) return;
  if (graph.slug !== slug || graph.version !== run.version) throw new Error("The pinned definition is unavailable.");
  return { receipt, graph };
}
