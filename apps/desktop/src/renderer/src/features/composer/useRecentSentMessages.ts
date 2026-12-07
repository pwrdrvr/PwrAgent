import { useEffect, useState } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import { useThreadLinks } from "../../lib/thread-links";
import {
  recentFromSentDrafts,
  recentSentDraftsRequest,
  threadKey,
  type LoadedThreadProject,
  type RecentSentMessage,
} from "./recent-sent-messages";

const NO_MESSAGES: RecentSentMessage[] = [];

/**
 * The Recent tab's messages, read again every time `enabled` turns on (the
 * `/` picker opening), like the saved prompts.
 */
export function useRecentSentMessages(params: {
  desktopApi?: Pick<DesktopApi, "listSentComposerDrafts">;
  enabled: boolean;
  projectPath?: string;
  /** The composer's own thread, which counts even before its row loads. */
  thread?: Pick<NavigationThreadSummary, "id" | "source">;
}): RecentSentMessage[] {
  const list = params.desktopApi?.listSentComposerDrafts;
  const links = useThreadLinks();
  const readLoadedThreads = links?.readLoadedThreads;
  const [loaded, setLoaded] = useState<{ key: string; messages: RecentSentMessage[] }>();
  const key = params.projectPath ?? "";
  const { enabled, projectPath } = params;
  const ownBackend = params.thread?.source;
  const ownThreadId = params.thread?.id;
  const ownKey = threadKey(ownBackend, ownThreadId);

  useEffect(() => {
    if (!enabled || !list) return;
    let current = true;
    const loadedThreads: LoadedThreadProject[] = (readLoadedThreads?.() ?? []).map((row) => ({
      backend: row.source,
      threadId: row.id,
      projectPath: row.linkedDirectories[0]?.path,
    }));
    void list(recentSentDraftsRequest({
      threads: loadedThreads,
      ...(ownBackend && ownThreadId ? { ownThread: { backend: ownBackend, threadId: ownThreadId } } : {}),
      projectPath,
    })).then((response) => {
      if (!current) return;
      const threads = new Map<string, string>();
      for (const row of loadedThreads) {
        const rowKey = threadKey(row.backend, row.threadId);
        if (rowKey) threads.set(rowKey, row.projectPath ?? "");
      }
      setLoaded({
        key,
        messages: recentFromSentDrafts({ drafts: response.drafts, threads, ownThreadKey: ownKey, projectPath }),
      });
    }, () => {
      if (current) setLoaded({ key, messages: NO_MESSAGES });
    });
    return () => {
      current = false;
    };
  }, [enabled, key, list, ownBackend, ownKey, ownThreadId, projectPath, readLoadedThreads]);

  return loaded?.key === key ? loaded.messages : NO_MESSAGES;
}
