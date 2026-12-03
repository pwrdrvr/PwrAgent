import type { AppServerBackendKind, AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { createContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { parseCodexBrowserCompletionTitle } from "./codex-browser-completion";
import { readRendererSequence } from "./live-transcript-activity";

export const pendingMessagePosition = Symbol("pending transcript message position");
export const PendingMessageBody = createContext<AppServerThreadMessageEntry | undefined>(undefined);

// Plain assistant deltas change the body, while ordering and folding depend on
// message/turn metadata. Keep a stable entry for the projection and deliver the
// admitted body directly to its leaf, including inside an expanded work group.
export function usePendingMessagePosition(
  message: AppServerThreadMessageEntry | undefined,
  backend: AppServerBackendKind | undefined,
  threadId: string | undefined,
) {
  const previous = useRef<{ key: string; entry: AppServerThreadMessageEntry } | undefined>(undefined);
  const position = useMemo(() => {
    if (message?.role !== "assistant" || message.delivery || message.questions || message.origin
      || message.parts?.some(part => part.type !== "text") || parseCodexBrowserCompletionTitle(message, backend)) {
      return undefined;
    }
    const key = JSON.stringify([threadId, message.id, message.phase, message.turn, message.createdAt, readRendererSequence(message)]);
    if (previous.current?.key === key) return previous.current;
    return { key, entry: { ...message, [pendingMessagePosition]: true } };
  }, [backend, message, threadId]);
  useLayoutEffect(() => { previous.current = position; }, [position]);
  return position?.entry ?? message;
}

// Bound preview admission, not Markdown syntax. Every admitted snapshot still
// goes through the full existing parser. Final history is never delayed.
const PREVIEW_INTERVAL_MS = 100;

export function usePendingMarkdownPreview(
  threadId: string | undefined,
  message: AppServerThreadMessageEntry | undefined,
): AppServerThreadMessageEntry | undefined {
  const [preview, setPreview] = useState({ threadId, message });
  const latest = useRef({ threadId, message });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const messageId = message?.id;

  useLayoutEffect(() => () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, [threadId, messageId]);

  useLayoutEffect(() => {
    latest.current = { threadId, message };
    if (preview.threadId !== threadId || preview.message?.id !== messageId) {
      // Drop the previous thread/message immediately. Keep at most the latest
      // input and one visible snapshot; never retain a transcript cache.
      setPreview(latest.current);
      return;
    }
    if (preview.message !== message && timer.current === undefined) {
      timer.current = setTimeout(() => {
        timer.current = undefined;
        setPreview(latest.current);
      }, PREVIEW_INTERVAL_MS);
    }
  });

  // Switching and completion must not render the previous preview even for
  // one commit. The layout effect releases its reference before the paint.
  return preview.threadId === threadId && preview.message?.id === messageId
    ? preview.message
    : message;
}
