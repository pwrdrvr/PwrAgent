import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";

export const DREAMING_CARD_KEY_PREFIX = "dreaming-";

const proposalKinds = new Map([
  ["script test", "Script"],
  ["routing rule test", "Routing rule"],
  ["workflow validate", "Workflow change"],
]);

export type DreamingProposal = {
  id: string;
  kind: string;
  slug: string;
  evidence?: string;
  draft?: string;
};

/**
 * Reads a Dreaming to-do card. The workflow titles each card
 * "Review <tool> for <slug>" and starts its detail with the evidence, then
 * " Test this draft with …".
 */
export function dreamingProposal(todo: ThreadTodo): DreamingProposal | undefined {
  if (todo.status !== "open" || !todo.key?.startsWith(DREAMING_CARD_KEY_PREFIX)) return undefined;
  const match = /^Review (.+) for (\S+)$/.exec(todo.title);
  const kind = match ? proposalKinds.get(match[1]!) : undefined;
  const marker = " Test this draft with ";
  const detail = todo.detail ?? "";
  const split = detail.indexOf(marker);
  const evidence = (split < 0 ? detail : detail.slice(0, split)).replace(/\.$/, "").trim();
  return {
    id: todo.id,
    kind: kind ?? "Proposal",
    slug: kind ? match![2]! : todo.title,
    evidence: evidence || undefined,
    draft: split < 0 ? undefined : detail.slice(split + marker.length),
  };
}

export function dreamingProposals(todos: readonly ThreadTodo[]): DreamingProposal[] {
  return todos.flatMap((todo) => dreamingProposal(todo) ?? []);
}
