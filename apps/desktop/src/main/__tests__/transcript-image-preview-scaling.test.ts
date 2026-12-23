import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createCachedFederatedImageResolver,
  readTranscriptImageProtocolRequest,
  toTranscriptImageProtocolUrl,
} from "../transcript-images";

const codec = vi.hoisted(() => ({ decodes: 0, active: 0, peak: 0 }));

vi.mock("../owner-host", async (importOriginal) => ({
  ...await importOriginal<typeof import("../owner-host")>(),
  imageCodec: {
    createFromBuffer: async (bytes: Buffer) => {
      codec.decodes += 1;
      codec.active += 1;
      codec.peak = Math.max(codec.peak, codec.active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      codec.active -= 1;
      const image = {
        isEmpty: () => false,
        getSize: () => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }),
        resize: () => image,
        toPNG: () => Buffer.from("png"),
        toJPEG: () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), bytes.subarray(40, 44)]),
        toBitmap: () => Buffer.alloc(4, 255),
        toDataURL: () => "",
      };
      return image;
    },
  },
}));

/** A 1600x1000 PNG header, a body that names the image, and an IDAT marker. */
function capture(index: number): Buffer {
  const bytes = Buffer.alloc(200_000);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
  bytes.writeUInt32BE(1600, 16);
  bytes.writeUInt32BE(1000, 20);
  bytes.write("IDAT", 37, "latin1");
  bytes.writeUInt32BE(index + 1, 40);
  return bytes;
}

let tempDir = "";
let options: { env: NodeJS.ProcessEnv; homeDir: string; preview: true };
const urls: string[] = [];

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-preview-scaling-"));
  options = {
    env: { PWRAGENT_HOME: path.join(tempDir, "home"), PWRAGENT_PROFILE: "dev" },
    homeDir: tempDir,
    preview: true,
  };
  const directory = path.join(tempDir, "home", "profiles", "dev", "state", "thread-images", "codex", "thread-1");
  await mkdir(directory, { recursive: true });
  for (let index = 0; index < 8; index += 1) {
    const file = path.join(directory, `${index}.png`);
    await writeFile(file, capture(index));
    urls.push(toTranscriptImageProtocolUrl(pathToFileURL(file).toString()));
  }
});

afterAll(async () => { await rm(tempDir, { recursive: true, force: true }); });
beforeEach(() => { Object.assign(codec, { decodes: 0, active: 0, peak: 0 }); });

it("decodes an image once however many viewers open it, and one image at a time", async () => {
  const open = async () => await Promise.all(urls.map((url) => readTranscriptImageProtocolRequest(url, options)));
  const viewers = await Promise.all([open(), open(), open(), open()]);
  const [first] = viewers;
  expect(new Set(first!.map(({ dataBase64 }) => dataBase64)).size).toBe(urls.length);
  for (const viewer of viewers) expect(viewer).toEqual(first);
  await open();
  expect(codec).toMatchObject({ decodes: urls.length, peak: 1 });
});

it("returns to a thread of many previews without transferring them again", async () => {
  const preview = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(1000)]).toString("base64");
  let transfers = 0;
  const resolve = createCachedFederatedImageResolver(async () => {
    transfers += 1;
    return { dataBase64: preview, mimeType: "image/png", preview: true };
  });
  for (let visit = 0; visit < 3; visit += 1) {
    for (let image = 0; image < 200; image += 1) {
      await resolve({ instanceId: "owner", url: `image-${image}`, preview: true });
    }
  }
  expect(transfers).toBe(200);
});
