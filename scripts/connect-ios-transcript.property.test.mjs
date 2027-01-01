import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// The desktop reads Markdown with remark. The phone has a small reader of its
// own, so ask remark what a message means.
let messageArticle, fromMarkdown, dom;
beforeAll(async () => {
  const desktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
  ({ fromMarkdown } = await import(pathToFileURL(desktop.resolve("mdast-util-from-markdown")).href));
  dom = new JSDOM("");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  ({ messageArticle } = await import("../apps/ios/transcript"));
});
afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

const body = (text, role = "assistant") => messageArticle(role, "local", text, false, () => {}).querySelector(".message-body");

const plain = nodes => nodes.map(node => node.type === "text" || node.type === "inlineCode" ? node.value
  : node.type === "break" ? "\n" : plain(node.children ?? [])).join("");
const meant = nodes => nodes.map(node => node.type === "list"
  ? { list: node.ordered ? node.start : "bullets", items: node.children.map(item => meant(item.children)) }
  : node.type === "code" ? { code: node.value } : { text: plain(node.children) });

function drawn(container) {
  const blocks = [];
  let words;
  const say = text => {
    if (words === undefined) blocks.push(words = { text: "" });
    words.text += text;
  };
  for (const node of container.childNodes) {
    if (node.localName === "ul" || node.localName === "ol") {
      words = undefined;
      blocks.push({ list: node.localName === "ul" ? "bullets" : node.start, items: [...node.children].map(drawn) });
    } else if (node.localName === "p") {
      words = undefined;
      blocks.push(...drawn(node));
      words = undefined;
    } else if (node.className === "md-code") {
      words = undefined;
      blocks.push({ code: node.querySelector("code").textContent });
    } else say(node.localName === "br" ? "\n" : node.textContent);
  }
  return blocks;
}

const words = fc.array(fc.constantFrom("open", "the", "door", "2", "then", "it’s", "done."), { minLength: 1, maxLength: 4 })
  .map(list => "w" + list.join(" "));
const text = fc.array(words, { minLength: 1, maxLength: 2 }).map(lines => ({ kind: "text", lines }));
const code = fc.array(fc.constantFrom("ls", "  cd x", "", "- not a list", "1. nor this"), { minLength: 1, maxLength: 3 })
  .map(lines => ({ kind: "code", lines }));
const { list } = fc.letrec(tie => ({
  list: fc.record({
    kind: fc.constant("list"), start: fc.option(fc.integer({ min: 1, max: 12 })), loose: fc.boolean(), tight: fc.boolean(),
    items: fc.array(fc.record({ first: text, more: fc.array(fc.oneof({ maxDepth: 2 }, text, code, tie("list")), { maxLength: 2 }) }),
      { minLength: 1, maxLength: 3 }),
  }),
}));

function write(block, lazy) {
  if (block.kind === "text") return block.lines;
  if (block.kind === "code") return ["```sh", ...block.lines, "```"];
  return block.items.flatMap(({ first, more }, i) => {
    const marker = block.start === null ? "- " : block.start + i + ". ", pad = " ".repeat(marker.length);
    const inner = [...first.lines];
    let before;
    for (const next of more) {
      // Two lists of a kind in a row are one list. Keep them apart.
      if (next.kind === "list" && before === "list") continue;
      // Only bullets and 1 can start a list right under a paragraph.
      if (!(block.tight && next.kind === "list" && (next.start ?? 1) === 1)) inner.push("");
      inner.push(...write(next, lazy));
      before = next.kind;
    }
    // A paragraph's next line may start at the margin.
    return [...block.loose && i ? [""] : [], marker + inner[0],
      ...inner.slice(1).map((line, at) => line && !(lazy && at + 1 < first.lines.length) ? pad + line : line)];
  });
}

// A blank line, a second paragraph or a command under a step once ended the
// list. What followed lost its place, and each step became a list of its own.
it("draws every list as the desktop’s Markdown reader understands it", () => {
  const documents = fc.tuple(fc.option(text), list, fc.option(text), fc.boolean());
  fc.assert(fc.property(documents, ([before, steps, after, lazy]) => {
    const source = [before, steps, after].filter(Boolean).map(block => write(block, lazy).join("\n")).join("\n\n");
    expect(drawn(body(source)), source).toEqual(meant(fromMarkdown(source).children));
  }), { numRuns: Number(process.env.MBT_RUNS ?? 150) });
});

