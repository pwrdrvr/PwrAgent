// Turns a selection inside an assistant answer into a Markdown quote for the
// composer, and places the floating Quote button beside it.
//
// The selection is read with the same converter as Copy
// (`buildSelectionClipboard`), so lists, inline code and fenced code keep
// their Markdown. Each line of that Markdown then gets a `> ` marker.

import { buildSelectionClipboard } from "./selection-clipboard";

/** The prose of one assistant answer. A quote never leaves one of these. */
export const QUOTABLE_ANSWER_SELECTOR =
  ".transcript-message--assistant > .transcript-message__text";

/**
 * Prefixes every line of `markdown` with a blockquote marker.
 *
 * Blank lines at either end are dropped and runs of blank lines between
 * blocks fold to one, which keeps the quote one block. Inside a fenced code
 * block every blank line is kept, so quoted code reads as written. A blank
 * line inside the quote becomes a bare `>`, so paragraphs stay paragraphs.
 */
export function formatQuoteBlock(markdown: string): string {
  const lines = markdown
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""));
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start += 1;
  while (end > start && lines[end - 1].trim() === "") end -= 1;
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of lines.slice(start, end)) {
    const blank = line.trim() === "";
    if (blank && fence === undefined && kept.at(-1) === "") continue;
    kept.push(blank ? "" : line);
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker === undefined) continue;
    if (fence === undefined) fence = marker;
    else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
  }
  return kept.map((line) => (line ? `> ${line}` : ">")).join("\n");
}

/**
 * The draft after a quote is added below it: the draft is kept as written,
 * apart from trailing whitespace, with one blank line before the quote.
 * The composer applies this through its editor; this is its text model.
 */
export function appendQuoteToDraft(draft: string, quote: string): string {
  const kept = draft.replace(/\s+$/u, "");
  return kept ? `${kept}\n\n${quote}` : quote;
}

/** The answer prose holding the whole of `range`, if one does. */
export function quotableAnswerForRange(range: Range, within: Element): Element | undefined {
  const start = closestElement(range.startContainer)?.closest(QUOTABLE_ANSWER_SELECTOR);
  if (!start || !within.contains(start)) return undefined;
  const end = closestElement(range.endContainer)?.closest(QUOTABLE_ANSWER_SELECTOR);
  return end === start ? start : undefined;
}

/**
 * The part of `range` to quote and the answer it lies in, or undefined.
 *
 * A triple-click, or a drag past an answer's last line, ends the selection
 * just outside the answer, at the start of whatever follows. When only
 * whitespace lies outside the answer, the selection is clamped to it. Any
 * other text outside, such as your own message or the next answer, means
 * there is nothing to quote.
 */
export function quotableSelection(
  range: Range,
  within: Element,
): { range: Range; answer: Element } | undefined {
  const exact = quotableAnswerForRange(range, within);
  if (exact) return { range, answer: exact };
  const startAnswer = closestElement(range.startContainer)?.closest(QUOTABLE_ANSWER_SELECTOR);
  const endAnswer = closestElement(range.endContainer)?.closest(QUOTABLE_ANSWER_SELECTOR);
  const answer = startAnswer ?? endAnswer;
  if (!answer || !within.contains(answer)) return undefined;
  const document = answer.ownerDocument;
  const clamped = range.cloneRange();
  if (!answer.contains(range.startContainer)) {
    const lead = document.createRange();
    lead.setStart(range.startContainer, range.startOffset);
    lead.setEnd(answer, 0);
    if (lead.toString().trim()) return undefined;
    clamped.setStart(answer, 0);
  }
  if (!answer.contains(range.endContainer)) {
    const tail = document.createRange();
    tail.setStart(answer, answer.childNodes.length);
    tail.setEnd(range.endContainer, range.endOffset);
    if (tail.toString().trim()) return undefined;
    clamped.setEnd(answer, answer.childNodes.length);
  }
  return clamped.toString().trim() ? { range: clamped, answer } : undefined;
}

