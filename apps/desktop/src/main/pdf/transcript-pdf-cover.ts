import { createHash } from "node:crypto";
import { open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type {
  ReadTranscriptPdfRequest,
  ReadTranscriptPdfResponse,
  RenderTranscriptPdfCoverRequest,
  RenderTranscriptPdfCoverResponse,
} from "@pwragent/shared/contracts/agent";
import { isResolvedThreadAssetPath } from "../app-server/thread-assets";
import {
  checkHostFilePathSafety,
  readSafeRegularFileBounded,
  resolveCanonicalPwragentRoots,
  SAFE_READ_OPEN_FLAGS,
} from "../host-path-safety";
import { renderComposerPdfPreview } from "./composer-pdf-preview";

const PDF_MAGIC = Buffer.from("%PDF-");
/** Matches the Composer preview's ceiling; larger PDFs keep the plain chip. */
export const MAX_TRANSCRIPT_PDF_COVER_FILE_BYTES = 64 * 1024 * 1024;
/**
 * The Files window's ceiling. A larger PDF still opens in the default app,
 * and the bytes cross IPC in one message.
 */
export const MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES = 64 * 1024 * 1024;
/**
 * Maximum raw PDF bytes returned in one federated `backend.readTranscriptPdf`
 * chunk. Base64-encoded inside a JSON envelope (~2.67 MiB), well under
 * `FEDERATION_MAX_FRAME_BYTES` (16 MiB), so PDFs up to 2 MiB cross in one RPC
 * and a 64 MiB PDF crosses in 32 chunks.
 */
export const MAX_TRANSCRIPT_PDF_CHUNK_BYTES = 2 * 1024 * 1024;
/** Maximum concurrent chunk reads on the owner to cap transient buffer memory. */
export const MAX_ACTIVE_TRANSCRIPT_PDF_READS = 4;
/** Finished covers kept in main, so another window or a remount reuses them. */
export const MAX_CACHED_TRANSCRIPT_PDF_COVERS = 32;

export type ReadRetainedTranscriptPdfChunkRequest = {
  path: string;
  offset?: number;
  maxBytes?: number;
};

export type ReadRetainedTranscriptPdfChunkResponse = {
  dataBase64: string;
  totalBytes: number;
  offset: number;
  bytesRead: number;
  /** Opaque version token across chunks to detect same-size replacement. */
  fileVersion?: string;
};

type RetainedPdf = { resolvedPath: string; size: number; mtimeMs: number; fileVersion: string };
type OpenRetainedPdf = RetainedPdf & { file: FileHandle };

const READ_OPEN_FLAGS = SAFE_READ_OPEN_FLAGS;

function retainedFileVersion(info: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}): string {
  return createHash("sha256")
    .update(`${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`)
    .digest("hex")
    .slice(0, 16);
}

type WaitingPdfRead = {
  resume: () => void;
  next?: WaitingPdfRead;
};

let activeTranscriptPdfReads = 0;
let waitingPdfReadHead: WaitingPdfRead | undefined;
let waitingPdfReadTail: WaitingPdfRead | undefined;

function acquireTranscriptPdfReadSlot(): Promise<void> {
  if (activeTranscriptPdfReads < MAX_ACTIVE_TRANSCRIPT_PDF_READS) {
    activeTranscriptPdfReads += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const waiter: WaitingPdfRead = { resume: resolve };
    if (waitingPdfReadTail) waitingPdfReadTail.next = waiter;
    else waitingPdfReadHead = waiter;
    waitingPdfReadTail = waiter;
  });
}

function releaseTranscriptPdfReadSlot(): void {
  if (waitingPdfReadHead) {
    const waiter = waitingPdfReadHead;
    waitingPdfReadHead = waiter.next;
    if (!waitingPdfReadHead) waitingPdfReadTail = undefined;
    // Hand the reserved slot directly to the next queued reader.
    waiter.resume();
    return;
  }
  activeTranscriptPdfReads = Math.max(0, activeTranscriptPdfReads - 1);
}

/**
 * A transcript path arrives from stored history (or a peer), not from the
 * operator's own choice, so only a thread's own retained copy of a real PDF
 * qualifies. Rendering, reading, and opening share this check.
 */
