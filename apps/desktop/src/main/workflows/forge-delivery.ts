import { createHash } from "node:crypto";
import { buildPullRequestStatusKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { workflowCheck, type WorkflowGraph, type WorkflowData } from "@pwragent/shared/workflow-graph";
import { workflowForgeInputType, type WorkflowForgeMatch } from "@pwragent/shared/workflow-setup";
import type { WorkflowForgeContext } from "@pwragent/owner-core/workflow-graph-engine";

export type ForgeFeedbackItem = { kind: "comment" | "inline" | "review"; commentId: number; revision: string };
export type ForgeDelivery = {
  pr: PrSummary;
  context: WorkflowForgeContext;
  match: WorkflowForgeMatch;
  canAdmit: () => Promise<boolean>;
  feedback?: ForgeFeedbackItem;
};

export function sameSelection(current: WorkflowForgeMatch | undefined, next: WorkflowForgeMatch): boolean {
  return current?.actor.backend === next.actor.backend && current.actor.threadId === next.actor.threadId
    && current.binding.event === next.binding.event && current.slug === next.slug
    && current.version === next.version && current.revision === next.revision;
}

export function forgeFingerprint({ context, pr, feedback }: ForgeDelivery) {
  const { event, prKey } = context;
  const head = pr.headSha?.trim().toLowerCase();
  workflowCheck(prKey === buildPullRequestStatusKey(pr), "Forge repository");
  if (event === "pr-review") workflowCheck(feedback?.revision, "review revision");
  if (event === "ci-failure" || event === "merge-conflict") workflowCheck(head, "Forge head");
  const evidence = event === "pr-review" ? [feedback!.kind, feedback!.commentId, feedback!.revision]
    : event === "merge-conflict" ? [head, pr.baseRefName?.replace(/^refs\/heads\//, ""), pr.baseSha?.toLowerCase()]
      : event === "ci-failure" ? [head] : [];
  return createHash("sha256").update(JSON.stringify([event, prKey, ...evidence])).digest("hex");
}

/** Bind declared fields only. Project selection and PR identity never come from user input. */
export function forgeInput(graph: WorkflowGraph, { pr, context, match, feedback }: ForgeDelivery) {
  const { binding, values } = match;
  const dynamic: WorkflowData = {
    prKey: context.prKey, project: context.project, url: pr.url, number: pr.number,
    headSha: pr.headSha, branch: pr.headRefName, baseRefName: pr.baseRefName, baseSha: pr.baseSha,
    kind: feedback?.kind ?? context.event, commentId: feedback?.commentId,
    continuation: values.continuation ?? graph.setup?.continuation?.default ?? "",
  };
  const input: WorkflowData = {};
  for (const [key, type] of Object.entries(graph.inputs)) {
    const source = workflowForgeInputType(key) ? dynamic : binding.input;
    const value = source[key];
    workflowCheck(Object.hasOwn(source, key) && value != null
      && (Array.isArray(value) ? "array" : typeof value) === type, "missing Forge input " + key);
    input[key] = value;
  }
  return input;
}

// Selection can change at every async boundary. The final check and first
// checkpoint share the same immediate transaction in WorkflowGraphStore.
export async function deliverForge<T>(
  event: ForgeDelivery,
  ports: {
    select: () => WorkflowForgeMatch | undefined;
    authorize: () => Promise<void>;
    prior: (key: string) => string | undefined;
    claim: (key: string, current: () => boolean) => T | undefined;
  },
) {
  const key = forgeFingerprint(event);
  const current = () => sameSelection(ports.select(), event.match);
  if (!current() || ports.prior(key)) return;
  await ports.authorize();
  if (!current() || !await event.canAdmit()) return;
  return ports.claim(key, current);
}
