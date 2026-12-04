import "@testing-library/jest-dom/vitest";
import { appendAssistantText, assistantTextStream } from "../../../lib/assistant-text-stream";
import { StrictMode } from "react";
import { MarkdownStreamContext, MarkdownTextBlock } from "../MarkdownTextBlock";
import { setLiteralTailLength } from "../markdown-text-origin";
import ReactMarkdown, { type ExtraProps } from "react-markdown";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { ThreadMarkdown as ProductionThreadMarkdown } from "../ThreadMarkdown";
import * as markdownAnchors from "../markdown-anchors";
import * as markdownDirection from "../markdown-direction";
import * as tableModel from "../table-sticky-model";
import * as threadLinks from "../../../lib/thread-links";
import { MarkdownRenderingOptionsProvider, useIncrementalMarkdownRenderer } from "../../../lib/markdown-rendering-options";
import { advanceIncrementalParse, type AdvanceOptions, type IncrementalParseState } from "@ai-markdown/engine";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { remarkPullRequestReferences } from "../remark-pull-request-references";
import { remarkTableProfile } from "../remark-table-profile";
import {
  markdownRemarkRehypeOptions,
  rehypeMarkdownHtml,
  remarkDetailsBlocks,
} from "../markdown-html-sanitize";
import { cloneMarkdownForComparison } from "./markdown-markup";
import { ensureSyntaxLanguage } from "../syntax-highlight";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";

vi.mock("hast-util-to-jsx-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("hast-util-to-jsx-runtime")>();
  return { ...actual, toJsxRuntime: vi.fn(actual.toJsxRuntime) };
});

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
  // Grammar loading is module-global and asynchronous. Load the fixtures'
  // fence language (TypeScript) first so no case depends on whether an
  // earlier case's load has landed; add any new fence language here too.
  // A warm grammar is also the stricter case: a freshly mounted block then
  // highlights synchronously, while a block that grew while mounted waits
  // for the streaming debounce.
  await expect(ensureSyntaxLanguage("typescript")).resolves.toBe(true);
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  baseline.enabled = false;
  vi.clearAllMocks();
});

const fixtures = {
  prose: "First **complete** paragraph.\n\nSecond with `code` and #42.\n\nThird paragraph.\n\n",
  references: "[Known]: https://example.com/a\n\nFirst [known].\n\nLater [missing].\n\n[missing]: https://example.com/b\n\nLast [known].\n\n",
  containers: "Intro.\n\n3. First\n\n   - Nested\n\n     continuation\n\n   - Next\n\n> quote\n>\n> paragraph\n\nEnd.\n\n",
  tables: "Intro.\n\n| Name | Value | Notes |\n| --- | :---: | ---: |\n| A | **bold** | 1 |\n| B | [link](https://example.com) | 2 |\n\nEnd.\n\n",
  fences: "Intro.\n\n```ts\n// [not a ref]\n\nconst text = '**literal**';\n```\n\nEnd.\n\n",
  html: "Intro.\n\n<div>\n\ninside\n\n</div>\n\n<script>bad()</script>\n\n[unsafe](javascript:bad)\n\nEnd.\n\n",
  footnotes: "Intro.\n\nA note[^a].\n\n[^a]: First\n\n    continuation\n\nAnother[^b].\n\n[^b]: Second\n\nEnd.\n\n",
  anchors: "See [Setup](#setup) and [Second](#setup-1).\n\n## Setup\n\nFirst body.\n\n## Setup\n\nSecond body.\n\n",
  tasks: "Intro.\n\n- [x] first\n\n- [ ] second\n\nEnd.\n\n",
  multiDigitList: "Intro.\n\n1. One\n2. Two\n3. Three\n4. Four\n5. Five\n6. Six\n7. Seven\n8. Eight\n9. Nine\n10. Ten\n\n99. Ninety-nine\n100. Hundred\n\nEnd.\n\n",
  inline: "Intro.\n\nA **strong _nested_** span and ~~strike~~, ~literal~, \\*escaped*.\n\nA [link](https://example.com/a?q=1&b=2) and ![image](https://example.com/a.png).\n\nEnd.\n\n",
  headings: "Intro.\n\nSetext\n---\n\n# ATX\n\n---\n\n    indented code\n\n    continued\n\nEnd.\n\n",
  proseUrls: "请看https://example.com/docs，然后继续。\n\n**文档：https://example.com/a_(b)**。\n\n> 引用（https://example.com/x）。\n\n| 链接 | 说明 |\n| --- | --- |\n| https://example.com/t，好 | 表格 |\n\n好，www.example.com。\n\n",
  rtl: "# عنوان رئيسي\n\nاستخدم `pnpm test` للتحقق.[^ar]\n\n> اقتباس عربي\n>\n> فقرة ثانية\n\n- [x] مهمة أولى\n\n- [ ] مهمة ثانية\n\n- ```ts\n  const x = 1;\n  ```\n  شرح عربي بعد الكود\n\n| المعرّف | الحالة |\n| --- | --- |\n| 1 | جاهز |\n\n[^ar]: نص الحاشية.\n\n",
};

