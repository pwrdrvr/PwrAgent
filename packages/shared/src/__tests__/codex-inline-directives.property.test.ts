import fc from "fast-check";
import { fromMarkdown } from "mdast-util-from-markdown";
import { expect, it } from "vitest";
import {
  codexAssistantMarkdown, renderCodexInlineDirectives, type CodexFileCitationStyle,
} from "../codex-inline-directives";

type Node = { type: string; url?: string; value?: string; children?: Node[] };

const streamed = (text: string, citations?: CodexFileCitationStyle) =>
  renderCodexInlineDirectives(text, { complete: false, citations });
const finished = (text: string, citations?: CodexFileCitationStyle) =>
  renderCodexInlineDirectives(text, { complete: true, citations });

const segment = fc.string({
  unit: fc.constantFrom(..."ab_*[]()<>&;#%?!$|~`' .-:é"),
  minLength: 1,
  maxLength: 10,
}).filter((value) => value.trim() === value);
const absolutePath = fc.array(segment, { minLength: 1, maxLength: 4 })
  .map((segments) => `/${segments.join("/")}`);
const cite = (path: string) => `:codex-file-citation{path="${path}" purpose="output"}`;

const suggest = (label: string, prompt: string) =>
  `:codex-followup[${label}]{prompt="${prompt.replace(/"/g, "\\\"")}"}`;
const labelText = fc.tuple(fc.array(fc.constantFrom(
  "Add charts", "café", "**bold**", "[docs](https://example.com)", "[nested [x]]", "\\] and \\[", "\\`",
  "`Sheet1`", "`items] x`", "``a ` [b``", "Done!", "a_b", "# One", "- item", "1. first", "> said",
  "---", "===", "~~~", "<div>", "[x] task", "[ref]: /url", "[a]",
), { minLength: 1, maxLength: 4 }), fc.constantFrom("", " a ` [key]"))
  // A lone backtick comes last: before code, it would expose the code's bracket.
  .map(([parts, loneBacktick]) => parts.join(" ") + loneBacktick);
// A prompt that ends in a backslash is ambiguous with an escaped quote.
const prompt = fc.string({ unit: fc.constantFrom(..."ab \\\"'`[]{}()=:*<é"), maxLength: 16 })
  .filter((value) => !value.endsWith("\\") && !value.includes("]{"));

const links = (node: Node): Node[] => node.type === "link"
  ? [node]
  : (node.children ?? []).flatMap(links);
const blocks = (node: Node): unknown[] => (node.children ?? [])
  .filter(({ type }) => !INLINE.has(type))
  .map((child) => [child.type, blocks(child)]);
const INLINE = new Set(["text", "inlineCode", "strong", "emphasis", "link", "html"]);
const words = (node: Node): string => node.value ?? (node.children ?? []).map(words).join("");

it("a CommonMark reader gets one link per citation, to exactly the cited path", () => {
  fc.assert(fc.property(
    fc.array(absolutePath, { minLength: 1, maxLength: 3 }),
    fc.constantFrom("", "- ", "> ", "1. "),
    fc.constantFrom("See ", "Done!", "**Report** "),
    (paths, block, lead) => {
      const text = paths.map((path) => `${block}${lead}${cite(path)}, ok.`).join("\n\n");
      const tree = fromMarkdown(finished(text)) as Node;
      const found = links(tree);
      expect(found.map((link) => decodeURIComponent(link.url ?? ""))).toEqual(paths);
      expect(found.map(words)).toEqual(paths.map((path) => path.split("/").at(-1)));
      expect(words(tree)).not.toContain("codex-file-citation");
    },
  ));
});

it("quoted examples and existing links stay exactly as written", () => {
  const path = fc.constantFrom("/w/a.md", "src/b c.rs", "C:\\out\\");
  fc.assert(fc.property(
    fc.oneof(path.map(cite), fc.constant(suggest("Add `x` [now]", "Add \"x\""))),
    fc.constantFrom<(directive: string) => string>(
      (directive) => `Use \`${directive}\` here.`,
      (directive) => `Use \`\` ${directive} \`\` here.`,
      (directive) => `\`\`\`md\n${directive}\n\`\`\``,
      (directive) => `~~~\n${directive}`,
      (directive) => `Example:\n\n    ${directive}`,
      (directive) => `- item\n\n  \`\`\`\n  ${directive}\n  \`\`\``,
      (directive) => `[see ${directive}](https://example.com)`,
      (directive) => `<!-- ${directive} -->`,
      (directive) => `\\${directive}`,
    ),
    (directive, quote) => {
      const text = quote(directive);
      expect(finished(text)).toBe(text);
    },
  ));
});

