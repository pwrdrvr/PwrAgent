import { describeStackAutomationBlock } from "@pwragent/shared/stacks/stack-automation";
import { indexStackMemberships } from "../../stacks/stack-pr-data";
import { memo, useContext, useEffect, useState } from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadPrWatchHistoryEntry } from "@pwragent/shared/contracts/thread-pr-watches";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  pullRequestMatchesRepositoryKey,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { readRendererFederationTarget } from "../../../lib/federation-window";
import {
  DetachPullRequestWarning,
  shouldShowDetachPullRequestWarning,
} from "../../pr-status/DetachPullRequestWarning";
import { WorkflowNavigation } from "../../workflows/workflow-navigation";
import { PrChip } from "../../pr-status/PrChip";
import { PullRequestArtifactsSection } from "../../pr-status/PullRequestArtifactsSection";
import { useThreadPullRequestMerge } from "../../pr-status/pull-request-merge-context";
import { openExternalUrl } from "../../../lib/open-external-url";
import { PullRequestWatchList } from "../../pr-watches/PullRequestWatchList";
import { describePrHandsOff, ThreadForgeAutomationContext } from "../../forge-automation/thread-hands-off";
import {
  canManageThreadPrWatches,
  canWatchPrCi,
  resolvePrChipWatch,
  useThreadAutoFixRepository,
  useThreadPrWatchIndicatorsContext,
  useThreadPrWatches,
} from "../../pr-watches/useThreadPrWatchIndicators";
import { RailStatusChip, type RailChipTone } from "./RailStatusChip";
import { orderPullRequestSet } from "@pwragent/shared/pull-request-review";
import { StackRailCard } from "../../stacks/StackBody";
import { useSelectedStackDetails } from "../../stacks/useSelectedStackDetails";

type PullRequestsPanelProps = {
  desktopApi?: Pick<DesktopApi, "detachThreadPullRequest" | "manageThreadPrWatches" | "getNavigationSelectedDetail" | "getNavigationQueryPage" | "listPullRequestArtifacts">;
  onRefreshNavigation?: () => Promise<void>;
  /** Backs the Auto-fix row's Turn Off. */
  /** With `prKey`, switches Auto-fix for that one PR and leaves the thread's. */
  onSetThreadPrAutoDispatch?: (enabled: boolean, prKey?: string) => Promise<void>;
  thread: NavigationThreadSummary;
  /** Holds an unpinned rail open while a chip's card, outside it, is open. */
  onPrCardOpenChange?: (open: boolean) => void;
};

type WatchHistoryState = {
  threadKey: string;
  /** The active watch ids it was read against; a change re-reads it. */
  source: string;
  /** Undefined when the read failed; the next expand reads again. */
  entries: readonly ThreadPrWatchHistoryEntry[] | undefined;
};

const NO_WATCHES: readonly ThreadPullRequestWatchSummary[] = [];

type CheckState = NonNullable<PrSummary["checkState"]>;

/**
 * Pull Requests tab — the GitHub PRs detected for this thread's linked
 * directories + branch. Reads the already-cached `thread.prs` snapshot
 * (populated + refreshed by the shared `usePullRequestRefresh` flow at the
 * app level — selection + a 60s tick), so opening this tab never kicks off
 * its own `gh` poll. Each PR is a shared `.rail-card`: the clickable `PrChip`
 * (#number, tooltip, status dot — identical to the sidebar) leads a row of
 * status pills (lifecycle, merge conflict, checks), above the title + repo.
 */
