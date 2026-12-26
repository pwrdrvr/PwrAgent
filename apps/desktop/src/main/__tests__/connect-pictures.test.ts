import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { connectImagePiece } from "@pwragent/shared/contracts/pwf3-registry";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { ConnectPictures, type ConnectPicturesPort, type PictureFile, type PictureThread } from "../federation/connect-pictures";

const one: PictureThread = { backend: "codex", threadId: "one" }, two: PictureThread = { backend: "codex", threadId: "two" };
const message = (id: string, ...urls: string[]): AppServerThreadMessage =>
  ({ id, role: "user", text: "", parts: urls.map(url => ({ type: "image", url })) });
const get = (thread: PictureThread, id: string, ref: DetCbor, offset = 0, size = "preview") =>
  tuple("get", tuple(thread.threadId, thread.backend), id, ref, size, offset);
const allowed = async (thread: PictureThread) => thread;
const none = async () => [];

function store(files: Map<string, PictureFile>, now?: () => number) {
  const read = vi.fn<ConnectPicturesPort["read"]>(async (_thread, url) => {
    const file = files.get(url);
    if (!file) throw new Error("ENOENT: /private/secret");
    return file;
  });
  return { read, pictures: new ConnectPictures({ describe: async (_thread, messages) => messages, read }, now) };
}

it("gives back exactly the bytes of each picture, for the thread and message that hold it and no other", async () => {
  const thread = fc.constantFrom(one, two), id = fc.constantFrom("a", "b"), url = fc.constantFrom("image:1", "image:2", "image:3");
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.record({ thread, id, url }), { selector: row => JSON.stringify(row), maxLength: 8 }),
    fc.record({ thread, id, url }),
    fc.array(fc.integer({ min: 1, max: 3 * connectImagePiece }), { minLength: 3, maxLength: 3 }),
    async (held, asked, lengths) => {
      const files = new Map(lengths.map((length, i) =>
        ["image:" + (i + 1), { bytes: Buffer.alloc(length, i + 1), mediaType: "image/png" }]));
      const { pictures } = store(files);
      const refs = new Map<string, DetCbor>();
      for (const row of held) {
        const listed = await pictures.list(row.thread, [message(row.id, row.url)]);
        refs.set(JSON.stringify(row), listed.get(row.id)![0]!.get(1)!);
      }
      // Any name this owner ever gave out, asked for in any place.
      for (const [row, ref] of refs) {
        const offsets = Array.from({ length: Math.ceil(files.get(asked.url)!.bytes.length / connectImagePiece) }, (_, i) => i * connectImagePiece);
        const call = Promise.all(offsets.map(offset => pictures.call(get(asked.thread, asked.id, ref, offset), allowed, none)));
        const from = JSON.parse(row);
        if (from.thread.threadId === asked.thread.threadId && from.id === asked.id && from.url === asked.url) {
          const pieces = await call, { bytes } = files.get(asked.url)!;
          expect(Buffer.concat(pieces.map(piece => piece.get(4) as Uint8Array)).equals(bytes)).toBe(true);
          for (const piece of pieces) {
            expect(piece.get(1)).toEqual(createHash("sha256").update(bytes).digest());
            expect(piece.get(3)).toBe(bytes.length);
          }
        } else if (from.thread.threadId !== asked.thread.threadId || from.id !== asked.id) {
          await expect(call).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
        } else await call.catch(() => {});
      }
    }), { numRuns: 60 });
});

it("takes no path, address or invented name from a phone", async () => {
  const { pictures, read } = store(new Map([["file:///etc/hosts", { bytes: Buffer.from("x"), mediaType: "image/png" }]]));
  const guess = createHash("sha256").update("file:///etc/hosts").digest().subarray(0, 16);
  await expect(pictures.call(get(one, "a", guess), allowed, none)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(() => get(one, "a", "file:///etc/hosts")).not.toThrow();
  await expect(pictures.call(get(one, "a", "file:///etc/hosts"), allowed, none)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it("finds a picture on the newest page after this owner restarts", async () => {
  const files = new Map([["image:1", { bytes: Buffer.from("one"), mediaType: "image/png" }]]);
  const named = await store(files).pictures.list(one, [message("a", "image:1")]);
  const ref = named.get("a")![0]!.get(1)!;
  const { pictures } = store(files), newest = vi.fn(async () => [message("a", "image:1")]);
  expect(Buffer.from((await pictures.call(get(one, "a", ref), allowed, newest)).get(4) as Uint8Array).toString()).toBe("one");
  await pictures.call(get(one, "a", ref), allowed, newest);
  expect(newest).toHaveBeenCalledTimes(1);
});

it("delivers nothing when access ends while the file is read", async () => {
  const file = Promise.withResolvers<PictureFile>();
  const pictures = new ConnectPictures({ describe: async (_thread, messages) => messages, read: () => file.promise });
  const ref = (await pictures.list(one, [message("a", "image:1")])).get("a")![0]!.get(1)!;
  let access = true;
  const call = pictures.call(get(one, "a", ref), async thread => {
    if (!access) throw Object.assign(new Error("refused"), { code: E.ERR_SCOPE_DENIED });
    return thread;
  }, none);
  access = false;
  file.resolve({ bytes: Buffer.from("secret"), mediaType: "image/png" });
  await expect(call).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("reads one file once for all its pieces, forgets it when idle, and tries a failure again", async () => {
  vi.useFakeTimers();
  try {
    const files = new Map<string, PictureFile>(), { pictures, read } = store(files, () => Date.now());
    const ref = (await pictures.list(one, [message("a", "image:1")])).get("a")![0]!.get(1)!;
    // The reason names a file on this computer. The phone never sees it.
    await expect(pictures.call(get(one, "a", ref), allowed, none)).rejects.toThrow("This image is no longer on that computer.");
    files.set("image:1", { bytes: Buffer.alloc(connectImagePiece * 3, 1), mediaType: "image/png" });
    await Promise.all([0, 1, 2].map(i => pictures.call(get(one, "a", ref, i * connectImagePiece), allowed, none)));
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(180_000);
    await pictures.call(get(one, "a", ref), allowed, none);
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    pictures.dispose();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("keeps the words of a page when its pictures cannot be described, and refuses other file types", async () => {
  const pictures = new ConnectPictures({ describe: async () => { throw new Error("disk"); },
    read: async () => ({ bytes: Buffer.from("<html>"), mediaType: "text/html" }) });
  const listed = await pictures.list(one, [message("a", "image:1"), message("b")]);
  expect([...listed.keys()]).toEqual(["a"]);
  await expect(pictures.call(get(one, "a", listed.get("a")![0]!.get(1)!), allowed, none)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
});
