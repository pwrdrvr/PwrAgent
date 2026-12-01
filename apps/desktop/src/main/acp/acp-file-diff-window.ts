export const CONTEXT_LINES = 3;

/**
 * Whether an agent's ACP `diff` content holds the whole file before and after
 * the edit. The ACP shape is `{path, oldText, newText}` either way, with no
 * position, so the agent is the only evidence:
 *
 * - Gemini CLI 0.46 sends the file's `originalContent` and `newContent`, with
 *   `_meta.kind` of `add`, `modify` or `delete` on live updates.
 * - Qwen Code 0.26.9 sends the same, without `_meta`; a file too large to
 *   keep arrives as text content instead.
 * - Antigravity sends full snapshots for edit_file and omits oldText for a
 *   new file written by write_file.
 * - Kimi Code 0.34 sends the edit's `old_string` and `new_string`, and Grok
 *   sends snippets positioned by `_meta.details`.
 */
export function acpDiffContentIsWholeFile(backendId: string): boolean {
  return backendId === "acp:gemini" || backendId === "acp:qwen" || backendId === "acp:antigravity";
}

/**
 * An agent that sends whole files in edit diffs stores only the changed lines
 * and their context. Readers and storage maintenance use the same transform.
 */
export function compactAcpRolloutUpdate(
  backendId: string,
  update: Record<string, unknown>,
): Record<string, unknown> {
  if (!acpDiffContentIsWholeFile(backendId)) {
    return update;
  }
  const content = compactAcpWholeFileDiffContent(update.content);
  return content ? { ...update, content } : update;
}

/**
 * PwrAgent's `_meta` key on a stored whole-file `diff` whose texts were cut to
 * the changed lines and `CONTEXT_LINES` either side. Its value is the line
 * both texts start on. Without it, the texts start at line 1.
 */
export const ACP_DIFF_WINDOW_START_LINE_META_KEY = "pwragentWindowStartLine";

/**
 * Antigravity's `edit_file` sends the whole file before and after each edit,
 * so a rollout stores two copies of the file per edit. Only the lines that
 * differ and `CONTEXT_LINES` around them reach the transcript, so cut both
 * texts to that window and record the line it starts on.
 *
 * The rendered diff is unchanged by the cut: `lineDiff` sets aside the lines both
 * texts share at the start and end before it compares the rest, and the cut
 * keeps that rest and `CONTEXT_LINES` of each shared run, which is all a hunk
 * shows. Returns undefined when nothing would be cut.
 */
export function compactAcpWholeFileDiffContent(content: unknown): unknown[] | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  let compacted: unknown[] | undefined;
  content.forEach((item, index) => {
    const window = wholeFileDiffWindow(item);
    if (window) {
      compacted ??= [...content];
      compacted[index] = window;
    }
  });
  return compacted;
}

function wholeFileDiffWindow(item: unknown): Record<string, unknown> | undefined {
  const diff = asRecord(item);
  if (
    !diff
    || diff.type !== "diff"
    || typeof diff.oldText !== "string"
    || typeof diff.newText !== "string"
  ) {
    return undefined;
  }
  const meta = asRecord(diff._meta);
  // Already a window, or Grok-style positioned replacements.
  if (meta && (ACP_DIFF_WINDOW_START_LINE_META_KEY in meta || "details" in meta)) {
    return undefined;
  }
  const { oldText, newText, droppedLines } = dropSharedOuterLines(diff.oldText, diff.newText);
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const { prefix, suffix } = sharedLineRuns(oldLines, newLines);
  const keptPrefix = Math.min(prefix, CONTEXT_LINES);
  const keptSuffix = Math.min(suffix, CONTEXT_LINES);
  if (
    oldText.length === diff.oldText.length
    && keptPrefix === prefix
    && keptSuffix === suffix
  ) {
    return undefined;
  }
  const cut = (lines: string[]) => joinLines(
    lines.slice(prefix - keptPrefix, lines.length - suffix + keptSuffix),
  );
  return {
    ...diff,
    oldText: cut(oldLines),
    newText: cut(newLines),
    _meta: {
      ...meta,
      [ACP_DIFF_WINDOW_START_LINE_META_KEY]: droppedLines + prefix - keptPrefix + 1,
    },
  };
}

