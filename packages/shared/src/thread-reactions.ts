import { NAVIGATION_REACTION_MAX_LENGTH } from "./contracts/navigation";
import { navigationReactionKey } from "./navigation-reaction-filter";

/**
 * Maximum emoji reactions an agent tool may store on a single thread.
 * Matches `MAX_ROW_NESTED_RECORDS` in navigation projection so tool-managed
 * reactions never truncate on sidebar rows or Drafts emoji filters.
 */
export const MAX_THREAD_REACTIONS = 16;

/**
 * Matches standard Unicode emoji, regional indicator flags, keycap numbers,
 * and negative-circled Latin letter badges — the same set the desktop
 * reaction picker accepts.
 */
export const THREAD_REACTION_EMOJI_PATTERN =
  /[\p{Extended_Pictographic}\u{1F150}-\u{1F169}\u{1F1E6}-\u{1F1FF}]|[0-9#*]\uFE0F?\u20E3/u;

const WHITESPACE_PATTERN = /\s/u;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("en", { granularity: "grapheme" })
    : undefined;

export type ThreadReactionMutation =
  | { action: "add"; emojis: readonly string[] }
  | { action: "remove"; emojis: readonly string[] }
  | { action: "set"; emojis: readonly string[] }
  | { action: "clear" };

export type ThreadReactionMutationApplied = {
  ok: true;
  previousReactions: string[];
  reactions: string[];
  changed: boolean;
  added: string[];
  removed: string[];
};

export type ThreadReactionMutationRejected = {
  ok: false;
  code: "max_reactions_exceeded";
  message: string;
  maxReactions: number;
};

export type ThreadReactionMutationResult =
  | ThreadReactionMutationApplied
  | ThreadReactionMutationRejected;

/**
 * Validates and trims a single thread reaction emoji. Rejects empty strings,
 * whitespace, ASCII/C1 control characters, strings exceeding
 * `NAVIGATION_REACTION_MAX_LENGTH` UTF-16 code units, plain text/shortcodes,
 * and multi-grapheme strings.
 */
export function normalizeThreadReactionEmoji(value: unknown): string | undefined {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > NAVIGATION_REACTION_MAX_LENGTH * 2
    || hasControlCharacter(value)
  ) {
    return undefined;
  }
  const trimmed = value.trim();
  if (
    !trimmed
    || trimmed.length > NAVIGATION_REACTION_MAX_LENGTH
    || WHITESPACE_PATTERN.test(trimmed)
    || navigationReactionKey(trimmed).length === 0
    || !THREAD_REACTION_EMOJI_PATTERN.test(trimmed)
  ) {
    return undefined;
  }
  if (GRAPHEME_SEGMENTER) {
    let graphemeCount = 0;
    for (const _segment of GRAPHEME_SEGMENTER.segment(trimmed)) {
      graphemeCount += 1;
      if (graphemeCount > 1) return undefined;
    }
    if (graphemeCount !== 1) return undefined;
  }
  return trimmed;
}

/**
 * Applies an add/remove/set/clear reaction mutation to a thread's current
 * reaction list, treating variation-selector variants (U+FE0F) as one emoji
 * per `navigationReactionKey` and preserving insertion order.
 */
