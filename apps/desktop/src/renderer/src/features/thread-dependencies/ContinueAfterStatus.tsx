import { useLayoutEffect, useRef, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadDependencyOperatorHolds } from "@pwragent/shared/contracts/thread-dependencies";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { useThreadLinks, type ThreadLinkContextValue } from "../../lib/thread-links";
import { formatTranscriptTime } from "../../lib/transcript-time";
import { conditionName } from "./dependency-labels";
import { ReleaseWaitDialog, type ReleasableWait } from "./ReleaseWaitDialog";
import { useThreadDependencyIndicatorsContext } from "./useThreadDependencyIndicators";
import { markDoneWaitsOnThread, mergeHoldingDependencies, useThreadDependencyList, type MarkDoneWait } from "./useThreadDependencyList";

type StandingRequest = { note: string; heldAt: number; waits: MarkDoneWait[] };

/** The waits this thread holds on the operator, one request per note, and the rest. */
function splitRequests(waits: readonly MarkDoneWait[]): { requests: StandingRequest[]; quiet: MarkDoneWait[] } {
  const requests = new Map<string, StandingRequest>();
  const quiet: MarkDoneWait[] = [];
  for (const wait of waits) {
    const hold = threadDependencyOperatorHolds(wait.dependency)
      .find(({ conditionIndex }) => conditionIndex === wait.conditionIndex)?.hold;
    if (!hold) {
      quiet.push(wait);
      continue;
    }
    const request = requests.get(hold.note);
    if (request) {
      request.waits.push(wait);
      request.heldAt = Math.min(request.heldAt, hold.heldAt);
    } else {
      requests.set(hold.note, { note: hold.note, heldAt: hold.heldAt, waits: [wait] });
    }
  }
  return { requests: [...requests.values()].sort((left, right) => left.heldAt - right.heldAt), quiet };
}

/** One request reads the same on both threads; only the role before it differs. */
const waitingOnYouSince = (heldAt: number): string => `Waiting on you since ${formatTranscriptTime(heldAt)}`;

function threadLink(links: ThreadLinkContextValue | undefined, thread: { backend: NavigationThreadSummary["source"]; threadId: string; instanceId?: string }) {
  return links?.resolve({ backend: thread.backend, threadId: thread.threadId,
    ...(thread.instanceId ? { instanceId: thread.instanceId } : {}) });
}

/**
 * The thread view's Continue After banner. It is where a request to the
 * operator lives: read from the waits on every change and never dismissed,
 * so it stands exactly as long as a wait is held on them. Both threads show
 * it, led by this thread's role: the one that asks is blocking the others,
 * and each of those is blocked by it. Beside those: what this thread's
 * merge waits for, and waits that end when this thread is marked done.
 */
