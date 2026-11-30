import fc from "fast-check";
import katex from "katex";
import { describe, expect, it } from "vitest";
import { buildSelectionClipboard } from "../selection-clipboard";
import { serializeTableCellsToCsv } from "../table-sticky-model";
import { serializeTableElementToCsv, tableCellClipboardText } from "../table-clipboard";

type Alignment = "" | "left" | "center" | "right";

const COPIED_CELL_STYLE = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
const COPIED_HEADER_STYLE = "background-color:#f6f8fa;color:#1f2328;font-weight:600";

const alignmentArb = fc.constantFrom<Alignment>("", "left", "center", "right");
const disallowedStyleArb = fc.constantFrom(
  "",
  "color: red",
  "font-weight: 700; background: yellow",
  "text-align: justify",
  "text-align: start",
  "text-align: end",
  "text-align: inherit",
);

function delimiterFor(align: Alignment): string {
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
}

function buildTableFixture(
  alignments: readonly Alignment[],
  bodyRowCount: number,
  disallowedStyle: string,
): HTMLDivElement {
  const root = document.createElement("div");
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");

  alignments.forEach((align, col) => {
    const th = document.createElement("th");
    const styles = [
      align ? `text-align: ${align}` : "",
      disallowedStyle && !disallowedStyle.startsWith("text-align:") ? disallowedStyle : "",
      !align && disallowedStyle.startsWith("text-align:") ? disallowedStyle : "",
    ].filter(Boolean);
    if (styles.length > 0) {
      th.setAttribute("style", styles.join("; "));
    }
    th.textContent = `H${col}`;
    headRow.append(th);
  });
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (let r = 0; r < bodyRowCount; r += 1) {
    const tr = document.createElement("tr");
    alignments.forEach((align, col) => {
      const td = document.createElement("td");
      if (align) {
        td.style.textAlign = align;
      } else if (disallowedStyle) {
        td.setAttribute("style", disallowedStyle);
      }
      td.textContent = `R${r}C${col}`;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  root.append(table);
  return root;
}

describe("buildSelectionClipboard table alignment properties", () => {
  it("preserves allowlisted column alignments in Markdown and HTML and strips disallowed styles", () => {
    fc.assert(
      fc.property(
        fc.array(alignmentArb, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 4 }),
        disallowedStyleArb,
        fc.boolean(),
        (alignments, bodyRows, disallowedStyle, startInBody) => {
          const root = buildTableFixture(alignments, bodyRows, disallowedStyle);
          document.body.append(root);
          try {
            const firstTarget = startInBody
              ? root.querySelector("tbody td")!.firstChild!
              : root.querySelector("thead th")!.firstChild!;
            const allBodyCells = root.querySelectorAll("tbody td");
            const lastTarget = allBodyCells[allBodyCells.length - 1]!.firstChild!;

            const range = document.createRange();
            range.setStart(firstTarget, 0);
            range.setEnd(lastTarget, (lastTarget.textContent ?? "").length);

            const clipboard = buildSelectionClipboard(range, root);
            if (alignments.length === 1 && bodyRows === 1 && startInBody) {
              // Selection is inside a single text node -> browser default.
              expect(clipboard).toBeUndefined();
              return;
            }

            expect(clipboard).toBeDefined();
            const lines = clipboard!.text.split("\n");
            expect(lines[1]).toBe(`| ${alignments.map(delimiterFor).join(" | ")} |`);

            const parsed = document.createElement("div");
            parsed.innerHTML = clipboard!.html;
            // Exactly the copied-table styles plus the column's alignment:
            // no other source style survives.
            const expectedStyles = (header: boolean) =>
              alignments.map((align) =>
                [COPIED_CELL_STYLE, header ? COPIED_HEADER_STYLE : "", align ? `text-align:${align}` : ""]
                  .filter(Boolean)
                  .join(";"),
              );
            const headerStyles = Array.from(parsed.querySelectorAll("thead th")).map(
              (cell) => cell.getAttribute("style"),
            );
            expect(headerStyles).toEqual(expectedStyles(true));
            for (const row of Array.from(parsed.querySelectorAll("tbody tr"))) {
              const cellStyles = Array.from(row.querySelectorAll("td")).map(
                (cell) => cell.getAttribute("style"),
              );
              expect(cellStyles).toEqual(expectedStyles(false));
            }
          } finally {
            root.remove();
          }
        },
      ),
    );
  });
});

describe("table cell clipboard text properties", () => {
  type Segment =
    | { kind: "text"; value: string }
    | { display: boolean; kind: "math"; tex: string };

  const TEX_SOURCES = [
    "x^2",
    String.raw`\frac{a}{b}`,
    String.raw`\pi r^2`,
    String.raw`\sqrt{2}`,
    "a, b",
    String.raw`\text{"q"}`,
  ];
  const segmentArb: fc.Arbitrary<Segment> = fc.oneof(
    fc.record({
      kind: fc.constant("text" as const),
      value: fc.stringMatching(/^[A-Za-z0-9 ,"]{1,10}$/),
    }),
    fc.record({
      display: fc.boolean(),
      kind: fc.constant("math" as const),
      tex: fc.constantFrom(...TEX_SOURCES),
    }),
  );

  // A cell as ThreadMarkdown renders it: KaTeX's MathML and visual layers,
  // the formula's Copy button, and an aria-hidden decoration.
  function renderCell(tag: "th" | "td", segments: Segment[]): HTMLTableCellElement {
    const cell = document.createElement(tag);
    for (const segment of segments) {
      if (segment.kind === "text") {
        cell.append(document.createTextNode(segment.value));
        continue;
      }
      const formula = document.createElement("span");
      formula.className = "math-formula";
      formula.innerHTML = katex.renderToString(segment.tex, {
        displayMode: segment.display,
        throwOnError: false,
      });
      const copy = document.createElement("button");
      copy.setAttribute("aria-label", "Copy formula");
      copy.innerHTML = "<svg aria-hidden=\"true\"><path d=\"M0 0\"></path></svg>Copy";
      formula.append(copy);
      cell.append(formula);
    }
    const decoration = document.createElement("span");
    decoration.setAttribute("aria-hidden", "true");
    decoration.textContent = "↗";
    cell.append(decoration);
    return cell;
  }

  // Oracle: the cell's source, with each formula as the TeX it was written
  // in, between the delimiters the Markdown copy uses.
  function sourceText(segments: Segment[]): string {
    return segments
      .map((segment) =>
        segment.kind === "text"
          ? segment.value
          : segment.display
            ? ` $$${segment.tex}$$ `
            : `$${segment.tex}$`,
      )
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }

  it("reads formulas as their TeX source and drops controls and aria-hidden text", () => {
    const cellArb = fc.array(segmentArb, { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(
        fc.array(fc.array(cellArb, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 3 }),
        (rows) => {
          const table = document.createElement("table");
          const body = document.createElement("tbody");
          for (const cells of rows) {
            const row = document.createElement("tr");
            for (const segments of cells) {
              const cell = renderCell("td", segments);
              expect(tableCellClipboardText(cell)).toBe(sourceText(segments));
              row.append(cell);
            }
            body.append(row);
          }
          table.append(body);
          expect(serializeTableElementToCsv(table)).toBe(
            serializeTableCellsToCsv(rows.map((cells) => cells.map(sourceText))),
          );
        },
      ),
      { numRuns: 30 },
    );
  });
});

