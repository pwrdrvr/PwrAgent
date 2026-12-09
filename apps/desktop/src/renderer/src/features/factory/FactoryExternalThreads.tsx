import { useId, useRef, useState, type RefObject } from "react";
import type {
  FactoryDeliveryLoopExternalThread,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { ChevronDownIcon, HandoffIcon, JumpToIcon, LightningIcon, ThreadIcon } from "../../icons";
import { useModalDialog } from "../../lib/useModalDialog";
import { openExternalUrl } from "../../lib/open-external-url";
import { FactoryChip } from "./FactoryPrimitives";
import "./factory-external-threads.css";

export interface FactoryAdoptTarget {
  projectKey: string;
  threadRef: string;
  issueKey?: string;
}

const statusLabels = { active: "Active", idle: "Idle", offline: "Offline" } as const;

function ThreadStatus({ thread }: { thread: FactoryDeliveryLoopExternalThread }) {
  return (
    <>
      <FactoryChip>{thread.hostLabel}</FactoryChip>
      <span className="factory-outside__status" data-state={thread.status}>
        <span className="factory-outside__status-dot" aria-hidden="true" />
        {statusLabels[thread.status]}
      </span>
    </>
  );
}

function IssueKey({ issueKey, issue }: { issueKey: string; issue?: FactoryDeliveryLoopIssueInput }) {
  const label = issue?.state === "in_progress" ? "In Progress" : issue?.state === "todo" ? "Todo" : undefined;
  return (
    <span className="factory-outside__key factory-mono" title={label}>
      {label ? <span className="factory-outside__key-mark" data-state={issue?.state} aria-hidden="true" /> : null}
      {issueKey}
      {label ? <span className="factory-sr"> {label}</span> : null}
    </span>
  );
}

export function FactoryExternalThreads(props: {
  snapshots: readonly FactoryDeliveryLoopSnapshot[];
  projectLabels: ReadonlyMap<string, string>;
  disabled?: boolean;
  onOpenThread: (reference: string) => void;
  onAdopt?: (target: FactoryAdoptTarget) => void;
  onJumpToPr?: (prNumber: number, projectKey: string, prUrl?: string) => void;
}) {
  const { snapshots, projectLabels, disabled, onOpenThread, onAdopt, onJumpToPr } = props;
  const headingId = useId();
  const listId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const groups = snapshots.map((snapshot) => {
    const issuesByKey = new Map(snapshot.issues.map((issue) => [issue.key.toUpperCase(), issue]));
    const issuesWithoutThreads = snapshot.issues.filter((issue) => {
      const hold = snapshot.dispatchHoldsByIssueId?.[issue.id];
      return hold?.kind === "tracker_in_progress" || hold?.kind === "open_pr";
    });
    return { snapshot, issuesByKey, issuesWithoutThreads };
  });
  const threadCount = groups.reduce((count, { snapshot }) => count + (snapshot.externalThreads?.length ?? 0), 0);
  const issueCount = groups.reduce((count, { snapshot }) => count + snapshot.issues.filter((issue) => {
    const hold = snapshot.dispatchHoldsByIssueId?.[issue.id];
    return hold && hold.kind !== "adopted_thread";
  }).length, 0);
  if (!threadCount && !issueCount) return null;

  return (
    <section className="factory-outside" aria-labelledby={headingId} data-collapsed={collapsed}>
      <div className="factory-backlog__intake-head factory-outside__head">
        <div className="factory-backlog__intake-title">
          <button
            type="button"
            className="button button--ghost factory-outside__toggle"
            aria-label="Managed outside Factory"
            aria-expanded={!collapsed}
            aria-controls={listId}
            onClick={() => setCollapsed((value) => !value)}
          >
            <ChevronDownIcon size={13} />
          </button>
          <h2 id={headingId}>Managed outside Factory</h2>
          <span className="factory-num">
            {threadCount} {threadCount === 1 ? "thread" : "threads"} · {issueCount} {issueCount === 1 ? "issue" : "issues"}
          </span>
        </div>
        <span className="factory-outside__aside">Adopt issues to track them in their existing thread and checkout.</span>
      </div>
      <div id={listId} className="factory-backlog__list" role="list" hidden={collapsed}>
        {groups.flatMap(({ snapshot, issuesByKey, issuesWithoutThreads }) => {
          const label = snapshots.length > 1 ? projectLabels.get(snapshot.projectKey) : undefined;
          return [
            ...(snapshot.externalThreads ?? []).map((thread) => (
              <div key={`${snapshot.projectKey}:${thread.threadRef}`} className="factory-brow factory-brow--outside" role="listitem">
                <div className="factory-brow__main">
                  <div className="factory-brow__meta">
                    <span className="factory-brow__origin"><ThreadIcon size={12} /> {thread.issueKeys.length > 1 ? "Coordinator" : "Thread"}</span>
                    {label ? <FactoryChip>{label}</FactoryChip> : null}
                    <ThreadStatus thread={thread} />
                  </div>
                  <div className="factory-brow__title">{thread.title}</div>
                  {thread.issueKeys.length > 0 ? (
                    <div className="factory-outside__issues">
                      <span className="factory-outside__issues-label">Owns</span>
                      {thread.issueKeys.map((key) => <IssueKey key={key} issueKey={key} issue={issuesByKey.get(key)} />)}
                    </div>
                  ) : null}
                </div>
                <div className="factory-brow__act">
                  <button type="button" className="button button--secondary factory-btn--sm" onClick={() => onOpenThread(thread.threadRef)}>
                    <JumpToIcon size={12} /> Open thread
                  </button>
                  {onAdopt && thread.adoptableIssueKeys.length > 0 ? (
                    <button
                      type="button"
                      className="button button--secondary factory-btn--sm"
                      disabled={disabled}
                      onClick={() => onAdopt({ projectKey: snapshot.projectKey, threadRef: thread.threadRef })}
                    >
                      <HandoffIcon size={12} /> {thread.adoptableIssueKeys.length > 1 ? `Adopt ${thread.adoptableIssueKeys.length}…` : "Adopt…"}
                    </button>
                  ) : null}
                </div>
              </div>
            )),
            ...issuesWithoutThreads.map((issue) => {
              const hold = snapshot.dispatchHoldsByIssueId?.[issue.id];
              return (
                <div key={`${snapshot.projectKey}:${issue.id}`} className="factory-brow factory-brow--outside" role="listitem">
                  <div className="factory-brow__main">
                    <div className="factory-brow__meta">
                      <span className="factory-brow__origin">
                        <LightningIcon size={12} /> {issue.source === "github" ? "GitHub" : "Tracker"}
                      </span>
                      {label ? <FactoryChip>{label}</FactoryChip> : null}
                      <IssueKey issueKey={issue.key} issue={issue} />
                    </div>
                    <div className="factory-brow__title">{issue.title}</div>
                    <div className="factory-brow__owner"><HandoffIcon size={12} /> <span>{hold?.reason}</span></div>
                  </div>
                  {hold?.kind === "open_pr" && (onJumpToPr || hold.prUrl) ? (
                    <div className="factory-brow__act">
                      <button type="button" className="button button--secondary factory-btn--sm" onClick={() => {
                        if (onJumpToPr) onJumpToPr(hold.prNumber, snapshot.projectKey, hold.prUrl);
                        else if (hold.prUrl) openExternalUrl(hold.prUrl);
                      }}>
                        <JumpToIcon size={12} /> Open PR
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            }),
          ];
        })}
      </div>
    </section>
  );
}

export function FactoryAdoptThreadDialog(props: {
  thread: FactoryDeliveryLoopExternalThread;
  issues: readonly FactoryDeliveryLoopIssueInput[];
  target: FactoryAdoptTarget;
  returnFocus?: RefObject<HTMLElement | null>;
  onAdopt: (issueKeys: string[]) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
}) {
  const { thread, issues, target, returnFocus, onAdopt, onClose } = props;
  const [selected, setSelected] = useState(() => new Set(target.issueKey ? [target.issueKey] : thread.adoptableIssueKeys));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalDialog<HTMLDivElement>({
    onClose: () => { if (!busy) onClose(); },
    initialFocus: cancelRef,
    returnFocus,
  });
  const adoptable = new Set(thread.adoptableIssueKeys);
  const currentIssues = issues.filter((issue) => adoptable.has(issue.key.toUpperCase()));
  const selectedKeys = currentIssues.map((issue) => issue.key.toUpperCase()).filter((key) => selected.has(key));

  async function submit() {
    if (!selectedKeys.length || busy) return;
    dialogRef.current?.focus();
    setBusy(true);
    setError("");
    try {
      const result = await onAdopt(selectedKeys);
      if (result.ok) onClose();
      else setError(result.error || "Could not adopt the selected issues.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not adopt the selected issues.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="factory-scrim" onPointerDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div ref={dialogRef} className="factory-adopt" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <header className="factory-adopt__head">
          <h2 id={titleId}>Adopt into Factory</h2>
          <strong>{thread.title}</strong>
          <div className="factory-brow__meta"><ThreadStatus thread={thread} /></div>
        </header>
        <fieldset className="factory-adopt__issues" disabled={busy}>
          <legend>Issues to track</legend>
          <ul>
            {currentIssues.map((issue) => {
              const key = issue.key.toUpperCase();
              return (
                <li key={issue.id}>
                  <label className="factory-adopt__issue">
                    <input
                      type="checkbox"
                      checked={selected.has(key)}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((value) => {
                          const next = new Set(value);
                          if (checked) next.add(key);
                          else next.delete(key);
                          return next;
                        });
                      }}
                    />
                    <IssueKey issueKey={issue.key} issue={issue} />
                    <span>{issue.title}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>
        <p className="factory-adopt__keep">Factory keeps the existing thread, checkout, and any active turn.</p>
        {error ? <p className="factory-banner" role="alert">{error}</p> : null}
        <footer className="factory-adopt__foot">
          <span className="factory-adopt__count">{selectedKeys.length} selected</span>
          <button ref={cancelRef} type="button" className="button button--secondary factory-btn--sm" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="button button--primary factory-btn--sm" disabled={busy || !selectedKeys.length} onClick={() => void submit()}>
            <HandoffIcon size={12} /> {busy ? "Adopting…" : "Adopt into Factory"}
          </button>
        </footer>
      </div>
    </div>
  );
}
