import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TRANSCRIPT_IMAGE_BYTES } from "@pwragent/shared/transcript-image-sources";
import {
  decodeFederatedTranscriptImageResponse,
  readTranscriptImageForRenderer,
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
  transcriptImageResponse,
  type FederatedTranscriptImageResponse,
} from "../transcript-images";

const protocolHandleMock = vi.fn();
const protocolRegisterSchemesAsPrivilegedMock = vi.fn();
const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  clipboard: { readText: vi.fn(), write: vi.fn(), writeText: vi.fn() },
  ClipboardItem: class { constructor(public data: Record<string, unknown>) {} },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
  protocol: {
    handle: protocolHandleMock,
    registerSchemesAsPrivileged: protocolRegisterSchemesAsPrivilegedMock,
  },
  webContents: { getFocusedWebContents: vi.fn() },
}));

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
const VALID_WEBP = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00", "latin1");

let tempDir = "";
let pwragentHome = "";
let homeDir = "";
let localPngPath = "";
let localSvgPath = "";
let emptyPngPath = "";

describe("transcript image read security & federation parity properties", () => {
  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-img-read-mbt-"));
    pwragentHome = path.join(tempDir, "pwragent-home");
    homeDir = path.join(tempDir, "home");
    const imageDir = path.join(pwragentHome, "profiles", "dev", "state", "thread-images", "codex", "thread-1");
    await mkdir(imageDir, { recursive: true });
    localPngPath = path.join(imageDir, "ok.png");
    localSvgPath = path.join(imageDir, "ok.svg");
    emptyPngPath = path.join(imageDir, "empty.png");
    await writeFile(localPngPath, VALID_PNG);
    await writeFile(localSvgPath, VALID_SVG);
    await writeFile(emptyPngPath, Buffer.alloc(0));
  });

  afterAll(async () => {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    protocolHandleMock.mockReset();
    protocolRegisterSchemesAsPrivilegedMock.mockReset();
    ipcHandlers.clear();
  });

  it("enforces identical federation URL round-trips and fail-closed checks across IPC and protocol handlers", async () => {
    const { installTranscriptImageProtocol } = await import("../shell/transcript-image-protocol");
    const validCases = [
      { ext: "png", mimeType: "image/png", bytes: VALID_PNG },
      { ext: "svg", mimeType: "image/svg+xml", bytes: VALID_SVG },
      { ext: "webp", mimeType: "image/webp", bytes: VALID_WEBP },
    ] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.record({
          instanceId: fc.constantFrom("owner_one", "peer-alpha", "pwr_1234-abcd"),
          asset: fc.constantFrom(...validCases),
          uppercaseMime: fc.boolean(),
        }),
        async ({ instanceId, asset, uppercaseMime }) => {
          const ownerUrl = toTranscriptImageProtocolUrl(
            `file:///Users/owner/.pwragent/profiles/default/state/thread-images/claude/t-1/shot.${asset.ext}`,
          );
          const federatedUrl = toFederatedTranscriptImageProtocolUrl(instanceId, ownerUrl);
          const remoteMime = uppercaseMime ? asset.mimeType.toUpperCase() : asset.mimeType;
          const resolveFederatedImage = vi.fn(async () => ({
            dataBase64: asset.bytes.toString("base64"),
            mimeType: remoteMime,
          }));

          const rendererResult = await readTranscriptImageForRenderer(federatedUrl, {
            resolveFederatedImage,
          });
          expect(resolveFederatedImage).toHaveBeenCalledWith({ instanceId, url: ownerUrl });
          expect(rendererResult.mimeType).toBe(asset.mimeType);
          expect(Buffer.from(rendererResult.dataBase64, "base64")).toEqual(asset.bytes);

          protocolHandleMock.mockReset();
          installTranscriptImageProtocol({ resolveFederatedImage });
          const handler = protocolHandleMock.mock.calls[0]?.[1] as (request: { url: string }) => Promise<Response>;
          const protocolResp = await handler({ url: federatedUrl });
          expect(protocolResp.status).toBe(200);
          expect(protocolResp.headers.get("content-type")).toBe(asset.mimeType);
          if (asset.mimeType === "image/svg+xml") {
            expect(protocolResp.headers.get("content-security-policy")).toBe(
              "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            );
          }
          expect(Buffer.from(await protocolResp.arrayBuffer())).toEqual(asset.bytes);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 12) },
    );
  });

  it("rejects adversarial federation MIME types, parameters, and malformed peer responses without bypassing SVG CSP", () => {
    const adversarialMimes = [
      "image/svg+xml; charset=utf-8",
      "image/svg+xml ",
      " image/svg+xml",
      "image/svg+xml\r\nX-Injected: 1",
      "image/png; boundary=foo",
      "image/",
      "image/x-malicious-custom",
      "text/html",
      "application/javascript",
      "",
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...adversarialMimes),
        (mimeType) => {
          const decoded = decodeFederatedTranscriptImageResponse({
            dataBase64: VALID_SVG.toString("base64"),
            mimeType,
          });
          expect(decoded).toBeUndefined();
          // Double check the oracle: anything that passes decodeFederatedTranscriptImageResponse
          // for SVG must always receive the restrictive sandbox CSP header.
          if (decoded && decoded.mimeType.includes("svg")) {
            const response = transcriptImageResponse(decoded.bytes, decoded.mimeType);
            expect(response.headers.get("content-security-policy")).toBe(
              "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            );
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 12) },
    );

    for (const malformed of [
      null,
      undefined,
      {},
      { mimeType: "image/png", dataBase64: "" },
      { mimeType: 123, dataBase64: VALID_PNG.toString("base64") },
      { mimeType: "image/png", dataBase64: null },
      { mimeType: "image/png", dataBase64: "A".repeat(Math.ceil(MAX_TRANSCRIPT_IMAGE_BYTES / 3) * 4 + 128) },
    ]) {
      expect(
        decodeFederatedTranscriptImageResponse(malformed as unknown as FederatedTranscriptImageResponse),
      ).toBeUndefined();
    }
  });

  // Shrunk counterexamples pinned from model-based bug hunt.
  it("pinned: rejects parameter-injected SVG MIME types that would bypass the SVG sandbox CSP", () => {
    for (const mimeType of [
      "image/svg+xml; charset=utf-8",
      "image/svg+xml ",
      "image/svg+xml\r\nX-Injected: 1",
    ]) {
      expect(
        decodeFederatedTranscriptImageResponse({
          dataBase64: VALID_SVG.toString("base64"),
          mimeType,
        }),
      ).toBeUndefined();
    }
  });

  it("pinned: reads federated PNG and SVG transcript images through readTranscriptImageForRenderer", async () => {
    for (const [ext, mimeType, bytes] of [
      ["png", "image/png", VALID_PNG],
      ["svg", "image/svg+xml", VALID_SVG],
    ] as const) {
      const ownerUrl = toTranscriptImageProtocolUrl(`file:///tmp/pinned.${ext}`);
      const federatedUrl = toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl);
      const resolveFederatedImage = vi.fn(async () => ({
        dataBase64: bytes.toString("base64"),
        mimeType: mimeType.toUpperCase(),
      }));
      const result = await readTranscriptImageForRenderer(federatedUrl, { resolveFederatedImage });
      expect(resolveFederatedImage).toHaveBeenCalledWith({ instanceId: "owner_one", url: ownerUrl });
      expect(result).toEqual({ dataBase64: bytes.toString("base64"), mimeType });
    }
  });

  it("rejects malformed, unauthorized, or double-wrapped URLs without invoking resolveFederatedImage", async () => {
    const resolveFederatedImage = vi.fn(async () => ({
      dataBase64: VALID_PNG.toString("base64"),
      mimeType: "image/png",
    }));
    const innerLocal = toTranscriptImageProtocolUrl("file:///tmp/a.png");
    const validFederated = toFederatedTranscriptImageProtocolUrl("owner_one", innerLocal);
    const badUrls = [
      "file:///etc/passwd",
      "https://example.com/image.png",
      "data:image/png;base64,AAAA",
      "pwragent-image://other/something",
      "pwragent-image://federation/owner_only",
      "pwragent-image://federation/owner_one/a/extra",
      toFederatedTranscriptImageProtocolUrl("owner_one", "file:///etc/passwd"),
      toFederatedTranscriptImageProtocolUrl("owner_one", "http://127.0.0.1:8080/secret"),
      toFederatedTranscriptImageProtocolUrl("owner_one", validFederated),
    ];

    for (const url of badUrls) {
      await expect(readTranscriptImageForRenderer(url, { resolveFederatedImage })).rejects.toThrow();
    }
    expect(resolveFederatedImage).not.toHaveBeenCalled();

    // Missing federated resolver fails closed too.
    await expect(readTranscriptImageForRenderer(validFederated)).rejects.toThrow();
  });

  it("rejects empty local transcript files consistently in both protocol handler and renderer IPC", async () => {
    const { installTranscriptImageProtocol } = await import("../shell/transcript-image-protocol");
    const emptyUrl = toTranscriptImageProtocolUrl(pathToFileURL(emptyPngPath).toString());
    const options = {
      env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
      homeDir,
    };

    await expect(readTranscriptImageForRenderer(emptyUrl, options)).rejects.toThrow();

    installTranscriptImageProtocol(options);
    const handler = protocolHandleMock.mock.calls[0]?.[1] as (request: { url: string }) => Promise<Response>;
    const response = await handler({ url: emptyUrl });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("routes TRANSCRIPT_IMAGE_READ_CHANNEL IPC federated reads through the wired resolver", async () => {
    const { TRANSCRIPT_IMAGE_READ_CHANNEL } = await import("../../shared/ipc");
    const { registerClipboardIpcHandlers } = await import("../shell/ipc/clipboard");
    const ownerUrl = toTranscriptImageProtocolUrl("file:///tmp/remote-shot.png");
    const federatedUrl = toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl);
    const resolveFederatedImage = vi.fn(async () => ({
      dataBase64: VALID_PNG.toString("base64"),
      mimeType: "image/png",
    }));

    registerClipboardIpcHandlers({ resolveFederatedImage });
    const handler = ipcHandlers.get(TRANSCRIPT_IMAGE_READ_CHANNEL);
    expect(handler).toBeDefined();
    const result = await handler!({}, federatedUrl);
    expect(resolveFederatedImage).toHaveBeenCalledWith({ instanceId: "owner_one", url: ownerUrl });
    expect(result).toEqual({
      dataBase64: VALID_PNG.toString("base64"),
      mimeType: "image/png",
    });
  });

  it("reads local PNG and SVG bytes through readTranscriptImageForRenderer with approved roots", async () => {
    const options = {
      env: { PWRAGENT_HOME: pwragentHome } as NodeJS.ProcessEnv,
      homeDir,
    };
    const pngResult = await readTranscriptImageForRenderer(
      toTranscriptImageProtocolUrl(pathToFileURL(localPngPath).toString()),
      options,
    );
    expect(pngResult).toEqual({ dataBase64: VALID_PNG.toString("base64"), mimeType: "image/png" });
    const svgResult = await readTranscriptImageForRenderer(
      toTranscriptImageProtocolUrl(pathToFileURL(localSvgPath).toString()),
      options,
    );
    expect(svgResult).toEqual({ dataBase64: VALID_SVG.toString("base64"), mimeType: "image/svg+xml" });
  });

  it("coalesces concurrent federated image reads and caches bytes across protocol load, alpha probe, and copy", async () => {
    const {
      createCachedFederatedImageResolver,
      installTranscriptImageProtocol,
    } = await import("../shell/transcript-image-protocol");
    const ownerUrl = toTranscriptImageProtocolUrl("file:///tmp/cached-shot.png");
    const federatedUrl = toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl);

    let resolveRpc!: (value: FederatedTranscriptImageResponse) => void;
    const rawResolve = vi.fn(
      () => new Promise<FederatedTranscriptImageResponse>((resolve) => {
        resolveRpc = resolve;
      }),
    );
    const cachedResolve = createCachedFederatedImageResolver(rawResolve, {
      maxEntries: 2,
      maxBytes: VALID_PNG.byteLength * 2,
    });

    installTranscriptImageProtocol({ resolveFederatedImage: cachedResolve });
    const protocolHandler = protocolHandleMock.mock.calls[0]?.[1] as (
      request: { url: string },
    ) => Promise<Response>;

    // Concurrent protocol + IPC read coalesce onto a single RPC.
    const protocolPromise = protocolHandler({ url: federatedUrl });
    const ipcConcurrentPromise = readTranscriptImageForRenderer(federatedUrl, {
      resolveFederatedImage: cachedResolve,
    });
    expect(rawResolve).toHaveBeenCalledTimes(1);

    resolveRpc({ dataBase64: VALID_PNG.toString("base64"), mimeType: "image/png" });
    const [protocolResponse, concurrentResult] = await Promise.all([
      protocolPromise,
      ipcConcurrentPromise,
    ]);
    expect(protocolResponse.status).toBe(200);
    expect(Buffer.from(await protocolResponse.arrayBuffer())).toEqual(VALID_PNG);
    expect(concurrentResult).toEqual({ dataBase64: VALID_PNG.toString("base64"), mimeType: "image/png" });

    // Immediate post-load alpha probe + Copy Image hit the LRU without another RPC.
    const alphaProbeResult = await readTranscriptImageForRenderer(federatedUrl, {
      resolveFederatedImage: cachedResolve,
    });
    const copyImageResult = await readTranscriptImageForRenderer(federatedUrl, {
      resolveFederatedImage: cachedResolve,
    });
    expect(alphaProbeResult).toEqual(concurrentResult);
    expect(copyImageResult).toEqual(concurrentResult);
    expect(rawResolve).toHaveBeenCalledTimes(1);

    // LRU eviction respects maxEntries and retries on failed/invalid responses (never caches errors).
    const otherUrlA = toTranscriptImageProtocolUrl("file:///tmp/other-a.png");
    const otherUrlB = toTranscriptImageProtocolUrl("file:///tmp/other-b.png");
    const flakyResolve = vi.fn()
      .mockRejectedValueOnce(new Error("transient peer timeout"))
      .mockResolvedValueOnce({ dataBase64: VALID_PNG.toString("base64"), mimeType: "image/svg+xml; charset=utf-8" })
      .mockResolvedValue({ dataBase64: VALID_PNG.toString("base64"), mimeType: "image/png" });
    const cachedFlaky = createCachedFederatedImageResolver(flakyResolve, { maxEntries: 2 });

    await expect(
      readTranscriptImageForRenderer(toFederatedTranscriptImageProtocolUrl("owner_one", otherUrlA), {
        resolveFederatedImage: cachedFlaky,
      }),
    ).rejects.toThrow("transient peer timeout");
    await expect(
      readTranscriptImageForRenderer(toFederatedTranscriptImageProtocolUrl("owner_one", otherUrlA), {
        resolveFederatedImage: cachedFlaky,
      }),
    ).rejects.toThrow("Invalid federated transcript image response");
    await expect(
      readTranscriptImageForRenderer(toFederatedTranscriptImageProtocolUrl("owner_one", otherUrlA), {
        resolveFederatedImage: cachedFlaky,
      }),
    ).resolves.toEqual({ dataBase64: VALID_PNG.toString("base64"), mimeType: "image/png" });
    expect(flakyResolve).toHaveBeenCalledTimes(3);

    // Filling past maxEntries evicts the oldest entry.
    await readTranscriptImageForRenderer(toFederatedTranscriptImageProtocolUrl("owner_one", otherUrlB), {
      resolveFederatedImage: cachedFlaky,
    });
    await readTranscriptImageForRenderer(toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl), {
      resolveFederatedImage: cachedFlaky,
    });
    // otherUrlA was evicted, so reading it issues a fresh RPC.
    await readTranscriptImageForRenderer(toFederatedTranscriptImageProtocolUrl("owner_one", otherUrlA), {
      resolveFederatedImage: cachedFlaky,
    });
    expect(flakyResolve).toHaveBeenCalledTimes(6);
  });
});