// The oracle streams the same cuts through the original renderer, so both trees
// share one mount history and differ only in the renderer. A fresh baseline
// mount is not an oracle: a code block that grew while mounted defers
// highlighting to the streaming debounce, while a fresh mount of the same text
// highlights at once when its grammar is warm.
function streamAgainstOriginalRenderer() {
  baseline.enabled = false;
  const actual = render(<StrictMode><ThreadMarkdown text="" /></StrictMode>);
  baseline.enabled = true;
  const expected = render(<StrictMode><ThreadMarkdown text="" /></StrictMode>);
  let previous = "";
  const stream = (content: string, label: string) => {
    baseline.enabled = false;
    const incrementalRenders = baseline.incrementalRenders;
    actual.rerender(<StrictMode><ThreadMarkdown text={content} /></StrictMode>);
    // Without this, a renderer that never became ready would compare the
    // original renderer with itself and pass.
    if (content !== previous) expect(baseline.incrementalRenders, `${label}: incremental render`).toBeGreaterThan(incrementalRenders);
    previous = content;
    baseline.enabled = true;
    expected.rerender(<StrictMode><ThreadMarkdown text={content} /></StrictMode>);
    expect(cloneMarkdownForComparison(actual.container).innerHTML, label)
      .toBe(cloneMarkdownForComparison(expected.container).innerHTML);
  };
  return { actual, stream };
}

it.each(Object.entries(fixtures))("matches the original production renderer at streaming cuts: %s", (_name, text) => {
  const { stream } = streamAgainstOriginalRenderer();
  const cuts = [...new Set([1, ...Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => Math.min((i + 1) * 7, text.length))])];
  for (const end of cuts) stream(text.slice(0, end), `cut ${end}`);
  // A replacement or truncation must discard the old append lineage.
  for (const content of ["Replacement\n\n", "Short", text]) stream(content, `replace with ${JSON.stringify(content.slice(0, 16))}`);
});

it("compares a fenced block that grew while mounted with its grammar warm", () => {
  // CI counterexample: rtl at cut 133, after the fences case had warmed the
  // TypeScript grammar. The fence opens at cut 119 and grows through 133.
  const { actual, stream } = streamAgainstOriginalRenderer();
  for (const end of [112, 119, 126, 133]) stream(fixtures.rtl.slice(0, end), `cut ${end}`);
  const highlightedToken = "code.language-ts span[style]";
  expect(actual.container.querySelector(highlightedToken)).toBeNull();
  const fresh = render(<ThreadMarkdown text={fixtures.rtl.slice(0, 133)} />);
  expect(fresh.container.querySelector(highlightedToken)).not.toBeNull();
});

it("keeps completed production block nodes mounted without rebuilding their JSX", () => {
  const paragraph = "Complete **paragraph**.\n\n";
  const actual = render(<ThreadMarkdown text={paragraph} />);
  const first = actual.container.querySelector("p");
  for (let i = 2; i <= 64; i += 1) actual.rerender(<ThreadMarkdown text={paragraph.repeat(i)} />);
  expect(actual.container.querySelector("p")).toBe(first);
  // A new paragraph and its separator may render; frozen paragraphs do not.
  expect(vi.mocked(toJsxRuntime).mock.calls.length).toBeLessThanOrEqual(128);
});

