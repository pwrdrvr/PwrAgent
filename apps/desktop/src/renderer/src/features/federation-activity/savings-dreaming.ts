import {
  dreamingScheduleSummary, type DreamingActor, type DreamingEvaluation, type DreamingResult,
} from "@pwragent/shared/automation-savings";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { isRepeatedCorrection } from "@pwragent/shared/dreaming-corrections";

export const DREAMING_CARD_KEY_PREFIX = "dreaming-";
/** The most one run sets aside for classification. A reserve, not a billing cap. */
export const DREAMING_RESERVE_USD = 0.008;
export const DREAMING_EVALUATION_DAYS = 7;
const dayMs = 86_400_000;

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
  reviewOnly?: boolean;
  reviewHint?: string;
  file?: string;
};

/**
 * Reads a Dreaming to-do card. The workflow titles each card
 * "Review <tool> for <slug>" and writes "<evidence> Test this draft with
 * <tool> <JSON>" into its detail. A draft too long for the detail limit goes
 * only into the send_message prompt's first line, and the detail keeps the
 * evidence alone.
 */
export function dreamingProposal(todo: ThreadTodo): DreamingProposal | undefined {
  if (todo.status !== "open" || !todo.key) return undefined;
  if (/^reflection-[a-f0-9]{16}$/.test(todo.key) && !todo.action) {
    const [evidence, ...draft] = (todo.detail ?? "").split("\n");
    return { id: todo.id, kind: "Guidance", slug: todo.title, reviewOnly: true,
      evidence, draft: draft.join("\n") || undefined };
  }
  if (/^correction-[a-f0-9]{64}$/.test(todo.key) && !todo.action) {
    const detail = todo.detail ?? "";
    const split = detail.indexOf("\n\n--- ");
    const draft = split < 0 ? undefined : detail.slice(split + 2);
    // Legacy cards append "Threads backend/id, …" and action instructions.
    // The owner now puts numerical comparisons and project totals before these.
    const evidence = (split < 0 ? detail : detail.slice(0, split))
      .split(/^(?:Threads\b|Review only\b|Sources?\b|Citations?\b).*$/im, 1)[0]?.trim();
    const file = draft?.match(/^\+\+\+ b\/(.+)$/m)?.[1];
    const rule = draft?.trimEnd().split("\n").at(-1)?.replace(/^\+(?:- )?/, "").replaceAll("**", "");
    const target = todo.title.match(/^Review (.+?) · /)?.[1];
    return {
      id: todo.id, kind: target ? target[0]!.toUpperCase() + target.slice(1) : "Correction",
      slug: rule || todo.title, reviewOnly: true, file, draft, evidence,
      reviewHint: !draft && isRepeatedCorrection(todo.title, detail)
        ? "Check whether the Agent loaded this rule for the affected runs." : undefined,
    };
  }
  if (!todo.key.startsWith(DREAMING_CARD_KEY_PREFIX)) return undefined;
  const match = /^Review (.+) for (\S+)$/.exec(todo.title);
  const kind = match ? proposalKinds.get(match[1]!) : undefined;
  const marker = " Test this draft with ";
  const prompt = todo.action?.type === "send_message" ? todo.action.prompt.split("\n", 1)[0]! : "";
  const detail = !todo.detail?.includes(marker) && prompt.includes(marker) ? prompt : todo.detail ?? "";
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

export const dreamingActorKey = (actor: DreamingActor) => actor.backend + ":" + actor.threadId;

/**
 * The thread Dreaming runs in. A schedule pins it, so manual and scheduled
 * runs leave their proposals in one thread; otherwise the operator's choice,
 * then the thread of the last run.
 */
export function dreamingActor(input: {
  schedule?: DreamingActor;
  chosen?: DreamingActor;
  last?: DreamingActor;
}): DreamingActor | undefined {
  const actor = input.schedule ?? input.chosen ?? input.last;
  return actor && { backend: actor.backend, threadId: actor.threadId };
}

/** Workflow and automation run states that have not finished. */
const activeStatuses = new Set(["pending", "queued", "running", "waiting", "approval"]);

export type DreamingRunBlock =
  | { reason: "agent" }
  | { reason: "running" }
  | { reason: "cooldown"; until: number };

/** Why Run now is unavailable, or undefined when it can start. */
export function dreamingRunBlock(input: {
  now: number;
  actor?: DreamingActor;
  last?: DreamingResult["last"];
  nextAllowedAt?: number;
}): DreamingRunBlock | undefined {
  if (!input.actor) return { reason: "agent" };
  if (input.last && activeStatuses.has(input.last.status)) return { reason: "running" };
  if (input.nextAllowedAt !== undefined && input.now < input.nextAllowedAt) {
    return { reason: "cooldown", until: input.nextAllowedAt };
  }
  return undefined;
}

const statusLabels: Record<string, string> = {
  pending: "Queued", queued: "Queued", running: "Running", waiting: "Running", approval: "Waiting for approval",
  completed: "Succeeded", succeeded: "Succeeded", failed: "Failed", cancelled: "Cancelled", skipped: "Skipped",
};

export function dreamingStatusLabel(status: string): string {
  const label = statusLabels[status] ?? status.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export { dreamingFailed } from "@pwragent/shared/automation-savings";

/**
 * How a finished run ended. "review_ready" can still leave zero cards, so the
 * label follows the open proposals rather than the exit alone.
 */
export function dreamingExitLabel(exit: string, proposals: number): string {
  if (exit === "review_ready") return proposals > 0 ? "Proposals ready for review" : "No new proposals";
  if (exit === "no_waste") return "No recurring spend worth replacing";
  const label = exit.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** The schedule fields the Savings view shows, from a mutation response. */
export const dreamingSchedule = dreamingScheduleSummary;

/** Whole days left in an evaluation's 7-day after window, 0 once it closes. */
export function evaluationDaysLeft(evaluation: Pick<DreamingEvaluation, "startedAt">, now: number): number {
  const left = Math.ceil((evaluation.startedAt + DREAMING_EVALUATION_DAYS * dayMs - now) / dayMs);
  return Math.max(0, Math.min(DREAMING_EVALUATION_DAYS, left));
}

/** Percent change of the per-run metric, when there is an after value to compare. */
export function evaluationChangePct(evaluation: Pick<DreamingEvaluation, "before" | "after">): number | undefined {
  const { before, after } = evaluation;
  return after === undefined || before <= 0 ? undefined : (after - before) / before * 100;
}

/** The evaluation started from a proposal, if the operator tracked it. */
export function proposalEvaluation(
  proposal: DreamingProposal,
  evaluations: readonly DreamingEvaluation[],
): DreamingEvaluation | undefined {
  return evaluations.find((evaluation) => evaluation.id === proposal.id);
}

/** Share of sampled turns with a failure, error or retry. Already on a 0–100 scale. */
export function isFailureShare(metric: string) {
  return metric === "failurePct";
}

export function failurePercent(value: number) {
  return Number(value.toFixed(1)) + "%";
}
