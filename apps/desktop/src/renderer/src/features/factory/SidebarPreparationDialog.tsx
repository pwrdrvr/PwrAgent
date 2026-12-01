import { useRef, type RefObject } from "react";
import { isAppServerBackendKind, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { useModalDialog } from "../../lib/useModalDialog";
import { FactoryPreparation, type PreparationItem } from "./FactoryPreparation";
import { attachedPrProjectKey, canPrepareAttachedPr, type SubmitPreparation } from "./prepare-for-merge";

export function sidebarPreparationItems(threads: readonly NavigationThreadSummary[], prUrl?: string) {
  const byPr = new Map<string, PreparationItem>();
  for (const thread of threads) {
    if (thread.federation?.ref || thread.lock || !isAppServerBackendKind(thread.source)) continue;
    for (const pr of thread.prs ?? []) {
      if (!canPrepareAttachedPr(pr) || (prUrl && pr.url !== prUrl)) continue;
      const key = pr.url.toLowerCase();
      const existing = byPr.get(key);
      if (existing) {
        if (existing.target?.threadId !== thread.id || existing.target.backend !== thread.source) {
          existing.reason = "Select one owning thread for this PR";
        }
        continue;
      }
      byPr.set(key, {
        projectKey: attachedPrProjectKey(thread, pr),
        key, pr: { number: pr.number, url: pr.url, title: `${pr.org}/${pr.repo} · ${pr.title ?? thread.title}` },
        target: { backend: thread.source, threadId: thread.id },
      });
    }
  }
  return [...byPr.values()];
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
        <h2 id="sidebar-preparation-title">Prepare for final merge</h2>
        <FactoryPreparation items={props.items} submit={props.submit} preselected />
        <div className="pr-detach-warning-dialog__actions"><button type="button" ref={closeRef} onClick={props.onClose}>Close</button></div>
      </div>
    </div>
  );
}
