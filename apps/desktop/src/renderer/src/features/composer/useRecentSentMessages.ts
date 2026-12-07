import { useEffect, useState } from "react";
import type { ComposerDraftSnapshotRecord } from "@pwragent/shared/contracts/composer-drafts";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import { useThreadLinks } from "../../lib/thread-links";
import type { ComposerSkillToken } from "./ComposerInputTypes";
import { serializeDraftWithSkillTokens } from "./composer-mention-tokens";
import {
  recentSentMessages,
  type RecentSentMessage,
  type SentMessageEntry,
} from "./recent-sent-messages";

const NO_MESSAGES: RecentSentMessage[] = [];
/** Journal rows read per opening; the tab keeps at most 50 after filtering. */
const SENT_READ_LIMIT = 200;

/** Canonical Markdown for a journaled message, chips included. */
function sentDraftBody(record: ComposerDraftSnapshotRecord): string {
  return record.textFormat === "canonical-markdown"
    ? record.text
    : serializeDraftWithSkillTokens(record.text, record.skillTokens as ComposerSkillToken[]);
}

export function threadKey(backend: string | undefined, threadId: string | undefined): string | undefined {
  return backend && threadId ? `${backend}\u0000${threadId}` : undefined;
}

/**
 * Where a journaled message was sent: the project of its thread's loaded
 * navigation row, or of the launchpad directory it started from. `null`
 * means unknown (a thread that is not loaded), which drops the message, so
 * another project's text never shows here by accident.
 */
export function sentDraftProjectPath(
  record: Pick<ComposerDraftSnapshotRecord, "backend" | "threadId" | "directoryKey" | "scopeKind">,
  /** Each known thread's project checkout, by `threadKey`; `""` for none. */
  threads: ReadonlyMap<string, string>,
): string | undefined | null {
  if (record.scopeKind === "launchpad") {
    return record.directoryKey?.startsWith("directory:")
      ? record.directoryKey.slice("directory:".length) || null
      : null;
  }
  const key = threadKey(record.backend, record.threadId);
  const project = key ? threads.get(key) : undefined;
  return project === undefined ? null : project || undefined;
}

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
  const ownKey = threadKey(params.thread?.source, params.thread?.id);

  useEffect(() => {
    if (!enabled || !list) return;
    let current = true;
    void list({ limit: SENT_READ_LIMIT }).then((response) => {
      if (!current) return;
      const threads = new Map<string, string>();
      for (const row of readLoadedThreads?.() ?? []) {
        const rowKey = threadKey(row.source, row.id);
        if (rowKey) threads.set(rowKey, row.linkedDirectories[0]?.path ?? "");
      }
      if (ownKey) threads.set(ownKey, projectPath ?? "");
      const entries: SentMessageEntry[] = [];
      for (const record of response.drafts) {
        const project = sentDraftProjectPath(record, threads);
        if (project === null) continue;
        entries.push({
          body: sentDraftBody(record),
          sentAt: record.updatedAt,
          ...(project ? { projectPath: project } : {}),
        });
      }
      setLoaded({ key, messages: recentSentMessages(entries, projectPath) });
    }, () => {
      if (current) setLoaded({ key, messages: NO_MESSAGES });
    });
    return () => {
      current = false;
    };
  }, [enabled, key, list, ownKey, projectPath, readLoadedThreads]);

  return loaded?.key === key ? loaded.messages : NO_MESSAGES;
}
