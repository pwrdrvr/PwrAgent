import { sameSavedPromptProject } from "@pwragent/shared/saved-prompts";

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