it.each([16, 32, 64])("measures source work and AST equivalence for %i appends", (chunks) => {
  let characters = 0;
  const observe = () => (_tree: unknown, file: { value: unknown }) => {
    characters += String(file.value).length;
  };
  const plugins: AdvanceOptions["remarkPlugins"] = [remarkBreaks, [remarkGfm, { singleTilde: false }], remarkPullRequestReferences, remarkTableProfile, observe];
  const options: AdvanceOptions = { remarkPlugins: plugins, rehypePlugins: [], remarkRehypeOptions: undefined, depsKey: [plugins],
    defListEnabled: false, gfmTaskListItems: true, mathFlow: false };
  let state: IncrementalParseState | null = null;
  const chunk = "A complete **paragraph** with `code`.\n\n";
  let incrementalFrames = 0;
  for (let i = 1; i <= chunks; i += 1) {
    const content = chunk.repeat(i);
    const result = advanceIncrementalParse(state, content, options);
    const measured = characters;
    const full = advanceIncrementalParse(null, content, options);
    characters = measured;
    expect(result.mdast).toEqual(full.mdast);
    expect(result.hast).toEqual(full.hast);
    state = result.nextState;
    if (result.usedIncremental) incrementalFrames += 1;
  }
  expect(incrementalFrames).toBe(chunks - 1);
  expect(characters).toBeLessThanOrEqual(chunk.length * chunks * 2);
});

it("matches full math parsing across flow-math cuts and parser configuration changes", () => {
  const prosePlugins: AdvanceOptions["remarkPlugins"] = [remarkBreaks, [remarkGfm, { singleTilde: false }], remarkTableProfile];
  const mathPlugins: AdvanceOptions["remarkPlugins"] = [[remarkMath, { singleDollarTextMath: false }], ...prosePlugins];
  const rehypePlugins: AdvanceOptions["rehypePlugins"] = [[rehypeKatex, { maxExpand: 1000, maxSize: 20, trust: false }]];
  const prose = "Intro.\n\n";
  const content = prose + String.raw`$$
\gdef\fixture{x}
$$

$$
\fixture + \frac{a}{b}
$$

End.

`;
  let state: IncrementalParseState | null = null;
  const plainOptions: AdvanceOptions = {
    remarkPlugins: prosePlugins, rehypePlugins: [], remarkRehypeOptions: undefined,
    depsKey: [prosePlugins], defListEnabled: false, gfmTaskListItems: true, mathFlow: false,
  };
  state = advanceIncrementalParse(null, prose, plainOptions).nextState;
  const options: AdvanceOptions = {
    ...plainOptions, remarkPlugins: mathPlugins, rehypePlugins, depsKey: [mathPlugins, rehypePlugins], mathFlow: true,
  };
  for (let end = prose.length; end <= content.length; end += 1) {
    const text = content.slice(0, end);
    const result = advanceIncrementalParse(state, text, options);
    const full = advanceIncrementalParse(null, text, options);
    expect(result.mdast, `cut ${end}`).toEqual(full.mdast);
    expect(result.hast, `cut ${end}`).toEqual(full.hast);
    state = result.nextState;
  }
  const disabled = advanceIncrementalParse(state, content, plainOptions);
  expect(disabled.usedIncremental).toBe(false);
  expect(disabled.hast).toEqual(advanceIncrementalParse(null, content, plainOptions).hast);
});

it("does not re-render frozen fragment links or ordered lists while subsequent paragraphs stream", () => {
  const fragmentSpy = vi.spyOn(markdownAnchors, "isSafeMarkdownFragmentUrl");
  const gutterSpy = vi.spyOn(markdownAnchors, "orderedListGutter");
  try {
    const linkCount = 32;
    const streamChunks = 32;
    const prefix =
      "## Target\n\n"
      + "9. Nine\n10. Ten\n\n"
      + Array.from({ length: linkCount }, (_, i) => `Paragraph ${i} with [jump ${i}](#target).\n\n`).join("");

    const view = render(<ThreadMarkdown text={prefix} />);
    const firstLink = view.container.querySelector("a[href='#target']");
    const fragmentCallsAfterPrefix = fragmentSpy.mock.calls.length;
    const gutterCallsAfterPrefix = gutterSpy.mock.calls.length;

    let content = prefix;
    for (let chunk = 0; chunk < streamChunks; chunk += 1) {
      content += `Streaming ordinary paragraph ${chunk} without links.\n\n`;
      view.rerender(<ThreadMarkdown text={content} />);
    }

    // Pre-fix MarkdownAnchor subscribed to MarkdownRenderContext and re-rendered
    // all L frozen fragment links on every chunk (32 x 32 = 1,024 calls).
    expect(fragmentSpy.mock.calls.length - fragmentCallsAfterPrefix).toBe(0);
    expect(gutterSpy.mock.calls.length - gutterCallsAfterPrefix).toBe(0);
    expect(view.container.querySelector("a[href='#target']")).toBe(firstLink);
  } finally {
    fragmentSpy.mockRestore();
    gutterSpy.mockRestore();
  }
});

