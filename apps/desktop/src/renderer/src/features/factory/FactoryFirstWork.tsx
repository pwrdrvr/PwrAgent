import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  resolveFactoryTrackerAvailability,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { FactoryDispatchBlocker } from "./FactoryDispatchBlocker";
import type { FactoryDeliveryLoopCommandOutcome } from "./useFactoryDeliveryLoops";

type RunCommand = (command: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopCommandOutcome | boolean | void>;

export function factoryFirstWorkItem(snapshot: FactoryDeliveryLoopSnapshot | undefined) {
  return snapshot?.issues.find((item) => item.liveTask?.taskId || item.lastCompletedTask?.taskId || (item.owningThreadId && !item.adoptedThread));
}

export function FactoryFirstWork({
  snapshot, projectKey, projectLabel, busy, runCommand, onOpenThread, localOnly, onReviewDispatch,
  addWorkRequest, showBlocker,
}: {
  snapshot?: FactoryDeliveryLoopSnapshot;
  projectKey: string;
  projectLabel: string;
  busy?: boolean;
  runCommand: RunCommand;
  onOpenThread: (threadRef: string) => void;
  localOnly: boolean;
  onReviewDispatch: () => void;
  addWorkRequest?: number;
  showBlocker?: boolean;
}) {
  const titleId = useId();
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (addWorkRequest !== undefined) setComposing(true);
  }, [addWorkRequest]);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const requestId = useRef<string | undefined>(undefined);
  const addButton = useRef<HTMLButtonElement>(null);
  const started = factoryFirstWorkItem(snapshot);
  const threadRef = started?.liveTask?.taskId ?? started?.lastCompletedTask?.taskId ?? started?.owningThreadId;
  const readyIds = snapshot?.readyFrontIds ?? snapshot?.issues.filter((item) => item.state === "todo").map((item) => item.id) ?? [];
  const firstLocalItem = readyIds.length === 1 && snapshot?.issues.some((item) =>
    item.id === readyIds[0] && item.source === "local_brief" && !item.sourceThreadUrl,
  );
  const availableTrackers = snapshot && resolveFactoryTrackerAvailability(snapshot);
  const enabledTrackers = snapshot?.config.enabledTrackers ?? ["local", "linear", "github", "atlassian"] as const;
  const trackerActive = availableTrackers && enabledTrackers.some((tracker) => tracker !== "local" && availableTrackers[tracker]);
  const direct = localOnly && firstLocalItem && !trackerActive && !snapshot?.issues.some((issue) => issue.pr);
  const live = snapshot?.config.enrolled && snapshot.config.mode === "live";
  const blocker = showBlocker && live && !threadRef ? snapshot?.lastTick?.blockedBy : undefined;
  const canRetry = blocker?.fix === "retry_sync";
  const disabled = busy || pending;

  const run = async (command: FactoryDeliveryLoopCommand) => {
    const result = await runCommand(command);
    if (result === false) throw new Error("Factory could not save the change.");
    if (typeof result === "object" && !result.ok) throw new Error(result.error);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = title.trim();
    if (!value || disabled) return;
    setPending(true);
    setError(undefined);
    try {
      const id = requestId.current ??= `local-${globalThis.crypto.randomUUID()}`;
      await run({
        action: "upsert_local_item", projectKey,
        item: { id, title: value, state: "todo", source: "local_brief" },
      });
      setComposing(false);
      setTitle("");
      requestId.current = undefined;
      requestAnimationFrame(() => addButton.current?.focus());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  const goLive = async () => {
    if (disabled || !direct) return;
    setPending(true);
    setError(undefined);
    try {
      if (!snapshot?.config.enrolled) await run({ action: "enroll", projectKey });
      await run({ action: "set_mode", projectKey, mode: "live", completeAuthoritySetup: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };

  return (
    <section className="factory-first-work" aria-label="First work" data-testid="factory-first-work">
      {threadRef ? (
        <div className="factory-first-work__head">
          <div>
            <h3>First work started</h3>
            <p>{started?.title}</p>
          </div>
          <button type="button" className="button button--secondary factory-btn--sm" onClick={() => onOpenThread(threadRef)}>
            Open thread
          </button>
        </div>
      ) : (
        <div>
          <h3>First work</h3>
          <p>Setup finishes when the first item starts.</p>
        </div>
      )}
      {blocker ? (
        <FactoryDispatchBlocker blocker={blocker} busy={disabled}
          actionLabel={blocker.fix === "add_work" ? "Add an item" : canRetry ? undefined : "Open Backlog"}
          onFix={() => {
            if (blocker.fix === "add_work") setComposing(true);
            else if (canRetry) {
              void run({ action: "evaluate_tick", projectKey }).catch((cause: unknown) => {
                setError(cause instanceof Error ? cause.message : String(cause));
              });
            } else onReviewDispatch();
          }} />
      ) : null}
      {composing ? (
        <form className="factory-first-work__composer" onSubmit={(event) => void submit(event)}>
          <label htmlFor={titleId}>Work title</label>
          <input id={titleId} type="text" maxLength={256} value={title} required autoFocus
            placeholder={`What should Factory do in ${projectLabel}?`}
            onChange={(event) => setTitle(event.target.value)} disabled={pending} />
          <div className="factory-first-work__head">
            <span>Local · {projectLabel}</span>
            <div className="factory-first-work__actions">
              <button type="button" className="button button--ghost factory-btn--sm" disabled={pending}
                onClick={() => {
                  setComposing(false);
                  requestAnimationFrame(() => addButton.current?.focus());
                }}>
                Cancel
              </button>
              <button type="submit" className="button button--primary factory-btn--sm" disabled={disabled || !title.trim()}>
                Add to Backlog
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="factory-first-work__actions">
          <button ref={addButton} type="button" className="button button--secondary factory-btn--sm" disabled={disabled}
            onClick={() => setComposing(true)}>
            Add work
          </button>
          {!threadRef && !live ? (
            <button type="button" className="button button--primary factory-btn--sm"
              disabled={disabled || readyIds.length === 0 || snapshot?.liveExecutionAvailable === false}
              onClick={() => direct ? void goLive() : onReviewDispatch()}>
              {direct ? "Go Live" : "Review dispatch plan"}
            </button>
          ) : null}
        </div>
      )}
      {error ? <p role="alert" className="factory-banner">{error}</p> : null}
    </section>
  );
}
