import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  formatPathRelativeToDirectories,
  isWindowsFilesystemPath,
} from "@pwragent/shared/path-display";
import { iterateGraphemes, splitGraphemes } from "@pwragent/shared/text-graphemes";

export type ActivityPathLabelParts = {
  verb: string;
  dirPrefix: string;
  fileName: string;
  fullPath: string;
  displayPath: string;
  suffix: string;
};

export type FlexElidedPathParts = {
  headDir: string;
  headName: string;
  tailSep: string;
  tailName: string;
};

export type ElidedActivityPath = {
  dirPrefix: string;
  fileName: string;
  elided: boolean;
};

const FILE_ACTION_VERB_PATTERN =
  /^(Read|Reading|Listed|Listing|Edited|Editing|Wrote|Writing|Created|Creating|Deleted|Deleting|Updated|Updating|Update|Create|Delete|Add|Added)\s+/;

const STRUCTURED_FILE_ACTION_VERB_PATTERN =
  /^(Read|Reading|Listed|Listing|Edited|Editing|Wrote|Writing|Created|Creating|Deleted|Deleting|Updated|Updating|Update|Create|Delete|Add|Added|File|Dir)\s+/;

// One or more trailing parenthesized metadata suffixes, e.g. " (lines 1-14) (12ms)".
const TRAILING_PAREN_SUFFIXES_PATTERN = /^(?:\s+\([^)]+\))*$/;

// East Asian wide / fullwidth characters, astral ideographs, emoji, and
// regional-indicator flags draw roughly two Latin columns wide.
const WIDE_CLUSTER_PATTERN =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F1E6}-\u{1F1FF}\u{20000}-\u{3FFFD}]|\p{Extended_Pictographic}/u;

