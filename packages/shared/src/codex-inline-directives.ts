import { fromMarkdown } from "mdast-util-from-markdown";
import { stripCodexGitActionDirectives } from "./codex-git-action-directives";

/**
 * How a citation reads. `link` is a Markdown link the transcript can open.
 * `name` is for chat apps, which cannot open a file on the owner's machine:
 * it shows the file name and keeps the path out of the message.
 */
export type CodexFileCitationStyle = "link" | "name";

const CITATION = "codex-file-citation";
const FOLLOWUP = "codex-followup";
// Both names start this way. Shorter prefixes, such as a trailing ":c", can
// end ordinary prose.
const MIN_PARTIAL_NAME = "codex-f";
const MAX_DIRECTIVE_LENGTH = 8192;
const CANDIDATE = new RegExp(`(?<!:)(?::{1,3}${CITATION}\\{|:${FOLLOWUP}\\[)`, "g");
const CITATION_CANDIDATE = new RegExp(`(?<!:):{1,3}${CITATION}\\{`, "g");
// Label text that would start a heading, list, quote, rule, fence, HTML block,
// task checkbox or link definition at the start of a line.
const BLOCK_OPENER =
  /^(?:#{1,6}(?=\s|$)|[-+*](?=\s|$)|>|~~~|=+$|-+$|([-_*])[ \t]*(?:\1[ \t]*){2,}$|<(?=[a-z/!?])(?![a-z][a-z\d+.-]+:|[^\s<>@]+@[^\s<>]+>)|\[[ x]\](?=\s|$)|\[[^\]]*\](?=:|$))/i;
const BLOCK_START = /^[ \t]*(?:(?:>|[-+*]|\d{1,9}[.)])[ \t]*)*(?:\[[ x]\][ \t]+)?$/i;
const LITERAL_NODE_TYPES = new Set([
  "code",
  "definition",
  "html",
  "image",
  "imageReference",
  "inlineCode",
  "link",
  "linkReference",
]);

type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

type ParsedAttributes =
  | { kind: "complete"; attributes: Map<string, string>; end: number }
  | { kind: "incomplete" | "malformed" };

type ParsedFollowup =
  | { kind: "complete"; label: string; end: number }
  | { kind: "incomplete" | "malformed" };

/** Codex assistant text as the Markdown a reader should see. */
export function codexAssistantMarkdown(
  text: string,
  citations: CodexFileCitationStyle = "link",
): string {
  return renderCodexInlineDirectives(stripCodexGitActionDirectives(text), citations);
}

/**
 * Codex marks files it made or read, and next steps it suggests, with inline
 * directives:
 *
 *   :codex-file-citation{path="/work/report.pdf" purpose="output"}
 *   :codex-followup[Add **charts**]{prompt="Add a revenue chart"}
 *
 * Rewrites each one as ordinary Markdown. A follow-up reads as its label; its
 * prompt is never shown. One pass handles both, because a prompt can quote
 * another directive. Code, HTML, and existing links stay as written, and so
 * does a malformed directive. A directive cut off at the end of the text is
 * still streaming, so it is hidden until it completes.
 */
export function renderCodexInlineDirectives(
  text: string,
  style: CodexFileCitationStyle = "link",
): string {
  return renderDirectives(text, style, CANDIDATE);
}

