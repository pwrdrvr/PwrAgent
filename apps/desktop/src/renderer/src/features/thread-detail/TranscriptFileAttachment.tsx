import { memo, useEffect, useState } from "react";
import type { RenderTranscriptPdfCoverResponse } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadFilePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { MarkdownFileViewerContext } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";

export type TranscriptFileAttachmentApi = Pick<
  DesktopApi,
  | "openMarkdownFileViewer"
  | "openTranscriptPdf"
  | "readTranscriptPdf"
  | "renderTranscriptPdfCover"
>;

/** Groups attachments opened from a transcript without a thread's own context. */
const FALLBACK_FILE_VIEWER_CONTEXT: MarkdownFileViewerContext = {
  key: "files:attachments",
  title: "Files",
};

type CoverState =
  | { status: "loading" }
  | { status: "ready"; cover: RenderTranscriptPdfCoverResponse }
  | { status: "unavailable" };

/**
 * A retained copy never changes, so its path names exactly one cover. Keep a
 * bounded set per window: a transcript remounts on search and thread switches,
 * and asking main to re-render page one each time would be wasted work.
 * Finished covers are also kept synchronously so a remount draws them at once.
 */
const MAX_CACHED_COVERS = 48;
const pendingCovers = new Map<string, Promise<RenderTranscriptPdfCoverResponse>>();
const finishedCovers = new Map<string, RenderTranscriptPdfCoverResponse>();

function rememberCover(filePath: string, cover: RenderTranscriptPdfCoverResponse): void {
  finishedCovers.delete(filePath);
  finishedCovers.set(filePath, cover);
  while (finishedCovers.size > MAX_CACHED_COVERS) {
    const oldest = finishedCovers.keys().next().value;
    if (oldest === undefined) break;
    finishedCovers.delete(oldest);
  }
}

function loadCover(
  render: NonNullable<TranscriptFileAttachmentApi["renderTranscriptPdfCover"]>,
  filePath: string,
): Promise<RenderTranscriptPdfCoverResponse> {
  const finished = finishedCovers.get(filePath);
  if (finished) {
    rememberCover(filePath, finished);
    return Promise.resolve(finished);
  }
  const pending = pendingCovers.get(filePath);
  if (pending) return pending;
  // A failure is not remembered: the next mount asks again.
  const request = render({ path: filePath }).then(
    (cover) => {
      rememberCover(filePath, cover);
      return cover;
    },
  ).finally(() => {
    pendingCovers.delete(filePath);
  });
  pendingCovers.set(filePath, request);
  return request;
}

/** Test seam: covers are cached per window for the life of the renderer. */
export function clearTranscriptPdfCoverCache(): void {
  pendingCovers.clear();
  finishedCovers.clear();
}

export function isPdfFilePart(filePart: AppServerThreadFilePart): boolean {
  return filePart.mimeType === "application/pdf"
    || filePart.name.toLowerCase().endsWith(".pdf");
}