export function ContinueAfterStatus({ thread, api, onReview }: {
  thread: NavigationThreadSummary;
  api?: DesktopApi;
  /** Opens this thread's review setup. Absent while it cannot start one. */
  onReview?: () => void;
}) {
  const open = useThreadDependencyIndicatorsContext()?.open;
  const links = useThreadLinks();
  const bannerRef = useRef<HTMLDivElement>(null);
  const [releasing, setReleasing] = useState<{ prerequisite: string; waits: ReleasableWait[] }>();
  const owner = thread.federation?.ref.target ?? readRendererFederationTarget();
  const ownerId = owner?.scope === "remote" ? owner.instanceId : undefined;
  const { data, refresh } = useThreadDependencyList(thread.source, thread.id, owner, api);
  const held = mergeHoldingDependencies(data);
  const { requests, quiet } = splitRequests(markDoneWaitsOnThread(data, {
    backend: thread.source, threadId: thread.id, ...(owner?.scope === "remote" ? { owner } : {}),
  }));
  const blocked = (data?.dependencies ?? []).flatMap((dependency) =>
    threadDependencyOperatorHolds(dependency).map((entry) => ({ ...entry, dependency })));
  // A failed refresh shows nothing: the merge itself still refuses while held.
  const visible = held.length > 0 || quiet.length > 0 || requests.length > 0 || blocked.length > 0;
  useLayoutEffect(() => {
    const banner = bannerRef.current;
    const parent = banner?.parentElement;
    if (!banner || !parent) return;
    // The to-do stack and Find are positioned against the primary column.
    // Reserve the banner's measured height, including wrapped names.
    const update = () => parent.style.setProperty("--continue-after-status-height", `${banner.getBoundingClientRect().height}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(banner);
    return () => { observer.disconnect(); parent.style.removeProperty("--continue-after-status-height"); };
  }, [visible]);
  const dialog = releasing && api?.manageThreadDependencies ? (
    <ReleaseWaitDialog
      api={api}
      prerequisite={releasing.prerequisite}
      waits={releasing.waits}
      onClose={() => setReleasing(undefined)}
      onReleased={refresh}
    />
  ) : null;
  if (!visible) return dialog;
  const waiterName = ({ dependency, owner: waitOwner }: MarkDoneWait): string => threadLink(links, {
    backend: dependency.backend, threadId: dependency.threadId,
    ...(waitOwner?.scope === "remote" ? { instanceId: waitOwner.instanceId } : {}),
  })?.title || "Another thread";
  const awaited = held.flatMap((dependency) => dependency.conditions.map(conditionName));
  return (
    <>
      <div className="continue-after-status" ref={bannerRef} role="status">
        {requests.map((request) => (
          <div className="continue-after-status__row" data-operator-request="asks" key={`asks:${request.note}`}>
            <div className="continue-after-status__text">
              <p>
                <strong>{`This thread is blocking ${[...new Set(request.waits.map(waiterName))].join(", ")}`}</strong>
                {`. ${waitingOnYouSince(request.heldAt)}:`}
              </p>
              <p className="continue-after-status__note">{request.note}</p>
            </div>
            <div className="continue-after-status__actions">
              {onReview ? <button className="button button--secondary" type="button" onClick={onReview}>Review…</button> : null}
              <button
                className="button button--ghost"
                type="button"
                onClick={() => setReleasing({ prerequisite: thread.title || "this thread", waits: request.waits.map((wait) => ({
                  dependencyId: wait.dependency.id, conditionIndex: wait.conditionIndex,
                  backend: wait.dependency.backend, threadId: wait.dependency.threadId,
                  ...(wait.owner ? { owner: wait.owner } : {}), title: waiterName(wait),
                })) })}
              >
                {request.waits.length > 1 ? "Release waits…" : "Release wait…"}
              </button>
            </div>
          </div>
        ))}
        {blocked.map(({ dependency, conditionIndex, condition, hold }) => {
          const name = conditionName(condition);
          const link = condition.subject === undefined ? threadLink(links, {
            backend: condition.backend, threadId: condition.threadId, instanceId: condition.target?.instanceId ?? ownerId,
          }) : undefined;
          return (
            <div className="continue-after-status__row" data-operator-request="blocked" key={`blocked:${dependency.id}:${conditionIndex}`}>
              <div className="continue-after-status__text">
                <p><strong>{`This thread is blocked by ${name}`}</strong>{`. ${waitingOnYouSince(hold.heldAt)}:`}</p>
                <p className="continue-after-status__note">{hold.note}</p>
              </div>
              <div className="continue-after-status__actions">
                {link && links ? (
                  <button className="button button--secondary" type="button" onClick={() => links.show(link)}>Open request</button>
                ) : null}
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => setReleasing({ prerequisite: name, waits: [{
                    dependencyId: dependency.id, conditionIndex, backend: dependency.backend, threadId: dependency.threadId,
                    ...(owner?.scope === "remote" ? { owner } : {}), title: thread.title || "This thread",
                  }] })}
                >
                  Release wait…
                </button>
              </div>
            </div>
          );
        })}
        {held.length || quiet.length ? (
          <div className="continue-after-status__row">
            <div className="continue-after-status__text">
              {held.length ? (
                <p>
                  <strong>Merge held</strong>
                  {` until ${[...new Set(awaited)].join(held.length === 1 && held[0]!.mode === "any" ? " or " : ", ")}`}
                </p>
              ) : null}
              {quiet.length ? (
                <p>
                  {quiet.length === 1
                    ? "Another thread waits for this one to be marked done."
                    : `${quiet.length} threads wait for this one to be marked done.`}
                </p>
              ) : null}
            </div>
            {open ? (
              <button className="button button--secondary" type="button" onClick={() => open(thread)}>
                {quiet.length && !held.length ? "Mark Done…" : "Continue After…"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {dialog}
    </>
  );
}
