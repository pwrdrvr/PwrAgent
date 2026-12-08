import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ImgHTMLAttributes, SyntheticEvent } from "react";
import { getDesktopApi } from "../../lib/desktop-api";
import {
  loadImageBlob,
  supportsRendererTranscriptImageRead,
} from "../../lib/load-image-blob";
import {
  TRANSCRIPT_IMAGE_IO_ROOT_MARGIN,
  getCachedTranscriptImageMetadata,
  probeImageBlobAlpha,
  probeImageElementAlpha,
  setCachedTranscriptImageMetadata,
  transcriptImageAlphaProbeCoordinator,
  type TranscriptImageMetadata,
} from "./transcript-image-layout";

type SharedIntersectionObserverState = {
  observer: IntersectionObserver;
  callbacks: Map<Element, () => void>;
};

// Key by the current IntersectionObserver constructor so tests that stub
// globalThis.IntersectionObserver stay isolated while production shares O(1)
// observer instances across all lazy transcript images.
const sharedObserversByCtor = new WeakMap<
  typeof IntersectionObserver,
  SharedIntersectionObserverState
>();

function observeTranscriptImageElement(
  element: Element,
  onIntersect: () => void,
): () => void {
  const ObserverCtor = globalThis.IntersectionObserver;
  let state = sharedObserversByCtor.get(ObserverCtor);
  if (!state) {
    const callbacks = new Map<Element, () => void>();
    const observer = new ObserverCtor(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const target = entry.target;
          if (target) {
            const callback = callbacks.get(target);
            if (!callback) continue;
            callbacks.delete(target);
            observer.unobserve?.(target);
            callback();
          } else if (callbacks.size === 1) {
            // Minimal test mocks sometimes emit entries without `target`.
            const single = callbacks.entries().next().value;
            if (single) {
              const [singleTarget, callback] = single;
              callbacks.delete(singleTarget);
              observer.unobserve?.(singleTarget);
              callback();
            }
          }
        }
        if (callbacks.size === 0 && sharedObserversByCtor.get(ObserverCtor)?.observer === observer) {
          sharedObserversByCtor.delete(ObserverCtor);
          observer.disconnect();
        }
      },
      { rootMargin: TRANSCRIPT_IMAGE_IO_ROOT_MARGIN },
    );
    state = { observer, callbacks };
    sharedObserversByCtor.set(ObserverCtor, state);
  }

  const activeState = state;
  activeState.callbacks.set(element, onIntersect);
  activeState.observer.observe(element);

  return () => {
    if (!activeState.callbacks.delete(element)) {
      return;
    }
    activeState.observer.unobserve?.(element);
    if (
      activeState.callbacks.size === 0
      && sharedObserversByCtor.get(ObserverCtor) === activeState
    ) {
      sharedObserversByCtor.delete(ObserverCtor);
      activeState.observer.disconnect();
    }
  };
}

type TranscriptImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  src: string;
  onImageMetadata?: (metadata: TranscriptImageMetadata) => void;
};

export const TranscriptImage = memo(function TranscriptImage(props: TranscriptImageProps) {
  const { src, onLoad, onImageMetadata, ...imageProps } = props;
  const imageRef = useRef<HTMLImageElement>(null);
  const probeSubscriptionRef = useRef<{ src: string; unsubscribe: () => void } | null>(null);
  const onImageMetadataRef = useRef(onImageMetadata);
  onImageMetadataRef.current = onImageMetadata;
  const [visibleSource, setVisibleSource] = useState<string>();
  const deferred = props.loading === "lazy" && typeof IntersectionObserver !== "undefined";
  const resolvedSrc = useResolvedTranscriptImageSrc(!deferred || visibleSource === src ? src : undefined);

  useEffect(() => {
    if (!deferred || visibleSource === src || !imageRef.current) return;
    return observeTranscriptImageElement(imageRef.current, () => {
      setVisibleSource(src);
    });
  }, [deferred, src, visibleSource]);

  useEffect(() => {
    return () => {
      probeSubscriptionRef.current?.unsubscribe();
      probeSubscriptionRef.current = null;
    };
  }, [src]);

  const subscribeAsyncAlphaProbe = useCallback(
    (naturalWidth: number, naturalHeight: number) => {
      if (
        !supportsRendererTranscriptImageRead(src)
        || !getDesktopApi()?.readTranscriptImage
      ) {
        return;
      }
      // Keep an existing live subscription for the same src so a sole subscriber
      // never drops coordinator subscribers.size to 0 and self-aborts its own IPC.
      if (probeSubscriptionRef.current?.src === src) {
        return;
      }
      probeSubscriptionRef.current?.unsubscribe();
      const subscription: { src: string; unsubscribe: () => void } = {
        src,
        unsubscribe: () => undefined,
      };
      probeSubscriptionRef.current = subscription;
      subscription.unsubscribe = transcriptImageAlphaProbeCoordinator.subscribe({
        src,
        naturalWidth,
        naturalHeight,
        runProbe: async (probeSrc, signal) => {
          const blob = await loadImageBlob(probeSrc, signal);
          return probeImageBlobAlpha(blob, probeSrc);
        },
        onResolved: (updated) => {
          if (probeSubscriptionRef.current === subscription) {
            probeSubscriptionRef.current = null;
          }
          onImageMetadataRef.current?.(updated);
        },
      });
    },
    [src],
  );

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
      if (cached.alphaPending) {
        subscribeAsyncAlphaProbe(naturalWidth, naturalHeight);
      }
      return;
    }

    const probe = probeImageElementAlpha(image, src);
    const canFallbackAsync =
      probe.status === "tainted"
      && supportsRendererTranscriptImageRead(src)
      && Boolean(getDesktopApi()?.readTranscriptImage);
    const metadata: TranscriptImageMetadata = {
      naturalWidth,
      naturalHeight,
      hasAlpha: probe.hasAlpha,
      ...(canFallbackAsync
        ? { alphaPending: true }
        : probe.status === "tainted"
          ? { alphaUnverified: true }
          : {}),
    };
    setCachedTranscriptImageMetadata(src, metadata);
    onImageMetadataRef.current?.(metadata);

    if (canFallbackAsync) {
      subscribeAsyncAlphaProbe(naturalWidth, naturalHeight);
    }
  }, [src, subscribeAsyncAlphaProbe]);

  useEffect(() => {
    const cached = getCachedTranscriptImageMetadata(src);
    if (cached) {
      onImageMetadataRef.current?.(cached);
      if (resolvedSrc && cached.alphaPending) {
        subscribeAsyncAlphaProbe(cached.naturalWidth, cached.naturalHeight);
      }
    }
    const image = imageRef.current;
    if (
      resolvedSrc
      && image
      && image.getAttribute("src") === resolvedSrc
      && image.complete
      && image.naturalWidth > 0
      && image.naturalHeight > 0
    ) {
      inspectLoadedImage(image);
    }
  }, [inspectLoadedImage, resolvedSrc, src, subscribeAsyncAlphaProbe]);

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    if (!resolvedSrc || event.currentTarget.getAttribute("src") !== resolvedSrc) {
      return;
    }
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
});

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
