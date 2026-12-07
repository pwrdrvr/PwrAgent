type NormalizedDirectoryPath = {
  caseInsensitive: boolean;
  isRootSlash: boolean;
  normalized: string;
  segments: string[];
  separator: "/" | "\\";
};

/**
 * Render filesystem paths in their owning platform's syntax. Protocol and
 * snapshot identifiers may use forward slashes on Windows; leave those ids
 * untouched and format only at the display boundary. Infer from the path,
 * not this machine's OS, because federation also displays remote paths.
 */
export function formatFilesystemPath(value: string): string {
  return isWindowsFilesystemPath(value) ? value.replace(/\//g, "\\") : value;
}

/** Abbreviate a POSIX home path while preserving native Windows syntax. */
export function abbreviateHomePath(value: string, homeDir?: string): string {
  const displayPath = formatFilesystemPath(value);
  if (!displayPath.startsWith("/") || !homeDir?.startsWith("/")) {
    return displayPath;
  }
  const home = homeDir.replace(/\/+$/, "");
  if (!home) return displayPath;
  if (displayPath === home) return "~";
  return displayPath.startsWith(`${home}/`) ? `~${displayPath.slice(home.length)}` : displayPath;
}

/**
 * Display an absolute path relative to the longest known directory that
 * contains it. Relative paths use the separator style of a known Windows
 * directory; absolute paths outside the known directories use native syntax.
 */
export function formatPathRelativeToDirectories(
  value: string,
  directoryPaths: string[] | undefined,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  const normalizedValue = normalizePath(trimmed);
  const valueIsWindowsPath = isWindowsFilesystemPath(trimmed);
  const valueSegments = splitNormalizedPathSegments(normalizedValue);
  const roots = [...(directoryPaths ?? [])]
    .map((root): NormalizedDirectoryPath => {
      const normalized = normalizePath(root);
      const isWindowsRoot = isWindowsFilesystemPath(root);
      const segments = splitNormalizedPathSegments(normalized);
      return {
        caseInsensitive: valueIsWindowsPath || isWindowsRoot,
        isRootSlash: normalized.startsWith("/") && !isWindowsRoot && segments.length === 0,
        normalized,
        segments,
        separator: isWindowsRoot ? "\\" : "/",
      };
    })
    .filter((root) => root.isRootSlash || root.segments.length > 0)
    .sort((left, right) => {
      if (right.segments.length !== left.segments.length) {
        return right.segments.length - left.segments.length;
      }
      return right.normalized.length - left.normalized.length;
    });

  for (const root of roots) {
    if (root.isRootSlash) {
      if (normalizedValue === "/") {
        return ".";
      }
      if (normalizedValue.startsWith("/") && !isWindowsFilesystemPath(trimmed)) {
        const relativeSegments = valueSegments.slice(1);
        if (hasEscapingParentSegment(relativeSegments)) {
          continue;
        }
        return formatSeparators(relativeSegments.join("/") || ".", root.separator);
      }
      continue;
    }

    if (valueSegments.length < root.segments.length) {
      continue;
    }

    let matches = true;
    for (let index = 0; index < root.segments.length; index += 1) {
      if (
        normalizePathSegmentForComparison(valueSegments[index]!, root.caseInsensitive)
        !== normalizePathSegmentForComparison(root.segments[index]!, root.caseInsensitive)
      ) {
        matches = false;
        break;
      }
    }

    if (matches) {
      if (valueSegments.length === root.segments.length) {
        return ".";
      }
      const relativeSegments = valueSegments.slice(root.segments.length);
      if (hasEscapingParentSegment(relativeSegments)) {
        continue;
      }
      return formatSeparators(relativeSegments.join("/") || ".", root.separator);
    }
  }

  if (!isAbsolutePath(trimmed) && !trimmed.startsWith("~/")) {
    const windowsRoot = roots.find((root) => root.separator === "\\");
    if (windowsRoot) {
      return formatSeparators(trimmed, windowsRoot.separator);
    }
  }

  return formatFilesystemPath(trimmed);
}

/**
 * Collect all workspace directory roots owned by a thread (active worktrees,
 * linked directories, and `projectKey`), deduplicated and trimmed, so every
 * surface strips the same prefixes.
 */
export function threadDirectoryPaths(thread: {
  projectKey?: string;
  linkedDirectories?: readonly { path?: string; worktreePath?: string }[];
}): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    paths.push(trimmed);
  };
  for (const directory of thread.linkedDirectories ?? []) {
    push(directory.worktreePath);
    push(directory.path);
  }
  push(thread.projectKey);
  return paths;
}

