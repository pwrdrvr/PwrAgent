import type { DiffRow } from "../../../../shared/unified-diff";
import type { SyntaxToken } from "./syntax-highlight";

export type IntralineSpan = {
  text: string;
  changed: boolean;
};

export type MergedDiffToken = SyntaxToken & {
  changed?: boolean;
};

export type SplitDiffCell = {
  kind: "added" | "removed" | "context" | "empty";
  lineNumber?: number;
  text: string;
  sourceIndex?: number;
  intraline?: IntralineSpan[];
};

export type SplitDiffRow =
  | { kind: "hunk"; text: string }
  | { kind: "pair"; left: SplitDiffCell; right: SplitDiffCell };

const MAX_INTRALINE_LENGTH = 500;
const MAX_CHANGED_RATIO = 0.82;

/**
 * Computes lightweight, O(N) common-prefix/common-suffix intraline spans for a
 * paired removed/added diff line. Returns `undefined` when lines are too long,
 * identical, or nearly completely different (where full-line highlighting adds
 * noise instead of clarity).
 */
export function computeIntralineSpans(
  removedText: string,
  addedText: string,
): { removed: IntralineSpan[]; added: IntralineSpan[] } | undefined {
  if (
    !removedText
    || !addedText
    || removedText === addedText
    || removedText.length > MAX_INTRALINE_LENGTH
    || addedText.length > MAX_INTRALINE_LENGTH
  ) {
    return undefined;
  }

  let prefix = 0;
  const minLen = Math.min(removedText.length, addedText.length);
  while (prefix < minLen && removedText.charCodeAt(prefix) === addedText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && removedText.charCodeAt(removedText.length - 1 - suffix)
      === addedText.charCodeAt(addedText.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  // Avoid splitting surrogate pairs at prefix/suffix boundaries in either string.
  if (
    prefix > 0
    && (isLowSurrogate(removedText.charCodeAt(prefix))
      || isLowSurrogate(addedText.charCodeAt(prefix)))
  ) {
    prefix -= 1;
  }
  if (
    suffix > 0
    && (isLowSurrogate(removedText.charCodeAt(removedText.length - suffix))
      || isLowSurrogate(addedText.charCodeAt(addedText.length - suffix)))
  ) {
    suffix -= 1;
  }

  const unchangedChars = prefix + suffix;
  if (unchangedChars === 0) {
    return undefined;
  }

  const removedChangedLen = removedText.length - unchangedChars;
  const addedChangedLen = addedText.length - unchangedChars;
  const maxLen = Math.max(removedText.length, addedText.length);
  if (
    removedChangedLen / maxLen > MAX_CHANGED_RATIO
    && addedChangedLen / maxLen > MAX_CHANGED_RATIO
  ) {
    return undefined;
  }

  return {
    removed: buildSpans(removedText, prefix, removedText.length - suffix),
    added: buildSpans(addedText, prefix, addedText.length - suffix),
  };
}

function buildSpans(text: string, changeStart: number, changeEnd: number): IntralineSpan[] {
  const spans: IntralineSpan[] = [];
  if (changeStart > 0) {
    spans.push({ text: text.slice(0, changeStart), changed: false });
  }
  if (changeEnd > changeStart) {
    spans.push({ text: text.slice(changeStart, changeEnd), changed: true });
  }
  if (changeEnd < text.length) {
    spans.push({ text: text.slice(changeEnd), changed: false });
  }
  return spans;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Computes intraline diff maps indexed by original `UnifiedDiffRow` index for
 * paired consecutive removed/added runs within a diff.
 */
export function computeDiffIntralineMap(
  rows: readonly DiffRow[],
): Map<number, IntralineSpan[]> {
  const map = new Map<number, IntralineSpan[]>();
  let index = 0;

  while (index < rows.length) {
    if (rows[index]?.kind !== "removed") {
      index += 1;
      continue;
    }

    const removedStart = index;
    while (index < rows.length && rows[index]?.kind === "removed") {
      index += 1;
    }
    const removedEnd = index;

    const addedStart = index;
    while (index < rows.length && rows[index]?.kind === "added") {
      index += 1;
    }
    const addedEnd = index;

    const pairCount = Math.min(removedEnd - removedStart, addedEnd - addedStart);
    for (let offset = 0; offset < pairCount; offset += 1) {
      const removedIndex = removedStart + offset;
      const addedIndex = addedStart + offset;
      const removedRow = rows[removedIndex];
      const addedRow = rows[addedIndex];
      if (!removedRow || !addedRow) {
        continue;
      }
      const spans = computeIntralineSpans(removedRow.text, addedRow.text);
      if (spans) {
        map.set(removedIndex, spans.removed);
        map.set(addedIndex, spans.added);
      }
    }
  }

  return map;
}

/**
 * Pairs unified diff rows into side-by-side split rows while preserving exact
 * patch order for hunks, context lines, and consecutive removed/added runs.
 */
export function buildSplitDiffRows(
  rows: readonly DiffRow[],
  intralineMap: ReadonlyMap<number, IntralineSpan[]>,
): SplitDiffRow[] {
  const result: SplitDiffRow[] = [];
  let index = 0;

  while (index < rows.length) {
    const row = rows[index]!;
    if (row.kind === "hunk") {
      result.push({ kind: "hunk", text: row.text });
      index += 1;
      continue;
    }

    if (row.kind === "context") {
      result.push({
        kind: "pair",
        left: {
          kind: "context",
          lineNumber: row.oldNumber,
          text: row.text,
          sourceIndex: index,
        },
        right: {
          kind: "context",
          lineNumber: row.newNumber,
          text: row.text,
          sourceIndex: index,
        },
      });
      index += 1;
      continue;
    }

    const removedIndices: number[] = [];
    while (index < rows.length && rows[index]?.kind === "removed") {
      removedIndices.push(index);
      index += 1;
    }

    const addedIndices: number[] = [];
    while (index < rows.length && rows[index]?.kind === "added") {
      addedIndices.push(index);
      index += 1;
    }

    const pairCount = Math.max(removedIndices.length, addedIndices.length);
    for (let offset = 0; offset < pairCount; offset += 1) {
      const remIdx = removedIndices[offset];
      const addIdx = addedIndices[offset];
      const remRow = remIdx !== undefined ? rows[remIdx] : undefined;
      const addRow = addIdx !== undefined ? rows[addIdx] : undefined;

      result.push({
        kind: "pair",
        left: remRow && remRow.kind === "removed"
          ? {
              kind: "removed",
              lineNumber: remRow.oldNumber,
              text: remRow.text,
              sourceIndex: remIdx,
              intraline: intralineMap.get(remIdx!),
            }
          : { kind: "empty", text: "" },
        right: addRow && addRow.kind === "added"
          ? {
              kind: "added",
              lineNumber: addRow.newNumber,
              text: addRow.text,
              sourceIndex: addIdx,
              intraline: intralineMap.get(addIdx!),
            }
          : { kind: "empty", text: "" },
      });
    }
  }

  return result;
}

/**
 * Splits syntax-highlighted tokens along intraline change boundaries so each
 * emitted slice carries both its syntax color/style and whether it sits inside
 * the changed substring. Concatenating `content` preserves the exact input line.
 */
export function mergeSyntaxAndIntraline(
  syntaxTokens: readonly SyntaxToken[] | undefined,
  intralineSpans: readonly IntralineSpan[] | undefined,
  fallbackText: string,
): MergedDiffToken[] {
  if (!syntaxTokens || syntaxTokens.length === 0) {
    if (!intralineSpans || intralineSpans.length === 0) {
      return [{ content: fallbackText }];
    }
    return intralineSpans.map((span) => ({
      content: span.text,
      ...(span.changed ? { changed: true } : {}),
    }));
  }

  if (!intralineSpans || intralineSpans.length === 0) {
    return syntaxTokens.map((token) => ({ ...token }));
  }

  const merged: MergedDiffToken[] = [];
  let tokenIndex = 0;
  let tokenOffset = 0;
  let spanIndex = 0;
  let spanOffset = 0;

  while (tokenIndex < syntaxTokens.length && spanIndex < intralineSpans.length) {
    const token = syntaxTokens[tokenIndex]!;
    const span = intralineSpans[spanIndex]!;
    const tokenRemaining = token.content.length - tokenOffset;
    const spanRemaining = span.text.length - spanOffset;

    if (tokenRemaining <= 0) {
      tokenIndex += 1;
      tokenOffset = 0;
      continue;
    }
    if (spanRemaining <= 0) {
      spanIndex += 1;
      spanOffset = 0;
      continue;
    }

    const take = Math.min(tokenRemaining, spanRemaining);
    const slice = token.content.slice(tokenOffset, tokenOffset + take);
    merged.push({
      content: slice,
      ...(token.color ? { color: token.color } : {}),
      ...(token.italic ? { italic: true } : {}),
      ...(token.bold ? { bold: true } : {}),
      ...(span.changed ? { changed: true } : {}),
    });
    tokenOffset += take;
    spanOffset += take;
  }

  // Drain any remaining syntax tokens if lengths differed defensively.
  while (tokenIndex < syntaxTokens.length) {
    const token = syntaxTokens[tokenIndex]!;
    if (tokenOffset < token.content.length) {
      merged.push({
        content: token.content.slice(tokenOffset),
        ...(token.color ? { color: token.color } : {}),
        ...(token.italic ? { italic: true } : {}),
        ...(token.bold ? { bold: true } : {}),
      });
    }
    tokenIndex += 1;
    tokenOffset = 0;
  }

  return merged;
}
