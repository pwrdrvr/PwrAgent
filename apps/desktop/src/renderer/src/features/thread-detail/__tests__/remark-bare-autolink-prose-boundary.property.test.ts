import fc from "fast-check";
import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import remarkGfm from "remark-gfm";
import { describe, expect, it } from "vitest";
import { remarkBareAutolinkProseBoundary } from "../remark-bare-autolink-prose-boundary";

type Point = { line: number; column: number; offset?: number };
type MdastNode = {
  type: string;
  value?: string;
  url?: string;
  position?: { start: Point; end: Point };
  children?: MdastNode[];
};

const gfmData: {
  micromarkExtensions?: Options["extensions"];
  fromMarkdownExtensions?: Options["mdastExtensions"];
} = {};
// Obtain the extensions from the installed remark-gfm, with the transcript's options.
remarkGfm.call({ data: () => gfmData } as never, { singleTilde: false });

function gfm(text: string): MdastNode {
  return fromMarkdown(text, {
    extensions: gfmData.micromarkExtensions,
    mdastExtensions: gfmData.fromMarkdownExtensions,
  }) as MdastNode;
}

function withBoundary(text: string): MdastNode {
  const tree = gfm(text);
  remarkBareAutolinkProseBoundary.call({ parse: gfm, data: () => gfmData })(tree, text);
  return tree;
}

/** Text stays text; every other node shows its type and, for a link, its URL. */
function serialize(node: MdastNode): string {
  if (node.type === "text") {
    return node.value ?? "";
  }
  const children = (node.children ?? []).map(serialize).join("");
  return node.type === "link"
    ? `<${node.url}|${children}>`
    : `${node.type}(${children})`;
}

function links(node: MdastNode): MdastNode[] {
  return node.type === "link"
    ? [node]
    : (node.children ?? []).flatMap(links);
}

function decodeCharacterReferences(source: string): string {
  // Parse only the reference so Markdown syntax around the slice stays literal.
  return source.replace(/&(?:[a-z][a-z0-9]*|#\d+|#x[\da-f]+);/gi, (reference) => (
    gfm(reference).children?.[0]?.children?.[0]?.value ?? reference
  ));
}

/** Every point names its own offset's line and column, and every text node its source. */
function positionErrors(node: MdastNode, source: string): string[] {
  const errors: string[] = [];
  for (const point of node.position ? [node.position.start, node.position.end] : []) {
    const offset = point.offset ?? -1;
    const before = source.slice(0, offset);
    const line = before.split("\n").length;
    const column = offset - (before.lastIndexOf("\n") + 1) + 1;
    if (offset < 0 || offset > source.length || point.line !== line || point.column !== column) {
      errors.push(`${node.type} ${JSON.stringify(point)} expected ${line}:${column}`);
    }
  }
  if (node.type === "text" && node.position) {
    const slice = source.slice(node.position.start.offset, node.position.end.offset);
    // Text may contain a decoded reference while its position spans the raw Markdown.
    if (slice !== node.value && decodeCharacterReferences(slice) !== node.value) {
      errors.push(`text ${JSON.stringify(node.value)} spans ${JSON.stringify(slice)}`);
    }
  }
  return errors.concat((node.children ?? []).flatMap((child) => positionErrors(child, source)));
}

const TERMINATORS = [
  "，", "。", "！", "？", "：", "；", "、", "…", "—",
  "（", "）", "「", "」", "【", "】", "“", "”", "\u3000",
];
const TERMINATOR = new RegExp(`[${TERMINATORS.join("")}]`, "u");

/**
 * The rule, stated slowly: a bare URL ends at the first prose terminator after
 * its start, so put whitespace there and let GFM decide the rest.
 */
const URL_STARTS = ["https://", "http://", "www."];

function spaceWhereUrlsEnd(text: string): string {
  let spaced = "";
  let open = false;
  // Every generated character is in the BMP, so a code unit is a character.
  for (const [index, char] of text.split("").entries()) {
    if (URL_STARTS.some((start) => text.startsWith(start, index))) {
      open = true;
    } else if (open && TERMINATOR.test(char)) {
      // Including U+3000: GFM's text pass runs a `www.` link through it.
      spaced += " ";
      open = false;
    } else if (/[ \t\n]/.test(char)) {
      open = false;
    }
    spaced += char;
  }
  return spaced;
}

