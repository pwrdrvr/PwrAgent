import { memo, useEffect, useState } from "react";
import type { RenderTranscriptPdfCoverResponse } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadFilePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";

export type TranscriptFileAttachmentApi = Pick<
  DesktopApi,
  "openPath" | "renderTranscriptPdfCover"
>;

type CoverState =
  | { status: "loading" }
  | { status: "ready"; cover: RenderTranscriptPdfCoverResponse }
  | { status: "unavailable" };

/**
 * A retained copy never changes, so its path names exactly one cover. Keep a
 * bounded set per window: a transcript remounts on search and thread switches,
 * and re-rendering page one through pdf.js each time would be wasted work.
 */
const MAX_CACHED_COVERS = 48;
const coverCache = new Map<string, Promise<RenderTranscriptPdfCoverResponse>>();

function loadCover(
  render: NonNullable<TranscriptFileAttachmentApi["renderTranscriptPdfCover"]>,
  filePath: string,
): Promise<RenderTranscriptPdfCoverResponse> {
  const cached = coverCache.get(filePath);
  if (cached) {
    coverCache.delete(filePath);
    coverCache.set(filePath, cached);
    return cached;
  }
  const pending = render({ path: filePath });
  coverCache.set(filePath, pending);
  while (coverCache.size > MAX_CACHED_COVERS) {
    const oldest = coverCache.keys().next().value;
    if (oldest === undefined) break;
    coverCache.delete(oldest);
  }
  return pending;
}

/** Test seam: covers are cached per window for the life of the renderer. */
export function clearTranscriptPdfCoverCache(): void {
  coverCache.clear();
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

export const TranscriptFileAttachment = memo(function TranscriptFileAttachment(props: {
  desktopApi?: TranscriptFileAttachmentApi;
  filePart: AppServerThreadFilePart;
}) {
  const { desktopApi, filePart } = props;
  const isPdf = isPdfFilePart(filePart);
  const filePath = filePart.path;
  const renderCover = desktopApi?.renderTranscriptPdfCover;
  const openPath = desktopApi?.openPath;
  const wantsCover = isPdf && Boolean(filePath) && Boolean(renderCover);
  const [cover, setCover] = useState<CoverState>(() =>
    wantsCover ? { status: "loading" } : { status: "unavailable" });

  useEffect(() => {
    if (!isPdf || !filePath || !renderCover) {
      setCover({ status: "unavailable" });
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

  const open = filePath && openPath
    ? () => {
        void openPath({ path: filePath }).catch(() => undefined);
      }
    : undefined;
  const badge = isPdf ? "PDF" : "FILE";
  const size = formatAttachmentByteSize(filePart.sizeBytes);

  if (cover.status === "unavailable") {
    const meta = [filePart.mimeType, size].filter(Boolean).join(" | ");
    const content = (
      <>
        <span className="transcript-message__file-badge" aria-hidden="true">
          {badge}
        </span>
        <span className="transcript-message__file-copy">
          <span className="transcript-message__file-name">{filePart.name}</span>
          <span className="transcript-message__file-meta">{meta}</span>
        </span>
      </>
    );
    return open ? (
      <button
        type="button"
        className="transcript-message__file-chip transcript-message__file-chip--action"
        aria-label={`Open ${filePart.name}`}
        onClick={open}
      >
        {content}
      </button>
    ) : (
      <div className="transcript-message__file-chip">{content}</div>
    );
  }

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
        <span className="transcript-file-card__name">{filePart.name}</span>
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
