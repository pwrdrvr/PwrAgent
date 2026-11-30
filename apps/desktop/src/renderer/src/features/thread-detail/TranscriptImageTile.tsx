import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { transcriptImageUnavailableReason } from "@pwragent/shared/transcript-image-sources";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { TranscriptImage } from "./TranscriptImage";
import {
  GRID_THREE_COL_TILE_SIZE,
  GRID_TWO_COL_TILE_SIZE,
  WORK_PHASE_STRIP_TILE_SIZE,
  computeSingleImageFrameLayout,
  computeTranscriptImageGridLayout,
  formatImageDimensionsLabel,
  getCachedTranscriptImageMetadata,
  isSquareTileImageIntrinsic,
  type TranscriptImageMetadata,
} from "./transcript-image-layout";

export type TranscriptImageTileLayoutMode =
  | "single"
  | "grid-2"
  | "grid-3"
  | "strip";

function tileSizeForSquareLayout(
  layoutMode: TranscriptImageTileLayoutMode,
): number | undefined {
  switch (layoutMode) {
    case "grid-2":
      return GRID_TWO_COL_TILE_SIZE;
    case "grid-3":
      return GRID_THREE_COL_TILE_SIZE;
    case "strip":
      return WORK_PHASE_STRIP_TILE_SIZE;
    case "single":
      return undefined;
  }
}

export function TranscriptImageGrid(props: {
  images: AppServerThreadImagePart[];
  align: "start" | "end";
  seamBottom?: boolean;
  className?: string;
  buttonClassName?: string;
  imageClassName?: string;
  ariaLabelForIndex?: (index: number) => string;
  startNumber?: number;
  desktopApi?: Pick<DesktopApi, "copyText">;
  forceTransparentBackground?: boolean;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
}): ReactNode {
  if (props.images.length === 0) {
    return null;
  }

  const layout = computeTranscriptImageGridLayout(props.images.length);
  const tileLayoutMode: TranscriptImageTileLayoutMode =
    layout.mode === "grid-2"
      ? "grid-2"
      : layout.mode === "grid-3"
        ? "grid-3"
        : "single";
  const lastRowStart =
    layout.columns > 0
      ? Math.floor((props.images.length - 1) / layout.columns) * layout.columns
      : 0;
  const startNumber = props.startNumber ?? 1;

  return (
    <div
      className={props.className ?? "transcript-message__image-grid"}
      data-grid-mode={layout.mode}
      data-grid-align={props.align}
    >
      {props.images.map((imagePart, index) => (
        <TranscriptImageTile
          key={`image:${index}:${imagePart.url.slice(0, 80)}`}
          ariaLabel={props.ariaLabelForIndex?.(index)}
          buttonClassName={props.buttonClassName}
          desktopApi={props.desktopApi}
          forceTransparentBackground={props.forceTransparentBackground}
          imageClassName={props.imageClassName}
          imageNumber={startNumber + index}
          imagePart={imagePart}
          layoutMode={tileLayoutMode}
          seamBottom={Boolean(props.seamBottom && index >= lastRowStart)}
          onOpenImage={props.onOpenImage}
        />
      ))}
    </div>
  );
}

