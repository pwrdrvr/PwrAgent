import type { AppServerThreadReasoningEntry } from "@pwragent/shared/contracts/normalized-app-server";

/**
 * Character budget for the live tail of an in-progress thought. The live box
 * shows four lines; this keeps enough text above them to fill the box at any
 * pane width while bounding the markdown parse per streamed delta.
 */
export const REASONING_LIVE_TAIL_MAX_CHARS = 1_200;

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0 || code === 0xfeff
    || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) || code === 0x2028
    || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000;
}

/**
 * Backends stream thought text with the separators still attached (ACP
 * chunks keep their trailing blank lines, Codex summary parts can open on
 * one). Rendered verbatim those become empty lines at the edges of the
 * expanded body. Strip trailing whitespace and leading blank lines, but keep
 * the first line's indentation, which markdown reads as structure.
 */
export function normalizeReasoningPart(part: string): string {
  const trimmedEnd = part.trimEnd();
  let start = 0;
  for (let index = 0; index < trimmedEnd.length; index += 1) {
    const code = trimmedEnd.charCodeAt(index);
    if (code === 0x0a) {
      start = index + 1;
    } else if (!isWhitespaceCode(code)) {
      break;
    }
  }
  return start === 0 ? trimmedEnd : trimmedEnd.slice(start);
}

/** One markdown document for a section, one paragraph break between parts. */
export function joinReasoningParts(parts: readonly string[]): string {
  const normalized: string[] = [];
  for (const part of parts) {
    const text = normalizeReasoningPart(part);
    if (text) {
      normalized.push(text);
    }
  }
  return normalized.join("\n\n");
}