it("no streamed prefix shows a half-written directive", () => {
  fc.assert(fc.property(
    absolutePath,
    fc.constantFrom<"link" | "name">("link", "name"),
    (path, style) => {
      const lead = "Report ready. ";
      const directive = cite(path);
      const whole = streamed(lead + directive, style);
      // Before ":codex-f" the text could still be ordinary prose.
      for (let end = ":codex-f".length; end < directive.length; end += 1) {
        expect(streamed(lead + directive.slice(0, end), style)).toBe(lead);
      }
      expect(whole.startsWith(lead)).toBe(true);
      expect(whole).not.toContain("codex-file-citation");
    },
  ));
});

it("a follow-up reads exactly as its label would in a sentence, in any block", () => {
  fc.assert(fc.property(
    labelText,
    prompt,
    fc.constantFrom("", "- ", "> ", "1. ", "Intro\n", "- Intro\n  "),
    fc.constantFrom("", "Or ", "Done!", "**Next** "),
    fc.constantFrom("", " then `run`.", "(soon)", "\n\nEnd"),
    (label, hidden, block, lead, tail) => {
      const read = (body: string) => fromMarkdown(finished(block + lead + body + tail)) as Node;
      const shown = read(suggest(label, hidden));
      // The label after a letter, alone, can neither open a block nor pair
      // with its surroundings.
      const alone = words(fromMarkdown(`x${label}`) as Node).slice(1);
      expect(words(shown)).toBe(words(read("LABEL")).replace("LABEL", () => alone));
      expect(blocks(shown)).toEqual(blocks(read("LABEL")));
    },
  ));
});

it("no streamed prefix shows a half-written follow-up, and a finished one stays", () => {
  fc.assert(fc.property(labelText, prompt, (label, hidden) => {
    const lead = "Next: ";
    const directive = suggest(label, hidden);
    for (let end = ":codex-f".length; end < directive.length; end += 1) {
      expect(streamed(lead + directive.slice(0, end))).toBe(lead);
    }
    const whole = streamed(lead + directive);
    const tail = " or run `it` now";
    for (let end = 0; end <= tail.length; end += 1) {
      expect(streamed(lead + directive + tail.slice(0, end))).toBe(whole + tail.slice(0, end));
    }
    expect(whole).not.toContain("codex-followup");
  }), { numRuns: 30 });
});

it("follow-ups in one sentence each read as their own label", () => {
  fc.assert(fc.property(
    fc.array(fc.tuple(labelText, prompt), { minLength: 2, maxLength: 3 }),
    (followups) => {
      const body = followups.map(([label, hidden]) => suggest(label, hidden)).join(" or ");
      const alone = followups.map(([label]) => words(fromMarkdown(`x${label}`) as Node).slice(1));
      const shown = fromMarkdown(finished(`Next: ${body}.`)) as Node;
      expect(words(shown)).toBe(`Next: ${alone.join(" or ")}.`);
    },
  ));
});

// Pieces of directives in any order, with the text that can surround them.
const pieces = fc.array(fc.constantFrom(
  "word", " ", "\n", "\n\n", "- ", "`", "``", "\\", "\"", "\\\"", "[", "]", "{", "}", "]{", "=", "(",
  ":codex-f", ":codex-followup", ":codex-followup[", ":codex-file-citation{", "::codex-file-citation{", "::git-push{",
  "prompt=\"", "path=\"", "path='", "\"}", "\\\"}", "a]{prompt=\"", suggest("Go", "x"), cite("/w/a.md"),
  ":codex-followup[Go]{prompt=\"C:\\\"}",
), { maxLength: 14, size: "max" }).map((parts) => parts.join(""));

it("a complete message reads as it would with a paragraph after it, so the end hides nothing", () => {
  const after = "\n\nEnd";
  fc.assert(fc.property(pieces, (text) => {
    // A new paragraph ends every directive, so nothing in the text before it
    // can still be streaming.
    const whole = finished(text);
    expect(whole + after).toBe(streamed(text + after));
    // Streaming text shows a message up to its unfinished directive, and no
    // more or less.
    expect(whole.startsWith(streamed(text))).toBe(true);
  }));
});

it("a complete message with no finished directive stays exactly as written", () => {
  fc.assert(fc.property(pieces, (pieces) => {
    const text = pieces.replaceAll("}", "");
    expect(codexAssistantMarkdown(text, { complete: true })).toBe(text);
  }));
});