export const TranscriptImageTile = memo(function TranscriptImageTile(props: {
  ariaLabel?: string;
  buttonClassName?: string;
  desktopApi?: Pick<DesktopApi, "copyText">;
  forceTransparentBackground?: boolean;
  imageClassName?: string;
  imagePart: AppServerThreadImagePart;
  imageNumber: number;
  layoutMode?: TranscriptImageTileLayoutMode;
  seamBottom?: boolean;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
}): ReactNode {
  const tileId = useId();
  const [failedSrc, setFailedSrc] = useState<string>();
  const [metadataState, setMetadataState] = useState<{
    src: string;
    metadata: TranscriptImageMetadata | undefined;
  }>(() => ({
    src: props.imagePart.url,
    metadata: getCachedTranscriptImageMetadata(props.imagePart.url),
  }));
  const pointerDownRef = useRef(false);
  const pointerResetTimerRef = useRef<number | undefined>(undefined);

  const clearPointerDown = useCallback((): void => {
    pointerDownRef.current = false;
    if (pointerResetTimerRef.current !== undefined) {
      window.clearTimeout(pointerResetTimerRef.current);
      pointerResetTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (pointerResetTimerRef.current !== undefined) {
        window.clearTimeout(pointerResetTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setFailedSrc((current) => (current === props.imagePart.url ? current : undefined));
  }, [props.imagePart.url]);

  const handleImageError = useCallback(() => {
    setFailedSrc(props.imagePart.url);
  }, [props.imagePart.url]);

  const handleImageMetadata = useCallback(
    (next: TranscriptImageMetadata) => {
      setMetadataState((current) => {
        if (
          current.src === props.imagePart.url
          && current.metadata?.naturalWidth === next.naturalWidth
          && current.metadata?.naturalHeight === next.naturalHeight
          && current.metadata?.hasAlpha === next.hasAlpha
          && current.metadata?.alphaPending === next.alphaPending
          && current.metadata?.alphaUnverified === next.alphaUnverified
        ) {
          return current;
        }
        return { src: props.imagePart.url, metadata: next };
      });
    },
    [props.imagePart.url],
  );

  const metadata =
    metadataState.src === props.imagePart.url
      ? metadataState.metadata
      : getCachedTranscriptImageMetadata(props.imagePart.url);
  const failed = failedSrc === props.imagePart.url;
  const sourceLabel = useMemo(
    () => formatTranscriptImageSourceLabel(props.imagePart.url),
    [props.imagePart.url],
  );

  // Nothing can serve these bytes here, so `url` is never loaded.
  const unavailableReason = transcriptImageUnavailableReason(props.imagePart);
  if (unavailableReason) {
    return (
      <div id={tileId} className="transcript-message__image-fallback">
        <div className="transcript-message__image-fallback-main">
          <span className="transcript-message__image-fallback-title">
            {unavailableReason}
          </span>
        </div>
      </div>
    );
  }

  if (failed) {
    return (
      <div id={tileId} className="transcript-message__image-fallback">
        <div className="transcript-message__image-fallback-main">
          <span className="transcript-message__image-fallback-title">
            Image failed to load
          </span>
          <code
            className="transcript-message__image-fallback-path"
            title={sourceLabel}
          >
            {sourceLabel}
          </code>
        </div>
        <TranscriptCopyButton
          className="transcript-copy-button--image-path"
          copiedLabel="Copied image path"
          desktopApi={props.desktopApi}
          label="Copy image path"
          text={sourceLabel}
        />
      </div>
    );
  }

  const layoutMode = props.layoutMode ?? "single";
  const squareTileSize = tileSizeForSquareLayout(layoutMode);
  const singleFrame =
    layoutMode === "single"
      ? computeSingleImageFrameLayout(metadata)
      : undefined;
  const imageFit = singleFrame
    ? singleFrame.intrinsicCentered
      ? "intrinsic"
      : singleFrame.objectFit
    : isSquareTileImageIntrinsic(metadata, squareTileSize ?? 0)
      ? "intrinsic"
      : "cover";
  const hasAlpha =
    metadata && !metadata.alphaPending && !metadata.alphaUnverified
      ? metadata.hasAlpha
      : Boolean(props.forceTransparentBackground);
  const aspectClass = singleFrame?.aspectClass;
  const dimensionsLabel =
    metadata && (aspectClass === "ultra-tall" || aspectClass === "ultra-wide")
      ? formatImageDimensionsLabel(metadata.naturalWidth, metadata.naturalHeight)
      : undefined;

  const handlePointerDown = (event: {
    button: number;
    currentTarget: HTMLButtonElement;
  }): void => {
    if (event.button !== 0) {
      return;
    }
    pointerDownRef.current = true;
    if (document.activeElement === event.currentTarget) {
      event.currentTarget.dataset.focusOrigin = "pointer";
    }
    if (pointerResetTimerRef.current !== undefined) {
      window.clearTimeout(pointerResetTimerRef.current);
    }
    pointerResetTimerRef.current = window.setTimeout(() => {
      pointerDownRef.current = false;
      pointerResetTimerRef.current = undefined;
    }, 0);
  };

  const handleFocus = (event: { currentTarget: HTMLButtonElement }): void => {
    event.currentTarget.dataset.focusOrigin = pointerDownRef.current
      ? "pointer"
      : "keyboard";
    clearPointerDown();
  };

  const handleBlur = (event: { currentTarget: HTMLButtonElement }): void => {
    delete event.currentTarget.dataset.focusOrigin;
    clearPointerDown();
  };

  const baseAriaLabel =
    props.ariaLabel ?? `Expand transcript image ${props.imageNumber}`;
  const buttonAriaLabel = dimensionsLabel
    ? `${baseAriaLabel}, ${dimensionsLabel}`
    : baseAriaLabel;

  return (
    <button
      id={tileId}
      type="button"
      className={props.buttonClassName ?? "transcript-message__image-button"}
      data-tile-layout={layoutMode}
      data-image-fit={imageFit}
      data-aspect-class={aspectClass}
      data-has-alpha={hasAlpha ? "true" : undefined}
      data-seam-bottom={props.seamBottom ? "true" : undefined}
      style={
        singleFrame
          ? {
              width: `${singleFrame.width}px`,
              height: `${singleFrame.height}px`,
            }
          : undefined
      }
      aria-label={buttonAriaLabel}
      onPointerDown={handlePointerDown}
      onPointerUp={clearPointerDown}
      onPointerCancel={clearPointerDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onMouseDown={(event) => {
        // Preserve the native image menu without selecting the message.
        if (event.button === 2) event.preventDefault();
      }}
      onClick={() => {
        props.onOpenImage?.(props.imagePart);
      }}
    >
      <TranscriptImage
        className={props.imageClassName ?? "transcript-message__image-preview"}
        src={props.imagePart.url}
        alt={props.imagePart.alt ?? "Transcript image"}
        loading="lazy"
        onError={handleImageError}
        onImageMetadata={handleImageMetadata}
      />
      {aspectClass === "ultra-tall" && dimensionsLabel ? (
        <>
          <span
            className="transcript-image__fade transcript-image__fade--top"
            aria-hidden="true"
          />
          <span
            className="transcript-image__fade transcript-image__fade--bottom"
            aria-hidden="true"
          />
          <span
            className="transcript-image__cue transcript-image__cue--top"
            data-cue-direction="up"
            aria-hidden="true"
          >
            <ContinuationTriangle direction="up" />
          </span>
          <span
            className="transcript-image__cue transcript-image__cue--bottom"
            data-cue-direction="down"
            aria-hidden="true"
          >
            <ContinuationTriangle direction="down" />
            <span className="transcript-image__cue-dims">{dimensionsLabel}</span>
          </span>
        </>
      ) : null}
      {aspectClass === "ultra-wide" && dimensionsLabel ? (
        <>
          <span
            className="transcript-image__fade transcript-image__fade--left"
            aria-hidden="true"
          />
          <span
            className="transcript-image__fade transcript-image__fade--right"
            aria-hidden="true"
          />
          <span
            className="transcript-image__cue transcript-image__cue--left"
            data-cue-direction="left"
            aria-hidden="true"
          >
            <ContinuationTriangle direction="left" />
          </span>
          <span
            className="transcript-image__cue transcript-image__cue--right"
            data-cue-direction="right"
            aria-hidden="true"
          >
            <ContinuationTriangle direction="right" />
          </span>
          <span
            className="transcript-image__cue transcript-image__cue--dims-corner"
            aria-hidden="true"
          >
            {dimensionsLabel}
          </span>
        </>
      ) : null}
    </button>
  );
});

function ContinuationTriangle(props: {
  direction: "up" | "down" | "left" | "right";
}): ReactNode {
  const points =
    props.direction === "up"
      ? "4,1 7.5,7 0.5,7"
      : props.direction === "down"
        ? "0.5,1 7.5,1 4,7"
        : props.direction === "left"
          ? "7,0.5 7,7.5 1,4"
          : "1,0.5 7,4 1,7.5";
  return (
    <svg
      className="transcript-image__cue-arrow"
      width="8"
      height="8"
      viewBox="0 0 8 8"
      aria-hidden="true"
    >
      <polygon points={points} fill="currentColor" />
    </svg>
  );
}

function formatTranscriptImageSourceLabel(url: string): string {
  const transcriptImageSourceUrl = decodeTranscriptImageProtocolUrl(url);
  if (transcriptImageSourceUrl) {
    return formatTranscriptImageSourceLabel(transcriptImageSourceUrl);
  }

  if (!url.startsWith("file://")) {
    return url;
  }

  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    const stripped = url.replace(/^file:\/\//, "");
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}

function decodeTranscriptImageProtocolUrl(url: string): string | undefined {
  if (!url.startsWith("pwragent-image://")) {
    return undefined;
  }

  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.replace(/^\//, "").split("/");
    if (parsed.hostname === "file" && segments.length === 1) {
      return decodeURIComponent(segments[0] ?? "");
    }
    if (parsed.hostname === "federation" && segments.length === 2) {
      return decodeURIComponent(segments[1] ?? "");
    }
    return undefined;
  } catch {
    return undefined;
  }
}