/**
 * Splitting a whole file into lines costs far more than comparing it, and
 * every old rollout is cut again on each read. So first drop, by character
 * comparison, whole lines both texts share at the start and the end, keeping
 * `CONTEXT_LINES` of each beside the first difference. The line comparison
 * then runs on what is left and finds the same window:
 *
 * - The line holding the first differing character differs, so the shared
 *   leading lines end before it and the shared trailing lines start after it.
 *   Dropping some of each leaves the rest of both runs, and their overlap
 *   limit, as they were.
 * - Each dropped run leaves `CONTEXT_LINES` shared lines beside the change.
 *
 * Text with `\r` is left whole: `splitLines` rewrites its line endings.
 */
function dropSharedOuterLines(
  oldText: string,
  newText: string,
): { oldText: string; newText: string; droppedLines: number } {
  if (oldText.includes("\r") || newText.includes("\r")) {
    return { oldText, newText, droppedLines: 0 };
  }
  const shorter = Math.min(oldText.length, newText.length);
  const first = sharedPrefixLength(oldText, newText, shorter);
  // Keep CONTEXT_LINES whole lines before the line holding `first`: cut after
  // the newline CONTEXT_LINES + 1 back from it.
  let head = first;
  for (let line = 0; line <= CONTEXT_LINES && head > 0; line += 1) {
    head = oldText.lastIndexOf("\n", head - 1);
    if (head === -1) break;
  }
  head = head > 0 && head < first ? head + 1 : 0;
  let tail = 0;
  if (first < shorter) {
    // Shared trailing characters, kept clear of the differing one.
    const shared = sharedSuffixLength(oldText, newText, shorter - first - 1);
    // Keep CONTEXT_LINES whole lines after the line where the shared run
    // starts: cut after the newline CONTEXT_LINES + 1 into it.
    let end = oldText.length - shared - 1;
    for (let line = 0; line <= CONTEXT_LINES && end !== -1; line += 1) {
      end = oldText.indexOf("\n", end + 1);
    }
    tail = end === -1 ? 0 : oldText.length - end - 1;
  }
  if (head === 0 && tail === 0) {
    return { oldText, newText, droppedLines: 0 };
  }
  let droppedLines = 0;
  for (let at = oldText.indexOf("\n"); at !== -1 && at < head; at = oldText.indexOf("\n", at + 1)) {
    droppedLines += 1;
  }
  return {
    oldText: oldText.slice(head, oldText.length - tail),
    newText: newText.slice(head, newText.length - tail),
    droppedLines,
  };
}

/** One replacement Grok applied, positioned in the file before and after. */
/** Characters compared at once; one string comparison beats a loop of them. */
const COMPARE_BLOCK = 4_096;

function sharedPrefixLength(left: string, right: string, limit: number): number {
  let at = 0;
  while (
    at + COMPARE_BLOCK <= limit
    && left.slice(at, at + COMPARE_BLOCK) === right.slice(at, at + COMPARE_BLOCK)
  ) {
    at += COMPARE_BLOCK;
  }
  while (at < limit && left.charCodeAt(at) === right.charCodeAt(at)) {
    at += 1;
  }
  return at;
}

function sharedSuffixLength(left: string, right: string, limit: number): number {
  let shared = 0;
  while (
    shared + COMPARE_BLOCK <= limit
    && left.slice(left.length - shared - COMPARE_BLOCK, left.length - shared)
      === right.slice(right.length - shared - COMPARE_BLOCK, right.length - shared)
  ) {
    shared += COMPARE_BLOCK;
  }
  while (
    shared < limit
    && left.charCodeAt(left.length - 1 - shared) === right.charCodeAt(right.length - 1 - shared)
  ) {
    shared += 1;
  }
  return shared;
}

/** The lines both sides share at the start, then at the end of the rest. */
export function sharedLineRuns(
  oldLines: string[],
  newLines: string[],
): { prefix: number; suffix: number } {
  let prefix = 0;
  while (
    prefix < oldLines.length
    && prefix < newLines.length
    && oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return { prefix, suffix };
}

/** The lines of a file's text; a final newline ends the last line. */
export function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized === "") {
    return [];
  }
  return normalized.replace(/\n$/, "").split("\n");
}

/** Text that `splitLines` reads back as exactly these lines. */
function joinLines(lines: string[]): string {
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
