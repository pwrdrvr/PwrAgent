import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  formatPathRelativeToDirectories,
  isWindowsFilesystemPath,
} from "@pwragent/shared/path-display";

export type ActivityPathLabelParts = {
  verb: string;
  dirPrefix: string;
  fileName: string;
  fullPath: string;
  displayPath: string;
  suffix: string;
};

const FILE_ACTION_BASENAME_PATTERN =
  /^(Read|Reading|Listed|Listing|Edited|Editing|Wrote|Writing|Created|Creating|Deleted|Deleting|Updated|Updating|Update|Create|Delete|Add|Added)\s+([^/\s\\`]+?)(\s+\([^)]+\))?$/;

const STRUCTURED_FILE_ACTION_PATTERN =
  /^(Read|Reading|Listed|Listing|Edited|Editing|Wrote|Writing|Created|Creating|Deleted|Deleting|Updated|Updating|Update|Create|Delete|Add|Added|File|Dir)\s+(.+?)(?:(\s+\([^)]+\)))?$/;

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
    (detail): detail is typeof detail & { path: string } => Boolean(detail.path),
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
        && (text === `File ${withoutLeadingSlash}` || text === `Dir ${withoutLeadingSlash}`)
        && withoutLeadingSlash.includes("/")
      ) {
        return `${text.slice(0, text.length - withoutLeadingSlash.length)}${displayPath}`;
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
    .sort((left, right) => right.matchPath.length - left.matchPath.length);
  const windowsMatchText = windowsText ?? text;
  let displayText = "";
  let cursor = 0;

  while (cursor < text.length) {
    const matchingPath = paths.find(
      (path) =>
        (path.windows ? windowsMatchText : text).startsWith(path.matchPath, cursor)
        && hasPathTextBoundaries(text, cursor, path.matchPath.length),
    );
    if (matchingPath) {
      displayText += matchingPath.displayPath;
      cursor += matchingPath.matchPath.length;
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
  const pathDetails = details.filter(
    (detail): detail is typeof detail & { path: string } =>
      typeof detail.path === "string"
      && detail.path.length > 0
      && (detail.kind === "read" || detail.kind === "write")
      && !/^https?:\/\//iu.test(detail.path),
  );
  if (pathDetails.length !== 1) {
    return undefined;
  }
  const detail = pathDetails[0]!;
  const match = STRUCTURED_FILE_ACTION_PATTERN.exec(formattedText);
  if (!match) {
    return undefined;
  }
  const verb = match[1]!;
  const operand = match[2]!;
  const suffix = match[3] ?? "";
  // Preserve backtick-quoted provider labels verbatim without altering markup.
  if (operand.startsWith("`") || operand.endsWith("`")) {
    return undefined;
  }
  const displayPath = formatPathRelativeToDirectories(detail.path, directoryPaths);
  const baseName = pathBaseName(detail.path);
  const caseInsensitive = isWindowsFilesystemPath(detail.path);
  const matchesDisplayPath = samePathText(operand, displayPath, caseInsensitive);
  const matchesBaseName = samePathText(operand, baseName, caseInsensitive);
  if (!matchesDisplayPath && !matchesBaseName) {
    return undefined;
  }
  const { dirPrefix, fileName } = splitDisplayPath(operand);
  return {
    verb,
    dirPrefix,
    fileName,
    fullPath: detail.path,
    displayPath: operand,
    suffix,
  };
}

export function splitDisplayPath(displayPath: string): {
  dirPrefix: string;
  fileName: string;
} {
  const lastForward = displayPath.lastIndexOf("/");
  const lastBackward = displayPath.lastIndexOf("\\");
  const separatorIndex = Math.max(lastForward, lastBackward);
  if (separatorIndex < 0 || separatorIndex === displayPath.length - 1) {
    return { dirPrefix: "", fileName: displayPath };
  }
  return {
    dirPrefix: displayPath.slice(0, separatorIndex + 1),
    fileName: displayPath.slice(separatorIndex + 1),
  };
}

function upgradeBasenameActivityText(
  text: string,
  pathDetails: Array<AppServerThreadActivityEntry["details"][number] & { path: string }>,
  directoryPaths: string[] | undefined,
): string | undefined {
  if (pathDetails.length !== 1) {
    return undefined;
  }
  const detail = pathDetails[0]!;
  if (
    (detail.kind !== "read" && detail.kind !== "write")
    || /^https?:\/\//iu.test(detail.path)
  ) {
    return undefined;
  }
  const match = FILE_ACTION_BASENAME_PATTERN.exec(text);
  if (!match) {
    return undefined;
  }
  const verb = match[1]!;
  const candidateName = match[2]!;
  const suffix = match[3] ?? "";
  const baseName = pathBaseName(detail.path);
  const caseInsensitive = isWindowsFilesystemPath(detail.path);
  if (!samePathText(candidateName, baseName, caseInsensitive)) {
    return undefined;
  }
  const displayPath = formatPathRelativeToDirectories(detail.path, directoryPaths);
  if (!displayPath || displayPath === "." || samePathText(displayPath, candidateName, caseInsensitive)) {
    return undefined;
  }
  return `${verb} ${displayPath}${suffix}`;
}

function pathBaseName(value: string): string {
  return value.split(/[\\/]/u).filter(Boolean).at(-1) ?? value;
}

function samePathText(left: string, right: string, caseInsensitive: boolean): boolean {
  return caseInsensitive
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function hasPathTextBoundaries(
  text: string,
  start: number,
  length: number,
): boolean {
  const before = text[start - 1];
  const after = text[start + length];
  return isPathTextBoundary(before, "before") && isPathTextBoundary(after, "after");
}

function isPathTextBoundary(
  character: string | undefined,
  position: "before" | "after",
): boolean {
  if (character === undefined || /[\s`'"()[\]{}<>,;:!?=|]/.test(character)) {
    return true;
  }
  return position === "after" && (character === "/" || character === "\\");
}
