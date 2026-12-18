import { protocol } from "electron";
import { MAX_TRANSCRIPT_IMAGE_BYTES } from "@pwragent/shared/transcript-image-sources";
import { readSafeRegularFileBounded, SafeFileReadError } from "../host-path-safety";
import { isValidImageContentForMimeType } from "../image-content-validation";
import {
  TRANSCRIPT_IMAGE_PROTOCOL_SCHEME,
  decodeFederatedTranscriptImageProtocolRequest,
  decodeFederatedTranscriptImageResponse,
  resolveTranscriptImageProtocolRequest,
  transcriptImageResponse,
  type TranscriptImageProtocolInstallOptions,
  type TranscriptImageProtocolOptions,
} from "../transcript-images";
export * from "../transcript-images";
export function registerTranscriptImageProtocolScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: TRANSCRIPT_IMAGE_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
      },
    },
  ]);
}

export function installTranscriptImageProtocol(
  options: TranscriptImageProtocolInstallOptions & TranscriptImageProtocolOptions = {},
): void {
  protocol.handle(TRANSCRIPT_IMAGE_PROTOCOL_SCHEME, async (request) => {
    const federatedRequest = decodeFederatedTranscriptImageProtocolRequest(
      request.url,
    );
    if (federatedRequest) {
      if (!options.resolveFederatedImage) {
        return new Response("federated transcript image transport unavailable", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      try {
        const image = decodeFederatedTranscriptImageResponse(
          await options.resolveFederatedImage(federatedRequest),
        );
        if (!image) {
          return new Response("invalid federated transcript image response", {
            status: 502,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        return transcriptImageResponse(image.bytes, image.mimeType);
      } catch (error) {
        return new Response(
          error instanceof Error ? error.message : String(error),
          {
            status: 502,
            headers: { "content-type": "text/plain; charset=utf-8" },
          },
        );
      }
    }

    const resolution = await resolveTranscriptImageProtocolRequest(request.url, options);
    if (!resolution.ok) {
      return new Response(resolution.message, {
        status: resolution.status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    let bytes: Buffer;
    try {
      ({ bytes } = await readSafeRegularFileBounded(resolution.path, {
        maxBytes: MAX_TRANSCRIPT_IMAGE_BYTES,
        minBytes: 1,
      }));
    } catch (error) {
      const status = error instanceof SafeFileReadError && error.code !== "not-regular-file"
        ? 415
        : 404;
      return new Response("transcript image unavailable", {
        status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (!isValidImageContentForMimeType(bytes, resolution.mimeType)) {
      return new Response("unsupported transcript image content", {
        status: 415,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return transcriptImageResponse(bytes, resolution.mimeType);
  });
}
