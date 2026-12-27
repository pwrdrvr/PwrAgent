import type { AppServerBackendKind } from "./contracts/normalized-app-server";
import type { FederationTarget } from "./contracts/federation";

/**
 * Provider that produced a thread artifact document. Kept open-ended so
 * future providers (Codex, Claude, other ACP agents) can plug into the same
 * reviewer without changing its IPC or UI contract.
 */
export type ThreadArtifactProvider = "antigravity" | (string & {});

/** One discoverable artifact document belonging to a thread. */
export type ThreadArtifactDocument = {
  /** Stable identifier within the thread (typically the canonical path or relative filename). */
  id: string;
  /** Filename on disk (e.g. `implementation-plan.md`). */
  name: string;
  /** Human-readable title derived from the leading Markdown H1 or filename. */
  title: string;
  /** Absolute path on the thread's owning machine. */
  path: string;
  /** Originating provider/harness. */
  provider: ThreadArtifactProvider;
  /** Optional summary from sidecar metadata (e.g. Antigravity's `.metadata.json`). */
  summary?: string;
  /** ISO-8601 timestamp from sidecar metadata or file mtime. */
  updatedAt?: string;
  /** Milliseconds since epoch, used for deterministic newest-first sorting. */
  updatedAtMs: number;
  /**
   * File mtime. The sidecar's time can lag behind a rewrite, so readers watch
   * this one to notice that the file changed.
   */
  modifiedAtMs?: number;
  /** Whether the agent marked this artifact as user-facing. */
  userFacing?: boolean;
  /** Whether the agent explicitly requested operator feedback/approval. */
  requestFeedback?: boolean;
  /** File size in bytes when known. */
  sizeBytes?: number;
};

export type ListThreadArtifactsRequest = {
  thread: { backend: AppServerBackendKind; threadId: string };
  federationTarget?: FederationTarget;
};

export type ListThreadArtifactsResponse = {
  artifacts: ThreadArtifactDocument[];
  /** Set when the thread's artifacts live on another machine or cannot be listed here. */
  unavailableReason?: string;
  error?: string;
};

export type ArtifactReviewSection = {
  index: number;
  heading?: string;
  level?: number;
  startLine: number;
  endLine: number;
  markdown: string;
  excerpt: string;
};

export type ArtifactReviewComment = {
  id: string;
  sectionIndex: number;
  sectionHeading?: string;
  sectionExcerpt: string;
  comment: string;
};

/** Where a comment was made, kept as the artifact read at that time. */
export type ArtifactReviewAnchor = Pick<
  ArtifactReviewComment,
  "sectionIndex" | "sectionHeading" | "sectionExcerpt"
>;

const ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const ARTIFACT_COMMAND_RE = /^\/artifacts?(?:\s+([\s\S]*))?$/i;

function isClosingFence(line: string, fenceChar: string, fenceLength: number): boolean {
  const escaped = fenceChar === "`" ? "`" : "~";
  const pattern = new RegExp(`^ {0,3}${escaped}{${fenceLength},}[ \\t]*$`);
  return pattern.test(line);
}

function cleanExcerptLine(line: string): string {
  return line
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[>*+-]\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeExcerpt(markdown: string, heading?: string): string {
  const candidates = [
    ...(heading?.trim() ? [heading] : []),
    ...markdown
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("```") && !line.startsWith("~~~")),
  ];
  const compact = candidates
    .map(cleanExcerptLine)
    .find((line) => line.length > 0)
    ?? candidates[0]
    ?? markdown.trim();
  if (compact.length <= 120) {
    return compact;
  }
  return `${compact.slice(0, 117).trimEnd()}...`;
}

