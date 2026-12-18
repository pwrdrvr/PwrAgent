import { fireEvent, render, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderingOptionsProvider } from "../../../lib/markdown-rendering-options";
import { inlineCodeLinkUrl } from "../markdown-url-policy";
import { serializeTableElementToMarkdown } from "../selection-clipboard";
import { ThreadMarkdown } from "../ThreadMarkdown";

// The inline styles every copied table cell carries, so a paste into Gmail,
// Google Docs, or Word keeps its borders in any theme.
const CELL = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
const HEADER = "background-color:#f6f8fa;color:#1f2328;font-weight:600";

const FEATURE_REQUEST = [
  "**Sandbox feature request**",
  "",
  "We want agents to drive sandboxes only through MCP: no local CLI install, no shell calls.",
  "",
  "1. **Hosted MCP endpoint.** Streamable HTTP at `https://mcp.example.com/`:",
  "   - OAuth sign-in on first use.",
  "   - Keep local MCP for people who want it local.",
  "2. **Full lifecycle tools in the MCP, so nothing needs the CLI:**",
  "   - `delete_sandbox` (most important for us);",
  "   - `extend_sandbox` (change the TTL);",
  "3. **Labels on sandboxes and snapshots.** Set them on `create_sandbox`.",
  "4. **Create from the newest snapshot that matches labels.**",
  "",
  "---",
  "",
  "Items 1 and 2 matter most.",
].join("\n");

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  vi.unstubAllGlobals();
});

function textNode(container: HTMLElement, text: string): Text {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent?.includes(text)) {
      return node as Text;
    }
  }
  throw new Error(`No text node contains ${JSON.stringify(text)}`);
}

