import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  ReadTranscriptPdfRequest,
  ReadTranscriptPdfResponse,
  RenderTranscriptPdfCoverRequest,
  RenderTranscriptPdfCoverResponse,
} from "@pwragent/shared/contracts/agent";
import { isResolvedThreadAssetPath } from "../app-server/thread-assets";
import { renderComposerPdfPreview } from "./composer-pdf-preview";

const PDF_MAGIC = Buffer.from("%PDF-");
/** Matches the Composer preview's ceiling; larger PDFs keep the plain chip. */
export const MAX_TRANSCRIPT_PDF_COVER_FILE_BYTES = 64 * 1024 * 1024;
/**
 * The Files window's ceiling. A larger PDF still opens in the default app,
 * and the bytes cross IPC in one message.
 */
export const MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES = 64 * 1024 * 1024;
/** Finished covers kept in main, so another window or a remount reuses them. */
export const MAX_CACHED_TRANSCRIPT_PDF_COVERS = 32;

type RetainedPdf = { resolvedPath: string; size: number };

/**
 * A transcript path arrives from stored history (or a peer), not from the
 * operator's own choice, so only a thread's own retained copy of a real PDF
 * qualifies. Rendering and opening share this check.
 */
async function resolveRetainedPdf(candidatePath: unknown): Promise<RetainedPdf> {
  const candidate = typeof candidatePath === "string" ? candidatePath.trim() : "";
  if (!candidate || !path.isAbsolute(candidate)) {
    throw new Error("This attachment has no retained copy.");
  }
  const resolvedPath = await realpath(candidate).catch(() => undefined);
  if (!resolvedPath || !await isResolvedThreadAssetPath(resolvedPath)) {
    throw new Error("Only attachments retained with a thread can be previewed.");
  }
  const file = await open(resolvedPath, "r");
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
    return { resolvedPath, size: info.size };
  } finally {
    await file.close();
  }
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
  const file = await open(resolvedPath, "r");
  let data: Buffer;
  try {
    data = await file.readFile();
  } finally {
    await file.close();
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
  const { resolvedPath, size } = await resolveRetainedPdf(request?.path);
  if (size > MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES) {
    throw new Error("This PDF is too large to preview.");
  }
  const file = await open(resolvedPath, "r");
  let data: Buffer;
  try {
    data = await file.readFile();
  } finally {
    await file.close();
  }
  return {
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
  };
}
