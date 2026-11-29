export const QUEUED_DISPLAY_TEXT_MAX_VISIBLE = 200;
export const QUEUED_DISPLAY_TEXT_MAX_RAW = 2048;

type LinkScanWatermarks = {
  noCloseBracketUntil: number;
  noCloseParenUntil: number;
};

type InlineMarkdownLinkMatch =
  | { kind: "link"; end: number; labelLength: number }
  | { kind: "exceeded" };

function findInlineMarkdownLinkEnd(
  text: string,
  start: number,
  limit: number,
  watermarks: LinkScanWatermarks,
  work?: { chars: number },
): InlineMarkdownLinkMatch | undefined {
  if (text[start] !== "[" || start < watermarks.noCloseBracketUntil) {
    return undefined;
  }
  let index = start + 1;
  while (index < limit) {
    if (work) work.chars += 1;
    const char = text[index];
    if (char === "\\" && index + 1 < limit) {
      index += 2;
      continue;
    }
    if (char === "\r" || char === "\n") {
      watermarks.noCloseBracketUntil = index;
      return undefined;
    }
    if (char === "[") {
      // Let the outer loop evaluate the inner `[` so nested/repeated `[`
      // prefixes never cause quadratic rescanning.
      return undefined;
    }
    if (char === "]") {
      break;
    }
    index += 1;
  }
  if (index >= limit) {
    watermarks.noCloseBracketUntil = limit;
    return undefined;
  }
  if (index <= start + 1 || text[index] !== "]" || text[index + 1] !== "(") {
    return undefined;
  }
  const labelLength = index - (start + 1);
  let targetIndex = index + 2;
  if (targetIndex < watermarks.noCloseParenUntil) {
    return limit < text.length ? { kind: "exceeded" } : undefined;
  }
  while (targetIndex < limit) {
    if (work) work.chars += 1;
    const char = text[targetIndex];
    if (char === "\r" || char === "\n") {
      watermarks.noCloseParenUntil = targetIndex;
      return undefined;
    }
    if (char === ")") {
      return targetIndex > index + 2
        ? { kind: "link", end: targetIndex + 1, labelLength }
        : undefined;
    }
    targetIndex += 1;
  }
  watermarks.noCloseParenUntil = limit;
  // Reached `maxRaw` while still inside an open `](` link destination:
  // report exceeded so the caller stops cleanly before `[` instead of
  // slicing the link mid-URL.
  return limit < text.length ? { kind: "exceeded" } : undefined;
}

/**
 * Truncate queued display text by visible length while keeping inline Markdown
 * links (skills, project refs, threads, PRs) intact instead of slicing mid-URL.
 * Runs in O(min(text.length, maxRaw)) time even on pathological `[`-heavy input.
 */
export function clipQueuedDisplayText(
  text: string,
  options?: {
    maxVisible?: number;
    maxRaw?: number;
    work?: { chars: number };
  },
): string {
  const maxVisible = options?.maxVisible ?? QUEUED_DISPLAY_TEXT_MAX_VISIBLE;
  const maxRaw = options?.maxRaw ?? QUEUED_DISPLAY_TEXT_MAX_RAW;
  const work = options?.work;
  const limit = Math.min(text.length, maxRaw);
  const watermarks: LinkScanWatermarks = {
    noCloseBracketUntil: -1,
    noCloseParenUntil: -1,
  };

  let index = 0;
  let visible = 0;
  while (index < text.length) {
    if (work) work.chars += 1;
    if (text[index] === "[") {
      const link = findInlineMarkdownLinkEnd(text, index, limit, watermarks, work);
      if (link) {
        if (
          link.kind === "link"
          && link.end <= maxRaw
          && (visible === 0 || visible + link.labelLength <= maxVisible)
        ) {
          index = link.end;
          visible += link.labelLength;
          continue;
        }
        return `${text.slice(0, index)}\u2026`;
      }
    }
    if (visible >= maxVisible || index >= maxRaw) {
      return `${text.slice(0, index)}\u2026`;
    }
    index += 1;
    visible += 1;
  }
  return text;
}
