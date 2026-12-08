import { getDesktopApi } from "./desktop-api";

const TRANSCRIPT_IMAGE_SCHEME_PREFIX = "pwragent-image://";
const TRANSCRIPT_LOCAL_IMAGE_PREFIX = "pwragent-image://file/";
const TRANSCRIPT_FEDERATED_IMAGE_PREFIX = "pwragent-image://federation/";

export function isTranscriptImageProtocolUrl(src: string): boolean {
  return src.startsWith(TRANSCRIPT_IMAGE_SCHEME_PREFIX);
}

/** Local and federated transcript protocol images support scoped main-process reads. */
export function supportsRendererTranscriptImageRead(src: string): boolean {
  return (
    src.startsWith(TRANSCRIPT_LOCAL_IMAGE_PREFIX)
    || src.startsWith(TRANSCRIPT_FEDERATED_IMAGE_PREFIX)
  );
}

/** Chromium can display our image protocol, but renderer fetch is CORS-blocked. */
export async function loadImageBlob(src: string, signal?: AbortSignal): Promise<Blob> {
  if (signal?.aborted) {
    throw new DOMException("Image load aborted", "AbortError");
  }
  const readTranscriptImage = getDesktopApi()?.readTranscriptImage;
  if (isTranscriptImageProtocolUrl(src) && readTranscriptImage) {
    const image = await readTranscriptImage(src);
    if (signal?.aborted) throw new DOMException("Image load aborted", "AbortError");
    const binary = atob(image.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: image.mimeType });
  }

  const response = signal ? await fetch(src, { signal }) : await fetch(src);
  if (!response.ok) throw new Error("Image could not be loaded");
  return await response.blob();
}