it.each([
  ["steps with a command under each", "1. Install:\n\n   ```sh\n   pnpm i\n   ```\n\n2. Run it.\n\nDone.",
    [{ list: 1, items: [[{ text: "Install:" }, { code: "pnpm i" }], [{ text: "Run it." }]] }, { text: "Done." }]],
  // Agents often nest under a number by two spaces, which Markdown does not allow.
  ["bullets two spaces under a number", "1. One\n  - a\n    - b\n2. Two",
    [{ list: 1, items: [[{ text: "One" }, { list: "bullets", items: [[{ text: "a" }, { list: "bullets", items: [[{ text: "b" }]] }]] }], [{ text: "Two" }]] }]],
  ["code that starts at the margin", "- Run:\n  ```\nls\n  ```\n- Next", [{ list: "bullets", items: [[{ text: "Run:" }, { code: "ls" }], [{ text: "Next" }]] }]],
  ["a year that starts a line", "It shipped in\n2024. The rest followed.\n1. One", [{ text: "It shipped in\n2024. The rest followed." }, { list: 1, items: [[{ text: "One" }]] }]],
  ["tabs", "- a\n\t- b\n\t\t- c", [{ list: "bullets", items: [[{ text: "a" }, { list: "bullets", items: [[{ text: "b" }, { list: "bullets", items: [[{ text: "c" }]] }]] }]] }]],
])("keeps %s in place", (_name, source, expected) => { expect(drawn(body(source))).toEqual(expected); });

it.each([
  ["a file by its name", "See [`client.ts`](/work/app/client.ts:42) and [notes](<docs/my notes.md>).", "See <code class=\"file-ref\" data-file=\"/work/app/client.ts\" data-line=\"42\">client.ts</code> and <code class=\"file-ref\" data-file=\"docs/my notes.md\">notes</code>."],
  ["a link’s words without their marks", "[`a.ts`](https://example.com/a \"Title\")", "<a href=\"https://example.com/a\" rel=\"noreferrer noopener\">a.ts<span> · example.com</span></a>"],
  ["an address with parentheses", "[x](https://example.com/a_(b))", "<a href=\"https://example.com/a_(b)\" rel=\"noreferrer noopener\">x<span> · example.com</span></a>"],
  ["escaped marks as typed", "2 \\* 3 \\_ \\`x\\`", "2 * 3 _ `x`"],
  ["emphasis inside bold", "**Do *not* stop**", "<strong>Do <em>not</em> stop</strong>"],
  ["names with underscores", "a__b__c and __snake_case__", "a__b__c and <strong>snake_case</strong>"],
  ["sums", "2 * 3 * 4 and a ** b ** c", "2 * 3 * 4 and a ** b ** c"],
  ["a line break in one line", "one<br>two", "one<br>two"],
])("shows %s", (_name, source, html) => { expect(body(source).innerHTML).toBe("<p>" + html + "</p>"); });

it("leaves an address no link may open as it was written", () => {
  for (const source of ["[x](javascript:alert(1))", "[x](http://example.com/a.png)", "[x](//example.com/a.ts)", "[x](data:text/html,a.b)"]) {
    expect(body(source).innerHTML).toBe("<p>" + source + "</p>");
  }
});

it("matches a picture to the place its message wrote, however the address is spelled", async () => {
  const { embeds } = await import("../apps/ios/pictures");
  const at = source => ({ message: "m", ref: new Uint8Array(16), key: "k", source });
  for (const [wrote, source, same] of [
    ["/work/a b.png", "file:///work/a%20b.png", true], ["/work/a%20b.png", "file:///work/a%20b.png", true],
    ["file:///work/a.png", "file:///work/a.png", true], ["file://localhost/work/a.png", "file:///work/a.png", true],
    ["C:\\shots\\a.png", "file:///C:/shots/a.png", true], ["./shots/a.png", "file:///work/shots/a.png", true],
    ["../shots/a.png", "file:///work/shots/a.png", true], ["~/shots/a.png", "file:///Users/me/shots/a.png", true],
    ["/work/50%.png", "file:///work/50%25.png", true], ["shots/a.png:3", "file:///work/shots/a.png", false],
    ["/other/a.png", "file:///work/other/a.png", false], ["a.png", "file:///work/ba.png", false],
    ["https://example.com/a.png", "file:///work/a.png", false], ["/work/a.png", undefined, false],
  ]) expect(embeds(wrote, at(source)), wrote + " → " + source).toBe(same);
});

it("shows a Codex file citation as its file name", () => {
  const text = 'Report: :codex-file-citation{path="/work/out/play test_1.pdf" purpose="output"}';
  expect(body(text).textContent).toBe("Report: play test_1.pdf");
});

it("shows a Codex follow-up as its label", () => {
  const text = 'Next: :codex-followup[Format `Sheet1`]{prompt="Format the sheet"}';
  expect(body(text).textContent).toBe("Next: Format Sheet1");
});
