import { useRef, type RefObject } from "react";
import { isAppServerBackendKind, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { useModalDialog } from "../../lib/useModalDialog";
import { FactoryPreparation, type PreparationItem, type PreparationThreadOption } from "./FactoryPreparation";
export type { PreparationItem };
import {
  attachedPrProjectKey,
  canPrepareAttachedPr,
  factoryThreadTargetUrl,
  type FactoryThreadTarget,
  type SubmitPreparation,
} from "./prepare-for-merge";

function threadOptionLabel(thread: NavigationThreadSummary, hostLabel?: string, offline?: boolean): string {
  const title = thread.title?.trim();
  const base = title
    ? (title.length > 28 ? `${title.slice(0, 26)}…` : title)
    : (thread.id.length > 18 ? `${thread.id.slice(0, 16)}…` : thread.id);
  if (!hostLabel) return base;
  return offline ? `${base} · ${hostLabel} (offline)` : `${base} · ${hostLabel}`;
}

export function sidebarPreparationItems(threads: readonly NavigationThreadSummary[], prUrl?: string) {
  const filterKey = prUrl ? (normalizeFactoryPrUrl(prUrl) ?? prUrl.toLowerCase()) : undefined;
  const byPr = new Map<string, { item: PreparationItem; options: PreparationThreadOption[]; seenThreads: Set<string> }>();
  for (const thread of threads) {
    if (thread.lock || !isAppServerBackendKind(thread.source)) continue;
    const remoteRef = thread.federation?.ref;
    const federationTarget = remoteRef?.target.scope === "remote" ? remoteRef.target : undefined;
    const hostLabel = federationTarget ? (thread.federation?.instanceLabel?.trim() || federationTarget.instanceId) : undefined;
    const offline = Boolean(federationTarget && thread.federation?.peerStatus && thread.federation.peerStatus !== "connected");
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
      };
      const existing = byPr.get(key);
      if (existing) {
        if (!existing.seenThreads.has(threadRef)) {
          existing.seenThreads.add(threadRef);
          existing.options.push(option);
          const onlineOptions = existing.options.filter((candidate) => !candidate.offline);
          if (onlineOptions.length > 0) {
            existing.item.target = onlineOptions[0]!.target;
            existing.item.reason = undefined;
            existing.item.hostLabel = onlineOptions[0]!.hostLabel;
            existing.item.targetLabel = onlineOptions[0]!.hostLabel
              ? `Existing thread · ${onlineOptions[0]!.hostLabel}`
              : "Existing thread";
            existing.item.threadOptions = onlineOptions.length > 1 ? onlineOptions : undefined;
          }
        }
        continue;
      }
      const running = !offline && thread.threadStatus === "active";
      byPr.set(key, {
        item: {
          projectKey: attachedPrProjectKey(thread, pr),
          key,
          revisionKey: key,
          pr: { number: pr.number, url: pr.url, title: `${pr.org}/${pr.repo} · ${pr.title ?? thread.title}` },
          ...(offline ? { reason: `${hostLabel ?? "Remote peer"} is offline` } : { target }),
          ...(hostLabel ? { hostLabel } : {}),
          targetLabel: hostLabel
            ? (offline ? `Offline · ${hostLabel}` : running ? `Running on ${hostLabel}` : `Existing thread · ${hostLabel}`)
            : "Existing thread",
        },
        options: [option],
        seenThreads: new Set([threadRef]),
      });
    }
  }
  return [...byPr.values()].map(({ item }) => item);
}

export function sidebarPrepareMenuSection(
  threads: readonly NavigationThreadSummary[],
  prUrl: string | undefined,
  onSelect: (items: PreparationItem[]) => void,
) {
  const candidates = sidebarPreparationItems(threads, prUrl);
  if (!candidates.length) return null;
  return (
    <div key="prepare-prs" className="thread-context-menu__section">
      <button type="button" role="menuitem" onClick={() => onSelect(candidates)}>
        {candidates.length > 1 ? `Prepare for final merge (${candidates.length} PRs)…` : "Prepare for final merge…"}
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
          <h2 id="sidebar-preparation-title">Prepare for final merge</h2>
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