function renderDirectives(
  text: string,
  style: CodexFileCitationStyle,
  candidate: RegExp,
): string {
  if (!text.includes(`:${MIN_PARTIAL_NAME}`)) return text;

  const partialStart = partialNameStart(text);
  const starts = [...text.matchAll(candidate)].map((match) => ({
    start: match.index,
    bodyStart: match.index + match[0].length,
  }));
  if (starts.length === 0 && partialStart === undefined) return text;

  const isLiteral = literalOffsets(text);
  let output = "";
  let cursor = 0;
  for (const { start, bodyStart } of starts) {
    if (start < cursor || isEscaped(text, start) || isLiteral(start, cursor)) continue;
    const parsed = text[bodyStart - 1] === "["
      ? parseFollowup(text, bodyStart)
      : parseAttributes(text, bodyStart);
    if (parsed.kind === "incomplete") {
      return output + text.slice(cursor, start);
    }
    if (parsed.kind !== "complete") continue;
    const markdown = "label" in parsed
      ? followupMarkdown(text, start, parsed, style)
      : citationMarkdown(parsed.attributes, style);
    if (!markdown) continue;

    let before = text.slice(cursor, start);
    // "Done!" directly before a link would turn the link into an image.
    if (markdown.startsWith("[") && before.endsWith("!") && !isEscaped(text, start - 1)) {
      before = `${before.slice(0, -1)}\\!`;
    }
    output += before + markdown;
    cursor = parsed.end;
  }

  if (
    partialStart !== undefined
    && partialStart >= cursor
    && !isEscaped(text, partialStart)
    && !isLiteral(partialStart, cursor)
  ) {
    return output + text.slice(cursor, partialStart);
  }
  return output + text.slice(cursor);
}

function partialNameStart(text: string): number | undefined {
  const match = /(?<!:)(:{1,3})(codex-f[a-z-]*)$/.exec(text);
  if (!match) return undefined;
  const [, colons, name] = match;
  return CITATION.startsWith(name) || (colons === ":" && FOLLOWUP.startsWith(name))
    ? match.index
    : undefined;
}

function isEscaped(text: string, offset: number): boolean {
  let backslashes = 0;
  while (text[offset - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * Candidates arrive in source order, as do the ranges, so one pass serves all.
 * A range that starts before the cursor began inside a directive already
 * replaced, such as at a backtick in its prompt, so it is not really there.
 */
function literalOffsets(text: string): (offset: number, cursor: number) => boolean {
  const ranges: Array<{ start: number; end: number }> = [];
  const collect = (node: MarkdownNode): void => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (LITERAL_NODE_TYPES.has(node.type) && start !== undefined && end !== undefined) {
      ranges.push({ start, end });
      return;
    }
    node.children?.forEach(collect);
  };
  collect(fromMarkdown(text) as MarkdownNode);

  let index = 0;
  return (offset, cursor) => {
    while (
      index < ranges.length
      && (ranges[index].end <= offset || ranges[index].start < cursor)
    ) index += 1;
    return index < ranges.length && ranges[index].start <= offset;
  };
}

/**
 * Reads `label]{attributes}`. A lone backtick in the label can pair with one
 * in the prompt or the next follow-up, so only code spans that close before the
 * next `]{` count. A label whose code contains `]{` fails that reading, and is
 * read again with every code span.
 */
function parseFollowup(text: string, start: number): ParsedFollowup {
  const line = /^[^\r\n]*/.exec(text.slice(start, start + MAX_DIRECTIVE_LENGTH))?.[0] ?? "";
  const streaming = start + line.length === text.length;

  let incomplete = false;
  for (const codeCrossesBrace of [false, true]) {
    const { length, unclosedCode } = scanLabel(line, codeCrossesBrace);
    const end = start + (length ?? line.length);
    if (length === undefined || end + 1 === text.length) {
      incomplete ||= streaming;
      continue;
    }
    if (text[end + 1] === "{") {
      const parsed = parseEscapedAttributes(text, end + 2);
      if (parsed.kind === "complete") {
        return { kind: "complete", label: text.slice(start, end), end: parsed.end };
      }
      incomplete ||= parsed.kind === "incomplete";
    }
    // The bracket may sit in a code span whose end has not arrived.
    incomplete ||= streaming && codeCrossesBrace && unclosedCode;
  }
  return { kind: incomplete ? "incomplete" : "malformed" };
}

/**
 * The length of the label at the start of a line: up to the bracket that
 * closes it, past nesting, escapes and code.
 */
function scanLabel(
  line: string,
  codeCrossesBrace: boolean,
): { length?: number; unclosedCode: boolean } {
  let depth = 1;
  let unclosedCode = false;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char === "`") {
      const run = backtickRun(line, index);
      const brace = codeCrossesBrace ? -1 : line.indexOf("]{", index);
      const close = closingRun(line, index + run, brace < 0 ? line.length : brace, run);
      unclosedCode ||= close === undefined;
      index = (close ?? index) + run;
      continue;
    }
    if (char === "[") depth += 1;
    if (char === "]") {
      depth -= 1;
      if (depth === 0) return { length: index, unclosedCode };
    }
    index += char === "\\" ? 2 : 1;
  }
  return { unclosedCode };
}

