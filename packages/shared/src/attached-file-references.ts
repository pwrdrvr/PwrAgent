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
 */
export function codexFileReferenceMimeTypes(preamble: string): Map<string, string> {
  const mimeTypes = new Map<string, string>();
  for (const line of preamble.split("\n")) {
    const reference = /^- .*?: (.+?) \((.*)\)$/u.exec(line);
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

const ACP_LOCAL_FILE_REFERENCE =
  /^\[Local file reference: (.*?) \(((?:\/|[A-Za-z]:[\\/]|\\\\).*?)\)(?: \| (.*))?\]$/u;
const ACP_PREVIEW_LABELS = new Set([
  "Validated text preview:",
  "Validated text preview (truncated):",
]);
const ACP_PREVIEW_OPEN = "<pwragent-local-file-preview>";
const ACP_PREVIEW_CLOSE = "</pwragent-local-file-preview>";

/**
 * Split ACP local-file reference blocks out of one text: the remaining text,
 * and a file part for each block. A block's validated text preview, which
 * only the agent needs, goes with it.
 */
export function extractAcpLocalFileReferences(text: string): {
  files: AppServerThreadFilePart[];
  text: string;
} {
  const lines = text.split("\n");
  const kept: string[] = [];
  const files: AppServerThreadFilePart[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const reference = ACP_LOCAL_FILE_REFERENCE.exec(lines[index]!);
    if (!reference?.[1] || !reference[2]) {
      kept.push(lines[index]!);
      continue;
    }
    const mimeType = reference[3]
      ? /(?:^|\| )Type: ([^|]+?)(?: \||$)/u.exec(reference[3])?.[1]?.trim()
      : undefined;
    files.push({
      type: "file",
      name: reference[1],
      path: reference[2],
      ...(mimeType ? { mimeType } : {}),
    });
    const close = ACP_PREVIEW_LABELS.has(lines[index + 1] ?? "")
      && lines[index + 2] === ACP_PREVIEW_OPEN
      ? lines.indexOf(ACP_PREVIEW_CLOSE, index + 3)
      : -1;
    if (close !== -1) index = close;
  }
  if (files.length === 0) return { files, text };
  return { files, text: kept.join("\n").replace(/\n{3,}/gu, "\n\n").trim() };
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