const prose = fc.stringMatching(/^[看请然后继续文档好的]{1,3}$/);
const terminator = fc.constantFrom(...TERMINATORS);
// GFM links no URL whose host runs into `_`, so `_` stays inside the path.
const urlTail = (path: RegExp) => fc.tuple(
  fc.constantFrom("example.com", "docs.example.org"),
  fc.stringMatching(path),
  fc.stringMatching(/^[.,:;!?)*~]{0,2}$/),
).map((parts) => parts.join(""));
const url = fc.tuple(
  fc.constantFrom("https://", "http://"),
  urlTail(/^(\/[a-z0-9_.\-()?=&#*~]{0,5}){0,3}$/),
).map((parts) => parts.join(""));
// GFM's text pass links `www.` after punctuation once emphasis is settled,
// so whitespace in its tail would regroup emphasis the link never held.
// Its documents have no emphasis delimiters.
const www = fc.tuple(terminator, urlTail(/^(\/[a-z0-9.\-()?=&#]{0,5}){0,3}$/))
  .map(([mark, tail]) => `${mark}www.${tail.replace(/[*~]/g, "")}`);
const token = fc.oneof(prose, url, terminator, fc.constant("\n"));
const segment = fc.oneof(
  { weight: 3, arbitrary: token },
  {
    weight: 1,
    arbitrary: fc.tuple(fc.constantFrom("**", "*", "_"), fc.array(token, { minLength: 1, maxLength: 4 }))
      .map(([mark, tokens]) => `${mark}${tokens.join("")}${mark}`),
  },
);
// One paragraph. No host runs into `_` before its path, as when `_` closes
// emphasis right after a pathless URL (`_https://example.com_，`). GFM checks
// a host's underscores: it links no such URL, ends it early, or leaves it to
// its text pass, whose trailing rules differ, so whitespace is no oracle there.
const HOST_INTO_UNDERSCORE = new RegExp(
  `(https?://|www\\.)[^/\\s${TERMINATORS.join("")}]*_`,
  "u",
);
const paragraph = (parts: fc.Arbitrary<string>) => fc
  .array(parts, { minLength: 1, maxLength: 8 })
  .map((segments) => segments.join("").trim())
  .filter((text) => text !== "" && !/\n\s*\n/.test(text) && !HOST_INTO_UNDERSCORE.test(text));
const document = fc.oneof(
  paragraph(segment),
  paragraph(fc.oneof(prose, url.map((href) => href.replace(/[*_~]/g, "")), www, terminator)),
);

// Oracle: GFM itself, given whitespace where each bare URL must end. GFM's
// own trailing-punctuation, parenthesis and emphasis rules decide the rest.
// Generated documents hold no spaces, so dropping the inserted ones
// restores the text.
function expectProseBoundaries(text: string): void {
  const expected = serialize(gfm(spaceWhereUrlsEnd(text))).replaceAll(" ", "");
  const tree = withBoundary(text);
  expect(serialize(tree)).toBe(expected);
  expect(positionErrors(tree, text)).toEqual([]);
}

describe("remarkBareAutolinkProseBoundary", () => {
  it("maps decoded text after a bare URL to its character reference", () => {
    expectProseBoundaries("https://example.com/&ne;**\n****续**");
  });

  it("ends every bare URL at its first prose terminator, as whitespace there would", () => {
    fc.assert(fc.property(document, expectProseBoundaries));
  });

  it("keeps explicit and angle-bracket links whole", () => {
    fc.assert(fc.property(
      document,
      prose,
      url,
      terminator,
      prose,
      fc.boolean(),
      (before, label, href, mark, tail, angle) => {
        // A `(` or `)` would end an inline destination early.
        const destination = `${href.replace(/[()]/g, "")}${mark}${tail}`;
        const explicit = angle ? `<${destination}>` : `[${label}](${destination})`;
        const tree = withBoundary(`${before}\n${explicit}${mark}${tail}`);
        expect(links(tree).map((link) => link.url)).toContain(destination);
      },
    ));
  });

  it.each([
    ["ends at a full-width comma", "请看https://example.com/docs，然后继续", "paragraph(请看<https://example.com/docs|https://example.com/docs>，然后继续)"],
    ["closes the strong the URL swallowed", "**文档：https://example.com/docs**。", "paragraph(strong(文档：<https://example.com/docs|https://example.com/docs>)。)"],
    ["keeps a balanced ASCII parenthesis", "（见https://example.com/a_(b)）。", "paragraph(（见<https://example.com/a_(b)|https://example.com/a_(b)>）。)"],
    ["trims ASCII punctuation before the mark", "https://example.com.，好", "paragraph(<https://example.com|https://example.com>.，好)"],
    ["ends each URL in a run", "https://a.example，https://b.example，https://c.example", "paragraph(<https://a.example|https://a.example>，<https://b.example|https://b.example>，<https://c.example|https://c.example>)"],
    ["splits a text-pass www link", "好，www.example.com。好", "paragraph(好，<http://www.example.com|www.example.com>。好)"],
    ["keeps a wiki title's middle dot", "https://ja.wikipedia.org/wiki/ジョン・スミス，好", "paragraph(<https://ja.wikipedia.org/wiki/ジョン・スミス|https://ja.wikipedia.org/wiki/ジョン・スミス>，好)"],
    ["keeps an explicit link whole", "[文档](https://example.com/a，b)", "paragraph(<https://example.com/a，b|文档>)"],
    ["keeps an angle-bracket link whole", "<https://example.com/a，b>", "paragraph(<https://example.com/a，b|https://example.com/a，b>)"],
    // Shrunk counterexamples. Pre-fix, each URL ran on to the end.
    ["ends before a trailing comma", "https://example.com，", "paragraph(<https://example.com|https://example.com>，)"],
    ["links a www URL after the comma", "https://example.com，www.example.com", "paragraph(<https://example.com|https://example.com>，<http://www.example.com|www.example.com>)"],
    ["ends a URL the first pass uncovered", "https://example.com，www.example.com?https://example.com，", "paragraph(<https://example.com|https://example.com>，<http://www.example.com|www.example.com>?<https://example.com|https://example.com>，)"],
    ["rebalances a parenthesis the text pass moved out", "，www.example.com/)，www.example.com/()", "paragraph(，<http://www.example.com/|www.example.com/>)，<http://www.example.com/()|www.example.com/()>)"],
    ["ends a www link at an ideographic space", "，www.example.com\u3000然", "paragraph(，<http://www.example.com|www.example.com>\u3000然)"],
    ["closes a strong around a bare URL", "**https://example.com**，", "paragraph(strong(<https://example.com|https://example.com>)，)"],
    ["ends before a closing strong", "**https://example.com，**", "paragraph(strong(<https://example.com|https://example.com>，))"],
    ["keeps an unclosed run inside the URL", "https://example.com**看，**", "paragraph(<https://example.com**看|https://example.com**看>，**)"],
    ["maps columns after a removed marker", "**https://example.com，**然", "paragraph(**<https://example.com|https://example.com>，**然)"],
    ["ends URLs in successive strongs", "**https://example.com，****档https://example.com，**", "paragraph(**<https://example.com|https://example.com>，**strong(档<https://example.com|https://example.com>，))"],
    ["splits a www link the text pass found", "，www.example.com，", "paragraph(，<http://www.example.com|www.example.com>，)"],
    ["keeps the text pass's trailing asterisk", "，www.example.com/*，**文**", "paragraph(，<http://www.example.com/*|www.example.com/*>，strong(文))"],
    ["ends each www link in a run", "，www.example.com，www.example.com好", "paragraph(，<http://www.example.com|www.example.com>，<http://www.example.com好|www.example.com好>)"],
  ])("%s", (_name, text, expected) => {
    const tree = withBoundary(text);
    expect(serialize(tree)).toBe(`root(${expected})`);
    expect(positionErrors(tree, text)).toEqual([]);
  });

  it("ends a link in a document that starts with a byte-order mark", () => {
    const text = "\uFEFF请看https://example.com/docs，然后";
    const tree = withBoundary(text);
    expect(serialize(tree)).toBe("root(paragraph(请看<https://example.com/docs|https://example.com/docs>，然后))");
    // Positions count from after the mark, as GFM's own do.
    expect(positionErrors(tree, text.slice(1))).toEqual([]);
  });

  // Container prefixes shift columns; each paragraph is one line so its text
  // nodes span their own source.
  it.each([
    ["a quote", "> 引用https://example.com/x，好\n>\n> **再https://example.com/y**。"],
    ["a list", "- 项https://example.com/x，好\n- 二**https://example.com/y**。\n  1. 三https://example.com/z，好"],
    ["a table", "| 链接 | 说明 |\n| --- | --- |\n| 看https://example.com/x，好 | **https://example.com/y**。 |"],
  ])("maps positions back inside %s", (_name, text) => {
    const tree = withBoundary(text);
    expect(links(tree).map((link) => link.url)).toEqual([
      "https://example.com/x",
      "https://example.com/y",
      ...text.includes("/z") ? ["https://example.com/z"] : [],
    ]);
    expect(positionErrors(tree, text)).toEqual([]);
  });
});
