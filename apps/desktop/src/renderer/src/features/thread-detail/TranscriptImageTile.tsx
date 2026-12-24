import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  assertNever,
  parseTranscriptImageUrl,
  transcriptImagePreviewUrl,
  transcriptImageUnavailableReason,
  unwrapTranscriptImageProtocolSourceUrl,
} from "@pwragent/shared/transcript-image-sources";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import { rendererBoundaryTripwire } from "../../lib/boundary-tripwire";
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
  setCachedTranscriptImageMetadata,
  type TranscriptImageMetadata,
} from "./transcript-image-layout";

const MOSAIC_TOP_CROP_MIN_HEIGHT_RATIO = 1.25;

function classifyMalformedProtocolImageUrl(
  url: string,
): "malformed-protocol" | "federated" | undefined {
  const parsed = parseTranscriptImageUrl(url);
  switch (parsed.kind) {
    case "local-file":
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      return undefined;
    case "federated":
      return parsed.ownerImage ? undefined : "federated";
    case "malformed-protocol":
      return "malformed-protocol";
    default:
      return assertNever(parsed, "classifyMalformedProtocolImageUrl");
  }
}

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
  const startNumber = props.startNumber ?? 1;
  const mosaic = tileLayoutMode !== "single";

  return (
    <div
      className={props.className ?? "transcript-message__image-grid"}
      data-grid-mode={layout.mode}
      data-grid-align={props.align}
      style={
        mosaic
          ? {
              // The gallery keeps its full-size proportions and its rows
              // share its height, so in a column narrower than maxWidth the
              // whole mosaic scales down instead of stretching tiles tall.
              width: `${layout.maxWidth}px`,
              aspectRatio: `${layout.maxWidth} / ${layout.reservedHeight}`,
              gridTemplateRows: `repeat(${layout.rowCount}, minmax(0, 1fr))`,
            }
          : undefined
      }
    >
      {props.images.map((imagePart, index) => (
        <TranscriptImageTile
          key={`image:${index}:${imagePart.url.slice(0, 80)}`}
          ariaLabel={props.ariaLabelForIndex?.(index)}
          buttonClassName={props.buttonClassName}
          desktopApi={props.desktopApi}
          forceTransparentBackground={props.forceTransparentBackground}
          gridSpan={mosaic ? layout.tileSpans[index] : undefined}
          imageClassName={props.imageClassName}
          imageNumber={startNumber + index}
          imagePart={imagePart}
          layoutMode={tileLayoutMode}
          onOpenImage={props.onOpenImage}
        />
      ))}
    </div>
  );
}