function humanizeArtifactFilename(filename: string): string {
  const stem = filename.replace(/\.(?:md|markdown)$/i, "");
  const spaced = stem.replace(/[-_]+/g, " ").trim();
  if (!spaced) {
    return filename;
  }
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Extracts a display title from the first H1 heading outside fenced code
 * blocks, falling back to a humanized version of the filename.
 */
export function extractArtifactTitle(markdown: string, fallbackName: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let activeFence: { char: string; length: number } | undefined;
  for (const line of lines) {
    if (activeFence) {
      if (isClosingFence(line, activeFence.char, activeFence.length)) {
        activeFence = undefined;
      }
      continue;
    }
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      activeFence = { char: fence[1]![0]!, length: fence[1]!.length };
      continue;
    }
    const heading = ATX_HEADING_RE.exec(line);
    if (heading && heading[1]!.length === 1) {
      const cleaned = heading[2]!
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[`*_~]+/g, "")
        .trim();
      if (cleaned) {
        return cleaned;
      }
    }
  }
  return humanizeArtifactFilename(fallbackName);
}

/**
 * Splits a Markdown artifact into reviewable sections so each section still
 * renders as complete Markdown (preserving tables, links, Mermaid, and code
 * fences) while letting the operator attach inline comments to specific
 * sections or blocks.
 */
export function parseArtifactReviewSections(markdown: string): ArtifactReviewSection[] {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) {
    return [];
  }
  const lines = normalized.split("\n");

  type RawSection = {
    heading?: string;
    level?: number;
    startLine: number;
    endLine: number;
    lines: string[];
  };

  const headingSections: RawSection[] = [];
  let sawHeading = false;
  let activeFence: { char: string; length: number } | undefined;
  let current: RawSection | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineNumber = index + 1;

    if (activeFence) {
      if (!current) {
        current = { startLine: lineNumber, endLine: lineNumber, lines: [] };
      }
      current.lines.push(line);
      current.endLine = lineNumber;
      if (isClosingFence(line, activeFence.char, activeFence.length)) {
        activeFence = undefined;
      }
      continue;
    }

    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      if (!current) {
        current = { startLine: lineNumber, endLine: lineNumber, lines: [] };
      }
      current.lines.push(line);
      current.endLine = lineNumber;
      activeFence = { char: fence[1]![0]!, length: fence[1]!.length };
      continue;
    }

    const heading = ATX_HEADING_RE.exec(line);
    if (heading) {
      sawHeading = true;
      if (current && current.lines.some((entry) => entry.trim().length > 0)) {
        headingSections.push(current);
      }
      current = {
        heading: heading[2]!.trim(),
        level: heading[1]!.length,
        startLine: lineNumber,
        endLine: lineNumber,
        lines: [line],
      };
      continue;
    }

    if (!current) {
      if (line.trim().length === 0) {
        continue;
      }
      current = { startLine: lineNumber, endLine: lineNumber, lines: [line] };
    } else {
      current.lines.push(line);
      current.endLine = lineNumber;
    }
  }

  if (current && current.lines.some((entry) => entry.trim().length > 0)) {
    headingSections.push(current);
  }

  // When a document has headings, each heading (plus any non-empty preamble)
  // is a natural review section. When a document has no headings, split on
  // blank lines outside fenced code blocks so individual blocks can be commented.
  const rawSections: RawSection[] = sawHeading
    ? headingSections
    : splitPlainBlocks(lines);

  const sections: ArtifactReviewSection[] = [];
  for (const section of rawSections) {
    const trimmedLines = trimBlankEdgeLines(section.lines, section.startLine);
    if (!trimmedLines) {
      continue;
    }
    const text = trimmedLines.lines.join("\n");
    sections.push({
      index: sections.length,
      ...(section.heading !== undefined ? { heading: section.heading } : {}),
      ...(section.level !== undefined ? { level: section.level } : {}),
      startLine: trimmedLines.startLine,
      endLine: trimmedLines.endLine,
      markdown: text,
      excerpt: summarizeExcerpt(text, section.heading),
    });
  }
  return sections;
}

/**
 * Finds the section an anchor belongs to after the artifact was rewritten:
 * the nearest one with the same heading and excerpt, then the nearest with
 * the same heading. When neither survives, it stays at its old position,
 * within the document, so its comment is still listed. Undefined only when
 * the artifact has no sections.
 */
export function resolveArtifactReviewSection(
  sections: readonly ArtifactReviewSection[],
  anchor: ArtifactReviewAnchor,
): number | undefined {
  const nearest = (matches: (section: ArtifactReviewSection) => boolean): number | undefined => {
    let best: number | undefined;
    for (const section of sections) {
      if (
        matches(section)
        && (best === undefined
          || Math.abs(section.index - anchor.sectionIndex) < Math.abs(best - anchor.sectionIndex))
      ) {
        best = section.index;
      }
    }
    return best;
  };
  return nearest((section) =>
    section.heading === anchor.sectionHeading && section.excerpt === anchor.sectionExcerpt)
    ?? (anchor.sectionHeading === undefined
      ? undefined
      : nearest((section) => section.heading === anchor.sectionHeading))
    ?? (sections.length > 0 ? Math.min(anchor.sectionIndex, sections.length - 1) : undefined);
}

/** Changes whenever the artifact's file does, as far as its listing can tell. */
export function artifactContentRevision(
  artifact: Pick<ThreadArtifactDocument, "modifiedAtMs" | "sizeBytes" | "updatedAtMs">,
): string {
  return `${artifact.modifiedAtMs ?? ""}:${artifact.updatedAtMs}:${artifact.sizeBytes ?? ""}`;
}

function splitPlainBlocks(lines: readonly string[]): Array<{
  startLine: number;
  endLine: number;
  lines: string[];
}> {
  const blocks: Array<{ startLine: number; endLine: number; lines: string[] }> = [];
  let activeFence: { char: string; length: number } | undefined;
  let current: { startLine: number; endLine: number; lines: string[] } | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineNumber = index + 1;

    if (activeFence) {
      if (!current) {
        current = { startLine: lineNumber, endLine: lineNumber, lines: [] };
      }
      current.lines.push(line);
      current.endLine = lineNumber;
      if (isClosingFence(line, activeFence.char, activeFence.length)) {
        activeFence = undefined;
      }
      continue;
    }

    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      if (!current) {
        current = { startLine: lineNumber, endLine: lineNumber, lines: [] };
      }
      current.lines.push(line);
      current.endLine = lineNumber;
      activeFence = { char: fence[1]![0]!, length: fence[1]!.length };
      continue;
    }

    if (line.trim().length === 0) {
      if (current) {
        blocks.push(current);
        current = undefined;
      }
      continue;
    }

    if (!current) {
      current = { startLine: lineNumber, endLine: lineNumber, lines: [line] };
    } else {
      current.lines.push(line);
      current.endLine = lineNumber;
    }
  }

  if (current) {
    blocks.push(current);
  }
  return blocks;
}

function trimBlankEdgeLines(
  lines: readonly string[],
  startLine: number,
): { lines: string[]; startLine: number; endLine: number } | undefined {
  let first = 0;
  let last = lines.length - 1;
  while (first <= last && lines[first]!.trim().length === 0) {
    first += 1;
  }
  while (last >= first && lines[last]!.trim().length === 0) {
    last -= 1;
  }
  if (first > last) {
    return undefined;
  }
  return {
    lines: lines.slice(first, last + 1),
    startLine: startLine + first,
    endLine: startLine + last,
  };
}

/**
 * Parses `/artifact [filter]` or `/artifacts [filter]` drafts. Returns
 * `undefined` for any other draft (including unknown `/artifact-foo` text).
 */
export function parseArtifactSlashCommand(draft: string): { query: string } | undefined {
  const match = ARTIFACT_COMMAND_RE.exec(draft.trim());
  if (!match) {
    return undefined;
  }
  return { query: (match[1] ?? "").trim() };
}

/** Picks the best matching artifact for an optional `/artifact <query>` argument. */
export function matchArtifactByQuery(
  artifacts: readonly ThreadArtifactDocument[],
  query: string,
): ThreadArtifactDocument | undefined {
  const normalized = query.trim().toLowerCase();
  if (!normalized || artifacts.length === 0) {
    return artifacts[0];
  }
  return (
    artifacts.find((artifact) =>
      artifact.name.toLowerCase() === normalized
      || artifact.title.toLowerCase() === normalized)
    ?? artifacts.find((artifact) =>
      artifact.name.toLowerCase().startsWith(normalized)
      || artifact.title.toLowerCase().startsWith(normalized))
    ?? artifacts.find((artifact) =>
      artifact.name.toLowerCase().includes(normalized)
      || artifact.title.toLowerCase().includes(normalized)
      || (artifact.summary?.toLowerCase().includes(normalized) ?? false))
    ?? artifacts[0]
  );
}

/** Formats the reply sent to the thread when the operator approves an artifact. */
export function formatArtifactApprovalReply(
  artifact: Pick<ThreadArtifactDocument, "name" | "path" | "title">,
  note?: string,
): string {
  const trimmedNote = note?.trim();
  const header = `Approved artifact \`${artifact.name}\` (${artifact.path}).`;
  if (!trimmedNote) {
    return `${header} Proceed.`;
  }
  return `${header}\n\n${trimmedNote}`;
}

/**
 * Compiles inline section comments and/or general feedback into a single
 * structured review reply for the thread. Returns `""` when nothing non-empty
 * was entered so empty reviews can never be sent.
 */
export function formatArtifactReviewReply(
  artifact: Pick<ThreadArtifactDocument, "name" | "path" | "title">,
  params: {
    comments: readonly ArtifactReviewComment[];
    generalFeedback?: string;
  },
): string {
  const validComments = params.comments
    .map((entry) => ({ ...entry, comment: entry.comment.trim() }))
    .filter((entry) => entry.comment.length > 0)
    .sort((left, right) => left.sectionIndex - right.sectionIndex);
  const general = params.generalFeedback?.trim() ?? "";

  if (validComments.length === 0 && !general) {
    return "";
  }

  const lines: string[] = [
    `Feedback on artifact \`${artifact.name}\` (${artifact.path}):`,
  ];

  if (validComments.length > 0) {
    lines.push("");
    lines.push("### Section comments");
    for (const item of validComments) {
      const target = item.sectionHeading?.trim()
        ? `**${item.sectionHeading.trim()}**`
        : item.sectionExcerpt.trim()
          ? `**Section ${item.sectionIndex + 1}** ("${item.sectionExcerpt.trim()}")`
          : `**Section ${item.sectionIndex + 1}**`;
      lines.push(`- ${target}: ${item.comment}`);
    }
  }

  if (general) {
    lines.push("");
    if (validComments.length > 0) {
      lines.push("### General feedback");
    }
    lines.push(general);
  }

  return lines.join("\n");
}