// Zero-width / non-spacing / format-only clusters consume 0 terminal columns.
const ZERO_WIDTH_CLUSTER_PATTERN = /^(?:[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\p{Mn}|\p{Me})+$/u;

// RTL scripts and explicit Unicode bidirectional control characters.
const RTL_OR_BIDI_PATTERN = /[\u0590-\u08FF\u200F\u202A-\u202E\u2066-\u2069\uFB1D-\uFDFF\uFE70-\uFEFF]/;

// Filenames up to this width stay intact in the non-shrinking tail of a
// single-line flex middle-elided header; longer filenames split so only the
// trailing `FLEX_LONG_FILE_TAIL_COLUMNS` (plus extension) stay fixed.
export const FLEX_WHOLE_FILE_MAX_COLUMNS = 20;
export const FLEX_FILE_TAIL_MAX_COLUMNS = 14;

// Inline activity-row elision thresholds: ordinary workspace paths (like
// `apps/desktop/src/renderer/src/lib/useThreadSessionState.ts`, 58 cols) stay
// untouched; extreme multi-level paths and ultra-long filenames inner-elide.
export const ACTIVITY_MAX_FILENAME_COLUMNS = 48;
export const ACTIVITY_MAX_PATH_COLUMNS = 96;

/**
 * Rewrite paths inside an activity label to directory-relative form, and
 * upgrade basename-only file/dir labels (`Read package.json`) using the
 * detail's canonical `path` so distinct files with identical basenames remain
 * distinguishable in the transcript.
 *
 * Backends disagree on how much of a path belongs in a tool label: Codex,
 * Claude, and normalized ACP file reads send a basename, while raw ACP titles
 * can send the absolute path or omit the leading `/` on POSIX paths. The
 * entry's details carry the canonical path in `detail.path`, so matching spans
 * can be located directly instead of guessed at.
 */
export function formatActivityText(
  text: string,
  details: AppServerThreadActivityEntry["details"],
  directoryPaths: string[] | undefined,
): string {
  const pathDetails = details.filter(
    (detail): detail is typeof detail & { path: string } =>
      typeof detail.path === "string" && detail.path.length > 0,
  );
  // Most entries — commands, searches, plan updates — carry no path at all.
  // Work phase labels run this over every tool entry of a turn on each
  // transcript rebuild, so those entries should not pay for the scan below.
  if (pathDetails.length === 0) {
    return text;
  }

  const upgradedBasename = upgradeBasenameActivityText(text, pathDetails, directoryPaths);
  if (upgradedBasename !== undefined) {
    return upgradedBasename;
  }

  const candidateMap = new Map<string, { matchPath: string; displayPath: string; windows: boolean }>();
  let windowsText: string | undefined;
  for (const detail of pathDetails) {
    const absolutePath = detail.path;
    const displayPath = formatPathRelativeToDirectories(absolutePath, directoryPaths);
    const windows = isWindowsFilesystemPath(absolutePath);
    if (!windows && absolutePath.startsWith("/") && displayPath !== absolutePath) {
      const withoutLeadingSlash = absolutePath.replace(/^\/+/, "");
      // Only these provider titles identify the whole operand as a path.
      // Anywhere else the same characters may be literal query or command text.
      if (
        detail.kind === "read" && detail.label === text
        && (samePathText(text, `File ${withoutLeadingSlash}`, false)
          || samePathText(text, `Dir ${withoutLeadingSlash}`, false))
        && withoutLeadingSlash.includes("/")
      ) {
        const verbPrefix = text.startsWith("File ") ? "File " : "Dir ";
        return `${verbPrefix}${displayPath}`;
      }
    }
    if (!candidateMap.has(absolutePath)) {
      const matchPath = windows ? absolutePath.replace(/\\/g, "/") : absolutePath;
      candidateMap.set(absolutePath, { matchPath, displayPath, windows });
    }
    if (windows) {
      windowsText ??= text.replace(/\\/g, "/");
    }
  }
  const paths = [...candidateMap.values()]
    .sort((left, right) => right.matchPath.length - left.matchPath.length)
    .map((entry) => {
      const entryHasNonAscii = hasNonAscii(entry.matchPath);
      const targetNormalizedClusters = entryHasNonAscii || entry.windows
        ? splitGraphemes(entry.matchPath).map((cluster) =>
            normalizePathCluster(cluster, entry.windows),
          )
        : undefined;
      return {
        ...entry,
        hasNonAscii: entryHasNonAscii,
        targetNormalizedClusters,
      };
    });
  const windowsMatchText = windowsText ?? text;
  const textHasNonAscii = hasNonAscii(text);
  let displayText = "";
  let cursor = 0;

  while (cursor < text.length) {
    let matchedPath: { displayPath: string } | undefined;
    let matchedLength = 0;
    if (isPathTextBoundary(text[cursor - 1], "before")) {
      for (const path of paths) {
        const haystack = path.windows ? windowsMatchText : text;
        const len = matchPathPrefixAt(
          haystack,
          cursor,
          path.matchPath,
          path.windows,
          textHasNonAscii || path.hasNonAscii,
          path.targetNormalizedClusters,
        );
        if (len > 0 && isPathTextBoundary(text[cursor + len], "after")) {
          matchedPath = path;
          matchedLength = len;
          break;
        }
      }
    }
    if (matchedPath) {
      displayText += matchedPath.displayPath;
      cursor += matchedLength;
      continue;
    }
    displayText += text[cursor];
    cursor += 1;
  }

  return displayText;
}

/**
 * Splits a single-file/dir activity label into verb, muted directory prefix,
 * emphasized filename, and optional range/duration suffix so the transcript
 * highlights the target name while preserving full workspace-relative context.
 */
export function parseActivityPathLabel(
  formattedText: string,
  details: AppServerThreadActivityEntry["details"],
  directoryPaths: string[] | undefined,
): ActivityPathLabelParts | undefined {
  const detail = findSingleFilePathDetail(details);
  if (!detail) {
    return undefined;
  }
  const verbMatch = STRUCTURED_FILE_ACTION_VERB_PATTERN.exec(formattedText);
  if (!verbMatch) {
    return undefined;
  }
  const verb = verbMatch[1]!;
  const rest = formattedText.slice(verbMatch[0].length);
  // Preserve backtick-quoted provider labels verbatim without altering markup.
  if (rest.startsWith("`")) {
    return undefined;
  }
  const displayPath = formatPathRelativeToDirectories(detail.path, directoryPaths);
  const baseName = pathBaseName(detail.path);
  const caseInsensitive = isWindowsFilesystemPath(detail.path);

  // Match the longer canonical displayPath before baseName so paths containing
  // spaces or parenthesized segments (e.g. "docs/Archive (Old)") stay intact.
  const candidates = samePathText(displayPath, baseName, caseInsensitive)
    ? [displayPath]
    : [displayPath, baseName];

  for (const candidate of candidates) {
    const match = matchKnownTargetWithSuffix(rest, candidate, caseInsensitive);
    if (!match) {
      continue;
    }
    const matchedOperand = rest.slice(0, match.matchedLength);
    const { dirPrefix, fileName } = splitDisplayPath(matchedOperand);
    return {
      verb,
      dirPrefix,
      fileName,
      fullPath: detail.path,
      displayPath: matchedOperand,
      suffix: match.suffix,
    };
  }

  return undefined;
}

export function splitDisplayPath(displayPath: string): {
  dirPrefix: string;
  fileName: string;
} {
  if (!displayPath) {
    return { dirPrefix: "", fileName: "" };
  }
  // Ignore trailing path separators when locating the parent boundary so
  // directory paths like "/repo/packages/shared/" split into
  // dirPrefix="/repo/packages/" and fileName="shared/" rather than putting the
  // entire path into fileName.
  let end = displayPath.length;
  while (end > 0 && (displayPath[end - 1] === "/" || displayPath[end - 1] === "\\")) {
    end -= 1;
  }
  if (end === 0) {
    return { dirPrefix: "", fileName: displayPath };
  }
  const lastForward = displayPath.lastIndexOf("/", end - 1);
  const lastBackward = displayPath.lastIndexOf("\\", end - 1);
  const separatorIndex = Math.max(lastForward, lastBackward);
  if (separatorIndex < 0) {
    return { dirPrefix: "", fileName: displayPath };
  }
  return {
    dirPrefix: displayPath.slice(0, separatorIndex + 1),
    fileName: displayPath.slice(separatorIndex + 1),
  };
}

/**
 * Approximate monospace display-column width of `value`, counted by grapheme
 * cluster so combining accents do not double-count and East Asian wide /
 * emoji clusters count as 2 columns.
 */
export function displayTextColumns(value: string): number {
  if (!value) {
    return 0;
  }
  let columns = 0;
  for (const cluster of splitGraphemes(value)) {
    columns += clusterDisplayColumns(cluster);
  }
  return columns;
}

/**
 * Inner-elide `value` to at most `maxColumns` display columns on grapheme
 * cluster boundaries. When `preferExtension` is true, biases the right half to
 * keep a trailing file extension and differentiating suffix intact.
 */
export function elideMiddleByColumns(
  value: string,
  maxColumns: number,
  options?: { preferExtension?: boolean },
): string {
  if (!value || maxColumns <= 0) {
    return "";
  }
  const clusters = splitGraphemes(value);
  const widths = clusters.map(clusterDisplayColumns);
  const totalColumns = widths.reduce((sum, width) => sum + width, 0);
  if (totalColumns <= maxColumns) {
    return value;
  }
  if (maxColumns === 1) {
    return "…";
  }

  const visibleBudget = maxColumns - 1;
  let rightBudget = Math.floor(visibleBudget / 2);
  if (options?.preferExtension) {
    const extColumns = trailingExtensionColumns(value);
    if (extColumns > 0) {
      rightBudget = Math.min(
        Math.floor(visibleBudget * 0.6),
        Math.max(rightBudget, extColumns + 4),
      );
    }
  }
  const leftBudget = Math.max(1, visibleBudget - rightBudget);

  let leftEnd = 0;
  let leftCols = 0;
  while (leftEnd < clusters.length && leftCols + widths[leftEnd]! <= leftBudget) {
    leftCols += widths[leftEnd]!;
    leftEnd += 1;
  }

  let rightStart = clusters.length;
  let rightCols = 0;
  const effectiveRightBudget = visibleBudget - leftCols;
  while (
    rightStart > leftEnd
    && rightCols + widths[rightStart - 1]! <= effectiveRightBudget
  ) {
    rightStart -= 1;
    rightCols += widths[rightStart]!;
  }

  // If the first cluster alone exceeded leftBudget (e.g. tiny budget on a wide
  // cluster) and right took nothing, keep at least the ellipsis.
  return `${clusters.slice(0, leftEnd).join("")}…${clusters.slice(rightStart).join("")}`;
}

/**
 * Split a display path into TWO flex spans (`head` = `headDir + headName`,
 * `tail` = `tailSep + tailName`) whose concatenation is identically
 * `displayPath`. Only `head` shrinks, so CSS produces at most ONE ellipsis
 * (never double-ellipsis) and keeps the leaf separator + filename/extension
 * intact at narrow widths:
 * - Short/medium filenames (<= `FLEX_WHOLE_FILE_MAX_COLUMNS`): `head` holds
 *   the directory without its final slash; `tail` holds the final slash +
 *   whole filename (`packages/enterprise-p…/reconciliation`).
 * - Long filenames (> `FLEX_WHOLE_FILE_MAX_COLUMNS`): `head` holds the
 *   directory + leading filename clusters; `tail` holds up to
 *   `FLEX_FILE_TAIL_MAX_COLUMNS` trailing display columns (grapheme-safe,
 *   CJK-wide counted) so the suffix + extension remain visible.
 */
export function splitDisplayPathForFlexElision(displayPath: string): FlexElidedPathParts {
  const { dirPrefix, fileName } = splitDisplayPath(displayPath);
  if (!fileName) {
    return { headDir: dirPrefix, headName: "", tailSep: "", tailName: "" };
  }

  const clusters = splitGraphemes(fileName);
  const widths = clusters.map(clusterDisplayColumns);
  const fileCols = widths.reduce((sum, width) => sum + width, 0);

  if (fileCols <= FLEX_WHOLE_FILE_MAX_COLUMNS || clusters.length <= 2) {
    if (dirPrefix.length > 1) {
      return {
        headDir: dirPrefix.slice(0, -1),
        headName: "",
        tailSep: dirPrefix.slice(-1),
        tailName: fileName,
      };
    }
    return {
      headDir: "",
      headName: "",
      tailSep: dirPrefix,
      tailName: fileName,
    };
  }

  const tailBudget = Math.min(FLEX_FILE_TAIL_MAX_COLUMNS, Math.floor(fileCols / 2));
  let tailStart = clusters.length;
  let tailCols = 0;
  while (tailStart > 1 && tailCols + widths[tailStart - 1]! <= tailBudget) {
    tailStart -= 1;
    tailCols += widths[tailStart]!;
  }
  if (tailStart === clusters.length) {
    tailStart = clusters.length - 1;
  }

  return {
    headDir: dirPrefix,
    headName: clusters.slice(0, tailStart).join(""),
    tailSep: "",
    tailName: clusters.slice(tailStart).join(""),
  };
}

/**
 * Inner-elide extreme paths and ultra-long filenames for inline activity rows
 * while leaving ordinary workspace paths completely intact.
 */
export function elideActivityDisplayPath(
  dirPrefix: string,
  fileName: string,
  options?: {
    maxFileNameColumns?: number;
    maxTotalColumns?: number;
  },
): ElidedActivityPath {
  const maxFileNameColumns = options?.maxFileNameColumns ?? ACTIVITY_MAX_FILENAME_COLUMNS;
  const maxTotalColumns = options?.maxTotalColumns ?? ACTIVITY_MAX_PATH_COLUMNS;

  let nextFileName = fileName;
  let elided = false;
  if (displayTextColumns(nextFileName) > maxFileNameColumns) {
    nextFileName = elideMiddleByColumns(nextFileName, maxFileNameColumns, {
      preferExtension: true,
    });
    elided = true;
  }

  const fileCols = displayTextColumns(nextFileName);
  const dirCols = displayTextColumns(dirPrefix);
  if (!dirPrefix || dirCols + fileCols <= maxTotalColumns) {
    return { dirPrefix, fileName: nextFileName, elided };
  }

  const dirBudget = Math.max(12, maxTotalColumns - fileCols);
  const nextDirPrefix = elideDirectoryPrefixByColumns(dirPrefix, dirBudget);
  return {
    dirPrefix: nextDirPrefix,
    fileName: nextFileName,
    elided: elided || nextDirPrefix !== dirPrefix,
  };
}

export function containsRtlOrBidi(value: string): boolean {
  return RTL_OR_BIDI_PATTERN.test(value);
}

/**
 * Splits a filename (or trailing-slash directory leaf) into its stem and any
 * trailing ASCII extension and/or path separator(s) so RTL stems can be
 * isolated inside `<bdi>` while keeping `.md` or `/` anchored on the right.
 */
export function splitBidiSafeFileName(fileName: string): {
  stem: string;
  ltrSuffix: string;
} {
  const extMatch = /(?<=[^.])((?:\.[a-zA-Z0-9_-]{1,8}){1,2}[\\/]*)$/.exec(fileName);
  if (extMatch) {
    return {
      stem: fileName.slice(0, extMatch.index),
      ltrSuffix: extMatch[1]!,
    };
  }
  const trailingSepMatch = /^(.+?)([\\/]+)$/.exec(fileName);
  if (trailingSepMatch) {
    return {
      stem: trailingSepMatch[1]!,
      ltrSuffix: trailingSepMatch[2]!,
    };
  }
  return { stem: fileName, ltrSuffix: "" };
}

function elideDirectoryPrefixByColumns(dirPrefix: string, maxColumns: number): string {
  if (displayTextColumns(dirPrefix) <= maxColumns) {
    return dirPrefix;
  }
  const trailingSep = dirPrefix.endsWith("\\") ? "\\" : "/";
  const leadingMatch = /^([a-zA-Z]:[\\/]|[\\/]{1,2})/.exec(dirPrefix);
  const leadingRoot = leadingMatch?.[0] ?? "";
  const body = dirPrefix.slice(leadingRoot.length, dirPrefix.length - 1);
  const sep = dirPrefix.includes("\\") && !dirPrefix.includes("/") ? "\\" : "/";
  const segments = body.split(/[\\/]/).filter(Boolean);

  if (segments.length >= 3) {
    // Keep the leading segment and immediate parent directory, collapsing the
    // middle chain to `…` while preserving root + nearest disambiguating dir.
    const collapsed = `${leadingRoot}${segments[0]}${sep}…${sep}${segments[segments.length - 1]}${trailingSep}`;
    if (displayTextColumns(collapsed) <= maxColumns) {
      return collapsed;
    }
    const parentOnly = `${leadingRoot}…${sep}${segments[segments.length - 1]}${trailingSep}`;
    if (displayTextColumns(parentOnly) <= maxColumns) {
      return parentOnly;
    }
  }

  // Single or very long directory segment: inner-elide while keeping the
  // trailing separator so the boundary before fileName stays legible.
  const inner = elideMiddleByColumns(dirPrefix.slice(0, -1), Math.max(4, maxColumns - 1));
  return `${inner}${trailingSep}`;
}

function clusterDisplayColumns(cluster: string): number {
  if (!cluster || ZERO_WIDTH_CLUSTER_PATTERN.test(cluster)) {
    return 0;
  }
  return WIDE_CLUSTER_PATTERN.test(cluster) ? 2 : 1;
}

function trailingExtensionColumns(fileName: string): number {
  // Capture compound extensions such as `.test.tsx`, `.spec.ts`, `.d.ts`, or
  // single extensions like `.json`, ignoring leading dotfiles (`.gitignore`).
  const trimmed = fileName.replace(/[\\/]+$/, "");
  const match = /(?<=[^.])(?:\.[a-zA-Z0-9_-]{1,8}){1,2}$/.exec(trimmed);
  return match ? displayTextColumns(match[0]) : 0;
}

function upgradeBasenameActivityText(
  text: string,
  pathDetails: Array<AppServerThreadActivityEntry["details"][number] & { path: string }>,
  directoryPaths: string[] | undefined,
): string | undefined {
  const detail = findSingleFilePathDetail(pathDetails);
  if (!detail) {
    return undefined;
  }
  const verbMatch = FILE_ACTION_VERB_PATTERN.exec(text);
  if (!verbMatch) {
    return undefined;
  }
  const verb = verbMatch[1]!;
  const rest = text.slice(verbMatch[0].length);
  if (rest.startsWith("`")) {
    return undefined;
  }
  const baseName = pathBaseName(detail.path);
  if (!baseName) {
    return undefined;
  }
  const caseInsensitive = isWindowsFilesystemPath(detail.path);
  const match = matchKnownTargetWithSuffix(rest, baseName, caseInsensitive);
  if (!match) {
    return undefined;
  }
  const displayPath = formatPathRelativeToDirectories(detail.path, directoryPaths);
  if (!displayPath || displayPath === "." || samePathText(displayPath, baseName, caseInsensitive)) {
    return undefined;
  }
  return `${verb} ${displayPath}${match.suffix}`;
}

function findSingleFilePathDetail(
  details: AppServerThreadActivityEntry["details"],
): (AppServerThreadActivityEntry["details"][number] & { path: string }) | undefined {
  let matched: (AppServerThreadActivityEntry["details"][number] & { path: string }) | undefined;
  for (const detail of details) {
    if (typeof detail.path !== "string" || detail.path.length === 0) {
      continue;
    }
    if (
      (detail.kind !== "read" && detail.kind !== "write")
      || /^https?:\/\//iu.test(detail.path)
    ) {
      return undefined;
    }
    if (!matched) {
      matched = detail as typeof detail & { path: string };
    } else if (matched.path !== detail.path) {
      return undefined;
    }
  }
  return matched;
}

function matchKnownTargetWithSuffix(
  rest: string,
  target: string,
  caseInsensitive: boolean,
): { matchedLength: number; suffix: string } | undefined {
  if (!target) {
    return undefined;
  }
  const matchedLength = matchPathPrefixAt(
    rest,
    0,
    target,
    caseInsensitive,
    hasNonAscii(rest) || hasNonAscii(target),
  );
  if (matchedLength <= 0) {
    return undefined;
  }
  const suffix = rest.slice(matchedLength);
  return TRAILING_PAREN_SUFFIXES_PATTERN.test(suffix)
    ? { matchedLength, suffix }
    : undefined;
}

/**
 * Match `target` at `offset` inside `text`, returning the exact UTF-16 length
 * consumed in `text` (or -1 on mismatch). Uses a fast exact check for ASCII
 * and falls back to grapheme-cluster comparison with NFC normalization and
 * optional case folding so macOS NFD paths and Windows length-changing case
 * folds (e.g. `İ` ↔ `i\u0307`) never misalign UTF-16 slice indices.
 */
function matchPathPrefixAt(
  text: string,
  offset: number,
  target: string,
  caseInsensitive: boolean,
  unicodeAware: boolean,
  precomputedTargetNormalizedClusters?: string[],
): number {
  if (!target) {
    return -1;
  }
  if (!unicodeAware) {
    if (offset + target.length > text.length) {
      return -1;
    }
    if (!caseInsensitive) {
      return text.startsWith(target, offset) ? target.length : -1;
    }
    return text.slice(offset, offset + target.length).toLowerCase() === target.toLowerCase()
      ? target.length
      : -1;
  }
  if (!caseInsensitive && text.startsWith(target, offset)) {
    return target.length;
  }

  const targetNormalizedClusters = precomputedTargetNormalizedClusters
    ?? splitGraphemes(target).map((cluster) =>
      normalizePathCluster(cluster, caseInsensitive),
    );
  const firstTarget = targetNormalizedClusters[0];
  if (!firstTarget) {
    return -1;
  }

  // O(1) fast-reject before slicing or invoking `Intl.Segmenter`: when the
  // target begins with a single ASCII code unit and `text` at `offset` (plus
  // its immediate successor, if any) is pure ASCII, cluster 0 in `text` is
  // guaranteed to be `text[offset]` verbatim with no combining marks.
  if (firstTarget.length === 1 && firstTarget.charCodeAt(0) < 0x80) {
    const textCode = text.charCodeAt(offset);
    if (
      textCode < 0x80
      && (offset + 1 >= text.length || text.charCodeAt(offset + 1) < 0x80)
    ) {
      const normalizedTextCode =
        caseInsensitive && textCode >= 0x41 && textCode <= 0x5a
          ? textCode + 0x20
          : textCode;
      if (normalizedTextCode !== firstTarget.charCodeAt(0)) {
        return -1;
      }
    }
  }

  // Bound the slice scanned and iterate `Intl.Segmenter` lazily so mismatches
  // stop at cluster 0 instead of materializing the full lookahead window.
  const maxWindow = Math.min(text.length - offset, target.length * 4 + 16);
  let index = 0;
  let consumedUtf16 = 0;
  for (const cluster of iterateGraphemes(text.slice(offset, offset + maxWindow))) {
    if (normalizePathCluster(cluster, caseInsensitive) !== targetNormalizedClusters[index]) {
      return -1;
    }
    consumedUtf16 += cluster.length;
    index += 1;
    if (index === targetNormalizedClusters.length) {
      return consumedUtf16;
    }
  }
  return -1;
}

function normalizePathCluster(cluster: string, caseInsensitive: boolean): string {
  const nfc = cluster.normalize("NFC");
  return caseInsensitive ? nfc.toLowerCase().normalize("NFC") : nfc;
}

function hasNonAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) {
      return true;
    }
  }
  return false;
}

function pathBaseName(value: string): string {
  return value.split(/[\\/]/u).filter(Boolean).at(-1) ?? value;
}

function samePathText(left: string, right: string, caseInsensitive: boolean): boolean {
  const normalizedLeft = left.normalize("NFC");
  const normalizedRight = right.normalize("NFC");
  return caseInsensitive
    ? normalizedLeft.toLowerCase().normalize("NFC") === normalizedRight.toLowerCase().normalize("NFC")
    : normalizedLeft === normalizedRight;
}

function isPathTextBoundary(
  character: string | undefined,
  position: "before" | "after",
): boolean {
  if (
    character === undefined
    || /[\s`'"()[\]{}<>,;:!?=|「」『』（）【】《》〈〉、。：；，！？“”‘’]/u.test(character)
  ) {
    return true;
  }
  return position === "after" && (character === "/" || character === "\\");
}
