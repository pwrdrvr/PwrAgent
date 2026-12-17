// Test-only fixtures and helpers for the messaging interface.
//
// Imported via `@pwragent/messaging-interface/testing`. Production code must
// not import from this module — capability profiles in production should
// come from a real provider's profile declaration, not from a permissive
// catch-all that bypasses capability discovery.

import assert from "node:assert/strict";
import type {
  MessagingAttachmentDownloadRequest,
  MessagingAttachmentDownloadResult,
  MessagingCapabilityProfile,
  MessagingInboundRejectedListener,
  MessagingRejectedInboundEvent,
} from "./index.js";

/**
 * A capability profile that advertises generous limits and full feature
 * support across all dimensions. Use only in tests where the real provider
 * profile is irrelevant. In production, every adapter must declare its
 * actual capability profile.
 */
export const PERMISSIVE_CAPABILITY_PROFILE: MessagingCapabilityProfile = {
  actions: {
    maxActions: 100,
    maxActionsPerRow: 8,
    maxLabelLength: 256,
    supportsStyles: true,
    supportsDisabled: true,
    supportsLayoutHints: true,
    maxCallbackPayloadBytes: 256,
  },
  text: {
    maxLength: 16384,
    encoding: "characters",
    markdownDialect: "markdown",
    supportsCodeBlocks: true,
    supportsBold: true,
    supportsItalic: true,
    supportsLinks: true,
    supportsInlineCode: true,
    supportsMessageEdit: true,
  },
  conversationInput: {
    reportsBotMention: true,
  },
  outboundAttachments: {
    maxUploadBytes: 100 * 1024 * 1024,
    supportsFileUpload: true,
    supportsImageUpload: true,
    supportsRemoteImageUrl: true,
  },
};

/**
 * Inbound-rejected listeners that fail in both ways an adapter must survive,
 * followed by one that records what it receives. Register them in order, call
 * `watch()` before the rejection is triggered, and `settle()` after it.
 *
 * `received` holds the events the healthy listener saw. `unhandled` holds any
 * promise rejection that escaped the adapter. `errors` holds what the throwing
 * and rejecting listeners raised, so a test can check the adapter logged them.
 */
export function failingInboundRejectedListeners() {
  const received: MessagingRejectedInboundEvent[] = [];
  const unhandled: unknown[] = [];
  const errors = [
    new Error("inbound-rejected listener threw"),
    new Error("inbound-rejected listener rejected"),
  ];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  const listeners: MessagingInboundRejectedListener[] = [
    () => {
      throw errors[0];
    },
    async () => {
      throw errors[1];
    },
    (event) => {
      received.push(event);
    },
  ];
  return {
    errors,
    listeners,
    received,
    unhandled,
    watch(): void {
      process.on("unhandledRejection", onUnhandled);
    },
    async settle(): Promise<void> {
      // Node reports an unhandled rejection after the microtask queue drains.
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.off("unhandledRejection", onUnhandled);
    },
  };
}

// With no prefetch, each pull corresponds to a read by the downloader.
// Fail on a fourth pull so a regression cannot hang CI or exhaust memory.
function attachmentStreamFixture(length?: string, status = 200) {
  const stats = { pulls: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++stats.pulls > 3) throw new Error("Read beyond the first excess chunk");
      controller.enqueue(stats.pulls === 3 ? Uint8Array.of(5) : Uint8Array.of(1, 2));
    },
    cancel() {
      stats.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const response = new Response(body, {
    status,
    headers: length === undefined ? {} : { "content-length": length },
  });
  return { response, stats };
}

export async function checkAttachmentDownload(
  download: (request: MessagingAttachmentDownloadRequest, response: Response) => Promise<MessagingAttachmentDownloadResult>,
): Promise<void> {
  const request: MessagingAttachmentDownloadRequest = {
    attachment: {
      id: "123",
      kind: "file",
      disposition: "available",
      name: "test.txt",
      mimeType: "text/plain",
    },
    maxBytes: 4,
    signal: new AbortController().signal,
  };
  for (const [length, pulls] of [["5", 0], [undefined, 3], ["1", 3], ["4", 3], ["invalid", 3]] as const) {
    const { response, stats } = attachmentStreamFixture(length);
    await assert.rejects(download(request, response), /limit/, `Content-Length: ${length}`);
    assert.deepEqual(stats, { pulls, cancelled: true }, `Content-Length: ${length}`);
  }

  const failed = attachmentStreamFixture(undefined, 503);
  await assert.rejects(download(request, failed.response), /503/);
  assert.deepEqual(failed.stats, { pulls: 0, cancelled: true });

  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(1));
      controller.enqueue(Uint8Array.of(2, 3, 4));
      controller.close();
    },
  }), { headers: { "content-length": "4" } });
  assert.deepEqual(await download(request, response), {
    data: Uint8Array.of(1, 2, 3, 4),
    fileName: "test.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
  });
}
