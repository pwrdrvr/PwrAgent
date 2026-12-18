import type { NavigationDirectoryView as NavigationDirectorySummary } from "./navigation-loaded-rows";
import { formatFilesystemPath, isWindowsFilesystemPath } from "@pwragent/shared/path-display";
import {
  isReferenceableDirectory,
  rankDirectoryMentionMatches,
} from "@pwragent/shared/directory-mention-match";
import { expandTildePath, getHomeDir, tildifyPath } from "./tildify-path";
import { parseSkillMentionParts } from "./skill-mentions";

/**
 * Composer `@`-directory references.
 *
 * Typing `@` in the composer opens an autocomplete over the tracked
 * directories (the same population as the project picker). Committing a
 * candidate inserts a chip, serialized as `[@label](~/path)`. At send time
 * `listReferencedDirectories` resolves those chips to tracked directories
 * and the caller links them to the thread. Deleting the chip removes the
 * reference.
 *
 * Only a chip is a reference. A path typed or pasted as plain text (a log
 * line, a diagnostics block, a stack trace) names a project without asking
 * to work in it, and linking it filed the thread under that project.
 */

export type DirectoryReferenceTrigger = {
  end: number;
  query: string;
  start: number;
};

/**
 * Match an in-progress `@` token immediately before the caret, mirroring
 * `findSkillTrigger`'s shape for `$` skills. The `@` must start the text
 * or follow whitespace, so email-like text (`user@example.com`) never
 * triggers. Path-ish query characters are allowed for narrowing.
 */
export function findDirectoryReferenceTrigger(
  text: string,
  caret: number,
): DirectoryReferenceTrigger | undefined {
  const prefix = text.slice(0, caret);
  const match = /(?:^|[\s\p{Ps}\p{Pi}])@([A-Za-z0-9._~:/\\-]*)$/u.exec(prefix);
  if (!match) {
    return undefined;
  }

  const start = prefix.length - match[0].length + match[0].lastIndexOf("@");
  return {
    start,
    end: caret,
    query: match[1] ?? "",
  };
}

const CANDIDATE_LIMIT = 10;

export type ReferenceDirectory = Pick<NavigationDirectorySummary,
  "key" | "kind" | "label" | "path" | "latestUpdatedAt"
>;

/** Filter a stale page or a page from an older owner. */
export function filterDirectoryReferenceCandidates<T extends ReferenceDirectory>(
  directories: readonly T[],
  query: string,
): T[] {
  return rankDirectoryMentionMatches(directories, query, getHomeDir()).slice(0, CANDIDATE_LIMIT);
}

/** The text committed into the draft for a referenced directory. */
export function buildDirectoryReferenceInsertText(
  directory: Pick<NavigationDirectorySummary, "path">,
  homeDir: string | undefined = getHomeDir(),
): string {
  return tildifyPath(directory.path ?? "", homeDir);
}

/**
 * Display label for a composer file reference: the path's basename.
 * Handles both separators (a Windows path pasted on macOS still labels
 * sensibly) and trailing separators; falls back to the input when no
 * segment survives.
 */
