import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadJumpCandidate } from "@pwragent/shared/thread-jump-match";
import {
  filterHashReferenceCandidates,
  formatHashReferenceThreadLabel,
  formatHashReferenceThreadTooltip,
  HASH_ANCHOR_COLD_QUERY_LENGTH,
  isHashReferenceQueryCold,
  retireHashReferenceQuery,
} from "../hash-references";
import {
  displayTextAround,
  expectEndCut,
  hasLoneSurrogate,
  whitespaceText,
} from "../../../../../../../packages/shared/src/__tests__/display-text-arbitraries";

const THREAD_LABEL_LENGTH_LIMIT = 72;
const THREAD_TOOLTIP_LENGTH_LIMIT = 300;

/**
 * `formatHashReferenceThreadLabel`'s comment: collapse the title to one line
 * and cut it at a word boundary. The kept text is the collapsed title's
 * prefix, at most the limit, followed by `…` only when text was removed.
 */
const collapse = (title: string) => title.replace(/\s+/g, " ").trim();

describe("hash reference label properties", () => {
  it("falls back to the thread id for a blank title", () => {
    fc.assert(fc.property(whitespaceText, (title) => {
      expect(formatHashReferenceThreadLabel({ id: "thread-1", title })).toBe("thread-1");
    }));
  });

  it("keeps a whole-character prefix of the collapsed title", () => {
    fc.assert(fc.property(displayTextAround(THREAD_LABEL_LENGTH_LIMIT), (title) => {
      const source = collapse(title);
      fc.pre(source.length > 0);
      expectEndCut(source, formatHashReferenceThreadLabel({ id: "thread-1", title }), {
        ellipsis: "…",
        maxLength: THREAD_LABEL_LENGTH_LIMIT,
        ellipsisOutsideBudget: true,
      });
    }));
  });

  it("keeps a whole-character prefix in the tooltip", () => {
    fc.assert(fc.property(displayTextAround(THREAD_TOOLTIP_LENGTH_LIMIT, 240), (title) => {
      const source = collapse(title);
      fc.pre(source.length > 0);
      expectEndCut(source, formatHashReferenceThreadTooltip({ id: "thread-1", title }), {
        ellipsis: "…",
        maxLength: THREAD_TOOLTIP_LENGTH_LIMIT,
        ellipsisOutsideBudget: true,
      });
    }));
  });

  it("does not tear an emoji at the hard cut", () => {
    const label = formatHashReferenceThreadLabel({ id: "thread-1", title: `ab ${"x".repeat(68)}😀z` });
    expect(hasLoneSurrogate(label)).toBe(false);
    expect(label).toBe(`ab ${"x".repeat(68)}…`);
  });

  it("keeps the last NFD accent in a label (shrunk counterexample)", () => {
    const title = `${"a".repeat(67)}de\u0301ja\u0300`;
    expect(formatHashReferenceThreadLabel({ id: "thread-1", title })).toBe(`${"a".repeat(67)}de\u0301j…`);
  });

  it("does not keep half of a flag in a tooltip (shrunk counterexample)", () => {
    const title = `${"a".repeat(297)}🇺🇸`;
    expect(formatHashReferenceThreadTooltip({ id: "thread-1", title })).toBe(`${"a".repeat(297)}…`);
  });
});

/**
 * `HASH_ANCHOR_COLD_QUERY_LENGTH`'s promise: a `#` goes cold only because
 * nothing could match it, so retiring one must never hide a query that has
 * results. Replays the operator's keystrokes the way the composer sees
 * them, retiring a live query of the threshold length that matches nothing.
 */
describe("hash reference cold anchor properties", () => {
  const threads = [
    "Factory pilot live walkthrough, light-mode screenshots & Gas Town",
    "Fix factory placement leases",
    "Validate ACP sdk",
  ].map((title, index): ThreadJumpCandidate => ({
    id: `thread-${index}`,
    source: "codex",
    title,
    titleSource: "explicit",
    linkedDirectories: [],
  }));
  const hasResults = (query: string) =>
    filterHashReferenceCandidates(threads, query).threads.length > 0;
  const edit = fc.oneof(
    fc.constantFrom(..."factory pilxzv ").map((character) => ({ character })),
    fc.constant({ character: undefined }),
  );

  it("never hides a query that has results", () => {
    fc.assert(fc.property(
      fc.constantFrom("", "factory ", "fix fact", "validate"),
      fc.array(edit, { minLength: 4, maxLength: 24, size: "max" }),
      (start, edits) => {
        let query: string = start;
        let cold: ReadonlySet<string> = new Set();
        for (const { character } of edits) {
          query = character === undefined ? query.slice(0, -1) : query + character;
          if (isHashReferenceQueryCold(cold, query)) {
            expect(hasResults(query), `cold ${JSON.stringify(query)}`).toBe(false);
          } else if (query.length >= HASH_ANCHOR_COLD_QUERY_LENGTH && !hasResults(query)) {
            cold = retireHashReferenceQuery(cold, query);
          }
        }
      },
    ));
  });

  it("re-arms `#fix fact` after `#fix factf` (shrunk counterexample)", () => {
    // An 8-character key retired `fix fact` along with `fix factf`.
    expect(hasResults("fix fact")).toBe(true);
    expect(hasResults("fix factf")).toBe(false);
    const cold = retireHashReferenceQuery(new Set(), "fix factf");
    expect(isHashReferenceQueryCold(cold, "fix fact")).toBe(false);
  });
});