export function applyThreadReactionMutation(
  current: readonly string[] | undefined,
  mutation: ThreadReactionMutation,
  options: { maxReactions?: number } = {},
): ThreadReactionMutationResult {
  const previousReactions = [...(current ?? [])];
  const maxReactions = options.maxReactions;

  switch (mutation.action) {
    case "add": {
      const seenKeys = new Set(previousReactions.map(navigationReactionKey));
      const added: string[] = [];
      for (const emoji of mutation.emojis) {
        const key = navigationReactionKey(emoji);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        added.push(emoji);
      }
      if (added.length === 0) {
        return {
          ok: true,
          previousReactions,
          reactions: [...previousReactions],
          changed: false,
          added: [],
          removed: [],
        };
      }
      const reactions = [...previousReactions, ...added];
      if (maxReactions !== undefined && reactions.length > maxReactions) {
        return {
          ok: false,
          code: "max_reactions_exceeded",
          message: `A thread can hold at most ${maxReactions} reactions (requested total: ${reactions.length}). Remove existing reactions or use action "set" to replace them.`,
          maxReactions,
        };
      }
      return {
        ok: true,
        previousReactions,
        reactions,
        changed: true,
        added,
        removed: [],
      };
    }

    case "remove": {
      const removeKeys = new Set(
        mutation.emojis.map(navigationReactionKey).filter((key) => key.length > 0),
      );
      const reactions: string[] = [];
      const removed: string[] = [];
      for (const emoji of previousReactions) {
        if (removeKeys.has(navigationReactionKey(emoji))) {
          removed.push(emoji);
        } else {
          reactions.push(emoji);
        }
      }
      return {
        ok: true,
        previousReactions,
        reactions,
        changed: removed.length > 0,
        added: [],
        removed,
      };
    }

    case "set": {
      const seenKeys = new Set<string>();
      const deduped: string[] = [];
      for (const emoji of mutation.emojis) {
        const key = navigationReactionKey(emoji);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        deduped.push(emoji);
      }
      if (maxReactions !== undefined && deduped.length > maxReactions) {
        return {
          ok: false,
          code: "max_reactions_exceeded",
          message: `A thread can hold at most ${maxReactions} reactions (received ${deduped.length}).`,
          maxReactions,
        };
      }
      const sameSequence =
        previousReactions.length === deduped.length
        && previousReactions.every(
          (emoji, index) =>
            navigationReactionKey(emoji) === navigationReactionKey(deduped[index]!),
        );
      if (sameSequence) {
        return {
          ok: true,
          previousReactions,
          reactions: [...previousReactions],
          changed: false,
          added: [],
          removed: [],
        };
      }
      const prevKeys = new Set(previousReactions.map(navigationReactionKey));
      const nextKeys = new Set(deduped.map(navigationReactionKey));
      const added = deduped.filter((emoji) => !prevKeys.has(navigationReactionKey(emoji)));
      const removed = previousReactions.filter((emoji) => !nextKeys.has(navigationReactionKey(emoji)));
      return {
        ok: true,
        previousReactions,
        reactions: deduped,
        changed: true,
        added,
        removed,
      };
    }

    case "clear": {
      return {
        ok: true,
        previousReactions,
        reactions: [],
        changed: previousReactions.length > 0,
        added: [],
        removed: [...previousReactions],
      };
    }
  }
}

/**
 * Computes a minimal sequence of single-emoji `setThreadReaction` calls that
 * transitions a remote owner from `current` to `target` in exact order.
 *
 * Keeps the longest prefix of `target` already appearing as a subsequence of
 * `current`, removes every other item using its exact stored string (so older
 * peers comparing by `===` still remove variation-selector variants), and then
 * appends the remaining suffix of `target`.
 */
export function diffThreadReactionsForRemoteSync(
  current: readonly string[],
  target: readonly string[],
): Array<{ emoji: string; present: boolean }> {
  const currentKeyCounts = new Map<string, number>();
  for (const emoji of current) {
    const key = navigationReactionKey(emoji);
    currentKeyCounts.set(key, (currentKeyCounts.get(key) ?? 0) + 1);
  }
  const keptCurrentIndices = new Set<number>();
  let targetIndex = 0;
  for (let currentIndex = 0; currentIndex < current.length && targetIndex < target.length; currentIndex += 1) {
    const currentKey = navigationReactionKey(current[currentIndex]!);
    if (currentKey === navigationReactionKey(target[targetIndex]!)) {
      // A key appearing more than once in `current` (e.g. legacy ["❤️", "❤"] or
      // ["👍🏽", "👍🏽"]) cannot be safely kept: removing its twin removes every
      // matching variant on upgraded peers. Stop extending the kept prefix so
      // all copies are removed and the target entry is appended cleanly in order.
      if ((currentKeyCounts.get(currentKey) ?? 0) > 1) {
        break;
      }
      keptCurrentIndices.add(currentIndex);
      targetIndex += 1;
    }
  }
  const steps: Array<{ emoji: string; present: boolean }> = [];
  const removedExact = new Set<string>();
  for (let currentIndex = 0; currentIndex < current.length; currentIndex += 1) {
    if (!keptCurrentIndices.has(currentIndex)) {
      const emoji = current[currentIndex]!;
      if (!removedExact.has(emoji)) {
        removedExact.add(emoji);
        steps.push({ emoji, present: false });
      }
    }
  }
  for (let index = targetIndex; index < target.length; index += 1) {
    steps.push({ emoji: target[index]!, present: true });
  }
  return steps;
}
