import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadImagePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { ItemCompletedNotification } from "@pwrdrvr/codex-app-server-protocol/v2";
import { resetCachedActiveProfileNameForTests } from "../profile";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);
const SAMPLE_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
  Buffer.from([0x0e, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00]),
]);

const protocolHandleMock = vi.fn();
const protocolRegisterSchemesAsPrivilegedMock = vi.fn();

vi.mock("electron", () => ({
  protocol: {
    handle: protocolHandleMock,
    registerSchemesAsPrivileged: protocolRegisterSchemesAsPrivilegedMock,
  },
}));

describe("transcript image protocol", () => {
  let tempDir: string;

  beforeEach(async () => {
    resetCachedActiveProfileNameForTests();
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-transcript-images-"));
    protocolHandleMock.mockReset();
    protocolRegisterSchemesAsPrivilegedMock.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each(["codex", "claude"] as const)("retains completed %s previews once and reopens them after source removal", async (backend) => {
    const { materializeTranscriptImageEventForRenderer, materializeTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const worktree = path.join(tempDir, "worktree");
    const temporary = await mkdtemp(path.join(os.tmpdir(), "pwragent-live-preview-"));
    await mkdir(worktree);
    const paths = [path.join(worktree, "mockup.png"), path.join(temporary, "screenshot.png")];
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==", "base64");
    await Promise.all(paths.map((file) => writeFile(file, bytes)));
    const text = paths.map((file) => `![Preview](${file})\n![Again](${file})`).join("\n");
    const event: AgentEvent = { backend, notification: { method: "item/completed", params: {
      threadId: "live-images", turnId: "turn", item: { id: "reply", type: "agentMessage", text },
    } } };
    const dependencies = { resolveRoot: () => path.join(tempDir, "cache"), retainLocalImage: async () => undefined };
    const options = { approvedLocalImageRoots: [worktree], includeTemporaryImageRoots: true };
    try {
      const live = await materializeTranscriptImageEventForRenderer(event, dependencies, options);
      expect(live.rendererImageParts).toHaveLength(2);
      for (const image of live.rendererImageParts ?? []) {
        await expect(readFile(filePathFromProtocolUrl(image.url))).resolves.toEqual(bytes);
      }
      await Promise.all(paths.map((file) => rm(file)));
      const message = { id: "reply", role: "assistant" as const, text };
      const reopened = await materializeTranscriptImageUrlsForRenderer({
        backend, threadId: "live-images", fetchedAt: 0,
        replay: { entries: [{ type: "message", ...message }], messages: [message], pagination: { supportsPagination: false, hasPreviousPage: false } },
      }, dependencies, options);
      expect(reopened.replay.messages[0]?.parts?.filter((part) => part.type === "image")).toEqual(live.rendererImageParts);
      const repeated = await materializeTranscriptImageUrlsForRenderer(reopened, dependencies, options);
      expect(repeated.replay.messages[0]?.parts).toEqual(reopened.replay.messages[0]?.parts);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it.each(["worktree", "temporary"])("retains a native imageView from %s for identical live and reopened previews", async (location) => {
    const { materializeTranscriptImageEventForRenderer, materializeTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const sourceRoot = location === "temporary"
      ? await mkdtemp(path.join(path.sep === "/" ? "/tmp" : os.tmpdir(), "pwragent-native-image-"))
      : path.join(tempDir, "worktree");
    await mkdir(sourceRoot, { recursive: true });
    const file = path.join(sourceRoot, "native (v1)#100%.png");
    const bytes = SAMPLE_PNG;
    await writeFile(file, bytes);
    const params = {
      threadId: "native-thread", turnId: "native-turn", completedAtMs: 1,
      item: { type: "imageView", id: "native-view", path: file },
    } satisfies ItemCompletedNotification;
    const event: AgentEvent = { backend: "codex", notification: { method: "item/completed", params } };
    const dependencies = { resolveRoot: () => path.join(tempDir, "cache"), retainLocalImage: async () => undefined };
    const options = { approvedLocalImageRoots: location === "worktree" ? [sourceRoot] : [], includeTemporaryImageRoots: location === "temporary" };
    try {
      const live = await materializeTranscriptImageEventForRenderer(event, dependencies, options);
      expect(live.rendererImageParts).toEqual([expect.objectContaining({
        type: "image", sourceUrl: pathToFileURL(file).toString(), alt: path.basename(file),
      })]);
      const image = live.rendererImageParts![0]!;
      await expect(readFile(filePathFromProtocolUrl(image.url))).resolves.toEqual(bytes);
      await rm(file);
      const sourceImage: AppServerThreadImagePart = { type: "image", url: pathToFileURL(file).toString(), sourceUrl: pathToFileURL(file).toString(), alt: path.basename(file) };
      const reopened = await materializeTranscriptImageUrlsForRenderer({
        backend: "codex", threadId: "native-thread", fetchedAt: 2,
        replay: { entries: [{ type: "activity", id: "activity-native", summary: "View image", status: "completed", details: [{
          id: params.item.id, kind: "command", label: `View image: ${file}`, images: [sourceImage],
        }] }], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      }, dependencies, options);
      expect(reopened.replay.entries[0]).toMatchObject({ details: [{ images: [image] }] });
      expect((await materializeTranscriptImageEventForRenderer(event, dependencies, options)).rendererImageParts).toEqual([image]);
    } finally {
      if (location === "temporary") await rm(sourceRoot, { recursive: true, force: true });
    }
  });

  it("drops unsafe or missing native images without reading media or losing the activity", async () => {
    const { materializeTranscriptImageEventForRenderer } = await import("../shell/transcript-image-protocol");
    const approved = path.join(tempDir, "worktree");
    await mkdir(approved);
    const privateFile = path.join(tempDir, "private.png");
    await writeFile(privateFile, Buffer.from([1]));
    const linkedFile = path.join(approved, "linked.png");
    await symlink(privateFile, linkedFile);
    const readPwrSnapMedia = vi.fn();
    for (const file of [privateFile, linkedFile, path.join(approved, "missing.png"), "relative.png", "https://example.com/image.png"]) {
      const event: AgentEvent = { backend: "codex", notification: { method: "item/completed", params: {
        threadId: "unsafe-thread", item: { type: "imageView", id: file, path: file },
      } } };
      const result = await materializeTranscriptImageEventForRenderer(event, {
        resolveRoot: () => path.join(tempDir, "cache"), readPwrSnapMedia,
      }, { approvedLocalImageRoots: [approved] });
      expect(result.rendererImageParts).toEqual([]);
      expect(result.notification).toBe(event.notification);
    }
    expect(readPwrSnapMedia).not.toHaveBeenCalled();
  });

  it("does no image work for deltas, plain paths, code examples, or external Markdown images", async () => {
    const { materializeTranscriptImageEventForRenderer } = await import("../shell/transcript-image-protocol");
    const resolveApprovedLocalImageRoots = vi.fn(async () => []);
    const writeFile = vi.fn();
    const readPwrSnapMedia = vi.fn();
    const delta: AgentEvent = { backend: "codex", notification: { method: "item/agentMessage/delta", params: { threadId: "thread", itemId: "reply", delta: "![Preview](/tmp/image.png)" } } };
    expect(await materializeTranscriptImageEventForRenderer(delta, { writeFile, readPwrSnapMedia }, { resolveApprovedLocalImageRoots })).toBe(delta);
    const event: AgentEvent = { backend: "claude", notification: { method: "item/completed", params: {
      threadId: "thread", item: { id: "reply", type: "agentMessage", text: "`/tmp/image.png`\n`![Example](/tmp/image.png)`\n![Remote](https://example.com/image.png)" },
    } } };
    expect(await materializeTranscriptImageEventForRenderer(event, { writeFile, readPwrSnapMedia }, { resolveApprovedLocalImageRoots })).toBe(event);
    expect(resolveApprovedLocalImageRoots).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(readPwrSnapMedia).not.toHaveBeenCalled();
  });

  it("keeps missing and disallowed live references readable", async () => {
    const { materializeTranscriptImageEventForRenderer } = await import("../shell/transcript-image-protocol");
    const resolveLocalImageLink = vi.fn(async () => ({ ok: false as const, status: 403, message: "Forbidden" }));
    const dependencies = { resolveRoot: () => path.join(tempDir, "cache"), resolveLocalImageLink };
    const event: AgentEvent = { backend: "codex", notification: { method: "item/completed", params: {
      threadId: "thread", item: { id: "reply", type: "agentMessage", text: "![Private](/private/image.png)" },
    } } };
    expect(await materializeTranscriptImageEventForRenderer(event, dependencies)).toBe(event);
    resolveLocalImageLink.mockResolvedValue({ ok: false, status: 404, message: "Missing" });
    expect(await materializeTranscriptImageEventForRenderer(event, dependencies)).toBe(event);
  });

  it("promotes legacy image references and resolves them after the shared source is removed", async () => {
    vi.stubEnv("PWRAGENT_HOME", tempDir);
    vi.stubEnv("PWRAGENT_PROFILE", "test");
    const { materializeTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const bytes = SAMPLE_PNG;
    const digest = createHash("sha256").update(bytes).digest("hex");
    const legacyPath = path.join(tempDir, "profiles", "test", "state", "turn-input-attachments", digest, "image.png");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(legacyPath, bytes);
    const input = {
      backend: "codex" as const, threadId: "legacy-thread", fetchedAt: 0,
      replay: {
        entries: [],
        messages: [{ id: "legacy", role: "user" as const, text: "Image", parts: [{ type: "image" as const, url: toProtocolUrl(legacyPath) }] }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
    const first = await materializeTranscriptImageUrlsForRenderer(input);
    const part = first.replay.messages[0]?.parts?.[0];
    if (part?.type !== "image") throw new Error("Expected retained image.");
    const ownedPath = filePathFromProtocolUrl(part.url);
    expect(ownedPath).toContain(path.join("thread-assets", "codex", "legacy-thread"));
    await expect(readFile(ownedPath)).resolves.toEqual(bytes);
    await rm(legacyPath);
    const second = await materializeTranscriptImageUrlsForRenderer(input);
    expect(second.replay.messages[0]?.parts).toEqual(first.replay.messages[0]?.parts);
  });

  it("does no retention work for images already owned by the displayed thread", async () => {
    vi.stubEnv("PWRAGENT_HOME", tempDir);
    vi.stubEnv("PWRAGENT_PROFILE", "test");
    const { materializeTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const retainLocalImage = vi.fn(async () => { throw new Error("Unexpected retention work"); });
    const url = pathToFileURL(path.join(tempDir, "profiles", "test", "state", "thread-assets", "codex", "fast-thread", "digest", "image.png")).toString();
    const input = {
      backend: "codex" as const, threadId: "fast-thread", fetchedAt: 0,
      replay: {
        entries: [],
        messages: [{ id: "owned", role: "user" as const, text: "Image", parts: [{ type: "image" as const, url }] }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
    await materializeTranscriptImageUrlsForRenderer(input, { retainLocalImage });
    await materializeTranscriptImageUrlsForRenderer(input, { retainLocalImage });
    expect(retainLocalImage).not.toHaveBeenCalled();
  });

  it.each(["file:///tmp/100%image.png", "file:///tmp/image%2Fname.png"])("preserves the conversation when one image has a malformed file URL: %s", async (url) => {
    const { materializeTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const validPath = path.join(tempDir, "good.png");
    const retainLocalImage = vi.fn(async () => undefined);
    const response = {
      backend: "codex" as const, threadId: "mixed-images", fetchedAt: 0,
      replay: {
        entries: [],
        messages: [{
          id: "mixed", role: "user" as const, text: "Keep the conversation readable",
          parts: [
            { type: "image" as const, url },
            { type: "image" as const, url: pathToFileURL(validPath).toString() },
          ],
        }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
    const result = await materializeTranscriptImageUrlsForRenderer(response, { retainLocalImage });
    expect(result.replay.messages[0]?.text).toBe("Keep the conversation readable");
    expect(result.replay.messages[0]?.parts).toEqual([
      { type: "image", url },
      { type: "image", url: toProtocolUrl(validPath) },
    ]);
    expect(retainLocalImage).toHaveBeenCalledTimes(1);
  });

  it("registers a secure custom image protocol", async () => {
    const { registerTranscriptImageProtocolScheme } = await import(
      "../shell/transcript-image-protocol"
    );

    registerTranscriptImageProtocolScheme();

    expect(protocolRegisterSchemesAsPrivilegedMock).toHaveBeenCalledWith([
      {
        scheme: "pwragent-image",
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
        },
      },
    ]);
  });

  it("resolves raster images from any PwrAgent profile under the configured root", async () => {
    const { resolveTranscriptImageProtocolRequest } = await import(
      "../shell/transcript-image-protocol"
    );
    const pwragentHome = path.join(tempDir, "pwragent-home");
    const imagePath = path.join(
      pwragentHome,
      "profiles",
      "test-profile",
      "state",
      "image-inputs",
      "image.png"
    );
    await mkdir(path.dirname(imagePath), { recursive: true });
    await writeFile(imagePath, SAMPLE_PNG);

    const result = await resolveTranscriptImageProtocolRequest(
      toProtocolUrl(imagePath),
      {
        env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
        homeDir: path.join(tempDir, "home"),
      }
    );

    expect(result).toEqual({
      ok: true,
      path: await realpath(imagePath),
      mimeType: "image/png",
    });
  });

  it("reads approved cached and direct-file SVG bytes for the renderer", async () => {
    const { readTranscriptImageForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const pwragentHome = path.join(tempDir, "pwragent-home");
    const homeDir = path.join(tempDir, "home");
    const imagePath = path.join(
      pwragentHome, "profiles", "dev", "state", "thread-images", "codex", "thread", "graph.svg",
    );
    const directFilePath = path.join(homeDir, ".codex", "worktrees", "image.svg");
    const unrelatedPath = path.join(tempDir, "other.svg");
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    await mkdir(path.dirname(imagePath), { recursive: true });
    await mkdir(path.dirname(directFilePath), { recursive: true });
    await writeFile(imagePath, svg);
    await writeFile(directFilePath, svg);
    await writeFile(unrelatedPath, svg);
    const options = {
      env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
      homeDir,
    };

    await expect(readTranscriptImageForRenderer(toProtocolUrl(imagePath), options))
      .resolves.toEqual({ dataBase64: svg.toString("base64"), mimeType: "image/svg+xml" });
    await expect(readTranscriptImageForRenderer(toProtocolUrl(directFilePath), options))
      .resolves.toEqual({ dataBase64: svg.toString("base64"), mimeType: "image/svg+xml" });
    await expect(readTranscriptImageForRenderer(toProtocolUrl(unrelatedPath), options))
      .rejects.toThrow("transcript image path is not allowed");
  });

  it("rewrites file image URLs in thread/read responses before they reach the renderer", async () => {
    const { rewriteTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const fileUrl = "file:///Users/test/.pwragent/profiles/dev/state/image-inputs/image.png";
    const dataUrl = "data:image/png;base64,AQID";

    const response = rewriteTranscriptImageUrlsForRenderer({
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-images",
      replay: {
        entries: [
          {
            type: "message",
            id: "entry-1",
            role: "user",
            text: "what's in this?",
            parts: [
              { type: "text", text: "what's in this?" },
              { type: "image", url: fileUrl },
            ],
          },
        ],
        messages: [
          {
            id: "message-1",
            role: "user",
            text: "what's in this?",
            parts: [
              { type: "image", url: fileUrl },
              { type: "image", url: dataUrl },
            ],
          },
        ],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    });

    expect(response.replay.entries[0]).toMatchObject({
      parts: [
        { type: "text", text: "what's in this?" },
        { type: "image", url: `pwragent-image://file/${encodeURIComponent(fileUrl)}` },
      ],
    });
    expect(response.replay.messages[0]).toMatchObject({
      parts: [
        { type: "image", url: `pwragent-image://file/${encodeURIComponent(fileUrl)}` },
        { type: "image", url: dataUrl },
      ],
    });
  });

  it("rewrites only owner-local image URLs into lazy federation protocol URLs", async () => {
    const {
      rewriteFederatedTranscriptImageUrlsForRenderer,
      toFederatedTranscriptImageProtocolUrl,
    } = await import("../shell/transcript-image-protocol");
    const ownerUrl = toProtocolUrl(
      "/Users/owner/.pwragent/profiles/default/state/image-inputs/image.png",
    );
    // The owner materializes a live PwrSnap link into a local file before it
    // serves the thread. One still in the transcript had no session behind
    // it, and the viewer has no session either, so neither is routed.
    const pwrSnapUri = "pwrsnap://capture/cap_1/composite";
    const legacyUrl =
      "http://127.0.0.1:51729/media?grant=read-once-grant&signature=valid-signature";
    const parts = [
      { type: "image" as const, url: ownerUrl },
      { type: "image" as const, url: pwrSnapUri, unavailableReason: "ended" },
      { type: "image" as const, url: legacyUrl, unavailableReason: "legacy" },
    ];

    const response = rewriteFederatedTranscriptImageUrlsForRenderer({
      backend: "codex",
      fetchedAt: 1,
      threadId: "thread-images",
      replay: {
        entries: [
          { type: "message", id: "entry-1", role: "assistant", text: "Shown.", parts },
        ],
        messages: [
          { id: "message-1", role: "assistant", text: "Shown.", parts },
        ],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    }, "owner_one");

    const expected = [
      { type: "image", url: toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl) },
      parts[1],
      parts[2],
    ];
    expect(response.replay.entries[0]).toMatchObject({ parts: expected });
    expect(response.replay.messages[0]).toMatchObject({ parts: expected });
  });

  it("serves federation protocol URLs through the remote image resolver", async () => {
    const {
      installTranscriptImageProtocol,
      toFederatedTranscriptImageProtocolUrl,
    } = await import("../shell/transcript-image-protocol");
    const ownerUrl = toProtocolUrl(
      "/Users/owner/.pwragent/profiles/default/state/image-inputs/image.png",
    );
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const resolveFederatedImage = vi.fn(async () => ({
      dataBase64: pngBytes.toString("base64"),
      mimeType: "image/png",
    }));

    installTranscriptImageProtocol({ resolveFederatedImage });
    const handler = protocolHandleMock.mock.calls[0]?.[1] as (
      request: { url: string },
    ) => Promise<Response>;
    const response = await handler({
      url: toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl),
    });

    expect(resolveFederatedImage).toHaveBeenCalledWith({
      instanceId: "owner_one",
      url: ownerUrl,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array(pngBytes),
    );

    resolveFederatedImage.mockClear();
    for (const url of [
      "http://127.0.0.1:51729/media?grant=read-once-grant&signature=valid-signature",
      "pwrsnap://capture/cap_1/composite",
    ]) {
      const refused = await handler({
        url: toFederatedTranscriptImageProtocolUrl("owner_one", url),
      });
      expect(refused.status).toBeGreaterThanOrEqual(400);
    }
    expect(resolveFederatedImage).not.toHaveBeenCalled();
  });

  it("serves SVG images with a restrictive content policy", async () => {
    const {
      installTranscriptImageProtocol,
      toFederatedTranscriptImageProtocolUrl,
    } = await import("../shell/transcript-image-protocol");
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>');
    installTranscriptImageProtocol({
      resolveFederatedImage: async () => ({
        dataBase64: svg.toString("base64"),
        mimeType: "image/svg+xml",
      }),
    });
    const handler = protocolHandleMock.mock.calls[0]?.[1] as (
      request: { url: string },
    ) => Promise<Response>;
    const response = await handler({
      url: toFederatedTranscriptImageProtocolUrl("owner", toProtocolUrl("/image.svg")),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(svg);
  });

  it("materializes data image URLs into thread-scoped files before renderer IPC", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const dataUrl = "data:image/png;base64,AQID";
    const writes: string[] = [];

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "codex:thread/images",
        replay: {
          entries: [
            { type: "activity", id: "tool", summary: "Screenshot", details: [
              { id: "image", kind: "read", label: "Screenshot", images: [{ type: "image", url: dataUrl }] },
            ] },
            {
              type: "message",
              id: "entry-1",
              role: "user",
              text: "what's in this?",
              parts: [
                { type: "text", text: "what's in this?" },
                { type: "image", url: dataUrl },
              ],
            },
          ],
          messages: [
            {
              id: "message-1",
              role: "user",
              text: "what's in this?",
              parts: [{ type: "image", url: dataUrl }],
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
      {
        resolveRoot: ({ backend, threadId }) =>
          path.join(
            tempDir,
            "thread-images",
            backend,
            encodeURIComponent(threadId),
          ),
        writeFile: async (filePath, data) => {
          writes.push(filePath);
          await writeFile(filePath, data);
        },
      }
    );

    const entryPart = response.replay.entries[1]?.type === "message"
      ? response.replay.entries[1].parts?.[1]
      : undefined;
    const messagePart = response.replay.messages[0]?.parts?.[0];
    expect(entryPart).toMatchObject({
      type: "image",
      url: expect.stringMatching(/^pwragent-image:\/\/file\//),
    });
    expect(messagePart).toEqual(entryPart);
    expect(response.replay.entries[0]?.type === "activity"
      ? response.replay.entries[0].details[0]?.images?.[0] : undefined).toEqual(entryPart);
    expect(JSON.stringify(response)).not.toContain("data:image/");
    const { rewriteFederatedTranscriptImageUrlsForRenderer } = await import("../shell/transcript-image-protocol");
    const remote = rewriteFederatedTranscriptImageUrlsForRenderer(response, "owner");
    expect(remote.replay.entries[0]?.type === "activity"
      ? remote.replay.entries[0].details[0]?.images?.[0]?.url : undefined).toMatch(/^pwragent-image:\/\/federation\/owner\//);
    expect(writes).toHaveLength(1);
    const materializedPath =
      entryPart?.type === "image" ? filePathFromProtocolUrl(entryPart.url) : "";
    expect(materializedPath).toContain(
      path.join("thread-images", "codex", "codex%3Athread%2Fimages")
    );
    expect(path.basename(materializedPath)).toMatch(/^[a-f0-9]{64}\.png$/);
    await expect(readFile(materializedPath)).resolves.toEqual(Buffer.from([1, 2, 3]));
  });

  it("materializes live PwrSnap resource links into thread-scoped files", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const uri = "pwrsnap://capture/cap_1/composite";
    const readPwrSnapMedia = vi.fn(async () => ({
      ok: true as const,
      mimeType: "image/jpeg",
      dataBase64: Buffer.from([4, 5, 6]).toString("base64"),
    }));
    const root = path.join(tempDir, "thread-images");
    const read = async () => await materializeTranscriptImageUrlsForRenderer(
      pwrSnapReply("codex:thread/pwrsnap-image", uri),
      { readPwrSnapMedia, resolveRoot: () => root },
    );

    const response = await read();
    const entryPart = response.replay.entries[0]?.type === "message"
      ? response.replay.entries[0].parts?.[1]
      : undefined;
    expect(entryPart).toMatchObject({
      type: "image",
      url: expect.stringMatching(/^pwragent-image:\/\/file\//),
    });
    expect(response.replay.messages[0]?.parts?.[0]).toEqual(entryPart);
    // One read for both copies of the link, on the transcript's own thread.
    expect(readPwrSnapMedia).toHaveBeenCalledTimes(1);
    expect(readPwrSnapMedia).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "codex:thread/pwrsnap-image",
      uri,
    });
    const materializedPath =
      entryPart?.type === "image" ? filePathFromProtocolUrl(entryPart.url) : "";
    expect(path.basename(materializedPath)).toBe(
      `pwrsnap-${createHash("sha256").update(uri).digest("hex")}.jpg`,
    );
    await expect(readFile(materializedPath)).resolves.toEqual(Buffer.from([4, 5, 6]));

    // After the session ends, the cached copy still renders and nothing is read.
    readPwrSnapMedia.mockResolvedValue({ ok: false, reason: "session-ended" } as never);
    readPwrSnapMedia.mockClear();
    const later = await read();
    expect(later.replay.messages[0]?.parts?.[0]).toEqual(entryPart);
    expect(readPwrSnapMedia).not.toHaveBeenCalled();
  });

  it("shows PwrSnap links it cannot read as unavailable instead of retrying", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const uri = "pwrsnap://capture/cap_2/original";
    for (const [read, reason] of [
      [{ ok: false, reason: "session-ended" }, /session that returned it has ended/],
      [{ ok: false, reason: "failed" }, /could not provide/],
      [{ ok: true, mimeType: "video/mp4", dataBase64: "AAAA" }, /could not provide/],
      [{ ok: true, mimeType: "image/png", dataBase64: "" }, /could not provide/],
    ] as const) {
      const readPwrSnapMedia = vi.fn(async () => read);
      const writeFile = vi.fn();
      const response = await materializeTranscriptImageUrlsForRenderer(
        pwrSnapReply("thread-unavailable", uri),
        { readPwrSnapMedia, writeFile, resolveRoot: () => path.join(tempDir, "unavailable") },
      );
      expect(response.replay.messages[0]?.parts).toEqual([
        { type: "image", url: uri, unavailableReason: expect.stringMatching(reason) },
      ]);
      expect(readPwrSnapMedia).toHaveBeenCalledTimes(1);
      expect(writeFile).not.toHaveBeenCalled();
    }
  });

  it("shows legacy PwrSnap loopback media as unavailable without requesting it", async () => {
    const { materializeTranscriptImageUrlsForRenderer, readTranscriptImageProtocolRequest } =
      await import("../shell/transcript-image-protocol");
    const legacyUrl =
      "http://127.0.0.1:51729/media?grant=read-once-grant&signature=valid-signature";
    const readPwrSnapMedia = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    try {
      const response = await materializeTranscriptImageUrlsForRenderer(
        pwrSnapReply("thread-legacy", legacyUrl),
        { readPwrSnapMedia, resolveRoot: () => path.join(tempDir, "legacy") },
      );
      expect(response.replay.messages[0]?.parts).toEqual([
        {
          type: "image",
          url: legacyUrl,
          unavailableReason: expect.stringMatching(/no longer serves/),
        },
      ]);
      // A peer cannot ask this owner to request it either.
      await expect(readTranscriptImageProtocolRequest(legacyUrl)).rejects.toThrow();
      expect(readPwrSnapMedia).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not fetch arbitrary HTTP image URLs", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const externalUrl = "https://example.com/untrusted-image.png";
    const readPwrSnapMedia = vi.fn();

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "thread-external-image",
        replay: {
          entries: [],
          messages: [
            {
              id: "message-1",
              role: "assistant",
              text: "Image.",
              parts: [{ type: "image", url: externalUrl }],
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
      { readPwrSnapMedia },
    );

    expect(response.replay.messages[0]?.parts).toEqual([
      { type: "image", url: externalUrl },
    ]);
    expect(readPwrSnapMedia).not.toHaveBeenCalled();
  });

  it("leaves other loopback image URLs alone", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const imageUrls = [
      "http://127.0.0.1:51730/media?grant=other-service&signature=signature",
      "http://localhost:51729/media?grant=wrong-origin&signature=signature",
    ];
    const readPwrSnapMedia = vi.fn();

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "thread-untrusted-loopback-image",
        replay: {
          entries: [],
          messages: [
            {
              id: "message-1",
              role: "assistant",
              text: "Images.",
              parts: imageUrls.map((url) => ({ type: "image" as const, url })),
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
      { readPwrSnapMedia },
    );

    expect(response.replay.messages[0]?.parts).toEqual(
      imageUrls.map((url) => ({ type: "image", url })),
    );
    expect(readPwrSnapMedia).not.toHaveBeenCalled();
  });

  it.each(["png", "svg"])("snapshots approved worktree Markdown %s links into transcript galleries", async (extension) => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const imageName = `dmg-background.${extension}`;
    const imagePath = path.join(tempDir, "worktree", imageName);
    const linkedImagePath = imagePath;
    const sourceUrl = pathToFileURL(linkedImagePath).toString();
    await mkdir(path.dirname(imagePath), { recursive: true });
    const imageBytes = extension === "svg"
      ? Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>')
      : SAMPLE_PNG;
    await writeFile(imagePath, imageBytes);
    const resolveApprovedLocalImageRoots = vi.fn(async () => [
      path.join(tempDir, "worktree"),
    ]);
    const message = {
      id: "message-image-link",
      role: "assistant" as const,
      text: `The background is [${imageName}](${linkedImagePath}).`,
    };

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "thread-image-link",
        replay: {
          entries: [{ type: "message", ...message }],
          messages: [message],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
      {
        resolveRoot: () => path.join(tempDir, "thread-images"),
      },
      {
        resolveApprovedLocalImageRoots,
      },
    );

    expect(resolveApprovedLocalImageRoots).toHaveBeenCalledTimes(1);
    const expectedImagePart = expect.objectContaining({
      type: "image",
      url: expect.stringMatching(/^pwragent-image:\/\/file\//),
      sourceUrl,
      alt: imageName,
    });
    expect(response.replay.entries[0]).toMatchObject({
      type: "message",
      parts: [
        { type: "text", text: message.text },
        expectedImagePart,
      ],
    });
    expect(response.replay.messages[0]).toMatchObject({
      parts: [
        { type: "text", text: message.text },
        expectedImagePart,
      ],
    });
    const entryPart = response.replay.entries[0]?.type === "message"
      ? response.replay.entries[0].parts?.[1]
      : undefined;
    const materializedPath =
      entryPart?.type === "image" ? filePathFromProtocolUrl(entryPart.url) : "";
    expect(materializedPath).toContain(path.join("thread-images"));
    expect(materializedPath).toMatch(new RegExp(`\\.${extension}$`));
    await expect(readFile(materializedPath)).resolves.toEqual(imageBytes);
  });

  it("snapshots Markdown image links from agent temporary directories", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const temporaryRoot = path.sep === "/" ? "/tmp" : os.tmpdir();
    const agentTempDir = await mkdtemp(
      path.join(temporaryRoot, "pwragent-markdown-image-")
    );
    const imagePath = path.join(agentTempDir, "pwrgit-ui-qa-overview.png");
    const sourceUrl = pathToFileURL(imagePath).toString();
    await writeFile(imagePath, SAMPLE_PNG);

    try {
      const message = {
        id: "message-temporary-image-link",
        role: "assistant" as const,
        text: `Open [Worktrees overview](${imagePath}).`,
      };
      const rawResponse = {
        backend: "codex" as const,
        fetchedAt: 1,
        threadId: "thread-temporary-image-link",
        replay: {
          entries: [{ type: "message" as const, ...message }],
          messages: [message],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      };
      const snapshotRoot = path.join(tempDir, "thread-images");
      const dependencies = {
        resolveRoot: () => snapshotRoot,
      };
      const options = {
        includeTemporaryImageRoots: true,
      };
      const response = await materializeTranscriptImageUrlsForRenderer(
        rawResponse,
        dependencies,
        options,
      );

      const expectedImagePart = expect.objectContaining({
        type: "image",
        url: expect.stringMatching(/^pwragent-image:\/\/file\//),
        sourceUrl,
        alt: "Worktrees overview",
      });
      expect(response.replay.messages[0]).toMatchObject({
        parts: [
          { type: "text", text: message.text },
          expectedImagePart,
        ],
      });
      const firstImagePart = response.replay.messages[0]?.parts?.[1];
      const firstSnapshotUrl = firstImagePart?.type === "image"
        ? firstImagePart.url
        : "";
      const firstSnapshotPath = filePathFromProtocolUrl(firstSnapshotUrl);
      expect(path.basename(firstSnapshotPath)).toMatch(/^markdown-[a-f0-9]{64}\.png$/);
      await expect(readFile(firstSnapshotPath)).resolves.toEqual(SAMPLE_PNG);

      await rm(agentTempDir, { recursive: true, force: true });

      const rehydrated = await materializeTranscriptImageUrlsForRenderer(
        rawResponse,
        dependencies,
        options,
      );

      expect(rehydrated.replay.messages[0]).toMatchObject({
        parts: [
          { type: "text", text: message.text },
          expectedImagePart,
        ],
      });
      const rehydratedImagePart = rehydrated.replay.messages[0]?.parts?.[1];
      expect(rehydratedImagePart).toMatchObject({
        type: "image",
        url: firstSnapshotUrl,
        sourceUrl,
      });
    } finally {
      await rm(agentTempDir, { recursive: true, force: true });
    }
  });

  it("adopts another profile's snapshot once the linked source is gone", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    // The source never exists here: macOS swept it out of /tmp after the
    // other profile snapshotted it.
    const imagePath = path.join(tempDir, "swept", "original-on-flamegraph.svg");
    const sourceUrl = pathToFileURL(imagePath).toString();
    const message = {
      id: "message-swept-image-link",
      role: "assistant" as const,
      text: `[Original](${imagePath})`,
    };
    const rawResponse = {
      backend: "codex" as const,
      fetchedAt: 1,
      threadId: "thread-swept-image-link",
      replay: {
        entries: [{ type: "message" as const, ...message }],
        messages: [message],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const cacheName = `markdown-${createHash("sha256")
      .update(`${message.id}\0${sourceUrl}`)
      .digest("hex")}.svg`;
    const otherProfileRoot = path.join(tempDir, "other-profile-thread-images");
    const unrelatedProfileRoot = path.join(tempDir, "unrelated-profile-thread-images");
    await mkdir(otherProfileRoot, { recursive: true });
    await mkdir(unrelatedProfileRoot, { recursive: true });
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    await writeFile(path.join(otherProfileRoot, cacheName), svg);
    await writeFile(path.join(unrelatedProfileRoot, `markdown-${"0".repeat(64)}.svg`), svg);
    const activeRoot = path.join(tempDir, "active-profile-thread-images");

    const response = await materializeTranscriptImageUrlsForRenderer(
      rawResponse,
      {
        resolveRoot: () => activeRoot,
        resolveSiblingRoots: async () => [unrelatedProfileRoot, otherProfileRoot],
      },
      { includeTemporaryImageRoots: true },
    );

    const imagePart = response.replay.messages[0]?.parts?.[1];
    expect(imagePart).toMatchObject({ type: "image", sourceUrl, alt: "Original" });
    const adoptedPath = filePathFromProtocolUrl(imagePart?.type === "image" ? imagePart.url : "");
    // Copied, not referenced: it survives the other profile's removal.
    expect(adoptedPath).toBe(path.join(activeRoot, cacheName));
    await expect(readFile(adoptedPath)).resolves.toEqual(svg);
  });

  it("refuses a symlinked sibling snapshot and scans profiles once per read", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const secretPath = path.join(tempDir, "outside-any-root.svg");
    await writeFile(secretPath, '<svg xmlns="http://www.w3.org/2000/svg"><text>secret</text></svg>');
    const message = {
      id: "message-symlinked-snapshot",
      role: "assistant" as const,
      text: [
        `[One](${path.join(tempDir, "swept", "one.svg")})`,
        `[Two](${path.join(tempDir, "swept", "two.svg")})`,
      ].join(" "),
    };
    const otherProfileRoot = path.join(tempDir, "symlinking-profile-thread-images");
    await mkdir(otherProfileRoot, { recursive: true });
    const cacheName = `markdown-${createHash("sha256")
      .update(`${message.id}\0${pathToFileURL(path.join(tempDir, "swept", "one.svg")).toString()}`)
      .digest("hex")}.svg`;
    await symlink(secretPath, path.join(otherProfileRoot, cacheName));
    const resolveSiblingRoots = vi.fn(async () => [otherProfileRoot]);

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex" as const,
        fetchedAt: 1,
        threadId: "thread-symlinked-snapshot",
        replay: {
          entries: [{ type: "message" as const, ...message }],
          messages: [message],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      {
        resolveRoot: () => path.join(tempDir, "active-profile-thread-images"),
        resolveSiblingRoots,
      },
      { includeTemporaryImageRoots: true },
    );

    expect((response.replay.messages[0]?.parts ?? []).some((part) => part.type === "image")).toBe(false);
    expect(resolveSiblingRoots).toHaveBeenCalledTimes(1);
  });

  it("does not adopt a snapshot taken for a different message", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const imagePath = path.join(tempDir, "swept", "combined-on-flamegraph.svg");
    const message = {
      id: "message-without-snapshot",
      role: "assistant" as const,
      text: `[On](${imagePath})`,
    };
    const otherProfileRoot = path.join(tempDir, "other-profile-thread-images");
    await mkdir(otherProfileRoot, { recursive: true });
    const otherMessageCache = `markdown-${createHash("sha256")
      .update(`another-message\0${pathToFileURL(imagePath).toString()}`)
      .digest("hex")}.svg`;
    await writeFile(
      path.join(otherProfileRoot, otherMessageCache),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    );

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex" as const,
        fetchedAt: 1,
        threadId: "thread-without-snapshot",
        replay: {
          entries: [{ type: "message" as const, ...message }],
          messages: [message],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      {
        resolveRoot: () => path.join(tempDir, "active-profile-thread-images"),
        resolveSiblingRoots: async () => [otherProfileRoot],
      },
      { includeTemporaryImageRoots: true },
    );

    expect((response.replay.messages[0]?.parts ?? []).some((part) => part.type === "image")).toBe(false);
  });

  it("returns durable data images for messaging after temporary source cleanup", async () => {
    const { materializeTranscriptMessageImagesForMessaging } = await import(
      "../shell/transcript-image-protocol"
    );
    const agentTempDir = await mkdtemp(
      path.join(os.tmpdir(), "pwragent-messaging-image-")
    );
    const imagePath = path.join(agentTempDir, "final-overview.png");
    const imageBytes = SAMPLE_PNG;
    await writeFile(imagePath, imageBytes);

    try {
      const message = {
        id: "assistant-final-image",
        role: "assistant" as const,
        text: `See [Final overview](${imagePath}).`,
      };
      const response = {
        backend: "codex" as const,
        fetchedAt: 1,
        threadId: "thread-messaging-image",
        replay: {
          entries: [],
          messages: [message],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      };
      const dependencies = {
        resolveRoot: () => path.join(tempDir, "thread-images"),
      };
      const options = {
        includeTemporaryImageRoots: true,
      };

      const first = await materializeTranscriptMessageImagesForMessaging(
        response,
        message,
        dependencies,
        options,
      );
      expect(first).toEqual([
        {
          type: "image",
          url: `data:image/png;base64,${imageBytes.toString("base64")}`,
          sourceUrl: pathToFileURL(imagePath).toString(),
          alt: "Final overview",
          width: 1,
          height: 1,
        },
      ]);

      await rm(agentTempDir, { recursive: true, force: true });

      await expect(
        materializeTranscriptMessageImagesForMessaging(
          response,
          message,
          dependencies,
          options,
        ),
      ).resolves.toEqual(first);
    } finally {
      await rm(agentTempDir, { recursive: true, force: true });
    }
  });

  it("keeps data image URLs when materialization writes fail", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const dataUrl = "data:image/png;base64,AQID";

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "thread-images",
        replay: {
          entries: [],
          messages: [
            {
              id: "message-1",
              role: "user",
              text: "what's in this?",
              parts: [{ type: "image", url: dataUrl }],
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
      {
        resolveRoot: () => path.join(tempDir, "thread-images"),
        writeFile: async () => {
          throw new Error("disk full");
        },
      }
    );

    expect(response.replay.messages[0]?.parts).toEqual([
      { type: "image", url: dataUrl },
    ]);
  });

  it("leaves unsupported and malformed data image URLs unchanged", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const unsupportedDataUrl = "data:image/heic;base64,AQID";
    const malformedDataUrl = "data:image/png;base64,!!!!";

    const response = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "thread-images",
        replay: {
          entries: [],
          messages: [
            {
              id: "message-1",
              role: "user",
              text: "images",
              parts: [
                { type: "image", url: unsupportedDataUrl },
                { type: "image", url: malformedDataUrl },
              ],
            },
          ],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
      {
        resolveRoot: () => path.join(tempDir, "unused"),
      }
    );

    expect(response.replay.messages[0]?.parts).toEqual([
      { type: "image", url: unsupportedDataUrl },
      { type: "image", url: malformedDataUrl },
    ]);
  });

  it("resolves raster images from the default Codex home", async () => {
    const { resolveTranscriptImageProtocolRequest } = await import(
      "../shell/transcript-image-protocol"
    );
    const homeDir = path.join(tempDir, "home");
    const imagePath = path.join(homeDir, ".codex", "sessions", "image.webp");
    await mkdir(path.dirname(imagePath), { recursive: true });
    await writeFile(imagePath, SAMPLE_WEBP);

    const result = await resolveTranscriptImageProtocolRequest(toProtocolUrl(imagePath), {
      env: {} as NodeJS.ProcessEnv,
      homeDir,
    });

    expect(result).toEqual({
      ok: true,
      path: await realpath(imagePath),
      mimeType: "image/webp",
    });
  });

  it("rejects non-image files under allowed roots", async () => {
    const { resolveTranscriptImageProtocolRequest } = await import(
      "../shell/transcript-image-protocol"
    );
    const pwragentHome = path.join(tempDir, "pwragent-home");
    const textPath = path.join(pwragentHome, "profiles", "dev", "state.db");
    await mkdir(path.dirname(textPath), { recursive: true });
    await writeFile(textPath, "not an image");

    await expect(
      resolveTranscriptImageProtocolRequest(toProtocolUrl(textPath), {
        env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
        homeDir: path.join(tempDir, "home"),
      })
    ).resolves.toMatchObject({
      ok: false,
      status: 415,
    });
  });

  it("rejects image files outside PwrAgent and Codex roots", async () => {
    const { resolveTranscriptImageProtocolRequest } = await import(
      "../shell/transcript-image-protocol"
    );
    const imagePath = path.join(tempDir, "outside", "image.png");
    await mkdir(path.dirname(imagePath), { recursive: true });
    await writeFile(imagePath, SAMPLE_PNG);

    await expect(
      resolveTranscriptImageProtocolRequest(toProtocolUrl(imagePath), {
        env: {} as NodeJS.ProcessEnv,
        homeDir: path.join(tempDir, "home"),
      })
    ).resolves.toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("extracts CommonMark image links with parens, nested brackets, references, suffixes, and non-canonical paths", async () => {
    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const worktree = path.join(tempDir, "worktree");
    const nested = path.join(worktree, "nested");
    await mkdir(nested, { recursive: true });
    const bytes = SAMPLE_PNG;
    const files = {
      parens: path.join(worktree, "shot(1).png"),
      nestedBracket: path.join(worktree, "panel.png"),
      refFull: path.join(worktree, "ref-full.png"),
      refShortcut: path.join(worktree, "ref-shortcut.png"),
      percentSpace: path.join(worktree, "100% done.png"),
      hashSpace: path.join(worktree, "shot #1.png"),
      lineSuffix: path.join(worktree, "line-suffix.png"),
      ignoredCode: path.join(worktree, "ignored.png"),
    };
    await Promise.all(Object.values(files).map((file) => writeFile(file, bytes)));

    const text = [
      `- Parens: [shot(1).png](${pathToFileURL(files.parens).toString()}#view=fit)`,
      `- Nested: [Run [1] panel](${path.join(nested, "..", "panel.png")})`,
      `- Full ref: [full][r1] and shortcut [ref-shortcut.png]`,
      `- Raw angle: [pct](<${files.percentSpace}>) and [hash](<${files.hashSpace}>)`,
      `- Suffix and double slash: [line](${worktree}//line-suffix.png:1)`,
      `- Code ignored: \`[ignored](${pathToFileURL(files.ignoredCode).toString()})\``,
      "",
      `[r1]: ${pathToFileURL(files.refFull).toString().replace(/^file:\/\//, "file://localhost")}?v=2`,
      `[ref-shortcut.png]: ${pathToFileURL(files.refShortcut).toString()}`,
    ].join("\n");

    const result = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "acp:antigravity",
        threadId: "md-links",
        fetchedAt: 1,
        replay: {
          entries: [{ type: "message", id: "m1", role: "assistant", text }],
          messages: [{ id: "m1", role: "assistant", text }],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      { resolveRoot: () => path.join(tempDir, "cache"), retainLocalImage: async () => undefined },
      { approvedLocalImageRoots: [worktree] },
    );

    const imageParts = (result.replay.messages[0]?.parts ?? []).filter((part) => part.type === "image");
    const sourceUrls = imageParts.map((part) => part.sourceUrl);
    expect(sourceUrls).toEqual([
      pathToFileURL(files.parens).toString(),
      pathToFileURL(files.nestedBracket).toString(),
      pathToFileURL(files.refFull).toString(),
      pathToFileURL(files.refShortcut).toString(),
      pathToFileURL(files.percentSpace).toString(),
      pathToFileURL(files.hashSpace).toString(),
      pathToFileURL(files.lineSuffix).toString(),
    ]);
    expect(sourceUrls).not.toContain(pathToFileURL(files.ignoredCode).toString());
  });

  it("scopes Antigravity brain image roots strictly to the thread and its agent session", async () => {
    const { antigravityThreadBrainRoots, materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const homeDir = path.join(tempDir, "home");
    const ownDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "thread-own");
    const reboundDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "agent-rebound");
    const otherDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", "thread-other");
    await Promise.all([ownDir, reboundDir, otherDir].map((dir) => mkdir(dir, { recursive: true })));

    const ownShot = path.join(ownDir, "running.png");
    const reboundShot = path.join(reboundDir, "panel.png");
    const otherShot = path.join(otherDir, "secret.png");
    await Promise.all([ownShot, reboundShot, otherShot].map((file) => writeFile(file, SAMPLE_PNG)));

    expect(antigravityThreadBrainRoots({ backend: "codex", threadId: "thread-own", homeDir })).toEqual([]);
    expect(antigravityThreadBrainRoots({ backend: "acp:antigravity", threadId: "../escape", homeDir })).toEqual([]);

    const roots = antigravityThreadBrainRoots({
      backend: "acp:antigravity",
      threadId: "thread-own",
      agentSessionId: "agent-rebound",
      homeDir,
    });
    const text = [
      `[own](${pathToFileURL(ownShot).toString()})`,
      `[rebound](${pathToFileURL(reboundShot).toString()})`,
      `[other](${pathToFileURL(otherShot).toString()})`,
    ].join(" ");
    const result = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "acp:antigravity",
        threadId: "thread-own",
        fetchedAt: 1,
        replay: {
          entries: [{ type: "message", id: "m1", role: "assistant", text }],
          messages: [{ id: "m1", role: "assistant", text }],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      { resolveRoot: () => path.join(tempDir, "cache"), retainLocalImage: async () => undefined },
      { approvedLocalImageRoots: roots },
    );

    const sourceUrls = (result.replay.messages[0]?.parts ?? [])
      .filter((part) => part.type === "image")
      .map((part) => part.sourceUrl);
    expect(sourceUrls).toEqual([
      pathToFileURL(ownShot).toString(),
      pathToFileURL(reboundShot).toString(),
    ]);
  });

  it("materializes live ACP assistant content images and commandExecution tool images", async () => {
    const { materializeTranscriptImageEventForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const bytes = Buffer.from([5, 6, 7]);
    const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
    const pwrSnapUri = "pwrsnap://capture/acp_cap_1/composite";
    const readPwrSnapMedia = vi.fn(async () => ({
      ok: true as const,
      mimeType: "image/png",
      dataBase64: bytes.toString("base64"),
    }));
    const deps = {
      resolveRoot: () => path.join(tempDir, "cache"),
      retainLocalImage: async () => undefined,
      readPwrSnapMedia,
    };

    const assistantEvent: AgentEvent = {
      backend: "acp:antigravity",
      notification: {
        method: "item/completed",
        params: {
          threadId: "acp-live",
          turnId: "turn-1",
          item: {
            id: "assistant:turn-1:0",
            type: "agentMessage",
            text: "",
            content: [{ type: "image", url: dataUrl, alt: "Generated" }],
          },
        },
      },
    };
    const materializedAssistant = await materializeTranscriptImageEventForRenderer(assistantEvent, deps);
    expect(materializedAssistant.rendererImageParts).toHaveLength(1);
    expect(materializedAssistant.rendererImageParts?.[0]?.url).toMatch(/^pwragent-image:\/\/file\//);

    const toolEvent: AgentEvent = {
      backend: "acp:antigravity",
      notification: {
        method: "item/completed",
        params: {
          threadId: "acp-live",
          turnId: "turn-1",
          item: {
            id: "tool-1",
            type: "commandExecution",
            status: "completed",
            images: [{ type: "image", url: pwrSnapUri, alt: "Window capture" }],
          },
        },
      },
    };
    const materializedTool = await materializeTranscriptImageEventForRenderer(toolEvent, deps);
    expect(readPwrSnapMedia).toHaveBeenCalledTimes(1);
    expect(materializedTool.rendererImageParts).toHaveLength(1);
    expect(materializedTool.rendererImageParts?.[0]?.url).toMatch(/^pwragent-image:\/\/file\//);
  });

  it("extracts standalone CommonMark file:// autolinks and preserves Windows balanced-parenthesis destinations", async () => {
    const { extractInlineMarkdownDestination } = await import("@pwragent/shared/path-display");
    expect(extractInlineMarkdownDestination(String.raw`[shot](C:\work\shot(1).png)`)).toBe(
      String.raw`C:\work\shot(1).png`,
    );
    expect(extractInlineMarkdownDestination(String.raw`[Run [1]](C:\work\shot(1).png "title")`)).toBe(
      String.raw`C:\work\shot(1).png`,
    );
    expect(extractInlineMarkdownDestination(String.raw`[a ` + "`" + String.raw` b ` + "``" + String.raw` ](not) ` + "`" + String.raw` c](C:\work\shot.png)`)).toBe(
      String.raw`C:\work\shot.png`,
    );

    const { materializeTranscriptImageUrlsForRenderer } = await import(
      "../shell/transcript-image-protocol"
    );
    const worktree = path.join(tempDir, "autolink-worktree");
    await mkdir(worktree, { recursive: true });
    const autolinkShot = path.join(worktree, "solo-autolink.png");
    await writeFile(autolinkShot, SAMPLE_PNG);
    const text = `See <${pathToFileURL(autolinkShot).toString()}>`;

    const result = await materializeTranscriptImageUrlsForRenderer(
      {
        backend: "acp:antigravity",
        threadId: "autolink-only",
        fetchedAt: 1,
        replay: {
          entries: [{ type: "message", id: "m1", role: "assistant", text }],
          messages: [{ id: "m1", role: "assistant", text }],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      { resolveRoot: () => path.join(tempDir, "cache"), retainLocalImage: async () => undefined },
      { approvedLocalImageRoots: [worktree] },
    );

    const sourceUrls = (result.replay.messages[0]?.parts ?? [])
      .filter((part) => part.type === "image")
      .map((part) => part.sourceUrl);
    expect(sourceUrls).toEqual([pathToFileURL(autolinkShot).toString()]);
  });

  it("sanitizes federated rendererImageParts strictly across peer scoping, URL kinds, and optional metadata", async () => {
    const {
      sanitizeFederatedRendererImageParts,
      toFederatedTranscriptImageProtocolUrl,
      toTranscriptImageProtocolUrl,
    } = await import("../transcript-images");

    expect(sanitizeFederatedRendererImageParts("not-an-array", "owner_a")).toBeUndefined();
    expect(sanitizeFederatedRendererImageParts(null, "owner_a")).toBeUndefined();

    const localFile = toTranscriptImageProtocolUrl("file:///tmp/shot.png");
    const samePeer = toFederatedTranscriptImageProtocolUrl("owner_a", localFile);
    const otherPeer = toFederatedTranscriptImageProtocolUrl("owner_b", localFile);

    const result = sanitizeFederatedRendererImageParts(
      [
        null,
        "bad",
        [],
        { type: "text", url: samePeer },
        { type: "image", url: 123 },
        { type: "image", url: "   " },
        { type: "image", url: otherPeer, alt: "spoofed peer" },
        { type: "image", url: "file:///etc/passwd" },
        { type: "image", url: "pwragent-image://bogus/path" },
        {
          type: "image",
          url: localFile,
          alt: 123,
          sourceUrl: "",
          unavailableReason: false,
          width: 0,
          height: -10,
        },
        {
          type: "image",
          url: samePeer,
          alt: "valid",
          sourceUrl: "file:///tmp/shot.png",
          unavailableReason: "missing",
          width: Number.NaN,
          height: Number.POSITIVE_INFINITY,
        },
        {
          type: "image",
          url: samePeer,
          width: 320,
          height: 240,
        },
      ],
      "owner_a",
    );

    expect(result).toEqual([
      { type: "image", url: samePeer },
      {
        type: "image",
        url: samePeer,
        alt: "valid",
        sourceUrl: "file:///tmp/shot.png",
        unavailableReason: "missing",
      },
      { type: "image", url: samePeer, width: 320, height: 240 },
    ]);
  });

  it("classifies live transcript image events and handles image-only agentMessage and codex imageGeneration", async () => {
    const {
      materializeTranscriptImageEventForRenderer,
      shouldMaterializeLiveTranscriptImageEvent,
    } = await import("../transcript-images");

    expect(shouldMaterializeLiveTranscriptImageEvent({
      backend: "codex",
      notification: { method: "item/agentMessage/delta", params: { threadId: "t", turnId: "u", itemId: "i", delta: "hi" } },
    })).toBe(false);
    expect(shouldMaterializeLiveTranscriptImageEvent({
      backend: "codex",
      notification: { method: "item/completed", params: { threadId: "t", item: null } },
    } as unknown as AgentEvent)).toBe(false);
    expect(shouldMaterializeLiveTranscriptImageEvent({
      backend: "codex",
      notification: { method: "item/completed", params: { threadId: "t", item: [] } },
    } as unknown as AgentEvent)).toBe(false);

    for (const type of ["agentMessage", "imageView", "imageGeneration", "mcpToolCall", "dynamicToolCall"]) {
      expect(shouldMaterializeLiveTranscriptImageEvent({
        backend: "codex",
        notification: { method: "item/completed", params: { threadId: "t", item: { id: "i", type } } },
      } as unknown as AgentEvent)).toBe(true);
    }
    expect(shouldMaterializeLiveTranscriptImageEvent({
      backend: "codex",
      notification: { method: "item/completed", params: { threadId: "t", item: { id: "i", type: "commandExecution" } } },
    } as unknown as AgentEvent)).toBe(false);
    expect(shouldMaterializeLiveTranscriptImageEvent({
      backend: "codex",
      notification: { method: "item/completed", params: { threadId: "t", item: { id: "i", type: "commandExecution", images: [] } } },
    } as unknown as AgentEvent)).toBe(false);
    expect(shouldMaterializeLiveTranscriptImageEvent({
      backend: "codex",
      notification: { method: "item/completed", params: { threadId: "t", item: { id: "i", type: "commandExecution", images: [{ type: "image", url: "https://example.com/a.png" }] } } },
    } as unknown as AgentEvent)).toBe(true);

    // Malformed agentMessage with neither string text nor array content returns unchanged.
    const malformedEvent = {
      backend: "codex",
      notification: { method: "item/completed", params: { threadId: "t", item: { id: "bad", type: "agentMessage", text: 42 } } },
    } as unknown as AgentEvent;
    expect(await materializeTranscriptImageEventForRenderer(malformedEvent)).toBe(malformedEvent);

    // Content-only agentMessage (no text property): preserves image parts without synthesizing text.
    const worktree = path.join(tempDir, "worktree-content-only");
    await mkdir(worktree, { recursive: true });
    const shot = path.join(worktree, "only.png");
    await writeFile(shot, SAMPLE_PNG);
    const deps = { resolveRoot: () => path.join(tempDir, "cache"), retainLocalImage: async () => undefined };
    const opts = { approvedLocalImageRoots: [worktree] };
    const contentOnlyEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "t-content",
          turnId: "u1",
          item: {
            id: "msg-img-only",
            type: "agentMessage",
            content: [{ type: "image", url: pathToFileURL(shot).toString() }],
          },
        },
      },
    } as unknown as AgentEvent;
    const materializedContentOnly = await materializeTranscriptImageEventForRenderer(contentOnlyEvent, deps, opts);
    expect(materializedContentOnly.rendererImageParts).toHaveLength(1);
    expect(materializedContentOnly.rendererImageParts?.[0]?.url).toMatch(/^pwragent-image:\/\/file\//);

    // Live Codex imageGeneration materializes savedPath; non-codex imageGeneration is ignored.
    const genPath = path.join(worktree, "generated.png");
    await writeFile(genPath, SAMPLE_PNG);
    const codexGenEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "t-gen",
          turnId: "u2",
          item: { id: "gen-1", type: "imageGeneration", status: "completed", savedPath: genPath },
        },
      },
    } as unknown as AgentEvent;
    const materializedGen = await materializeTranscriptImageEventForRenderer(codexGenEvent, deps, opts);
    expect(materializedGen.rendererImageParts).toHaveLength(1);
    expect(materializedGen.rendererImageParts?.[0]?.url).toMatch(/^pwragent-image:\/\/file\//);

    const claudeGenEvent = { ...codexGenEvent, backend: "claude" as const };
    expect(await materializeTranscriptImageEventForRenderer(claudeGenEvent, deps, opts)).toBe(claudeGenEvent);
  });
});

function toProtocolUrl(filePath: string): string {
  return `pwragent-image://file/${encodeURIComponent(pathToFileURL(filePath).toString())}`;
}

function filePathFromProtocolUrl(protocolUrl: string): string {
  const parsed = new URL(protocolUrl);
  const encodedSource = parsed.pathname.replace(/^\//, "");
  return fileURLToPath(decodeURIComponent(encodedSource));
}

/** An assistant reply holding one MCP image, as the Codex client projects it. */
function pwrSnapReply(threadId: string, url: string) {
  return {
    backend: "codex" as const,
    fetchedAt: 1,
    threadId,
    replay: {
      entries: [
        {
          type: "message" as const,
          id: "entry-1",
          role: "assistant" as const,
          text: "Shown.",
          parts: [
            { type: "text" as const, text: "Shown." },
            { type: "image" as const, url },
          ],
        },
      ],
      messages: [
        {
          id: "message-1",
          role: "assistant" as const,
          text: "Shown.",
          parts: [{ type: "image" as const, url }],
        },
      ],
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
    },
  };
}
