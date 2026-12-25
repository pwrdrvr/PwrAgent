import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type {
  NavigationThreadSummary,
  PrSummary,
  ThreadPullRequestMergeTarget,
} from "@pwragent/shared/contracts/navigation";
import { resolvePullRequestMergeRoute } from "@pwragent/shared/pull-request-merge-offer";
import type { ThreadTodoMergeMethod } from "@pwragent/shared/contracts/thread-todos";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { ipcErrorMessage } from "../../lib/open-path-failure";
import { captureThreadTitleGeneration } from "../../lib/thread-link-rows";
import type { ResolvedThreadLink } from "../../lib/thread-links";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";

export type PullRequestMergeSubject = {
  thread: ThreadPullRequestMergeTarget;
  /** Display metadata captured with the PR, for a thread outside the loaded navigation rows. */
  threadLink?: Pick<ResolvedThreadLink, "title" | "titleSource" | "titleOrigin" | "instanceLabel"> | undefined;
};

export type PrCardMerge = PullRequestMergeSubject & { service: PullRequestMergeService };

/**
 * What a sidebar PR card needs to merge its PR. The merge runs in main and
 * may outlive the card (the pointer leaves, the card closes), so the result
 * is reported here, as a toast, not by the card.
 */
export type PullRequestMergeService = {
  api: DesktopApi;
  /** Resolves `true` once the PR merged or joined its queue. */
  merge: (request: PullRequestMergeSubject & {
    pr: PrSummary;
    method: ThreadTodoMergeMethod;
    rememberMethod: boolean;
    /** Operator explicitly chose to bypass branch protection / required checks when permitted. */
    bypassChecks?: boolean;
    /** The open lower layers of the PR's GitHub stack the operator chose to merge with it. */
    mergeOpenLayersBelow?: number[];
  }) => Promise<boolean>;
};

const PullRequestMergeContext = createContext<PullRequestMergeService | undefined>(undefined);

/**
 * The thread a PR card merges from, or undefined when it offers no merge. A
 * peer's thread names its owner, which runs the merge; see
 * `resolvePullRequestMergeRoute`.
 */
function threadPullRequestMergeTarget(
  thread: Pick<NavigationThreadSummary, "source" | "id" | "federation">,
): ThreadPullRequestMergeTarget | undefined {
  const route = resolvePullRequestMergeRoute({
    ...(thread.federation ? { federation: thread.federation } : {}),
    viewerWindow: isFederationViewerWindow(),
  });
  if (route.kind === "none") return undefined;
  return {
    backend: thread.source,
    threadId: thread.id,
    ...(route.kind === "owner" ? { federationTarget: route.target } : {}),
  };
}

/** Undefined where the desktop API cannot merge. */
export function usePullRequestMergeService(): PullRequestMergeService | undefined {
  return useContext(PullRequestMergeContext);
}

/**
 * What lets a PR card merge one of `thread`'s attached PRs: the sidebar row,
 * the Pull Requests panel, and the thread's own transcript all offer the
 * same merge through this. A thread another PwrAgent owns merges there, with
 * its own holds, when that owner accepts the request. Main refuses a PR the
 * thread does not have attached, so callers pass this only to those chips.
 */
export function useThreadPullRequestMerge(
  thread: Pick<NavigationThreadSummary, "source" | "id" | "title" | "titleSource" | "federation"> | undefined,
): PrCardMerge | undefined {
  const service = usePullRequestMergeService();
  const target = service && thread ? threadPullRequestMergeTarget(thread) : undefined;
  // Fresh navigation snapshots with the same route and display fields can reuse the chip props.
  const owner = target?.federationTarget?.scope === "remote" ? target.federationTarget.instanceId : undefined;
  const routed = target !== undefined;
  const source = thread?.source;
  const id = thread?.id;
  const title = thread?.title;
  const titleSource = thread?.titleSource;
  const instanceLabel = owner ? thread?.federation?.instanceLabel : undefined;
  return useMemo(() => service && routed && source && id
    ? {
        thread: {
          backend: source,
          threadId: id,
          ...(owner ? { federationTarget: { scope: "remote" as const, instanceId: owner } } : {}),
        },
        threadLink: {
          title: title ?? id,
          ...(titleSource ? { titleSource } : {}),
          ...(title?.trim() && (titleSource === "explicit" || titleSource === "derived")
            ? { titleOrigin: "owner" as const } : {}),
          ...(instanceLabel ? { instanceLabel } : {}),
        },
        service,
      }
    : undefined, [service, routed, owner, source, id, title, titleSource, instanceLabel]);
}

export function PullRequestMergeProvider(props: {
  /** Omitted where PR cards must not merge. */
  desktopApi: DesktopApi | undefined;
  showNotice: (notice: AppNoticeToastNotice) => void;
  children: ReactNode;
}) {
  const { desktopApi, showNotice } = props;
  const merge = useCallback<PullRequestMergeService["merge"]>(async ({ thread, threadLink, pr, method, rememberMethod, bypassChecks, mergeOpenLayersBelow }) => {
    const label = `#${pr.number}`;
    // The toast names the thread and the PR as chips that open them; their
    // titles come with the chips' hover cards and the copied notice.
    const subjects = {
      threadLink: {
        ...(threadLink ?? { title: thread.threadId }),
        ...(threadLink?.titleOrigin === "owner" ? { titleCaptureGeneration: captureThreadTitleGeneration() } : {}),
        backend: thread.backend,
        threadId: thread.threadId,
        ...(thread.federationTarget?.scope === "remote" ? { instanceId: thread.federationTarget.instanceId } : {}),
      },
      pullRequest: pr,
    };
    try {
      if (!desktopApi?.mergeThreadPullRequest) throw new Error("Merging is not available in this window.");
      const result = await desktopApi.mergeThreadPullRequest({
        ...thread, url: pr.url, method, rememberMethod,
        ...(bypassChecks ? { bypassChecks: true } : {}),
        // A peer's owner takes no choice of lower layers; only a local merge sends one.
        ...(mergeOpenLayersBelow?.length && thread.federationTarget?.scope !== "remote" ? { mergeOpenLayersBelow } : {}),
      });
      showNotice({
        id: `pr-card-merge:${pr.url}`,
        tone: "success",
        autoDismiss: true,
        title: result.summary,
        message: pr.title?.trim() || `${pr.org}/${pr.repo}`,
        ...subjects,
      });
      return true;
    } catch (error) {
      showNotice({
        id: `pr-card-merge:${pr.url}`,
        tone: "error",
        autoDismiss: false,
        title: `Could not merge ${label}`,
        message: ipcErrorMessage(error),
        ...subjects,
      });
      return false;
    }
  }, [desktopApi, showNotice]);
  const value = useMemo(() => desktopApi?.mergeThreadPullRequest && desktopApi.readThreadPullRequestMerge
    ? { api: desktopApi, merge }
    : undefined, [desktopApi, merge]);
  return (
    <PullRequestMergeContext.Provider value={value}>
      {props.children}
    </PullRequestMergeContext.Provider>
  );
}
