import { useRef, type RefObject } from "react";
import {
  isAppServerBackendKind,
  isThreadPrAutoDispatchScheduled,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { useModalDialog } from "../../lib/useModalDialog";
import type { FactoryPrCiState, FactoryPrGateState } from "./factory-pr-next-action";
import {
  FactoryPreparation,
  preparationNextAction,
  type PreparationItem,
  type PreparationThreadOption,
} from "./FactoryPreparation";
export type { PreparationItem };
import {
  attachedPrProjectKey,
  canPrepareAttachedPr,
  factoryThreadTargetUrl,
  formatFactoryThreadTargetLabel,
  type FactoryThreadTarget,
  type SubmitPreparation,
} from "./prepare-for-merge";

function prSummaryCi(pr: PrSummary): FactoryPrCiState {
  switch (pr.checkState ?? pr.state) {
    case "passing": return "passed";
    case "failing": return "failed";
    case "pending": return "pending";
    default: return "unknown";
  }
}

/**
 * A thread PR's gates as its status chip knows them. Managed reviews are not
 * visible here, so the sidebar never starts one; the thread's own Start
 * review card does.
 */
export function prSummaryGates(pr: PrSummary): FactoryPrGateState {
  const queue = pr.mergeQueue?.state;
  return {
    open: true,
    ...(pr.headSha ? { headOid: pr.headSha } : {}),
    ...(pr.baseRefName ? { baseRef: pr.baseRefName } : {}),
    ci: prSummaryCi(pr),
    failingChecks: [],
    conflicting: pr.mergeState === "conflicting",
    review: "unknown",
    inMergeQueue: queue === "queued" || queue === "group_checks_running" || queue === "merging",
    readyToLand: false,
  };
}

function threadOptionLabel(thread: NavigationThreadSummary, hostLabel?: string, offline?: boolean): string {
  const title = thread.title?.trim();
  const base = title
    ? (title.length > 28 ? `${title.slice(0, 26)}…` : title)
    : (thread.id.length > 18 ? `${thread.id.slice(0, 16)}…` : thread.id);
  if (!hostLabel) return base;
  return offline ? `${base} · ${hostLabel} (offline)` : `${base} · ${hostLabel}`;
}

interface SidebarThreadCandidate {
  option: PreparationThreadOption;
  running: boolean;
  offline: boolean;
  isRemote: boolean;
  projectKey?: string;
}

function compareSidebarCandidates(left: SidebarThreadCandidate, right: SidebarThreadCandidate): number {
  const rank = (entry: SidebarThreadCandidate) => (entry.offline ? 2 : entry.running ? 1 : 0);
  const diff = rank(left) - rank(right);
  if (diff !== 0) return diff;
  const remoteDiff = (left.isRemote ? 1 : 0) - (right.isRemote ? 1 : 0);
  if (remoteDiff !== 0) return remoteDiff;
  return 0;
}

function sidebarTargetLabel(candidate: SidebarThreadCandidate): string {
  return formatFactoryThreadTargetLabel({
    running: candidate.running,
    instanceLabel: candidate.option.hostLabel,
    ...(candidate.offline ? { instanceId: candidate.option.hostLabel, peerStatus: "disconnected" as const } : {}),
  });
}

export function sidebarPreparationItems(threads: readonly NavigationThreadSummary[], prUrl?: string) {
  const filterKey = prUrl ? (normalizeFactoryPrUrl(prUrl) ?? prUrl.toLowerCase()) : undefined;
  const byPr = new Map<string, { item: PreparationItem; candidates: SidebarThreadCandidate[]; seenThreads: Set<string> }>();
  for (const thread of threads) {
    if (thread.lock || !isAppServerBackendKind(thread.source)) continue;
    const remoteRef = thread.federation?.ref;
    const federationTarget = remoteRef?.target.scope === "remote" ? remoteRef.target : undefined;
    const hostLabel = federationTarget ? (thread.federation?.instanceLabel?.trim() || federationTarget.instanceId) : undefined;
    const offline = Boolean(federationTarget && thread.federation?.peerStatus && thread.federation.peerStatus !== "connected");
    // Auto-fix working the PR counts as a running turn.
    const running = !offline && (thread.threadStatus === "active" || isThreadPrAutoDispatchScheduled(thread));
    for (const pr of thread.prs ?? []) {
      if (!canPrepareAttachedPr(pr)) continue;
      const key = normalizeFactoryPrUrl(pr.url) ?? pr.url.toLowerCase();
      if (filterKey && key !== filterKey) continue;
      const target: FactoryThreadTarget = {
        backend: thread.source,
        threadId: thread.id,
        ...(federationTarget ? { federationTarget } : {}),
      };
      const threadRef = factoryThreadTargetUrl(target);
      const option: PreparationThreadOption = {
        threadRef,
        label: threadOptionLabel(thread, hostLabel, offline),
        target,
        ...(hostLabel ? { hostLabel } : {}),
        ...(offline ? { offline: true } : {}),
        ...(running ? { running: true } : {}),
      };
      const candidate: SidebarThreadCandidate = {
        option,
        running,
        offline,
        isRemote: Boolean(federationTarget),
        projectKey: attachedPrProjectKey(thread, pr),
      };
      const existing = byPr.get(key);
      if (existing) {
        if (!existing.seenThreads.has(threadRef)) {
          existing.seenThreads.add(threadRef);
          existing.candidates.push(candidate);
        }
        continue;
      }
      byPr.set(key, {
        item: {
          projectKey: candidate.projectKey,
          key,
          revisionKey: key,
          pr: { number: pr.number, url: pr.url, title: `${pr.org}/${pr.repo} · ${pr.title ?? thread.title}` },
          // The thread's own PR status (registry-backed) colors the dialog's chip.
          prSummary: pr,
          gates: prSummaryGates(pr),
        },
        candidates: [candidate],
        seenThreads: new Set([threadRef]),
      });
    }
  }
  return [...byPr.values()].map(({ item, candidates }) => {
    const ordered = [...candidates].sort(compareSidebarCandidates);
    const online = ordered.filter((entry) => !entry.offline);
    const primary = online[0] ?? ordered[0]!;
    return {
      ...item,
      projectKey: primary.projectKey,
      ...(primary.running ? { targetRunning: true } : {}),
      ...(primary.offline
        ? { reason: `${primary.option.hostLabel ?? "Remote peer"} is offline` }
        : { target: primary.option.target }),
      ...(primary.option.hostLabel ? { hostLabel: primary.option.hostLabel } : {}),
      targetLabel: sidebarTargetLabel(primary),
      ...(online.length > 1 ? { threadOptions: online.map((entry) => entry.option) } : {}),
    };
  });
}

export function sidebarPrepareMenuSection(
  threads: readonly NavigationThreadSummary[],
  prUrl: string | undefined,
  onSelect: (items: PreparationItem[]) => void,
) {
  const candidates = sidebarPreparationItems(threads, prUrl);
  // Offer the menu only when some PR has a step to send; a dialog of disabled rows is a dead end.
  const sendable = candidates.some((item) => !item.reason && (item.threadOptions?.length
    ? item.threadOptions
    : [{ target: item.target, running: item.targetRunning, hostLabel: item.hostLabel }]
  ).some((option) => preparationNextAction(
    item,
    { target: option.target, running: option.running, hostLabel: option.hostLabel },
    { canStartThread: false, canStartReview: false },
  ).type === "dispatch"));
  if (!sendable) return null;
  return (
    <div key="prepare-prs" className="thread-context-menu__section">
      <button type="button" role="menuitem" onClick={() => onSelect(candidates)}>
        {candidates.length > 1 ? `Next steps for ${candidates.length} PRs…` : "PR next step…"}
      </button>
    </div>
  );
}

export function SidebarPreparationDialog(props: {
  items: PreparationItem[];
  submit: SubmitPreparation;
  returnFocus: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const ref = useModalDialog({ initialFocus: closeRef, returnFocus: props.returnFocus, onClose: props.onClose });
  return (
    <div className="pr-detach-warning-modal">
      <div ref={ref} className="pr-detach-warning-dialog sidebar-preparation-dialog"
        role="dialog" aria-modal="true" aria-labelledby="sidebar-preparation-title">
        <div className="sidebar-preparation-dialog__header">
          <h2 id="sidebar-preparation-title">Pull request next steps</h2>
          <span className="factory-context">{props.items.length} {props.items.length === 1 ? "PR" : "PRs"} selected</span>
        </div>
        <FactoryPreparation items={props.items} submit={props.submit} preselected />
        <div className="pr-detach-warning-dialog__actions">
          <button type="button" className="button button--secondary" ref={closeRef} onClick={props.onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
