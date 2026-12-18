import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { StrictMode } from "react";
import ReactMarkdown from "react-markdown";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { ThreadMarkdown as ProductionThreadMarkdown } from "../ThreadMarkdown";
import { ensureSyntaxLanguage } from "../syntax-highlight";
import { loadEmojiCatalog } from "../../../lib/emoji-shortcodes";
import { MarkdownRenderingOptionsProvider, useIncrementalMarkdownRenderer } from "../../../lib/markdown-rendering-options";
import { cloneMarkdownForComparison } from "./markdown-markup";

const baseline = vi.hoisted(() => ({ enabled: false, incrementalRenders: 0 }));
vi.mock("../IncrementalMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../IncrementalMarkdown")>();
  return {
    IncrementalMarkdown: (props: Parameters<typeof actual.IncrementalMarkdown>[0]) => {
      if (!baseline.enabled) baseline.incrementalRenders += 1;
      const { mathFlow: _mathFlow, ...markdownProps } = props;
      return baseline.enabled ? <ReactMarkdown {...markdownProps} /> : <actual.IncrementalMarkdown {...props} />;
    },
  };
});

function ThreadMarkdown(props: { text: string }) {
  return <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
    <ProductionThreadMarkdown {...props} />
  </MarkdownRenderingOptionsProvider>;
}

beforeAll(async () => {
  function Readiness() {
    return useIncrementalMarkdownRenderer() ? "ready" : "loading";
  }
  const view = render(<MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
    <Readiness />
  </MarkdownRenderingOptionsProvider>);
  await waitFor(() => expect(view.container.textContent).toBe("ready"));
  cleanup();
  // Module-global caches load asynchronously. Warm every one the generator
  // can reach so no run depends on whether an earlier run's load has landed.
  for (const language of ["typescript", "python", "json"] as const) {
    await expect(ensureSyntaxLanguage(language)).resolves.toBe(true);
  }
  await loadEmojiCatalog();
});

afterEach(() => {
  cleanup();
  baseline.enabled = false;
});

// What a reader sees, independent of update history. Highlighting is the one
// designed difference between a streamed and a freshly mounted message: a
// block that grew while mounted waits for the streaming debounce. Attribute
// order only records when React set each attribute.
function visibleMarkup(container: HTMLElement): string {
  const clone = cloneMarkdownForComparison(container);
  for (const token of clone.querySelectorAll("code span[style]")) token.replaceWith(...token.childNodes);
  clone.normalize();
  for (const element of clone.querySelectorAll("*")) {
    const attributes = [...element.attributes].map(({ name, value }) => [name, value] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [name] of attributes) element.removeAttribute(name);
    for (const [name, value] of attributes) element.setAttribute(name, value);
  }
  return clone.innerHTML;
}

const word = fc.constantFrom("alpha", "beta", "gamma", "عربي", "delta");
const inline = fc.oneof(
  word,
  word.map((w) => `\`${w}\``),
  word.map((w) => `**${w}**`),
  word.map((w) => `<em>${w}</em>`),
  word.map((w) => `<kbd>${w}</kbd>`),
  word.map((w) => `[${w}](https://example.com/${w})`),
  fc.constant("https://example.com/bare"),
  fc.constantFrom(":rocket:", ":+1:", ":not_an_emoji:"),
  fc.constant("#12"),
  fc.constant("[^n]"),
  fc.constant("[ref][r]"),
);
const sentence = fc.array(inline, { minLength: 1, maxLength: 5 }).map((parts) => parts.join(" "));
const fence = fc.tuple(fc.constantFrom("ts", "python", "json", ""), fc.array(word, { minLength: 1, maxLength: 3 }))
  .map(([language, lines]) => `\`\`\`${language}\nconst ${lines.join(" = ")};\n\`\`\``);
const block = fc.oneof(
  sentence.map((text) => `${text}\n\n`),
  sentence.map((text) => `## ${text}\n\n`),
  sentence.map((text) => `> ${text}\n>\n> ${text}\n\n`),
  fence.map((code) => `${code}\n\n`),
  fc.array(fc.tuple(fc.constantFrom("- ", "- [x] ", "1. "), sentence), { minLength: 1, maxLength: 3 })
    .map((items) => items.map(([marker, text]) => `${marker}${text}\n`).join("") + "\n"),
  fence.map((code) => `- item\n\n  ${code.replace(/\n/g, "\n  ")}\n\n`),
  fc.tuple(sentence, sentence).map(([a, b]) => `| A | B |\n| --- | --- |\n| ${a} | ${b} |\n\n`),
  fc.tuple(fc.boolean(), sentence, sentence).map(([open, sum, body]) =>
    `<details${open ? " open" : ""}>\n<summary>${sum}</summary>\n\n${body}\n\n</details>\n\n`,
  ),
  fc.constant("[^n]: A footnote.\n\n"),
  fc.constant("[r]: https://example.com/r\n\n"),
  fc.constant("---\n\n"),
);

