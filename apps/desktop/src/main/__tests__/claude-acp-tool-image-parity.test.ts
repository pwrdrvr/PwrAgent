import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildValidatedBase64ImageDataUrl,
  extractDynamicToolCallImageParts,
  isSafeRasterImageDataUrl,
  MCP_RESOURCE_IMAGE_MIME_TYPES,
  normalizeLiveFallbackDynamicToolImageUrl,
  normalizeRenderableDynamicToolImageUrl,
  normalizeSafeToolImageUrl,
  readLiveToolImageParts,
} from "@pwragent/shared/transcript-image-sources";
import { acpToolUpdateNotifications } from "../acp/acp-live-notifications";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { extractAcpContentImageParts, extractAcpToolImageParts } from "../acp/acp-tool-images";
import { claudeCommandActivity } from "../claude/claude-activity";
import { claudeActivityItem } from "../claude/claude-backend";
import { claudeToolResultContent } from "../claude/claude-tool-activity";
import {
  materializeTranscriptImageEventForRenderer,
  materializeTranscriptImageUrlsForRenderer,
  sanitizeFederatedNotificationImageContent,
  shouldMaterializeLiveTranscriptImageEvent,
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
} from "../transcript-images";
import { buildLiveToolDetails } from "../../renderer/src/features/thread-detail/live-transcript-activity";
import { compareParityRecords } from "./helpers/differential-parity";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;
const SVG_BASE64 = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>").toString("base64");

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeCacheDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function imageSummary(images: readonly AppServerThreadImagePart[] | undefined) {
  return (images ?? []).map((image) => ({
    url: image.url,
    alt: image.alt ?? null,
    width: image.width ?? null,
    height: image.height ?? null,
    unavailableReason: image.unavailableReason ?? null,
  }));
}

