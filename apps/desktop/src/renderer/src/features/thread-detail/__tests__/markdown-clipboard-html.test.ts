import { describe, expect, it } from "vitest";
import { renderMarkdownToClipboardHtml } from "../markdown-clipboard-html";

// The literal inline styles a pasted table carries, written out rather than
// imported so a change to them shows up here.
const TABLE = "border-collapse:collapse";
const CELL = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
const HEADER = "background-color:#f6f8fa;color:#1f2328;font-weight:600";

describe("renderMarkdownToClipboardHtml", () => {
  it("keeps single tildes literal while copying intentional strikethrough", () => {
    const html = renderMarkdownToClipboardHtml(
      "Bench results ~/github: fixed4~3.49-4.15 CPU7-8;16~3.06-3.59. ~literal~ and ~~deleted~~ and `~~code~~`.",
    );

    expect(html).toContain("Bench results ~/github: fixed4~3.49-4.15 CPU7-8;16~3.06-3.59. ~literal~");
    expect(html).toContain("<del>deleted</del>");
    expect(html).toContain("<code>~~code~~</code>");
    expect((html.match(/<del>/g) ?? []).length).toBe(1);
  });

  it("renders inline emphasis and headings as semantic HTML", () => {
    const html = renderMarkdownToClipboardHtml(
      "## Native support\n\nYes — but **not via** a second `official` path."
    );

    expect(html).toContain("<h2>Native support</h2>");
    expect(html).toContain("<strong>not via</strong>");
    expect(html).toContain("<code>official</code>");
    expect(html).not.toContain("**");
  });

  it("ends a bare link at full-width punctuation, as the transcript does", () => {
    const html = renderMarkdownToClipboardHtml("**文档：https://example.com/docs**。然后继续");

    expect(html).toBe(
      "<p><strong>文档：<a href=\"https://example.com/docs\">https://example.com/docs</a></strong>。然后继续</p>",
    );
  });

  it("renders GFM tables and fenced code blocks", () => {
    const html = renderMarkdownToClipboardHtml(
      [
        "| Name | Value |",
        "| --- | --- |",
        "| alpha | 1 |",
        "",
        "```ts",
        "const answer = 42;",
        "```",
      ].join("\n")
    );

    expect(html).toContain(`<table style="${TABLE}" dir="ltr">`);
    expect(html).toContain(`<th style="${CELL};${HEADER}">Name</th>`);
    expect(html).toContain(`<td style="${CELL}">alpha</td>`);
    expect(html).toContain("<pre>");
    expect(html).toContain("const answer = 42;");
  });

  it("keeps list structure for nested bullets", () => {
    const html = renderMarkdownToClipboardHtml(
      "- top level\n  - nested item\n- second"
    );

    expect(html).toContain("<ul>");
    expect(html).toContain("<li>second</li>");
    expect((html.match(/<ul>/g) ?? []).length).toBe(2);
  });

  it("styles every table cell inline so a paste keeps borders and header shading in any theme", () => {
    const html = renderMarkdownToClipboardHtml(
      [
        "| Left | Center | Right | Plain |",
        "| :--- | :---: | ---: | --- |",
        "| a \\| b | **2** | 3 | `4` |",
      ].join("\n"),
    );

    expect(html).toContain(`<table style="${TABLE}" dir="ltr">`);
    expect(html).toContain(`<th style="${CELL};${HEADER};text-align:left">Left</th>`);
    expect(html).toContain(`<th style="${CELL};${HEADER};text-align:center">Center</th>`);
    expect(html).toContain(`<th style="${CELL};${HEADER};text-align:right">Right</th>`);
    expect(html).toContain(`<th style="${CELL};${HEADER}">Plain</th>`);
    expect(html).toContain(`<td style="${CELL};text-align:left">a | b</td>`);
    expect(html).toContain(`<td style="${CELL};text-align:center"><strong>2</strong></td>`);
    expect(html).toContain(`<td style="${CELL};text-align:right">3</td>`);
    expect(html).toContain(`<td style="${CELL}"><code>4</code></td>`);
    // No theme token or class reaches the clipboard.
    expect(html).not.toMatch(/var\(--|class=/);
  });

  it("marks a right-to-left table and only the cells whose direction differs", () => {
    const html = renderMarkdownToClipboardHtml(
      ["| שם | ערך |", "| --- | --- |", "| אלף | Hello |", "| בית | 42 |"].join("\n"),
    );

    expect(html).toContain(`<table style="${TABLE}" dir="rtl">`);
    expect(html).toContain(`<td style="${CELL}">אלף</td>`);
    expect(html).toContain(`<td style="${CELL}" dir="ltr">Hello</td>`);
    // A neutral cell inherits the table's direction.
    expect(html).toContain(`<td style="${CELL}">42</td>`);
  });
});
