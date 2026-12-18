import { useCallback, useEffect, useRef } from "react";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary, RemoteThreadPin } from "@pwragent/shared/contracts/navigation";
import type { AppNoticeToastNotice } from "../features/notifications/AppNoticeToast";
import type { DesktopApi } from "./desktop-api";
import { isAccelLetter, isEditableTarget, isPlatformPrimaryAccel } from "./keyboard-accel";
import type { ResolvedThreadLink } from "./thread-links";
import {
  EMPTY_UNDO_TOAST_QUEUE,
  reduceUndoToastQueue,
  UNDO_TOAST_REVEAL_MS,
  type UndoToastQueueAction,
} from "./thread-undo-toast-queue";

export type ThreadPlacementUndoKind = "settle" | "unsettle" | "snooze" | "wake";
export type ThreadPlacementUndoEntry = {
  token: string;
  federationTarget?: FederationTarget;
  thread?: NavigationThreadSummary;
  count: number;
  viewerMount?: RemoteThreadPin;
};

export type ThreadPlacementActionOptions = { keepError?: boolean; undo?: ThreadPlacementUndoEntry[] };

type UndoResult = {
  message?: string;
  retry?: boolean;
  undone?: boolean;
  threadLink?: ResolvedThreadLink;
};

export type ThreadUndoAction = {
  title: string;
  message?: string;
  /** Identity keys of the threads this card announces as archived. */
  archivedThreadKeys?: readonly string[];
  run: () => Promise<UndoResult | void>;
};

type Entry = ThreadUndoAction & { id: string };

/** Every undoable action shares this one card. */
const UNDO_TOAST_SLOT = "thread-action-undo";

export function useThreadActionUndo(
  api: DesktopApi | undefined,
  show: (notice: AppNoticeToastNotice) => void,
  dismiss: (id: string) => void,
  /** Told the archived threads the card shows whenever its action changes. */
  onShownArchivedThreadKeys?: (keys: readonly string[]) => void,
): (action: ThreadUndoAction) => void {
  const history = useRef<Entry[]>([]);
  const running = useRef(false);
  const nextId = useRef(0);
  const toast = useRef(EMPTY_UNDO_TOAST_QUEUE);
  const undoRef = useRef<(entry: Entry) => Promise<boolean>>(async () => false);
  // Applies one change to the shared card's queue and shows its result: the
  // shown action in the slot, or nothing once the queue is empty.
  const updateToast = useCallback((change: UndoToastQueueAction): void => {
    const previous = toast.current;
    const next = reduceUndoToastQueue(previous, change);
    if (next === previous) return;
    toast.current = next;
    const index = next.shownId === undefined ? -1 : next.ids.indexOf(next.shownId);
    const entry = history.current.find((item) => item.id === next.shownId);
    onShownArchivedThreadKeys?.(entry?.archivedThreadKeys ?? []);
    if (!entry) {
      if (previous.shownId !== undefined) dismiss(previous.shownId);
      return;
    }
    const total = next.ids.length;
    show({
      id: entry.id,
      transientSlot: UNDO_TOAST_SLOT,
      title: entry.title,
      message: entry.message ?? "",
      ...(next.revealed ? { autoDismissMs: UNDO_TOAST_REVEAL_MS } : {}),
      // Closing the card or letting it run out passes it to the next action;
      // the action itself stays undoable with Cmd+Z.
      onDismiss: () => updateToast({ type: "remove", id: entry.id }),
      onExpire: () => updateToast({ type: "remove", id: entry.id }),
      actions: [{ label: "Undo", onClick: () => { void undoRef.current(entry); } }],
      ...(total > 1 ? {
        navigation: {
          label: "Undoable thread actions",
          current: index + 1,
          total,
          dismissAll: {
            label: "undo notices",
            onDismiss: () => updateToast({ type: "clear" }),
          },
          onPrevious: index > 0 ? () => updateToast({ type: "select", index: index - 1 }) : undefined,
          onNext: index < total - 1 ? () => updateToast({ type: "select", index: index + 1 }) : undefined,
        },
      } : {}),
    });
  }, [dismiss, onShownArchivedThreadKeys, show]);
  const undo = useCallback(async (entry?: Entry): Promise<boolean> => {
    const action = entry ?? history.current.at(-1);
    if (!action || running.current || !history.current.includes(action)) return false;
    running.current = true;
    updateToast({ type: "remove", id: action.id });
    // Also closes a "Retry Undo" notice left by an earlier attempt.
    dismiss(action.id);
    let result: UndoResult | void;
    try {
      result = await action.run();
    } catch (error) {
      result = { retry: true, message: error instanceof Error ? error.message : String(error) };
    } finally {
      running.current = false;
    }
    if (!result?.retry) history.current = history.current.filter((item) => item !== action);
    if (result?.message || result?.threadLink) show({
      id: action.id,
      title: result.retry ? "Undo incomplete" : result.undone === false ? "Undo unavailable" : "Thread action undone",
      message: result.message ?? result.threadLink?.title ?? "",
      threadLink: result.threadLink,
      tone: result.retry ? "error" : "neutral",
      ...(result.retry ? {
        autoDismiss: false,
        actions: [{ label: "Retry Undo", onClick: () => { void undo(action); } }],
      } : {}),
    });
    return true;
  }, [dismiss, show, updateToast]);
  useEffect(() => {
    undoRef.current = undo;
  }, [undo]);

  useEffect(() => api?.onUndoThreadActionRequested?.(() => {
    if (history.current.length) void undo();
    else show({ id: "thread-action-empty", title: "Nothing to undo", message: "" });
  }), [api, show, undo]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.shiftKey || event.altKey
        || !isPlatformPrimaryAccel(event) || !isAccelLetter(event, "z") || isEditableTarget(event)
        || (event.target instanceof Element && event.target.closest("[contenteditable], .xterm"))
        || (!history.current.length && !running.current)) return;
      event.preventDefault();
      void undo();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undo]);

  return useCallback((action: ThreadUndoAction) => {
    const entry = { ...action, id: `thread-action:${++nextId.current}` };
    if (history.current.length >= 50) {
      const expired = history.current.shift();
      if (expired) {
        updateToast({ type: "remove", id: expired.id });
        dismiss(expired.id);
      }
    }
    history.current.push(entry);
    updateToast({ type: "push", id: entry.id });
  }, [dismiss, updateToast]);
}
