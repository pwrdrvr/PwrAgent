import type { SubmitThreadReplyRequest, SubmitThreadReplyResponse } from "@pwragent/shared/contracts/agent";
import { resolvePullRequestIdentity, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import type { FactoryLinkedThreadSummary } from "@pwragent/shared/factory-projection";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";

export type SubmitPreparation = (request: SubmitThreadReplyRequest) => Promise<SubmitThreadReplyResponse>;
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
export function threadTodoUrl(card: Pick<ThreadTodo, "backend" | "threadId" | "federationTarget">): string {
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
  return `Messages its thread · ${host ?? "this machine"}${thread.running ? " · running" : ""}`;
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

export function preparationMessage(prUrl: string, feedback?: string) {
  return [
    `Get ${prUrl} ready for my final merge decision. Leave the merge and any auto-merge enrollment to me.`,
    feedback?.trim() && `My feedback: ${feedback.trim()}`,
    "Attach this PR to this thread with attach_thread_pull_request. Verify the checkout, PR head and target before editing. Apply fixes to the existing PR branch. Address the feedback, run the required checks, obtain independent managed review and settle findings with update_review_item. Recheck the final revision's checks and review readiness in get_thread_status (if PwrAgent refuses a nested review during a review-fix turn and already credits the settled head, do not loop or block on that refusal).",
    "Run the advisory Factory first-party assessment (decisions_invoke with definition.preset=factory_pr_review_v1) on the final evidence. If no Decisions provider is configured or reachable, do not retry other providers or block the PR on provider setup — note that the advisory provider is unconfigured and provide your own concise risk, regression and missing-proof assessment in this thread.",
    "Wait for outstanding checks using durable waits. Check get_thread_status (prAutomation.reviewReadiness) and list_todos before raising cards: if PwrAgent already raised an open merge_pull_request offer for this PR head, do not duplicate it. Otherwise, when ready, raise one add_todo with a stable key and action.type=merge_pull_request for this PR URL (omit unchecked items so the merge action is unblocked). If required evidence is missing or you need my decision, raise one blocker to-do with a stable key instead. Report the PR, reviewed commit, check results, risk assessment and the specific decision I need to make.",
  ].filter(Boolean).join("\n\n");
}

export function assessmentMessage(prUrl: string) {
  return [
    `Review and assess ${prUrl} for me. Keep this pass read-only and leave fixes and the final merge decision to me.`,
    "Check the latest head and target. Reuse an independent managed review if it covers this revision, or obtain a new one. Inspect post-review CI and compare the evidence to the intended outcome.",
    "Run decisions_invoke with definition.preset=factory_pr_review_v1 on that evidence; if no Decisions provider is configured or reachable, do not retry other providers or block on provider setup — note it and give your own concise risk assessment. Report the reviewed commit, findings, required checks, regression risk and missing proof in this thread. Raise one project to-do with a stable key only if there is a specific decision or follow-up for me.",
  ].join("\n\n");
}

/** The two agent actions Factory can send for a pull request. */
export type FactoryDispatchAction = "prepare" | "assess";

/**
 * Where a Factory action goes: a thread that already owns the PR (on this
 * machine, or on a Federation peer named by `hostLabel`), or a new thread
 * Factory starts in a new worktree on this machine. `self` is the thread the
 * operator is looking at (its PR hover card).
 */
export type FactoryDispatchTarget =
  | { kind: "thread"; hostLabel?: string; self?: boolean }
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
    text: `${target.self ? "Messages this thread" : "Messages its thread"} · ${target.hostLabel ?? "this machine"}`,
  };
}

/**
 * The button label and effect line for one action. The effects restate what
 * `preparationMessage` and `assessmentMessage` tell the agent — where the
 * message goes, whether the agent may push, what it leaves behind — and that
 * neither ever merges. Tests hold the two in step.
 */
export function factoryDispatchCopy(action: FactoryDispatchAction, target: FactoryDispatchTarget): FactoryDispatchCopy {
  const where = target.kind === "new_thread"
    ? "in new thread"
    : target.self ? "in this thread" : target.hostLabel ? `on ${target.hostLabel}` : "in thread";
  if (action === "prepare") {
    return {
      label: `Make merge-ready ${where}`,
      effects: [
        dispatchTargetEffect(target),
        { kind: "writes", icon: "edits", text: "May commit & push to the PR branch" },
        { kind: "outcome", icon: "todo", text: "Raises a merge to-do" },
        NEVER_MERGES,
      ],
    };
  }
  return {
    label: `Read-only review ${where}`,
    effects: [
      dispatchTargetEffect(target),
      { kind: "read_only", icon: "read_only", text: "Read-only · no commits" },
      { kind: "outcome", icon: "review", text: "Reports risk in the thread" },
      NEVER_MERGES,
    ],
  };
}

/**
 * Reading a PR's checks and landing risk from Factory evidence, on this
 * machine. No agent runs and nothing changes.
 */
export const FACTORY_INSPECT_COPY: FactoryDispatchCopy = {
  label: "Read checks & risk here",
  effects: [
    { kind: "read_only", icon: "read_only", text: "No agent · reads Factory evidence" },
    { kind: "never_merges", icon: "ban", text: "Changes nothing" },
  ],
};

/** The label and effect line for preparing several PRs at once. */
export function factoryBatchDispatchCopy(targets: readonly FactoryDispatchTarget[]): FactoryDispatchCopy {
  const existing = targets.filter((target) => target.kind === "thread");
  const remote = existing.filter((target) => target.kind === "thread" && target.hostLabel).length;
  const created = targets.length - existing.length;
  const where = [
    existing.length > 0
      ? `${existing.length} existing ${existing.length === 1 ? "thread" : "threads"}${remote > 0 ? ` (${remote} on ${remote === 1 ? "a peer" : "peers"})` : ""}`
      : "",
    created > 0 ? `${created} new ${created === 1 ? "thread · new worktree" : "threads · new worktrees"}` : "",
  ].filter(Boolean).join(" · ");
  return {
    label: `Make ${targets.length} merge-ready`,
    effects: [
      ...(where ? [{ kind: "target" as const, icon: created > 0 && existing.length === 0 ? "new_thread" as const : "thread" as const, text: where }] : []),
      { kind: "writes", icon: "edits", text: "May commit & push to PR branches" },
      { kind: "outcome", icon: "todo", text: "Raises merge to-dos" },
      NEVER_MERGES,
    ],
  };
}

export function formatFactoryError(cause: unknown, fallback: string): string {
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const stripped = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();
  return stripped || fallback;
}

export function prepareForFinalMerge(
  submit: SubmitPreparation,
  target: Pick<SubmitThreadReplyRequest, "backend" | "threadId" | "federationTarget">,
  prUrl: string,
  feedback?: string,
) {
  return submit({ ...target, input: [{ type: "text", text: preparationMessage(prUrl, feedback) }] });
}