function backtickRun(text: string, start: number): number {
  let end = start;
  while (text[end] === "`") end += 1;
  return end - start;
}

/** The start of the next backtick run of exactly this length. */
function closingRun(text: string, from: number, limit: number, length: number): number | undefined {
  let index = text.indexOf("`", from);
  while (index >= 0 && index < limit) {
    const run = backtickRun(text, index);
    if (run === length) return index;
    index = text.indexOf("`", index + run);
  }
  return undefined;
}

/**
 * The label as written, kept from changing the Markdown around it: it opens no
 * block, and a lone backtick or closing bracket pairs with nothing after it.
 */
function followupMarkdown(
  text: string,
  start: number,
  followup: { label: string; end: number },
  style: CodexFileCitationStyle,
): string | undefined {
  // A backslash before a trailing space must not end up escaping what follows.
  let label = escapeLoneBackticks(followup.label.trimStart().replace(/(?<!\\)\s+$/, ""));
  // A label can cite a file. Nothing else in it is a directive.
  label = renderDirectives(label, style, CITATION_CANDIDATE);
  if (!label.trim()) return undefined;
  // A heading drops a closing run of "#".
  label = label.replace(/(^|[ \t])(#+)$/, "$1\\$2");
  const before = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
  // In a table row, a bare pipe ends the cell, even in code.
  if (before.includes("|")) label = label.replace(/\\.|\|/g, (match) => match === "|" ? "\\|" : match);
  if (BLOCK_START.test(before)) {
    label = BLOCK_OPENER.test(label)
      ? `\\${label}`
      : label.replace(/^(\d{1,9})(?=[.)](?:\s|$))/, "$1\\");
  }
  return label.endsWith("]") && text[followup.end] === "(" ? `${label}\\` : label;
}

function escapeLoneBackticks(label: string): string {
  let output = "";
  let index = 0;
  while (index < label.length) {
    if (label[index] !== "`") {
      const length = label[index] === "\\" ? 2 : 1;
      output += label.slice(index, index + length);
      index += length;
      continue;
    }
    const run = backtickRun(label, index);
    const close = closingRun(label, index + run, label.length, run);
    output += close === undefined ? "\\`".repeat(run) : label.slice(index, close + run);
    index = (close ?? index) + run;
  }
  return output;
}

/**
 * Codex escapes quotes in prompts. A prompt may instead end in a literal
 * backslash, but that reading waits until the line is over: until then, the
 * quote may be an escaped one in a prompt that is still streaming.
 */
function parseEscapedAttributes(text: string, start: number): ParsedAttributes {
  const escaped = scanAttributes(text, start, true);
  return escaped.kind === "malformed" ? scanAttributes(text, start, false) : escaped;
}

/**
 * Codex writes citation paths literally, so `path="C:\"` is a whole value. It
 * falls back to backslash-escaped quotes only when that reading fails.
 */
function parseAttributes(text: string, start: number): ParsedAttributes {
  const literal = scanAttributes(text, start, false);
  if (literal.kind === "complete") return literal;
  const escaped = scanAttributes(text, start, true);
  if (escaped.kind === "complete") return escaped;
  return literal.kind === "incomplete" ? literal : escaped;
}

function scanAttributes(text: string, start: number, backslashEscapes: boolean): ParsedAttributes {
  const limit = Math.min(text.length, start + MAX_DIRECTIVE_LENGTH);
  const attributes = new Map<string, string>();
  let index = start;
  // Reaching the end of the text means more may stream in; reaching a line
  // break or the length limit means this was never a directive.
  const stopped = (): ParsedAttributes => ({
    kind: index >= text.length ? "incomplete" : "malformed",
  });
  const skipSpace = () => {
    while (index < limit && (text[index] === " " || text[index] === "\t")) index += 1;
  };

  while (index < limit) {
    skipSpace();
    if (index >= limit) break;
    if (text[index] === "}") return { kind: "complete", attributes, end: index + 1 };

    const keyStart = index;
    while (index < limit && /[\w-]/.test(text[index])) index += 1;
    const key = text.slice(keyStart, index);
    if (index >= limit) break;
    if (!key || attributes.has(key)) return { kind: "malformed" };
    skipSpace();
    if (index >= limit) break;
    if (text[index] !== "=") return { kind: "malformed" };
    index += 1;
    skipSpace();
    if (index >= limit) break;

    const quote = text[index];
    if (quote !== "\"" && quote !== "'") {
      const valueStart = index;
      while (index < limit && !/[ \t}\r\n]/.test(text[index])) index += 1;
      if (index >= limit) break;
      if (index === valueStart) return { kind: "malformed" };
      attributes.set(key, text.slice(valueStart, index));
      continue;
    }

    index += 1;
    let value = "";
    while (index < limit && text[index] !== quote) {
      if (text[index] === "\n" || text[index] === "\r") return { kind: "malformed" };
      if (backslashEscapes && text[index] === "\\" && text[index + 1] === quote) index += 1;
      value += text[index];
      index += 1;
    }
    if (index >= limit) break;
    index += 1;
    attributes.set(key, value);
  }
  return stopped();
}

