import type {
  StartReviewRequest,
  StartReviewResponse,
  SubmitThreadReplyRequest,
  SubmitThreadReplyResponse,
} from "@pwragent/shared/contracts/agent";
import { resolvePullRequestIdentity, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import type { FactoryLinkedThreadSummary } from "@pwragent/shared/factory-projection";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import { factoryPrActionPrompt, type FactoryPrActionKind, type FactoryPrState } from "./factory-pr-next-action";

export type SubmitPreparation = (request: SubmitThreadReplyRequest) => Promise<SubmitThreadReplyResponse>;
export type StartFactoryReview = (request: StartReviewRequest) => Promise<StartReviewResponse>;
export type FactoryThreadTarget = Pick<SubmitThreadReplyRequest, "backend" | "threadId" | "federationTarget">;

/** Parses a navigation thread URL into a local or federated submit target. */
export function parseFactoryThreadTarget(ref: string | undefined): FactoryThreadTarget | undefined {
  const link = ref ? parseThreadUrl(ref) : undefined;
  if (!link?.backend || link.profile) return undefined;
  return {
    backend: link.backend,
    threadId: link.threadId,
    ...(link.instanceId ? { federationTarget: { scope: "remote" as const, instanceId: link.instanceId } } : {}),
  };
}

/** Builds a navigation thread URL preserving any remote federation `instanceId`. */
export function factoryThreadTargetUrl(target: FactoryThreadTarget): string {
  return buildThreadUrl({
    backend: target.backend,
    threadId: target.threadId,
    ...(target.federationTarget?.scope === "remote" ? { instanceId: target.federationTarget.instanceId } : {}),
  });
}

/** Builds a navigation thread URL for a local or federated to-do card. */
export function threadTodoUrl(card: Pick<ThreadTodo, "backend" | "threadId" | "federationTarget" | "ownerKind">): string | undefined {
  if (card.ownerKind === "project") return undefined;
  return buildThreadUrl({
    backend: card.backend,
    threadId: card.threadId,
    ...(card.federationTarget?.scope === "remote" ? { instanceId: card.federationTarget.instanceId } : {}),
  });
}

export function isFactoryThreadOffline(thread: Pick<FactoryLinkedThreadSummary, "instanceId" | "peerStatus">): boolean {
  return Boolean(thread.instanceId && thread.peerStatus && thread.peerStatus !== "connected");
}

/**
 * Where preparing a PR sends it, said as the action: the thread that owns it
 * and the machine it runs on, with `running` when the message will queue
 * behind a live turn.
 */
export function formatFactoryThreadTargetLabel(
  thread: Pick<FactoryLinkedThreadSummary, "running" | "instanceId" | "instanceLabel" | "peerStatus">,
): string {
  const host = thread.instanceLabel ?? thread.instanceId;
  if (host && isFactoryThreadOffline(thread)) return `Offline · ${host}`;
  return `Its thread · ${host ?? "this machine"}${thread.running ? " · running" : ""}`;
}

/** The label for a PR Factory prepares in a new thread. */
export const FACTORY_NEW_THREAD_TARGET_LABEL = "New thread · new worktree";

export function attachedPrProjectKey(thread: NavigationThreadSummary, pr: PrSummary): string | undefined {
  const projectKey = thread.homeProject?.directoryKey ?? thread.checkoutProject?.key;
  if (projectKey) return projectKey;
  const directories = thread.linkedDirectories;
  const matching = directories.length === 1 ? directories : directories.filter((dir) => pr.linkedDirectoryPaths?.includes(dir.path));
  return matching.length === 1 ? classifyDirectory(matching[0]!).key : undefined;
}

export function canPrepareAttachedPr(pr: PrSummary): boolean {
  const { provider, org, repo, sourceRepository } = resolvePullRequestIdentity(pr);
  return provider === "github.com" && resolveLifecycleState(pr) === "open"
    && (!sourceRepository || (sourceRepository.org.toLowerCase() === org.toLowerCase()
      && sourceRepository.repo.toLowerCase() === repo.toLowerCase()));
}

/**
 * Where a Factory step goes: a thread that already owns the PR (on this
 * machine, or on a Federation peer named by `hostLabel`), or a new thread
 * Factory starts in a new worktree on this machine.
 */
export type FactoryDispatchTarget =
  | { kind: "thread"; hostLabel?: string }
  | { kind: "new_thread" };

export type FactoryDispatchEffectKind = "target" | "writes" | "read_only" | "outcome" | "never_merges";
export type FactoryDispatchEffectIcon = "thread" | "peer" | "new_thread" | "edits" | "read_only" | "todo" | "review" | "ban";
export type FactoryDispatchEffect = { kind: FactoryDispatchEffectKind; icon: FactoryDispatchEffectIcon; text: string };
export type FactoryDispatchCopy = { label: string; effects: FactoryDispatchEffect[] };

const NEVER_MERGES: FactoryDispatchEffect = { kind: "never_merges", icon: "ban", text: "Never merges" };

function dispatchTargetEffect(target: FactoryDispatchTarget): FactoryDispatchEffect {
  if (target.kind === "new_thread") {
    return { kind: "target", icon: "new_thread", text: "Starts a new thread · new worktree · this machine" };
  }
  return {
    kind: "target",
    icon: target.hostLabel ? "peer" : "thread",
    text: `Its thread · ${target.hostLabel ?? "this machine"}`,
  };
}

/**
 * The effect line for one next step: where it runs, whether the agent may
 * push, and that nothing merges. A managed review is PwrAgent's own and never
 * commits; every other step is a short message to the agent that owns the PR.
 */
export function factoryPrActionCopy(
  action: FactoryPrActionKind,
  label: string,
  target: FactoryDispatchTarget,
): FactoryDispatchCopy {
  if (action === "start_review") {
    return {
      label,
      effects: [
        dispatchTargetEffect(target),
        { kind: "read_only", icon: "review", text: "PwrAgent review · no commits" },
        { kind: "outcome", icon: "todo", text: "Findings land on its to-do card" },
        NEVER_MERGES,
      ],
    };
  }
  return {
    label,
    effects: [
      dispatchTargetEffect(target),
      { kind: "writes", icon: "edits", text: "May commit & push to the PR branch" },
      NEVER_MERGES,
    ],
  };
}

/** The label and effect line for sending several PRs their next step at once. */
export function factoryBatchDispatchCopy(
  steps: readonly { action: FactoryPrActionKind; target: FactoryDispatchTarget }[],
): FactoryDispatchCopy {
  const existing = steps.filter((step) => step.target.kind === "thread");
  const remote = existing.filter((step) => step.target.kind === "thread" && step.target.hostLabel).length;
  const created = steps.length - existing.length;
  const reviews = steps.filter((step) => step.action === "start_review").length;
  const where = [
    existing.length > 0
      ? `${existing.length} existing ${existing.length === 1 ? "thread" : "threads"}${remote > 0 ? ` (${remote} on ${remote === 1 ? "a peer" : "peers"})` : ""}`
      : "",
    created > 0 ? `${created} new ${created === 1 ? "thread · new worktree" : "threads · new worktrees"}` : "",
  ].filter(Boolean).join(" · ");
  return {
    label: `Send ${steps.length} next ${steps.length === 1 ? "step" : "steps"}`,
    effects: [
      ...(where ? [{ kind: "target" as const, icon: created > 0 && existing.length === 0 ? "new_thread" as const : "thread" as const, text: where }] : []),
      ...(reviews > 0 ? [{ kind: "outcome" as const, icon: "review" as const, text: `${reviews} PwrAgent ${reviews === 1 ? "review" : "reviews"}` }] : []),
      ...(reviews < steps.length ? [{ kind: "writes" as const, icon: "edits" as const, text: "May commit & push to PR branches" }] : []),
      NEVER_MERGES,
    ],
  };
}

export function formatFactoryError(cause: unknown, fallback: string): string {
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const stripped = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();
  return stripped || fallback;
}

/**
 * Sends a thread its next step for a PR: PwrAgent's own managed review for
 * `start_review`, otherwise the step's short message.
 */
export async function sendFactoryPrAction(params: {
  action: Exclude<FactoryPrActionKind, "start_thread" | "merge" | "mark_ready">;
  target: FactoryThreadTarget;
  prUrl: string;
  state: FactoryPrState;
  feedback?: string;
  submit?: SubmitPreparation;
  startReview?: StartFactoryReview;
}): Promise<{ queued: boolean }> {
  const { action, target } = params;
  if (action === "start_review") {
    if (!params.startReview) throw new Error("Managed review is not available here.");
    await params.startReview({
      backend: target.backend,
      threadId: target.threadId,
      ...(target.federationTarget ? { federationTarget: target.federationTarget } : {}),
      target: { type: "pullRequest", url: params.prUrl },
      delivery: "inline",
    });
    return { queued: false };
  }
  if (!params.submit) throw new Error("Messages cannot be sent from here.");
  const receipt = await params.submit({
    ...target,
    input: [{ type: "text", text: factoryPrActionPrompt(action, params.prUrl, params.state, params.feedback) }],
  });
  return { queued: receipt.queueStatus !== "started" };
}