it("does not re-render frozen code, external links, blockquotes or tables while subsequent paragraphs stream", () => {
  // Pre-fix, every MarkdownRenderContext consumer re-rendered on every chunk:
  // 2 x prefix paragraphs x chunks renders of frozen code spans and links.
  const spies = {
    codeAndLinks: vi.spyOn(threadLinks, "useThreadLinks"),
    blockquotesAndLists: vi.spyOn(markdownDirection, "resolveMarkdownContainerDirection"),
    tables: vi.spyOn(tableModel, "parsePinFirstColumnRecommendation"),
  };
  try {
    const prefix =
      "> Quoted with `code`.\n\n"
      + "| A | B |\n| --- | --- |\n| `x` | [ext](https://example.com/t) |\n\n"
      + "- item with `code`\n\n"
      + Array.from({ length: 16 }, (_, i) => `Paragraph ${i} with \`code ${i}\` and [ext ${i}](https://example.com/${i}).\n\n`).join("");
    const view = render(<ThreadMarkdown text={prefix} />);
    const afterPrefix = Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length]));
    // The counters must observe the prefix, or a zero below proves nothing.
    for (const count of Object.values(afterPrefix)) expect(count).toBeGreaterThan(0);

    let content = prefix;
    for (let chunk = 0; chunk < 16; chunk += 1) {
      content += `Streaming ordinary paragraph ${chunk}.\n\n`;
      view.rerender(<ThreadMarkdown text={content} />);
    }
    expect(Object.fromEntries(Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length - afterPrefix[name]!])))
      .toEqual({ codeAndLinks: 0, blockquotesAndLists: 0, tables: 0 });
  } finally {
    for (const spy of Object.values(spies)) spy.mockRestore();
  }
});

it.each([
  [
    "headings and fragment links",
    (i: number) => `## Section ${i}\n\nSee [Section ${i}](#section-${i}).\n\n`,
  ],
  [
    "GFM task lists",
    (i: number) => `Batch ${i}:\n\n- [x] Done ${i}\n- [ ] Todo ${i}\n\n`,
  ],
  [
    "separate multi-digit ordered lists",
    (i: number) => `List ${i}:\n\n9. Nine\n10. Ten\n\n`,
  ],
] as const)("keeps incremental parsing linear for streaming %s", (_label, makeChunk) => {
  let characters = 0;
  const observe = () => (_tree: unknown, file: { value: unknown }) => {
    characters += String(file.value).length;
  };
  const plugins: AdvanceOptions["remarkPlugins"] = [
    remarkBreaks,
    [remarkGfm, { singleTilde: false }],
    remarkPullRequestReferences,
    remarkTableProfile,
    observe,
  ];
  const options: AdvanceOptions = {
    remarkPlugins: plugins,
    rehypePlugins: [],
    remarkRehypeOptions: undefined,
    depsKey: [plugins],
    defListEnabled: false,
    gfmTaskListItems: true,
    mathFlow: false,
  };
  const chunks = 32;
  let state: IncrementalParseState | null = null;
  let content = "";
  let incrementalFrames = 0;
  for (let i = 0; i < chunks; i += 1) {
    content += makeChunk(i);
    const result = advanceIncrementalParse(state, content, options);
    state = result.nextState;
    if (result.usedIncremental) {
      incrementalFrames += 1;
    }
  }
  expect(incrementalFrames).toBe(chunks - 1);
  expect(characters).toBeLessThanOrEqual(content.length * 2);
});

