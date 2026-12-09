import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  SETTINGS_SEARCH_QUERY_LIMIT,
  buildSettingsSearchItems,
  normalizeSettingsSearchText,
  scoreSettingsSearchItem,
  searchSettings,
  settingsSearchHaystack,
  settingsSearchLabelParts,
  settingsSearchNamesItem,
  settingsSearchTokens,
  type SettingsSearchIndexEntry,
  type SettingsSearchItem,
} from "../settings-search";

// A small vocabulary, so generated labels, paths and queries overlap the way
// real settings do ("Enabled" on every platform, "Codex" in many paths).
const WORDS = [
  "theme", "dark", "mode", "linear", "paste", "images", "codex", "mcp",
  "git", "enabled", "token", "café", "Résumé", "sandbox", "pr", "close",
];
const word = fc.constantFrom(...WORDS);
const phrase = fc.array(word, { minLength: 1, maxLength: 4 }).map((words) => words.join(" "));

const itemArbitrary: fc.Arbitrary<SettingsSearchItem> = fc.record({
  kind: fc.constantFrom("page", "section", "field") as fc.Arbitrary<SettingsSearchItem["kind"]>,
  label: phrase,
  path: fc.array(phrase, { maxLength: 3 }),
  keywords: fc.option(fc.array(phrase, { maxLength: 2 }), { nil: undefined }),
  description: fc.option(phrase, { nil: undefined }),
}).map((fields) => ({ ...fields, id: "", target: { section: "general" } }));

const corpusArbitrary = fc.array(itemArbitrary, { minLength: 1, maxLength: 30 })
  .map((items) => items.map((item, index) => ({ ...item, id: `item-${index}` })));

// A query is usually built from the vocabulary, sometimes from a fragment of
// a word, sometimes with stray punctuation and case.
const queryArbitrary = fc.oneof(
  phrase,
  word.map((value) => value.slice(0, 3)),
  fc.tuple(phrase, fc.constantFrom("", "  ", " & ", "!", "-")).map(([value, junk]) => `${junk}${value.toUpperCase()}${junk}`),
);

/** The rule a search keeps: every token occurs in what the item is found by. */
function oracleMatches(item: SettingsSearchItem, query: string): boolean {
  const tokens = settingsSearchTokens(query);
  const haystack = settingsSearchHaystack(item);
  return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
}

