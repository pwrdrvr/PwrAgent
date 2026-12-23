import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  transcriptImagePreviewOriginalUrl,
  transcriptImagePreviewUrl,
} from "@pwragent/shared/transcript-image-sources";
import { transcriptImagePreviewSize } from "../../shared/transcript-image-preview";
import { createHeadlessImage } from "../headless/image";
import { encodeTranscriptImagePreview } from "../transcript-image-preview";
import {
  createCachedFederatedImageResolver,
  decodeFederatedTranscriptImageProtocolRequest,
  readTranscriptImageForRenderer,
  readTranscriptImageProtocolRequest,
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
  type FederatedTranscriptImageRequest,
} from "../transcript-images";

vi.mock("../owner-host", async (importOriginal) => ({
  ...await importOriginal<typeof import("../owner-host")>(),
  imageCodec: {
    createFromBuffer: async (bytes: Buffer) => await (await import("../headless/image")).createHeadlessImage(bytes),
  },
}));

const createImage = createHeadlessImage;

/** Pixel noise, so the file is as incompressible as a photo or busy capture. */
function noisyCanvas(width: number, height: number, alpha: number) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  const image = context.createImageData(width, height);
  let seed = 1;
  for (let index = 0; index < image.data.length; index += 1) {
    seed = (seed * 48271) % 2147483647;
    image.data[index] = index % 4 === 3 ? alpha : seed & 0xff;
  }
  context.putImageData(image, 0, 0);
  return canvas;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
}

describe("transcript image previews", () => {
  const opaquePng = noisyCanvas(1600, 1000, 255).toBuffer("image/png");
  const jpeg = noisyCanvas(1600, 1000, 255).toBuffer("image/jpeg", 90);

  it("sends an opaque capture as a much smaller JPEG at the preview size", async () => {
    const preview = await encodeTranscriptImagePreview({ bytes: opaquePng, mimeType: "image/png" }, { createImage });
    expect(preview?.mimeType).toBe("image/jpeg");
    expect(preview!.bytes.byteLength).toBeLessThan(opaquePng.byteLength / 8);
    expect((await createImage(preview!.bytes)).getSize()).toEqual({ width: 896, height: 560 });
  });

  it("keeps transparency", async () => {
    const bytes = noisyCanvas(1600, 1000, 128).toBuffer("image/png");
    const preview = await encodeTranscriptImagePreview({ bytes, mimeType: "image/png" }, { createImage });
    expect(preview?.mimeType).toBe("image/png");
    const alpha = (await createImage(preview!.bytes)).toBitmap().filter((_, index) => index % 4 === 3);
    expect(alpha.some((value) => value !== 255)).toBe(true);
  });

  it("previews an upright JPEG but not one its EXIF data rotates", async () => {
    expect(await encodeTranscriptImagePreview({ bytes: jpeg, mimeType: "image/jpeg" }, { createImage }))
      .toMatchObject({ mimeType: "image/jpeg" });
    const exif = Buffer.concat([
      Buffer.from("Exif\0\0MM\0*\0\0\0\u0008\0\u0001", "latin1"),
      Buffer.from([0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 3, 0, 0, 0, 0, 0, 0]),
    ]);
    const header = Buffer.from([0xff, 0xe1, 0, exif.byteLength + 2]);
    const upsideDown = Buffer.concat([jpeg.subarray(0, 2), header, exif, jpeg.subarray(2)]);
    expect(await encodeTranscriptImagePreview({ bytes: upsideDown, mimeType: "image/jpeg" }, { createImage }))
      .toBeUndefined();
  });

  it.each([
    ["an animated PNG", Buffer.concat([opaquePng.subarray(0, 33), pngChunk("acTL", Buffer.alloc(8)), opaquePng.subarray(33)]), "image/png"],
    ["a GIF", opaquePng, "image/gif"],
    ["an SVG", opaquePng, "image/svg+xml"],
    ["a damaged file", Buffer.concat([opaquePng.subarray(0, 40), Buffer.alloc(200_000)]), "image/png"],
    ["a small file", noisyCanvas(100, 100, 255).toBuffer("image/png"), "image/png"],
    ["a long strip", noisyCanvas(300, 2000, 255).toBuffer("image/png"), "image/png"],
  ])("sends the original for %s", async (_label, bytes, mimeType) => {
    expect(await encodeTranscriptImagePreview({ bytes, mimeType }, { createImage })).toBeUndefined();
  });

  it("never enlarges an image, and always covers a 2x inline frame", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 12_000 }), fc.integer({ min: 1, max: 12_000 }), (width, height) => {
      const size = transcriptImagePreviewSize(width, height);
      if (!size) return;
      expect(size.width).toBeLessThan(width);
      expect(size.height).toBeLessThan(height);
      // A 520x280 frame drawn "contain", at two device pixels per CSS pixel.
      const fitted = Math.min(1040 / width, 560 / height);
      expect(size.width).toBeGreaterThanOrEqual(Math.floor(width * fitted));
      expect(size.height).toBeGreaterThanOrEqual(Math.floor(height * fitted));
      expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(388);
    }));
  });
});

