import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { navigationReactionKey } from "../navigation-reaction-filter";
import {
  applyThreadReactionMutation,
  diffThreadReactionsForRemoteSync,
  MAX_THREAD_REACTIONS,
  normalizeThreadReactionEmoji,
} from "../thread-reactions";

// Small alphabet with variation-selector variants ("❤" vs "❤️") and skin tone
// so collisions happen frequently under fast-check shrinking.
const EMOJI = ["👀", "🚀", "🔥", "✅", "❤", "❤️", "👍🏽", "1️⃣", "🅐"] as const;
const emojiArb = fc.constantFrom(...EMOJI);
const uniqueKeyListArb = fc
  .array(emojiArb, { maxLength: 6 })
  .map((items) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      const key = navigationReactionKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  });

function simulateLegacyPeer(
  initial: readonly string[],
  steps: ReadonlyArray<{ emoji: string; present: boolean }>,
): string[] {
  let state = [...initial];
  for (const step of steps) {
    const filtered = state.filter((existing) => existing !== step.emoji);
    state = step.present ? [...filtered, step.emoji] : filtered;
  }
  return state;
}

function simulateUpgradedPeer(
  initial: readonly string[],
  steps: ReadonlyArray<{ emoji: string; present: boolean }>,
): string[] {
  let state = [...initial];
  for (const step of steps) {
    const applied = applyThreadReactionMutation(
      state,
      step.present
        ? { action: "add", emojis: [step.emoji] }
        : { action: "remove", emojis: [step.emoji] },
    );
    if (!applied.ok) throw new Error(applied.message);
    state = applied.reactions;
  }
  return state;
}