/** The code fence a line opens: its marker run and the line itself. */
type OpenFence = { line: string; marker: string; size: number };

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_RUN_START = /^(`{3,}|~{3,})/u;

function readFenceOpener(line: string): OpenFence | undefined {
  const match = FENCE_LINE.exec(line);
  if (!match || (match[1][0] === "`" && match[2].includes("`"))) {
    return undefined;
  }
  return { line, marker: match[1][0], size: match[1].length };
}

function closesFence(line: string, fence: OpenFence): boolean {
  const match = FENCE_LINE.exec(line);
  return match !== null
    && match[1][0] === fence.marker
    && match[1].length >= fence.size
    && /^[ \t]*$/u.test(match[2]);
}

/**
 * Where the fence scan of a streamed thought stopped, so the next delta
 * resumes there instead of reading the whole thought again. Create one per
 * live box with `createReasoningFenceScan`.
 *
 * Deltas only append to parts, so a resume checks just the source, the
 * lengths of the parts read in full, and the text before the resume point,
 * all in constant time. A check comparing everything read cost more than
 * reading it again.
 */
export type ReasoningFenceScan = {
  source: "summary" | "content" | undefined;
  /** Lengths of the parts read in full, then the read length of the next. */
  lengths: number[];
  offset: number;
  /** The text just before `offset`, to tell a grown part from a new one. */
  before: string;
  fence: OpenFence | undefined;
  /** Lines read so far; the streaming work budget is asserted on it. */
  linesRead: number;
};

const RESUME_CHECK_CHARS = 64;

export function createReasoningFenceScan(): ReasoningFenceScan {
  return { source: undefined, lengths: [], offset: 0, before: "", fence: undefined, linesRead: 0 };
}

/**
 * The fence still open after the lines of `text` from `start` to `end`, both
 * line starts. Only a line indented at most three spaces can open or close a
 * fence, so most lines cost one character check.
 */
function scanFences(
  text: string,
  open: OpenFence | undefined,
  start: number,
  end: number,
  scan?: ReasoningFenceScan,
): OpenFence | undefined {
  let fence = open;
  let lineStart = start;
  while (lineStart < end) {
    if (scan) {
      scan.linesRead += 1;
    }
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 || newline > end ? end : newline;
    let first = lineStart;
    while (first < lineEnd && first - lineStart < 3 && text.charCodeAt(first) === 0x20) {
      first += 1;
    }
    const code = text.charCodeAt(first);
    if (code === 0x60 || code === 0x7e) {
      const line = text.slice(lineStart, lineEnd);
      if (fence) {
        fence = closesFence(line, fence) ? undefined : fence;
      } else {
        fence = readFenceOpener(line);
      }
    }
    lineStart = lineEnd + 1;
  }
  return fence;
}

/**
 * The fence open at line start `lineStart` of `parts[index]`. With a `scan`
 * from the previous delta, reads only the text past where it stopped; a
 * thought that did not grow from what it read is read from the start.
 */
function fenceBefore(
  parts: readonly string[],
  index: number,
  lineStart: number,
  scan?: ReasoningFenceScan,
): OpenFence | undefined {
  const done = scan?.lengths.length ?? 0;
  const resumes = scan !== undefined
    && (done < index || (done === index && scan.offset <= lineStart))
    && scan.lengths.every((length, earlier) => parts[earlier].length === length)
    && parts[done].startsWith(scan.before, scan.offset - scan.before.length);
  let fence = resumes ? scan.fence : undefined;
  let from = resumes ? done : 0;
  let offset = resumes ? scan.offset : 0;
  for (; from < index; from += 1) {
    fence = scanFences(parts[from], fence, offset, parts[from].length, scan);
    offset = 0;
  }
  fence = scanFences(parts[index], fence, offset, lineStart, scan);
  if (scan) {
    if (!resumes || done !== index) {
      scan.lengths = parts.slice(0, index).map((part) => part.length);
    }
    scan.offset = lineStart;
    scan.before = parts[index].slice(Math.max(0, lineStart - RESUME_CHECK_CHARS), lineStart);
    scan.fence = fence;
  }
  return fence;
}

/**
 * The live tail of `parts` (already normalized and non-empty): the last
 * `maxChars` of their paragraph join, started at a paragraph (else line)
 * boundary so the live box never opens mid-sentence when a boundary exists.
 *
 * A cut inside a code fence re-opens the fence: without it the rest of the
 * code would render as prose and the prose after its closing fence as code.
 * Only the parts at the end are copied. Finding the open fence reads the text
 * before the cut, a character check per line; a `scan` carried across deltas
 * reads each line once over the whole stream.
 */
function tailOfParts(parts: readonly string[], maxChars: number, scan?: ReasoningFenceScan): string {
  if (parts.length === 0) {
    return "";
  }
  let first = parts.length - 1;
  let joinedLength = parts[first].length;
  while (first > 0 && joinedLength < maxChars) {
    first -= 1;
    joinedLength += parts[first].length + 2;
  }
  if (first === 0 && joinedLength <= maxChars) {
    return parts.join("\n\n");
  }
  // The window is the last maxChars characters of parts[first..] joined.
  const windowStart = joinedLength - maxChars;
  const firstText = parts[first];
  const head = firstText.slice(Math.min(windowStart, firstText.length));
  const window = first < parts.length - 1
    ? head + "\n\n".slice(Math.max(0, windowStart - firstText.length)) + parts.slice(first + 1).join("\n\n")
    : head;
  const paragraph = window.indexOf("\n\n");
  const cut = paragraph >= 0 ? paragraph + 2 : window.indexOf("\n") + 1;
  const tail = normalizeReasoningPart(window.slice(cut));
  if (!tail) {
    return "";
  }
  // Where the tail starts: part `index`, character `position`.
  let index = first;
  let position = windowStart + window.length - tail.length;
  while (index < parts.length - 1 && position >= parts[index].length + 2) {
    position -= parts[index].length + 2;
    index += 1;
  }
  const part = parts[index];
  const atLineStart = position === 0 || part.charCodeAt(position - 1) === 0x0a;
  const lineStart = atLineStart ? position : part.lastIndexOf("\n", position - 1) + 1;
  const fence = fenceBefore(parts, index, lineStart, scan);
  if (fence) {
    return `${fence.line}\n${tail}`;
  }
  if (atLineStart) {
    return tail;
  }
  // A window with no line break starts mid-line. Inside a fence opener the
  // text is still code; elsewhere it is prose, so drop the indentation and
  // escape a fence run that would otherwise open a code block.
  const newline = part.indexOf("\n", position);
  const opener = readFenceOpener(part.slice(lineStart, newline < 0 ? part.length : newline));
  if (opener) {
    return `${opener.marker.repeat(opener.size)}\n${tail}`;
  }
  const prose = tail.trimStart();
  return FENCE_RUN_START.test(prose) ? `\\${prose}` : prose;
}

/** The live tail of one already-joined thought; see `selectReasoningLiveTail`. */
export function cutReasoningTail(text: string, maxChars: number): string {
  const normalized = normalizeReasoningPart(text);
  return tailOfParts(normalized ? [normalized] : [], maxChars);
}

function liveTailSource(entry: AppServerThreadReasoningEntry): readonly string[] {
  return entry.summary.some((part) => /\S/.test(part)) ? entry.summary : entry.content;
}

/**
 * Bounded tail for the in-progress live box: the summary when the backend
 * sends one (Codex, Claude summarized thinking), else the raw content (ACP).
 * Equal to `cutReasoningTail(joinReasoningParts(parts), maxChars)` without
 * joining the whole thought on every streamed delta; pass the same `scan`
 * for every delta of one thought to avoid reading it again as well.
 */
export function selectReasoningLiveTail(
  entry: AppServerThreadReasoningEntry,
  maxChars = REASONING_LIVE_TAIL_MAX_CHARS,
  scan?: ReasoningFenceScan,
): string {
  const source = liveTailSource(entry);
  if (scan && scan.source !== (source === entry.summary ? "summary" : "content")) {
    Object.assign(scan, createReasoningFenceScan(), {
      source: source === entry.summary ? "summary" : "content",
      linesRead: scan.linesRead,
    });
  }
  const parts: string[] = [];
  for (const part of source) {
    const text = normalizeReasoningPart(part);
    if (text) {
      parts.push(text);
    }
  }
  return tailOfParts(parts, maxChars, scan);
}