it("streams collapsible details sections with nested markdown tables and strips unsafe HTML", () => {
  const chunks = [
    "Intro paragraph.\n\n<details>\n<summary>Language breakdown</summary>\n\n",
    "| Language | SLOC |\n| --- | ---: |\n| TypeScript | 266,641 |\n",
    "| TSX | 117,840 |\n\n</details>\n\n<script>alert(1)</script>Done.",
  ];
  let content = chunks[0]!;
  const view = render(<ThreadMarkdown text={content} />);
  for (let i = 1; i < chunks.length; i += 1) {
    content += chunks[i]!;
    view.rerender(<ThreadMarkdown text={content} />);
  }

  const details = view.container.querySelector("details.thread-markdown__details");
  expect(details).not.toBeNull();
  expect(details?.querySelector("summary.thread-markdown__summary")?.textContent).toBe(
    "Language breakdown"
  );
  const table = details?.querySelector("table.thread-markdown__table");
  expect(table).not.toBeNull();
  expect(table?.textContent).toContain("TypeScript");
  expect(table?.textContent).toContain("117,840");
  expect(view.container.querySelector("script")).toBeNull();
  expect(view.container.textContent).toContain("Done.");
});

it("maintains incremental and full-render parity across many balanced HTML blocks and oversized single blocks", () => {
  // 260 balanced blocks x 2 raw tags each = 520 cumulative raw nodes (> 500),
  // plus one oversized single block (> 500 raw nodes in one paragraph).
  const balancedBlock = "<em>ok</em>\n\n";
  const oversizedSingleBlock = `${"<em>raw</em>".repeat(300)}\n\n`;
  const chunks = [
    balancedBlock.repeat(130),
    balancedBlock.repeat(130),
    oversizedSingleBlock,
  ];

  // Stream through IncrementalMarkdown.
  let streamed = chunks[0]!;
  const incrementalView = render(<ThreadMarkdown text={streamed} />);
  for (let i = 1; i < chunks.length; i += 1) {
    streamed += chunks[i]!;
    incrementalView.rerender(<ThreadMarkdown text={streamed} />);
  }

  // Render the complete document through full ReactMarkdown.
  baseline.enabled = true;
  let fullView: ReturnType<typeof render>;
  try {
    fullView = render(<ThreadMarkdown text={streamed} />);
  } finally {
    baseline.enabled = false;
  }

  expect(incrementalView.container.querySelectorAll("em")).toHaveLength(260);
  expect(fullView.container.querySelectorAll("em")).toHaveLength(260);
  expect(incrementalView.container.textContent).toContain("<em>raw</em>");
  expect(fullView.container.textContent).toContain("<em>raw</em>");
  expect(incrementalView.container.innerHTML).toBe(fullView.container.innerHTML);
});

