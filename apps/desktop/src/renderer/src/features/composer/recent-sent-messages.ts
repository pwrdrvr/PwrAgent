import type {
  ComposerDraftSnapshotRecord,
  ListSentComposerDraftsRequest,
} from "@pwragent/shared/contracts/composer-drafts";
import { sameSavedPromptProject } from "@pwragent/shared/saved-prompts";
import type { ComposerSkillToken } from "./ComposerInputTypes";
import { serializeDraftWithSkillTokens } from "./composer-mention-tokens";

/**
 * The `/` picker's Recent tab: messages the operator sent in this project's
 * threads, newest first, each text once. The texts come from the composer's
 * recovery journal, which already keeps sent messages; listing them writes
 * nothing.
 */
export type SentMessageEntry = {
  /** Canonical composer Markdown, chips included. */
  body: string;
  sentAt: number;
  /** The project checkout the message was sent in, when it is known. */
  projectPath?: string;
};

export type RecentSentMessage = {
  body: string;
  sentAt: number;
};

/** At most this many rows: more is a history browser, not a picker. */
export const RECENT_SENT_MESSAGES_LIMIT = 50;

/** Two sends are the same message when they differ only in surrounding whitespace. */
export function recentSentMessageKey(body: string): string {
  return body.trim();
}

/**
 * Keep the entries sent in `projectPath` (an entry with no known project
 * counts only for a composer with no project), drop blank ones, keep each
 * text's newest send, and order newest first.
 */
export function recentSentMessages(
  entries: readonly SentMessageEntry[],
  projectPath: string | undefined,
  limit = RECENT_SENT_MESSAGES_LIMIT,
): RecentSentMessage[] {
  const newest = new Map<string, RecentSentMessage>();
  for (const entry of entries) {
    const key = recentSentMessageKey(entry.body);
    if (!key || !sameSavedPromptProject(entry.projectPath, projectPath)) continue;
    const kept = newest.get(key);
    if (!kept || entry.sentAt > kept.sentAt) newest.set(key, { body: key, sentAt: entry.sentAt });
  }
  return [...newest.values()]
    .sort((left, right) => right.sentAt - left.sentAt || left.body.localeCompare(right.body))
    .slice(0, Math.max(0, limit));
}

/** The messages that contain the typed query, still newest first. */
export function filterRecentSentMessages(
  messages: readonly RecentSentMessage[],
  query: string,
): RecentSentMessage[] {
  const needle = query.trim().toLowerCase();
  return needle ? messages.filter((message) => message.body.toLowerCase().includes(needle)) : [...messages];
}

/** "just now", "5m ago", "3h ago", "2d ago", "6w ago": a Recent row's age. */
export function formatSentAge(sentAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - sentAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days < 14 ? `${days}d ago` : `${Math.floor(days / 7)}w ago`;
}

/**
 * Distinct messages main returns per opening. Above the tab's 50 because
 * the tab dedupes on the canonical text, which can merge a few more.
 */
export const SENT_READ_LIMIT = 200;

export type LoadedThreadProject = { backend: string; threadId: string; projectPath?: string };

/**
 * What to ask main for: the messages of this project's loaded threads, the
 * composer's own thread, and the project's launchpad. Main then reads past
 * other projects' sends instead of filling its window with them.
 */
export function recentSentDraftsRequest(params: {
  threads: readonly LoadedThreadProject[];
  ownThread?: { backend: string; threadId: string };
  projectPath?: string;
}): ListSentComposerDraftsRequest {
  const threads = params.threads
    .filter((thread) => sameSavedPromptProject(thread.projectPath || undefined, params.projectPath))
    .map(({ backend, threadId }) => ({ backend, threadId }));
  if (params.ownThread) threads.push({ backend: params.ownThread.backend, threadId: params.ownThread.threadId });
  return {
    limit: SENT_READ_LIMIT,
    scope: { threads, directoryKeys: params.projectPath ? [`directory:${params.projectPath}`] : [] },
  };
}

/** Canonical Markdown for a journaled message, chips included. */
export function sentDraftBody(record: Pick<ComposerDraftSnapshotRecord, "text" | "textFormat" | "skillTokens">): string {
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
 * The Recent tab for a composer in `projectPath`, from journaled sends.
 * `threads` maps each loaded thread to its project (`""` for none); the
 * composer's own thread counts as `projectPath` even before its row loads.
 */
export function recentFromSentDrafts(params: {
  drafts: readonly ComposerDraftSnapshotRecord[];
  threads: ReadonlyMap<string, string>;
  ownThreadKey?: string;
  projectPath?: string;
}): RecentSentMessage[] {
  const threads = new Map(params.threads);
  if (params.ownThreadKey) threads.set(params.ownThreadKey, params.projectPath ?? "");
  const entries: SentMessageEntry[] = [];
  for (const record of params.drafts) {
    const project = sentDraftProjectPath(record, threads);
    if (project === null) continue;
    entries.push({
      body: sentDraftBody(record),
      sentAt: record.updatedAt,
      ...(project ? { projectPath: project } : {}),
    });
  }
  return recentSentMessages(entries, params.projectPath);
}