describe("federated preview transfers", () => {
  let tempDir = "";
  let ownerUrl = "";
  const bytes = noisyCanvas(1600, 1000, 255).toBuffer("image/png");
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-image-preview-"));
    env = { PWRAGENT_HOME: path.join(tempDir, "home"), PWRAGENT_PROFILE: "dev" };
    const directory = path.join(tempDir, "home", "profiles", "dev", "state", "thread-images", "codex", "thread-1");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "capture.png"), bytes);
    ownerUrl = toTranscriptImageProtocolUrl(pathToFileURL(path.join(directory, "capture.png")).toString());
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const owner = (options: { previews: boolean }) => async (request: FederatedTranscriptImageRequest) =>
    await readTranscriptImageProtocolRequest(request.url, {
      env,
      homeDir: tempDir,
      preview: options.previews && request.preview === true,
    });

  it("shows an inline frame for a fraction of the original, which opening it still delivers", async () => {
    const wire: number[] = [];
    const resolveFederatedImage = createCachedFederatedImageResolver(async (request) => {
      const response = await owner({ previews: true })(request);
      wire.push(response.dataBase64.length);
      return response;
    });
    const originalUrl = toFederatedTranscriptImageProtocolUrl("owner_one", ownerUrl);
    const previewUrl = transcriptImagePreviewUrl(originalUrl);

    await resolveFederatedImage(decodeFederatedTranscriptImageProtocolRequest(previewUrl)!);
    await readTranscriptImageForRenderer(previewUrl, { resolveFederatedImage });
    expect(wire).toHaveLength(1);
    expect(wire[0]).toBeLessThan(bytes.byteLength / 8);

    const opened = await readTranscriptImageForRenderer(originalUrl, { resolveFederatedImage });
    expect(Buffer.from(opened.dataBase64, "base64").equals(bytes)).toBe(true);
    expect(wire).toHaveLength(2);
    expect(transcriptImagePreviewOriginalUrl(previewUrl)).toBe(originalUrl);
  });

  it("transfers each distinct image once, and answers an original request only with the original", async () => {
    const PREVIEW = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("preview")]);
    const ORIGINAL = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("original")]);
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.array(fc.record({ url: fc.constantFrom("a", "b"), preview: fc.boolean() }), { maxLength: 12 }),
      async (previews, requests) => {
        let transfers = 0;
        const resolve = createCachedFederatedImageResolver(async (request) => {
          transfers += 1;
          const preview = previews && request.preview === true;
          return {
            dataBase64: (preview ? PREVIEW : ORIGINAL).toString("base64"),
            mimeType: "image/png",
            ...(preview ? { preview: true as const } : {}),
          };
        });
        const held = new Set<string>();
        let expected = 0;
        for (const { url, preview } of requests) {
          const satisfied = held.has(url) || (preview && held.has(`${url}:preview`));
          if (!satisfied) {
            expected += 1;
            held.add(previews && preview ? `${url}:preview` : url);
          }
          const response = await resolve({ instanceId: "owner", url, ...(preview ? { preview: true } : {}) });
          if (!preview) expect(response.dataBase64).toBe(ORIGINAL.toString("base64"));
          expect(transfers).toBe(expected);
        }
      },
    ));
  });
});

it("asks for previews only from a peer, and only once", () => {
  const federated = toFederatedTranscriptImageProtocolUrl("owner_one", toTranscriptImageProtocolUrl("file:///tmp/a?b#c.png"));
  const preview = transcriptImagePreviewUrl(federated);
  expect(preview).toBe(`${federated}?preview=1`);
  expect(transcriptImagePreviewUrl(preview)).toBe(preview);
  for (const url of [
    toTranscriptImageProtocolUrl("file:///tmp/a.png"),
    "https://example.test/a.png",
    "data:image/png;base64,AAAA",
    "blob:http://localhost/a",
    "pwragent-image://federation/owner_one/not-an-owner-image",
  ]) {
    expect(transcriptImagePreviewUrl(url)).toBe(url);
    expect(transcriptImagePreviewOriginalUrl(url)).toBeUndefined();
  }
});
