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
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";

/**
 * What a sidebar PR card needs to merge its PR. The merge runs in main and
 * may outlive the card (the pointer leaves, the card closes), so the result
 * is reported here, as a toast, not by the card.
 */
export type PullRequestMergeService = {
  api: DesktopApi;
  /** Resolves `true` once the PR merged or joined its queue. */
  merge: (request: {
    thread: ThreadPullRequestMergeTarget;
    pr: PrSummary;
    method: ThreadTodoMergeMethod;
    rememberMethod: boolean;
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
export function threadPullRequestMergeTarget(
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
  thread: Pick<NavigationThreadSummary, "source" | "id" | "federation"> | undefined,
): { thread: ThreadPullRequestMergeTarget; service: PullRequestMergeService } | undefined {
  const service = usePullRequestMergeService();
  const target = service && thread ? threadPullRequestMergeTarget(thread) : undefined;
  // Keyed on the route, not the thread's federation object, which a
  // navigation snapshot rebuilds with equal content: memoized chips keep
  // bailing out.
  const owner = target?.federationTarget?.scope === "remote" ? target.federationTarget.instanceId : undefined;
  const routed = target !== undefined;
  const source = thread?.source;
  const id = thread?.id;
  return useMemo(() => service && routed && source && id
    ? {
        thread: {
          backend: source,
          threadId: id,
          ...(owner ? { federationTarget: { scope: "remote" as const, instanceId: owner } } : {}),
        },
        service,
      }
    : undefined, [service, routed, owner, source, id]);
}

export function PullRequestMergeProvider(props: {
  /** Omitted where PR cards must not merge. */
  desktopApi: DesktopApi | undefined;
  showNotice: (notice: AppNoticeToastNotice) => void;
  children: ReactNode;
}) {
  const { desktopApi, showNotice } = props;
  const merge = useCallback<PullRequestMergeService["merge"]>(async ({ thread, pr, method, rememberMethod, mergeOpenLayersBelow }) => {
    const label = `#${pr.number}`;
    // The toast names the thread and the PR as chips that open them; their
    // titles come with the chips' hover cards and the copied notice.
    const subjects = {
      threadLink: {
        backend: thread.backend,
        threadId: thread.threadId,
        // The chip shows the thread's loaded title in place of its id.
        title: thread.threadId,
        ...(thread.federationTarget?.scope === "remote" ? { instanceId: thread.federationTarget.instanceId } : {}),
      },
      pullRequest: pr,
    };
    try {
      if (!desktopApi?.mergeThreadPullRequest) throw new Error("Merging is not available in this window.");
      const result = await desktopApi.mergeThreadPullRequest({
        ...thread, url: pr.url, method, rememberMethod,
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