type Step = { kind: "append"; size: number } | { kind: "truncate"; keep: number } | { kind: "reload" };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: 1, max: 40 }).map((size) => ({ kind: "append" as const, size })) },
  { weight: 1, arbitrary: fc.double({ min: 0.1, max: 0.9, noNaN: true }).map((f) => ({ kind: "truncate" as const, keep: f })) },
  { weight: 2, arbitrary: fc.constant({ kind: "reload" as const }) },
);
type Scenario = [document: string[], steps: Step[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.array(block, { minLength: 2, maxLength: 7 }),
  fc.array(step, { minLength: 4, maxLength: 24, size: "max" }),
);

function expectFootnoteLabels(container: HTMLElement, label: string) {
  const heading = container.querySelector("section[data-footnotes] > h2[id]");
  for (const reference of container.querySelectorAll("a[data-footnote-ref]")) {
    const descriptionId = reference.getAttribute("aria-describedby");
    expect(descriptionId, label).toBeTruthy();
    expect(heading, label).toHaveAttribute("id", descriptionId);
    expect(container.ownerDocument.getElementById(descriptionId!), label).toBe(heading);
  }
  return heading?.id;
}

function replay([blocks, steps]: Scenario) {
  const document = blocks.join("");
  baseline.enabled = false;
  const actual = render(<StrictMode><ThreadMarkdown text="" /></StrictMode>);
  baseline.enabled = true;
  const original = render(<StrictMode><ThreadMarkdown text="" /></StrictMode>);
  let shown = "";
  let streamedFootnoteLabelId: string | undefined;
  const show = (content: string, label: string) => {
    const changed = content !== shown;
    shown = content;
    baseline.enabled = false;
    const incrementalRenders = baseline.incrementalRenders;
    actual.rerender(<StrictMode><ThreadMarkdown text={content} /></StrictMode>);
    if (changed) expect(baseline.incrementalRenders, `${label}: incremental render`).toBeGreaterThan(incrementalRenders);
    baseline.enabled = true;
    original.rerender(<StrictMode><ThreadMarkdown text={content} /></StrictMode>);
    // Same mount history, different renderer.
    expect(cloneMarkdownForComparison(actual.container).innerHTML, `${label}: original renderer`)
      .toBe(cloneMarkdownForComparison(original.container).innerHTML);
    const footnoteLabelId = expectFootnoteLabels(actual.container, `${label}: incremental renderer`);
    if (footnoteLabelId) {
      streamedFootnoteLabelId ??= footnoteLabelId;
      expect(footnoteLabelId, label).toBe(streamedFootnoteLabelId);
    }
    expectFootnoteLabels(original.container, `${label}: original renderer`);
  };
  const reload = (label: string) => {
    baseline.enabled = false;
    const incrementalRenders = baseline.incrementalRenders;
    const fresh = render(<ThreadMarkdown text={shown} />);
    try {
      if (shown) expect(baseline.incrementalRenders, `${label}: incremental reload`).toBeGreaterThan(incrementalRenders);
      // A streamed message must look like the same message after a reload.
      expect(visibleMarkup(actual.container), `${label}: reload`).toBe(visibleMarkup(fresh.container));
      expectFootnoteLabels(fresh.container, `${label}: reload`);
    } finally {
      fresh.unmount();
    }
  };
  let end = 0;
  try {
  for (const [index, current] of steps.entries()) {
    if (current.kind === "append") {
      end = Math.min(document.length, end + current.size);
      show(document.slice(0, end), `step ${index} append to ${end}`);
    } else if (current.kind === "truncate") {
      end = Math.floor(end * current.keep);
      show(document.slice(0, end), `step ${index} truncate to ${end}`);
    } else {
      reload(`step ${index}`);
    }
  }
  show(document, "complete");
  reload("complete");
  } finally {
    actual.unmount();
    original.unmount();
  }
}

it("reads a frozen blockquote's footnote source from the text it was parsed from", () => {
  // Shrunk counterexample against a MarkdownRenderContext whose source never
  // advanced past the first chunk: the blockquote rendered with a stale source.
  replay([["> [^n]\n>\n> [^n]\n\n", "---\n\n", "[^n]: A footnote.\n\n"], [
    { kind: "append", size: 1 },
    { kind: "append", size: 1 },
    { kind: "append", size: 1 },
    { kind: "append", size: 1 },
  ]]);
});

it("keeps frozen footnote references linked to the label while details stream in", () => {
  // The open details block invokes HTML sanitization after the first footnote
  // reference has frozen. Closing the details block folds it into Markdown.
  replay([
    [
      "[^n]: A footnote.\n\n",
      "[^n] alpha\n\n",
      "- item\n\n  ```ts\n  const alpha;\n  ```\n\n",
      "<details>\n<summary>https://example.com/bare</summary>\n\n[^n]\n\n</details>\n\n",
    ],
    [
      { kind: "append", size: 10 },
      { kind: "append", size: 39 },
      { kind: "reload" },
      { kind: "append", size: 3 },
      { kind: "append", size: 25 },
      { kind: "reload" },
    ],
  ]);
});

it("keeps the footnote section marker stable after a table with inline HTML freezes", () => {
  // The frozen table contains the raw HTML, so the rebuilt footer skips the
  // HTML pass that the original renderer runs on the complete document.
  replay([
    [
      "[^n]: A footnote.\n\n",
      "| A | B |\n| --- | --- |\n| #12 | <em>alpha</em> [^n] |\n\n",
      "```ts\nconst alpha;\n```\n\n",
      "```ts\nconst alpha;\n```\n\n",
    ],
    [
      { kind: "append", size: 23 },
      { kind: "append", size: 29 },
      { kind: "append", size: 4 },
      { kind: "append", size: 18 },
    ],
  ]);
});

it("streams generated Markdown like the original renderer and like a reload", () => {
  fc.assert(fc.property(scenario, replay), { numRuns: 5 });
});
