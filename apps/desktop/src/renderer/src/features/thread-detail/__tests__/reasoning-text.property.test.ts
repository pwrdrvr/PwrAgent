import fc from "fast-check";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  createReasoningFenceScan,
  cutReasoningTail,
  joinReasoningParts,
  normalizeReasoningPart,
  selectReasoningLiveTail,
} from "../reasoning-text";

// Streamed thought parts: words, markdown emphasis, and the separators
// backends leave attached (ACP keeps trailing "\n\n", Codex can lead with one).
const partArb = fc.string({
  maxLength: 40,
  unit: fc.constantFrom("a", "b", "**", "```", " ", "\t", "\n", "\n\n", "\r\n", " "),
});
const partsArb = fc.array(partArb, { maxLength: 6 });

// Whole markdown lines for the rendering oracle: prose, inline code, fences
// that open and close, and the list and quote blocks around them. Fences
// inside a list item or quote are out of scope: the cut tracks top-level
// fences only, and a container that ends one without a closing fence needs
// the container's own indentation.
const markdownLineArb = fc.constantFrom(
  "Plain prose line.",
  "Use `x` here.",
  "",
  "```",
  "```ts",
  "``` ",
  "~~~",
  "````",
  "```a`b",
  "- list item",
  "  continued",
  "> quoted",
  "1. numbered",
  "   more",
);
const markdownPartsArb = fc.array(
  fc.array(markdownLineArb, { minLength: 1, maxLength: 8 }).map((lines) => lines.join("\n")),
  { minLength: 1, maxLength: 6, size: "max" },
);

type MarkdownNode = {
  type: string;
  position?: { start: { line: number }; end: { line: number } };
  children?: MarkdownNode[];
};

