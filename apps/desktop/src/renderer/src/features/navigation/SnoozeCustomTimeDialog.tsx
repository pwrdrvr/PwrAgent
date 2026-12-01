import type { ThreadPlacementActionOptions, ThreadPlacementUndoEntry, ThreadPlacementUndoKind } from "../../lib/useThreadActionUndo";
import { useRef, useState, type FormEvent, type RefObject } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadSnoozePresets, type SetThreadSnoozeResponse } from "@pwragent/shared/contracts/thread-snooze";
import { useModalDialog } from "../../lib/useModalDialog";
import { ContextMenuCascade } from "./ContextMenuCascade";

export function SidebarSnoozeCustomDialog(props: {
  targets?: NavigationThreadSummary[];
  now?: number;
  returnFocus?: RefObject<HTMLElement | null>;
  onSetThreadSnooze?: (
    thread: NavigationThreadSummary,
    snoozedUntil: number | null,
    options?: ThreadPlacementActionOptions,
  ) => Promise<SetThreadSnoozeResponse | undefined>;
  onThreadPlacementUndo?: (kind: ThreadPlacementUndoKind, entries: ThreadPlacementUndoEntry[]) => void;
  revealChange: <Result>(operation: () => Result) => Result;
  onClose: () => void;
}) {
  const { targets, onSetThreadSnooze, revealChange, onClose } = props;
  if (!targets || targets.length === 0 || !onSetThreadSnooze) return null;
  return (
    <SnoozeCustomTimeDialog
      threadCount={targets.length}
      threadTitle={targets.length === 1 ? targets[0]!.title : undefined}
      now={props.now}
      returnFocus={props.returnFocus}
      onConfirm={async (until) => {
        let sent = 0;
        const undo: ThreadPlacementUndoEntry[] = [];
        await revealChange(async () => {
          for (const thread of targets) {
            const keepError = sent++ > 0;
            await onSetThreadSnooze(thread, until,
              props.onThreadPlacementUndo ? { keepError, undo } : keepError ? { keepError } : undefined);
          }
          props.onThreadPlacementUndo?.("snooze", undo);
        });
      }}
      onClose={onClose}
    />
  );
}

export function SnoozeMenuCascade(props: {
  label: string;
  now: number;
  onSelectPreset: (until: number) => void;
  onSelectCustom: () => void;
}) {
  const presets = buildThreadSnoozePresets(props.now);
  return (
    <ContextMenuCascade label={props.label} groupLabel="Snooze until">
      {presets.map((preset) => (
        <button
          key={preset.id}
          aria-label={`${preset.label}, ${preset.detail}`}
          className="thread-context-menu__snooze-item"
          role="menuitem"
          type="button"
          onClick={() => props.onSelectPreset(preset.until)}
        >
          <span>{preset.label}</span>
          <span className="thread-context-menu__shortcut" aria-hidden="true">
            {preset.detail}
          </span>
        </button>
      ))}
      <div className="thread-context-menu__separator" role="separator" />
      <button
        role="menuitem"
        type="button"
        onClick={props.onSelectCustom}
      >
        Custom time…
      </button>
    </ContextMenuCascade>
  );
}

type SnoozeCustomTimeDialogProps = {
  threadTitle?: string;
  threadCount?: number;
  now?: number;
  onConfirm: (snoozedUntil: number) => Promise<void> | void;
  onClose: () => void;
  returnFocus?: RefObject<HTMLElement | null>;
};

function formatLocalDateValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatLocalTimeValue(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

function defaultCustomDate(now: number): Date {
  // Default to the next whole hour at least 1 hour out, or tomorrow 9:00 AM if late at night.
  const base = new Date(now + 60 * 60 * 1000);
  base.setMinutes(0, 0, 0);
  if (base.getTime() <= now + 15 * 60 * 1000) {
    base.setHours(base.getHours() + 1);
  }
  return base;
}

/**
 * Custom time picker for Snooze ▸ Custom time…. Uses local date and time
 * inputs and refuses times in the past.
 */
export function SnoozeCustomTimeDialog(props: SnoozeCustomTimeDialogProps) {
  const { onConfirm, onClose } = props;
  const initialDate = defaultCustomDate(props.now ?? Date.now());
  const [dateValue, setDateValue] = useState<string>(() => formatLocalDateValue(initialDate));
  const [timeValue, setTimeValue] = useState<string>(() => formatLocalTimeValue(initialDate));
  const [error, setError] = useState<string | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useModalDialog({
    onClose,
    initialFocus: dateInputRef,
    ...(props.returnFocus === undefined ? {} : { returnFocus: props.returnFocus }),
  });

  const count = props.threadCount ?? 1;
  const heading = count > 1
    ? `Snooze ${count} threads until…`
    : props.threadTitle
      ? `Snooze "${props.threadTitle}" until…`
      : "Snooze thread until…";

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const parsed = new Date(`${dateValue}T${timeValue}`);
    const until = parsed.getTime();
    const currentNow = props.now ?? Date.now();
    if (!dateValue || !timeValue || !Number.isFinite(until)) {
      setError("Choose a valid date and time.");
      return;
    }
    if (until <= currentNow) {
      setError("Choose a time in the future.");
      return;
    }
    setError(undefined);
    setSubmitting(true);
    Promise.resolve(onConfirm(until)).then(
      () => onClose(),
      (err: unknown) => {
        setSubmitting(false);
        setError(err instanceof Error ? err.message : String(err));
      },
    );
  };

  return (
    <div
      className="pr-detach-warning-modal"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        aria-labelledby="snooze-custom-time-title"
        aria-describedby="snooze-custom-time-summary"
        aria-modal="true"
        className="pr-detach-warning-dialog snooze-custom-time-dialog"
        role="dialog"
      >
        <h2 id="snooze-custom-time-title">{heading}</h2>
        <p id="snooze-custom-time-summary">
          Hides {count > 1 ? "these threads" : "this thread"} in Snoozed until the chosen time. Pinned slots are restored on wake.
        </p>
        <form className="snooze-custom-time-dialog__form" onSubmit={handleSubmit}>
          <div className="snooze-custom-time-dialog__fields">
            <label className="snooze-custom-time-dialog__field">
              <span>Date</span>
              <input
                ref={dateInputRef}
                aria-label="Wake date"
                className="snooze-custom-time-dialog__input"
                required
                type="date"
                value={dateValue}
                onChange={(event) => {
                  setDateValue(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
            <label className="snooze-custom-time-dialog__field">
              <span>Time</span>
              <input
                aria-label="Wake time"
                className="snooze-custom-time-dialog__input"
                required
                type="time"
                value={timeValue}
                onChange={(event) => {
                  setTimeValue(event.target.value);
                  setError(undefined);
                }}
              />
            </label>
          </div>
          {error ? (
            <p className="settle-unpinned-dialog__error" role="alert">{error}</p>
          ) : null}
          <div className="pr-detach-warning-dialog__actions">
            <button
              disabled={submitting}
              type="button"
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              className="settle-unpinned-dialog__confirm"
              disabled={submitting}
              type="submit"
            >
              {submitting ? "Snoozing…" : "Snooze"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