describe("searchSettings", () => {
  it("returns exactly the items whose searchable text holds every token", () => {
    fc.assert(fc.property(corpusArbitrary, queryArbitrary, (items, query) => {
      const { results, total } = searchSettings(items, query, Number.POSITIVE_INFINITY);
      const expected = items.filter((item) => oracleMatches(item, query)).map((item) => item.id).sort();
      expect(results.map((item) => item.id).sort()).toEqual(expected);
      expect(total).toBe(expected.length);
    }));
  });

  it("orders by score, keeping corpus order between equal scores", () => {
    fc.assert(fc.property(corpusArbitrary, queryArbitrary, (items, query) => {
      const tokens = settingsSearchTokens(query);
      const { results } = searchSettings(items, query, Number.POSITIVE_INFINITY);
      for (let index = 1; index < results.length; index += 1) {
        const previous = results[index - 1]!;
        const current = results[index]!;
        const previousScore = scoreSettingsSearchItem(previous, tokens)!;
        const currentScore = scoreSettingsSearchItem(current, tokens)!;
        expect(previousScore).toBeGreaterThanOrEqual(currentScore);
        if (previousScore === currentScore) {
          expect(items.indexOf(previous)).toBeLessThan(items.indexOf(current));
        }
      }
    }));
  });

  it("puts a setting whose name is the query ahead of every one whose name is not", () => {
    fc.assert(fc.property(corpusArbitrary, fc.nat(), (items, pick) => {
      const target = items[pick % items.length]!;
      const query = target.label;
      const { results } = searchSettings(items, query, Number.POSITIVE_INFINITY);
      const exact = (item: SettingsSearchItem) =>
        normalizeSettingsSearchText(item.label) === normalizeSettingsSearchText(query);
      const firstInexact = results.findIndex((item) => !exact(item));
      const lastExact = results.findLastIndex(exact);
      expect(results).toContain(target);
      if (firstInexact !== -1) expect(lastExact).toBeLessThan(firstInexact);
    }));
  });

  it("ignores case, accents and punctuation in the query", () => {
    fc.assert(fc.property(corpusArbitrary, phrase, (items, query) => {
      const plain = searchSettings(items, query).results.map((item) => item.id);
      expect(searchSettings(items, query.toUpperCase()).results.map((item) => item.id)).toEqual(plain);
      expect(searchSettings(items, ` ${query.split(" ").join(" — ")}! `).results.map((item) => item.id)).toEqual(plain);
      expect(searchSettings(items, query.normalize("NFD")).results.map((item) => item.id)).toEqual(plain);
    }));
  });

  it("scores a pasted wall of text on its start only", () => {
    fc.assert(fc.property(corpusArbitrary, phrase, (items, query) => {
      const head = query.padEnd(SETTINGS_SEARCH_QUERY_LIMIT, " ");
      expect(searchSettings(items, `${head}${"zz ".repeat(5_000)}`)).toEqual(searchSettings(items, head));
    }));
  });

  it("finds nothing for a query with no letters or digits", () => {
    fc.assert(fc.property(corpusArbitrary, fc.constantFrom("", "   ", "&", "—", "!?"), (items, query) => {
      expect(searchSettings(items, query)).toEqual({ results: [], total: 0 });
    }));
  });

  it("caps the list and still counts every match", () => {
    fc.assert(fc.property(corpusArbitrary, queryArbitrary, fc.integer({ min: 0, max: 5 }), (items, query, limit) => {
      const all = searchSettings(items, query, Number.POSITIVE_INFINITY);
      const capped = searchSettings(items, query, limit);
      expect(capped.results).toEqual(all.results.slice(0, limit));
      expect(capped.total).toBe(all.total);
    }));
  });
});

describe("settingsSearchNamesItem", () => {
  // What the ⌘K palette lists: matches the query names, never ones found
  // only in a description, which would otherwise take ↵ from the search of
  // message content on almost any common word.
  it("holds exactly when every token is in the label, keywords or path", () => {
    fc.assert(fc.property(itemArbitrary, queryArbitrary, (item, query) => {
      const tokens = settingsSearchTokens(query);
      const named = normalizeSettingsSearchText([item.label, ...(item.keywords ?? []), ...item.path].join(" "));
      expect(settingsSearchNamesItem(item, tokens))
        .toBe(tokens.length > 0 && tokens.every((token) => named.includes(token)));
    }));
  });

  it("names only items search also finds, and never one found only in its description", () => {
    fc.assert(fc.property(itemArbitrary, queryArbitrary, (item, query) => {
      const tokens = settingsSearchTokens(query);
      if (settingsSearchNamesItem(item, tokens)) expect(oracleMatches(item, query)).toBe(true);
      const withoutDescription = { ...item, description: undefined };
      if (!oracleMatches(withoutDescription, query)) expect(settingsSearchNamesItem(item, tokens)).toBe(false);
    }));
  });
});

describe("settingsSearchLabelParts", () => {
  it("splits the label without changing it, marking exactly where tokens occur", () => {
    fc.assert(fc.property(phrase, queryArbitrary, (label, query) => {
      const parts = settingsSearchLabelParts(label, query);
      expect(parts.map((part) => part.text).join("")).toBe(label);
      const marked = parts.flatMap((part) => [...part.text].map(() => part.match));
      const lower = label.toLowerCase();
      const covered = new Array<boolean>(label.length).fill(false);
      for (const token of settingsSearchTokens(query)) {
        for (let at = lower.indexOf(token); at !== -1; at = lower.indexOf(token, at + 1)) {
          covered.fill(true, at, at + token.length);
        }
      }
      expect(marked).toEqual(covered);
    }));
  });
});

describe("settingsSearchLabelParts examples", () => {
  it("leaves a label whose lowercase changes length unmarked rather than shifted", () => {
    // "İ".toLowerCase() is two code units, which shifted every later index.
    expect(settingsSearchLabelParts("İstanbul mirror", "mirror")).toEqual([
      { text: "İstanbul mirror", match: false },
    ]);
  });
});

