import fc from "fast-check";
import { fromMarkdown } from "mdast-util-from-markdown";
import { expect, it } from "vitest";
import { renderCodexFileCitations } from "../codex-file-citations";

type Node = { type: string; url?: string; value?: string; children?: Node[] };

const segment = fc.string({
  unit: fc.constantFrom(..."ab_*[]()<>&;#%?!$|~`' .-:é"),
  minLength: 1,
  maxLength: 10,
}).filter((value) => value.trim() === value);
const absolutePath = fc.array(segment, { minLength: 1, maxLength: 4 })
  .map((segments) => `/${segments.join("/")}`);
const cite = (path: string) => `:codex-file-citation{path="${path}" purpose="output"}`;

const links = (node: Node): Node[] => node.type === "link"
  ? [node]
  : (node.children ?? []).flatMap(links);
const words = (node: Node): string => node.value ?? (node.children ?? []).map(words).join("");

it("a CommonMark reader gets one link per citation, to exactly the cited path", () => {
  fc.assert(fc.property(
    fc.array(absolutePath, { minLength: 1, maxLength: 3 }),
    fc.constantFrom("", "- ", "> ", "1. "),
    fc.constantFrom("See ", "Done!", "**Report** "),
    (paths, block, lead) => {
      const text = paths.map((path) => `${block}${lead}${cite(path)}, ok.`).join("\n\n");
      const tree = fromMarkdown(renderCodexFileCitations(text)) as Node;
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
    path,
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
    (file, quote) => {
      const text = quote(cite(file));
      expect(renderCodexFileCitations(text)).toBe(text);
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
      const whole = renderCodexFileCitations(lead + directive, style);
      // Before ":codex-f" the text could still be ordinary prose.
      for (let end = ":codex-f".length; end < directive.length; end += 1) {
        expect(renderCodexFileCitations(lead + directive.slice(0, end), style)).toBe(lead);
      }
      expect(whole.startsWith(lead)).toBe(true);
      expect(whole).not.toContain("codex-file-citation");
    },
  ));
});
