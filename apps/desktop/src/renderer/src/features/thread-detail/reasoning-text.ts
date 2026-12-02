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

/**
 * The last `maxChars` of `text`, started at a paragraph (else line)
 * boundary so the live box never opens mid-sentence when a boundary exists.
 */
export function cutReasoningTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const tail = text.slice(text.length - maxChars);
  const paragraph = tail.indexOf("\n\n");
  const cut = paragraph >= 0 ? paragraph + 2 : tail.indexOf("\n") + 1;
  return normalizeReasoningPart(cut > 0 ? tail.slice(cut) : tail);
}

function liveTailSource(entry: AppServerThreadReasoningEntry): readonly string[] {
  return entry.summary.some((part) => /\S/.test(part)) ? entry.summary : entry.content;
}

/**
 * Bounded tail for the in-progress live box: the summary when the backend
 * sends one (Codex, Claude summarized thinking), else the raw content (ACP).
 * Equal to `cutReasoningTail(joinReasoningParts(parts), maxChars)`, but it
 * reads only the parts at the end, so each streamed delta costs O(maxChars)
 * instead of the whole thought.
 */
export function selectReasoningLiveTail(
  entry: AppServerThreadReasoningEntry,
  maxChars = REASONING_LIVE_TAIL_MAX_CHARS,
): string {
  const parts = liveTailSource(entry);
  const picked: string[] = [];
  let collected = 0;
  for (let index = parts.length - 1; index >= 0 && collected <= maxChars; index -= 1) {
    const text = normalizeReasoningPart(parts[index]);
    if (!text) {
      continue;
    }
    collected += text.length + (picked.length > 0 ? 2 : 0);
    picked.push(text);
  }
  if (picked.length === 0) {
    return "";
  }
  picked.reverse();
  // Only the last maxChars + 1 characters of the joined text decide the cut,
  // so the oldest picked part can be sliced before the join copies it.
  const overflow = collected - (maxChars + 1);
  if (overflow > 0) {
    picked[0] = picked[0].slice(Math.min(overflow, picked[0].length));
  }
  return cutReasoningTail(picked.join("\n\n"), maxChars);
}
