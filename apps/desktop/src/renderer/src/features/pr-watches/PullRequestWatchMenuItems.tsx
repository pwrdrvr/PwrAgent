import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildPullRequestStatusKey, pullRequestMatchesRepositoryKey } from "@pwragent/shared/contracts/navigation";
import { resolveLifecycleState } from "../pr-status/pr-chip-state";
import {
  canManageThreadPrWatches,
  canWatchPrCi,
  isCiWatch,
  readWatchRunAttempt,
  useThreadPrWatches,
  useThreadPrWatchIndicatorsContext,
  type PrWatchStopTarget,
} from "./useThreadPrWatchIndicators";
import { describeMergeBuildWatch, mergeBuildWaitForPr } from "./merge-build-watches";

/**
 * The watch items in a PR chip's sidebar menu, between Copy Pull Request URL
 * and Detach Pull Request. A peer's thread shows them when its owner accepts
 * them (`canManageThreadPrWatches`). Its row marks only CI watches, so a
 * peer's menu has no Stop Watching for Merge.
 *
 * Watch CI arms the watch at once. Ask Agent to Watch CI stays beside it: it
 * drafts the request so the operator can add instructions for the wake, and
 * it shows the phrasing that works in any thread.
 *
 * Watch Merge Build and Stop Watching Merge Build manage the thread's
 * Continue After wait on the PR's merge build. A merged PR keeps them: its
 * build may still be running.
 *
 * Its own component so the sidebar does not re-render when watches change.
 */
export function PullRequestWatchMenuItems(props: {
  thread: NavigationThreadSummary;
  pr: PrSummary;
  /** Closes the menu before an item acts. */
  onClose: () => void;
}) {
  const entries = usePullRequestWatchMenuEntries(props.thread, props.pr);
  if (entries.length === 0) {
    return null;
  }
  return (
    <>
      <div className="thread-context-menu__separator" role="separator" />
      {entries.map((entry) => (
        <button
          key={entry.key}
          role="menuitem"
          type="button"
          onClick={() => {
            props.onClose();
            entry.run();
          }}
        >
          {entry.aside !== undefined ? (
            <>
              <span>{entry.label}</span>
              <span
                className={`thread-context-menu__aside${
                  entry.asideMono ? " thread-context-menu__aside--mono" : ""
                }`}
              >
                {entry.aside}
              </span>
            </>
          ) : entry.label}
        </button>
      ))}
      <div className="thread-context-menu__separator" role="separator" />
    </>
  );
}

/** One watch action in a PR chip's menu. */
export type PullRequestWatchMenuEntry = {
  key: string;
  label: string;
  /** Set like a shortcut on the right of the item. */
  aside?: string;
  asideMono?: boolean;
  run: () => void;
};

/**
 * The watch actions `thread` offers for `pr`, in menu order. The sidebar's
 * row menu draws them as `PullRequestWatchMenuItems`; a chip's own menu
 * (`PrChipContextMenu`) lists them as items. Empty where this window cannot
 * manage the thread's watches, or for no thread.
 */
export function usePullRequestWatchMenuEntries(
  thread: NavigationThreadSummary | undefined,
  pr: PrSummary,
): PullRequestWatchMenuEntry[] {
  const context = useThreadPrWatchIndicatorsContext();
  const threadWatches = useThreadPrWatches(thread);
  if (!thread || !context || !canManageThreadPrWatches(context, thread)) {
    return [];
  }
  const prKey = buildPullRequestStatusKey(pr);
  const watches = threadWatches?.watches.filter((watch) => watch.prKey === prKey) ?? [];
  const localCiWatch = watches.find(isCiWatch);
  // A peer's row names its CI watch by mark.
  const peerMark = thread.federation
    ? thread.prCiWatches?.filter((mark) => mark.prKey === prKey).at(-1)
    : undefined;
  const ciWatch: PrWatchStopTarget | undefined = localCiWatch ?? (peerMark
    ? { backend: thread.source, threadId: thread.id, watchId: peerMark.watchId }
    : undefined);
  const terminalWatch = watches.find((watch) => !isCiWatch(watch));
  const stop = context.stop;
  const ask = context.askAgentToWatchCi;
  const watchCi = context.watchCi;
  const lifecycle = resolveLifecycleState(pr);
  // A merge build watch is this thread's own Continue After wait on the PR.
  const mergeBuildWait = mergeBuildWaitForPr(threadWatches?.mergeBuildWaits, pr);
  const mergeBuild = mergeBuildWait
    ? describeMergeBuildWatch({ waits: [mergeBuildWait], defaultOn: false, prUrl: pr.url })
    : undefined;
  const stopMergeBuild = context.stopMergeBuild;
  const watchMergeBuild = context.watchMergeBuild;
  const entries: PullRequestWatchMenuEntry[] = [];
  if (stop && ciWatch) {
    const runAttempt = localCiWatch ? readWatchRunAttempt(localCiWatch) : peerMark?.runAttempt;
    entries.push({
      key: "stop-ci",
      label: "Stop Waiting for CI",
      ...(runAttempt !== undefined ? { aside: `attempt ${runAttempt}`, asideMono: true } : {}),
      run: () => void stop(ciWatch, thread),
    });
  }
  if (stop && terminalWatch) {
    entries.push({
      key: "stop-terminal",
      label: "Stop Watching for Merge",
      run: () => void stop(terminalWatch, thread),
    });
  }
  if (stopMergeBuild && mergeBuildWait) {
    entries.push({
      key: "stop-merge-build",
      label: "Stop Watching Merge Build",
      ...(mergeBuild ? { aside: mergeBuild.detail } : {}),
      run: () => void stopMergeBuild(thread, mergeBuildWait),
    });
  }
  if (watchCi && !ciWatch && canWatchPrCi(thread, pr)) {
    entries.push({
      key: "watch-ci",
      label: "Watch CI",
      run: () => void watchCi(thread, pr),
    });
  }
  // A closed PR never merges; a merged one may still be building. Only a PR
  // on the thread's primary repository is one whose merge PwrAgent sees.
  if (
    watchMergeBuild && !mergeBuildWait && lifecycle !== "closed"
    && pullRequestMatchesRepositoryKey(pr, thread.primaryGitRepository)
  ) {
    entries.push({
      key: "watch-merge-build",
      label: "Watch Merge Build",
      run: () => void watchMergeBuild(thread, pr),
    });
  }
  if (ask && !ciWatch && lifecycle === "open") {
    entries.push({
      key: "ask-agent-watch-ci",
      label: "Ask Agent to Watch CI",
      run: () => ask(thread, pr),
    });
  }
  return entries;
}