/**
 * The selected passage as Markdown, or undefined when it holds no text.
 * `answer` is the prose element from `quotableAnswerForRange`.
 */
export function selectionToQuoteMarkdown(range: Range, answer: Element): string | undefined {
  const clipboard = buildSelectionClipboard(range, answer);
  const markdown = clipboard?.text ?? verbatimSelectionMarkdown(range);
  return markdown.trim() ? markdown : undefined;
}

// The converter leaves a selection inside one text node, or inside code, to
// the browser's own text. Code keeps its fence or backticks here so the quote
// still reads as code.
function verbatimSelectionMarkdown(range: Range): string {
  const text = range.toString();
  const common = closestElement(range.commonAncestorContainer);
  const pre = common?.closest("pre");
  if (pre) {
    const language = /(?:^|\s)language-(\S+)/u.exec(
      pre.querySelector("code")?.getAttribute("class") ?? "",
    )?.[1] ?? "";
    const body = text.replace(/\n$/u, "");
    const fence = "`".repeat(Math.max(3, longestBacktickRun(body) + 1));
    return `${fence}${language}\n${body}\n${fence}`;
  }
  const collapsed = text.replace(/[\t\n\r\f ]+/gu, " ").trim();
  if (common?.closest("code") && collapsed) {
    const ticks = "`".repeat(longestBacktickRun(collapsed) + 1);
    const pad = collapsed.startsWith("`") || collapsed.endsWith("`") ? " " : "";
    return `${ticks}${pad}${collapsed}${pad}${ticks}`;
  }
  return collapsed;
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.match(/`+/gu) ?? []) longest = Math.max(longest, run.length);
  return longest;
}

function closestElement(node: Node | null): Element | null {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

export type QuoteBox = { top: number; bottom: number; left: number; right: number };

export type QuotePopoverPlacement = {
  left: number;
  top: number;
  side: "above" | "below";
};

/** Space between the selection and the button, and between the button and the pane's edges. */
export const QUOTE_POPOVER_GAP = 8;

/**
 * Where the Quote button goes, in viewport pixels, or undefined when no part
 * of the selection is visible in the pane.
 *
 * It sits centred above the selection's first line. When that would cross
 * the top of the visible pane (`bounds.top`, already below any sticky
 * header), it goes under the last line instead. It stays `QUOTE_POPOVER_GAP`
 * inside the pane on both sides, and inside the pane vertically.
 */
export function placeQuotePopover(params: {
  lines: readonly QuoteBox[];
  bounds: QuoteBox;
  size: { width: number; height: number };
  gap?: number;
}): QuotePopoverPlacement | undefined {
  const gap = params.gap ?? QUOTE_POPOVER_GAP;
  const { bounds, size } = params;
  const lines = params.lines.filter((line) => line.bottom > line.top && line.right > line.left);
  const visible = lines.filter((line) => line.bottom > bounds.top && line.top < bounds.bottom);
  const first = visible[0];
  const last = visible.at(-1);
  if (!first || !last) return undefined;

  let side: QuotePopoverPlacement["side"] = "above";
  let top = first.top - gap - size.height;
  if (top < bounds.top + gap / 2) {
    side = "below";
    top = last.bottom + gap;
  }
  const maxTop = bounds.bottom - gap / 2 - size.height;
  if (top > maxTop) top = maxTop;
  if (top < bounds.top + gap / 2) top = bounds.top + gap / 2;

  const anchor = side === "above" ? first : last;
  const centre = (anchor.left + anchor.right) / 2;
  const minLeft = bounds.left + gap;
  const maxLeft = bounds.right - gap - size.width;
  const left = maxLeft < minLeft
    ? minLeft
    : Math.min(Math.max(centre - size.width / 2, minLeft), maxLeft);
  return { left, top, side };
}