function lineSuffix(attributes: ReadonlyMap<string, string>): { start: number; end?: number } | undefined {
  const start = positiveInteger(attributes.get("line_range_start"));
  if (start === undefined) return undefined;
  const end = positiveInteger(attributes.get("line_range_end"));
  return end !== undefined && end > start ? { start, end } : { start };
}

function positiveInteger(value: string | undefined): number | undefined {
  const parsed = value && /^\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function citationMarkdown(
  attributes: ReadonlyMap<string, string>,
  style: CodexFileCitationStyle,
): string | undefined {
  const path = attributes.get("path");
  if (!path?.trim()) return undefined;
  const lines = lineSuffix(attributes);
  if (/^https?:\/\//i.test(path)) {
    const label = path.replace(/^https?:\/\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
    // An entity such as `&copy;` in a query would otherwise decode.
    const destination = escapeDestination(path).replace(/&(?=#?\w+;)/g, "\\&");
    return `[${escapeLabel(label)}](<${destination}>)`;
  }

  const isFileUrl = /^file:\/\//i.test(path);
  const name = fileName(isFileUrl ? decodeFileUrl(path) : path)
    + (lines ? `:${lines.start}${lines.end ? `-${lines.end}` : ""}` : "");
  if (style === "name") return codeSpan(name);

  // A file URL is already percent-encoded. Any other path is literal.
  const encoded = isFileUrl
    ? path
    : path.replace(/%/g, "%25").replace(/#/g, "%23").replace(/\?/g, "%3F");
  const location = lines ? `#L${lines.start}${lines.end ? `-L${lines.end}` : ""}` : "";
  return `[${escapeLabel(name)}](<${escapeDestination(encoded).replace(/&/g, "%26")}${location}>)`;
}

function fileName(path: string): string {
  return path.trim().replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path.trim();
}

function decodeFileUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

function escapeDestination(destination: string): string {
  return destination
    .replace(/\\/g, "%5C")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C");
}

function escapeLabel(label: string): string {
  return label
    .replace(/[\\[\]*`~<&|$]/g, "\\$&")
    // An underscore inside a word is already literal; leave copied text clean.
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_");
}

function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return longest > 0 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}
