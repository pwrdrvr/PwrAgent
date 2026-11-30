import { useCallback, useEffect, useRef, useState } from "react";
import type { ImgHTMLAttributes, SyntheticEvent } from "react";
import { getDesktopApi } from "../../lib/desktop-api";
import { loadImageBlob } from "../../lib/load-image-blob";
import {
  TRANSCRIPT_IMAGE_IO_ROOT_MARGIN,
  getCachedTranscriptImageMetadata,
  probeImageBlobAlpha,
  probeImageElementAlpha,
  setCachedTranscriptImageMetadata,
  type TranscriptImageMetadata,
} from "./transcript-image-layout";

type TranscriptImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  src: string;
  onImageMetadata?: (metadata: TranscriptImageMetadata) => void;
};

export function TranscriptImage(props: TranscriptImageProps) {
  const { src, onLoad, onImageMetadata, ...imageProps } = props;
  const imageRef = useRef<HTMLImageElement>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const onImageMetadataRef = useRef(onImageMetadata);
  onImageMetadataRef.current = onImageMetadata;
  const [visibleSource, setVisibleSource] = useState<string>();
  const deferred = props.loading === "lazy" && typeof IntersectionObserver !== "undefined";
  const resolvedSrc = useResolvedTranscriptImageSrc(!deferred || visibleSource === src ? src : undefined);

  useEffect(() => {
    if (!deferred || visibleSource === src || !imageRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisibleSource(src);
        observer.disconnect();
      },
      { rootMargin: TRANSCRIPT_IMAGE_IO_ROOT_MARGIN },
    );
    observer.observe(imageRef.current);
    return () => observer.disconnect();
  }, [deferred, src, visibleSource]);

  useEffect(() => {
    return () => {
      probeAbortRef.current?.abort();
      probeAbortRef.current = null;
    };
  }, [src]);

  const inspectLoadedImage = useCallback((image: HTMLImageElement) => {
    const naturalWidth = image.naturalWidth;
    const naturalHeight = image.naturalHeight;
    if (naturalWidth <= 0 || naturalHeight <= 0) {
      return;
    }

    const cached = getCachedTranscriptImageMetadata(src);
    if (
      cached
      && cached.naturalWidth === naturalWidth
      && cached.naturalHeight === naturalHeight
    ) {
      onImageMetadataRef.current?.(cached);
      return;
    }

    const probe = probeImageElementAlpha(image, src);
    const metadata: TranscriptImageMetadata = {
      naturalWidth,
      naturalHeight,
      hasAlpha: probe.hasAlpha,
    };
    setCachedTranscriptImageMetadata(src, metadata);
    onImageMetadataRef.current?.(metadata);

    if (
      probe.status === "tainted"
      && src.startsWith("pwragent-image://file/")
      && getDesktopApi()?.readTranscriptImage
    ) {
      probeAbortRef.current?.abort();
      const controller = new AbortController();
      probeAbortRef.current = controller;
      void loadImageBlob(src, controller.signal)
        .then((blob) => probeImageBlobAlpha(blob, src))
        .then((hasAlpha) => {
          if (controller.signal.aborted) return;
          const updated: TranscriptImageMetadata = {
            naturalWidth,
            naturalHeight,
            hasAlpha,
          };
          setCachedTranscriptImageMetadata(src, updated);
          onImageMetadataRef.current?.(updated);
        })
        .catch(() => {
          // Leave safe false default on failure or abort.
        });
    }
  }, [src]);

  useEffect(() => {
    const cached = getCachedTranscriptImageMetadata(src);
    if (cached) {
      onImageMetadataRef.current?.(cached);
    }
    const image = imageRef.current;
    if (resolvedSrc && image && image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
      inspectLoadedImage(image);
    }
  }, [inspectLoadedImage, resolvedSrc, src]);

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    inspectLoadedImage(event.currentTarget);
    onLoad?.(event);
  };

  return (
    <img
      {...imageProps}
      ref={imageRef}
      data-deferred={resolvedSrc === undefined ? "true" : undefined}
      src={resolvedSrc}
      onLoad={handleLoad}
    />
  );
}

function useResolvedTranscriptImageSrc(src: string | undefined): string | undefined {
  const [resolved, setResolved] = useState({ src, url: src });

  useEffect(() => {
    if (!src || !isEmbeddedImageDataUrl(src) || typeof URL.createObjectURL !== "function") {
      setResolved({ src, url: src });
      return;
    }

    const objectUrl = createObjectUrlFromDataUrl(src);
    setResolved({ src, url: objectUrl ?? src });

    return () => {
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [src]);

  return resolved.src === src ? resolved.url : src;
}

function isEmbeddedImageDataUrl(src: string): boolean {
  return src.startsWith("data:image/");
}

function createObjectUrlFromDataUrl(src: string): string | undefined {
  const commaIndex = src.indexOf(",");
  if (commaIndex <= "data:".length) {
    return undefined;
  }

  const metadata = src.slice("data:".length, commaIndex);
  const payload = src.slice(commaIndex + 1);
  if (!payload) {
    return undefined;
  }

  const segments = metadata.split(";");
  const mimeType = segments[0] || "application/octet-stream";
  const isBase64 = segments.includes("base64");

  try {
    const bytes = isBase64
      ? decodeBase64Payload(payload)
      : new TextEncoder().encode(decodeURIComponent(payload));
    return URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type: mimeType }));
  } catch {
    return undefined;
  }
}

function decodeBase64Payload(payload: string): Uint8Array {
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}
