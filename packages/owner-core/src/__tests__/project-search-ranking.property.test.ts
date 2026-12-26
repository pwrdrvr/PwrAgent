import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  chunkSource,
  declarationPattern,
  excerptFor,
  fuseProjectSearch,
  parseProjectSearchQuery,
  selectPassages,
  splitSourceLines,
  type ProjectSearchCandidate,
} from "../project-search-ranking";

const line = fc.oneof(
  fc.constantFrom("", "  ", "# Heading", "## Next ##", "```", "// note", "  /** doc */", "@decorator",
    "export class Queue {", "  async drain() {", "function run() {", "\tconst local = 1;", "def load():", "}"),
  fc.string({ maxLength: 30 }).map((text) => text.replace(/[\r\n]/gu, " ")),
  fc.integer({ min: 1_000, max: 5_000 }).map((length) => "x".repeat(length)),
);
const source = fc.tuple(fc.constantFrom("a.ts", "guide.md", "lib/a.py", "Makefile"), fc.array(line, { maxLength: 160, size: "max" }));

describe("project search ranking", () => {
  it("covers every line of a file exactly once, in order", () => {
    fc.assert(fc.property(source, ([path, lines]) => {
      const covered = chunkSource(path, lines).flatMap(({ startLine, endLine }) => {
        expect(endLine).toBeGreaterThanOrEqual(startLine);
        return Array.from({ length: endLine - startLine + 1 }, (_, index) => startLine + index);
      });
      expect(covered).toEqual(lines.map((_, index) => index + 1));
    }), { numRuns: 100 });
  });

  it("quotes the source without changes from inside the cited range", () => {
    fc.assert(fc.property(source, fc.array(fc.constantFrom("queue", "run", "x"), { maxLength: 3 }), ([path, lines], terms) => {
      for (const span of chunkSource(path, lines)) {
        const excerpt = excerptFor(lines, span, terms);
        expect(excerpt.startLine).toBeGreaterThanOrEqual(span.startLine);
        expect(excerpt.endLine).toBeLessThanOrEqual(span.endLine);
        const quoted = lines.slice(excerpt.startLine - 1, excerpt.endLine).join("\n");
        expect(quoted.startsWith(excerpt.text)).toBe(true);
        expect(excerpt.truncated).toBe(excerpt.text !== lines.slice(span.startLine - 1, span.endLine).join("\n"));
      }
    }), { numRuns: 100 });
  });

  const candidate = fc.record({ file: fc.integer({ min: 0, max: 4 }), slot: fc.integer({ min: 0, max: 5 }), text: fc.integer({ min: 0, max: 9 }) })
    .map(({ file, slot, text }): ProjectSearchCandidate => ({
      path: `f${file}.ts`, startLine: slot * 10 + 1, endLine: slot * 10 + 10, revision: "r", textHash: `t${text}`,
      excerpt: { startLine: slot * 10 + 1, endLine: slot * 10 + 1, text: "", truncated: true },
    }));
  const key = ({ path, startLine }: { path: string; startLine: number }) => `${path}:${startLine}`;
  const ranking = fc.uniqueArray(candidate, { selector: key, maxLength: 20 });

  it("keeps exact symbols first and loses no location, whatever the vectors say", () => {
    fc.assert(fc.property(ranking, ranking, ranking, (exact, lexical, vector) => {
      const { matches, truncated } = fuseProjectSearch({
        exact,
        lexical: lexical.map((hit, index) => ({ candidate: hit, score: 20 - index, terms: ["a"] })),
        vector: vector.map((hit, index) => ({ candidate: hit, similarity: 1 - index / 20 })),
        limit: 100,
      });
      expect(truncated).toBe(false);
      expect(matches.slice(0, exact.length).map(key)).toEqual(exact.map(key));
      const cited = matches.map(key);
      expect(new Set(cited).size).toBe(cited.length);
      const locations = new Set([...cited, ...matches.flatMap((match) => match.alsoIn?.map(key) ?? [])]);
      // `alsoIn` lists five copies at most.
      if (matches.every((match) => (match.alsoIn?.length ?? 0) < 5)) {
        expect([...lexical, ...vector].every((hit) => locations.has(key(hit)))).toBe(true);
      }
    }), { numRuns: 100 });
  });

  it("returns the text order when there are no vectors, with at most three early results per file", () => {
    fc.assert(fc.property(ranking, (hits) => {
      const distinct = hits.map((hit, index) => ({ ...hit, textHash: String(index) }));
      const { matches } = fuseProjectSearch({
        exact: [], vector: [], limit: 100,
        lexical: distinct.map((hit, index) => ({ candidate: hit, score: 20 - index, terms: [] })),
      });
      const seen = new Map<string, number>();
      const early = distinct.filter(({ path }) => {
        seen.set(path, (seen.get(path) ?? 0) + 1);
        return seen.get(path)! <= 3;
      });
      expect(matches.map(key)).toEqual([...early, ...distinct.filter((hit) => !early.includes(hit))].map(key));
    }), { numRuns: 100 });
  });

  it("spends the passage budget in full and keeps the best text matches in it", () => {
    fc.assert(fc.property(fc.array(fc.boolean(), { maxLength: 60, size: "max" }), fc.integer({ min: 1, max: 40 }), (matched, budget) => {
      let rank = 0;
      const chunks = matched.map((hit, index) => ({ file: index % 7, order: Math.floor(index / 7), ...(hit ? { lexicalRank: ++rank } : {}) }));
      const chosen = selectPassages(chunks, budget);
      expect(chosen).toHaveLength(Math.min(budget, chunks.length));
      expect(new Set(chosen).size).toBe(chosen.length);
      for (const chunk of chunks) {
        if (chunk.lexicalRank && chunk.lexicalRank <= Math.ceil(budget / 2)) expect(chosen).toContain(chunk);
      }
    }), { numRuns: 100 });
  });

  it.each([
    ["Queue.drain", ["Queue.drain"], ["queue", "drain"]],
    ["where is `drainQueue()` called?", ["drainQueue"], ["drainqueue", "call"]],
    ["drain", ["drain"], ["drain"]],
    ["why did the queue stop", [], ["queue", "stop"]],
    ["app.css tokens", [], ["app", "css", "token"]],
    ["the", ["the"], ["the"]],
    ["  \u0000?? ", [], []],
  ])("reads %j as symbols and terms", (query, symbols, terms) => {
    const parsed = parseProjectSearchQuery(query);
    expect(parsed.symbols).toEqual(symbols);
    expect(new Set(parsed.terms)).toEqual(new Set(terms));
  });

  it.each([
    ["function run() {", true], ["export const run = () => {", true], ["func (q *Queue) run() {", true],
    ["  async run(", true], ["struct run {", true], ["const runner = 1", false], ["// see run", false], ["a.run()", false],
  ])("treats %j as a possible declaration of run: %s", (text, expected) => {
    expect(declarationPattern("Queue.run").test("\n" + text)).toBe(expected);
  });

  it("numbers lines as editors do", () => {
    expect(splitSourceLines("a\r\nb\rc\n")).toEqual(["a", "b", "c"]);
    expect(splitSourceLines("")).toEqual([""]);
  });
});