async function withRetainedPdf<T>(
  candidatePath: unknown,
  run: (retained: OpenRetainedPdf) => Promise<T>,
): Promise<T> {
  const candidate = typeof candidatePath === "string" ? candidatePath.trim() : "";
  if (!candidate || !path.isAbsolute(candidate)) {
    throw new Error("This attachment has no retained copy.");
  }
  if (!checkHostFilePathSafety(candidate, { allowProfileAssetSubdirectories: true }).ok) {
    throw new Error("Only attachments retained with a thread can be previewed.");
  }
  const resolvedPath = await realpath(candidate).catch(() => undefined);
  const canonicalPwragentRoots = resolvedPath ? await resolveCanonicalPwragentRoots() : [];
  if (
    !resolvedPath
    || !checkHostFilePathSafety(resolvedPath, {
      allowProfileAssetSubdirectories: true,
      canonicalPwragentRoots,
    }).ok
    || !await isResolvedThreadAssetPath(resolvedPath)
  ) {
    throw new Error("Only attachments retained with a thread can be previewed.");
  }
  // NOFOLLOW rejects a symlink swapped in after realpath; NONBLOCK avoids
  // hanging on special files such as FIFOs before the regular-file check.
  const file = await open(resolvedPath, READ_OPEN_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new Error("The retained attachment is not a regular file.");
    }
    const header = Buffer.alloc(PDF_MAGIC.byteLength);
    const { bytesRead } = await file.read(header, 0, header.byteLength, 0);
    if (bytesRead !== PDF_MAGIC.byteLength || !header.equals(PDF_MAGIC)) {
      throw new Error("The retained attachment is not a PDF.");
    }
    return await run({
      file,
      resolvedPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
      fileVersion: retainedFileVersion(info),
    });
  } finally {
    await file.close();
  }
}

async function resolveRetainedPdf(candidatePath: unknown): Promise<RetainedPdf> {
  return await withRetainedPdf(candidatePath, async ({ resolvedPath, size, mtimeMs, fileVersion }) => ({
    resolvedPath,
    size,
    mtimeMs,
    fileVersion,
  }));
}

async function readExactRange(
  file: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await file.read(
      buffer,
      totalRead,
      length - totalRead,
      offset + totalRead,
    );
    if (bytesRead === 0) {
      throw new Error("The retained PDF changed while it was being read.");
    }
    totalRead += bytesRead;
  }
  return buffer;
}

/**
 * The checked location of a retained PDF, for opening it in the default app.
 * The default app is chosen by the file's name, not its bytes: a retained
 * `run.command` or `tool.sh` that merely starts with "%PDF-" would run as a
 * script. So opening also requires the resolved file to be named `.pdf`. A
 * PDF retained under another name still renders its cover and opens in the
 * Files window, which reads its bytes instead.
 */
export async function resolveRetainedTranscriptPdf(request: { path?: unknown }): Promise<string> {
  const { resolvedPath } = await resolveRetainedPdf(request?.path);
  if (path.extname(resolvedPath).toLowerCase() !== ".pdf") {
    throw new Error("Only a retained file named .pdf opens in the default app.");
  }
  return resolvedPath;
}

// Retained copies are immutable, so a resolved path names one cover forever.
const finishedCovers = new Map<string, RenderTranscriptPdfCoverResponse>();
const pendingCovers = new Map<string, Promise<RenderTranscriptPdfCoverResponse>>();
// pdf.js parses on the main event loop: one document at a time keeps a thread
// full of PDFs from stalling every other IPC call and from holding all of
// their bytes at once.
let renderQueue: Promise<unknown> = Promise.resolve();

function rememberCover(resolvedPath: string, cover: RenderTranscriptPdfCoverResponse): void {
  finishedCovers.delete(resolvedPath);
  finishedCovers.set(resolvedPath, cover);
  while (finishedCovers.size > MAX_CACHED_TRANSCRIPT_PDF_COVERS) {
    const oldest = finishedCovers.keys().next().value;
    if (oldest === undefined) break;
    finishedCovers.delete(oldest);
  }
}

