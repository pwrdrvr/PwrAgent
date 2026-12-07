import { useId, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ThreadLock, ThreadLockContinuation } from "@pwragent/shared/contracts/navigation";
import { LockIcon } from "../../icons";
import { useThreadLinks, type ResolvedThreadLink } from "../../lib/thread-links";
import { useModalDialog } from "../../lib/useModalDialog";
import { ThreadChip } from "../thread-detail/ThreadChip";

const LOCKED_AT_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** "You · Oct 5, 6:31 PM": who set the lock, and when. A moved thread says "Moved". */
export function describeThreadLockOrigin(lock: ThreadLock): string {
  const who = lock.source === "agent_tool"
    ? "Agent tool"
    : lock.source === "peer"
      ? "Another instance"
      : lock.source === "messaging"
        ? "Messaging"
        : lock.source === "handoff"
          ? "Moved"
          : "You";
  return `${who} · ${LOCKED_AT_FORMAT.format(lock.continuation?.movedAt ?? lock.lockedAt)}`;
}

export type ThreadLockCardProps = {
  lock: ThreadLock;
  /** Rejects with a message to show on the card. */
  onUnlock?: () => Promise<void>;
  onEditNote?: () => void;
  /**
   * Opens the thread a moved thread continues in. Defaults to the window's
   * thread links, which open a peer's thread the way a transcript link does.
   */
  onOpenContinuation?: (link: ResolvedThreadLink) => void;
};

/** The machine a moved thread went to, by the name it had then. */
function continuationMachine(continuation: ThreadLockContinuation): string {
  return continuation.instanceLabel?.trim() || "another machine";
}

/**
 * Sits centered over a locked thread, whose transcript and composer dim
 * behind it. Only the card takes the pointer: the transcript under the dim
 * still scrolls and selects, since reading or copying is the usual reason to
 * open a locked thread.
 */
export function ThreadLockCard(props: ThreadLockCardProps) {
  if (props.lock.continuation) {
    return <MovedThreadLockCard {...props} continuation={props.lock.continuation} />;
  }
  return <NoteThreadLockCard {...props} />;
}

