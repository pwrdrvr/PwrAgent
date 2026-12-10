import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_ATLASSIAN_JQL_LENGTH,
  buildAtlassianScopeJql,
  extractConfluencePageRefs,
  normalizeAtlassianJql,
  normalizeAtlassianSite,
  normalizeJiraProjectKey,
  parseConfluencePageRef,
} from "../factory-atlassian-scope";

/**
 * Oracle for the wrapper's safety: after `project = "K" AND (extra)`, a JQL
 * tokenizer must see every parenthesis the extra text opened closed inside the
 * wrapper and no string literal left open, so the extra text cannot reach the
 * project clause or append its own ORDER BY.
 */
function wrapperIsSealed(jql: string, extra: string): boolean {
  const open = jql.indexOf("AND (") + "AND (".length;
  const close = jql.lastIndexOf(") ORDER BY ");
  if (open < "AND (".length || close < open) return false;
  if (jql.slice(open, close) !== extra) return false;
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < extra.length; i += 1) {
    const ch = extra[i]!;
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "\"" || ch === "'") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0 && quote === undefined && !/\border\s+by\b/i.test(extra);
}

const jqlAlphabet = fc.constantFrom(
  "(", ")", "\"", "'", "\\", " ", "a", "=", "OR", "ORDER", " BY ", "order by", "labels", "\n", "\u0000",
);
const jqlLike = fc.array(jqlAlphabet, { minLength: 1, maxLength: 24 }).map((parts) => parts.join(""));

describe("Atlassian JQL scope", () => {
  it("accepts extra JQL only when the AND ( … ) wrapper stays sealed", () => {
    fc.assert(
      fc.property(jqlLike, (extra) => {
        const normalized = normalizeAtlassianJql(extra);
        const built = buildAtlassianScopeJql({ projectKey: "PROJ", extraJql: extra });
        if (extra.trim() === "") {
          expect(built).toBe("project = \"PROJ\" ORDER BY updated DESC");
          return;
        }
        if (normalized === undefined) {
          expect(built).toBeUndefined();
          return;
        }
        expect(built).toBeDefined();
        expect(built!.startsWith("project = \"PROJ\" AND (")).toBe(true);
        expect(built!.endsWith(" ORDER BY updated DESC")).toBe(true);
        expect(wrapperIsSealed(built!, normalized)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("rejects the escapes an operator could paste", () => {
    expect(normalizeAtlassianJql("status = Done) OR (project = SECRET")).toBeUndefined();
    expect(normalizeAtlassianJql("labels = factory ORDER BY created")).toBeUndefined();
    expect(normalizeAtlassianJql("summary ~ \"unterminated")).toBeUndefined();
    expect(normalizeAtlassianJql("a\u0000b")).toBeUndefined();
    expect(normalizeAtlassianJql("x".repeat(MAX_ATLASSIAN_JQL_LENGTH + 1))).toBeUndefined();
    expect(normalizeAtlassianJql("summary ~ \"a ) b\"")).toBe("summary ~ \"a ) b\"");
    expect(normalizeAtlassianJql("  labels = factory  ")).toBe("labels = factory");
  });

  it("omits the extra clause when none is set and rejects bad project keys", () => {
    expect(buildAtlassianScopeJql({ projectKey: "proj" })).toBe("project = \"PROJ\" ORDER BY updated DESC");
    expect(buildAtlassianScopeJql({ projectKey: "PROJ", extraJql: "   " })).toBe(
      "project = \"PROJ\" ORDER BY updated DESC",
    );
    expect(buildAtlassianScopeJql({ projectKey: "PR\"OJ" })).toBeUndefined();
    expect(normalizeJiraProjectKey("1ABC")).toBeUndefined();
  });
});

describe("Atlassian site normalization", () => {
  it("returns a lowercase site host, a cloud ID, or nothing", () => {
    expect(normalizeAtlassianSite("Example.atlassian.net")).toBe("example.atlassian.net");
    expect(normalizeAtlassianSite("https://example.atlassian.net/jira/software")).toBe("example.atlassian.net");
    expect(normalizeAtlassianSite("6F2A1C3B-1111-2222-3333-444455556666")).toBe(
      "6f2a1c3b-1111-2222-3333-444455556666",
    );
    expect(normalizeAtlassianSite("http://example.atlassian.net")).toBeUndefined();
    expect(normalizeAtlassianSite("https://user@example.atlassian.net")).toBeUndefined();
    expect(normalizeAtlassianSite("example.atlassian.net.evil.example")).toBeUndefined();
    expect(normalizeAtlassianSite("atlassian.net")).toBeUndefined();
  });

  it("never returns a host outside Atlassian's site domains", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (text) => {
        const site = normalizeAtlassianSite(text);
        if (site === undefined) return;
        expect(
          /\.(?:atlassian\.net|jira\.com)$/.test(site) || /^[0-9a-f-]{36}$/.test(site),
        ).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

describe("Confluence page references", () => {
  it("reads the page link shapes Confluence produces", () => {
    expect(parseConfluencePageRef("123456")).toEqual({ pageId: "123456" });
    expect(parseConfluencePageRef("https://acme.atlassian.net/wiki/spaces/ENG/pages/98765/Checkout+PRD")).toEqual({
      pageId: "98765",
      site: "acme.atlassian.net",
    });
    expect(parseConfluencePageRef("https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=42")).toEqual({
      pageId: "42",
      site: "acme.atlassian.net",
    });
    expect(parseConfluencePageRef("https://acme.atlassian.net/wiki/x/AbCd12")).toEqual({
      pageId: "AbCd12",
      site: "acme.atlassian.net",
    });
    expect(parseConfluencePageRef("https://evil.example/wiki/spaces/ENG/pages/98765")).toBeUndefined();
    expect(parseConfluencePageRef("https://acme.atlassian.net/browse/PROJ-1")).toBeUndefined();
    expect(parseConfluencePageRef("http://acme.atlassian.net/wiki/spaces/ENG/pages/1")).toBeUndefined();
  });

  it("extracts distinct page links from text, capped, keeping the same ID on two sites", () => {
    // Regression: links were deduplicated by page ID alone, so a page on a
    // second site with the same ID was dropped.
    const link = ([site, id]: readonly [string, number]) => `https://${site}/wiki/spaces/ENG/pages/${id}/Doc`;
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom("acme.atlassian.net", "beta.atlassian.net"), fc.integer({ min: 1, max: 30 })), {
          maxLength: 40,
        }),
        fc.integer({ min: 0, max: 12 }),
        (links, limit) => {
          const text = links.map((entry) => `see ${link(entry)}.`).join(" and ");
          const refs = extractConfluencePageRefs(text, limit);
          const expected = [...new Set(links.map(([site, id]) => `${site}/${id}`))].slice(0, limit);
          expect(refs.map((ref) => `${ref.site}/${ref.pageId}`)).toEqual(expected);
        },
      ),
      { numRuns: 100, examples: [[[["acme.atlassian.net", 7], ["beta.atlassian.net", 7]], 10]] },
    );
  });
});