// Selects from the start of `from` to the end of `to`, or to `endOffset`
// within the node that holds `to`.
function select(
  container: HTMLElement,
  from: string,
  to: string,
  options: { endOffset?: number } = {},
): void {
  const startNode = textNode(container, from);
  const endNode = textNode(container, to);
  const range = document.createRange();
  range.setStart(startNode, startNode.data.indexOf(from));
  range.setEnd(
    endNode,
    options.endOffset ?? endNode.data.indexOf(to) + to.length,
  );
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function copy(container: HTMLElement) {
  const setData = vi.fn();
  const notPrevented = fireEvent.copy(container.querySelector(".thread-markdown")!, {
    clipboardData: { setData },
  });
  const flavor = (type: string) =>
    setData.mock.calls.find(([format]) => format === type)?.[1] as string | undefined;
  return { html: flavor("text/html"), notPrevented, text: flavor("text/plain") };
}

describe("copying a transcript selection", () => {
  it("copies a whole rendered message back to its Markdown", () => {
    const { container } = render(<ThreadMarkdown text={FEATURE_REQUEST} />);
    select(container, "Sandbox feature request", "Items 1 and 2 matter most.");

    const { html, notPrevented, text } = copy(container);

    expect(notPrevented).toBe(false);
    expect(text).toBe(FEATURE_REQUEST);
    expect(html).toContain("<ol>\n<li><strong>Hosted MCP endpoint.</strong>");
    expect(html).toContain("<ul>\n<li>OAuth sign-in on first use.</li>");
    // Copy buttons and other controls do not reach the clipboard.
    expect(html).not.toContain("button");
    expect(html).not.toContain("class=");
  });

  it("copies a code-span URL as code and a labelled code link as a link", () => {
    const markdown = [
      "Issue: `https://linear.app/example-org/issue/ACME-42/slug`",
      "",
      // Uneven padding survives parsing; the link's href is trimmed.
      "Docs: ` https://example.com/docs`",
      "",
      "Read [`the docs`](https://example.com/docs) first.",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);
    select(container, "Issue:", "first.");

    expect(copy(container).text).toBe(markdown);
  });

  it("copies any linked code-span URL back to the code span it was written as", () => {
    const linkedUrl = fc
      .webUrl({ validSchemes: ["https"], withQueryParameters: true, withFragments: true })
      .filter((url) => inlineCodeLinkUrl(url) === url);
    fc.assert(
      fc.property(linkedUrl, (url) => {
        const markdown = `Start \`${url}\` end.`;
        const { container, unmount } = render(<ThreadMarkdown text={markdown} />);
        try {
          expect([...container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([url]);
          select(container, "Start", "end.");
          expect(copy(container).text).toBe(markdown);
        } finally {
          unmount();
        }
      }),
      { numRuns: 5 },
    );
  });

  it("keeps each item's number when the selection starts mid-list", () => {
    const { container } = render(<ThreadMarkdown text={FEATURE_REQUEST} />);
    select(container, "Set them on", "Create from the newest");

    const { html, text } = copy(container);

    expect(text).toBe([
      "3. Set them on `create_sandbox`.",
      "4. **Create from the newest**",
    ].join("\n"));
    expect(html).toMatch(/^<ol start="3">/);
  });

  it("keeps nested bullets under their item", () => {
    const { container } = render(<ThreadMarkdown text={FEATURE_REQUEST} />);
    select(container, "Full lifecycle tools", "(change the TTL);");

    expect(copy(container).text).toBe([
      "2. **Full lifecycle tools in the MCP, so nothing needs the CLI:**",
      "   - `delete_sandbox` (most important for us);",
      "   - `extend_sandbox` (change the TTL);",
    ].join("\n"));
  });

  it("copies words from inside one item without its marker", () => {
    const { container } = render(<ThreadMarkdown text={FEATURE_REQUEST} />);
    select(container, "Labels on sandboxes", "Set them on");

    expect(copy(container).text).toBe(
      "**Labels on sandboxes and snapshots.** Set them on",
    );
  });

  it("drops a block the selection only touches at its start", () => {
    const { container } = render(<ThreadMarkdown text={FEATURE_REQUEST} />);
    // A triple-click selection ends at offset 0 of the next block.
    select(container, "We want agents", "Hosted MCP endpoint.", { endOffset: 0 });

    expect(copy(container).text).toBe(
      "We want agents to drive sandboxes only through MCP: no local CLI install, no shell calls.",
    );
  });

  it("leaves a selection inside one text node to the browser", () => {
    const { container } = render(<ThreadMarkdown text={FEATURE_REQUEST} />);
    select(container, "drive sandboxes", "only through");

    const { notPrevented, text } = copy(container);

    expect(notPrevented).toBe(true);
    expect(text).toBeUndefined();
  });

  it("copies code blocks, quotes, and tables as Markdown", () => {
    const markdown = [
      "Run:",
      "",
      "```sh",
      "pnpm test",
      "```",
      "",
      "> Quoted **note**",
      ">",
      "> - first",
      "> - second",
      "",
      "| Tool | Purpose |",
      "| --- | --- |",
      "| `delete_sandbox` | Clean up |",
      "| `extend_sandbox` | Change TTL |",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);
    select(container, "Run:", "Change TTL");

    expect(copy(container).text).toBe(markdown);
  });

  it("copies a selection across table cells as a table", () => {
    const markdown = [
      "| Tool | Purpose |",
      "| --- | --- |",
      "| `delete_sandbox` | Clean up |",
      "| `extend_sandbox` | Change TTL |",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);
    select(container, "Tool", "Change TTL");

    expect(copy(container).text).toBe(markdown);
  });

  it("keeps a mid-table selection under the table's own headers", () => {
    const markdown = [
      "| Tool | Purpose |",
      "| --- | --- |",
      "| `delete_sandbox` | Clean up |",
      "| `extend_sandbox` | Change TTL |",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);
    select(container, "Clean up", "Change TTL");

    expect(copy(container).text).toBe([
      "| Tool | Purpose |",
      "| --- | --- |",
      "|  | Clean up |",
      "| `extend_sandbox` | Change TTL |",
    ].join("\n"));
  });

  it("copies a Mermaid diagram as its source fence", () => {
    const markdown = [
      "Before",
      "",
      "```mermaid",
      "graph TD; A-->B",
      "```",
      "",
      "After",
    ].join("\n");
    // The diagram renders only once visible; it stays offscreen here.
    vi.stubGlobal("IntersectionObserver", class {
      disconnect() {}
      observe() {}
    });
    const { container } = render(<ThreadMarkdown text={markdown} />);
    // The rendered diagram is an image; the source must not depend on it.
    const diagram = container.querySelector(".mermaid-diagram")!;
    const image = document.createElement("img");
    image.src = "data:image/svg+xml;base64,AAAA";
    image.alt = "Mermaid diagram";
    diagram.append(image);
    select(container, "Before", "After");

    const { html, text } = copy(container);

    expect(text).toBe(markdown);
    expect(html).not.toContain("data:image");
  });

  it("drops a task item the selection only touches at its start", () => {
    const { container } = render(
      <ThreadMarkdown text={"Intro paragraph\n\n- [ ] todo item"} />,
    );
    select(container, "Intro", "todo item", { endOffset: 0 });

    expect(copy(container).text).toBe("Intro paragraph");
  });

  it("preserves GFM column alignments in both text/plain and text/html table copies", () => {
    const markdown = [
      "| Metric | Left | Center | Cost |",
      "| --- | :--- | :---: | ---: |",
      "| Runs | alpha | pass | $1.22 |",
      "| Tokens | beta | warn | 2.97M |",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);
    select(container, "Metric", "2.97M");

    const { html, text } = copy(container);

    expect(text).toBe(markdown);
    expect(html).toBeDefined();

    const parsed = document.createElement("div");
    parsed.innerHTML = html!;
    expect(parsed.querySelector("table")?.getAttribute("style")).toBe("border-collapse:collapse");
    const headerStyles = Array.from(parsed.querySelectorAll("thead th")).map(
      (cell) => cell.getAttribute("style"),
    );
    const bodyStyles = Array.from(parsed.querySelectorAll("tbody tr:first-child td")).map(
      (cell) => cell.getAttribute("style"),
    );
    expect(headerStyles).toEqual([
      `${CELL};${HEADER}`,
      `${CELL};${HEADER};text-align:left`,
      `${CELL};${HEADER};text-align:center`,
      `${CELL};${HEADER};text-align:right`,
    ]);
    expect(bodyStyles).toEqual([
      CELL,
      `${CELL};text-align:left`,
      `${CELL};text-align:center`,
      `${CELL};text-align:right`,
    ]);
  });

  it("preserves GFM column alignments on mid-table selections including empty cells", () => {
    const markdown = [
      "| # | Status | Duration | Cost |",
      "| ---: | :---: | :--- | --- |",
      "| 1 | Pass | 6:09 | $1.22 |",
      "| 2 | Fail | 2:14 | $0.44 |",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);
    select(container, "6:09", "$0.44");

    const { html, text } = copy(container);

    expect(text).toBe([
      "| # | Status | Duration | Cost |",
      "| ---: | :---: | :--- | --- |",
      "|  |  | 6:09 | $1.22 |",
      "| 2 | Fail | 2:14 | $0.44 |",
    ].join("\n"));

    const parsed = document.createElement("div");
    parsed.innerHTML = html!;
    expect(
      Array.from(parsed.querySelectorAll("tbody tr:first-child td")).map((cell) =>
        cell.getAttribute("style"),
      ),
    ).toEqual([
      `${CELL};text-align:right`,
      `${CELL};text-align:center`,
      `${CELL};text-align:left`,
      CELL,
    ]);
  });

  it("round-trips GFM table column alignments through render and selection copy", () => {
    const alignmentArb = fc.constantFrom<"" | "left" | "center" | "right">(
      "",
      "left",
      "center",
      "right",
    );
    const delimiterFor = (align: "" | "left" | "center" | "right") => {
      switch (align) {
        case "left":
          return ":---";
        case "center":
          return ":---:";
        case "right":
          return "---:";
        default:
          return "---";
      }
    };

    fc.assert(
      fc.property(
        fc.array(alignmentArb, { minLength: 2, maxLength: 5 }),
        (alignments) => {
          const headers = alignments.map((_, index) => `Col${index + 1}`);
          const delimiters = alignments.map(delimiterFor);
          const row1 = alignments.map((_, index) => `ValA${index + 1}`);
          const row2 = alignments.map((_, index) => `ValB${index + 1}`);
          const markdown = [
            `| ${headers.join(" | ")} |`,
            `| ${delimiters.join(" | ")} |`,
            `| ${row1.join(" | ")} |`,
            `| ${row2.join(" | ")} |`,
          ].join("\n");

          const first = render(<ThreadMarkdown text={markdown} />);
          try {
            select(first.container, headers[0]!, row2[row2.length - 1]!);
            const copied = copy(first.container);
            expect(copied.text).toBe(markdown);

            const second = render(<ThreadMarkdown text={copied.text!} />);
            try {
              const rerenderedHeaders = Array.from(
                second.container.querySelectorAll<HTMLTableCellElement>("thead th"),
              ).map((cell) => cell.style.textAlign);
              const rerenderedBody = Array.from(
                second.container.querySelectorAll<HTMLTableCellElement>("tbody tr:first-child td"),
              ).map((cell) => cell.style.textAlign);
              expect(rerenderedHeaders).toEqual(alignments);
              expect(rerenderedBody).toEqual(alignments);
            } finally {
              second.unmount();
            }
          } finally {
            first.unmount();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("serializes a rendered formula table back to Markdown with TeX source and no formula controls", async () => {
    const markdown = [
      "| Formula | Note |",
      "| :---: | --- |",
      String.raw`| $x^2$ | Area $\pi r^2$ |`,
    ].join("\n");
    const { container } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text={markdown} />
      </MarkdownRenderingOptionsProvider>,
    );
    await waitFor(() => {
      expect(container.querySelectorAll("td .katex")).toHaveLength(2);
    });
    expect(container.querySelector("td button")).toBeTruthy();

    expect(serializeTableElementToMarkdown(container.querySelector("table")!)).toBe(markdown);
  });

  it("copies a selection across formula cells as TeX source", async () => {
    const markdown = [
      "| Formula | Note |",
      "| --- | --- |",
      String.raw`| $x^2$ | $\pi r^2$ area |`,
    ].join("\n");
    const { container } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text={markdown} />
      </MarkdownRenderingOptionsProvider>,
    );
    await waitFor(() => {
      expect(container.querySelectorAll("td .katex")).toHaveLength(2);
    });
    select(container, "Formula", "area");

    expect(copy(container).text).toBe(markdown);
  });

  it("keeps empty rows when serializing a rendered table back to Markdown", () => {
    const markdown = [
      "| A | B |",
      "| --- | ---: |",
      "|  |  |",
      "| 1 | 2 |",
    ].join("\n");
    const { container } = render(<ThreadMarkdown text={markdown} />);

    expect(serializeTableElementToMarkdown(container.querySelector("table")!)).toBe(markdown);
  });
});
