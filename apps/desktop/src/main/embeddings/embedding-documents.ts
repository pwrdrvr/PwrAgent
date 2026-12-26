import { dirname, extname, isAbsolute, resolve } from "node:path";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { EmbeddingError } from "@pwragent/owner-core/embeddings";
import { EMBEDDING_LIMITS, type EmbeddingPurpose, type EmbeddingSpace } from "@pwragent/shared/embeddings";
import { checkHostFilePathSafety, readSafeRegularFileBounded } from "../host-path-safety";
import {
  DECISION_INPUT_FILE_MAX_BYTES,
  DecisionFileError,
  parseDecisionInputsFileContent,
  type DecisionFileAccess,
} from "../openai-decisions/decision-io-files";
import { pdfTextPages } from "../pdf/pdf-page-renderer";
import { MANAGED_EMBEDDING_MODEL, MANAGED_EMBEDDING_REVISION } from "./managed-embedding-manifest";

export const MAX_EMBEDDING_FILE_INPUTS = 500;
const MAX_CHUNKS = 4096;
const MAX_CELLS = MAX_EMBEDDING_FILE_INPUTS * EMBEDDING_LIMITS.maxDimensions;
type Part = { text: string; page?: number };
/** Paths that usually hold credentials. Their text is never read for a model. */
export const SENSITIVE_PATH = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.env(?:\.[^\\/]*)?|\.credentials\.json|auth\.json|\.npmrc|\.netrc|\.git-credentials)(?:[\\/]|$)/iu;
type Source = { sourceIndex: number; chunkIndex: number; page?: number };

export function requireLocalPath(path: string, access: DecisionFileAccess) {
  if (SENSITIVE_PATH.test(path) || !isAbsolute(path) || !checkHostFilePathSafety(path, { approvedRoots: access.allowedRoots }).ok) {
    throw new DecisionFileError("file_access_denied", "Expected an absolute local file path.");
  }
}

async function readSource(path: string, access: DecisionFileAccess, maxBytes: number, externalPath: boolean) {
  requireLocalPath(path, access);
  const source = await resolveReadableLocalFilePath(path, {
    ...access, allowedRoots: externalPath ? undefined : access.allowedRoots,
  });
  if (!source.ok) throw new DecisionFileError("file_access_denied", "Input file unavailable.");
  requireLocalPath(source.path, access);
  const { bytes } = await readSafeRegularFileBounded(source.path, { maxBytes });
  return bytes;
}

// Advance by whole code points, preferring a break in the latter half of a
// chunk. No repeated encoding or scanning of the unconsumed document suffix.
export function* documentChunks(text: string, limit: number) {
  let start = 0;
  while (start < text.length) {
    let bytes = 0;
    let end = start;
    let boundary = start;
    while (end < text.length) {
      const code = text.codePointAt(end)!;
      const size = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
      if (bytes + size > limit) break;
      bytes += size;
      end += code > 65535 ? 2 : 1;
      if (bytes >= limit / 2 && (code === 10 || code === 32 || code === 9)) boundary = end;
    }
    if (end === start) throw new EmbeddingError("invalid_input");
    if (end < text.length && boundary > start) end = boundary;
    const chunk = text.slice(start, end);
    if (chunk.trim()) yield chunk;
    start = end;
  }
}

/** How many UTF-8 bytes of text one input may hold beside the purpose prefix. */
export function embeddingInputByteLimit(space: EmbeddingSpace, purpose: EmbeddingPurpose): number {
  // A conservative byte bound for the pinned WordPiece model leaves room
  // for special tokens. A manual server's tokenizer is unknown.
  const managed = space.configVersion === MANAGED_EMBEDDING_REVISION;
  return (managed ? MANAGED_EMBEDDING_MODEL.context - 8 : EMBEDDING_LIMITS.maxInputBytes)
    - Buffer.byteLength(purpose === "query" ? space.queryPrefix : space.documentPrefix);
}

function decode(bytes: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw new EmbeddingError("invalid_input");
  return text;
}

export async function prepareEmbeddingDocuments(
  manifest: string, access: DecisionFileAccess, fullAccess: boolean,
  space: EmbeddingSpace, purpose: EmbeddingPurpose, signal: AbortSignal,
) {
  const bytes = await readSource(manifest, access, DECISION_INPUT_FILE_MAX_BYTES, false);
  const items = parseDecisionInputsFileContent(decode(bytes), manifest);
  if (!items.length || items.length > MAX_EMBEDDING_FILE_INPUTS) throw new EmbeddingError("invalid_input");
  const texts: string[] = [];
  const sources: Source[] = [];
  const cache = new Map<string, Part[]>();
  let remainingBytes = DECISION_INPUT_FILE_MAX_BYTES;
  let remainingPages = 256;
  let remainingChars = DECISION_INPUT_FILE_MAX_BYTES;
  let mapped = false;
  const prefix = purpose === "query" ? space.queryPrefix : space.documentPrefix;
  const limit = embeddingInputByteLimit(space, purpose);

  function split(parts: Part[]) {
    const chunks: Part[] = [];
    for (const part of parts) {
      if (purpose === "query" && Buffer.byteLength(part.text) > limit) throw new EmbeddingError("invalid_input");
      for (const text of documentChunks(part.text, limit)) {
        if (chunks.length === MAX_CHUNKS) throw new EmbeddingError("invalid_input");
        chunks.push({ text, page: part.page });
      }
    }
    if (!chunks.length) throw new EmbeddingError("invalid_input");
    return chunks;
  }

  async function referenced(path: string) {
    if (!path.trim() || path.includes("\0")) throw new EmbeddingError("invalid_input");
    const file = resolve(dirname(manifest), path);
    if (isAbsolute(path)) requireLocalPath(path, access);
    const key = (isAbsolute(path) ? "absolute:" : "relative:") + file;
    const cached = cache.get(key);
    if (cached) return cached;
    const data = await readSource(file, access, remainingBytes, fullAccess && isAbsolute(path));
    remainingBytes -= data.length;
    signal.throwIfAborted();
    const parts: Part[] = [];
    if (extname(file).toLowerCase() === ".pdf" || data.toString("ascii", 0, 5) === "%PDF-") {
      for await (const part of pdfTextPages(data, remainingPages, remainingChars, signal)) {
        remainingPages--;
        remainingChars -= part.text.length;
        if (part.text.trim()) parts.push(part);
      }
    } else {
      parts.push({ text: decode(data) });
    }
    const chunks = split(parts);
    cache.set(key, chunks);
    return chunks;
  }

  for (const [sourceIndex, item] of items.entries()) {
    signal.throwIfAborted();
    let parts: Part[];
    if (typeof item === "string") {
      parts = split([{ text: item }]);
    } else if (purpose === "document" && item && typeof item === "object"
      && Object.keys(item).length === 1 && "path" in item && typeof item.path === "string") {
      mapped = true;
      parts = await referenced(item.path);
    } else {
      throw new EmbeddingError("invalid_input");
    }
    const nextCount = texts.length + parts.length;
    if (nextCount > MAX_CHUNKS || nextCount * space.dimensions > MAX_CELLS) {
      throw new DecisionFileError("invalid_input", "Split the manifest into smaller jobs.");
    }
    for (const [chunkIndex, { text, page }] of parts.entries()) {
      texts.push(text);
      sources.push({ sourceIndex, chunkIndex, page });
    }
    if (parts.length > 1) mapped = true;
  }
  return { texts, sources: mapped ? sources : undefined, prefix };
}