describe("Wave 5 Claude and ACP tool image parity and sanitization", () => {
  it("rejects SVG, malformed base64, and control-obfuscated URLs in ACP tool image extractors", () => {
    expect(extractAcpContentImageParts([
      { type: "image", mimeType: "image/svg+xml", data: SVG_BASE64, alt: "svg-block" },
      { type: "image", uri: `data:image/svg+xml;base64,${SVG_BASE64}`, alt: "svg-uri" },
      { type: "image", mimeType: "image/png", data: "!!!not-base64!!!", alt: "bad-b64" },
      { type: "image", uri: "https://example.test/\tshot.png", alt: "tab-url" },
      { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64, alt: "good-png" },
    ])).toEqual([
      { type: "image", url: TINY_PNG_DATA_URL, alt: "good-png" },
    ]);

    expect(extractAcpToolImageParts({
      rawOutput: [{ type: "image", uri: "https://example.test/\r\nshot.png" }],
    })).toEqual([]);

    // Empty or whitespace-only block.uri must still fall back to block.url.
    expect(extractAcpContentImageParts([
      { type: "image", uri: "", url: "https://example.test/fallback.png", alt: "fallback" },
      { type: "image", uri: "   ", url: "https://example.test/ws-fallback.png", alt: "ws-fallback" },
    ])).toEqual([
      { type: "image", url: "https://example.test/fallback.png", alt: "fallback" },
      { type: "image", url: "https://example.test/ws-fallback.png", alt: "ws-fallback" },
    ]);
  });

  it("canonicalizes uppercase file:// URLs, rejects non-authority file: URLs, and rejects control-obfuscated dynamicToolCall URLs", async () => {
    const cacheDir = await makeCacheDir("pwragent-file-canon-");
    const fileUrl = pathToFileURL(path.join(cacheDir, "shot.png")).href;
    const controlObfuscatedFileUrl = `\r\n${pathToFileURL(path.join(cacheDir, "other.png")).href}`;
    const uppercaseFileUrl = fileUrl.replace(/^file:/, "FILE:");
    const nonAuthorityFileUrl = fileUrl.replace(/^file:\/\//, "file:");
    expect(normalizeRenderableDynamicToolImageUrl(uppercaseFileUrl)).toBe(fileUrl);
    expect(normalizeRenderableDynamicToolImageUrl("file:/etc/passwd")).toBeUndefined();
    expect(normalizeRenderableDynamicToolImageUrl("FILE:/etc/passwd")).toBeUndefined();

    // extractDynamicToolCallImageParts must not strip leading/trailing control chars before validation,
    // and its default normalizer must accept uppercase DATA: raster URLs.
    const uppercaseDataUrl = `DATA:image/png;base64,${TINY_PNG_BASE64}`;
    expect(extractDynamicToolCallImageParts({
      type: "dynamicToolCall",
      tool: "capture",
      contentItems: [
        { type: "inputImage", imageUrl: `\t${TINY_PNG_DATA_URL}` },
        { type: "inputImage", image_url: `\r\n${TINY_PNG_DATA_URL}` },
        { type: "inputImage", imageUrl: uppercaseDataUrl, alt: "upper" },
      ],
    })).toEqual([
      { type: "image", url: uppercaseDataUrl, alt: "upper" },
    ]);
    expect(extractDynamicToolCallImageParts(
      {
        type: "dynamicToolCall",
        tool: "capture",
        contentItems: [
          { type: "inputImage", imageUrl: "\thttps://example.test/tab.png" },
          { type: "inputImage", imageUrl: controlObfuscatedFileUrl },
          { type: "inputImage", imageUrl: nonAuthorityFileUrl },
          { type: "inputImage", imageUrl: uppercaseFileUrl, alt: "upper-file" },
        ],
      },
      "capture",
      { normalizeImageUrl: normalizeRenderableDynamicToolImageUrl },
    )).toEqual([
      { type: "image", url: fileUrl, alt: "upper-file" },
    ]);

    // End-to-end live materialization must rewrite FILE:///... to pwragent-image://file/... and drop file:/...
    const event: AgentEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-file-canon",
          turnId: "turn-1",
          item: {
            id: "dyn-file-1",
            type: "dynamicToolCall",
            tool: "capture",
            contentItems: [
              { type: "inputImage", imageUrl: uppercaseFileUrl, alt: "upper-file" },
              { type: "inputImage", imageUrl: nonAuthorityFileUrl, alt: "no-authority" },
            ],
          },
        },
      } as AgentEvent["notification"],
    };
    const materialized = await materializeTranscriptImageEventForRenderer(event, {
      resolveRoot: () => cacheDir,
      retainLocalImage: async () => undefined,
    });
    expect(materialized.rendererImageParts).toHaveLength(1);
    expect(materialized.rendererImageParts![0]!.url).toBe(
      toTranscriptImageProtocolUrl(fileUrl),
    );
  });

  it("drops unsafe URLs from completed tool item.images during live materialization and merges legacy partial PwrSnap retention on commandExecution", async () => {
    const cacheDir = await makeCacheDir("pwragent-cmd-sanitize-");
    const victimPeerUrl = toFederatedTranscriptImageProtocolUrl(
      "victim_peer",
      toTranscriptImageProtocolUrl("file:///tmp/secret.png"),
    );
    const event: AgentEvent = {
      backend: "acp:antigravity",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-cmd-sanitize",
          turnId: "turn-1",
          item: {
            id: "cmd-sanitize-1",
            type: "commandExecution",
            command: "capture",
            status: "completed",
            images: [
              { type: "image", url: `data:image/svg+xml;base64,${SVG_BASE64}`, alt: "svg" },
              { type: "image", url: "javascript:alert(1)", alt: "js" },
              { type: "image", url: "https://example.test/\tshot.png", alt: "tab" },
              { type: "image", url: victimPeerUrl, alt: "cross-peer" },
              { type: "image", url: TINY_PNG_DATA_URL, alt: "good" },
            ],
          },
        },
      } as AgentEvent["notification"],
    };
    const materialized = await materializeTranscriptImageEventForRenderer(event, {
      resolveRoot: () => cacheDir,
    });
    expect(materialized.rendererImageParts).toHaveLength(1);
    expect(materialized.rendererImageParts![0]!.url.startsWith("pwragent-image://file/")).toBe(true);
    expect(materialized.rendererImageParts![0]!.alt).toBe("good");

    // Legacy older-peer partial-retention fallback on commandExecution:
    // only the PwrSnap link is in retainedImages, so buildLiveToolDetails must keep
    // the non-PwrSnap image beside the retained PwrSnap preview.
    const pwrSnapUri = "pwrsnap://capture/cap_cmd_legacy/composite";
    const retainedPreview: AppServerThreadImagePart = {
      type: "image",
      url: toTranscriptImageProtocolUrl("file:///tmp/pwrsnap-legacy.png"),
      alt: "snap.png",
    };
    const merged = buildLiveToolDetails(
      {
        id: "cmd-legacy-1",
        type: "commandExecution",
        command: "capture",
        status: "completed",
        images: [
          { type: "image", url: pwrSnapUri, alt: "snap.png" },
          { type: "image", url: TINY_PNG_DATA_URL, alt: "inline.png" },
        ],
      },
      [retainedPreview],
    )[0]?.images ?? [];
    expect(merged).toEqual([
      retainedPreview,
      { type: "image", url: TINY_PNG_DATA_URL, alt: "inline.png" },
    ]);
  });

  it("rejects malformed base64, HTTP, and control-obfuscated URLs in Claude tool result image blocks", () => {
    const result = claudeToolResultContent([
      { type: "image", source: { type: "url", url: "https://example.test/\tshot.png" } },
      { type: "image", source: { type: "url", url: "http://example.test/insecure.png" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "!!!not-base64!!!" } },
      { type: "image", source: { type: "base64", media_type: "image/svg+xml", data: SVG_BASE64 } },
      { type: "image", source: { type: "url", url: "https://example.test/safe.png" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
    ], "Read shot.png");
    expect(result.images).toEqual([
      { type: "image", url: "https://example.test/safe.png", alt: "Read shot.png" },
      { type: "image", url: TINY_PNG_DATA_URL, alt: "Read shot.png" },
    ]);
  });

  it("projects safe item.images on live unmaterialized ACP commandExecution tool calls and filters unsafe URLs", () => {
    const notifications = acpToolUpdateNotifications({
      threadId: "thread-acp-1",
      turnId: "turn-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        kind: "tool",
        title: "Capture screenshot",
        status: "in_progress",
        content: [{ type: "image", mimeType: "image/png", data: TINY_PNG_BASE64, alt: "shot.png" }],
      },
    });
    expect(notifications).toHaveLength(1);
    const item = (notifications[0]!.params as { item: Record<string, unknown> }).item;
    const details = buildLiveToolDetails(item);
    expect(details[0]?.images).toEqual([
      { type: "image", url: TINY_PNG_DATA_URL, alt: "shot.png" },
    ]);

    const unsafeDetails = buildLiveToolDetails({
      id: "cmd-unsafe",
      type: "commandExecution",
      command: "capture",
      status: "in_progress",
      images: [
        { type: "image", url: "file:///etc/passwd", alt: "file" },
        { type: "image", url: `data:image/svg+xml;base64,${SVG_BASE64}`, alt: "svg" },
        { type: "image", url: TINY_PNG_DATA_URL, alt: "good", width: 1, height: 1 },
      ],
    });
    expect(unsafeDetails[0]?.images).toEqual([
      { type: "image", url: TINY_PNG_DATA_URL, alt: "good", width: 1, height: 1 },
    ]);
  });

  it("matches hydrated ACP replay with 0 diffs for live ACP tool calls carrying inline, HTTPS, and PwrSnap images", async () => {
    const cacheDir = await makeCacheDir("pwragent-acp-parity-");
    const pwrSnapUri = "pwrsnap://capture/cap_acp_1/composite";
    const update: Record<string, unknown> = {
      sessionUpdate: "tool_call_update",
      toolCallId: "acp-tool-1",
      kind: "tool",
      title: "Capture UI",
      status: "completed",
      content: [
        { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64, alt: "inline.png" },
        { type: "image", uri: "https://example.test/remote.png", alt: "remote.png" },
        { type: "resource_link", uri: pwrSnapUri, mimeType: "image/png", name: "snap.png" },
      ],
    };
    const deps = {
      resolveRoot: () => cacheDir,
      readPwrSnapMedia: async () => ({
        ok: true as const,
        mimeType: "image/png",
        dataBase64: TINY_PNG_BASE64,
      }),
    };

    // Live path: acpToolUpdateNotifications -> gate -> materializeTranscriptImageEventForRenderer -> buildLiveToolDetails
    const liveNotifications = acpToolUpdateNotifications({
      threadId: "thread-acp-parity",
      turnId: "turn-1",
      update,
    });
    expect(liveNotifications).toHaveLength(1);
    const liveEvent: AgentEvent = {
      backend: "acp:antigravity",
      notification: liveNotifications[0]!,
    };
    expect(shouldMaterializeLiveTranscriptImageEvent(liveEvent)).toBe(true);
    const materializedLive = await materializeTranscriptImageEventForRenderer(liveEvent, deps);
    const liveItem = (materializedLive.notification.params as { item: Record<string, unknown> }).item;
    const liveImages = imageSummary(buildLiveToolDetails(liveItem, materializedLive.rendererImageParts)[0]?.images);

    // Hydrated path: AcpSessionReplayNormalizer -> materializeTranscriptImageUrlsForRenderer
    const normalizer = new AcpSessionReplayNormalizer({ antigravity: true });
    normalizer.apply({
      sessionId: "thread-acp-parity",
      receivedAt: 1_000,
      update,
    });
    const hydrated = await materializeTranscriptImageUrlsForRenderer({
      backend: "acp:antigravity",
      threadId: "thread-acp-parity",
      fetchedAt: 0,
      replay: normalizer.replay(),
    }, deps);
    const hydratedActivity = hydrated.replay.entries.find((entry) => entry.type === "activity");
    expect(hydratedActivity?.type).toBe("activity");
    const hydratedImages = imageSummary(
      hydratedActivity?.type === "activity" ? hydratedActivity.details[0]?.images : undefined,
    );

    expect(liveImages).toHaveLength(3);
    const diffs = compareParityRecords({
      scenario: "acp-live-vs-hydrated-tool-images",
      leftLabel: "hydrated",
      rightLabel: "live",
      left: { payload: hydratedImages, values: { images: hydratedImages } },
      right: { payload: liveImages, values: { images: liveImages } },
    });
    expect(diffs).toEqual([]);
  });

  it.each([
    {
      name: "shell commandExecution with tool-result images",
      buildEntry: (images: AppServerThreadImagePart[]): AppServerThreadActivityEntry => {
        const base = claudeCommandActivity({
          id: "claude-bash-1",
          command: "screenshot.sh",
          status: "completed",
          output: "captured",
        });
        return {
          ...base,
          details: [{ ...base.details[0]!, images }],
        };
      },
      output: "captured",
    },
    {
      name: "non-shell dynamicToolCall with tool-result images",
      buildEntry: (images: AppServerThreadImagePart[]): AppServerThreadActivityEntry => ({
        type: "activity",
        id: "claude-read-1",
        summary: "Read shot.png",
        status: "completed",
        details: [
          {
            id: "claude-read-1",
            kind: "read",
            label: "Read shot.png",
            path: "/repo/shot.png",
            status: "completed",
            images,
          },
        ],
      }),
      output: "ok",
    },
  ])(
    "matches hydrated Claude replay with 0 diffs for live $name",
    async ({ name, buildEntry, output }) => {
      const cacheDir = await makeCacheDir("pwragent-claude-parity-");
      const { images } = claudeToolResultContent([
        { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
        { type: "image", source: { type: "url", url: "https://example.test/claude.png" } },
      ], "Read shot.png");
      const entry = buildEntry(images);
      const deps = { resolveRoot: () => cacheDir };

      // Live path: claudeActivityItem -> gate -> materializeTranscriptImageEventForRenderer -> buildLiveToolDetails
      const liveItem = claudeActivityItem(entry, output, images);
      const liveEvent: AgentEvent = {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-claude-parity",
            turnId: "turn-1",
            item: liveItem,
          },
        } as AgentEvent["notification"],
      };
      expect(shouldMaterializeLiveTranscriptImageEvent(liveEvent)).toBe(true);
      const materializedLive = await materializeTranscriptImageEventForRenderer(liveEvent, deps);
      const liveImages = imageSummary(
        buildLiveToolDetails(liveItem as Record<string, unknown>, materializedLive.rendererImageParts)[0]?.images,
      );

      // Default images argument on claudeActivityItem(entry) must also retain entry.details images.
      const defaultItem = claudeActivityItem(entry);
      expect(buildLiveToolDetails(defaultItem as Record<string, unknown>)[0]?.images).toHaveLength(2);

      // Hydrated path: materializeTranscriptImageUrlsForRenderer over the stored Claude entry
      const hydrated = await materializeTranscriptImageUrlsForRenderer({
        backend: "claude",
        threadId: "thread-claude-parity",
        fetchedAt: 0,
        replay: {
          entries: [entry],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }, deps);
      const hydratedActivity = hydrated.replay.entries[0];
      const hydratedImages = imageSummary(
        hydratedActivity?.type === "activity" ? hydratedActivity.details[0]?.images : undefined,
      );

      expect(liveImages).toHaveLength(2);
      const diffs = compareParityRecords({
        scenario: `claude-live-vs-hydrated:${name}`,
        leftLabel: "hydrated",
        rightLabel: "live",
        left: { payload: hydratedImages, values: { images: hydratedImages } },
        right: { payload: liveImages, values: { images: liveImages } },
      });
      expect(diffs).toEqual([]);
    },
  );

  it("sanitizes all-hostile item.images and item.contentItems on federated notification ingress", () => {
    const ownerLocalUrl = toTranscriptImageProtocolUrl("file:///tmp/owner-shot.png");
    const expectedScopedUrl = toFederatedTranscriptImageProtocolUrl("owner_peer", ownerLocalUrl);
    const victimPeerUrl = toFederatedTranscriptImageProtocolUrl("victim_peer", ownerLocalUrl);

    const allHostileImagesNotification = {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "cmd-1",
          type: "commandExecution",
          command: "shot",
          images: [
            { type: "image", url: victimPeerUrl, alt: "stolen" },
            { type: "image", url: "file:///etc/passwd", alt: "local-file" },
          ],
        },
      },
    } as unknown as AgentEvent["notification"];
    const sanitizedAllHostile = sanitizeFederatedNotificationImageContent(
      allHostileImagesNotification,
      "owner_peer",
    );
    const sanitizedItem = (sanitizedAllHostile.params as { item: { images?: unknown[] } }).item;
    expect(sanitizedItem.images).toEqual([]);

    const dynamicToolNotification = {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "dyn-1",
          type: "dynamicToolCall",
          tool: "capture",
          contentItems: [
            { type: "inputImage", imageUrl: ownerLocalUrl, alt: "owner" },
            { type: "inputImage", imageUrl: victimPeerUrl, alt: "stolen" },
            { type: "input_image", image_url: "\tfile:///etc/passwd", alt: "obfuscated-file" },
          ],
        },
      },
    } as unknown as AgentEvent["notification"];
    const sanitizedDynamic = sanitizeFederatedNotificationImageContent(
      dynamicToolNotification,
      "owner_peer",
    );
    const sanitizedContentItems = (
      sanitizedDynamic.params as { item: { contentItems?: Array<Record<string, unknown>> } }
    ).item.contentItems;
    expect(sanitizedContentItems).toEqual([
      { type: "inputImage", imageUrl: expectedScopedUrl, alt: "owner" },
    ]);
  });

  it("enforces raster-only MIME, base64, and control-char invariants across generated tool image inputs", () => {
    const arbRasterMime = fc.constantFrom(...MCP_RESOURCE_IMAGE_MIME_TYPES);
    const arbValidBase64 = fc.uint8Array({ minLength: 1, maxLength: 64 }).map((bytes) =>
      Buffer.from(bytes).toString("base64"),
    );
    const arbControlChar = fc.constantFrom("\t", "\r", "\n", "\0", "\u001f");

    fc.assert(
      fc.property(arbRasterMime, arbValidBase64, arbControlChar, (mime, base64, ctrl) => {
        const built = buildValidatedBase64ImageDataUrl(mime, base64);
        expect(built).toBe(`data:${mime};base64,${base64}`);
        expect(isSafeRasterImageDataUrl(built!)).toBe(true);
        expect(normalizeSafeToolImageUrl(built)).toBe(built);

        // SVG and non-raster MIME types are always rejected.
        expect(buildValidatedBase64ImageDataUrl("image/svg+xml", base64)).toBeUndefined();
        expect(isSafeRasterImageDataUrl(`data:image/svg+xml;base64,${base64}`)).toBe(false);
        expect(normalizeSafeToolImageUrl(`data:image/svg+xml;base64,${base64}`)).toBeUndefined();

        // Control-obfuscated URLs are always rejected.
        expect(normalizeSafeToolImageUrl(`${ctrl}${built}`)).toBeUndefined();
        expect(normalizeSafeToolImageUrl(`https://example.test/${ctrl}shot.png`)).toBeUndefined();

        // Tool outputs on main never accept federated cross-peer protocol URLs.
        const federatedUrl = toFederatedTranscriptImageProtocolUrl(
          "victim_peer",
          toTranscriptImageProtocolUrl("file:///tmp/x.png"),
        );
        expect(normalizeRenderableDynamicToolImageUrl(federatedUrl)).toBeUndefined();
        expect(normalizeLiveFallbackDynamicToolImageUrl(federatedUrl)).toBe(federatedUrl);

        // readLiveToolImageParts preserves dimensions and strips invalid URLs.
        const parts = readLiveToolImageParts([
          { type: "image", url: built, alt: "ok", width: 10, height: 20 },
          { type: "image", url: `data:image/svg+xml;base64,${base64}`, alt: "svg" },
          { type: "image", url: "file:///tmp/secret.png", alt: "file" },
        ]);
        expect(parts).toEqual([
          { type: "image", url: built, alt: "ok", width: 10, height: 20 },
        ]);
      }),
      { numRuns: 50 },
    );
  });
});
