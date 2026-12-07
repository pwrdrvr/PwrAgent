import { isAudioAttachment } from "@pwragent/shared/codex-audio";
import { TranscriptAudioAttachment } from "./TranscriptAudioAttachment";
import { memo, useEffect, useState } from "react";
import type { RenderTranscriptPdfCoverResponse } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadFilePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { MarkdownFileViewerContext } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { coverReaderOwnerKey } from "../../lib/federation-desktop-api";

export type TranscriptFileAttachmentApi = Pick<
  DesktopApi,
  | "openMarkdownFileViewer"
  | "openTranscriptPdf"
  | "readTranscriptAudio"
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

function coverCacheKey(
  render: TranscriptFileAttachmentApi["renderTranscriptPdfCover"],
  fileViewerContext: MarkdownFileViewerContext | undefined,
  filePath: string,
): string {
  const ownerKey =
    coverReaderOwnerKey(render)
    ?? (fileViewerContext?.federationTarget?.scope === "remote"
      ? `remote:${fileViewerContext.federationTarget.instanceId}`
      : "local");
  return `${ownerKey}\0${filePath}`;
}

function rememberCover(cacheKey: string, cover: RenderTranscriptPdfCoverResponse): void {
  finishedCovers.delete(cacheKey);
  finishedCovers.set(cacheKey, cover);
  while (finishedCovers.size > MAX_CACHED_COVERS) {
    const oldest = finishedCovers.keys().next().value;
    if (oldest === undefined) break;
    finishedCovers.delete(oldest);
  }
}

function loadCover(
  render: NonNullable<TranscriptFileAttachmentApi["renderTranscriptPdfCover"]>,
  cacheKey: string,
  filePath: string,
): Promise<RenderTranscriptPdfCoverResponse> {
  const finished = finishedCovers.get(cacheKey);
  if (finished) {
    rememberCover(cacheKey, finished);
    return Promise.resolve(finished);
  }
  const pending = pendingCovers.get(cacheKey);
  if (pending) return pending;
  // A failure is not remembered: the next mount asks again.
  const request = render({ path: filePath }).then(
    (cover) => {
      rememberCover(cacheKey, cover);
      return cover;
    },
  ).finally(() => {
    pendingCovers.delete(cacheKey);
  });
  pendingCovers.set(cacheKey, request);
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

function initialCoverState(wantsCover: boolean, cacheKey: string | undefined): CoverState {
  if (!wantsCover || !cacheKey) return { status: "unavailable" };
  const finished = finishedCovers.get(cacheKey);
  return finished ? { status: "ready", cover: finished } : { status: "loading" };
}

type FileAttachmentProps = {
  desktopApi?: TranscriptFileAttachmentApi;
  filePart: AppServerThreadFilePart;
  /** The thread's Files window, which a retained PDF opens in. */
  fileViewerContext?: MarkdownFileViewerContext;
};

export const TranscriptFileAttachment = memo(function TranscriptFileAttachment(props: FileAttachmentProps) {
  const part = props.filePart;
  if (part.audio || isAudioAttachment(part.name, part.mimeType)) {
    return <TranscriptAudioAttachment key={part.audio?.url ?? part.path ?? part.audio?.fileId}
      part={part} read={props.desktopApi?.readTranscriptAudio} />;
  }
  return <FileAttachment {...props} />;
});

function FileAttachment(props: FileAttachmentProps) {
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
  const cacheKey = filePath ? coverCacheKey(renderCover, fileViewerContext, filePath) : undefined;
  const [cover, setCover] = useState<CoverState>(() =>
    initialCoverState(wantsCover, cacheKey));

  useEffect(() => {
    if (!isPdf || !filePath || !renderCover || !cacheKey) {
      setCover({ status: "unavailable" });
      return;
    }
    const finished = finishedCovers.get(cacheKey);
    if (finished) {
      rememberCover(cacheKey, finished);
      setCover({ status: "ready", cover: finished });
      return;
    }
    let current = true;
    setCover({ status: "loading" });
    loadCover(renderCover, cacheKey, filePath).then(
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
  }, [cacheKey, filePath, isPdf, renderCover]);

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

  // Only a cover the owner rendered proves the path is a retained PDF on its
  // owner, so only then does the card open it.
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
}
