import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  RenderTranscriptPdfCoverRequest,
  RenderTranscriptPdfCoverResponse,
} from "@pwragent/shared/contracts/agent";
import { isResolvedThreadAssetPath } from "../app-server/thread-assets";
import { renderComposerPdfPreview } from "./composer-pdf-preview";

const PDF_MAGIC = Buffer.from("%PDF-");
/** Matches the Composer preview's ceiling; larger PDFs keep the plain chip. */
export const MAX_TRANSCRIPT_PDF_COVER_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Cover for a sent PDF. The Composer preview renders whatever the operator
 * just referenced; a transcript path arrives from stored history instead, so
 * only a thread's own retained copies qualify. Those copies are immutable,
 * so one path always renders the same cover.
 */
export async function renderRetainedTranscriptPdfCover(
  request: RenderTranscriptPdfCoverRequest,
): Promise<RenderTranscriptPdfCoverResponse> {
  const candidate = typeof request?.path === "string" ? request.path.trim() : "";
  if (!candidate || !path.isAbsolute(candidate)) {
    throw new Error("This attachment has no retained copy to preview.");
  }
  const resolved = await realpath(candidate).catch(() => undefined);
  if (!resolved || !await isResolvedThreadAssetPath(resolved)) {
    throw new Error("Only attachments retained with a thread can be previewed.");
  }

  const file = await open(resolved, "r");
  let data: Buffer;
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw new Error("The retained attachment is not a regular file.");
    }
    if (info.size > MAX_TRANSCRIPT_PDF_COVER_FILE_BYTES) {
      throw new Error("This PDF is too large to preview.");
    }
    data = await file.readFile();
  } finally {
    await file.close();
  }
  if (data.byteLength < PDF_MAGIC.byteLength
    || !data.subarray(0, PDF_MAGIC.byteLength).equals(PDF_MAGIC)) {
    throw new Error("The retained attachment is not a PDF.");
  }
  return await renderComposerPdfPreview({ data });
}