/** For each line of `markdown`, whether it renders inside a code block. */
function codeLines(markdown: string): boolean[] {
  const code = markdown.split("\n").map(() => false);
  const visit = (node: MarkdownNode) => {
    if (node.type === "code" && node.position) {
      for (let line = node.position.start.line; line <= node.position.end.line; line += 1) {
        code[line - 1] = true;
      }
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  visit(fromMarkdown(markdown) as MarkdownNode);
  return code;
}

/**
 * Every line the tail shows renders as code exactly when it does in the
 * whole thought. A tail that re-opens a fence leads with the opener line,
 * which the thought shows further up; a mid-line prose tail may escape a
 * leading fence run.
 */
function expectTailKeepsCodeAndProse(full: string, tail: string) {
  const reopened = !full.endsWith(tail) && /^ {0,3}(`{3,}|~{3,})/u.test(tail);
  const shown = reopened ? tail.slice(tail.indexOf("\n") + 1) : tail;
  const fullCode = codeLines(full);
  const tailCode = codeLines(tail).slice(reopened ? 1 : 0);
  expect({ tail, code: tailCode })
    .toEqual({ tail, code: fullCode.slice(fullCode.length - tailCode.length) });
  expect(full.endsWith(shown) || (shown.startsWith("\\") && full.endsWith(shown.slice(1))))
    .toBe(true);
}

function reasoningEntry(summary: string[], content: string[]): AppServerThreadReasoningEntry {
  return {
    type: "reasoning",
    id: "reason-property",
    status: "in_progress",
    summary,
    content,
  };
}

function nonWhitespace(text: string): string {
  return text.replace(/\s+/gu, "");
}

function hasBlankEdge(text: string): boolean {
  return /\s$/u.test(text) || /^[^\S\n]*\n/u.test(text);
}

describe("reasoning text helpers", () => {
  it("renders an ACP thought whose chunk ends in a blank line without a trailing blank line", () => {
    // The screenshot's counterexample: an Antigravity thought part arrives as
    // "…catamaran hulls.\n\n" and pre-wrap painted the blank line.
    expect(joinReasoningParts(["Preparing a comparison.\n\n", "\n\nChecking catamaran hulls.\n\n"]))
      .toBe("Preparing a comparison.\n\nChecking catamaran hulls.");
    expect(joinReasoningParts([" \n", "\n\n"])).toBe("");
    expect(normalizeReasoningPart("\n\n    indented code\n")).toBe("    indented code");
  });

  it("joins parts with no blank edges, dropping only whitespace and keeping order", () => {
    fc.assert(
      fc.property(partsArb, (parts) => {
        const joined = joinReasoningParts(parts);
        expect(hasBlankEdge(joined)).toBe(false);
        expect(nonWhitespace(joined)).toBe(nonWhitespace(parts.join("")));
      }),
    );
  });

  it("selects the same live tail as cutting the whole joined thought", () => {
    fc.assert(
      fc.property(partsArb, partsArb, fc.integer({ min: 1, max: 60 }), (summary, content, maxChars) => {
        const entry = reasoningEntry(summary, content);
        const source = summary.some((part) => /\S/u.test(part)) ? summary : content;
        const full = joinReasoningParts(source);
        const tail = selectReasoningLiveTail(entry, maxChars);
        expect(tail).toBe(cutReasoningTail(full, maxChars));
        expect(hasBlankEdge(tail)).toBe(false);
        if (nonWhitespace(full.slice(-maxChars)) !== "") {
          expect(tail).not.toBe("");
        }
        // Past the budget only by a re-opened fence's opener line, or the
        // escape in front of a fence run; the rest is a suffix of the thought.
        const suffixOf = (text: string) => {
          if (full.endsWith(text) && text.length <= maxChars) {
            return text;
          }
          return text.startsWith("\\") && full.endsWith(text.slice(1)) ? text.slice(1) : undefined;
        };
        const opener = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/u.exec(tail)?.[0];
        const suffix = suffixOf(tail) ?? (opener ? suffixOf(tail.slice(opener.length)) : undefined);
        expect(suffix).toBeDefined();
        expect(suffix?.length ?? Infinity).toBeLessThanOrEqual(maxChars);
      }),
    );
  });

  it("renders every line of the live tail as code or prose, as the whole thought does", () => {
    fc.assert(
      fc.property(markdownPartsArb, fc.integer({ min: 1, max: 120 }), (parts, maxChars) => {
        const full = joinReasoningParts(parts);
        const tail = selectReasoningLiveTail(reasoningEntry([], parts), maxChars);
        expect(tail).toBe(cutReasoningTail(full, maxChars));
        if (tail) {
          expectTailKeepsCodeAndProse(full, tail);
        }
      }),
    );
  });

  // Counterexamples from that property, each a way a cut flipped code and
  // prose before the cut tracked fences.
  it.each([
    {
      // A paragraph break inside a fence: the rest of the code showed as
      // prose and the closing fence opened a code block around "Done."
      name: "a cut at a blank line inside a fence",
      parts: ["```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nDone."],
      maxChars: 28,
      tail: "```ts\nconst b = 2;\n```\n\nDone.",
    },
    {
      name: "a mid-line cut inside a fence",
      parts: ["```ts\nPlain prose line."],
      maxChars: 1,
      tail: "```ts\n.",
    },
    {
      name: "a mid-line cut inside a fence opener",
      parts: ["```typescript"],
      maxChars: 3,
      tail: "```\nipt",
    },
    {
      // Inline backticks mid-line would have opened a fence of their own.
      name: "a mid-line cut at inline backticks",
      parts: ["Then run x```y on it"],
      maxChars: 10,
      tail: "\\```y on it",
    },
    {
      name: "a fence opened in an earlier part",
      parts: ["~~~", "inside one", "inside two"],
      maxChars: 10,
      tail: "~~~\ninside two",
    },
  ])("keeps code and prose apart after $name", ({ parts, maxChars, tail }) => {
    const full = joinReasoningParts(parts);
    expect(selectReasoningLiveTail(reasoningEntry([], parts), maxChars)).toBe(tail);
    expectTailKeepsCodeAndProse(full, tail);
  });

  it("selects the same tail resuming one fence scan across streamed deltas as reading anew", () => {
    // Deltas carry a part index, so one can grow an earlier part after a
    // later one started; a part whose first chunk is blank is dropped until
    // it gains text, shifting the parts after it. Summary text can start
    // mid-stream and take over from the content, which the scan must notice.
    const streamArb = fc.record({
      content: markdownPartsArb,
      summary: fc.option(markdownPartsArb, { nil: undefined }),
      summaryFrom: fc.nat({ max: 400 }),
      chunk: fc.integer({ min: 1, max: 30 }),
      picks: fc.array(fc.nat({ max: 7 }), { maxLength: 200 }),
      maxChars: fc.integer({ min: 1, max: 120 }),
    });
    const prefixes = (parts: string[], chunk: number, picks: number[]): string[][] => {
      const grown = parts.map(() => 0);
      const steps: string[][] = [];
      let started = 0;
      for (let step = 0; grown.some((length, index) => length < parts[index].length); step += 1) {
        // Past the picks, finish the parts in order.
        const open = grown.flatMap((length, index) =>
          index < started && length < parts[index].length ? [index] : []);
        const choices = started < parts.length ? [...open, started] : open;
        const index = step < picks.length ? choices[picks[step] % choices.length] : choices[0];
        started = Math.max(started, index + 1);
        grown[index] = Math.min(grown[index] + chunk, parts[index].length);
        steps.push(parts.slice(0, started).map((part, at) => part.slice(0, grown[at])));
      }
      return steps;
    };
    fc.assert(
      fc.property(streamArb, ({ content, summary, summaryFrom, chunk, picks, maxChars }) => {
        const contentSteps = prefixes(content, chunk, picks);
        const summarySteps = summary ? prefixes(summary, chunk, picks) : [];
        const scan = createReasoningFenceScan();
        contentSteps.forEach((contentStep, step) => {
          const summaryStep = step >= summaryFrom ? summarySteps[step - summaryFrom] ?? [] : [];
          const entry = reasoningEntry(summaryStep, contentStep);
          expect({ step, tail: selectReasoningLiveTail(entry, maxChars, scan) })
            .toEqual({ step, tail: selectReasoningLiveTail(entry, maxChars) });
        });
      }),
    );
  });

  // Streams the generated search rarely reaches: each looks to a scan resumed
  // without its checks like the thought it read, but is not.
  it.each([
    {
      // The blank first part was dropped, so "abc\nd" was part 0; once the
      // first part gains a fence, part 0 is "~~~" and the fence is open.
      name: "a blank part that gains text shifts the parts after it",
      steps: [
        { summary: [], content: ["\n"] },
        { summary: [], content: ["\n", "abc\nd"] },
        { summary: [], content: ["\n~~~", "abc\nde"] },
      ],
      tail: "~~~\nde",
    },
    {
      // Same part lengths and the same text before the cut as the content.
      name: "summary text takes over from the content",
      steps: [
        { summary: [], content: ["```", "abc\nd"] },
        { summary: ["aaa", "abc\nde"], content: ["```", "abc\nd"] },
      ],
      tail: "de",
    },
  ])("resumes a fence scan only when $name", ({ steps, tail }) => {
    const scan = createReasoningFenceScan();
    const tails = steps.map(({ summary, content }) =>
      selectReasoningLiveTail(reasoningEntry(summary, content), 2, scan));
    expect(tails).toEqual(steps.map(({ summary, content }) =>
      selectReasoningLiveTail(reasoningEntry(summary, content), 2)));
    expect(tails.at(-1)).toBe(tail);
  });

  it("reads each line of a streamed thought once for its fence state", () => {
    // Scanning everything before the cut on every delta read the thought
    // once per delta: quadratic over a stream of fixed-size deltas.
    const lines = Array.from({ length: 600 }, (_, index) =>
      index % 40 === 0 ? "```ts" : index % 40 === 20 ? "```" : `line ${index} of the thought`);
    const text = lines.join("\n");
    const scan = createReasoningFenceScan();
    let deltas = 0;
    for (let end = 40; end < text.length + 40; end += 40) {
      selectReasoningLiveTail(reasoningEntry([], [text.slice(0, end)]), 400, scan);
      deltas += 1;
    }
    expect(deltas).toBeGreaterThan(300);
    expect(scan.linesRead).toBeLessThanOrEqual(lines.length);
  });

  it("starts a cut tail at the first paragraph break inside the budget", () => {
    const entry = reasoningEntry([], ["First paragraph.\n\nSecond paragraph.\n\nThird."]);
    expect(selectReasoningLiveTail(entry, 30)).toBe("Second paragraph.\n\nThird.");
    expect(selectReasoningLiveTail(entry, 10)).toBe("Third.");
    expect(selectReasoningLiveTail(entry, 400)).toBe("First paragraph.\n\nSecond paragraph.\n\nThird.");
  });
});
