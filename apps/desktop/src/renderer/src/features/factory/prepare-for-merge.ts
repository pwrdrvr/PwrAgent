import type { SubmitThreadReplyRequest, SubmitThreadReplyResponse } from "@pwragent/shared/contracts/agent";
import { resolvePullRequestIdentity, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";

export type SubmitPreparation = (request: SubmitThreadReplyRequest) => Promise<SubmitThreadReplyResponse>;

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
    "Attach this PR to this thread with attach_thread_pull_request. Verify the checkout, PR head and target before editing. Apply fixes to the existing PR branch. Address the feedback, run the required checks, obtain independent managed review and resolve findings. Recheck the final revision after any fixes.",
    "Use the Factory first-party assessment (decisions_invoke with factory_pr_review_v1) on the final evidence. Identify regression risks, post-review checks and missing proof. Respect project policy, holds and human approval gates.",
    "Wait for outstanding checks using durable waits. When ready, use add_todo with a merge_pull_request action for this PR URL. If required evidence is missing or you need my input, raise a blocker to-do instead. Include the PR, reviewed commit, check results, risk assessment and the specific decision I need to make.",
  ].filter(Boolean).join("\n\n");
}

export function assessmentMessage(prUrl: string) {
  return [
    `Review and assess ${prUrl} for me. Keep this pass read-only and leave fixes and the final merge decision to me.`,
    "Check the latest head and target. Reuse an independent managed review if it covers this revision, or obtain a new one. Inspect post-review CI and compare the evidence to the intended outcome.",
    "Run decisions_invoke with definition.preset=factory_pr_review_v1 on that evidence. Report the reviewed commit, findings, required checks, regression risk and missing proof in this thread. Raise a project to-do with the specific decision or follow-up.",
  ].join("\n\n");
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
