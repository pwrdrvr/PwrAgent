import {
  assertNever,
  parseTranscriptImageUrl,
  type ParsedTranscriptImageUrl,
} from "@pwragent/shared/transcript-image-sources";
import { rendererBoundaryTripwire } from "./boundary-tripwire";
import { getDesktopApi } from "./desktop-api";

function isTranscriptImageProtocolKind(parsed: ParsedTranscriptImageUrl): boolean {
  switch (parsed.kind) {
    case "local-file":
    case "federated":
    case "malformed-protocol":
      return true;
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      return false;
    default:
      return assertNever(parsed, "isTranscriptImageProtocolKind");
  }
}

export function isTranscriptImageProtocolUrl(src: string): boolean {
  return isTranscriptImageProtocolKind(parseTranscriptImageUrl(src));
}

/** Local and federated transcript protocol images support scoped main-process reads. */
export function supportsRendererTranscriptImageRead(src: string): boolean {
  const parsed = parseTranscriptImageUrl(src);
  switch (parsed.kind) {
    case "local-file":
      return true;
    case "federated":
      return parsed.ownerImage !== undefined;
    case "malformed-protocol":
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      return false;
    default:
      return assertNever(parsed, "supportsRendererTranscriptImageRead");
  }
}

/** Chromium can display our image protocol, but renderer fetch is CORS-blocked. */
export async function loadImageBlob(src: string, signal?: AbortSignal): Promise<Blob> {
  if (signal?.aborted) {
    throw new DOMException("Image load aborted", "AbortError");
  }
  const readTranscriptImage = getDesktopApi()?.readTranscriptImage;
  const parsed = parseTranscriptImageUrl(src);
  const isProtocolUrl = isTranscriptImageProtocolKind(parsed);
  const isMalformedProtocolUrl =
    parsed.kind === "malformed-protocol"
    || (parsed.kind === "federated" && parsed.ownerImage === undefined);
  if (isMalformedProtocolUrl) {
    rendererBoundaryTripwire.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "malformed-protocol-url",
      detailCode: parsed.kind,
    });
  }
  if (isProtocolUrl && readTranscriptImage) {
    const image = await readTranscriptImage(src);
    if (signal?.aborted) throw new DOMException("Image load aborted", "AbortError");
    const binary = atob(image.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: image.mimeType });
  }
  if (isProtocolUrl && !isMalformedProtocolUrl) {
    rendererBoundaryTripwire.record({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "missing-ipc-bridge",
      detailCode: parsed.kind,
    });
  }

  const response = signal ? await fetch(src, { signal }) : await fetch(src);
  if (!response.ok) throw new Error("Image could not be loaded");
  return await response.blob();
}
