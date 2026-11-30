// Clipboard flavors for one rendered Markdown table: the CSV the inline Copy
// menu and the table viewer write, and the inline styles every copied
// `<table>` carries.
//
// Pasted tables land in Gmail, Google Docs, Word, and Slack, which ignore the
// app's stylesheet and theme. The styles are therefore literal light-document
// colors, written inline on each element, so a table copied in a dark theme
// pastes with the same borders and header shading as one copied in light.

import { serializeTableCellsToCsv } from "./table-sticky-model";

export type ClipboardTableCellKind = "th" | "td";
export type ClipboardTableCellAlignment = "left" | "center" | "right";

export const CLIPBOARD_TABLE_STYLE = "border-collapse:collapse";
export const CLIPBOARD_TABLE_CELL_STYLE =
  "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
export const CLIPBOARD_TABLE_HEADER_STYLE =
  "background-color:#f6f8fa;color:#1f2328;font-weight:600";

/** The inline `style` of one copied table cell. */
export function clipboardTableCellStyle(
  kind: ClipboardTableCellKind,
  align: ClipboardTableCellAlignment | undefined,
): string {
  return [
    CLIPBOARD_TABLE_CELL_STYLE,
    kind === "th" ? CLIPBOARD_TABLE_HEADER_STYLE : undefined,
    align ? `text-align:${align}` : undefined,
  ]
    .filter(Boolean)
    .join(";");
}

export function parseClipboardTableCellAlignment(
  value: unknown,
): ClipboardTableCellAlignment | undefined {
  const align = typeof value === "string" ? value.trim().toLowerCase() : "";
  return align === "left" || align === "center" || align === "right"
    ? align
    : undefined;
}

const TEXT_NODE = 3;

// Controls and decoration inside a cell: the formula Copy button, icons, and
// KaTeX's visual `.katex-html` layer, which is `aria-hidden`.
const SKIPPED_CELL_TAGS = new Set([
  "button",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
]);

/**
 * The TeX source of a rendered KaTeX formula: the annotation KaTeX keeps in
 * its MathML, or the visual layer's text when there is none. A formula's
 * `textContent` reads both layers, so `x^2` would come out as `x2x2`.
 */
export function katexTexSource(element: Element): string {
  const annotation = element.querySelector('annotation[encoding="application/x-tex"]');
  if (annotation?.textContent) {
    return annotation.textContent.trim();
  }
  return (element.querySelector(".katex-html")?.textContent ?? element.textContent ?? "").trim();
}

/**
 * The text of one rendered table cell for CSV: visible text with whitespace
 * collapsed, each formula as its TeX source between the `$` / `$$` delimiters
 * the Markdown copy uses, and no control or `aria-hidden` text.
 */
export function tableCellClipboardText(cell: Element): string {
  const parts: string[] = [];
  appendCellText(cell, parts);
  return parts.join("").replace(/\s+/g, " ").trim();
}

function appendCellText(node: Node, parts: string[]): void {
  if (node.nodeType === TEXT_NODE) {
    parts.push(node.textContent ?? "");
    return;
  }
  if (!isElement(node)) {
    return;
  }
  const tag = node.tagName.toLowerCase();
  if (SKIPPED_CELL_TAGS.has(tag) || node.getAttribute("aria-hidden") === "true") {
    return;
  }
  if (node.classList.contains("katex-display")) {
    parts.push(` $$${katexTexSource(node)}$$ `);
    return;
  }
  if (node.classList.contains("katex")) {
    parts.push(`$${katexTexSource(node)}$`);
    return;
  }
  if (tag === "br") {
    parts.push(" ");
    return;
  }
  for (const child of Array.from(node.childNodes)) {
    appendCellText(child, parts);
  }
}

function isElement(node: Node): node is Element {
  return node.nodeType === 1;
}

/**
 * The cell texts of a rendered table, header rows first, skipping rows the
 * table viewer's filter has hidden.
 */
export function extractTableClipboardRows(table: Element): string[][] {
  const rows: string[][] = [];
  for (const row of tableRows(table)) {
    if ((row as HTMLElement).hidden) {
      continue;
    }
    const cells = Array.from(row.children).filter((cell) => {
      const tag = cell.tagName.toLowerCase();
      return tag === "th" || tag === "td";
    });
    if (cells.length > 0) {
      rows.push(cells.map(tableCellClipboardText));
    }
  }
  return rows;
}

export function serializeTableElementToCsv(table: Element): string {
  return serializeTableCellsToCsv(extractTableClipboardRows(table));
}

function tableRows(table: Element): Element[] {
  const rows: Element[] = [];
  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag === "tr") {
      rows.push(child);
    } else if (tag === "thead" || tag === "tbody" || tag === "tfoot") {
      for (const row of Array.from(child.children)) {
        if (row.tagName.toLowerCase() === "tr") {
          rows.push(row);
        }
      }
    }
  }
  return rows;
}
