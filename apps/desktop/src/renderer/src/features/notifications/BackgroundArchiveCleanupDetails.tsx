import type { BackgroundCleanupOutcome, BackgroundCleanupThread } from "../../lib/background-archive-cleanup-types";
import { useThreadLinks, type ResolvedThreadLink } from "../../lib/thread-links";
import { ThreadChip } from "../thread-detail/ThreadChip";

function CleanupThread({ thread }: { thread: BackgroundCleanupThread }) {
  const links = useThreadLinks();
  const resolved = thread.ref.backend ? links?.resolve(thread.ref) : undefined;
  const backend = thread.ref.backend ?? resolved?.backend;
  const resolvedTitle = resolved?.title?.trim();
  const title = (resolvedTitle && resolvedTitle !== thread.ref.threadId ? resolvedTitle : undefined) || thread.title || "Unknown thread";
  if (!backend) return <span className="chip background-cleanup__unknown">Unknown thread</span>;
  const link: ResolvedThreadLink = {
    ...thread.ref, backend, title,
    titleSource: title === "Unknown thread" ? "fallback" : "explicit",
  };
  return <ThreadChip link={link} fallbackLabel={title} onOpen={(target) => links?.show(target)} />;
}

const SHARED_WORKTREE_REASON = /^Worktree is still used by (?:another active thread|other active threads): /;
const UNKNOWN_WORKSPACE_REASON = /^Worktree kept because (?:another active thread has an unknown workspace|other active threads have unknown workspaces): /;
const MIXED_UNKNOWN_WORKSPACE_SUFFIX = /; (?:another active thread has an unknown workspace|other active threads have unknown workspaces): /;

function compactBlockerPresentation(outcome: BackgroundCleanupOutcome): { reason: string; label: "Used by" | "Blocked by" } {
  if (!outcome.blockerCount) return { reason: outcome.reason, label: "Blocked by" };
  if (SHARED_WORKTREE_REASON.test(outcome.reason)) {
    if (MIXED_UNKNOWN_WORKSPACE_SUFFIX.test(outcome.reason)) {
      const pluralUnknown = outcome.reason.includes("; other active threads have unknown workspaces:");
      return {
        reason: pluralUnknown
          ? "Worktree is still used by active threads, and other active threads have unknown workspaces."
          : "Worktree is still used by active threads, and another active thread has an unknown workspace.",
        label: "Blocked by",
      };
    }
    return { reason: "Worktree is still used by active threads.", label: "Used by" };
  }
  if (UNKNOWN_WORKSPACE_REASON.test(outcome.reason)) {
    return {
      reason: outcome.blockerCount === 1
        ? "Worktree kept because an active thread has an unknown workspace."
        : "Worktree kept because active threads have unknown workspaces.",
      label: "Blocked by",
    };
  }
  return { reason: outcome.reason, label: "Blocked by" };
}

/** The compact view and Copy are projections of the same retained outcomes. */
export function BackgroundArchiveCleanupDetails({ outcomes }: { outcomes: readonly BackgroundCleanupOutcome[] }) {
  return <div className="background-cleanup">
    {(["failed", "kept"] as const).map((kind) => {
      const group = outcomes.filter((outcome) => outcome.kind === kind);
      if (!group.length) return null;
      return <section key={kind} aria-label={kind === "failed" ? "Failed cleanup" : "Kept worktrees"}>
        <p className="background-cleanup__heading">{kind === "failed" ? "Failed" : "Kept"}</p>
        {group.map((outcome, index) => {
          const presentation = compactBlockerPresentation(outcome);
          return <div className="background-cleanup__outcome" data-kind={kind} key={index}>
            <p className="background-cleanup__reason">{presentation.reason}</p>
            <p className="background-cleanup__path">{outcome.worktreePath ?? "Worktree path unavailable"}</p>
            {outcome.repositoryPath ? <p className="background-cleanup__path">Missing repository: {outcome.repositoryPath}</p> : null}
            <div className="background-cleanup__threads">
              <span>Thread</span><CleanupThread thread={outcome.source} />
            </div>
            {outcome.blockers.length ? <div className="background-cleanup__threads">
              <span>{presentation.label}</span>
              {outcome.blockers.slice(0, 3).map((thread, blockerIndex) => <CleanupThread thread={thread} key={blockerIndex} />)}
            </div> : null}
            {outcome.blockerCount > 3 ? <p className="background-cleanup__more">
              {outcome.blockerCount - 3} more blocking threads not shown. Copy includes {outcome.blockers.length} retained references.
            </p> : null}
            {outcome.textTruncated || outcome.blockerCount > outcome.blockers.length ? <p className="background-cleanup__more">
              Some outcome details were truncated at the storage limit; Copy states what was omitted.
            </p> : null}
          </div>;
        })}
      </section>;
    })}
  </div>;
}
