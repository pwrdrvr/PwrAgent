/**
 * How a local file PwrAgent attached to a turn comes back in the transcript
 * when the backend, not PwrAgent, echoes the user message.
 *
 * - Codex: each file is a `mention` input carrying the owner's retained path,
 *   after a generated text preamble listing the files for the model. The
 *   preamble is ours, not the operator's words, so readers drop it, and the
 *   mention becomes the message's file part.
 * - ACP: each file is a `[Local file reference: <name> (<path>) | ...]` text
 *   block, which the agent replays verbatim. Readers turn the block into a
 *   file part.
 */
import type {
  AppServerThreadFilePart,
  AppServerThreadMessagePart,
} from "./contracts/normalized-app-server";

export const CODEX_FILE_REFERENCE_PREAMBLE_HEADER =
  "Files attached or referenced from PwrAgent are available locally for this turn:";
export const CODEX_FILE_REFERENCE_PREAMBLE_TRAILER =
  "PwrAgent provided local path references rather than raw file payloads. Small validated text previews may appear above; use local tools to inspect files as needed.";

export function isCodexFileReferencePreamble(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith(CODEX_FILE_REFERENCE_PREAMBLE_HEADER)
    && trimmed.endsWith(CODEX_FILE_REFERENCE_PREAMBLE_TRAILER);
}

/**
 * The declared type of each file the preamble lists, by path. A mention has
 * only a name and a path. Lines read `- <name>: <path> (Type: <mime> | ...)`.
 * A name can itself contain `: ` or a line break; a retained path cannot
 * contain `: `, so the path is what follows the line's last `: `.
 */
export function codexFileReferenceMimeTypes(preamble: string): Map<string, string> {
  const mimeTypes = new Map<string, string>();
  for (const line of preamble.split("\n")) {
    const reference = /^.*: ((?:\/|[A-Za-z]:[\\/]|\\\\).*?) \(((?:Type|Size): [^()]*)\)$/u.exec(line);
    const mimeType = reference?.[2]
      ? /(?:^|\| )Type: ([^|]+?)(?: \||$)/u.exec(reference[2])?.[1]?.trim()
      : undefined;
    if (reference?.[1] && mimeType) mimeTypes.set(reference[1], mimeType);
  }
  return mimeTypes;
}

/** Whether a path is an absolute local path on any owner platform. */
function isAbsoluteLocalPath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");
}

function basename(value: string): string {
  const segments = value.split(/[\\/]/u);
  return segments[segments.length - 1] || value;
}

/**
 * The file part for one Codex `mention` input. Codex also mentions apps and
 * plugins (`app://`, `plugin://`); only an absolute local path is a file.
 */
export function codexMentionFilePart(
  mention: { name?: unknown; path?: unknown },
  mimeTypes?: ReadonlyMap<string, string>,
): AppServerThreadFilePart | undefined {
  const filePath = typeof mention.path === "string" ? mention.path.trim() : "";
  if (!filePath || !isAbsoluteLocalPath(filePath)) return undefined;
  const name = typeof mention.name === "string" && mention.name.trim()
    ? mention.name.trim()
    : basename(filePath);
  const mimeType = mimeTypes?.get(filePath);
  return { type: "file", name, path: filePath, ...(mimeType ? { mimeType } : {}) };
}

const ACP_REFERENCE_PREFIX = "[Local file reference: ";
/**
 * A reference is one line: a name, an absolute path, and short metadata.
 * Bounding how far one candidate is read keeps a long line of unclosed
 * prefixes linear instead of rescanning the rest of the line each time.
 */
const ACP_REFERENCE_MAX_LENGTH = 8192;
const ACP_PREVIEW_OPENERS = [
  "\nValidated text preview:\n<pwragent-local-file-preview>\n",
  "\nValidated text preview (truncated):\n<pwragent-local-file-preview>\n",
];
const ACP_PREVIEW_CLOSE = "\n</pwragent-local-file-preview>";

function startsAbsolutePath(text: string, index: number): boolean {
  return text[index] === "/"
    || (text[index] === "\\" && text[index + 1] === "\\")
    || (/[A-Za-z]/u.test(text[index] ?? "") && text[index + 1] === ":"
      && (text[index + 2] === "\\" || text[index + 2] === "/"));
}