export function formatAttachmentByteSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined) {
    return undefined;
  }
  if (bytes < 1024) {
    return `${bytes} bytes`;
  }
  const kib = bytes / 1024;
  if (kib < 1024) {
    return `${kib.toFixed(kib >= 10 ? 0 : 1)} KB`;
  }
  const mib = kib / 1024;
  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MB`;
}

function pageCountLabel(pageCount: number): string {
  return pageCount === 1 ? "1 page" : `${pageCount} pages`;
}

function initialCoverState(wantsCover: boolean, filePath: string | undefined): CoverState {
  if (!wantsCover || !filePath) return { status: "unavailable" };
  const finished = finishedCovers.get(filePath);
  return finished ? { status: "ready", cover: finished } : { status: "loading" };
}

export const TranscriptFileAttachment = memo(function TranscriptFileAttachment(props: {
  desktopApi?: TranscriptFileAttachmentApi;
  filePart: AppServerThreadFilePart;
  /** The thread's Files window, which a retained PDF opens in. */
  fileViewerContext?: MarkdownFileViewerContext;
}) {
  const { desktopApi, fileViewerContext, filePart } = props;
  const isPdf = isPdfFilePart(filePart);
  const filePath = filePart.path;
  const renderCover = desktopApi?.renderTranscriptPdfCover;
  const openPdf = desktopApi?.openTranscriptPdf;
  const openFileViewer = desktopApi?.openMarkdownFileViewer;
  // The Files window reads the retained copy through the owner. Without that
  // read, the card opens the PDF in the default app instead.
  const viewsInFilesWindow = Boolean(desktopApi?.readTranscriptPdf) && Boolean(openFileViewer);
  const wantsCover = isPdf && Boolean(filePath) && Boolean(renderCover);
  const [cover, setCover] = useState<CoverState>(() =>
    initialCoverState(wantsCover, filePath));

  useEffect(() => {
    if (!isPdf || !filePath || !renderCover) {
      setCover({ status: "unavailable" });
      return;
    }
    const finished = finishedCovers.get(filePath);
    if (finished) {
      rememberCover(filePath, finished);
      setCover({ status: "ready", cover: finished });
      return;
    }
    let current = true;
    setCover({ status: "loading" });
    loadCover(renderCover, filePath).then(
      (result) => {
        if (current) setCover({ status: "ready", cover: result });
      },
      () => {
        if (current) setCover({ status: "unavailable" });
      },
    );
    return () => {
      current = false;
    };
  }, [filePath, isPdf, renderCover]);

  const badge = isPdf ? "PDF" : "FILE";
  const size = formatAttachmentByteSize(filePart.sizeBytes);

  if (cover.status === "unavailable") {
    const meta = [filePart.mimeType, size].filter(Boolean).join(" | ");
    return (
      <div className="transcript-message__file-chip">
        <span className="transcript-message__file-badge" aria-hidden="true">
          {badge}
        </span>
        <span className="transcript-message__file-copy">
          <span className="transcript-message__file-name">{filePart.name}</span>
          <span className="transcript-message__file-meta">{meta}</span>
        </span>
      </div>
    );
  }

  // Only a cover the owner rendered proves the path is a retained PDF on this
  // machine, so only then does the card open it.
  const open = cover.status !== "ready" || !filePath
    ? undefined
    : viewsInFilesWindow && openFileViewer
      ? () => {
          void openFileViewer({
            context: fileViewerContext ?? FALLBACK_FILE_VIEWER_CONTEXT,
            // A cover proved the bytes are a PDF, whatever the retained name.
            file: { path: filePath, label: filePart.name, viewerKind: "pdf" },
          }).catch((error: unknown) => {
            console.error("Failed to open the PDF in the Files window", error);
          });
        }
      : openPdf
        ? () => {
            void openPdf({ path: filePath }).catch(() => undefined);
          }
        : undefined;
  const meta = [
    badge,
    cover.status === "ready" ? pageCountLabel(cover.cover.pageCount) : undefined,
    size,
  ].filter(Boolean).join(" · ");
  const coverBody = cover.status === "ready" ? (
    <img
      className="transcript-file-card__image"
      src={cover.cover.dataUrl}
      alt=""
      width={cover.cover.width}
      height={cover.cover.height}
      draggable={false}
    />
  ) : (
    <span className="transcript-file-card__placeholder" aria-hidden="true">
      {badge}
    </span>
  );
  const body = (
    <>
      <span className="transcript-file-card__cover" data-status={cover.status}>
        {coverBody}
      </span>
      <span className="transcript-file-card__copy">
        <span
          className="transcript-file-card__name tooltip-target"
          data-tooltip={filePart.name}
        >
          {filePart.name}
        </span>
        <span className="transcript-file-card__meta">{meta}</span>
      </span>
    </>
  );
  return open ? (
    <button
      type="button"
      className="transcript-file-card transcript-file-card--action"
      aria-label={`Open ${filePart.name}`}
      onClick={open}
    >
      {body}
    </button>
  ) : (
    <div className="transcript-file-card">{body}</div>
  );
});