describe("thread reactions domain rules", () => {
  it("validates single Unicode emoji and rejects text, shortcodes, multi-grapheme, and control strings", () => {
    for (const valid of ["👀", "🚀", "❤", "❤️", "👍🏽", "👨‍👩‍👧‍👦", "🇺🇸", "1️⃣", "🅐", " 👀 "]) {
      expect(normalizeThreadReactionEmoji(valid), valid).toBe(valid.trim());
    }
    for (const invalid of [
      "",
      "   ",
      "bug",
      ":eyes:",
      "👀🚀",
      "👀 🚀",
      "👀\n",
      "1",
      "#",
      "\uFE0F",
      "👀".repeat(20),
      `${" ".repeat(100_000)}👀`,
      123,
      null,
      undefined,
    ]) {
      expect(normalizeThreadReactionEmoji(invalid), String(invalid)).toBeUndefined();
    }
  });

  it("satisfies idempotency, variation-selector equivalence, and order preservation for add/remove/set/clear", () => {
    fc.assert(
      fc.property(
        uniqueKeyListArb,
        fc.array(emojiArb, { maxLength: 6 }),
        (initial, input) => {
          // 1. add is idempotent and preserves existing order
          const added = applyThreadReactionMutation(initial, { action: "add", emojis: input });
          expect(added.ok).toBe(true);
          if (!added.ok) return;
          expect(added.reactions.slice(0, initial.length)).toEqual(initial);
          const addedAgain = applyThreadReactionMutation(added.reactions, { action: "add", emojis: input });
          expect(addedAgain).toMatchObject({ ok: true, changed: false, reactions: added.reactions });

          // 2. remove drops all variation-selector equivalents and is idempotent
          const removed = applyThreadReactionMutation(initial, { action: "remove", emojis: input });
          expect(removed.ok).toBe(true);
          if (!removed.ok) return;
          const removeKeys = new Set(input.map(navigationReactionKey));
          expect(removed.reactions.every((e) => !removeKeys.has(navigationReactionKey(e)))).toBe(true);
          const removedAgain = applyThreadReactionMutation(removed.reactions, { action: "remove", emojis: input });
          expect(removedAgain).toMatchObject({ ok: true, changed: false, reactions: removed.reactions });

          // 3. set deduplicates by variation-selector key and is idempotent
          const replaced = applyThreadReactionMutation(initial, { action: "set", emojis: input });
          expect(replaced.ok).toBe(true);
          if (!replaced.ok) return;
          const keys = replaced.reactions.map(navigationReactionKey);
          expect(new Set(keys).size).toBe(keys.length);
          const replacedAgain = applyThreadReactionMutation(replaced.reactions, { action: "set", emojis: input });
          expect(replacedAgain).toMatchObject({ ok: true, changed: false, reactions: replaced.reactions });

          // 4. clear empties and is idempotent
          const cleared = applyThreadReactionMutation(initial, { action: "clear" });
          expect(cleared).toMatchObject({
            ok: true,
            reactions: [],
            changed: initial.length > 0,
            removed: initial,
          });
          const clearedAgain = applyThreadReactionMutation([], { action: "clear" });
          expect(clearedAgain).toMatchObject({ ok: true, reactions: [], changed: false });
        },
      ),
      { numRuns: 50 },
    );
  });

  it("enforces MAX_THREAD_REACTIONS on add/set while allowing idempotent repeats and removals", () => {
    const full = Array.from({ length: MAX_THREAD_REACTIONS }, (_, i) => String.fromCodePoint(0x1f150 + i));
    const over = applyThreadReactionMutation(full, { action: "add", emojis: ["👀"] }, { maxReactions: MAX_THREAD_REACTIONS });
    expect(over).toMatchObject({ ok: false, code: "max_reactions_exceeded", maxReactions: MAX_THREAD_REACTIONS });

    // Repeating an already-present emoji on a full thread is a no-op, not an error.
    const repeat = applyThreadReactionMutation(full, { action: "add", emojis: [full[0]!] }, { maxReactions: MAX_THREAD_REACTIONS });
    expect(repeat).toMatchObject({ ok: true, changed: false, reactions: full });

    // Removing from an over-full legacy list still succeeds.
    const legacyOverFull = [...full, "👀"];
    const shrink = applyThreadReactionMutation(legacyOverFull, { action: "remove", emojis: ["👀"] }, { maxReactions: MAX_THREAD_REACTIONS });
    expect(shrink).toMatchObject({ ok: true, changed: true, reactions: full });

    const setOver = applyThreadReactionMutation([], { action: "set", emojis: legacyOverFull }, { maxReactions: MAX_THREAD_REACTIONS });
    expect(setOver).toMatchObject({ ok: false, code: "max_reactions_exceeded" });
  });

  it("diffThreadReactionsForRemoteSync reaches the exact target key sequence on both legacy and upgraded peers", () => {
    // Allow legacy duplicate keys (e.g. ["❤️", "❤"] or ["👀", "👀"]) in `current`
    // because older PwrAgent peers compared by exact `===` instead of variation-selector keys.
    const currentWithPossibleLegacyDuplicatesArb = fc.array(emojiArb, { maxLength: 8 });
    fc.assert(
      fc.property(currentWithPossibleLegacyDuplicatesArb, uniqueKeyListArb, (current, target) => {
        const steps = diffThreadReactionsForRemoteSync(current, target);
        const legacyResult = simulateLegacyPeer(current, steps);
        const upgradedResult = simulateUpgradedPeer(current, steps);

        expect(legacyResult.map(navigationReactionKey)).toEqual(target.map(navigationReactionKey));
        expect(upgradedResult.map(navigationReactionKey)).toEqual(target.map(navigationReactionKey));

        // Zero steps when current and target already match by key sequence with unique keys.
        const currentKeys = current.map(navigationReactionKey);
        const currentUnique = new Set(currentKeys).size === currentKeys.length;
        const alreadyEqual =
          currentUnique
          && current.length === target.length
          && current.every((e, i) => navigationReactionKey(e) === navigationReactionKey(target[i]!));
        if (alreadyEqual) {
          expect(steps).toEqual([]);
        }
      }),
      { numRuns: 60 },
    );
  });

  // Pinned counterexample from MBT: on an upgraded peer removing by variation-selector key,
  // keeping "❤️" while emitting remove("❤") deleted both variants and left [].
  it("preserves kept emoji on upgraded peers when current holds legacy variation-selector duplicates", () => {
    for (const [current, target] of [
      [["❤️", "❤"], ["❤️"]],
      [["❤️", "🚀", "❤"], ["❤️", "🚀"]],
      [["🚀", "❤️", "❤"], ["🚀", "❤️"]],
      [["👀", "👀"], ["👀"]],
    ] as const) {
      const steps = diffThreadReactionsForRemoteSync(current, target);
      expect(simulateLegacyPeer(current, steps).map(navigationReactionKey)).toEqual(
        target.map(navigationReactionKey),
      );
      expect(simulateUpgradedPeer(current, steps).map(navigationReactionKey)).toEqual(
        target.map(navigationReactionKey),
      );
    }
  });
});