export const PullRequestsPanel = memo(function PullRequestsPanel(props: PullRequestsPanelProps) {
  const selectedStacks = useSelectedStackDetails(props);
  const [pendingDetachPr, setPendingDetachPr] = useState<PrSummary>();
  const watchContext = useThreadPrWatchIndicatorsContext();
  const threadKey = buildThreadIdentityKey(props.thread.source, props.thread.id);
  // A peer's thread, or any thread in a federation window, runs its watches
  // on its owner, which projects them onto selected detail. The rail stops
  // and arms them there when the owner accepts it, else it reads only.
  const federationWindow = Boolean(readRendererFederationTarget());
  const ownerLabel = props.thread.federation
    ? props.thread.federation.instanceLabel
    : federationWindow
      ? "the thread's own machine"
      : undefined;
  const manageable = canManageThreadPrWatches(watchContext, props.thread);
  const peerManaged = ownerLabel !== undefined && manageable;
  const localWatches = ownerLabel === undefined && watchContext
    ? watchContext.byThreadKey.get(threadKey)?.watches ?? NO_WATCHES
    : undefined;
  // Undefined means unknown: no watch UI at all, rather than a false "none".
  // An owner that accepts control projects every watch, so none sent is none.
  const watches = ownerLabel !== undefined
    ? props.thread.activePrWatches ?? (peerManaged ? NO_WATCHES : undefined)
    : localWatches;
  const watchIds = watches?.map((watch) => watch.watchId).join(",") ?? "";
  const autoFixRepository = useThreadAutoFixRepository(props.thread);
  // The chip reads what the sidebar's chip reads, a peer owner's CI marks
  // included, so one PR wears one eye in both places.
  const chipWatches = useThreadPrWatches(props.thread);
  // Its card merges as the sidebar row's does.
  const workflows = useContext(WorkflowNavigation);
  const merge = useThreadPullRequestMerge(props.thread);
  const canReadHistory = (localWatches !== undefined || peerManaged)
    && Boolean(props.desktopApi?.manageThreadPrWatches);
  const ownerTarget = props.thread.federation?.ref.target;
  // A string, so a detail refresh that rebuilt the target re-reads nothing.
  const ownerInstanceId = ownerTarget?.scope === "remote" ? ownerTarget.instanceId : undefined;
  const [openHistory, setOpenHistory] = useState<ReadonlySet<string>>(() => new Set());
  const [history, setHistory] = useState<WatchHistoryState>();
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const historyWanted = canReadHistory
    && [...openHistory].some((key) => key.startsWith(`${threadKey}|`));
  const historyCurrent = history?.threadKey === threadKey
    && history.source === watchIds
    && history.entries !== undefined;
  const historyFailed = history?.threadKey === threadKey && history.entries === undefined;
  useEffect(() => {
    // History is read on first expand, then again whenever a watch changes.
    if (!historyWanted || historyCurrent) return;
    let cancelled = false;
    const source = watchIds;
    void props.desktopApi!.manageThreadPrWatches!({
      action: "history",
      backend: props.thread.source,
      threadId: props.thread.id,
      ...(ownerInstanceId
        ? { federationTarget: { scope: "remote" as const, instanceId: ownerInstanceId } }
        : {}),
      limit: 20,
    }).then(
      (response) => {
        if (cancelled) return;
        setHistory({ threadKey, source, entries: response.ok ? response.history ?? [] : undefined });
      },
      () => {
        if (!cancelled) setHistory({ threadKey, source, entries: undefined });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    historyWanted,
    historyCurrent,
    historyAttempt,
    watchIds,
    ownerInstanceId,
    props.desktopApi,
    props.thread.source,
    props.thread.id,
    threadKey,
  ]);
  const historyEntries = history?.threadKey === threadKey ? history.entries : undefined;
  const toggleHistory = (prKey: string): void => {
    const key = `${threadKey}|${prKey}`;
    // An expand after a failed read reads again.
    if (historyFailed && !openHistory.has(key)) {
      setHistory(undefined);
      setHistoryAttempt((attempt) => attempt + 1);
    }
    setOpenHistory((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  // Newest first. `PrSummary` carries no creation timestamp, so sort by PR
  // number (monotonic with creation within a repo); for the rare multi-repo
  // thread, group by repo first so the numbers stay comparable.
  const byRepo = new Map<string, PrSummary[]>();
  for (const pr of [...(props.thread.prs ?? [])].sort((left, right) => {
    const repoOrder = repositoryLabel(left).localeCompare(repositoryLabel(right));
    return repoOrder !== 0 ? repoOrder : right.number - left.number;
  })) {
    const label = `${pr.provider}/${repositoryLabel(pr)}`;
    const group = byRepo.get(label) ?? [];
    group.push(pr);
    byRepo.set(label, group);
  }
  const prs = [...byRepo.values()].flatMap((group) => orderPullRequestSet(group, (pr) => pr).ordered);
  // One PR's switch matters only beside another PR Auto-fix covers. A peer
  // that predates it would toggle the whole thread, so it offers none.
  const setThreadPrAutoDispatch = props.onSetThreadPrAutoDispatch;
  const projectAutomation = useContext(ThreadForgeAutomationContext)?.(props.thread);
  const perPrAutoFix = setThreadPrAutoDispatch
    && (!props.thread.federation
      || props.thread.federation.capabilities?.includes("thread_pull_request_auto_fix_v1") === true)
    && prs.filter((pr) => resolveLifecycleState(pr) === "open"
      && pullRequestMatchesRepositoryKey(pr, autoFixRepository)
      && !describePrHandsOff(projectAutomation, pr)).length > 1;
  const stacks = selectedStacks.stacks ?? [...new Map(props.thread.stacks?.map(({ stack }) => [stack.key, stack])).values()];
  const detachPr = async (pr: PrSummary): Promise<void> => {
    if (!props.desktopApi?.detachThreadPullRequest) {
      return;
    }
    await props.desktopApi.detachThreadPullRequest({
      backend: props.thread.source,
      // Remote threads detach on their owning instance; without the target
      // the write lands in the viewer's overlay store and reverts on the
      // next remote snapshot.
      federationTarget: props.thread.federation?.ref.target ??
        readRendererFederationTarget(),
      threadId: props.thread.id,
      pr,
    });
    await props.onRefreshNavigation?.();
  };
  const requestDetachPr = (pr: PrSummary): void => {
    if (shouldShowDetachPullRequestWarning()) {
      setPendingDetachPr(pr);
      return;
    }
    void detachPr(pr);
  };

  const stackIndex = prs.length > 0 ? indexStackMemberships(props.thread) : undefined;
  return (
    <section className="context-panel__section">
      <h3>Pull requests</h3>
      {prs.length > 0 || stacks.length > 0 || selectedStacks.error ? (
        <ul className="context-list context-list--cards">
          {selectedStacks.error ? (
            <li className="rail-card">
              <p className="rail-card__meta" role="status">{selectedStacks.error}</p>
              <button className="button button--ghost" type="button" onClick={selectedStacks.retry}>Retry stack details</button>
            </li>
          ) : null}
          {stacks.map((stack) => <StackRailCard key={stack.key} stack={stack} thread={props.thread} onOpen={openExternalUrl} />)}
          {prs.map((pr) => {
            const lifecycle = resolveLifecycleState(pr);
            const isOpen = lifecycle === "open";
            const checkState = resolveCheckState(pr);
            const statusKey = buildPullRequestStatusKey(pr);
            const prWatches = watches?.filter((watch) => watch.prKey === statusKey) ?? NO_WATCHES;
            const stackMember = stackIndex?.forPr(pr);
            const held = stackIndex?.holdForPr(pr);
            const chipWatch = resolvePrChipWatch(chipWatches, pr, autoFixRepository);
            // The project, not main's election, decides a hands-off PR.
            const handsOff = describePrHandsOff(projectAutomation, pr);
            return (
              <li key={prKey(pr)} className="rail-card">
                <p className="rail-card__status-line">
                  <PrChip
                    pr={pr}
                    showRepoPrefix={false}
                    onOpen={openExternalUrl}
                    withStatusPills
                    stackThread={props.thread}
                    stackMember={stackMember ?? null}
                    stackShowsTag={stackMember ? stackIndex?.showsTag(stackMember, pr) : false}
                    statusOverride={held ? describeStackAutomationBlock(held, " · ") : undefined}
                    watch={chipWatch}
                    onDetach={requestDetachPr}
                    cardActions
                    cardPlacement="inline"
                    merge={merge}
                    onCardOpenChange={props.onPrCardOpenChange}
                  />
                  {lifecycle === "merged" ? (
                    <RailStatusChip tone="merged">Merged</RailStatusChip>
                  ) : null}
                  {lifecycle === "closed" ? (
                    <RailStatusChip tone="neutral">Closed</RailStatusChip>
                  ) : null}
                  {isOpen && pr.reviewState === "draft" ? (
                    <RailStatusChip tone="neutral">Draft</RailStatusChip>
                  ) : null}
                  {isOpen && !held && pr.mergeState === "conflicting" ? (
                    <RailStatusChip tone="error" alert>
                      Merge conflict
                    </RailStatusChip>
                  ) : null}
                  {held ? <RailStatusChip tone="warning">{describeStackAutomationBlock(held, " · ")}</RailStatusChip> : null}
                  {isOpen && !held ? (
                    <RailStatusChip
                      tone={checkTone(checkState)}
                      alert={checkState === "failing"}
                      blink={
                        checkState === "failing"
                        && pr.checksStillRunning === true
                      }
                    >
                      {checkLabel(checkState, pr.checksStillRunning)}
                    </RailStatusChip>
                  ) : null}
                </p>
                <p className="rail-card__title" title={prTitle(pr)}>
                  {prTitle(pr)}
                </p>
                <p className="rail-card__meta">{repositoryLabel(pr)}</p>
                {workflows && !props.thread.federation && <button type="button" className="button button--ghost"
                  aria-label={"Workflow runs for #" + pr.number} onClick={() => workflows(undefined, statusKey, undefined, pr.headSha)}>Workflow runs</button>}
                <PullRequestArtifactsSection
                  pr={pr}
                  listArtifacts={props.desktopApi?.listPullRequestArtifacts}
                  remoteViewer={ownerLabel !== undefined}
                />
                {(isOpen || chipWatch?.mergeBuild) && watches !== undefined ? (
                  <PullRequestWatchList
                    pr={pr}
                    watches={prWatches}
                    mergeBuild={chipWatch?.mergeBuild}
                    onStopMergeBuild={manageable && watchContext?.stopMergeBuild
                      ? async (wait) => await watchContext.stopMergeBuild!(props.thread, wait)
                      : undefined}
                    autoFix={handsOff ? false : chipWatch
                      ? chipWatch.autoFix === true
                      : pullRequestMatchesRepositoryKey(pr, autoFixRepository)}
                    autoFixBlocked={handsOff && (chipWatch?.autoFix || chipWatch?.autoFixBlocked)
                      ? { reason: "hands_off", detail: handsOff }
                      : chipWatch?.autoFixBlocked}
                    ownerLabel={ownerLabel}
                    onStop={manageable && watchContext?.stop
                      ? async (watch) => await watchContext.stop!(watch, props.thread)
                      : undefined}
                    onTurnOffAutoFix={setThreadPrAutoDispatch
                      ? () => void setThreadPrAutoDispatch(false)
                      : undefined}
                    onSetPrAutoFix={setThreadPrAutoDispatch && (perPrAutoFix || pr.autoFixOff === true)
                      ? (enabled) => void setThreadPrAutoDispatch(enabled, statusKey)
                      : undefined}
                    onWatchCi={manageable && watchContext?.watchCi && canWatchPrCi(props.thread, pr)
                      ? async () => await watchContext.watchCi!(props.thread, pr)
                      : undefined}
                    history={historyEntries?.filter((entry) => entry.prKey === statusKey)}
                    historyFailed={historyFailed}
                    historyOpen={openHistory.has(`${threadKey}|${statusKey}`)}
                    onToggleHistory={canReadHistory ? () => toggleHistory(statusKey) : undefined}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="context-empty">
          No pull requests linked to this thread yet.
        </p>
      )}
      {pendingDetachPr ? (
        <DetachPullRequestWarning
          prs={[pendingDetachPr]}
          onCancel={() => setPendingDetachPr(undefined)}
          onConfirm={() => {
            const pr = pendingDetachPr;
            setPendingDetachPr(undefined);
            void detachPr(pr);
          }}
        />
      ) : null}
    </section>
  );
});

function prKey(pr: PrSummary): string {
  return `${pr.provider}/${pr.org}/${pr.repo}#${pr.number}`;
}

function prTitle(pr: PrSummary): string {
  return pr.title?.trim() || `Pull request #${pr.number}`;
}

function repositoryLabel(pr: PrSummary): string {
  return `${pr.provider}/${pr.org}/${pr.repo}`;
}

function checkTone(state: CheckState): RailChipTone {
  switch (state) {
    case "passing":
      return "ok";
    case "failing":
      return "error";
    case "pending":
      return "warning";
    case "unknown":
      return "neutral";
  }
}

function checkLabel(
  state: CheckState,
  checksStillRunning: boolean | undefined,
): string {
  switch (state) {
    case "passing":
      return "Checks passing";
    case "failing":
      return checksStillRunning
        ? "Checks failing · still running"
        : "Checks failing";
    case "pending":
      return "Checks pending";
    case "unknown":
      return "Status unknown";
  }
}

function resolveLifecycleState(pr: PrSummary): NonNullable<PrSummary["lifecycleState"]> {
  if (pr.lifecycleState) {
    return pr.lifecycleState;
  }
  if (pr.state === "merged" || pr.state === "closed") {
    return pr.state;
  }
  return "open";
}

function resolveCheckState(pr: PrSummary): CheckState {
  const state = pr.checkState ?? pr.state;
  if (
    state === "passing"
    || state === "failing"
    || state === "pending"
    || state === "unknown"
  ) {
    return state;
  }
  return "unknown";
}