/**
 * Format a file path for a thread-scoped tooltip or label:
 * - Strip the longest matching non-root thread directory/worktree prefix when
 *   the path lies strictly inside it.
 * - Otherwise (outside the thread's directories, or pointing at a directory
 *   root itself), fall back to `abbreviateHomePath`.
 *
 * Expands leading `~/` on both the file path and directory roots when `homeDir`
 * is known so tilde-spelled links match absolute worktree roots.
 */
export function formatThreadFilePath(
  value: string,
  directoryPaths: readonly string[] | undefined,
  homeDir?: string,
): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }
  const expandedValue = expandPosixHomePrefix(trimmed, homeDir);
  const stripRoots = (directoryPaths ?? [])
    .map((root) => root.trim())
    .filter((root) => isNonRootDirectoryPrefix(root))
    .map((root) => expandPosixHomePrefix(root, homeDir))
    .filter((root) => isNonRootDirectoryPrefix(root));

  if (stripRoots.length > 0) {
    const relative = formatPathRelativeToDirectories(expandedValue, stripRoots);
    if (relative && relative !== "." && !isAbsolutePath(relative)) {
      return relative;
    }
  }

  return abbreviateHomePath(expandedValue, homeDir);
}

function formatSeparators(value: string, separator: "/" | "\\"): string {
  return separator === "\\" ? value.replace(/\//g, "\\") : value;
}

/** A local file URL in the owner's path syntax, including UNC authorities. */
export function fileUrlForPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const rooted = normalized.startsWith("/") ? normalized : `/${normalized}`;
  const encoded = encodeURI(rooted).replace(/[?#]/g, (char) => encodeURIComponent(char));
  return rooted.startsWith("//") ? `file:${encoded}` : `file://${encoded}`;
}

export function isAbsolutePath(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("/") || isWindowsFilesystemPath(trimmed);
}

/** Recognize drive-qualified and UNC paths, including normalized snapshots. */
export function isWindowsFilesystemPath(value: string): boolean {
  const trimmed = value.trim();
  return /^[a-z]:[\\/]/i.test(trimmed) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(trimmed);
}

/**
 * Extract the raw destination from a single CommonMark inline link or image
 * slice (e.g. `[Run [1]](C:\work\shot(1).png)`), respecting nested brackets,
 * code spans in the label, angle-bracket destinations, and balanced
 * parentheses per CommonMark.
 */
export function extractInlineMarkdownDestination(source: string | undefined): string | undefined {
  if (!source) {
    return undefined;
  }
  const openBracket = source.startsWith("![") ? 1 : source.startsWith("[") ? 0 : -1;
  if (openBracket < 0) {
    return undefined;
  }

  let index = openBracket + 1;
  let bracketDepth = 1;
  let unmatchedBacktickLengths: Set<number> | undefined;
  while (index < source.length && bracketDepth > 0) {
    const ch = source[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "`") {
      let tickEnd = index;
      while (tickEnd < source.length && source[tickEnd] === "`") {
        tickEnd += 1;
      }
      const runLength = tickEnd - index;
      if (!unmatchedBacktickLengths?.has(runLength)) {
        // CommonMark code spans match an exact-length closing backtick run,
        // and backslashes inside a code span are literal.
        let search = tickEnd;
        let closedAt = -1;
        while (search < source.length) {
          const nextTick = source.indexOf("`", search);
          if (nextTick < 0) {
            break;
          }
          let closeEnd = nextTick;
          while (closeEnd < source.length && source[closeEnd] === "`") {
            closeEnd += 1;
          }
          if (closeEnd - nextTick === runLength) {
            closedAt = closeEnd;
            break;
          }
          search = closeEnd;
        }
        if (closedAt >= 0) {
          index = closedAt;
          continue;
        }
        unmatchedBacktickLengths ??= new Set();
        unmatchedBacktickLengths.add(runLength);
      }
      index = tickEnd;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        index += 1;
        break;
      }
    }
    index += 1;
  }

  if (bracketDepth !== 0 || source[index] !== "(") {
    return undefined;
  }
  index += 1;
  while (index < source.length && /\s/.test(source[index]!)) {
    index += 1;
  }
  if (index >= source.length) {
    return undefined;
  }

  if (source[index] === "<") {
    const destStart = index + 1;
    let cursor = destStart;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === "\r" || ch === "\n") {
        return undefined;
      }
      if (ch === ">") {
        return cursor > destStart ? source.slice(destStart, cursor) : undefined;
      }
      cursor += 1;
    }
    return undefined;
  }

  const destStart = index;
  let parenDepth = 0;
  let cursor = destStart;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (/\s/.test(ch)) {
      break;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        break;
      }
      parenDepth -= 1;
    }
    cursor += 1;
  }
  return cursor > destStart ? source.slice(destStart, cursor) : undefined;
}