export const TranscriptImageTile = memo(function TranscriptImageTile(props: {
  /** Overrides the part's alt: one image placed twice keeps each placement's text. */
  alt?: string;
  ariaLabel?: string;
  buttonClassName?: string;
  desktopApi?: Pick<DesktopApi, "copyText">;
  forceTransparentBackground?: boolean;
  /**
   * Shrink a single frame to its container (a Markdown table cell or a narrow
   * column) instead of holding its computed width. The frame keeps its aspect
   * ratio and never grows past that width.
   */
  fluid?: boolean;
  /** Mosaic grid tracks this tile spans; a short last row's tiles span more. */
  gridSpan?: number;
  imageClassName?: string;
  imagePart: AppServerThreadImagePart;
  imageNumber: number;
  layoutMode?: TranscriptImageTileLayoutMode;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
}): ReactNode {
  const tileId = useId();
  const originalSrc = props.imagePart.url;
  const displaySrc = useMemo(() => transcriptImagePreviewUrl(originalSrc), [originalSrc]);
  const partWidth = props.imagePart.width;
  const partHeight = props.imagePart.height;
  const [failedSrc, setFailedSrc] = useState<string>();
  const [metadataState, setMetadataState] = useState<{
    src: string;
    metadata: TranscriptImageMetadata | undefined;
  }>(() => ({
    src: displaySrc,
    metadata: getCachedTranscriptImageMetadata(displaySrc),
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
      // The lightbox opens the original. What the preview established lets it
      // size and back the image before those bytes arrive.
      if (displaySrc !== originalSrc && partWidth && partHeight) {
        const known = getCachedTranscriptImageMetadata(originalSrc);
        if (!known || known.alphaPending) {
          setCachedTranscriptImageMetadata(originalSrc, {
            ...next,
            naturalWidth: partWidth,
            naturalHeight: partHeight,
          });
        }
      }
      setMetadataState((current) => {
        if (
          current.src === displaySrc
          && current.metadata?.naturalWidth === next.naturalWidth
          && current.metadata?.naturalHeight === next.naturalHeight
          && current.metadata?.hasAlpha === next.hasAlpha
          && current.metadata?.alphaPending === next.alphaPending
          && current.metadata?.alphaUnverified === next.alphaUnverified
        ) {
          return current;
        }
        return { src: displaySrc, metadata: next };
      });
    },
    [displaySrc, originalSrc, partHeight, partWidth],
  );

  const metadata =
    metadataState.src === displaySrc
      ? metadataState.metadata
      : getCachedTranscriptImageMetadata(displaySrc);
  // Until the bytes load, the owner's header read sizes the frame, so it does
  // not change size when they arrive. Alpha and loaded state wait for the image.
  // A preview's own size is not the image's, so there the header read stays.
  const previewed = displaySrc !== originalSrc;
  const layoutMetadata = useMemo(() => {
    const part = partWidth && partHeight
      ? { naturalWidth: partWidth, naturalHeight: partHeight }
      : undefined;
    return previewed ? part ?? metadata : metadata ?? part;
  }, [metadata, partHeight, partWidth, previewed]);
  // A fluid tile's width comes from its container, and a table sizes its
  // columns from what the image reports as its own size: nothing until it
  // decodes. Declaring the natural size keeps the columns, and so the frame,
  // the same before and after the bytes arrive.
  const fluid = props.fluid === true;
  const imageStyle = useMemo<CSSProperties | undefined>(
    () => fluid && layoutMetadata
      ? {
          contain: "size",
          containIntrinsicSize: `${layoutMetadata.naturalWidth}px ${layoutMetadata.naturalHeight}px`,
        }
      : undefined,
    [fluid, layoutMetadata],
  );
  // Nothing can serve these bytes here, so `url` is never loaded.
  const unavailableReason = transcriptImageUnavailableReason(props.imagePart);
  const malformedProtocolDetail = unavailableReason
    ? undefined
    : classifyMalformedProtocolImageUrl(props.imagePart.url);
  useEffect(() => {
    if (!malformedProtocolDetail) return;
    rendererBoundaryTripwire.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "malformed-protocol-url",
      detailCode: malformedProtocolDetail,
    });
  }, [malformedProtocolDetail, props.imagePart.url]);

  const failed = failedSrc === props.imagePart.url || malformedProtocolDetail !== undefined;
  const sourceLabel = useMemo(
    () => formatTranscriptImageSourceLabel(props.imagePart.url),
    [props.imagePart.url],
  );

  // A fallback card in a mosaic takes the image's whole tile.
  const layoutMode = props.layoutMode ?? "single";
  const gridColumnStyle: CSSProperties | undefined = props.gridSpan
    ? { gridColumn: `span ${props.gridSpan}` }
    : undefined;

  if (unavailableReason) {
    return (
      <span
        id={tileId}
        className="transcript-message__image-fallback"
        data-tile-layout={layoutMode}
        style={gridColumnStyle}
      >
        <span className="transcript-message__image-fallback-main">
          <span className="transcript-message__image-fallback-title">
            {unavailableReason}
          </span>
        </span>
      </span>
    );
  }

  if (failed) {
    return (
      <span
        id={tileId}
        className="transcript-message__image-fallback"
        data-tile-layout={layoutMode}
        style={gridColumnStyle}
      >
        <span className="transcript-message__image-fallback-main">
          <span className="transcript-message__image-fallback-title">
            Image failed to load
          </span>
          <code
            className="transcript-message__image-fallback-path"
            title={sourceLabel}
          >
            {sourceLabel}
          </code>
        </span>
        <TranscriptCopyButton
          className="transcript-copy-button--image-path"
          copiedLabel="Copied image path"
          desktopApi={props.desktopApi}
          label="Copy image path"
          text={sourceLabel}
        />
      </span>
    );
  }

  const squareTileSize = tileSizeForSquareLayout(layoutMode);
  const singleFrame =
    layoutMode === "single"
      ? computeSingleImageFrameLayout(layoutMetadata)
      : undefined;
  const imageFit = singleFrame
    ? singleFrame.intrinsicCentered
      ? "intrinsic"
      : singleFrame.objectFit
    : isSquareTileImageIntrinsic(layoutMetadata, squareTileSize ?? 0)
      ? "intrinsic"
      : "cover";
  const hasAlpha =
    metadata && !metadata.alphaPending && !metadata.alphaUnverified
      ? metadata.hasAlpha
      : Boolean(props.forceTransparentBackground);
  const aspectClass = singleFrame?.aspectClass;
  const strip = aspectClass === "ultra-tall" || aspectClass === "ultra-wide";
  const dimensionsLabel =
    layoutMetadata && strip
      ? formatImageDimensionsLabel(layoutMetadata.naturalWidth, layoutMetadata.naturalHeight)
      : undefined;
  // A portrait capture cropped into a mosaic tile keeps its top (a phone's
  // status bar and title) rather than an arbitrary middle slice.
  const cropAnchor = singleFrame
    ? singleFrame.cropAnchor
    : layoutMetadata && imageFit === "cover"
        && layoutMetadata.naturalHeight > layoutMetadata.naturalWidth * MOSAIC_TOP_CROP_MIN_HEIGHT_RATIO
      ? "top"
      : "center";
  // A percentage width does not count toward a table cell's minimum, so a
  // fluid frame lets the table share its width between columns.
  const frameStyle: CSSProperties | undefined = singleFrame
    ? {
        width: props.fluid ? "100%" : `${singleFrame.width}px`,
        maxWidth: props.fluid ? `min(100%, ${singleFrame.width}px)` : undefined,
        aspectRatio: `${singleFrame.width} / ${singleFrame.height}`,
      }
    : gridColumnStyle;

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
      data-image-state={metadata ? "loaded" : "pending"}
      data-aspect-class={aspectClass}
      data-crop-anchor={cropAnchor === "center" ? undefined : cropAnchor}
      data-has-alpha={hasAlpha ? "true" : undefined}
      style={frameStyle}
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
        src={displaySrc}
        alt={props.alt ?? props.imagePart.alt ?? "Transcript image"}
        loading="lazy"
        style={imageStyle}
        onError={handleImageError}
        onImageMetadata={handleImageMetadata}
      />
      {strip && dimensionsLabel ? (
        <>
          <span
            className="transcript-image__fade"
            data-fade-edge={aspectClass === "ultra-tall" ? "bottom" : "right"}
            aria-hidden="true"
          />
          <span className="transcript-image__cue" aria-hidden="true">
            <ContinuationTriangle
              direction={aspectClass === "ultra-tall" ? "down" : "right"}
            />
            <span className="transcript-image__cue-dims">{dimensionsLabel}</span>
          </span>
        </>
      ) : null}
    </button>
  );
});

function ContinuationTriangle(props: {
  direction: "down" | "right";
}): ReactNode {
  const points =
    props.direction === "down"
      ? "0.5,1 7.5,1 4,7"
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
  const resolvedUrl = unwrapTranscriptImageProtocolSourceUrl(url) ?? url;

  if (parseTranscriptImageUrl(resolvedUrl).kind !== "file") {
    return resolvedUrl;
  }

  try {
    return decodeURIComponent(new URL(resolvedUrl).pathname);
  } catch {
    const stripped = resolvedUrl.replace(/^file:\/\//, "");
    try {
      return decodeURIComponent(stripped);
    } catch {
      return stripped;
    }
  }
}