function NoteThreadLockCard(props: ThreadLockCardProps) {
  const headingId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { onUnlock } = props;

  return (
    <div className="thread-lock-layer">
      <section aria-labelledby={headingId} className="thread-lock-card">
        <h2 id={headingId} className="thread-lock-card__heading">
          <LockIcon size={15} aria-hidden="true" />
          Thread locked
        </h2>
        <p className={`thread-lock-card__note${props.lock.note ? "" : " thread-lock-card__note--empty"}`}>
          {props.lock.note ?? "No note."}
        </p>
        <div className="thread-lock-card__actions">
          {onUnlock ? (
            <button
              className="button button--primary"
              disabled={busy}
              type="button"
              onClick={async () => {
                setBusy(true);
                setError(undefined);
                try {
                  await onUnlock();
                } catch (unlockError) {
                  setError(unlockError instanceof Error ? unlockError.message : String(unlockError));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Unlock
            </button>
          ) : null}
          {props.onEditNote ? (
            <button
              className="button button--secondary"
              disabled={busy}
              type="button"
              onClick={props.onEditNote}
            >
              {props.lock.note ? "Edit Note" : "Add Note"}
            </button>
          ) : null}
          <span className="thread-lock-card__origin">{describeThreadLockOrigin(props.lock)}</span>
        </div>
        {error ? <p className="thread-lock-card__error" role="alert">{error}</p> : null}
      </section>
    </div>
  );
}

/**
 * A thread that moved to another machine. The lock points at the thread that
 * took the work over, so the card's first action is to go there; unlocking
 * here asks first, because a reply would start a second copy of the work.
 */
function MovedThreadLockCard(props: ThreadLockCardProps & { continuation: ThreadLockContinuation }) {
  const { continuation, onUnlock } = props;
  const headingId = useId();
  const [confirming, setConfirming] = useState(false);
  const unlockRef = useRef<HTMLButtonElement>(null);
  const threadLinks = useThreadLinks();
  const machine = continuationMachine(continuation);
  const { backend, threadId, instanceId, instanceLabel, title } = continuation;
  const link = useMemo((): ResolvedThreadLink => {
    const ref = { backend, threadId, instanceId };
    const resolved = threadLinks?.resolve(ref) ?? { ...ref, title: "" };
    // A peer's thread that navigation has not loaded names its owner, not the owner's id.
    return !resolved.instanceLabel && instanceLabel ? { ...resolved, instanceLabel } : resolved;
  }, [threadLinks, backend, threadId, instanceId, instanceLabel]);
  const open = props.onOpenContinuation ?? threadLinks?.show;

  return (
    <div className="thread-lock-layer">
      <section aria-labelledby={headingId} className="thread-lock-card thread-lock-card--moved">
        <h2 id={headingId} className="thread-lock-card__heading">
          <LockIcon size={15} aria-hidden="true" />
          Moved to {machine}
        </h2>
        <p className="thread-lock-card__body">
          This thread continues on {machine}. Reply there so the work stays in one place.
        </p>
        <div className="thread-lock-card__continuation">
          {open ? (
            <ThreadChip
              {...(title ? { fallbackLabel: title } : {})}
              link={link}
              onOpen={open}
            />
          ) : (
            <span className="thread-lock-card__continuation-title">{title || threadId}</span>
          )}
        </div>
        <div className="thread-lock-card__actions">
          {open ? (
            <button
              className="button button--primary"
              type="button"
              onClick={() => open(link)}
            >
              Open on {machine}
            </button>
          ) : null}
          {onUnlock ? (
            <button
              ref={unlockRef}
              className="button button--secondary"
              type="button"
              onClick={() => setConfirming(true)}
            >
              Unlock Here…
            </button>
          ) : null}
          <span className="thread-lock-card__origin">{describeThreadLockOrigin(props.lock)}</span>
        </div>
      </section>
      {confirming && onUnlock ? (
        <UnlockMovedThreadDialog
          machine={machine}
          returnFocus={unlockRef}
          onCancel={() => setConfirming(false)}
          onUnlock={async () => {
            await onUnlock();
            setConfirming(false);
          }}
        />
      ) : null}
    </div>
  );
}

/** Mounted only while open. Focus starts on Cancel: unlocking is the risky choice. */
function UnlockMovedThreadDialog(props: {
  machine: string;
  returnFocus: RefObject<HTMLElement | null>;
  onCancel: () => void;
  /** Rejects with a message to show in the dialog. */
  onUnlock: () => Promise<void>;
}) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const dialogRef = useModalDialog<HTMLElement>({
    // An unlock in flight cannot be called back, so the dialog waits for it.
    onClose: () => {
      if (!busy) props.onCancel();
    },
    initialFocus: cancelRef,
    returnFocus: props.returnFocus,
  });

  return createPortal(
    <div className="rename-thread-backdrop" role="presentation">
      <section
        ref={dialogRef}
        aria-describedby={bodyId}
        aria-labelledby={titleId}
        aria-modal="true"
        className="rename-thread-dialog"
        role="dialog"
      >
        <h2 id={titleId}>Unlock this thread?</h2>
        <p id={bodyId} className="thread-lock-dialog__lede">
          The work continues on {props.machine}. Replying here starts a second copy of it.
        </p>
        {error ? (
          <p className="rename-thread-dialog__error" role="alert">{error}</p>
        ) : null}
        <div className="rename-thread-dialog__actions">
          <button
            ref={cancelRef}
            className="button button--secondary"
            disabled={busy}
            type="button"
            onClick={props.onCancel}
          >
            Cancel
          </button>
          <button
            className="button button--primary"
            disabled={busy}
            type="button"
            onClick={async () => {
              setBusy(true);
              setError(undefined);
              try {
                await props.onUnlock();
              } catch (unlockError) {
                setError(unlockError instanceof Error ? unlockError.message : String(unlockError));
                setBusy(false);
              }
            }}
          >
            Unlock
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}