export function fileLabelFromPath(path: string): string {
  const segments = path.split(/[/\\]/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? path;
}

/**
 * Hover copy for a file-reference chip/pill: just the tilde path. Unlike
 * directory references there is no "linked to the thread" suffix — the
 * file rides along as a path in the outgoing text, nothing gets linked.
 */
export function buildFileReferenceTooltip(
  path: string,
  homeDir: string | undefined = getHomeDir(),
): string {
  return tildifyPath(path, homeDir);
}

/** Hover copy shared by the editor chip and the setup-row pill. */
export function buildDirectoryReferenceTooltip(
  path: string,
  homeDir: string | undefined = getHomeDir(),
): string {
  return `${tildifyPath(path, homeDir)} — linked to the thread when you send`;
}

/**
 * Characters that would break the `[@label](path)` form: `%` so decoding
 * stays lossless, parens because they delimit the destination (both for
 * `parseSkillMentionParts` and CommonMark), and whitespace because a
 * CommonMark destination cannot contain an unescaped space. Backslashes
 * must survive CommonMark escape processing, especially the UNC prefix.
 */
const MARKDOWN_DESTINATION_UNSAFE = /[%()\\\s]/g;

function encodeMarkdownDestination(path: string): string {
  return path.replace(MARKDOWN_DESTINATION_UNSAFE, (char) =>
    encodeURIComponent(char) === char
      ? `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
      : encodeURIComponent(char),
  );
}

/**
 * Inverse of encodeMarkdownDestination for hydration. Tolerates paths
 * that were never encoded (hand-authored links, older drafts). An escape
 * that starts no UTF-8 character, such as the literal `%aa` in a file
 * named `a%aa.rs`, stays as written; the escapes around it still decode.
 */
export function decodeMarkdownDestination(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path.replace(/(?:%[0-9a-f]{2})+/gi, decodeEscapeRun);
  }
}

function decodeEscapeRun(run: string): string {
  const escapes = run.match(/%[0-9a-f]{2}/gi) ?? [];
  let decoded = "";
  let index = 0;
  while (index < escapes.length) {
    // A UTF-8 character is one to four bytes; take the first length that
    // decodes, or keep this escape literal.
    let length = 1;
    let character: string | undefined;
    for (; length <= 4 && index + length <= escapes.length; length += 1) {
      try {
        character = decodeURIComponent(escapes.slice(index, index + length).join(""));
        break;
      } catch {
        // Not a complete character yet.
      }
    }
    if (character === undefined) {
      decoded += escapes[index];
      index += 1;
    } else {
      decoded += character;
      index += length;
    }
  }
  return decoded;
}

/**
 * Serialized form of a directory-reference chip in the canonical draft
 * and outgoing text: `[@label](~/path)`. A markdown link keeps the path
 * bounded — text typed flush against the chip cannot glue onto it the
 * way a bare tilde path could — and gives the transcript renderer and
 * `parseSkillMentionParts` a self-describing form to chip/hydrate from.
 * Unsafe destination characters (parens, spaces, `%`) are percent-encoded
 * so paths like `~/Backup (old)/repo` survive the round trip. A label
 * that would break the link syntax (brackets, newlines) falls back to
 * the bare tilde path — still glue-resistant at send time because the
 * token state drives the attach, just without a transcript chip.
 */
export function buildDirectoryReferenceMarkdown(
  reference: { label: string; path: string },
  homeDir: string | undefined = getHomeDir(),
): string {
  const tilde = tildifyPath(reference.path, homeDir);
  if (/[[\]\r\n]/.test(reference.label)) {
    return tilde;
  }
  return `[@${reference.label}](${encodeMarkdownDestination(tilde)})`;
}

/** Shared comparison key for scanned paths, restored tokens, and exclusions. */
export function normalizeDirectoryReferencePath(value: string): string {
  return formatFilesystemPath(value)
    .replace(isWindowsFilesystemPath(value) ? /[/\\]+$/ : /\/+$/, "");
}

// Index both separators as edges. Only the queried path's native separator
// establishes descent, so a backslash in a POSIX filename stays literal.
const PATH_PARTS = /[^/\\]+|[/\\]/g;

type ReferencePathNode = {
  children: Map<string, ReferencePathNode>;
  exact?: boolean;
};

class ReferencePathIndex {
  private readonly root: ReferencePathNode = { children: new Map() };

  add(path: string): void {
    let node = this.root;
    for (const part of path.match(PATH_PARTS) ?? []) {
      let child = node.children.get(part);
      if (!child) {
        child = { children: new Map() };
        node.children.set(part, child);
      }
      node = child;
    }
    node.exact = true;
  }

  matches(path: string, includeExact: boolean): boolean {
    let node = this.root;
    for (const part of path.match(PATH_PARTS) ?? []) {
      const child = node.children.get(part);
      if (!child) return false;
      node = child;
    }
    return (includeExact && node.exact)
      || node.children.has(isWindowsFilesystemPath(path) ? "\\" : "/");
  }
}

/**
 * Resolve a draft's `@` chips to the tracked directories they reference —
 * the tilde-shortened form, the absolute form, or a file chip under either.
 * Paths in the draft's plain text are ignored. The result drives which
 * directories get linked to the thread at send time. `excludePaths` drops
 * directories that are already linked (the launchpad's own directory, a
 * thread's existing linked directories).
 */
export function listReferencedDirectories(
  draft: string,
  directories: NavigationDirectorySummary[],
  options?: {
    excludePaths?: string[];
    homeDir?: string;
    /**
     * Chip targets the draft text cannot carry: a chip whose label breaks
     * the link syntax serializes as a bare path, which the scan ignores.
     */
    referencePaths?: string[];
  },
): NavigationDirectorySummary[] {
  const homeDir = options?.homeDir ?? getHomeDir();
  const destinations = [
    ...(draft ? parseSkillMentionParts(draft) : [])
      .flatMap((part) => part.type === "directory" ? [decodeMarkdownDestination(part.path)] : []),
    ...(options?.referencePaths ?? []),
  ]
    .map((path) => normalizeDirectoryReferencePath(expandTildePath(path, homeDir)))
    .filter(Boolean);
  if (destinations.length === 0) {
    return [];
  }
  const trimPath = (value: string) => value
    .replace(isWindowsFilesystemPath(value) ? /[/\\]+$/ : /\/+$/, "");
  const excluded = new Set(
    (options?.excludePaths ?? [])
      .filter((path): path is string => Boolean(path))
      .map(normalizeDirectoryReferencePath),
  );
  const destinationIndex = new ReferencePathIndex();
  for (const destination of destinations) {
    destinationIndex.add(destination);
  }
  const containsPath = (path: string): boolean => {
    const target = normalizeDirectoryReferencePath(expandTildePath(path, homeDir));
    return Boolean(target) && destinationIndex.matches(target, true);
  };
  // An already-linked descendant can shadow a loaded ancestor even when
  // its own directory row is outside the loaded page.
  const matchedPaths = new ReferencePathIndex();
  for (const path of excluded) {
    if (containsPath(path)) matchedPaths.add(path);
  }

  const seenPaths = new Set<string>();
  const referenced: { directory: NavigationDirectorySummary; path: string }[] = [];
  for (const directory of directories) {
    if (!isReferenceableDirectory(directory)) {
      continue;
    }
    const storedPath = directory.path;
    const path = trimPath(storedPath);
    const key = normalizeDirectoryReferencePath(path);
    if (!path || seenPaths.has(key)) {
      continue;
    }
    if (containsPath(path)) {
      seenPaths.add(key);
      // Shadow ancestors by stored path. Tilde expansion applies only when matching chips.
      const matchedPath = normalizeDirectoryReferencePath(storedPath);
      referenced.push({ directory, path: matchedPath });
      matchedPaths.add(matchedPath);
    }
  }

  const deepest: NavigationDirectorySummary[] = [];
  for (const { directory, path } of referenced) {
    if (!excluded.has(path) && !matchedPaths.matches(path, false)) {
      deepest.push(directory);
    }
  }
  return deepest;
}