it("keeps incremental parsing linear and skips re-rendering frozen details blocks during streaming", () => {
  let characters = 0;
  const observe = () => (_tree: unknown, file: { value: unknown }) => {
    characters += String(file.value).length;
  };
  const plugins: AdvanceOptions["remarkPlugins"] = [
    remarkBreaks,
    [remarkGfm, { singleTilde: false }],
    remarkPullRequestReferences,
    remarkTableProfile,
    remarkDetailsBlocks,
    observe,
  ];
  const rehypePlugins: AdvanceOptions["rehypePlugins"] = [
    [rehypeMarkdownHtml, { allowHtml: true, documentId: "fixture" }],
  ];
  const options: AdvanceOptions = {
    remarkPlugins: plugins,
    rehypePlugins,
    remarkRehypeOptions: markdownRemarkRehypeOptions,
    depsKey: [plugins, rehypePlugins, markdownRemarkRehypeOptions],
    defListEnabled: false,
    gfmTaskListItems: true,
    mathFlow: false,
  };
  const chunks = 32;
  let state: IncrementalParseState | null = null;
  let content = "";
  let incrementalFrames = 0;
  for (let i = 0; i < chunks; i += 1) {
    content += `<details>\n<summary>Section ${i}</summary>\n\n| K | V |\n| --- | ---: |\n| item-${i} | ${i} |\n\n</details>\n\n`;
    const result = advanceIncrementalParse(state, content, options);
    state = result.nextState;
    if (result.usedIncremental) {
      incrementalFrames += 1;
    }
  }
  // Pre-fix, multi-block <details> collapsed 3 MDAST nodes into 1 HAST node,
  // breaking alignPrefixCut (0/31 incremental frames and O(n^2) reparses).
  expect(incrementalFrames).toBe(chunks - 1);
  expect(characters).toBeLessThanOrEqual(content.length * 2);

  const spy = vi.spyOn(markdownDirection, "resolveMarkdownContainerDirection");
  try {
    const prefix = Array.from(
      { length: 16 },
      (_, i) => `<details>\n<summary>Section ${i}</summary>\n\nBody ${i}.\n\n</details>\n\n`,
    ).join("");
    const view = render(<ThreadMarkdown text={prefix} />);
    const afterPrefix = spy.mock.calls.length;
    expect(afterPrefix).toBeGreaterThan(0);

    let streamed = prefix;
    for (let chunk = 0; chunk < 16; chunk += 1) {
      streamed += `Ordinary streaming paragraph ${chunk}.\n\n`;
      view.rerender(<ThreadMarkdown text={streamed} />);
    }
    expect(spy.mock.calls.length - afterPrefix).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

it("preserves the source origin of a growing text node after splicing frozen Markdown blocks", () => {
  const message = { id: "live", type: "message", role: "assistant" } as const;
  let pending = appendAssistantText(message, undefined, "First block.\n\nSecond block.\n\n**bold** tail");
  const draw = () => (
    <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
      <ProductionThreadMarkdown text={pending.text} stream={assistantTextStream(pending)} />
    </MarkdownRenderingOptionsProvider>
  );
  const view = render(draw());
  const tail = view.container.querySelector("p:last-child")!.lastChild!;
  const append = vi.spyOn(tail as Text, "appendData");
  for (let i = 1; i <= 4; i++) {
    pending = appendAssistantText(message, pending, " growing");
    view.rerender(draw());
    expect(tail.textContent).toBe(" tail" + " growing".repeat(i));
    expect(append).toHaveBeenCalledTimes(i);
    expect(append).toHaveBeenLastCalledWith(" growing");
  }
  const shared = pending;
  pending = appendAssistantText(message, shared, " left");
  view.rerender(draw());
  pending = appendAssistantText(message, shared, " replacement");
  view.rerender(draw());
  expect(tail.textContent).toBe(" tail" + " growing".repeat(4) + " replacement");
  expect(append).toHaveBeenCalledTimes(5);
});

it.each([false, true])("matches a fresh render when appended prose splits into an autolink (incremental=%s)", incrementalEnabled => {
  const entry = { id: "live", type: "message", role: "assistant" } as const;
  let pending = appendAssistantText(entry, undefined, "**b**(");
  const draw = () => (
    <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled={incrementalEnabled}>
      <ProductionThreadMarkdown text={pending.text} stream={assistantTextStream(pending)} />
    </MarkdownRenderingOptionsProvider>
  );
  const view = render(draw());
  for (const delta of ["https", "://example.com)", " next"]) {
    pending = appendAssistantText(entry, pending, delta);
    view.rerender(draw());
    const reference = render(<ProductionThreadMarkdown text={pending.text} />);
    expect(view.container.querySelector("p")?.innerHTML).toBe(reference.container.querySelector("p")?.innerHTML);
    reference.unmount();
  }
});

it("replaces a transformed prefix when the same literal source suffix keeps growing", () => {
  const lineage = {};
  function block(transformed: string, literal: string) {
    const offset = 10 + literal.length;
    const node: NonNullable<ExtraProps["node"]> = {
      type: "element", tagName: "p", properties: {}, children: [],
      position: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: offset + 1, offset } },
    };
    setLiteralTailLength(node, literal.length);
    return <MarkdownStreamContext.Provider value={lineage}>
      <MarkdownTextBlock tag="p" node={node}>{transformed + literal}</MarkdownTextBlock>
    </MarkdownStreamContext.Provider>;
  }
  const view = render(block("🔴 ", "word"));
  const node = view.container.querySelector("p")!.firstChild!;
  view.rerender(block("🔴 ", "words"));
  view.rerender(block("🔵 ", "words!"));
  expect(node.textContent).toBe("🔵 words!");
});