describe("buildSettingsSearchItems", () => {
  const sections = [
    { id: "models", label: "AI Providers", category: "Agents" },
    { id: "plugins", label: "Plugins & MCPs", category: "Agents", keywords: ["mcp"] },
  ] as const;
  const index: SettingsSearchIndexEntry[] = [
    { kind: "field", label: "Max concurrent turns", section: "models", page: "*", sectionTitle: "Agent dispatch" },
    { kind: "field", label: "Codex path", section: "models", page: "codex", sectionSlug: "codex", sectionTitle: "Codex" },
    {
      kind: "field",
      label: "Attach images in text pasted from Linear",
      section: "plugins",
      sectionSlug: "managed-mcp-connections",
      sectionTitle: "PwrAgent-managed connections",
      requires: "linear-connection",
    },
  ];
  const build = (linearAvailable: boolean | undefined) => buildSettingsSearchItems({
    index,
    sections: [...sections],
    pages: (section) => section === "models" ? [{ sub: "codex", label: "Codex" }, { sub: "gemini", label: "Gemini" }] : [],
    agentPages: [{ sub: "gemini", label: "Gemini" }, { sub: "kimi", label: "Kimi" }],
    requirements: linearAvailable === undefined
      ? {}
      : {
          "linear-connection": {
            available: linearAvailable,
            reason: "Connect Linear first",
            fix: { section: "plugins" },
          },
        },
  });

  it("lists each section, then its pages, then its settings, in nav order", () => {
    expect(build(true).map((item) => `${item.kind}:${item.label}`)).toEqual([
      "page:AI Providers",
      "page:Codex",
      "page:Gemini",
      "field:Max concurrent turns",
      "field:Max concurrent turns",
      "field:Codex path",
      "page:Plugins & MCPs",
      "field:Attach images in text pasted from Linear",
    ]);
  });

  it("repeats an every-agent setting on each agent's page", () => {
    const turns = build(true).filter((item) => item.label === "Max concurrent turns");
    expect(turns.map((item) => item.path)).toEqual([
      ["AI Providers", "Gemini", "Agent dispatch"],
      ["AI Providers", "Kimi", "Agent dispatch"],
    ]);
    expect(turns.map((item) => item.target.sub)).toEqual(["gemini", "kimi"]);
  });

  it("names a card once when it shares its page's name", () => {
    expect(build(true).find((item) => item.label === "Codex path")?.path).toEqual(["AI Providers", "Codex"]);
  });

  it("reveals a setting whose requirement holds, and opens the fix for one that does not", () => {
    const linear = (available: boolean | undefined) =>
      build(available).find((item) => item.label.startsWith("Attach images"))!;
    expect(linear(true).unavailableReason).toBeUndefined();
    expect(linear(true).target).toEqual({
      section: "plugins",
      reveal: {
        kind: "field",
        label: "Attach images in text pasted from Linear",
        sectionSlug: "managed-mcp-connections",
      },
    });
    expect(linear(false).unavailableReason).toBe("Connect Linear first");
    expect(linear(false).target).toEqual({ section: "plugins" });
    // Unknown until the connections load: no reason rather than a wrong one.
    expect(linear(undefined).unavailableReason).toBeUndefined();
  });

  it("says what a whole section waits on before any of its settings, ahead of their own", () => {
    const gated = buildSettingsSearchItems({
      index,
      sections: [...sections],
      pages: () => [],
      agentPages: [],
      requirements: { "linear-connection": { available: false, reason: "Connect Linear first", fix: { section: "plugins" } } },
      sectionRequirements: {
        plugins: { available: false, reason: "Review the notice first", fix: { section: "plugins", sub: "gate" } },
      },
    });
    const linear = gated.find((item) => item.label.startsWith("Attach images"))!;
    expect(linear.unavailableReason).toBe("Review the notice first");
    expect(linear.target).toEqual({ section: "plugins", sub: "gate" });
    // The page itself stays reachable: it is where the notice is.
    expect(gated.find((item) => item.label === "Plugins & MCPs")?.unavailableReason).toBeUndefined();
  });
});
