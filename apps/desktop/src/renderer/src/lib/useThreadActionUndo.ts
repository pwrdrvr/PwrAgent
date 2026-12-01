import { useCallback, useEffect, useRef } from "react";
import type { FederationTarget, FederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppNoticeToastNotice } from "../features/notifications/AppNoticeToast";
import type { DesktopApi } from "./desktop-api";
import { isAccelLetter, isEditableTarget, isPlatformPrimaryAccel } from "./keyboard-accel";
import type { ResolvedThreadLink } from "./thread-links";

export type ThreadPlacementUndoKind = "settle" | "unsettle" | "snooze" | "wake";
export type ThreadPlacementUndoEntry = {
  token: string;
  federationTarget?: FederationTarget;
  thread?: NavigationThreadSummary;
  count: number;
  viewerPin?: { ref: FederatedThreadRef; rank: string };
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
  run: () => Promise<UndoResult | void>;
};

type Entry = ThreadUndoAction & { id: string };

export function useThreadActionUndo(
  api: DesktopApi | undefined,
  show: (notice: AppNoticeToastNotice) => void,
  dismiss: (id: string) => void,
): (action: ThreadUndoAction) => void {
  const history = useRef<Entry[]>([]);
  const running = useRef(false);
  const nextId = useRef(0);
  const undo = useCallback(async (entry?: Entry): Promise<boolean> => {
    const action = entry ?? history.current.at(-1);
    if (!action || running.current || !history.current.includes(action)) return false;
    running.current = true;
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
  }, [dismiss, show]);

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
      if (expired) dismiss(expired.id);
    }
    history.current.push(entry);
    show({
      id: entry.id,
      title: entry.title,
      message: entry.message ?? "",
      actions: [{ label: "Undo", onClick: () => { void undo(entry); } }],
    });
  }, [dismiss, show, undo]);
}