function normalizePath(value: string): string {
  const trimmed = value.trim();
  const normalized = isWindowsFilesystemPath(trimmed) ? trimmed.replace(/\\/g, "/") : trimmed;
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function splitNormalizedPathSegments(normalized: string): string[] {
  if (!normalized || normalized === "/") {
    return [];
  }
  const cleanTail = (tail: string): string[] =>
    tail.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  // Preserve leading `//` for UNC / extended Windows roots (`//server/share`, `//?/C:`)
  // as an explicit marker so UNC paths never collide with ordinary POSIX paths.
  if (normalized.startsWith("//") && !normalized.startsWith("///")) {
    return ["//", ...cleanTail(normalized.slice(2))];
  }
  if (normalized.startsWith("/")) {
    const segments = cleanTail(normalized.replace(/^\/+/, ""));
    return segments.length > 0 ? ["/", ...segments] : [];
  }
  return cleanTail(normalized);
}

function hasEscapingParentSegment(segments: readonly string[]): boolean {
  let depth = 0;
  for (const segment of segments) {
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) {
        return true;
      }
    } else {
      depth += 1;
    }
  }
  return false;
}

function expandPosixHomePrefix(value: string, homeDir: string | undefined): string {
  if (!homeDir?.startsWith("/") || !value.startsWith("~")) {
    return value;
  }
  const home = homeDir.replace(/\/+$/, "");
  if (!home) {
    return value;
  }
  if (value === "~") {
    return home;
  }
  if (value.startsWith("~/")) {
    return `${home}${value.slice(1)}`;
  }
  return value;
}

function isNonRootDirectoryPrefix(root: string): boolean {
  if (!root) {
    return false;
  }
  const normalized = normalizePath(root);
  const segments = splitNormalizedPathSegments(normalized);
  if (root.startsWith("~/")) {
    return segments.length >= 2;
  }
  if (isWindowsFilesystemPath(root)) {
    return segments[0] === "//" ? segments.length >= 3 : segments.length >= 2;
  }
  if (root.startsWith("/")) {
    return segments.length >= 2;
  }
  return false;
}

function normalizePathSegmentForComparison(
  segment: string,
  caseInsensitive: boolean,
): string {
  // Normalize to NFC before and after case folding so macOS NFD paths match
  // NFC roots and length-changing Unicode case folds (e.g. U+0130 `İ` ↔ `i\u0307`)
  // compare equal without corrupting UTF-16 slice offsets.
  const nfc = segment.normalize("NFC");
  return caseInsensitive ? nfc.toLowerCase().normalize("NFC") : nfc;
}