/**
 * Parse `[Local file reference: <name> (<path>)]` or
 * `[Local file reference: <name> (<path>) | <metadata>]` at `start`. A replay
 * can join the prompt's blocks with a newline or with nothing at all
 * (several blocks streamed into one message), so a block can start and end
 * mid-line.
 */
function parseAcpLocalFileReference(text: string, start: number): {
  end: number;
  file: AppServerThreadFilePart;
} | undefined {
  const window = text.slice(start, start + ACP_REFERENCE_MAX_LENGTH);
  const lineEnd = window.indexOf("\n");
  const close = window.indexOf("]", ACP_REFERENCE_PREFIX.length);
  if (close === -1 || (lineEnd !== -1 && close > lineEnd)) return undefined;
  const inner = window.slice(ACP_REFERENCE_PREFIX.length, close);
  const metadataAt = inner.endsWith(")") ? -1 : inner.lastIndexOf(") | ");
  const head = metadataAt === -1 ? inner : inner.slice(0, metadataAt + 1);
  if (!head.endsWith(")")) return undefined;
  let open = head.indexOf(" (");
  while (open !== -1 && !startsAbsolutePath(head, open + 2)) open = head.indexOf(" (", open + 1);
  if (open <= 0) return undefined;
  const name = head.slice(0, open);
  const filePath = head.slice(open + 2, -1);
  const metadata = metadataAt === -1 ? undefined : inner.slice(metadataAt + 4);
  const mimeType = metadata
    ? /(?:^|\| )Type: ([^|]+?)(?: \||$)/u.exec(metadata)?.[1]?.trim()
    : undefined;
  return {
    end: start + close + 1,
    file: { type: "file", name, path: filePath, ...(mimeType ? { mimeType } : {}) },
  };
}

/**
 * Split ACP local-file reference blocks out of one text: the remaining text,
 * and a file part for each block. A block's validated text preview, which
 * only the agent needs, goes with it.
 */
export function extractAcpLocalFileReferences(text: string): {
  files: AppServerThreadFilePart[];
  text: string;
} {
  const files: AppServerThreadFilePart[] = [];
  let output = "";
  let cursor = 0;
  for (let start = text.indexOf(ACP_REFERENCE_PREFIX); start !== -1;) {
    const reference = parseAcpLocalFileReference(text, start);
    if (!reference) {
      start = text.indexOf(ACP_REFERENCE_PREFIX, start + 1);
      continue;
    }
    files.push(reference.file);
    output += text.slice(cursor, start);
    let end = reference.end;
    const opener = ACP_PREVIEW_OPENERS.find((candidate) => text.startsWith(candidate, end));
    if (opener) {
      const previewClose = text.indexOf(ACP_PREVIEW_CLOSE, end + opener.length - 1);
      if (previewClose !== -1) end = previewClose + ACP_PREVIEW_CLOSE.length;
    }
    // A block that filled whole lines takes its line break with it.
    if ((output === "" || output.endsWith("\n")) && text[end] === "\n") end += 1;
    cursor = end;
    start = text.indexOf(ACP_REFERENCE_PREFIX, end);
  }
  if (files.length === 0) return { files, text };
  output += text.slice(cursor);
  return { files, text: output.replace(/\n{3,}/gu, "\n\n").trim() };
}

/**
 * A user message's parts with ACP reference blocks shown as file parts. A
 * file already present by path (a recorded attachment part) is not added
 * twice.
 */
export function withAcpLocalFileReferenceParts(
  parts: AppServerThreadMessagePart[],
): AppServerThreadMessagePart[] {
  if (!parts.some((part) => part.type === "text" && part.text.includes("[Local file reference: "))) {
    return parts;
  }
  const knownPaths = new Set(parts.flatMap((part) =>
    part.type === "file" && part.path ? [part.path] : []));
  const output: AppServerThreadMessagePart[] = [];
  const files: AppServerThreadFilePart[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      output.push(part);
      continue;
    }
    const extracted = extractAcpLocalFileReferences(part.text);
    if (extracted.files.length === 0) {
      output.push(part);
      continue;
    }
    if (extracted.text) output.push({ ...part, text: extracted.text });
    for (const file of extracted.files) {
      if (file.path && knownPaths.has(file.path)) continue;
      if (file.path) knownPaths.add(file.path);
      files.push(file);
    }
  }
  return [...output, ...files];
}
