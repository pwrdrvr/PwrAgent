import { afterEach, expect, it } from "vitest";
import { appStyleRules } from "../../../styles/__tests__/css-style-rules";

/*
 * Oracle: the composer's paragraph gap goes on a top-level block whose
 * previous sibling is a block, as the `block + block` rule it replaced did.
 * A horizontal rule or ProseMirror's gap cursor before a block is not one;
 * `:not(:first-child)` alone gapped the block after each of them. The rule
 * cannot use `block + block`: a `+` with a bare element on its left makes
 * Chromium restyle the siblings after every insertion in the app.
 */

afterEach(() => {
  document.body.replaceChildren();
});

const BLOCKS = new Set(["P", "PRE", "UL", "OL", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);

const selector = (() => {
  const rule = appStyleRules.find((candidate) => candidate.atRules.length === 0
    && candidate.selectors.join(", ").startsWith(".composer-tiptap-input__editor")
    && /margin-top:\s*0\.85em;/.test(candidate.body));
  if (!rule) throw new Error("Expected app.css to define the composer's block gap");
  return rule.selectors.join(", ");
})();

function gapped(markup: string): string[] {
  const editor = document.createElement("div");
  editor.className = "composer-tiptap-input__editor";
  editor.innerHTML = markup;
  document.body.append(editor);
  const children = [...editor.children];
  // Report each child with whether the rule matches it and whether the oracle says it should.
  return children.map((child, index) => {
    const expected = BLOCKS.has(child.tagName) && index > 0 && BLOCKS.has(children[index - 1]!.tagName);
    return `${child.tagName}:${child.matches(selector) === expected ? "ok" : `matches=${child.matches(selector)}`}`;
  });
}

it("gaps each block after a block", () => {
  expect(gapped("<p>a</p><pre>b</pre><ul><li>c</li></ul><h2>d</h2><blockquote>e</blockquote><p>f</p>"))
    .toEqual(["P:ok", "PRE:ok", "UL:ok", "H2:ok", "BLOCKQUOTE:ok", "P:ok"]);
});

it("does not gap the block after a horizontal rule", () => {
  expect(gapped('<p>a</p><hr class="composer-tiptap-input__hr"><p>b</p><pre>c</pre>'))
    .toEqual(["P:ok", "HR:ok", "P:ok", "PRE:ok"]);
});

it("does not gap the block after the gap cursor, at the start or between blocks", () => {
  expect(gapped('<div class="ProseMirror-gapcursor"></div><pre>a</pre><p>b</p><div class="ProseMirror-gapcursor"></div><ul><li>c</li></ul>'))
    .toEqual(["DIV:ok", "PRE:ok", "P:ok", "DIV:ok", "UL:ok"]);
});