async function renderRetainedPdf({ resolvedPath, size }: RetainedPdf): Promise<RenderTranscriptPdfCoverResponse> {
  if (size > MAX_TRANSCRIPT_PDF_COVER_FILE_BYTES) {
    throw new Error("This PDF is too large to preview.");
  }
  const { bytes: data } = await readSafeRegularFileBounded(resolvedPath, {
    maxBytes: MAX_TRANSCRIPT_PDF_COVER_FILE_BYTES,
    minBytes: PDF_MAGIC.byteLength,
  });
  if (!data.subarray(0, PDF_MAGIC.byteLength).equals(PDF_MAGIC)) {
    throw new Error("The retained attachment is not a PDF.");
  }
  return await renderComposerPdfPreview({ data });
}

/**
 * Cover for a sent PDF. The Composer preview renders whatever the operator
 * just referenced; this renders only a thread's own retained copies.
 */
export async function renderRetainedTranscriptPdfCover(
  request: RenderTranscriptPdfCoverRequest,
): Promise<RenderTranscriptPdfCoverResponse> {
  const retained = await resolveRetainedPdf(request?.path);
  const finished = finishedCovers.get(retained.resolvedPath);
  if (finished) {
    rememberCover(retained.resolvedPath, finished);
    return finished;
  }
  const pending = pendingCovers.get(retained.resolvedPath);
  if (pending) return await pending;

  const render = renderQueue.then(() => renderRetainedPdf(retained));
  renderQueue = render.catch(() => undefined);
  pendingCovers.set(retained.resolvedPath, render);
  try {
    const cover = await render;
    rememberCover(retained.resolvedPath, cover);
    return cover;
  } finally {
    pendingCovers.delete(retained.resolvedPath);
  }
}

/** Test seam: drop finished covers so a test observes a fresh render. */
export function clearRetainedTranscriptPdfCoverCache(): void {
  finishedCovers.clear();
}

/**
 * The whole document, for the Files window's PDF viewer. The renderer parses
 * it with pdf.js, so main does no pdf.js work here, and the window never
 * receives a file URL it could navigate to.
 */
export async function readRetainedTranscriptPdf(
  request: ReadTranscriptPdfRequest,
): Promise<ReadTranscriptPdfResponse> {
  return await withRetainedPdf(request?.path, async ({ file, size, mtimeMs }) => {
    if (size > MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES) {
      throw new Error("This PDF is too large to preview.");
    }
    const data = await readExactRange(file, 0, size);
    const after = await file.stat();
    if (after.size !== size || after.mtimeMs !== mtimeMs) {
      throw new Error("The retained PDF changed while it was being read.");
    }
    return {
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    };
  });
}

/**
 * One bounded byte slice of a retained PDF, for federated Files-window reads.
 * Applies the same retained-PDF check and 64 MB ceiling as a local read while
 * keeping every response frame well below `FEDERATION_MAX_FRAME_BYTES`,
 * bounding concurrent reads on the owner, and reading only the requested slice.
 */
export async function readRetainedTranscriptPdfChunk(
  request: ReadRetainedTranscriptPdfChunkRequest,
): Promise<ReadRetainedTranscriptPdfChunkResponse> {
  const offset = request?.offset ?? 0;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("Invalid PDF read offset.");
  }
  const requestedMaxBytes = request?.maxBytes ?? MAX_TRANSCRIPT_PDF_CHUNK_BYTES;
  if (
    typeof requestedMaxBytes !== "number"
    || !Number.isSafeInteger(requestedMaxBytes)
    || requestedMaxBytes <= 0
  ) {
    throw new Error("Invalid PDF read chunk size.");
  }
  const maxBytes = Math.min(requestedMaxBytes, MAX_TRANSCRIPT_PDF_CHUNK_BYTES);
  await acquireTranscriptPdfReadSlot();
  try {
    return await withRetainedPdf(request?.path, async ({ file, size, mtimeMs, fileVersion }) => {
      if (size > MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES) {
        throw new Error("This PDF is too large to preview.");
      }
      if (offset >= size) {
        throw new Error("Invalid PDF read offset.");
      }
      const toRead = Math.min(size - offset, maxBytes);
      const chunk = await readExactRange(file, offset, toRead);
      const after = await file.stat();
      if (after.size !== size || after.mtimeMs !== mtimeMs) {
        throw new Error("The retained PDF changed while it was being read.");
      }
      return {
        dataBase64: chunk.toString("base64"),
        totalBytes: size,
        offset,
        bytesRead: chunk.byteLength,
        fileVersion,
      };
    });
  } finally {
    releaseTranscriptPdfReadSlot();
  }
}
